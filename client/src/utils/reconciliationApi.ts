import { API_BASE } from './apiBase';
import { safeSetItem } from './storageQuota';

export type ReconciliationRole = 'supplier' | 'purchaser';

export interface ReconciliationAppliedItem {
  key: string;
  record: any;
  updatedAt: number;
}

export interface ReconciliationConflictItem {
  key: string;
  current: any;
  reason: string;
}

export interface ReconciliationListResult {
  list: any[];
  deletes: string[];
  total: number;
  updatedAt: number;
}

export type ReconciliationWorkflowAction =
  | 'confirm'
  | 'confirmSupplier'
  | 'entryBySupplier'
  | 'entryByPurchaser'
  | 'auto'
  | 'mismatch';

export interface ReconciliationWorkflowResult {
  ok: true;
  record: any;
  workflowStatus: 'open' | 'mismatch' | 'completed' | 'withdrawn';
  supplierRoot: string;
  purchaserRoot: string;
  supplierBillKey: string;
  purchaserBillKey: string;
  targets: string[];
  updatedAt: number;
  billVersions: { supplier: number; purchaser: number };
}

interface PendingOutboxItem {
  record?: any;
  expectedVersion?: number;
  rev: number;
}

interface PendingOutbox {
  upserts: Record<string, PendingOutboxItem>;
  deletes: Record<string, { expectedVersion?: number; rev: number }>;
}

const OUTBOX_PREFIX = 'recon_pending_v2_';
const FLUSH_DEBOUNCE_MS = 220;
const RETRY_MS = 3000;

function tokenOrEmpty(): string {
  try { return localStorage.getItem('token') || ''; } catch { return ''; }
}

function usernameOrEmpty(): string {
  try { return localStorage.getItem('username') || ''; } catch { return ''; }
}

function outboxKey(): string {
  return `${OUTBOX_PREFIX}${usernameOrEmpty() || 'anonymous'}`;
}

function emptyOutbox(): PendingOutbox {
  return { upserts: {}, deletes: {} };
}

function readOutbox(): PendingOutbox {
  try {
    const parsed = JSON.parse(localStorage.getItem(outboxKey()) || 'null');
    if (parsed && typeof parsed === 'object') {
      return {
        upserts: parsed.upserts && typeof parsed.upserts === 'object' ? parsed.upserts : {},
        deletes: parsed.deletes && typeof parsed.deletes === 'object' ? parsed.deletes : {},
      };
    }
  } catch { /* ignore */ }
  return emptyOutbox();
}

function writeOutbox(value: PendingOutbox): void {
  try { safeSetItem(outboxKey(), JSON.stringify(value)); } catch { /* ignore */ }
}

function outboxSize(value: PendingOutbox): number {
  return Object.keys(value.upserts).length + Object.keys(value.deletes).length;
}

async function requestJson<T>(path: string, init: RequestInit = {}, timeoutMs = 30000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const token = tokenOrEmpty();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> || {}),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${API_BASE}${path}`, { ...init, headers, signal: ctrl.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.code !== 200) {
      const err: any = new Error(body?.message || `对账接口请求失败（${res.status}）`);
      err.status = res.status;
      err.data = body?.data;
      throw err;
    }
    return body.data as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchReconciliationList(role: ReconciliationRole): Promise<ReconciliationListResult> {
  const data = await requestJson<ReconciliationListResult>(
    `/reconciliation?role=${encodeURIComponent(role)}&limit=2000&offset=0`,
  );
  return {
    list: Array.isArray(data?.list) ? data.list : [],
    deletes: Array.isArray(data?.deletes) ? data.deletes : [],
    total: Number(data?.total) || 0,
    updatedAt: Number(data?.updatedAt) || 0,
  };
}

export async function fetchReconciliationChanges(
  role: ReconciliationRole,
  since: number,
): Promise<ReconciliationListResult> {
  const data = await requestJson<ReconciliationListResult>(
    `/reconciliation/changes?role=${encodeURIComponent(role)}&since=${encodeURIComponent(String(Math.max(0, Number(since) || 0)))}&limit=2000`,
  );
  return {
    list: Array.isArray(data?.list) ? data.list : [],
    deletes: Array.isArray(data?.deletes) ? data.deletes : [],
    total: Number(data?.total) || 0,
    updatedAt: Number(data?.updatedAt) || 0,
  };
}

export async function saveReconciliationBatch(
  role: ReconciliationRole,
  upserts: Array<{ key: string; record: any; expectedVersion?: number }>,
  deletes: Array<{ key: string; expectedVersion?: number }> = [],
): Promise<{
  applied: ReconciliationAppliedItem[];
  conflicts: ReconciliationConflictItem[];
  rejected: Array<{ key: string; reason: string }>;
}> {
  const data = await requestJson<{
    applied: ReconciliationAppliedItem[];
    conflicts: ReconciliationConflictItem[];
    rejected: Array<{ key: string; reason: string }>;
  }>('/reconciliation/records/batch', {
    method: 'POST',
    body: JSON.stringify({
      role,
      upserts: (Array.isArray(upserts) ? upserts : []).slice(0, 200),
      deletes: (Array.isArray(deletes) ? deletes : []).slice(0, 200),
    }),
  });
  return {
    applied: Array.isArray(data?.applied) ? data.applied : [],
    conflicts: Array.isArray(data?.conflicts) ? data.conflicts : [],
    rejected: Array.isArray(data?.rejected) ? data.rejected : [],
  };
}

export async function saveReconciliationRecord(
  role: ReconciliationRole,
  record: any,
  expectedVersion?: number,
): Promise<ReconciliationAppliedItem> {
  const key = String(record?.key || '').trim();
  const data = await requestJson<ReconciliationAppliedItem>(
    `/reconciliation/records/${encodeURIComponent(key)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ role, record, expectedVersion }),
    },
  );
  return {
    key: String(data?.key || key),
    record: data?.record || { ...record, key },
    updatedAt: Number(data?.updatedAt) || 0,
  };
}

