/**
 * 通用数组型页面数据集的记录级同步服务。
 *
 * 参考 Frappe useList 的单行 insert/setValue/delete 与 Odoo search_read 的
 * 分页读取模型：服务端记录表是权威源，旧整表 JSON 只用于首次迁移及旧页面兼容。
 */
import crypto from 'crypto';
import zlib from 'zlib';
import { store } from '../database/store';
import {
  GenericRecordRow,
  GenericRecordMutation,
  applyGenericRecordOperation,
  countGenericRecords,
  getGenericRecord,
  getGenericOperationResponse,
  latestGenericRecordVersion,
  listDeletedGenericRecordKeys,
  listExpiredProductRecycleBinRows,
  listGenericRecords,
  listGenericRecordsChangedSince,
} from '../database/generic-record-store';
import { applyUsageDeltaForWrite, resolveCompanyRoot } from './storageUsage';

/**
 * 第一批启用的键必须满足：
 * 1. 值是非空数组；
 * 2. 只由本租户读写；
 * 3. 行内具备 key/id/applicationId，或能接受首次自动生成的稳定 key。
 *
 * 跨租户协作文档继续走各自专用接口，不能靠通用通道放宽权限。
 */
export const GENERIC_RECORD_PREFIXES = [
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
] as const;

export const CROSS_TENANT_GENERIC_PREFIXES = ['pageData_production_processing-order_'] as const;

export function isCrossTenantGenericRecordKey(key: string): boolean {
  return CROSS_TENANT_GENERIC_PREFIXES.some(prefix => key.startsWith(prefix));
}

export const PRODUCT_RECYCLE_BIN_PREFIX = 'basic_data_product_recycle_bin_';
export const PRODUCT_RECYCLE_BIN_RETENTION_DAYS = 10;

const MAX_UPSERTS = 2000;
const MAX_DELETES = 2000;
const MAX_FULL_SCAN = 20000;
const PAGE_SIZE = 2000;
const MAX_RECORD_BYTES = 12 * 1024 * 1024;
const RESERVED_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export interface GenericTarget {
  key: string;
  owner: string;
  prefix: string;
}

export interface GenericRecordWrite {
  recKey: string;
  record: any;
  json: string;
  position: number;
}

export interface GenericSyncRejection {
  key: string;
  reason: string;
}

export interface GenericSnapshot {
  list: any[];
  total: number;
  updatedAt: number;
  hasMore: boolean;
  sortOrders: Record<string, number>;
  recordVersions: Record<string, number>;
  deletes: string[];
}

export interface GenericChanges extends GenericSnapshot {
  deletes: string[];
  count: number;
}

const migrationInflight = new Map<string, Promise<void>>();
const operationInflight = new Map<string, Promise<any>>();
const versionQueues = new Map<string, { tail: Promise<void>; last: number }>();

function prefixOf(key: string): string | null {
  if (key.startsWith('month_end_check_task_status_')) return null;
  if (key.startsWith('reimbursement_managers_')) return null;
  return GENERIC_RECORD_PREFIXES.find(prefix => key.startsWith(prefix)) || null;
}

export function isGenericRecordKey(key: string): boolean {
  return !!prefixOf(String(key || ''));
}

export function rawGenericTarget(key: string): GenericTarget | null {
  const prefix = prefixOf(key);
  if (!prefix) return null;
  const owner = String(key.slice(prefix.length) || '').trim();
  return owner ? { key, owner, prefix } : null;
}

export async function canonicalGenericTarget(key: string): Promise<GenericTarget | null> {
  const raw = rawGenericTarget(key);
  if (!raw) return null;
  const owner = await resolveCompanyRoot(raw.owner).catch(() => raw.owner);
  return {
    key: `${raw.prefix}${owner}`,
    owner,
    prefix: raw.prefix,
  };
}

export async function genericOwnerOf(key: string): Promise<string> {
  return (await canonicalGenericTarget(key))?.owner || '';
}

function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
  return out;
}

