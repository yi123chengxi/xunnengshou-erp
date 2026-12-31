/**
 * 通用数组数据集的记录级同步适配层。
 *
 * 页面继续读写 localStorage/IndexedDB；本模块在写入钩子中把最新数组
 * 与服务器基线做 diff，只上传变化行和显式删除，避免整表覆盖丢数据。
 */
import { API_BASE } from './apiBase';
import { getSessionOwner, getSessionUsername } from './dataOwner';
import { saveDatasetAt, loadDataset } from './dataStore';
import { getOriginalSetItem } from './storageQuota';
import {
  peekRemovedIds,
  takeRemovedIds,
  declareShrink,
  tombstoneIds,
  pruneTombstonesByRows,
} from './shrinkRegistry';

const GENERIC_PREFIXES = [
  'basic_data_product_recycle_bin_',
  'pageData_production_production-order_',
  'pageData_production_processing-order_',
  'pageData_production_purchase-requisition_',
  'pageData_production_production-schedule_',
  'pageData_finance_bank-account_',
  'bank_access_log_',
  'business_license_',
  'shop_info_',
  'shop_profit_',
  'month_end_check_',
  'withdrawal_record_',
  'recharge_record_',
  'sales_stats_',
  'other_receivables_',
  'other_payables_',
  'payment_requests_',
  'daily_bookkeeping_',
  'general_ledger_entries_',
  'customerReceipts_',
  'supplier_payments_',
  'reimbursement_payments_',
  'reimbursement_',
  'inventory_check_',
  'inventory_outbound_',
  'purchase_receiving_',
  'stock_change_log_',
  'sales_outbound_',
  'warehouses_',
  'ws_stock_',
  'ws_urgent_',
  'ws_pick_',
  'ws_note_',
  'ws_wage_',
  'ws_urgentWage_',
  'ws_pickWage_',
  'ws_group_',
];

const CROSS_TENANT_GENERIC_PREFIXES = ['pageData_production_processing-order_'];

const DIRTY_PREFIX = 'generic_sync_dirty_v1_';
const VERSION_PREFIX = 'generic_sync_server_v1_';
const ROW_VERSION_PREFIX = 'generic_sync_row_versions_v1_';
const BATCH_MAX_ROWS = 500;
const BATCH_MAX_CHARS = 4 * 1024 * 1024;
const nativeSet = getOriginalSetItem();

export interface Snapshot {
  list: any[];
  total: number;
  updatedAt: number;
  hasMore: boolean;
  sortOrders: Record<string, number>;
  recordVersions: Record<string, number>;
  deletes: string[];
}

interface Changes extends Snapshot {
  deletes: string[];
  count: number;
}

interface RecentSnapshot {
  byKey: Map<string, any>;
  mirrorJson: string;
  serverVersion: number;
  sortOrders: Record<string, number>;
  recordVersions: Record<string, number>;
}

interface PendingPush {
  value: string;
  timer: any;
  retrying: boolean;
  operationBase?: string;
}

class PermanentGenericSyncError extends Error {
  permanent = true;
}

function prefixOf(key: string): string | null {
  if (key.startsWith('month_end_check_task_status_')) return null;
  if (key.startsWith('reimbursement_managers_')) return null;
  return GENERIC_PREFIXES.find(prefix => key.startsWith(prefix)) || null;
}

export function isGenericRecordKey(key: string): boolean {
  return !key.endsWith('_ts') && !!prefixOf(key);
}

function rawOwnerOf(key: string): string {
  const prefix = prefixOf(key);
  return prefix ? key.slice(prefix.length) : '';
}

