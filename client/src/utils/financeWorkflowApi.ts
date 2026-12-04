/**
 * 财务审批工作流权威真表 API 客户端（/api/finance-workflow/*）
 *
 * 架构口径：服务端行级真表 finance_workflow_rows 是唯一权威源；本地 localStorage 同名键
 * （payment_requests_ / payment_request_managers_ / reimbursement_ / recharge_record_ /
 * withdrawal_record_）退化为「只读镜像缓存」——既有页面全部同步读逻辑保持不变，
 * 仅传输通道从全局键同步换成本模块（五组前缀已退出 serverSync 全局同步）。IndexedDB 作二级缓存。
 *
 * 传输模型（集中式，页面写点无需改造，同 cooperationApi/customerApi 范式）：
 * - 写：Storage.setItem 全局钩子 → scheduleFinanceWorkflowUpload(key,value) → 防抖 800ms POST /push
 *   （rows + removedKeys 镜像差集），服务端落库后返回最新快照 → 回灌镜像。
 * - 读：hydrateFinanceWorkflow() 拉 /snapshot 写镜像（原生 setItem 不触发钩子，杜绝回环）；
 *   启动 / 45s 轮询 / 可见性恢复 / 聚焦触发。
 * - 离线：写本地镜像照常生效；/push 失败进重试队列联网补传；/snapshot 失败保留本地镜像不覆写。
 * - 删除收敛：镜像回写差集即 removedKeys 申报（未水合前不申报，杜绝空表擦除服务端）。
 */
import { API_BASE } from './apiBase';
import { saveDataset } from './dataStore';
import { getOriginalSetItem } from './storageQuota';
import { getSessionOwner } from './dataOwner';

export const WORKFLOW_PREFIXES = [
  'payment_requests_',
  'payment_request_managers_',
  'reimbursement_',
  'recharge_record_',
  'withdrawal_record_',
  // 银行操作日志（append-only 审计数据，跨端可见；上限截断产生的差集走 removedKeys 同步删除）
  'bank_access_log_',
];

export const isFinanceWorkflowKey = (key: string): boolean =>
  WORKFLOW_PREFIXES.some(p => key.startsWith(p));

/** 原生写入（不触发 setItem 钩子，避免镜像回灌再次触发上传形成回环） */
const nativeSet = getOriginalSetItem();

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  return headers;
}

async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ============ 镜像写入（原生，不触发钩子） ============
// lastValue：每个键最近一次「水合/推送」落地的 JSON，跳过无变化重复写入与推送，杜绝回环
const lastValue = new Map<string, string>();

function writeMirror(key: string, list: any[]): boolean {
  const json = JSON.stringify(Array.isArray(list) ? list : []);
  let cur: string | null = null;
  try { cur = localStorage.getItem(key); } catch { cur = null; }
  lastValue.set(key, json);
  if (cur === json) { try { saveDataset(key, json); } catch { /* ignore */ } return false; }
  try { nativeSet(key, json); } catch { /* ignore */ }
  try { saveDataset(key, json); } catch { /* ignore */ }
  return true;
}

// ============ 已水合键集（精确计算 removedKeys，避免误删/空表擦除） ============
const lastKeys = new Map<string, Set<string>>();
let hydratedOnce = false;

const rowKeyOf = (r: any): string => String(r?.key || r?.id || '');

function snapshotToMirrors(data: Record<string, any[]>): boolean {
  const owner = getSessionOwner();
  let changed = false;
  Object.entries(data || {}).forEach(([dsKey, rows]) => {
    if (!isFinanceWorkflowKey(dsKey) || !owner || !dsKey.endsWith(`_${owner}`)) return;
    const list = Array.isArray(rows) ? rows : [];
    if (writeMirror(dsKey, list)) changed = true;
    lastKeys.set(dsKey, new Set(list.map(rowKeyOf).filter(Boolean)));
  });
  hydratedOnce = true;
  return changed;
}

function dispatchChanged(): void {
  try { window.dispatchEvent(new Event('finance-workflow-hydrated')); } catch { /* ignore */ }
  try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
}

// ============ 读：拉取权威快照并回灌镜像 ============
let hydrating: Promise<boolean> | null = null;
export async function hydrateFinanceWorkflow(force = false): Promise<boolean> {
  if (!force && hydrating) return hydrating;
  const p = (async () => {
    try {
      // 先补传离线期间失败的写入，再拉快照——避免服务端旧快照覆盖本地新写入
      await retryFailedPushes();
      const res = await fetchWithTimeout(`${API_BASE}/finance-workflow/snapshot`, { headers: authHeaders() }, 15000);
      if (!res.ok) return false;
      const body = await res.json();
      if (body?.code !== 200 || !body?.data) return false;
      const changed = snapshotToMirrors(body.data);
      if (changed) dispatchChanged();
      return true;
    } catch { return false; }
    finally { hydrating = null; }
  })();
  hydrating = p;
  return p;
}

// ============ 写：防抖推送 + 失败重试 ============
const pendingPush = new Map<string, { timer: any; value: string }>();
const retryQueue = new Map<string, string>();