/** 发起对账：等待服务器响应，并按账单行 orderNo 幂等去重。 */
export async function initiateReconciliationRecord(record: any): Promise<{
  created: boolean;
  key: string;
  record: any;
  updatedAt: number;
}> {
  const data = await requestJson<{
    created: boolean;
    key: string;
    record: any;
    updatedAt: number;
  }>(
    '/reconciliation/records/initiate',
    {
      method: 'POST',
      body: JSON.stringify({ record }),
    },
    60000,
  );
  return {
    created: !!data?.created,
    key: String(data?.key || record?.key || ''),
    record: data?.record || record,
    updatedAt: Number(data?.updatedAt) || 0,
  };
}

/** 服务器事务完成对账：更新对账记录及双方账单，客户端不得自行写对方账单。 */
export async function completeReconciliationAction(
  key: string,
  action: ReconciliationWorkflowAction,
  mismatchReason = '',
): Promise<ReconciliationWorkflowResult> {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) throw new Error('缺少对账记录编号');
  return requestJson<ReconciliationWorkflowResult>(
    `/reconciliation/records/${encodeURIComponent(cleanKey)}/complete`,
    {
      method: 'POST',
      body: JSON.stringify({ action, mismatchReason }),
    },
    60000,
  );
}

/** 服务器校验并撤回未完成对账；已完成记录会返回 409，不再允许本机假撤回。 */
export async function withdrawReconciliationRecord(input: {
  key?: string;
  recordKey?: string;
  orderNo?: string;
  docNo?: string;
  outboundNo?: string;
}): Promise<ReconciliationWorkflowResult> {
  return requestJson<ReconciliationWorkflowResult>(
    '/reconciliation/withdraw',
    {
      method: 'POST',
      body: JSON.stringify({
        key: input.key || input.recordKey || '',
        orderNo: input.orderNo || '',
        docNo: input.docNo || input.outboundNo || '',
      }),
    },
    60000,
  );
}

function roleFromLocation(): ReconciliationRole {
  try {
    return String(window.location.pathname || '').startsWith('/purchaser') ? 'purchaser' : 'supplier';
  } catch { return 'supplier'; }
}

function emitWindowEvent(name: string, detail: any): void {
  try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch { /* ignore */ }
}

let flushTimer: any = null;
let retryTimer: any = null;
let flushInFlight: Promise<number> | null = null;
let installed = false;

function nextRev(): number {
  return Date.now() * 1000 + Math.floor(Math.random() * 1000);
}

/**
 * 所有对账写入先进入本地 outbox，再批量提交到记录级接口。
 * 即使旧页面仍调用 reconStore.upsertRecords，也会自动走这条唯一写入链路。
 */
export function enqueueReconciliationRecords(records: any[]): void {
  const list = (Array.isArray(records) ? records : []).filter(record => record && String(record.key || '').trim());
  if (list.length === 0) return;
  const outbox = readOutbox();
  list.forEach(record => {
    const key = String(record.key).trim();
    const version = Number(record?._rowVersion);
    const previous = outbox.upserts[key];
    outbox.upserts[key] = {
      record: { ...record, key },
      expectedVersion: Number.isFinite(version) && version > 0 ? version : previous?.expectedVersion,
      rev: nextRev(),
    };
    delete outbox.deletes[key];
  });
  writeOutbox(outbox);
  scheduleFlush(FLUSH_DEBOUNCE_MS);
}