function belongsToCurrentAccount(key: string): boolean {
  const owner = getSessionOwner();
  const username = getSessionUsername();
  const rawOwner = rawOwnerOf(key);
  if (!owner || !rawOwner) return false;
  if (rawOwner === owner || rawOwner === username) return true;
  // 加工订单会按合作关系写入供应商/加工厂的镜像订单，服务端仍会校验合作关系和记录时间。
  return CROSS_TENANT_GENERIC_PREFIXES.some(prefix => key.startsWith(prefix));
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  return headers;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 30000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const request = (target: string) => fetch(target, {
      ...init,
      cache: 'no-store',
      signal: controller.signal,
    });
    let response = await request(url);
    // 旧代理/旧部署可能仍对记录快照返回 304；没有响应体时本轮改为随机参数重取。
    if (response.status === 304 && (!init.method || String(init.method).toUpperCase() === 'GET')) {
      const separator = url.includes('?') ? '&' : '?';
      response = await request(`${url}${separator}_nc=${Date.now()}`);
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
  return out;
}

function hash32(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function autoKey(record: any): string {
  const text = JSON.stringify(stableValue(record));
  return `auto-${hash32(text, 2166136261)}${hash32(text, 2246822507)}`;
}

function recordKeyOf(record: any): string {
  for (const value of [record?.key, record?.id, record?.applicationId]) {
    const key = String(value == null ? '' : value).trim();
    if (key && !['__proto__', 'prototype', 'constructor'].includes(key)) {
      return key.length <= 191 ? key : autoKey(key);
    }
  }
  return '';
}

function normalizeList(value: any): any[] {
  const byKey = new Map<string, any>();
  (Array.isArray(value) ? value : []).forEach((original) => {
    if (!original || typeof original !== 'object' || Array.isArray(original)) return;
    const explicit = recordKeyOf(original);
    const key = explicit || autoKey(original);
    const record = explicit ? original : { ...original, key };
    byKey.set(key, record);
  });
  return Array.from(byKey.values());
}

function parseList(raw: string | null | undefined): any[] {
  if (!raw) return [];
  try {
    return normalizeList(JSON.parse(raw));
  } catch {
    return [];
  }
}

function rowsByKey(list: any[]): Map<string, any> {
  const out = new Map<string, any>();
  list.forEach((record) => {
    const key = recordKeyOf(record);
    if (key) out.set(key, record);
  });
  return out;
}

function emitChanged(): void {
  try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
}

function markDirty(key: string): void {
  try { nativeSet(`${DIRTY_PREFIX}${key}`, '1'); } catch { /* ignore */ }
}

function clearDirty(key: string): void {
  try { localStorage.removeItem(`${DIRTY_PREFIX}${key}`); } catch { /* ignore */ }
}

function isDirty(key: string): boolean {
  try { return localStorage.getItem(`${DIRTY_PREFIX}${key}`) === '1'; } catch { return false; }
}

function savedVersion(key: string): number {
  try { return Number(localStorage.getItem(`${VERSION_PREFIX}${key}`) || 0) || 0; } catch { return 0; }
}

function saveVersion(key: string, version: number): void {
  if (!(Number(version) > 0)) return;
  try { nativeSet(`${VERSION_PREFIX}${key}`, String(Math.floor(Number(version)))); } catch { /* ignore */ }
}

function readRecordVersions(key: string): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(`${ROW_VERSION_PREFIX}${key}`) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed)
        .map(([recKey, value]) => [String(recKey), Number(value) || 0])
        .filter(([recKey]) => !!recKey),
    );
  } catch {
    return {};
  }
}

function saveRecordVersions(key: string, versions: Record<string, number>): void {
  try {
    nativeSet(`${ROW_VERSION_PREFIX}${key}`, JSON.stringify(versions || {}));
  } catch { /* 版本缓存失败时下一次改为全量校准 */ }
}

function writeMirror(key: string, list: any[], updatedAt: number): boolean {
  const json = JSON.stringify(list);
  const previous = recent.get(key)?.mirrorJson;
  let changed = previous !== json;
  try {
    if (localStorage.getItem(key) !== json) {
      nativeSet(key, json);
      changed = true;
    }
    nativeSet(`${key}_ts`, String(Number(updatedAt) || Date.now()));
  } catch { /* IndexedDB 仍保存主副本 */ }
  try { saveDatasetAt(key, json, Number(updatedAt) || Date.now()); } catch { /* ignore */ }
  return changed;
}

function setRecent(
  key: string,
  list: any[],
  version: number,
  sortOrders?: Record<string, number>,
  recordVersions?: Record<string, number>,
): void {
  const normalizedVersions = recordVersions || Object.fromEntries(
    list.map(row => [recordKeyOf(row), 0]),
  );
  recent.set(key, {
    byKey: rowsByKey(list),
    mirrorJson: JSON.stringify(list),
    serverVersion: Number(version) || 0,
    sortOrders: sortOrders || Object.fromEntries(
      list.map((row, index) => [recordKeyOf(row), index]),
    ),
    recordVersions: normalizedVersions,
  });
  saveRecordVersions(key, normalizedVersions);
}

async function localSnapshot(key: string): Promise<{
  list: any[];
  updatedAt: number;
  hasValue: boolean;
}> {
  let rawLocal: string | null = null;
  try { rawLocal = localStorage.getItem(key); } catch { /* ignore */ }
  let list = parseList(rawLocal);
  let updatedAt = 0;
  let hasValue = rawLocal !== null;
  try { updatedAt = Number(localStorage.getItem(`${key}_ts`) || 0) || 0; } catch { /* ignore */ }
  try {
    const stored = await loadDataset(key);
    if (stored && stored.updatedAt >= updatedAt) {
      const idbList = parseList(stored.json);
      if (idbList.length > 0 || list.length === 0) {
        list = idbList;
        updatedAt = stored.updatedAt;
        hasValue = true;
      }
    }
  } catch { /* ignore */ }
  return { list, updatedAt, hasValue };
}

