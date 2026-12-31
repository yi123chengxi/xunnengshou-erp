/**
 * 银行账户操作记录。
 *
 * 日志使用记录级真表键 bank_access_log_<公司主账号>：
 * - 每条记录有独立 key，可跨设备增量合并，不靠整份数组覆盖；
 * - 写入后立即触发上传，失败由通用记录同步的持久化脏标记继续重试；
 * - 旧版只存本机的日志在首次读取时自动并入服务器，不丢历史记录；
 * - 服务器只保存银行账号尾号，不把完整账号复制到日志表。
 */
import { getCurrentUserDisplayName } from './billLog';
import {
  flushGenericRecordUploadAsync,
  hydrateGenericRecord,
  scheduleGenericRecordUpload,
} from './genericRecordApi';

export interface BankOperationLogEntry {
  key: string;
  ts?: number;
  time: string;
  operator: string;
  operatorAccount?: string;
  recordKey: string;
  accountName: string;
  bankAccountTail: string;
  action: string;
  detail: string;
  [field: string]: any;
}

export const bankOperationLogKey = (owner: string): string => `bank_access_log_${owner}`;

function textOf(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

function legacyKeyOf(row: Record<string, any>, index: number): string {
  const explicit = textOf(row.key || row.id);
  if (explicit) return explicit;
  const source = [
    row.time,
    row.operator,
    row.recordKey,
    row.action,
    row.detail,
    row.bankAccountTail || row.bankAccountNo,
    index,
  ].map(textOf).join('|');
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `blog-legacy-${(hash >>> 0).toString(36)}`;
}

/** 日志时间优先用毫秒时间戳，旧记录回退解析 key 或本地时间文本。 */
export function bankOperationLogTimestamp(row: any): number {
  const explicit = Number(row?.ts);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const fromKey = textOf(row?.key).match(/^blog-(\d+)-/);
  if (fromKey) return Number(fromKey[1]) || 0;
  const rawTime = textOf(row?.time);
  if (!rawTime) return 0;
  const parsed = Date.parse(rawTime.replace(/\//g, '-'));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 清洗旧版日志并统一形状。
 * 旧版本曾把完整银行账号写入 bankAccountNo，这里只保留尾号并移除完整账号。
 */
export function normalizeBankOperationLogs(input: unknown): BankOperationLogEntry[] {
  if (!Array.isArray(input)) return [];
  const byKey = new Map<string, { row: BankOperationLogEntry; order: number }>();
  input.forEach((source, index) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    const original = source as Record<string, any>;
    const bankNo = textOf(original.bankAccountNo).replace(/\s/g, '');
    const tailSource = textOf(original.bankAccountTail).replace(/\s/g, '') || bankNo;
    const key = legacyKeyOf(original, index);
    const row: BankOperationLogEntry = {
      ...original,
      key,
      time: textOf(original.time),
      operator: textOf(original.operator),
      recordKey: textOf(original.recordKey),
      accountName: textOf(original.accountName),
      bankAccountTail: tailSource.slice(-4),
      action: textOf(original.action),
      detail: textOf(original.detail),
    };
    delete row.bankAccountNo;
    if (row.operatorAccount) row.operatorAccount = textOf(row.operatorAccount);
    else delete row.operatorAccount;
    if (row.ts !== undefined) {
      const ts = Number(row.ts);
      if (Number.isFinite(ts) && ts > 0) row.ts = ts;
      else delete row.ts;
    }
    if (!byKey.has(key)) byKey.set(key, { row, order: index });
  });
  return Array.from(byKey.values())
    .sort((a, b) => {
      const delta = bankOperationLogTimestamp(b.row) - bankOperationLogTimestamp(a.row);
      return delta || a.order - b.order;
    })
    .map(item => item.row);
}

/** 同步读取本机镜像，供弹窗首帧立即显示。 */
export function readLocalBankOperationLogs(owner: string): BankOperationLogEntry[] {
  if (!owner) return [];
  try {
    const raw = localStorage.getItem(bankOperationLogKey(owner));
    if (!raw) return [];
    const normalized = normalizeBankOperationLogs(JSON.parse(raw));
    const canonical = JSON.stringify(normalized);
    // 旧日志若含完整账号，读取时立即回写为脱敏版本并触发一次合并上传。
    if (raw !== canonical) {
      try { localStorage.setItem(bankOperationLogKey(owner), canonical); } catch { /* ignore */ }
      scheduleGenericRecordUpload(bankOperationLogKey(owner), canonical);
    }
    return normalized;
  } catch {
    return [];
  }
}

function randomSuffix(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return id.replace(/-/g, '').slice(0, 8);
  } catch { /* ignore */ }
  return Math.random().toString(36).slice(2, 10);
}

/** 组装一条日志（独立导出便于验证不会复制完整银行账号）。 */
export function createBankOperationLogEntry(
  rec: Record<string, any> | null,
  action: string,
  detail = '',
  options: { now?: number; operator?: string; operatorAccount?: string } = {},
): BankOperationLogEntry | null {
  if (!rec) return null;
  const now = Number(options.now) > 0 ? Number(options.now) : Date.now();
  let account = textOf(options.operatorAccount);
  if (!account) {
    try { account = textOf(localStorage.getItem('username')); } catch { account = ''; }
  }
  const operator = textOf(options.operator) || getCurrentUserDisplayName() || account;
  return {
    key: `blog-${now}-${randomSuffix()}`,
    ts: now,
    time: new Date(now).toLocaleString('zh-CN', { hour12: false }),
    operator,
    ...(account ? { operatorAccount: account } : {}),
    recordKey: textOf(rec.key),
    accountName: textOf(rec.name),
    bankAccountTail: textOf(rec.bankAccountNo).replace(/\s/g, '').slice(-4),
    action: textOf(action),
    detail: textOf(detail),
  };
}

/**
 * 追加日志：先落本机并标记待上传，再立即尝试写服务器。
 * 离线或服务暂时失败时不会丢，通用记录同步会保留脏标记并在联网/定时任务中重试。
 */
export async function appendBankOperationLog(
  owner: string,
  rec: Record<string, any> | null,
  action: string,
  detail = '',
  operator = '',
): Promise<BankOperationLogEntry | null> {
  if (!owner) return null;
  const entry = createBankOperationLogEntry(rec, action, detail, { operator });
  if (!entry) return null;
  const key = bankOperationLogKey(owner);
  // readLocal 会先清洗旧日志；新日志始终排在本次列表最前，随后统一按时间倒序。
  const next = normalizeBankOperationLogs([entry, ...readLocalBankOperationLogs(owner)]);
  const json = JSON.stringify(next);
  // schedule 同步写本机镜像并持久化上传意图；flush 立即发送，不必等 800ms 防抖。
  scheduleGenericRecordUpload(key, json);
  await flushGenericRecordUploadAsync(key, json).catch(() => false);
  return entry;
}

/**
 * 打开操作记录时使用：把本机历史日志与服务器快照并集合并。
 * 两台电脑各自遗留的本地日志都会追加到同一服务器桶，不会整表覆盖。
 */
export async function loadBankOperationLogs(owner: string, force = false): Promise<BankOperationLogEntry[]> {
  if (!owner) return [];
  const local = readLocalBankOperationLogs(owner);
  const key = bankOperationLogKey(owner);
  // 标记本机历史日志待合并，防止首次拉取时被服务器空快照覆盖。
  if (local.length) scheduleGenericRecordUpload(key, JSON.stringify(local));
  try {
    const snapshot = await hydrateGenericRecord(key, force);
    const merged = normalizeBankOperationLogs([...(snapshot.list || []), ...local]);
    const mergedJson = JSON.stringify(merged);
    // 通用镜像写入的是服务器返回的原始行；这里再落一次规范化后的镜像，
    // 确保旧版本曾上传的完整账号也会立刻从本机日志中清除，只保留尾号。
    try {
      if (localStorage.getItem(key) !== mergedJson) scheduleGenericRecordUpload(key, mergedJson);
    } catch { /* 本地镜像失败不影响本次返回 */ }
    return merged;
  } catch {
    return local;
  }
}