function removedAgainst(dsKey: string, currentKeys: Set<string>): string[] {
  // 仅对已水合的键集计算删除，未水合（新设备/离线）时不申报删除，杜绝空表擦除服务端
  if (!hydratedOnce) return [];
  const prev = lastKeys.get(dsKey);
  if (!prev) return [];
  return Array.from(prev).filter(k => !currentKeys.has(k));
}

async function doPush(key: string, value: string, seed = false): Promise<boolean> {
  const owner = getSessionOwner();
  if (!owner || !key.endsWith(`_${owner}`)) return false;
  let rows: any[] = [];
  try { rows = JSON.parse(value || '[]'); } catch { rows = []; }
  if (!Array.isArray(rows)) rows = [];
  const cur = new Set(rows.map(rowKeyOf).filter(Boolean));
  const payload = {
    datasets: {
      [key]: { rows, removedKeys: !seed ? removedAgainst(key, cur) : [] },
    },
  };
  try {
    const res = await fetchWithTimeout(`${API_BASE}/finance-workflow/push`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    }, 20000);
    if (!res.ok) { retryQueue.set(key, value); return false; }
    const body = await res.json();
    const rej = Array.isArray(body?.rejected) ? body.rejected : [];
    if (rej.length) {
      try { console.warn('[finance-workflow] 写入被服务端门禁拒绝:', rej); } catch { /* ignore */ }
    }
    if (body?.code === 200 && body?.data) {
      const changed = snapshotToMirrors(body.data);
      if (changed) dispatchChanged();
    }
    lastKeys.set(key, cur);
    retryQueue.delete(key);
    return true;
  } catch {
    // 离线/超时：镜像保留，进入重试队列联网后补传
    retryQueue.set(key, value);
    return false;
  }
}

async function retryFailedPushes(): Promise<void> {
  if (!retryQueue.size) return;
  const entries = Array.from(retryQueue.entries());
  for (const [key, value] of entries) {
    // 期间已有更新写入排队时以最新值为准
    const pending = pendingPush.get(key);
    await doPush(key, pending ? pending.value : value);
  }
}

/** setItem 全局钩子回调：五组工作流键变更后防抖推送到服务端权威真表 */
export function scheduleFinanceWorkflowUpload(key: string, value: string): void {
  if (!isFinanceWorkflowKey(key)) return;
  // 无变化跳过：加载收敛/重复回灌写回同一内容时不推送，杜绝回环
  if (lastValue.get(key) === value) return;
  const prev = pendingPush.get(key);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => { pendingPush.delete(key); void doPush(key, value); }, 800);
  pendingPush.set(key, { timer, value });
}

/** 立即推送并等待完成（审批等关键动作后调用，确保服务端已落库） */
export async function flushFinanceWorkflowUpload(key: string): Promise<void> {
  const prev = pendingPush.get(key);
  if (prev) { clearTimeout(prev.timer); pendingPush.delete(key); await doPush(key, prev.value); }
}

/** 刷新所有待推送（页面隐藏/关闭前调用，避免防抖未触发的写入丢失） */
export function flushAllFinanceWorkflowUploads(): void {
  pendingPush.forEach((entry, key) => { clearTimeout(entry.timer); void doPush(key, entry.value); });
  pendingPush.clear();
  retryQueue.forEach((value, key) => { void doPush(key, value); });
}

// ============ 首载补种 + 启动/轮询安装 ============
// 本地优先架构下本机副本可能比 dataset_store 迁移源更新：首次升级加载时把本地五组键现值
// 以 upsert-only（不申报删除）推送补种，防迁移丢行。哨兵为本机键，故意避开同步前缀。
const seededKey = (owner: string) => `finwf_api_seeded_${owner}`;

async function ensureSeeded(): Promise<void> {
  const owner = getSessionOwner();
  if (!owner) return;
  try { if (localStorage.getItem(seededKey(owner))) return; } catch { return; }
  const entries: Array<[string, string]> = [];
  for (const p of WORKFLOW_PREFIXES) {
    const key = p + owner;
    let value: string | null = null;
    try { value = localStorage.getItem(key); } catch { /* ignore */ }
    if (value !== null) entries.push([key, value]);
  }
  let allOk = true;
  for (const [key, value] of entries) {
    const ok = await doPush(key, value, true);
    if (!ok) allOk = false;
  }
  // 全部成功才落哨兵；离线时下次加载/可见性恢复再补种
  if (allOk) { try { nativeSet(seededKey(owner), String(Date.now())); } catch { /* ignore */ } }
}

let pollInstalled = false;
export function installFinanceWorkflowSync(): void {
  if (pollInstalled) return;
  pollInstalled = true;
  // 启动：先补种（内部推送响应已回灌快照），再拉一次权威快照
  void (async () => { await ensureSeeded(); await hydrateFinanceWorkflow(); })();
  setInterval(() => { void (async () => { await ensureSeeded(); await hydrateFinanceWorkflow(); })(); }, 45000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushAllFinanceWorkflowUploads();
    else void (async () => { await ensureSeeded(); await hydrateFinanceWorkflow(); })();
  });
  window.addEventListener('focus', () => { void hydrateFinanceWorkflow(); });
  // 页面隐藏/关闭前刷出待推送，避免 800ms 防抖未触发的写入丢失
  window.addEventListener('pagehide', () => flushAllFinanceWorkflowUploads());
  window.addEventListener('beforeunload', () => flushAllFinanceWorkflowUploads());
}