async function fetchSnapshot(key: string): Promise<Snapshot> {
  const list: any[] = [];
  const sortOrders: Record<string, number> = {};
  const recordVersions: Record<string, number> = {};
  const deletes: string[] = [];
  let offset = 0;
  let total = 0;
  let updatedAt = 0;
  let hasMore = true;
  while (hasMore) {
    const res = await fetchWithTimeout(
      `${API_BASE}/records/snapshot?key=${encodeURIComponent(key)}&limit=2000&offset=${offset}`,
      { headers: authHeaders() },
      30000,
    );
    if (!res.ok) throw new Error(`records snapshot ${res.status}`);
    const body = await res.json();
    if (body?.code !== 200 || !body?.data) throw new Error('records snapshot invalid response');
    const page = normalizeList(body.data.list);
    list.push(...page);
    Object.entries(body.data.sortOrders || {}).forEach(([recKey, value]) => {
      if (recKey) sortOrders[recKey] = Number(value) || 0;
    });
    Object.entries(body.data.recordVersions || {}).forEach(([recKey, value]) => {
      if (recKey) recordVersions[recKey] = Number(value) || 0;
    });
    (Array.isArray(body.data.deletes) ? body.data.deletes : []).forEach((value: any) => {
      const recKey = String(value || '');
      if (recKey) deletes.push(recKey);
    });
    total = Number(body.data.total) || list.length;
    updatedAt = Math.max(updatedAt, Number(body.data.updatedAt) || 0);
    hasMore = body.data.hasMore === true && page.length > 0;
    offset += page.length;
  }
  const normalized = normalizeList(list);
  normalized.forEach((row, index) => {
    const recKey = recordKeyOf(row);
    if (recKey && sortOrders[recKey] === undefined) sortOrders[recKey] = index;
  });
  return {
    list: normalized,
    total: Math.max(total, normalized.length),
    updatedAt,
    hasMore: false,
    sortOrders,
    recordVersions,
    deletes: Array.from(new Set(deletes)),
  };
}

async function fetchChanges(key: string, since: number): Promise<Changes> {
  const changed: any[] = [];
  const deletes: string[] = [];
  const sortOrders: Record<string, number> = {};
  const recordVersions: Record<string, number> = {};
  let offset = 0;
  let total = 0;
  let cursor = Math.max(0, Number(since) || 0);
  let hasMore = true;
  while (hasMore) {
    const res = await fetchWithTimeout(
      `${API_BASE}/records/changes?key=${encodeURIComponent(key)}`
      + `&since=${encodeURIComponent(String(cursor))}&limit=1000&offset=${offset}`,
      { headers: authHeaders() },
      30000,
    );
    if (!res.ok) throw new Error(`records changes ${res.status}`);
    const body = await res.json();
    if (body?.code !== 200 || !body?.data) throw new Error('records changes invalid response');
    const page = normalizeList(body.data.list);
    changed.push(...page);
    (Array.isArray(body.data.deletes) ? body.data.deletes : []).forEach((value: any) => {
      const recKey = String(value || '');
      if (recKey) deletes.push(recKey);
    });
    Object.entries(body.data.sortOrders || {}).forEach(([recKey, value]) => {
      if (recKey) sortOrders[recKey] = Number(value) || 0;
    });
    Object.entries(body.data.recordVersions || {}).forEach(([recKey, value]) => {
      if (recKey) recordVersions[recKey] = Number(value) || 0;
    });
    total = Number(body.data.total) || total;
    cursor = Math.max(cursor, Number(body.data.updatedAt) || 0);
    const count = Number(body.data.count) || 0;
    hasMore = body.data.hasMore === true && count > 0;
    offset += count;
  }
  return {
    list: normalizeList(changed),
    deletes: Array.from(new Set(deletes)),
    sortOrders,
    total,
    updatedAt: cursor,
    hasMore: false,
    count: changed.length + deletes.length,
    recordVersions,
  };
}

function mergeSnapshot(
  previous: RecentSnapshot,
  changes: Changes,
): {
  list: any[];
  sortOrders: Record<string, number>;
  recordVersions: Record<string, number>;
} {
  const byKey = new Map(previous.byKey);
  changes.deletes.forEach(recKey => byKey.delete(recKey));
  changes.list.forEach((record) => {
    const recKey = recordKeyOf(record);
    if (recKey) byKey.set(recKey, record);
  });
  const sortOrders = { ...previous.sortOrders, ...changes.sortOrders };
  const recordVersions = { ...previous.recordVersions, ...changes.recordVersions };
  changes.deletes.forEach(recKey => { delete sortOrders[recKey]; });
  changes.deletes.forEach(recKey => { delete recordVersions[recKey]; });
  const list = Array.from(byKey.values()).sort((a, b) => {
    const ak = recordKeyOf(a);
    const bk = recordKeyOf(b);
    return (sortOrders[ak] ?? Number.MAX_SAFE_INTEGER)
      - (sortOrders[bk] ?? Number.MAX_SAFE_INTEGER);
  });
  return { list, sortOrders, recordVersions };
}