export function stableRecordJson(record: any): string {
  return JSON.stringify(stableValue(record));
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 行主键口径（导出供权限守卫复用）：任何按行匹配的逻辑都必须用它，否则长键会被静默绕过 */
export function explicitRecordKey(record: any): string {
  for (const value of [record?.key, record?.id, record?.applicationId]) {
    const key = String(value == null ? '' : value).trim();
    if (!key || RESERVED_RECORD_KEYS.has(key)) continue;
    return key.length <= 191 ? key : `auto-${sha256(key).slice(0, 40)}`;
  }
  return '';
}

export function normalizeGenericRows(rows: any[]): {
  rows: GenericRecordWrite[];
  rejected: GenericSyncRejection[];
} {
  const rejected: GenericSyncRejection[] = [];
  const byKey = new Map<string, GenericRecordWrite>();
  const input = Array.isArray(rows) ? rows.slice(0, MAX_UPSERTS) : [];
  input.forEach((original, index) => {
    if (!original || typeof original !== 'object' || Array.isArray(original)) {
      rejected.push({ key: '', reason: `第 ${index + 1} 行不是有效对象` });
      return;
    }
    const recKey = explicitRecordKey(original)
      || `auto-${sha256(stableRecordJson(original)).slice(0, 40)}`;
    const record = explicitRecordKey(original) ? original : { ...original, key: recKey };
    let json = '';
    try {
      json = JSON.stringify(record);
    } catch {
      rejected.push({ key: recKey, reason: '记录无法序列化' });
      return;
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_RECORD_BYTES) {
      rejected.push({ key: recKey, reason: '单条记录超过 12MB，请把图片上传到图片空间后引用 URL' });
      return;
    }
    byKey.set(recKey, { recKey, record, json, position: index });
  });
  return { rows: Array.from(byKey.values()), rejected };
}

function rowTimestampOf(row: any): number {
  if (!row || typeof row !== 'object') return 0;
  const numeric = (value: any): number => {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    const raw = String(value || '').trim();
    const parsedIso = Date.parse(raw);
    if (Number.isFinite(parsedIso) && parsedIso > 0) return parsedIso;
    const parsedLegacy = Date.parse(raw.replace(/-/g, '/'));
    return Number.isFinite(parsedLegacy) && parsedLegacy > 0 ? parsedLegacy : 0;
  };
  return Math.max(
    numeric(row.updatedAtTs),
    numeric(row.updatedAt),
    numeric(row.updated_at),
    numeric(row.updateTime),
    numeric(row.modifiedAt),
  );
}

function parseRow(row: GenericRecordRow): any | null {
  try {
    const record = JSON.parse(row.record_json);
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch {
    return null;
  }
}

async function allActiveRows(datasetKey: string, owner: string): Promise<GenericRecordRow[]> {
  const out: GenericRecordRow[] = [];
  let offset = 0;
  while (out.length < MAX_FULL_SCAN) {
    const page = await listGenericRecords(datasetKey, owner, {
      limit: Math.min(PAGE_SIZE, MAX_FULL_SCAN - out.length),
      offset,
    });
    out.push(...page);
    if (page.length < PAGE_SIZE) break;
    offset += page.length;
  }
  return out;
}

function markerFor(datasetKey: string): string {
  return `sys_generic_migrated_v1_${sha256(datasetKey).slice(0, 40)}`;
}

async function backupBeforeMigration(
  datasetKey: string,
  owner: string,
  legacyUpdatedAt: number,
  rawJson: string,
  count: number,
): Promise<void> {
  if (!rawJson || count === 0) return;
  const backupKey = `sys_generic_backup_v1_${sha256(
    `${datasetKey}\u0000${Math.floor(Number(legacyUpdatedAt) || 0)}`,
  ).slice(0, 40)}`;
  if (await store.getDataset(backupKey)) return;
  const payload = {
    version: 1,
    datasetKey,
    owner,
    sourceUpdatedAt: legacyUpdatedAt,
    recordCount: count,
    encoding: 'gzip-base64',
    data: zlib.gzipSync(Buffer.from(rawJson, 'utf8')).toString('base64'),
  };
  await store.forceUpsertDataset(backupKey, JSON.stringify(payload), owner, Date.now());
  if (!(await store.getDataset(backupKey))) {
    throw new Error(`迁移备份写入后无法读取: ${datasetKey}`);
  }
}

async function runMigration(datasetKey: string, owner: string): Promise<void> {
  const marker = markerFor(datasetKey);
  if (await store.getDataset(marker)) return;
  const legacy = await store.getDataset(datasetKey);
  let rows: any[] = [];
  if (legacy?.dataset_json) {
    let parsed: any;
    try {
      parsed = JSON.parse(legacy.dataset_json);
    } catch {
      throw new Error(`旧数据集 JSON 无法解析，已停止迁移: ${datasetKey}`);
    }
    if (parsed == null) rows = [];
    else if (Array.isArray(parsed)) rows = parsed;
    else throw new Error(`旧数据集不是数组，不能自动迁移: ${datasetKey}`);
  }
  const normalized = normalizeGenericRows(rows);
  if (normalized.rejected.length > 0) {
    throw new Error(`旧数据存在无法迁移的记录: ${normalized.rejected[0]?.reason || '未知错误'}`);
  }
  const version = Math.max(1, Number(legacy?.updated_at) || Date.now());
  await backupBeforeMigration(
    datasetKey,
    owner,
    Number(legacy?.updated_at) || 0,
    legacy?.dataset_json || '',
    rows.length,
  );
  const upserts: GenericRecordMutation[] = normalized.rows.map((row, index) => ({
    recKey: row.recKey,
    recordJson: row.json,
    updatedAt: version + index,
    sortOrder: index,
  }));
  await applyGenericRecordOperation(
    datasetKey,
    owner,
    `generic-migrate-v1-${sha256(datasetKey).slice(0, 40)}`,
    upserts,
    [],
    { migrated: upserts.length, updatedAt: version + upserts.length },
  );
  const migratedCount = await countGenericRecords(datasetKey, owner);
  if (migratedCount < normalized.rows.length) {
    throw new Error(
      `迁移数量核对失败: ${datasetKey} 预期 ${normalized.rows.length}，实际 ${migratedCount}`,
    );
  }
  await store.forceUpsertDataset(marker, '1', owner, Date.now());
  if (normalized.rows.length > 0) {
    console.log(`[generic-sync] ${datasetKey} 已迁移 ${normalized.rows.length} 行并完成备份`);
  }
}

export async function ensureGenericRecordsMigrated(key: string, owner?: string): Promise<GenericTarget> {
  const target = await canonicalGenericTarget(key);
  if (!target) throw new Error('不支持的数据集');
  if (owner && owner !== target.owner) throw new Error('数据归属不一致');
  const lockKey = `${target.key}\0${target.owner}`;
  const existing = migrationInflight.get(lockKey);
  if (existing) {
    await existing;
    return target;
  }
  const task = runMigration(target.key, target.owner).finally(() => {
    if (migrationInflight.get(lockKey) === task) migrationInflight.delete(lockKey);
  });
  migrationInflight.set(lockKey, task);
  await task;
  return target;
}

/**
 * 同一数据集在单实例内分配单调版本区间；多实例部署时应进一步改为
 * MySQL 行锁或 Redis 锁。当前生产为单 PM2 实例。
 */
function reserveGenericVersion(
  datasetKey: string,
  owner: string,
  slots: number,
  requested = 0,
): Promise<number> {
  const queueKey = `${datasetKey}\0${owner}`;
  const state = versionQueues.get(queueKey) || { tail: Promise.resolve(), last: 0 };
  versionQueues.set(queueKey, state);
  return new Promise<number>((resolve, reject) => {
    state.tail = state.tail.then(async () => {
      try {
        const persisted = await latestGenericRecordVersion(datasetKey, owner);
        const start = Math.max(
          Date.now(),
          Math.floor(Number(requested) || 0),
          Number(state.last) || 0,
          persisted,
        ) + 1;
        state.last = start + Math.max(1, Math.floor(Number(slots) || 1));
        resolve(start);
      } catch (err) {
        reject(err);
      }
    }).catch(() => {
      // 一次失败不能让该数据集后续写入永久停摆；错误已由本次 Promise reject。
    });
  });
}

function rowToRecord(row: GenericRecordRow): any | null {
  return parseRow(row);
}

export async function genericRecordSnapshot(
  key: string,
  options: { limit?: number; offset?: number } = {},
): Promise<GenericSnapshot> {
  const target = await ensureGenericRecordsMigrated(key);
  if (target.prefix === PRODUCT_RECYCLE_BIN_PREFIX) {
    await purgeExpiredProductRecycleBin({ now: Date.now(), datasetKey: target.key });
  }
  const limit = Math.max(1, Math.min(MAX_FULL_SCAN, Math.floor(Number(options.limit) || 50)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const [rows, total, updatedAt] = await Promise.all([
    listGenericRecords(target.key, target.owner, { limit, offset }),
    countGenericRecords(target.key, target.owner),
    latestGenericRecordVersion(target.key, target.owner),
  ]);
  const list = rows.map(rowToRecord).filter(Boolean);
  const deletes = offset === 0
    ? await listDeletedGenericRecordKeys(target.key, target.owner)
    : [];
  return {
    list,
    total,
    updatedAt,
    hasMore: offset + rows.length < total,
    sortOrders: Object.fromEntries(rows.map(row => [row.rec_key, Number(row.sort_order) || 0])),
    recordVersions: Object.fromEntries(rows.map(row => [row.rec_key, Number(row.updated_at) || 0])),
    deletes,
  };
}

export async function genericRecordChanges(
  key: string,
  since: number,
  options: { limit?: number; offset?: number } = {},
): Promise<GenericChanges> {
  const target = await ensureGenericRecordsMigrated(key);
  if (target.prefix === PRODUCT_RECYCLE_BIN_PREFIX) {
    await purgeExpiredProductRecycleBin({ now: Date.now(), datasetKey: target.key });
  }
  const limit = Math.max(1, Math.min(MAX_FULL_SCAN, Math.floor(Number(options.limit) || 200)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const [rows, total] = await Promise.all([
    listGenericRecordsChangedSince(target.key, target.owner, since, { limit, offset }),
    countGenericRecords(target.key, target.owner),
  ]);
  const active = rows.filter(row => !row.deleted);
  const list = active.map(rowToRecord).filter(Boolean);
  return {
    list,
    deletes: rows.filter(row => !!row.deleted).map(row => String(row.rec_key)),
    sortOrders: Object.fromEntries(
      active.map(row => [row.rec_key, Number(row.sort_order) || 0]),
    ),
    recordVersions: Object.fromEntries(
      active.map(row => [row.rec_key, Number(row.updated_at) || 0]),
    ),
    total,
    updatedAt: rows.reduce(
      (max, row) => Math.max(max, Number(row.updated_at) || 0),
      Math.max(0, Math.floor(Number(since) || 0)),
    ),
    hasMore: rows.length >= limit,
    count: rows.length,
  };
}

async function filterTombstoneResurrections(
  datasetKey: string,
  owner: string,
  writes: GenericRecordWrite[],
  rowVersions: Record<string, unknown>,
): Promise<{
  allowed: GenericRecordWrite[];
  rejected: GenericSyncRejection[];
}> {
  const allowed: GenericRecordWrite[] = [];
  const rejected: GenericSyncRejection[] = [];
  for (const write of writes) {
    const current = await getGenericRecord(datasetKey, owner, write.recKey);
    if (Object.prototype.hasOwnProperty.call(rowVersions, write.recKey)) {
      const expected = Math.max(0, Math.floor(Number(rowVersions[write.recKey]) || 0));
      const actual = current && !current.deleted ? Number(current.updated_at) || 0 : 0;
      if (expected !== actual && (!current || current.record_json !== write.json)) {
        rejected.push({
          key: write.recKey,
          reason: '该记录已被其他电脑修改，请刷新后再编辑',
        });
        continue;
      }
    }
    // 付款申请是财务状态机数据：旧浏览器即使没带 rowVersions，也不能用旧的
    // pending/approved 快照覆盖服务端较新的 rejected/paid 状态。
    if (datasetKey.startsWith('payment_requests_') && current && !current.deleted) {
      const currentRecord = parseRow(current);
      const currentTs = rowTimestampOf(currentRecord);
      const incomingTs = rowTimestampOf(write.record);
      if (currentTs > 0 && incomingTs > 0 && incomingTs < currentTs) {
        rejected.push({
          key: write.recKey,
          reason: '该付款申请已被其他电脑更新，旧状态不能覆盖最新审核或支付结果',
        });
        continue;
      }
    }
    // 报销单一旦服务端确认已支付，旧浏览器/旧页面不得再用 approved 等旧快照覆盖。
    // 这是支付“银行已成功、报销仍待支付/又被回滚”问题的第二道防线。
    if (datasetKey.startsWith('reimbursement_') && current && !current.deleted) {
      const currentRecord = parseRow(current);
      const currentStatus = String(currentRecord?.status || '');
      const incomingStatus = String(write.record?.status || '');
      const currentTs = rowTimestampOf(currentRecord);
      const incomingTs = rowTimestampOf(write.record);
      if (currentStatus === 'paid' && incomingStatus !== 'paid') {
        rejected.push({
          key: write.recKey,
          reason: '该报销单已支付，旧版本不能用待支付状态覆盖',
        });
        continue;
      }
      if (currentStatus === 'paid' && incomingStatus === 'paid'
        && currentTs > 0 && incomingTs > 0 && incomingTs < currentTs) {
        rejected.push({
          key: write.recKey,
          reason: '该报销单已有更新的支付记录，旧版本不能覆盖',
        });
        continue;
      }
    }
    if (current?.deleted) {
      const rowTs = rowTimestampOf(write.record);
      if (!rowTs || rowTs <= Number(current.updated_at)) {
        rejected.push({
          key: write.recKey,
          reason: '该记录已删除，陈旧副本不能将它复活',
        });
        continue;
      }
    }
    let nextWrite = write;
    // 付款申请列表投影可能隐藏了历史 Base64 收款码。客户端随后审核/支付该行时，
    // 写回的是带 _recvQrcodeOmitted 的精简行；服务端必须继承原图，不能把图片静默删掉。
    if (
      datasetKey.startsWith('payment_requests_')
      && write.record?._recvQrcodeOmitted === true
    ) {
      const merged = { ...write.record };
      delete merged._recvQrcodeOmitted;
      if (current && !current.deleted && merged.recvQrcode === undefined) {
        const currentRecord = parseRow(current);
        if (typeof currentRecord?.recvQrcode === 'string' && currentRecord.recvQrcode) {
          merged.recvQrcode = currentRecord.recvQrcode;
        }
        if (!merged.recvQrcodeImageId && currentRecord?.recvQrcodeImageId) {
          merged.recvQrcodeImageId = currentRecord.recvQrcodeImageId;
        }
      }
      nextWrite = { ...write, record: merged, json: JSON.stringify(merged) };
    }
    allowed.push(nextWrite);
  }
  return { allowed, rejected };
}

async function refreshLegacyMirror(
  datasetKey: string,
  owner: string,
  version: number,
  upserts: GenericRecordMutation[],
  deletes: Array<{ recKey: string; updatedAt: number }>,
): Promise<void> {
  const previous = await store.getDataset(datasetKey).catch(() => undefined);
  let json = '';
  try {
    const parsed = JSON.parse(previous?.dataset_json || '[]');
    if (!Array.isArray(parsed)) throw new Error('mirror-not-array');
    const byKey = new Map<string, any>();
    const order = new Map<string, number>();
    parsed.forEach((original, index) => {
      if (!original || typeof original !== 'object' || Array.isArray(original)) return;
      const recKey = explicitRecordKey(original)
        || `auto-${sha256(stableRecordJson(original)).slice(0, 40)}`;
      byKey.set(recKey, explicitRecordKey(original) ? original : { ...original, key: recKey });
      order.set(recKey, index);
    });
    deletes.forEach(row => byKey.delete(row.recKey));
    for (const row of upserts) {
      try {
        const record = JSON.parse(row.recordJson);
        if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
        byKey.set(row.recKey, record);
        order.set(row.recKey, Number(row.sortOrder) || 0);
      } catch { /* 坏行不进入兼容镜像，权威记录表仍已事务提交 */ }
    }
    const records = Array.from(byKey.entries())
      .sort((a, b) => (order.get(a[0]) || 0) - (order.get(b[0]) || 0))
      .map(([, record]) => record);
    json = JSON.stringify(records);
  } catch {
    const rows = await allActiveRows(datasetKey, owner);
    json = JSON.stringify(rows.map(rowToRecord).filter(Boolean));
  }
  await store.forceUpsertDataset(datasetKey, json, owner, version);
  await applyUsageDeltaForWrite(datasetKey, previous?.dataset_json || null, json);
}

export interface GenericSyncInput {
  key: string;
  operationId: string;
  upserts: any[];
  deletes?: any[];
  positions?: Record<string, unknown>;
  rowVersions?: Record<string, unknown>;
  baseVersion?: number;
  allowBulkDelete?: boolean;
}

export interface GenericSyncResult {
  written: number;
  deleted: number;
  rejected: GenericSyncRejection[];
  updatedAt: number;
  total: number;
  duplicate?: boolean;
  recordVersions: Record<string, number>;
}

async function syncGenericRecordsUnlocked(input: GenericSyncInput): Promise<GenericSyncResult> {
  if (!input.operationId || input.operationId.length < 12 || input.operationId.length > 191) {
    throw Object.assign(new Error('operationId 缺失或长度不合法'), { status: 400 });
  }
  const target = await ensureGenericRecordsMigrated(input.key);
  const previous = await getGenericOperationResponse(
    target.key,
    target.owner,
    input.operationId,
  );
  if (previous) {
    return { ...(previous as GenericSyncResult), duplicate: true };
  }
  const normalized = normalizeGenericRows(input.upserts);
  const rowVersions = input.rowVersions && typeof input.rowVersions === 'object'
    ? input.rowVersions
    : {};
  const checked = await filterTombstoneResurrections(
    target.key,
    target.owner,
    normalized.rows,
    rowVersions,
  );
  const rejected = [...normalized.rejected, ...checked.rejected];
  if (rejected.length > 0) {
    throw Object.assign(
      new Error(rejected[0]?.reason || '部分记录无法安全保存'),
      { status: 409, rejected },
    );
  }
  const deletes = Array.from(new Set<string>(
    (Array.isArray(input.deletes) ? input.deletes : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
      .slice(0, MAX_DELETES),
  ));
  if (checked.allowed.length === 0 && deletes.length > 0) {
    const active = await countGenericRecords(target.key, target.owner);
    const suspiciousBulkDelete = deletes.length >= 50 || (active > 0 && deletes.length >= active);
    if (suspiciousBulkDelete && input.allowBulkDelete !== true) {
      throw Object.assign(new Error('已阻止未确认的整表删除'), { status: 409 });
    }
  }
  const slots = checked.allowed.length + deletes.length + 1;
  const version = await reserveGenericVersion(
    target.key,
    target.owner,
    slots,
    Number(input.baseVersion) || 0,
  );
  const positions = input.positions && typeof input.positions === 'object'
    ? input.positions
    : {};
  const upserts: GenericRecordMutation[] = checked.allowed.map((row, index) => {
    const requested = Number(positions[row.recKey]);
    return {
      recKey: row.recKey,
      recordJson: row.json,
      updatedAt: version + index,
      sortOrder: Number.isFinite(requested) ? requested : row.position,
    };
  });
  const deleteRows = deletes.map((recKey, index) => ({
    recKey,
    updatedAt: version + upserts.length + index,
  }));
  const total = await countGenericRecords(target.key, target.owner);
  const mutationCount = upserts.length + deleteRows.length;
  const finalUpdatedAt = mutationCount > 0
    ? Math.max(version, version + mutationCount - 1)
    : version;
  const response: GenericSyncResult = {
    written: upserts.length,
    deleted: deleteRows.length,
    rejected: [],
    updatedAt: finalUpdatedAt,
    total,
    recordVersions: Object.fromEntries(
      upserts.map(row => [row.recKey, Number(row.updatedAt) || 0]),
    ),
  };
  const applied = await applyGenericRecordOperation(
    target.key,
    target.owner,
    input.operationId,
    upserts,
    deleteRows,
    response,
  );
  if (!applied.duplicate) {
    try {
      await refreshLegacyMirror(
        target.key,
        target.owner,
        response.updatedAt,
        upserts,
        deleteRows,
      );
    } catch (err: any) {
      console.error(`[generic-sync] 旧 JSON 镜像刷新失败: ${target.key}`, err?.message || err);
    }
  }
  return { ...(applied.response as GenericSyncResult), duplicate: applied.duplicate };
}

export async function syncGenericRecords(input: GenericSyncInput): Promise<GenericSyncResult> {
  if (!input.operationId || input.operationId.length < 12 || input.operationId.length > 191) {
    throw Object.assign(new Error('operationId 缺失或长度不合法'), { status: 400 });
  }
  const target = await ensureGenericRecordsMigrated(input.key);
  const lockKey = `${target.key}\0${target.owner}\0${input.operationId}`;
  const existing = operationInflight.get(lockKey);
  if (existing) return existing as Promise<GenericSyncResult>;
  const task = syncGenericRecordsUnlocked({ ...input, key: target.key }).finally(() => {
    if (operationInflight.get(lockKey) === task) operationInflight.delete(lockKey);
  });
  operationInflight.set(lockKey, task);
  return task;
}

function productRecycledAtMs(row: GenericRecordRow): number {
  try {
    const record = JSON.parse(String(row.record_json || '{}'));
    const parsed = Date.parse(String(record?._recycledAt || ''));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch { /* 坏行按更新时间兜底，后续仍可被正常清理 */ }
  return Math.max(0, Number(row.updated_at) || 0);
}

export interface ProductRecycleBinPurgeResult {
  purged: number;
  datasets: Array<{ key: string; owner: string; purged: number; updatedAt: number }>;
}

/**
 * 服务端权威清理商品回收站：按每个 dataset_key + owner 独立写入删除墓碑。
 * 同企业的子账号共享一个租户回收站；不同企业的记录永远不会进入同一批次。
 */
export async function purgeExpiredProductRecycleBin(options: {
  now?: number;
  retentionDays?: number;
  datasetKey?: string;
} = {}): Promise<ProductRecycleBinPurgeResult> {
  const now = Math.max(0, Number(options.now) || Date.now());
  const retentionDays = Math.max(
    1,
    Math.floor(Number(options.retentionDays) || PRODUCT_RECYCLE_BIN_RETENTION_DAYS),
  );
  const cutoffMs = now - retentionDays * 24 * 60 * 60_000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const exactKey = String(options.datasetKey || '').trim();
  const rows = await listExpiredProductRecycleBinRows(cutoffIso, cutoffMs, exactKey || undefined);

  const groups = new Map<string, { key: string; owner: string; recKeys: string[] }>();
  for (const row of rows) {
    const key = String(row.dataset_key || '');
    const owner = String(row.owner || '');
    const recKey = String(row.rec_key || '').trim();
    if (!key.startsWith(PRODUCT_RECYCLE_BIN_PREFIX) || !owner || !recKey) continue;
    if (exactKey && key !== exactKey) continue;
    if (productRecycledAtMs(row) > cutoffMs) continue;
    const groupKey = `${key}\u0000${owner}`;
    const group = groups.get(groupKey) || { key, owner, recKeys: [] };
    group.recKeys.push(recKey);
    groups.set(groupKey, group);
  }

  const datasets: ProductRecycleBinPurgeResult['datasets'] = [];
  let purged = 0;
  for (const group of groups.values()) {
    const recKeys = Array.from(new Set(group.recKeys)).filter(Boolean);
    let groupPurged = 0;
    let updatedAt = 0;
    for (let offset = 0; offset < recKeys.length; offset += MAX_DELETES) {
      const chunk = recKeys.slice(offset, offset + MAX_DELETES);
      const operationId = `recycle-purge-v1-${sha256(
        [group.key, group.owner, ...chunk].join('\u0000'),
      ).slice(0, 40)}`;
      const result = await syncGenericRecords({
        key: group.key,
        operationId,
        upserts: [],
        deletes: chunk,
        allowBulkDelete: true,
      });
      groupPurged += Number(result.deleted) || 0;
      updatedAt = Math.max(updatedAt, Number(result.updatedAt) || 0);
    }
    if (groupPurged > 0) {
      purged += groupPurged;
      datasets.push({
        key: group.key,
        owner: group.owner,
        purged: groupPurged,
        updatedAt,
      });
    }
  }
  return { purged, datasets };
}

/**
 * 旧整表 PUT 的兼容适配：只写与记录表不同的行；删除只认客户端显式申报的
 * removedIds，绝不把“本地少了几行”自动解释成删除。
 */
export async function replaceGenericRecordsFromLegacy(
  key: string,
  rows: any[],
  removedIds: any[] = [],
  requestedVersion = 0,
): Promise<GenericSyncResult | null> {
  if (!isGenericRecordKey(key)) return null;
  const target = await ensureGenericRecordsMigrated(key);
  const normalized = normalizeGenericRows(rows);
  if (normalized.rejected.length > 0) {
    throw Object.assign(new Error(normalized.rejected[0].reason), { status: 400 });
  }
  const current = await allActiveRows(target.key, target.owner);
  const currentByKey = new Map(current.map(row => [String(row.rec_key), row]));
  const changed = normalized.rows.filter(row => {
    const previous = currentByKey.get(row.recKey);
    return !previous || previous.record_json !== row.json;
  });
  const removedSet = new Set(
    (Array.isArray(removedIds) ? removedIds : [])
      .map(value => String(value || '').trim())
      .filter(Boolean)
      .slice(0, MAX_DELETES),
  );
  const deletes = [...removedSet].filter(recKey => currentByKey.has(recKey));
  const operationId = `legacy-${sha256([
    target.key,
    String(Math.floor(Number(requestedVersion) || 0)),
    normalized.rows.map(row => `${row.recKey}:${row.json}`).join('\u0000'),
    deletes.join('\u0000'),
  ].join('\u0001')).slice(0, 48)}`;
  return syncGenericRecords({
    key: target.key,
    operationId,
    upserts: changed.map(row => row.record),
    deletes,
    positions: Object.fromEntries(normalized.rows.map(row => [row.recKey, row.position])),
    baseVersion: requestedVersion,
    allowBulkDelete: true,
  });
}

export async function readGenericRecordsAsLegacy(key: string): Promise<{
  json: string;
  updatedAt: number;
  removedIds: string[];
} | null> {
  if (!isGenericRecordKey(key)) return null;
  const target = await ensureGenericRecordsMigrated(key);
  const rows = await allActiveRows(target.key, target.owner);
  return {
    json: JSON.stringify(rows.map(rowToRecord).filter(Boolean)),
    updatedAt: await latestGenericRecordVersion(target.key, target.owner),
    removedIds: await listDeletedGenericRecordKeys(target.key, target.owner),
  };
}

