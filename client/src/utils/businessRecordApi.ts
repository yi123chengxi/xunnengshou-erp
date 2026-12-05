/**
 * 商品、销售订单、账单的记录级读写通道。
 *
 * 现有页面继续读 localStorage / IndexedDB 的兼容镜像，因此无需一次重写
 * ModuleChildPage 等巨型页面；Storage.setItem 钩子会把整表写入转换为：
 *   与上次快照做行级 diff -> 仅 POST 增改/删除的记录。
 *
 * 服务端三张记录表是权威源；旧 pageData_* JSON 只在首次读取时迁移。
 */
import { API_BASE } from './apiBase';
import { getSessionOwner, getSessionUsername } from './dataOwner';
import { saveDatasetAt, loadDataset, setMemProductList } from './dataStore';
import { getOriginalSetItem } from './storageQuota';
import { isKeyInPathScope } from './syncScope';

export type BusinessRecordKind = 'products' | 'orders' | 'bills';

export interface BusinessRecordSnapshot {
  list: any[];
  total: number;
  updatedAt: number;
  hasMore: boolean;
  sortOrders: Record<string, number>;
}

const LEGACY_PREFIX: Record<BusinessRecordKind, string> = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales-order-manage_',
  bills: 'pageData_customer_bill-detail_',
};

const DIRTY_PREFIX = 'bizdata_dirty_v1_';
const VERSION_PREFIX = 'bizdata_server_v1_';
const DELETE_AUTH_PREFIX = 'bizdata_delete_auth_v1_';
const DELETE_AUTH_TTL_MS = 24 * 60 * 60_000;
const KIND_BY_PREFIX = Object.entries(LEGACY_PREFIX) as Array<[BusinessRecordKind, string]>;
const nativeSet = getOriginalSetItem();

interface RecentSnapshot {
  byKey: Map<string, any>;
  orderSignature: string;
  mirrorJson: string;
  serverVersion: number;
  sortOrders: Record<string, number>;
}

interface PendingPush {
  value: string;
  timer: any;
  retrying: boolean;
}

class PermanentBusinessRecordError extends Error {
  permanent = true;
}

function isPermanentBusinessError(err: unknown): err is PermanentBusinessRecordError {
  return !!(err && typeof err === 'object' && (err as any).permanent);
}

const recent = new Map<string, RecentSnapshot>();
const loadInFlight = new Map<string, Promise<BusinessRecordSnapshot>>();
const pushInFlight = new Map<string, Promise<boolean>>();
const pending = new Map<string, PendingPush>();
const lastSeenValue = new Map<string, string>();
const lastSentAt = new Map<string, number>();

export function businessRecordKindOf(key: string): BusinessRecordKind | null {
  const hit = KIND_BY_PREFIX.find(([, prefix]) => key.startsWith(prefix));
  return hit ? hit[0] : null;
}

export function isBusinessRecordKey(key: string): boolean {
  return !key.endsWith('_ts') && !!businessRecordKindOf(key);
}

export function legacyBusinessRecordKey(kind: BusinessRecordKind, owner: string): string {
  return `${LEGACY_PREFIX[kind]}${owner}`;
}

export function ownerOfBusinessRecordKey(key: string): string {
  const kind = businessRecordKindOf(key);
  return kind ? key.slice(LEGACY_PREFIX[kind].length) : '';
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
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function recordKeyOf(kind: BusinessRecordKind, record: any): string {
  if (!record || typeof record !== 'object') return '';
  const values = kind === 'products'
    ? [record.key, record.productKey, record.id]
    : kind === 'orders'
      ? [record.key, record.id]
      : [record.key, record.id];
  for (const value of values) {
    const key = String(value || '').trim();
    if (key && key.length <= 191 && !['__proto__', 'prototype', 'constructor'].includes(key)) return key;
  }
  return '';
}

function autoRecordKey(kind: BusinessRecordKind, record: any): string {
  let text = '';
  try { text = JSON.stringify(record); } catch { text = String(record); }
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `auto-${kind}-${(hash >>> 0).toString(36)}`;
}

function normalizeList(kind: BusinessRecordKind, value: any): any[] {
  const input = Array.isArray(value) ? value : [];
  const byKey = new Map<string, any>();
  input.forEach((original) => {
    if (!original || typeof original !== 'object') return;
    const key = recordKeyOf(kind, original);
    const record = key ? original : { ...original, key: autoRecordKey(kind, original) };
    const actualKey = key || String(record.key);
    if (actualKey) byKey.set(actualKey, record);
  });
  return Array.from(byKey.values());
}

function parseJsonList(kind: BusinessRecordKind, raw: string | null | undefined): any[] {
  if (!raw) return [];
  try { return normalizeList(kind, JSON.parse(raw)); } catch { return []; }
}

function rowsByKey(kind: BusinessRecordKind, list: any[]): Map<string, any> {
  const out = new Map<string, any>();
  list.forEach((record) => {
    const key = recordKeyOf(kind, record);
    if (key) out.set(key, record);
  });
  return out;
}

function orderSignature(kind: BusinessRecordKind, list: any[]): string {
  return list.map(record => recordKeyOf(kind, record)).filter(Boolean).join('\u0000');
}

function orderRecordOwnedByActor(record: any): boolean {
  if (!record || typeof record !== 'object') return false;
  const identities = [getSessionOwner(), getSessionUsername()].filter(Boolean);
  const pushRef = String(record.pushRef || '');
  const at = pushRef.lastIndexOf('@');
  if (at > 0 && identities.includes(pushRef.slice(at + 1))) return true;
  return ['purchaserUsername', 'buyerUsername', 'customerUsername', 'createdByUsername']
    .some(field => identities.includes(String(record[field] || '')));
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
  } catch { /* localStorage 配额不足时仍由 IndexedDB 兜底 */ }
  try { saveDatasetAt(key, json, Number(updatedAt) || Date.now()); } catch { /* ignore */ }
  if (key.startsWith(LEGACY_PREFIX.products)) {
    try { setMemProductList(ownerOfBusinessRecordKey(key), list); } catch { /* ignore */ }
  }
  return changed;
}