function newOperationId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return id;
  } catch { /* ignore */ }
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function chunkUpserts(list: any[]): any[][] {
  const chunks: any[][] = [];
  let current: any[] = [];
  let chars = 0;
  for (const record of list) {
    let size = 0;
    try { size = JSON.stringify(record).length; } catch { size = 0; }
    if (current.length >= BATCH_MAX_ROWS
      || (current.length > 0 && chars + size > BATCH_MAX_CHARS)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(record);
    chars += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function postSync(
  key: string,
  operationId: string,
  upserts: any[],
  deletes: string[],
  positions: Record<string, number>,
  rowVersions: Record<string, number>,
  baseVersion: number,
): Promise<any> {
  const res = await fetchWithTimeout(`${API_BASE}/records/sync`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      key,
      operationId,
      upserts,
      deletes,
      positions,
      rowVersions,
      baseVersion,
      allowBulkDelete: deletes.length > 0,
    }),
  }, 30000);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const err = new Error(body?.message || `records sync ${res.status}`);
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 409) {
      throw Object.assign(new PermanentGenericSyncError(err.message), { status: res.status });
    }
    throw err;
  }
  const body = await res.json().catch(() => null);
  if (body?.code !== 200 || !body?.data) throw new Error('records sync invalid response');
  return body.data;
}

const recent = new Map<string, RecentSnapshot>();
const loadInFlight = new Map<string, Promise<Snapshot>>();
const pushInFlight = new Map<string, Promise<boolean>>();
const pending = new Map<string, PendingPush>();
const atomicMutationTails = new Map<string, Promise<void>>();

async function ensureBaseline(key: string): Promise<RecentSnapshot> {
  const existing = recent.get(key);
  if (existing) return existing;
  const snapshot = await fetchSnapshot(key);
  setRecent(key, snapshot.list, snapshot.updatedAt, snapshot.sortOrders, snapshot.recordVersions);
  saveVersion(key, snapshot.updatedAt);
  const local = await localSnapshot(key);
  if (!local.hasValue || (!isDirty(key) && local.updatedAt <= snapshot.updatedAt)) {
    writeMirror(key, snapshot.list, snapshot.updatedAt);
  }
  return recent.get(key)!;
}

async function pushValue(key: string, value: string): Promise<boolean> {
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) return false;
  const existing = pushInFlight.get(key);
  if (existing) {
    const previous = pending.get(key);
    pending.set(key, {
      value,
      timer: null,
      retrying: true,
      operationBase: previous?.value === value ? previous.operationBase : undefined,
    });
    return existing;
  }

  const task = (async () => {
    let baseline: RecentSnapshot;
    try {
      baseline = await ensureBaseline(key);
    } catch {
      pending.set(key, { value, timer: setTimeout(() => { void flushPending(key); }, 3000), retrying: true });
      return false;
    }
    const list = parseList(value);
    const nextByKey = rowsByKey(list);
    const pendingRemovals = peekRemovedIds(key) || [];
    const allRemovalClaims = new Set([...pendingRemovals, ...tombstoneIds(key)]);
    const upserts = list.filter((record) => {
      const recKey = recordKeyOf(record);
      return !!recKey && JSON.stringify(baseline.byKey.get(recKey)) !== JSON.stringify(record);
    });
    const deletes = Array.from(baseline.byKey.keys()).filter((recKey) =>
      !nextByKey.has(recKey) && allRemovalClaims.has(recKey),
    );
    if (upserts.length === 0 && deletes.length === 0) {
      clearDirty(key);
      const baselineList = Array.from(baseline.byKey.values());
      if (JSON.stringify(baselineList) !== value) {
        writeMirror(key, baselineList, baseline.serverVersion);
        emitChanged();
      }
      return true;
    }
    const queued = pending.get(key);
    const operationBase = queued?.value === value && queued.operationBase
      ? queued.operationBase
      : newOperationId();
    pending.set(key, { ...(queued || { timer: null, retrying: false }), value, timer: null, retrying: true, operationBase });

    const positions: Record<string, number> = {};
    list.forEach((record, index) => {
      const recKey = recordKeyOf(record);
      if (recKey) positions[recKey] = index;
    });
    const rowVersions: Record<string, number> = {};
    upserts.forEach((record) => {
      const recKey = recordKeyOf(record);
      if (recKey) rowVersions[recKey] = Number(baseline.recordVersions[recKey]) || 0;
    });
    const chunks = chunkUpserts(upserts);
    if (chunks.length === 0 && deletes.length > 0) chunks.push([]);
    let latestVersion = baseline.serverVersion;
    const latestRecordVersions = { ...baseline.recordVersions };
    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const chunkDeletes = i === chunks.length - 1 ? deletes : [];
        const response = await postSync(
          key,
          `${operationBase}-${i}`,
          chunk,
          chunkDeletes,
          positions,
          rowVersions,
          latestVersion,
        );
        latestVersion = Math.max(latestVersion, Number(response.updatedAt) || 0);
        Object.entries(response.recordVersions || {}).forEach(([recKey, value]) => {
          if (recKey) latestRecordVersions[recKey] = Number(value) || 0;
        });
      }
      if (pendingRemovals.length > 0) takeRemovedIds(key);

      const mergedByKey = new Map(baseline.byKey);
      deletes.forEach(recKey => { delete latestRecordVersions[recKey]; });
      deletes.forEach(recKey => mergedByKey.delete(recKey));
      upserts.forEach((record) => {
        const recKey = recordKeyOf(record);
        if (recKey) mergedByKey.set(recKey, record);
      });
      const mergedList = Array.from(mergedByKey.values());
      pruneTombstonesByRows(key, mergedList);
      writeMirror(key, mergedList, latestVersion);
      setRecent(key, mergedList, latestVersion, baseline.sortOrders, latestRecordVersions);
      saveVersion(key, latestVersion);
      if (pending.get(key)?.value === value) {
        pending.delete(key);
        clearDirty(key);
      }
      emitChanged();
      return true;
    } catch (err) {
      if (err instanceof PermanentGenericSyncError) {
        try {
          window.dispatchEvent(new CustomEvent('generic-sync-rejected', {
            detail: { key, message: err.message },
          }));
        } catch { /* ignore */ }
      }
      if (pendingRemovals.length > 0) declareShrink(key, pendingRemovals);
      const current = pending.get(key);
      if (!current || current.value === value) {
        pending.set(key, {
          value,
          timer: setTimeout(() => { void flushPending(key); }, 3000),
          retrying: true,
          operationBase,
        });
      }
      return false;
    }
  })().finally(() => {
    if (pushInFlight.get(key) === task) pushInFlight.delete(key);
    const next = pending.get(key);
    if (next && !next.timer && next.retrying) {
      const value = next.value;
      pending.delete(key);
      setTimeout(() => { void pushValue(key, value); }, 0);
    }
  });
  pushInFlight.set(key, task);
  return task;
}

