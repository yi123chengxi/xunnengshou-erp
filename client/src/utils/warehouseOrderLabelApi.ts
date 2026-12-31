import { API_BASE } from './apiBase';
import { saveDataset } from './dataStore';
import { getOriginalSetItem } from './storageQuota';
import { getSessionOwner } from './dataOwner';

export interface WarehouseOrderLabelRecord {
  key: string;
  orderNo: string;
  label: string;
  styleNo: string;
  quantity: number;
  material: string;
  createdAt: string;
  createdTime?: string;
  creator: string;
}

const snapshots = new Map<string, WarehouseOrderLabelRecord[]>();
const pendingSaves = new Map<string, WarehouseOrderLabelRecord[]>();
const runningOwners = new Set<string>();
const loadInFlight = new Map<string, Promise<WarehouseOrderLabelRecord[]>>();

const storageKey = (owner: string): string => `ws_orderLabel_${owner}`;

function writeMirror(owner: string, list: WarehouseOrderLabelRecord[]): void {
  const key = storageKey(owner);
  const json = JSON.stringify(list);
  try { saveDataset(key, json); } catch { /* IndexedDB 主存失败不阻断当前页面 */ }
  try {
    const raw = getOriginalSetItem();
    raw(key, json);
    raw(`${key}_ts`, String(Date.now()));
  } catch { /* 本地配额满时仅保留内存快照 */ }
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  return headers;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 12000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeList(value: any): WarehouseOrderLabelRecord[] {
  return Array.isArray(value)
    ? value.filter(item => item && typeof item === 'object' && String(item.key || '').trim()) as WarehouseOrderLabelRecord[]
    : [];
}

/** 服务端记录级真表 → 本机只读镜像。首次请求会自动迁移旧 ws_orderLabel JSON。 */
export function hydrateWarehouseOrderLabels(owner: string): Promise<WarehouseOrderLabelRecord[]> {
  if (!owner || owner !== getSessionOwner()) return Promise.resolve([]);
  const existing = loadInFlight.get(owner);
  if (existing) return existing;
  const task = (async () => {
    const res = await fetchWithTimeout(`${API_BASE}/warehouse/order-labels`, { headers: authHeaders() });
    if (!res.ok) throw new Error(`warehouse order-labels ${res.status}`);
    const body = await res.json();
    if (body?.code !== 200 || !Array.isArray(body?.data?.list)) throw new Error('warehouse order-labels response invalid');
    const list = normalizeList(body.data.list);
    snapshots.set(owner, list);
    writeMirror(owner, list);
    return list;
  })().finally(() => {
    if (loadInFlight.get(owner) === task) loadInFlight.delete(owner);
  });
  loadInFlight.set(owner, task);
  return task;
}

async function sendPending(owner: string): Promise<void> {
  if (runningOwners.has(owner)) return;
  if (owner !== getSessionOwner()) {
    pendingSaves.delete(owner);
    snapshots.delete(owner);
    return;
  }
  const next = pendingSaves.get(owner);
  if (!next) return;
  pendingSaves.delete(owner);
  runningOwners.add(owner);
  let failed = false;
  try {
    if (!snapshots.has(owner)) await hydrateWarehouseOrderLabels(owner);
    const previous = snapshots.get(owner) || [];
    const oldByKey = new Map(previous.map(record => [record.key, record]));
    const nextByKey = new Map(next.map(record => [record.key, record]));
    const upserts = next.filter(record => JSON.stringify(oldByKey.get(record.key)) !== JSON.stringify(record));
    const deletes = previous.filter(record => !nextByKey.has(record.key)).map(record => record.key);
    if (upserts.length === 0 && deletes.length === 0) {
      snapshots.set(owner, next);
      return;
    }
    const res = await fetchWithTimeout(`${API_BASE}/warehouse/order-labels/batch`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ upserts, deletes }),
    });
    if (!res.ok) throw new Error(`warehouse order-labels batch ${res.status}`);
    snapshots.set(owner, next);
  } catch {
    failed = true;
    // 保留最新本地版本，后台重试；重试按记录 key 幂等，不会重复创建。
    if (!pendingSaves.has(owner)) pendingSaves.set(owner, next);
    setTimeout(() => { void sendPending(owner); }, 3000);
  } finally {
    runningOwners.delete(owner);
  }
  if (!failed && pendingSaves.has(owner)) void sendPending(owner);
}

/** 页面保存后入队；同一租户只保留最新版本，网络中是增量 diff。 */
export function queueWarehouseOrderLabelSave(owner: string, list: WarehouseOrderLabelRecord[]): void {
  if (!owner) return;
  pendingSaves.set(owner, normalizeList(list));
  void sendPending(owner);
}