export function enqueueReconciliationDeletes(keys: string[], expectedVersions: Record<string, number> = {}): void {
  const clean = (Array.isArray(keys) ? keys : []).map(key => String(key || '').trim()).filter(Boolean);
  if (clean.length === 0) return;
  const outbox = readOutbox();
  clean.forEach(key => {
    const previous = outbox.deletes[key];
    const recVersion = outbox.upserts[key]?.record?._rowVersion;
    const version = Number(expectedVersions[key] ?? outbox.upserts[key]?.expectedVersion ?? recVersion);
    outbox.deletes[key] = {
      expectedVersion: Number.isFinite(version) && version > 0 ? version : previous?.expectedVersion,
      rev: nextRev(),
    };
    delete outbox.upserts[key];
  });
  writeOutbox(outbox);
  scheduleFlush(FLUSH_DEBOUNCE_MS);
}

export function hasPendingReconciliationKey(key: string): boolean {
  const clean = String(key || '').trim();
  if (!clean) return false;
  const outbox = readOutbox();
  return !!outbox.upserts[clean] || !!outbox.deletes[clean];
}

/** 首条写入成功后，把仍在排队的同一记录版本推进到服务端最新值，避免下一次编辑误报旧版本冲突。 */
export function updatePendingReconciliationVersion(key: string, version: number): void {
  const clean = String(key || '').trim();
  const nextVersion = Number(version) || 0;
  if (!clean || nextVersion <= 0) return;
  const outbox = readOutbox();
  const pending = outbox.upserts[clean];
  if (pending) {
    pending.expectedVersion = nextVersion;
    if (pending.record && typeof pending.record === 'object') {
      pending.record = { ...pending.record, _rowVersion: nextVersion };
    }
    writeOutbox(outbox);
  }
}

function scheduleFlush(delay = FLUSH_DEBOUNCE_MS): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushReconciliationOutbox();
  }, Math.max(0, delay));
}

export async function flushReconciliationOutbox(): Promise<number> {
  if (flushInFlight) return flushInFlight;
  const task = (async () => {
    const outbox = readOutbox();
    if (outboxSize(outbox) === 0) return 0;
    const upsertEntries = Object.entries(outbox.upserts).slice(0, 200);
    const deleteEntries = Object.entries(outbox.deletes).slice(0, 200);
    const upserts = upsertEntries.map(([key, item]) => ({
      key,
      record: item.record,
      expectedVersion: item.expectedVersion,
    }));
    const deletes = deleteEntries.map(([key, item]) => ({
      key,
      expectedVersion: item.expectedVersion,
    }));
    try {
      const result = await saveReconciliationBatch(roleFromLocation(), upserts, deletes);
      const latest = readOutbox();
      const appliedKeys = new Set<string>();
      result.applied.forEach(item => {
        appliedKeys.add(item.key);
        if (latest.upserts[item.key] && latest.upserts[item.key].rev <= (outbox.upserts[item.key]?.rev || 0)) {
          delete latest.upserts[item.key];
        }
        if (latest.deletes[item.key] && latest.deletes[item.key].rev <= (outbox.deletes[item.key]?.rev || 0)) {
          delete latest.deletes[item.key];
        }
      });
      const conflictKeys = new Set<string>();
      result.conflicts.forEach(item => {
        conflictKeys.add(item.key);
        if (latest.upserts[item.key] && latest.upserts[item.key].rev <= (outbox.upserts[item.key]?.rev || 0)) {
          delete latest.upserts[item.key];
        }
        if (latest.deletes[item.key] && latest.deletes[item.key].rev <= (outbox.deletes[item.key]?.rev || 0)) {
          delete latest.deletes[item.key];
        }
      });
      result.rejected.forEach(item => {
        if (latest.upserts[item.key] && latest.upserts[item.key].rev <= (outbox.upserts[item.key]?.rev || 0)) {
          delete latest.upserts[item.key];
        }
        if (latest.deletes[item.key] && latest.deletes[item.key].rev <= (outbox.deletes[item.key]?.rev || 0)) {
          delete latest.deletes[item.key];
        }
      });
      writeOutbox(latest);
      if (result.applied.length > 0) emitWindowEvent('reconciliation-saved', { applied: result.applied });
      if (result.conflicts.length > 0) emitWindowEvent('reconciliation-conflict', { conflicts: result.conflicts });
      if (result.rejected.length > 0) emitWindowEvent('reconciliation-rejected', { rejected: result.rejected });
      if (outboxSize(latest) > 0) scheduleFlush(80);
      return appliedKeys.size;
    } catch (error: any) {
      emitWindowEvent('reconciliation-sync-error', { message: error?.message || '对账数据同步失败' });
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void flushReconciliationOutbox();
      }, RETRY_MS);
      return 0;
    }
  })().finally(() => {
    if (flushInFlight === task) flushInFlight = null;
  });
  flushInFlight = task;
  return task;
}

export function installReconciliationOutboxRetry(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const kick = () => { if (outboxSize(readOutbox()) > 0) void flushReconciliationOutbox(); };
  window.addEventListener('online', kick);
  window.addEventListener('focus', kick);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') kick();
  });
  setInterval(kick, 15000);
  setTimeout(kick, 1800);
}

if (typeof window !== 'undefined' && process.env.NODE_ENV !== 'test') installReconciliationOutboxRetry();