async function flushPending(key: string): Promise<void> {
  const item = pending.get(key);
  if (!item) return;
  pending.delete(key);
  await pushValue(key, item.value);
}

export function scheduleGenericRecordUpload(key: string, value: string): void {
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) return;
  const ts = Date.now();
  try { nativeSet(`${key}_ts`, String(ts)); } catch { /* ignore */ }
  try { saveDatasetAt(key, value, ts); } catch { /* ignore */ }
  markDirty(key);
  const previous = pending.get(key);
  if (previous?.timer) clearTimeout(previous.timer);
  const operationBase = previous?.value === value ? previous.operationBase : undefined;
  const item: PendingPush = {
    value,
    timer: setTimeout(() => { void flushPending(key); }, 800),
    retrying: false,
    operationBase,
  };
  pending.set(key, item);
}

export async function flushGenericRecordUploadAsync(key: string, value: string): Promise<boolean> {
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) return false;
  const ts = Date.now();
  try { nativeSet(`${key}_ts`, String(ts)); } catch { /* ignore */ }
  try { saveDatasetAt(key, value, ts); } catch { /* ignore */ }
  markDirty(key);
  let current = value;
  let ok = false;
  for (let i = 0; i < 5; i++) {
    const queued = pending.get(key);
    if (queued?.timer) clearTimeout(queued.timer);
    pending.delete(key);
    ok = await pushValue(key, current);
    const next = pending.get(key);
    if (!next) return ok;
    if (next.timer) clearTimeout(next.timer);
    pending.delete(key);
    current = next.value;
  }
  return ok;
}

export interface GenericRecordPatchResult {
  ok: boolean;
  written: number;
  deleted: number;
  rejected: Array<{ key: string; reason: string }>;
  reason?: string;
}

/**
 * 只提交用户本次真正改动的行。
 *
 * 商品回收站、永久删除等操作不应为了修改少量记录读取并重传完整历史表。
 * 服务端记录表已由 /api/records/sync 事务处理增改和显式删除；这里仅在已有
 * 会话快照时同步更新本地镜像，避免凭空构造一份可能缺失历史行的新整表。
 */