function setRecent(
  key: string,
  kind: BusinessRecordKind,
  list: any[],
  sortOrders?: Record<string, number>,
  serverVersion = recent.get(key)?.serverVersion || 0,
): void {
  const positions = sortOrders || Object.fromEntries(
    list.map((record, index) => [recordKeyOf(kind, record), index]),
  );
  recent.set(key, {
    byKey: rowsByKey(kind, list),
    orderSignature: orderSignature(kind, list),
    mirrorJson: JSON.stringify(list),
    serverVersion,
    sortOrders: positions,
  });
}

async function localSnapshot(key: string, kind: BusinessRecordKind): Promise<{ list: any[]; updatedAt: number; hasValue: boolean }> {
  let rawLocal: string | null = null;
  try { rawLocal = localStorage.getItem(key); } catch { /* ignore */ }
  let list = parseJsonList(kind, rawLocal);
  let hasValue = rawLocal !== null;
  let updatedAt = 0;
  try { updatedAt = Number(localStorage.getItem(`${key}_ts`) || 0) || 0; } catch { /* ignore */ }
  try {
    const stored = await loadDataset(key);
    if (stored && stored.updatedAt >= updatedAt) {
      const parsed = parseJsonList(kind, stored.json);
      if (parsed.length > 0 || list.length === 0) {
        list = parsed;
        updatedAt = stored.updatedAt;
        hasValue = true;
      }
    }
  } catch { /* ignore */ }
  return { list, updatedAt, hasValue };
}

function emitChanged(): void {
  try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
  try { window.dispatchEvent(new Event('bizdata-hydrated')); } catch { /* ignore */ }
}

function markLocalWrite(key: string): number {
  const ts = Date.now();
  try { nativeSet(`${key}_ts`, String(ts)); } catch { /* ignore */ }
  return ts;
}

function persistLocalValue(key: string, value: string, ts: number): void {
  try { saveDatasetAt(key, value, ts); } catch { /* ignore */ }
}

function markDirty(key: string): void {
  try { nativeSet(`${DIRTY_PREFIX}${key}`, '1'); } catch { /* ignore */ }
}

function clearDirty(key: string): void {
  try { localStorage.removeItem(`${DIRTY_PREFIX}${key}`); } catch { /* ignore */ }
}

/**
 * 明确授权一次用户主动发起的记录删除提交。
 *
 * 商品页、订单页刚打开时 dataSource 初始为空；这个空状态只能用于渲染，不能代表用户
 * 删除了服务器上的全部记录。只有删除操作确认删到最后一条时，页面才调用本函数。
 * 授权短时有效并在成功提交后清除，避免旧空状态在后续刷新中被误当成删除。
 */
export function authorizeBusinessRecordDeletion(key: string, removedIds: string[]): void {
  if (!isBusinessRecordKey(key)) return;
  const ids = Array.from(new Set((removedIds || []).map(id => String(id || '').trim()).filter(Boolean)));
  if (ids.length === 0) return;
  const authKey = `${DELETE_AUTH_PREFIX}${key}`;
  try {
    const previous = JSON.parse(localStorage.getItem(authKey) || '{}');
    const oldIds = Array.isArray(previous?.ids) ? previous.ids.map((id: any) => String(id)) : [];
    nativeSet(authKey, JSON.stringify({
      ts: Date.now(),
      ids: Array.from(new Set([...oldIds, ...ids])),
    }));
  } catch {
    try { nativeSet(authKey, JSON.stringify({ ts: Date.now(), ids })); } catch { /* ignore */ }
  }
}

