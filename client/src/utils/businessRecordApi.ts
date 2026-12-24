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
import { pruneTombstoneIds } from './shrinkRegistry';
import { normalizeOrderRecord } from './orderRepair';

export type BusinessRecordKind = 'products' | 'orders' | 'bills' | 'purchases';

export interface BusinessRecordSnapshot {
  list: any[];
  total: number;
  updatedAt: number;
  hasMore: boolean;
  sortOrders: Record<string, number>;
}

// 这里的前缀必须等于页面真正的 dataStorageKey（ModuleChildPage 按 `pageData_${moduleKey}_${childKey}_${owner}`
// 拼键，销售管理-订单管理即 pageData_sales_order-manage_）。曾误写成 pageData_sales-order-manage_，
// 记录级真表因此落进一个没人读的旁桶：推送方显示成功、供应商页面永远看不到这张单。
const LEGACY_PREFIX: Record<BusinessRecordKind, string> = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales_order-manage_',
  bills: 'pageData_customer_bill-detail_',
  purchases: 'purchaser_bills_',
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
    const request = (target: string) => fetch(target, {
      ...init,
      cache: 'no-store',
      signal: controller.signal,
    });
    let response = await request(url);
    // 即使旧代理仍忽略 no-store 返回 304，也加一次性随机参数真取响应体。
    // BusinessRecordApi 的调用方把 304 视为失败，不能让它继续表现为“账单为空”。
    if (response.status === 304 && (!init.method || String(init.method).toUpperCase() === 'GET')) {
      const separator = url.includes('?') ? '&' : '?';
      response = await request(`${url}${separator}_nc=${Date.now()}`);
    }
    return response;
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
    let record = key ? { ...original } : { ...original, key: autoRecordKey(kind, original) };
    if (kind === 'orders') record = normalizeOrderRecord(record);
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

/**
 * 跨租户写入时判定“这一行是不是我有权动的”。
 * 订单靠 pushRef 尾段或采购商凭证，采购账单靠供应商凭证（写入方是供应商）。
 * 服务端有同一口径的凭证门禁（recordReferencesRoot），本端先过一道避开无谓的 rejected。
 */