export async function syncGenericRecordChanges(
  key: string,
  patch: {
    upserts?: any[];
    deletes?: string[];
    rowVersions?: Record<string, number>;
    baseVersion?: number;
  },
): Promise<GenericRecordPatchResult> {
  const empty: GenericRecordPatchResult = { ok: false, written: 0, deleted: 0, rejected: [] };
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) return empty;

  const upserts = normalizeList(patch.upserts || []);
  const deletes = Array.from(new Set(
    (patch.deletes || []).map(value => String(value || '').trim()).filter(Boolean),
  ));
  if (upserts.length === 0 && deletes.length === 0) {
    return { ok: true, written: 0, deleted: 0, rejected: [] };
  }

  try {
    // 页面平时已经有服务端快照；首次调用时补一次基线，避免不知道行版本而覆盖
    // 其他电脑刚写入的付款、审核状态。
    let baseline = recent.get(key);
    if (!baseline) baseline = await ensureBaseline(key);
    const rowVersions: Record<string, number> = { ...(patch.rowVersions || {}) };
    upserts.forEach(row => {
      const id = recordKeyOf(row);
      if (id && rowVersions[id] === undefined) rowVersions[id] = Number(baseline?.recordVersions[id]) || 0;
    });
    const positions: Record<string, number> = { ...(baseline?.sortOrders || {}) };
    upserts.forEach((row, index) => {
      const id = recordKeyOf(row);
      if (id && positions[id] === undefined) positions[id] = index;
    });
    const response = await postSync(
      key,
      newOperationId(),
      upserts,
      deletes,
      positions,
      rowVersions,
      Number(patch.baseVersion) || Number(baseline?.serverVersion) || 0,
    );
    const rejected = Array.isArray(response?.rejected)
      ? response.rejected.map((row: any) => ({
          key: String(row?.key || ''),
          reason: String(row?.reason || '服务端拒绝'),
        }))
      : [];
    const rejectedKeys = new Set(rejected.map((row: any) => row.key).filter(Boolean));
    const acceptedUpserts = rejectedKeys.size > 0
      ? upserts.filter(row => !rejectedKeys.has(recordKeyOf(row)))
      : upserts;
    const acceptedDeletes = rejectedKeys.size > 0
      ? deletes.filter(id => !rejectedKeys.has(id))
      : deletes;
    const current = recent.get(key);

    if (current) {
      const byKey = new Map(current.byKey);
      acceptedDeletes.forEach(id => byKey.delete(id));
      acceptedUpserts.forEach(record => {
        const id = recordKeyOf(record);
        if (id) byKey.set(id, record);
      });
      const changedIds = new Set(acceptedUpserts.map(recordKeyOf).filter(Boolean));
      acceptedDeletes.forEach(id => changedIds.add(id));
      const unchanged = Array.from(byKey.values()).filter(row => {
        const id = recordKeyOf(row);
        return !!id && !changedIds.has(id);
      });
      const mergedList = [...acceptedUpserts, ...unchanged];
      const updatedAt = Math.max(
        current.serverVersion,
        Number(response?.updatedAt) || 0,
        Date.now(),
      );
      const sortOrders = Object.fromEntries(
        mergedList.map((row, index) => [recordKeyOf(row), index]).filter(([id]) => !!id),
      );
      const recordVersions = { ...current.recordVersions };
      acceptedDeletes.forEach(id => delete recordVersions[id]);
      acceptedUpserts.forEach(row => {
        const id = recordKeyOf(row);
        const version = Number(response?.recordVersions?.[id]) || updatedAt;
        if (id) recordVersions[id] = version;
      });
      writeMirror(key, mergedList, updatedAt);
      setRecent(key, mergedList, updatedAt, sortOrders, recordVersions);
      saveVersion(key, updatedAt);
      saveRecordVersions(key, recordVersions);

      const queued = pending.get(key);
      if (queued?.timer) clearTimeout(queued.timer);
      pending.delete(key);
      clearDirty(key);
    }

    return {
      ok: rejected.length === 0,
      written: Number(response?.written) || acceptedUpserts.length,
      deleted: Number(response?.deleted) || acceptedDeletes.length,
      rejected,
    };
  } catch (error: any) {
    return {
      ...empty,
      reason: String(error?.message || error || '记录保存失败'),
    };
  }
}

export interface GenericAtomicMutationResult<T> {
  ok: boolean;
  changed: boolean;
  result?: T;
  reason?: string;
}

/**
 * 基于服务端最新快照执行原子批量修改。
 *
 * 用于银行流水这类“同一账户行内追加数组并更新余额”的数据：每次提交都携带行版本，
 * 若其他浏览器先写入，则重新读取最新快照后重放业务操作，避免整表读改写互相覆盖。
 */