function authorizedDeletionIds(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(`${DELETE_AUTH_PREFIX}${key}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    const ts = Number(parsed?.ts) || 0;
    if (!ts || Date.now() - ts > DELETE_AUTH_TTL_MS) {
      localStorage.removeItem(`${DELETE_AUTH_PREFIX}${key}`);
      return new Set();
    }
    return new Set(Array.isArray(parsed?.ids) ? parsed.ids.map((id: any) => String(id)) : []);
  } catch { /* ignore */ }
  return new Set();
}

function clearBusinessRecordDeletionAuthorization(key: string): void {
  try { localStorage.removeItem(`${DELETE_AUTH_PREFIX}${key}`); } catch { /* ignore */ }
}

function savedServerVersion(key: string): number {
  try { return Number(localStorage.getItem(`${VERSION_PREFIX}${key}`) || 0) || 0; } catch { return 0; }
}

function saveServerVersion(key: string, version: number): void {
  if (!(Number(version) > 0)) return;
  try { nativeSet(`${VERSION_PREFIX}${key}`, String(Math.floor(Number(version)))); } catch { /* ignore */ }
}

function chunkUpserts(list: any[]): any[][] {
  const chunks: any[][] = [];
  let current: any[] = [];
  let chars = 0;
  for (const record of list) {
    let size = 0;
    try { size = JSON.stringify(record).length; } catch { size = 0; }
    if (current.length >= 500 || (current.length > 0 && chars + size > 1_500_000)) {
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

async function postBatch(
  kind: BusinessRecordKind,
  owner: string,
  upserts: any[],
  deletes: string[],
  positions: Record<string, number>,
  order: string[] | undefined,
  updatedAt: number,
  allowBulkDelete = false,
): Promise<any[]> {
  const request = (path: 'sync' | 'batch') => fetchWithTimeout(`${API_BASE}/bizdata/${kind}/${path}`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ owner, upserts, deletes, positions, order, updatedAt, allowBulkDelete }),
  }, 30000);
  // 部分代理/CDN 会单独拦截名为 batch 的 POST 路径并返回 405。sync 与 batch 服务端语义完全一致，
  // 优先走 sync；老服务端部署尚未完成时再回退 batch。
  let res = await request('sync');
  if (res.status === 404 || res.status === 405) res = await request('batch');
  if (!res.ok) {
    const message = `bizdata ${kind} batch ${res.status}`;
    if ([400, 401, 403, 404, 409, 422].includes(res.status)) {
      throw new PermanentBusinessRecordError(message);
    }
    throw new Error(message);
  }
  const body = await res.json().catch(() => null);
  if (body?.code !== 200) throw new Error(`bizdata ${kind} batch invalid response`);
  const rejected = Array.isArray(body?.data?.rejected) ? body.data.rejected : [];
  if (rejected.length > 0) {
    try {
      console.warn('[bizdata] 部分记录被服务端拒绝:', rejected);
      window.dispatchEvent(new CustomEvent('bizdata-push-rejected', { detail: rejected }));
    } catch { /* ignore */ }
  }
  return rejected;
}

async function fetchRecordSnapshotFromServer(
  kind: BusinessRecordKind,
  owner: string,
): Promise<BusinessRecordSnapshot> {
  const serverList: any[] = [];
  const sortOrders: Record<string, number> = {};
  let offset = 0;
  let total = 0;
  let serverUpdatedAt = 0;
  let hasMore = true;
  while (hasMore) {
    const res = await fetchWithTimeout(
      `${API_BASE}/bizdata/${kind}/snapshot?owner=${encodeURIComponent(owner)}&limit=20000&offset=${offset}`,
      { headers: authHeaders(), cache: 'no-store' },
      30000,
    );
    if (!res.ok) throw new Error(`bizdata ${kind} snapshot ${res.status}`);
    const body = await res.json();
    if (body?.code !== 200 || !body?.data) throw new Error(`bizdata ${kind} snapshot invalid response`);
    const page = normalizeList(kind, body.data.list);
    serverList.push(...page);
    if (body.data.sortOrders && typeof body.data.sortOrders === 'object') {
      Object.entries(body.data.sortOrders).forEach(([key, value]) => {
        if (key) sortOrders[key] = Number(value) || 0;
      });
    }
    total = Number(body.data.total) || serverList.length;
    serverUpdatedAt = Math.max(serverUpdatedAt, Number(body.data.updatedAt) || 0);
    hasMore = !!body.data.hasMore && page.length > 0;
    offset += page.length;
  }
  const normalized = normalizeList(kind, serverList);
  normalized.forEach((record, index) => {
    const key = recordKeyOf(kind, record);
    if (key && sortOrders[key] === undefined) sortOrders[key] = index;
  });
  return {
    list: normalized,
    total: Math.max(total, normalized.length),
    updatedAt: serverUpdatedAt,
    hasMore: false,
    sortOrders,
  };
}

async function fetchRecordChangesFromServer(
  kind: BusinessRecordKind,
  owner: string,
  since: number,
): Promise<{
  list: any[];
  deletes: string[];
  sortOrders: Record<string, number>;
  total: number;
  updatedAt: number;
}> {
  const changed: any[] = [];
  const deletes: string[] = [];
  const sortOrders: Record<string, number> = {};
  let offset = 0;
  let total = 0;
  let cursor = Number(since) || 0;
  let hasMore = true;
  while (hasMore) {
    const res = await fetchWithTimeout(
      `${API_BASE}/bizdata/${kind}/snapshot?owner=${encodeURIComponent(owner)}`
      + `&since=${encodeURIComponent(String(cursor))}&limit=20000&offset=${offset}`,
      { headers: authHeaders(), cache: 'no-store' },
      30000,
    );
    if (!res.ok) throw new Error(`bizdata ${kind} changes ${res.status}`);
    const body = await res.json();
    if (body?.code !== 200 || !body?.data) throw new Error(`bizdata ${kind} changes invalid response`);
    const page = normalizeList(kind, body.data.list);
    changed.push(...page);
    if (Array.isArray(body.data.deletes)) {
      body.data.deletes.forEach((key: any) => {
        const value = String(key || '');
        if (value) deletes.push(value);
      });
    }
    if (body.data.sortOrders && typeof body.data.sortOrders === 'object') {
      Object.entries(body.data.sortOrders).forEach(([key, value]) => {
        if (key) sortOrders[key] = Number(value) || 0;
      });
    }
    total = Number(body.data.total) || total;
    cursor = Math.max(cursor, Number(body.data.updatedAt) || 0);
    const count = Number(body.data.count) || (
      page.length + (Array.isArray(body.data.deletes) ? body.data.deletes.length : 0)
    );
    hasMore = !!body.data.hasMore && count > 0;
    offset += count;
  }
  return {
    list: normalizeList(kind, changed),
    deletes: Array.from(new Set(deletes)),
    sortOrders,
    total,
    updatedAt: cursor,
  };
}

async function pushValue(key: string, value: string): Promise<boolean> {
  const kind = businessRecordKindOf(key);
  const owner = ownerOfBusinessRecordKey(key);
  if (!kind || !owner || !getSessionOwner()) return false;
  if (kind === 'products' && owner !== getSessionOwner()) return false;
  const existing = pushInFlight.get(key);
  if (existing) {
    pending.set(key, { value, timer: null, retrying: true });
    return existing;
  }

  const task = (async () => {
    let list = parseJsonList(kind, value);
    let base = recent.get(key);
    if (!base) {
      try {
        const server = await fetchRecordSnapshotFromServer(kind, owner);
        setRecent(key, kind, server.list, server.sortOrders, server.updatedAt);
        base = recent.get(key);
      } catch {
        // 跨租户推单允许没有对方订单桶的读取权；以空基线提交，
        // 服务端会逐行只接受 pushRef/采购商凭证指向当前租户的记录。
        if (kind === 'orders' && owner !== getSessionOwner()) {
          setRecent(key, kind, []);
          base = recent.get(key);
        }
        // 其他场景离线时保留本地镜像，后续重试。
      }
    }
    if (!base) {
      if (owner === getSessionOwner() || kind === 'orders') {
        pending.set(key, { value, timer: setTimeout(() => { void flushPending(key); }, 3000), retrying: true });
      }
      return false;
    }

    const baseRows = base.byKey.size;
    const nextByKey = rowsByKey(kind, list);
    const crossTarget = owner !== getSessionOwner();
    const upserts = list.filter((record) => {
      if (kind === 'orders' && crossTarget && !orderRecordOwnedByActor(record)) return false;
      const recKey = recordKeyOf(kind, record);
      return !!recKey && JSON.stringify(base!.byKey.get(recKey)) !== JSON.stringify(record);
    });
    const rawDeletes = Array.from(base.byKey.keys()).filter((recKey) => {
      if (nextByKey.has(recKey)) return false;
      if (kind === 'orders' && crossTarget) return orderRecordOwnedByActor(base!.byKey.get(recKey));
      return true;
    });
    const authorizedIds = authorizedDeletionIds(key);
    const deletes = rawDeletes.filter(id => authorizedIds.has(id));
    const suppressedDeletes = rawDeletes.filter(id => !authorizedIds.has(id));
    const deletionAuthorized = rawDeletes.length > 0 && suppressedDeletes.length === 0;
    if (list.length === 0 && baseRows > 0 && !deletionAuthorized) {
      // 初始空白/缓存缺失决不能解释成“删除全部记录”，且授权必须覆盖本次将删除的每个主键。
      // 清掉这个伪脏标记，后续水合会用服务器快照恢复页面；真正删除最后一条时由页面显式授权。
      const queued = pending.get(key);
      if (queued) pending.delete(key);
      clearDirty(key);
      console.warn('[bizdata] 已阻止未确认的整表清空', key);
      return false;
    }
    // 普通编辑只代表用户修改已知行，不能把“本机镜像暂时缺少的行”推断为删除。
    // 例如另一个浏览器刚新增订单、本机尚未水合时保存一条旧订单，旧实现会把新订单一起提交成墓碑，
    // 后续新增数据就会被服务端永久隐藏直到强制刷新。未被用户显式授权的缺失行一律按服务端基线并回。
    let effectiveList = list;
    if (suppressedDeletes.length > 0) {
      const suppressed = new Set(suppressedDeletes);
      const seen = new Set<string>();
      const merged: any[] = [];
      list.forEach((record) => {
        const recKey = recordKeyOf(kind, record);
        if (!recKey) return;
        if (suppressed.has(recKey)) {
          const previous = base!.byKey.get(recKey);
          if (previous) merged.push(previous);
        } else {
          merged.push(record);
        }
        seen.add(recKey);
      });
      base!.byKey.forEach((record, recKey) => {
        if (suppressed.has(recKey) && !seen.has(recKey)) merged.push(record);
      });
      effectiveList = normalizeList(kind, merged);
    }
    const nextSignature = orderSignature(kind, effectiveList);
    const order = nextSignature !== base.orderSignature
      ? effectiveList.map(record => recordKeyOf(kind, record)).filter(Boolean)
      : undefined;
    if (upserts.length === 0 && deletes.length === 0 && !order) {
      setRecent(key, kind, effectiveList);
      if (suppressedDeletes.length > 0) {
        writeMirror(key, effectiveList, Date.now());
        emitChanged();
      }
      lastSeenValue.set(key, JSON.stringify(effectiveList));
      return true;
    }

    const positions: Record<string, number> = {};
    const upsertKeys = new Set(upserts.map(record => recordKeyOf(kind, record)).filter(Boolean));
    effectiveList.forEach((record, index) => {
      const recKey = recordKeyOf(kind, record);
      if (recKey && upsertKeys.has(recKey)) positions[recKey] = index;
    });
    const baseTs = Math.max(Date.now(), (lastSentAt.get(key) || 0) + 1);
    lastSentAt.set(key, baseTs);
    try {
      const rejected: any[] = [];
      const chunks = chunkUpserts(upserts);
      for (const chunk of chunks) {
        rejected.push(...await postBatch(kind, owner, chunk, [], positions, undefined, baseTs, deletionAuthorized));
      }
      for (let i = 0; i < deletes.length; i += 1000) {
        rejected.push(...await postBatch(kind, owner, [], deletes.slice(i, i + 1000), positions, undefined, baseTs, deletionAuthorized));
      }
      if (order) rejected.push(...await postBatch(kind, owner, [], [], {}, order, baseTs, deletionAuthorized));
      if (rejected.length > 0) throw new PermanentBusinessRecordError(`bizdata ${kind} rejected ${rejected.length}`);
      setRecent(key, kind, effectiveList);
      if (suppressedDeletes.length > 0) {
        writeMirror(key, effectiveList, baseTs);
        emitChanged();
      }
      lastSeenValue.set(key, JSON.stringify(effectiveList));
      clearDirty(key);
      clearBusinessRecordDeletionAuthorization(key);
      return true;
    } catch (err) {
      if (isPermanentBusinessError(err)) {
        try {
          window.dispatchEvent(new CustomEvent('bizdata-push-rejected', { detail: [{ reason: err.message }] }));
        } catch { /* ignore */ }
        return false;
      }
      const current = pending.get(key);
      if (!current || current.value === value) {
        pending.set(key, { value, timer: setTimeout(() => { void flushPending(key); }, 3000), retrying: true });
      }
      return false;
    }
  })().finally(() => {
    if (pushInFlight.get(key) === task) pushInFlight.delete(key);
    const next = pending.get(key);
    if (next && !next.timer && next.retrying) {
      const currentValue = next.value;
      pending.delete(key);
      setTimeout(() => { void pushValue(key, currentValue); }, 0);
    }
  });
  pushInFlight.set(key, task);
  return task;
}

/**
 * 只向权威记录表提交本次新增/修改的行。
 *
 * 回收站恢复只涉及少量商品，不能为此先读取完整商品表、再整表写回镜像。
 * 若当前会话已有商品快照，则同步更新该快照；否则服务端记录表仍是唯一真源，
 * 商品页面下次按记录级快照水合即可。
 */
export async function upsertBusinessRecords(
  kind: BusinessRecordKind,
  owner: string,
  records: any[],
): Promise<boolean> {
  if (!owner || !Array.isArray(records) || records.length === 0) return false;
  if (kind === 'products' && owner !== getSessionOwner()) return false;
  const key = legacyBusinessRecordKey(kind, owner);
  const upserts = normalizeList(kind, records);
  if (upserts.length === 0) return false;

  const baseTs = Math.max(Date.now(), (lastSentAt.get(key) || 0) + 1);
  lastSentAt.set(key, baseTs);
  const positions = Object.fromEntries(
    upserts.map((record, index) => [recordKeyOf(kind, record), index]).filter(([id]) => !!id),
  );
  try {
    const rejected = await postBatch(
      kind,
      owner,
      upserts,
      [],
      positions,
      undefined,
      baseTs,
      false,
    );
    if (rejected.length > 0) return false;

    const current = recent.get(key);
    if (current) {
      const restoredIds = new Set(upserts.map(record => recordKeyOf(kind, record)).filter(Boolean));
      const unchanged = Array.from(current.byKey.values()).filter(record => {
        const id = recordKeyOf(kind, record);
        return !!id && !restoredIds.has(id);
      });
      const merged = [...upserts, ...unchanged];
      const sortOrders = Object.fromEntries(
        merged.map((record, index) => [recordKeyOf(kind, record), index]).filter(([id]) => !!id),
      );
      const updatedAt = Math.max(current.serverVersion, baseTs);
      writeMirror(key, merged, updatedAt);
      setRecent(key, kind, merged, sortOrders, updatedAt);
      saveServerVersion(key, updatedAt);
      lastSeenValue.set(key, JSON.stringify(merged));
      emitChanged();
    }
    return true;
  } catch {
    return false;
  }
}

export interface CreatedOrderRecord {
  orderNo: string;
  record: any;
  updatedAt: number;
}

/**
 * 新增订单由服务端分配正式 MC 编号。
 * 客户端不得在保存前猜测编号，否则两个浏览器并发新增或网络延迟时会拿到相同订单号。
 */
export async function createOrderOnServer(
  owner: string,
  record: Record<string, any>,
): Promise<CreatedOrderRecord | null> {
  if (!owner || !record || owner !== getSessionOwner()) return null;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/bizdata/orders/create`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ owner, record }),
    }, 30000);
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    const created = body?.data;
    if (body?.code !== 200 || !created?.record || !created?.orderNo) return null;
    const key = legacyBusinessRecordKey('orders', owner);
    const current = recent.get(key);
    if (current) {
      const createdKey = recordKeyOf('orders', created.record);
      const rows = [
        created.record,
        // 同号双生行（key/id 分裂行以 orderNo 命中新号）一并剔除，避免镜像里新单出现两行
        ...Array.from(current.byKey.values()).filter(row =>
          recordKeyOf('orders', row) !== createdKey
          && String(row?.orderNo || '') !== String(created.orderNo)),
      ];
      const sortOrders = Object.fromEntries(
        rows.map((row, index) => [recordKeyOf('orders', row), index]).filter(([id]) => !!id),
      );
      const version = Number(created.updatedAt) || Date.now();
      writeMirror(key, rows, version);
      setRecent(key, 'orders', rows, sortOrders, version);
      saveServerVersion(key, version);
      lastSeenValue.set(key, JSON.stringify(rows));
      emitChanged();
    }
    return {
      orderNo: String(created.orderNo),
      record: created.record,
      updatedAt: Number(created.updatedAt) || Date.now(),
    };
  } catch {
    return null;
  }
}