function recordOwnedByActor(kind: BusinessRecordKind, record: any): boolean {
  if (!record || typeof record !== 'object') return false;
  const identities = [getSessionOwner(), getSessionUsername()].filter(Boolean);
  const pushRef = String(record.pushRef || '');
  const at = pushRef.lastIndexOf('@');
  if (at > 0 && identities.includes(pushRef.slice(at + 1))) return true;
  const fields = kind === 'purchases'
    ? ['supplierUsername', 'createdByUsername']
    : ['purchaserUsername', 'buyerUsername', 'customerUsername', 'createdByUsername'];
  return fields.some(field => identities.includes(String(record[field] || '')));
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

/**
 * 本地兼容镜像是否已经和这份清单脱节。
 *
 * 存储配额的兜底清理会按体积整键删除大表镜像（见 storageQuota.emergencyFreeSpace），
 * 但内存基线仍然完整。此时若只按「服务端有没有新变化」决定是否回写镜像，页面就会
 * 长期读到空镜像而显示空白；更糟的是刷新后仍走同一增量分支，只有清掉缓存才恢复。
 */
function mirrorDiverges(key: string, list: any[]): boolean {
  try { return localStorage.getItem(key) !== JSON.stringify(list); } catch { return false; }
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

/** 只消费本次已成功提交的删除授权，其他并发保存不能把尚未提交的授权一并清掉。 */
function consumeBusinessRecordDeletionAuthorization(key: string, consumedIds: string[]): void {
  const consumed = new Set((consumedIds || []).map(id => String(id || '').trim()).filter(Boolean));
  if (consumed.size === 0) return;
  const authKey = `${DELETE_AUTH_PREFIX}${key}`;
  try {
    const parsed = JSON.parse(localStorage.getItem(authKey) || '{}');
    const remaining = (Array.isArray(parsed?.ids) ? parsed.ids : [])
      .map((id: any) => String(id || '').trim())
      .filter((id: string) => id && !consumed.has(id));
    if (remaining.length > 0) {
      nativeSet(authKey, JSON.stringify({ ts: Number(parsed?.ts) || Date.now(), ids: Array.from(new Set(remaining)) }));
    } else {
      localStorage.removeItem(authKey);
    }
  } catch { /* ignore */ }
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

interface BatchOutcome {
  written: number;
  rejected: any[];
  resurrectBlocked: string[];
  deleteMisses: string[];
  existedKeys: string[];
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
  reviveKeys: string[] = [],
  insertOnly = false,
): Promise<BatchOutcome> {
  const payload: Record<string, any> = { owner, upserts, deletes, positions, order, updatedAt, allowBulkDelete };
  // 只有回收站恢复这类明确要求“把已删除的行写回来”的请求才带 reviveKeys；
  // 普通整表回推一律被服务端墓碑守卫拦下，防止陈旧副本撤销别人的删除。
  if (reviveKeys.length > 0) payload.reviveKeys = reviveKeys;
  // 只新增：服务端已存在的行直接跳过，用于“往对方桶里追加一单”而不必先读对方整桶。
  if (insertOnly) payload.insertOnly = true;
  const request = (path: 'sync' | 'batch') => fetchWithTimeout(`${API_BASE}/bizdata/${kind}/${path}`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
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
  const written = Number(body?.data?.written) || 0;
  if (rejected.length > 0) {
    try {
      console.warn('[bizdata] 部分记录被服务端拒绝:', rejected);
      window.dispatchEvent(new CustomEvent('bizdata-push-rejected', { detail: rejected }));
    } catch { /* ignore */ }
  }
  const resurrectBlocked = Array.isArray(body?.data?.resurrectBlocked)
    ? body.data.resurrectBlocked.map((key: any) => String(key || '')).filter(Boolean)
    : [];
  const deleteMisses = Array.isArray(body?.data?.deleteMisses)
    ? body.data.deleteMisses.map((key: any) => String(key || '')).filter(Boolean)
    : [];
  const existedKeys = Array.isArray(body?.data?.existedKeys)
    ? body.data.existedKeys.map((key: any) => String(key || '')).filter(Boolean)
    : [];
  return { written, rejected, resurrectBlocked, deleteMisses, existedKeys };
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
      { headers: authHeaders() },
      30000,
    );
    if (!res.ok) {
      const err: any = new Error(`bizdata ${kind} snapshot ${res.status}`);
      err.status = res.status;
      throw err;
    }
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
      { headers: authHeaders() },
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
      } catch (err: any) {
        // 跨租户推单允许没有对方订单桶的读取权；以空基线提交，
        // 服务端会逐行只接受 pushRef/采购商凭证指向当前租户的记录。
        if (kind === 'orders' && owner !== getSessionOwner()) {
          setRecent(key, kind, []);
          base = recent.get(key);
        } else if (owner !== getSessionOwner() && [400, 401, 403, 404].includes(Number(err?.status))) {
          // 跨租户键确定没有读取权（合作关系已解除/从未建立）：这份本地副本既无法做行级
          // 比对也无处可推，留着脏标记只会每 30 秒重跑一次注定失败的快照下载。
          const queued = pending.get(key);
          if (queued) pending.delete(key);
          clearDirty(key);
          console.warn('[bizdata] 跨租户记录无读取权限，已放弃本次补传', key);
        }
        // 其他场景离线时保留本地镜像，后续重试。
      }
    }
    if (!base) {
      if (owner === getSessionOwner() || kind === 'orders' || kind === 'purchases') {
        pending.set(key, { value, timer: setTimeout(() => { void flushPending(key); }, 3000), retrying: true });
      }
      return false;
    }

    const baseRows = base.byKey.size;
    const crossTarget = owner !== getSessionOwner();
    const authorizedIds = authorizedDeletionIds(key);
    let nextByKey = rowsByKey(kind, list);
    let restoredMissingOrder = false;
    if (kind === 'orders') {
      // 旧页面/局部缓存可能没加载到其他电脑刚新增的订单；这些“缺失”绝不能当删除。
      // 未显式授权删除的订单按服务端基线恢复回本地清单，只有授权子单才允许消失。
      const missingUnauthorized = new Set(
        Array.from(base.byKey.keys()).filter(k => !nextByKey.has(k) && !authorizedIds.has(k)),
      );
      if (missingUnauthorized.size > 0) {
        const localByKey = nextByKey;
        const baseOrder = base.orderSignature ? base.orderSignature.split('\u0000').filter(Boolean) : [];
        const ordered: any[] = [];
        baseOrder.forEach((k) => {
          if (localByKey.has(k)) ordered.push(localByKey.get(k));
          else if (missingUnauthorized.has(k)) {
            ordered.push(base!.byKey.get(k));
            restoredMissingOrder = true;
          }
        });
        localByKey.forEach((record, k) => {
          if (!baseOrder.includes(k)) ordered.push(record);
        });
        list = ordered.filter(Boolean);
        nextByKey = rowsByKey(kind, list);
      }
    }
    const upserts = list.filter((record) => {
      // 跨租户只能动带本人凭证的行：别家供应商推给同一采购商的账单不得被本端覆写。
      if (crossTarget && (kind === 'orders' || kind === 'purchases') && !recordOwnedByActor(kind, record)) return false;
      const recKey = recordKeyOf(kind, record);
      return !!recKey && JSON.stringify(base!.byKey.get(recKey)) !== JSON.stringify(record);
    });
    const deletes = Array.from(base.byKey.keys()).filter((recKey) => {
      if (nextByKey.has(recKey)) return false;
      // 采购账单没有删除入口（作废只打 voided 标记、退货靠负数行），把旧数据集
      // 「采购账单桶永不缩水」的不变量原样搬到记录级：本端与跨端一律不申报墓碑。
      if (kind === 'purchases') return false;
      if (kind === 'orders') {
        // 订单没有普通删除入口。旧页面缺少新订单时绝不能把“本机没看到”当成删除，
        // 只有拆分撤回这类操作先显式授权子单 key，才允许申报墓碑。
        if (!authorizedIds.has(recKey)) return false;
        if (crossTarget) return recordOwnedByActor(kind, base!.byKey.get(recKey));
        return true;
      }
      return true;
    });
    const deletionAuthorized = deletes.length > 0 && deletes.every(id => authorizedIds.has(id));
    if (list.length === 0 && baseRows > 0 && !deletionAuthorized) {
      // 初始空白/缓存缺失决不能解释成“删除全部记录”，且授权必须覆盖本次将删除的每个主键。
      // 清掉这个伪脏标记，后续水合会用服务器快照恢复页面；真正删除最后一条时由页面显式授权。
      const queued = pending.get(key);
      if (queued) pending.delete(key);
      clearDirty(key);
      console.warn('[bizdata] 已阻止未确认的整表清空', key);
      return false;
    }
    const nextSignature = orderSignature(kind, list);
    const order = nextSignature !== base.orderSignature
      ? list.map(record => recordKeyOf(kind, record)).filter(Boolean)
      : undefined;
    if (upserts.length === 0 && deletes.length === 0 && !order) {
      setRecent(key, kind, list);
      lastSeenValue.set(key, value);
      if (restoredMissingOrder) writeMirror(key, list, Date.now());
      // 已无任何待提交变化，脏标记必须同时作废：留着它会让每 30 秒的补传永远把这
      // 个键当成待办，并让后续水合长期走“本机内容优先”分支、拒绝采用服务器副本。
      clearDirty(key);
      return true;
    }

    const positions: Record<string, number> = {};
    const upsertKeys = new Set(upserts.map(record => recordKeyOf(kind, record)).filter(Boolean));
    list.forEach((record, index) => {
      const recKey = recordKeyOf(kind, record);
      if (recKey && upsertKeys.has(recKey)) positions[recKey] = index;
    });
    const baseTs = Math.max(Date.now(), (lastSentAt.get(key) || 0) + 1);
    lastSentAt.set(key, baseTs);
    try {
      const rejected: any[] = [];
      const tombstoned = new Set<string>();
      const chunks = chunkUpserts(upserts);
      for (const chunk of chunks) {
        const out = await postBatch(kind, owner, chunk, [], positions, undefined, baseTs, deletionAuthorized);
        rejected.push(...out.rejected);
        out.resurrectBlocked.forEach(id => tombstoned.add(id));
      }
      for (let i = 0; i < deletes.length; i += 1000) {
        const out = await postBatch(kind, owner, [], deletes.slice(i, i + 1000), positions, undefined, baseTs, deletionAuthorized);
        rejected.push(...out.rejected);
      }
      if (order) {
        const out = await postBatch(kind, owner, [], [], {}, order, baseTs, deletionAuthorized);
        rejected.push(...out.rejected);
      }
      if (tombstoned.size > 0) {
        // 服务端把这些行判为“已在其他电脑删除”（转回收站/删除的墓碑）。本机这份陈旧副本
        // 不能再争抢真源：直接按服务端结论收敛镜像，否则脏标记会让它每 30 秒回推一次、
        // 页面永远显示一条别人已经删掉的记录。
        list = list.filter(record => !tombstoned.has(recordKeyOf(kind, record)));
        writeMirror(key, list, baseTs);
        emitChanged();
      }
      if (rejected.length > 0) throw new PermanentBusinessRecordError(`bizdata ${kind} rejected ${rejected.length}`);
      setRecent(key, kind, list);
      lastSeenValue.set(key, JSON.stringify(list));
      if (restoredMissingOrder) writeMirror(key, list, baseTs);
      clearDirty(key);
      consumeBusinessRecordDeletionAuthorization(key, deletes);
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
 * 页面明确发起的记录删除通道，用于商品转回收站等两表联动操作。
 *
 * 不依赖整表 diff 后的异步保存，因此不会被另一笔在途保存清掉删除授权；
 * 只有服务端确认删除后才更新本机镜像和记录级基线。
 */
export async function deleteBusinessRecordsExplicit(
  kind: BusinessRecordKind,
  owner: string,
  ids: string[],
): Promise<boolean> {
  const key = legacyBusinessRecordKey(kind, owner);
  if (!owner || !isBusinessRecordKey(key)) return false;
  if (kind === 'products' && owner !== getSessionOwner()) return false;
  // 采购账单无删除入口：作废/退货均是改行而不是删行，不允许任何调用方给它写墓碑。
  if (kind === 'purchases') return false;
  const deletes = Array.from(new Set((ids || []).map(id => String(id || '').trim()).filter(Boolean)));
  if (deletes.length === 0) return false;

  const baseTs = Math.max(Date.now(), (lastSentAt.get(key) || 0) + 1);
  lastSentAt.set(key, baseTs);
  try {
    for (let i = 0; i < deletes.length; i += 1000) {
      const chunk = deletes.slice(i, i + 1000);
      const out = await postBatch(
        kind,
        owner,
        [],
        chunk,
        {},
        undefined,
        baseTs,
        true,
      );
      if (out.rejected.length > 0) {
        console.warn('[bizdata] 显式删除被服务端拒绝:', out.rejected);
        return false;
      }
      // 页面会为同一行同时上报 key/productKey/id 等多个身份，部分不命中很正常；
      // 但整批一个都没命中只能是删除键口径与服务器 rec_key 对不上，
      // 此时服务器会照样回答“已删 N 条”，绝不能把它当成成功从正式列表移除。
      if (out.deleteMisses.length >= chunk.length) {
        console.warn('[bizdata] 显式删除未命中任何记录:', chunk.slice(0, 5));
        return false;
      }
    }

    const current = recent.get(key);
    if (current) {
      const removed = new Set(deletes);
      const remaining = Array.from(current.byKey.values()).filter(record => {
        const id = recordKeyOf(kind, record);
        return !id || !removed.has(id);
      });
      const sortOrders = Object.fromEntries(
        remaining.map((record, index) => [recordKeyOf(kind, record), index]).filter(([id]) => !!id),
      );
      setRecent(key, kind, remaining, sortOrders, baseTs);
      saveServerVersion(key, baseTs);
      // 必须同时把本机兼容镜像改成删除后的内容。只更新内存基线时，页面上那份尚未
      // 落盘的旧列表（另一个常驻标签页、启动期 IndexedDB 恢复、每 30 秒的脏键补传）
      // 会把已删行当成“新增行”重新 upsert，导致转回收站看起来成功、实际又被写回。
      writeMirror(key, remaining, baseTs);
      lastSeenValue.set(key, JSON.stringify(remaining));
      emitChanged();
    }
    consumeBusinessRecordDeletionAuthorization(key, deletes);
    return true;
  } catch (err: any) {
    console.warn('[bizdata] 显式删除未完成:', err?.message || err);
    return false;
  }
}

/**
 * 只向权威记录表提交本次新增/修改的行。
 *
 * 回收站恢复只涉及少量商品，不能为此先读取完整商品表、再整表写回镜像。
 * 若当前会话已有商品快照，则同步更新该快照；否则服务端记录表仍是唯一真源，
 * 商品页面下次按记录级快照水合即可。
 *
 * insertOnly 用于跨租户追加（如供应商发货后往采购商的采购账单里加一单）：
 * 服务端按 rec_key 跳过已存在的行，因此重复点击/网络重试不会多出一单，
 * 也不必先把对方整桶读回本机。
 */
export async function upsertBusinessRecords(
  kind: BusinessRecordKind,
  owner: string,
  records: any[],
  options: { revive?: boolean; insertOnly?: boolean } = {},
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
    const out = await postBatch(
      kind,
      owner,
      upserts,
      [],
      positions,
      undefined,
      baseTs,
      false,
      // 回收站恢复是唯一合法的复活入口：不带 reviveKeys 时会被服务端墓碑守卫拦下。
      options.revive ? upserts.map(record => recordKeyOf(kind, record)).filter(Boolean) : [],
      !!options.insertOnly,
    );
    if (out.rejected.length > 0) {
      console.warn('[bizdata] 记录恢复被服务端拒绝:', out.rejected);
      return false;
    }
    if (out.resurrectBlocked.length > 0) {
      console.warn('[bizdata] 记录恢复未获放行:', out.resurrectBlocked);
      return false;
    }
    if (options.insertOnly) {
      // 跳过的行已在对方桶里（同一订单重发/重试），仍是幂等成功，不能扰动本机的对方镜像。
      if (out.existedKeys.length > 0) {
        console.log('[bizdata] 跨租户追加命中已有记录，已幂等跳过:', out.existedKeys);
      }
      return out.written > 0 || out.existedKeys.length > 0;
    }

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
      // 转回收站时申报过删除墓碑；恢复后必须作废这些申报，否则页面重载会按
      // “本端已删除”把刚恢复的商品再次过滤掉（恢复后刷新又不见的一条通路）。
      // 作废必须用页面申报时的同一套多口径（key/productKey/productCode/id），
      // 只按行主键匹配会让缺 key 的历史行墓碑残留 7 天。
      pruneTombstoneIds(key, upserts.flatMap((record) => [
        recordKeyOf(kind, record),
        record?.key,
        record?.id,
        record?.productKey,
        record?.productCode,
      ]));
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
  if (existing) return existing;
  const task = (async () => {
    let previous = recent.get(key);
    if (!previous) {
      const cached = await localSnapshot(key, kind);
      const version = savedServerVersion(key);
      // 空镜像不能作为增量基线：它既可能是“真的删空”，也可能只是缓存被清 / 启动期
      // 空态落盘。以空基线做 delta 合并会让下游两道防误删守卫（baseRows > 0、
      // mergedList.length > 0）同时失效，把“服务器有数据、本机一片空白”钉成永久状态。
      // 因此空镜像直接退回下面的全量快照分支，那里按删除授权显式区分这两种情况。
      if (cached.hasValue && cached.list.length > 0 && version > 0) {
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
          // 脏标记只代表“本机还有没推上去的编辑”，不代表服务器上的删除可以作废。
          // 先把本次增量里已确认删除的行从本机副本剔除再回推，否则这台电脑会一边
          // 反复上传别台电脑已经转进回收站的商品、一边永远显示它们。
          const removedElsewhere = new Set(changes.deletes);
          const localList = removedElsewhere.size > 0
            ? local.list.filter(record => !removedElsewhere.has(recordKeyOf(kind, record)))
            : local.list;
          await pushValue(key, JSON.stringify(localList));
          lastSeenValue.set(key, JSON.stringify(localList));
          if (localList.length !== local.list.length || mirrorDiverges(key, localList)) {
            writeMirror(key, localList, changes.updatedAt);
            emitChanged();
          }
          return {
            list: localList,
            total: localList.length,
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

      // 镜像缺失/陈旧也算「有变化」：否则本机镜像被配额清理整键删掉后，服务端无变更时
      // 这一分支永不回写，页面按镜像同步读取会永久空白（刷新也走同一分支，无法自愈）。
      const changed = changes.list.length > 0 || changes.deletes.length > 0 || staleUnauthorizedEmpty
        || mirrorDiverges(key, mergedList);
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
  const cleanPath = String(path || '').split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  const reconciliationPath = cleanPath === '/customer/reconciliation' || cleanPath === '/purchaser/suppliers/reconciliation';
  const kinds = reconciliationPath
    ? (['bills', 'purchases'] as BusinessRecordKind[])
    : (Object.keys(LEGACY_PREFIX) as BusinessRecordKind[]);
  await Promise.all(kinds.map(async (kind) => {
    const key = legacyBusinessRecordKey(kind, owner);
    if (!reconciliationPath && !isKeyInPathScope(key, path, identity)) return;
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