export async function mutateGenericRecordsAtomic<T>(
  key: string,
  mutate: (rows: any[]) => { rows: any[]; result: T; changed: boolean },
): Promise<GenericAtomicMutationResult<T>> {
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) {
    return { ok: false, changed: false, reason: '无权修改该数据集' };
  }

  const previous = atomicMutationTails.get(key) || Promise.resolve();
  let tail: Promise<void> = Promise.resolve();
  const task = previous.then(async (): Promise<GenericAtomicMutationResult<T>> => {
    const inFlight = pushInFlight.get(key);
    if (inFlight) await inFlight.catch(() => false);
    const operationId = newOperationId();
    let lastReason = '数据保存失败';

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const snapshot = await fetchSnapshot(key);
        const before = new Map<string, string>();
        snapshot.list.forEach(row => {
          const recKey = recordKeyOf(row);
          if (recKey) before.set(recKey, JSON.stringify(row));
        });

        const mutation = mutate(snapshot.list.map(row => JSON.parse(JSON.stringify(row))));
        if (!mutation.changed) {
          writeMirror(key, mutation.rows, snapshot.updatedAt);
          setRecent(
            key,
            mutation.rows,
            snapshot.updatedAt,
            snapshot.sortOrders,
            snapshot.recordVersions,
          );
          return { ok: true, changed: false, result: mutation.result };
        }

        const changedRows = mutation.rows.filter((row: any) => {
          const recKey = recordKeyOf(row);
          return !!recKey && before.get(recKey) !== JSON.stringify(row);
        });
        if (changedRows.length === 0) {
          return { ok: true, changed: false, result: mutation.result };
        }
        const rowVersions = Object.fromEntries(
          changedRows
            .map((row: any) => recordKeyOf(row))
            .filter(Boolean)
            .map((recKey: string) => [recKey, Number(snapshot.recordVersions[recKey]) || 0]),
        ) as Record<string, number>;
        const positions: Record<string, number> = { ...snapshot.sortOrders };
        changedRows.forEach((row: any, index: number) => {
          const recKey = recordKeyOf(row);
          if (recKey && positions[recKey] === undefined) positions[recKey] = index;
        });
        const response = await postSync(
          key,
          operationId,
          changedRows,
          [],
          positions,
          rowVersions,
          snapshot.updatedAt,
        );

        const queued = pending.get(key);
        if (queued?.timer) clearTimeout(queued.timer);
        pending.delete(key);
        clearDirty(key);

        const updatedAt = Math.max(snapshot.updatedAt, Number(response?.updatedAt) || 0);
        const recordVersions = { ...snapshot.recordVersions };
        Object.entries(response?.recordVersions || {}).forEach(([recKey, version]) => {
          if (recKey) recordVersions[recKey] = Number(version) || updatedAt;
        });
        writeMirror(key, mutation.rows, updatedAt);
        setRecent(key, mutation.rows, updatedAt, positions, recordVersions);
        saveVersion(key, updatedAt);
        saveRecordVersions(key, recordVersions);
        emitChanged();
        return { ok: true, changed: true, result: mutation.result };
      } catch (err: any) {
        lastReason = String(err?.message || err || '数据保存失败');
        const status = Number(err?.status) || 0;
        if (err?.nonRetryable || status === 400 || status === 401 || status === 403) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(400, 40 * (attempt + 1))));
      }
    }
    return { ok: false, changed: false, reason: lastReason };
  }).finally(() => {
    if (atomicMutationTails.get(key) === tail) atomicMutationTails.delete(key);
  });

  tail = task.then(() => undefined, () => undefined);
  atomicMutationTails.set(key, tail);
  return task;
}