async function flushPending(key: string): Promise<void> {
  const item = pending.get(key);
  if (!item) return;
  pending.delete(key);
  await pushValue(key, item.value);
}

/** 从记录级 API 拉取快照并水合兼容镜像。 */
export function hydrateBusinessRecord(key: string, force = false): Promise<BusinessRecordSnapshot> {
  const kind = businessRecordKindOf(key);
  const owner = ownerOfBusinessRecordKey(key);
  if (!kind || !owner) {
    return Promise.resolve({ list: [], total: 0, updatedAt: 0, hasMore: false, sortOrders: {} });
  }
  const existing = loadInFlight.get(key);
  if (existing) {
    if (!force) return existing;
    // 服务端通知可能在旧请求发起后才落库。强制刷新不能直接复用旧 in-flight，
    // 否则这次通知会被旧请求“吞掉”，只能等下一轮 60 秒轮询。
    return existing
      .catch(() => null)
      .then(() => hydrateBusinessRecord(key, true));
  }
  const task = (async () => {
    let previous = recent.get(key);
    if (!previous) {
      const cached = await localSnapshot(key, kind);
      const version = savedServerVersion(key);
      if (cached.hasValue && version > 0) {
        setRecent(key, kind, cached.list, undefined, version);
        previous = recent.get(key);
      }
    }
    if (previous) {
      const changes = await fetchRecordChangesFromServer(kind, owner, previous.serverVersion);
      const mergedByKey = new Map(previous.byKey);
      changes.deletes.forEach(recKey => mergedByKey.delete(recKey));
      changes.list.forEach((record) => {
        const recKey = recordKeyOf(kind, record);
        if (recKey) mergedByKey.set(recKey, record);
      });
      const mergedSortOrders = { ...previous.sortOrders, ...changes.sortOrders };
      changes.deletes.forEach((recKey) => { delete mergedSortOrders[recKey]; });
      const mergedList = Array.from(mergedByKey.values()).sort((a, b) => {
        const ak = recordKeyOf(kind, a);
        const bk = recordKeyOf(kind, b);
        return (mergedSortOrders[ak] ?? Number.MAX_SAFE_INTEGER)
          - (mergedSortOrders[bk] ?? Number.MAX_SAFE_INTEGER);
      });
      let dirty = false;
      try { dirty = localStorage.getItem(`${DIRTY_PREFIX}${key}`) === '1'; } catch { /* ignore */ }
      let staleUnauthorizedEmpty = false;
      if (dirty) {
        const local = await localSnapshot(key, kind);
        const authorizedIds = authorizedDeletionIds(key);
        staleUnauthorizedEmpty = local.hasValue
          && local.list.length === 0
          && mergedList.length > 0
          && !mergedList.every(row => authorizedIds.has(recordKeyOf(kind, row)));
        if (staleUnauthorizedEmpty) {
          // 本机保存了启动阶段的空数组，不能把它当作删除操作。
          clearDirty(key);
          dirty = false;
        } else if (local.hasValue) {
          const ok = await pushValue(key, JSON.stringify(local.list));
          lastSeenValue.set(key, JSON.stringify(local.list));
          return {
            list: local.list,
            total: local.list.length,
            updatedAt: Math.max(changes.updatedAt, local.updatedAt),
            hasMore: false,
            sortOrders: mergedSortOrders,
          };
        }
      }
      if (!dirty && mergedList.length !== changes.total) {
        // 本机游标或缓存不完整（可能是清理/换库），自动退回一次全量校准。
        const full = await fetchRecordSnapshotFromServer(kind, owner);
        const changed = writeMirror(key, full.list, full.updatedAt);
        setRecent(key, kind, full.list, full.sortOrders, full.updatedAt);
        saveServerVersion(key, full.updatedAt);
        lastSeenValue.set(key, JSON.stringify(full.list));
        if (changed) emitChanged();
        return full;
      }
      setRecent(key, kind, mergedList, mergedSortOrders, changes.updatedAt);
      saveServerVersion(key, changes.updatedAt);

      const changed = changes.list.length > 0 || changes.deletes.length > 0 || staleUnauthorizedEmpty;
      if (changed) {
        writeMirror(key, mergedList, changes.updatedAt);
        emitChanged();
      }
      lastSeenValue.set(key, JSON.stringify(mergedList));
      return {
        list: mergedList,
        total: changes.total || mergedList.length,
        updatedAt: changes.updatedAt,
        hasMore: false,
        sortOrders: mergedSortOrders,
      };
    }

    const snapshot = await fetchRecordSnapshotFromServer(kind, owner);
    const normalizedServer = snapshot.list;

    const local = await localSnapshot(key, kind);
    const authorizedIds = authorizedDeletionIds(key);
    const localEmptyAuthorized = local.list.length === 0
      && normalizedServer.length > 0
      && normalizedServer.every(row => authorizedIds.has(recordKeyOf(kind, row)));
    const localIsUnsaved = local.hasValue && (
      (local.list.length > 0 && normalizedServer.length === 0)
      || (local.list.length > 0 && local.updatedAt > snapshot.updatedAt + 1000)
      || (localEmptyAuthorized && local.updatedAt > snapshot.updatedAt + 1000)
    );
    if (localIsUnsaved) {
      setRecent(key, kind, normalizedServer, snapshot.sortOrders, snapshot.updatedAt);
      saveServerVersion(key, snapshot.updatedAt);
      const ok = await pushValue(key, JSON.stringify(local.list));
      if (!ok) {
        snapshot.list = local.list;
        snapshot.updatedAt = Math.max(snapshot.updatedAt, local.updatedAt);
      } else {
        snapshot.list = local.list;
        snapshot.updatedAt = Math.max(snapshot.updatedAt, Date.now());
        clearDirty(key);
      }
    } else {
      const changed = writeMirror(key, normalizedServer, snapshot.updatedAt);
      const previousJson = recent.get(key)?.mirrorJson;
      setRecent(key, kind, normalizedServer, snapshot.sortOrders, snapshot.updatedAt);
      saveServerVersion(key, snapshot.updatedAt);
      clearDirty(key);
      if (changed || previousJson !== JSON.stringify(normalizedServer)) emitChanged();
    }
    lastSeenValue.set(key, JSON.stringify(snapshot.list));
    return snapshot;
  })().finally(() => {
    if (loadInFlight.get(key) === task) loadInFlight.delete(key);
  });
  loadInFlight.set(key, task);
  return task;
}

/** 页面路由需要哪些旧键，就只拉对应的记录快照，不恢复启动时全量大表下载。 */
export async function hydrateBusinessRecordsForPath(path: string, force = false): Promise<number> {
  const owner = getSessionOwner();
  if (!owner) return 0;
  const identity = { username: getSessionUsername(), owner };
  let changed = 0;
  await Promise.all((Object.keys(LEGACY_PREFIX) as BusinessRecordKind[]).map(async (kind) => {
    const key = legacyBusinessRecordKey(kind, owner);
    if (!isKeyInPathScope(key, path, identity)) return;
    try {
      await hydrateBusinessRecord(key, force);
      changed++;
    } catch { /* 离线时保留本机镜像 */ }
  }));
  return changed;
}

/** Storage.setItem 钩子：同一键只保留最新版本，发送时再做行级 diff。 */
export function scheduleBusinessRecordUpload(key: string, value: string): void {
  if (!isBusinessRecordKey(key) || !ownerOfBusinessRecordKey(key) || lastSeenValue.get(key) === value) return;
  const ts = markLocalWrite(key);
  persistLocalValue(key, value, ts);
  markDirty(key);
  const prev = pending.get(key);
  if (prev?.timer) clearTimeout(prev.timer);
  const timer = setTimeout(() => { void flushPending(key); }, 800);
  pending.set(key, { value, timer, retrying: false });
}