export async function hydrateGenericRecord(key: string, force = false): Promise<Snapshot> {
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) {
    return {
      list: [],
      total: 0,
      updatedAt: 0,
      hasMore: false,
      sortOrders: {},
      recordVersions: {},
      deletes: [],
    };
  }
  const existingLoad = loadInFlight.get(key);
  if (existingLoad) return existingLoad;
  const task = (async () => {
    let previous = recent.get(key);
    if (!previous && !force) {
      const cachedVersion = savedVersion(key);
      const cachedVersions = readRecordVersions(key);
      const cachedLocal = await localSnapshot(key);
      if (cachedVersion > 0
        && cachedLocal.hasValue
        && !isDirty(key)
        && Object.keys(cachedVersions).length > 0) {
        setRecent(key, cachedLocal.list, cachedVersion, undefined, cachedVersions);
        previous = recent.get(key);
      }
    }
    if (previous && !force) {
      const changes = await fetchChanges(key, previous.serverVersion);
      const merged = mergeSnapshot(previous, changes);
      if (merged.list.length !== changes.total && changes.total > 0) {
        const full = await fetchSnapshot(key);
        writeMirror(key, full.list, full.updatedAt);
        setRecent(key, full.list, full.updatedAt, full.sortOrders, full.recordVersions);
        saveVersion(key, full.updatedAt);
        emitChanged();
        return full;
      }
      setRecent(key, merged.list, changes.updatedAt, merged.sortOrders, merged.recordVersions);
      saveVersion(key, changes.updatedAt);
      const changed = writeMirror(key, merged.list, changes.updatedAt);
      if (changed || changes.list.length > 0 || changes.deletes.length > 0) emitChanged();
      return {
        list: merged.list,
        total: changes.total || merged.list.length,
        updatedAt: changes.updatedAt,
        hasMore: false,
        sortOrders: merged.sortOrders,
        recordVersions: merged.recordVersions,
        deletes: changes.deletes,
      };
    }

    const snapshot = await fetchSnapshot(key);
    setRecent(key, snapshot.list, snapshot.updatedAt, snapshot.sortOrders, snapshot.recordVersions);
    saveVersion(key, snapshot.updatedAt);
    const local = await localSnapshot(key);
    const localHasValue = isDirty(key) && local.hasValue;
    if (localHasValue) {
      const ok = await pushValue(key, JSON.stringify(local.list));
      const refreshed = recent.get(key);
      if (ok && refreshed) {
        const latestSnapshot: Snapshot = {
          list: Array.from(refreshed.byKey.values()),
          total: refreshed.byKey.size,
          updatedAt: refreshed.serverVersion,
          hasMore: false,
          sortOrders: refreshed.sortOrders,
          recordVersions: refreshed.recordVersions,
          deletes: [],
        };
        emitChanged();
        return latestSnapshot;
      }
      snapshot.list = local.list;
      snapshot.total = local.list.length;
      snapshot.updatedAt = Math.max(snapshot.updatedAt, local.updatedAt);
    } else {
      const changed = writeMirror(key, snapshot.list, snapshot.updatedAt);
      clearDirty(key);
      if (changed) emitChanged();
    }
    return snapshot;
  })().finally(() => {
    if (loadInFlight.get(key) === task) loadInFlight.delete(key);
  });
  loadInFlight.set(key, task);
  return task;
}

/** 当前会话最近一次服务端/同步后的内存快照；不依赖 localStorage 镜像是否写成功。 */
export function peekGenericRecordSnapshot(key: string): Snapshot | null {
  const current = recent.get(key);
  if (!current) return null;
  const list = Array.from(current.byKey.values());
  return {
    list,
    total: list.length,
    updatedAt: current.serverVersion,
    hasMore: false,
    sortOrders: { ...current.sortOrders },
    recordVersions: { ...current.recordVersions },
    deletes: [],
  };
}

export async function fetchGenericRecordDataset(
  key: string,
): Promise<{ json: string; updatedAt: number } | null> {
  try {
    const snapshot = await hydrateGenericRecord(key, false);
    return { json: JSON.stringify(snapshot.list), updatedAt: snapshot.updatedAt };
  } catch {
    return null;
  }
}

/** 按单条 key 读取完整记录，供列表已投影隐藏大字段（如历史 Base64 收款码）的详情弹窗使用。 */
export async function fetchGenericRecordItem(key: string, recKey: string): Promise<any | null> {
  if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key) || !recKey) return null;
  try {
    const res = await fetchWithTimeout(
      `${API_BASE}/records/item?key=${encodeURIComponent(key)}&recKey=${encodeURIComponent(recKey)}`,
      { headers: authHeaders() },
      30000,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`records item ${res.status}`);
    const body = await res.json();
    return body?.code === 200 && body?.data?.item && typeof body.data.item === 'object'
      ? body.data.item
      : null;
  } catch {
    return null;
  }
}

export async function genericRecordVersion(key: string): Promise<number> {
  const current = recent.get(key);
  if (current) return current.serverVersion;
  try {
    const snapshot = await fetchSnapshot(key);
    return snapshot.updatedAt;
  } catch {
    return savedVersion(key);
  }
}

export function resetGenericRecordSyncCache(): void {
  recent.clear();
  loadInFlight.clear();
}

let retryInstalled = false;
async function flushPersistedDirty(): Promise<void> {
  if (!getSessionOwner()) return;
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const marker = localStorage.key(i);
      if (marker?.startsWith(DIRTY_PREFIX)) keys.push(marker.slice(DIRTY_PREFIX.length));
    }
  } catch { return; }
  for (const key of keys) {
    if (!isGenericRecordKey(key) || !belongsToCurrentAccount(key)) continue;
    try {
      const local = await localSnapshot(key);
      if (!local.hasValue) continue;
      await pushValue(key, JSON.stringify(local.list));
    } catch { /* 保留脏标记，下次继续重试 */ }
  }
}

export function installGenericRecordSync(): void {
  if (retryInstalled) return;
  retryInstalled = true;
  const kick = () => {
    for (const key of Array.from(pending.keys())) void flushPending(key);
    void flushPersistedDirty();
  };
  try { window.addEventListener('online', kick); } catch { /* ignore */ }
  try {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') kick();
    });
  } catch { /* ignore */ }
  try { setInterval(kick, 30000); } catch { /* ignore */ }
  try { setTimeout(kick, 1800); } catch { /* ignore */ }
}