export function flushBusinessRecordUpload(key: string, value: string): void {
  if (!isBusinessRecordKey(key) || !ownerOfBusinessRecordKey(key)) return;
  const ts = markLocalWrite(key);
  persistLocalValue(key, value, ts);
  markDirty(key);
  const prev = pending.get(key);
  if (prev?.timer) clearTimeout(prev.timer);
  pending.delete(key);
  void pushValue(key, value);
}

export async function flushBusinessRecordUploadAsync(key: string, value: string): Promise<boolean> {
  if (!isBusinessRecordKey(key) || !ownerOfBusinessRecordKey(key)) return false;
  const ts = markLocalWrite(key);
  persistLocalValue(key, value, ts);
  markDirty(key);
  let current = value;
  let ok = false;
  // 若调用前已有一次上传在途，先等在途请求结束，再继续提交本次最新完整快照。
  for (let i = 0; i < 5; i++) {
    const queued = pending.get(key);
    if (queued?.timer) clearTimeout(queued.timer);
    pending.delete(key);
    ok = await pushValue(key, current);
    const next = pending.get(key);
    if (!next) return ok;
    // pushValue 已把“本次相同内容”安排为延迟补传。旧实现会立刻删掉这个计时器并连续空转，
    // 五次后彻底丢失自动重试，表现为提示“服务器尚未确认”，只有刷新页面才补传。
    if (next.value === current) return ok;
    if (next.timer) clearTimeout(next.timer);
    pending.delete(key);
    current = next.value;
  }
  return ok;
}

export async function loadBusinessRecordList(kind: BusinessRecordKind, owner: string): Promise<any[]> {
  const key = legacyBusinessRecordKey(kind, owner);
  try {
    const snapshot = await hydrateBusinessRecord(key, true);
    return snapshot.list;
  } catch {
    return parseJsonList(kind, (() => {
      try { return localStorage.getItem(key); } catch { return null; }
    })());
  }
}

let retryInstalled = false;
async function flushPersistedDirtyRecords(): Promise<void> {
  if (!getSessionOwner()) return;
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const marker = localStorage.key(i);
      if (marker && marker.startsWith(DIRTY_PREFIX)) keys.push(marker.slice(DIRTY_PREFIX.length));
    }
  } catch { return; }
  for (const key of keys) {
    try {
      const local = await localSnapshot(key, businessRecordKindOf(key) || 'products');
      if (!local.hasValue) { clearDirty(key); continue; }
      await pushValue(key, JSON.stringify(local.list));
    } catch { /* 保留脏标记，下次联网重试 */ }
  }
}

export function installBusinessRecordSync(): void {
  if (retryInstalled) return;
  retryInstalled = true;
  const kick = () => {
    for (const key of Array.from(pending.keys())) void flushPending(key);
    void flushPersistedDirtyRecords();
  };
  try { window.addEventListener('online', kick); } catch { /* ignore */ }
  try {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') kick();
    });
  } catch { /* ignore */ }
  try { setInterval(kick, 30000); } catch { /* ignore */ }
  try { setTimeout(kick, 1500); } catch { /* ignore */ }
}
