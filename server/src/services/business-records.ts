/**
 * 商品 / 销售订单 / 账单 / 采购账单的记录级业务层。
 *
 * 旧 pageData_* / purchaser_bills_* JSON 只用于首次迁移和旧小程序入口兼容；
 * 迁移完成后，增量读写都以四张记录表为准。
 */
import { store } from '../database/store';
import {
  BusinessRecordKind,
  listBusinessRecords,
  listBusinessRecordsChangedSince,
  countBusinessRecords,
  latestBusinessRecordVersion,
  upsertBusinessRecordsBulk,
  deleteBusinessRecordsBulk,
  getBusinessRecord,
  getBusinessRecordsByKeys,
  setBusinessRecordOrder,
} from '../database/business-record-store';
import { filterLedgerRows } from './deleteLedger';

// 前缀即页面侧的兼容镜键，必须与 ModuleChildPage 的 dataStorageKey 完全一致：
// 订单是 pageData_sales_order-manage_（sales 后是下划线），不是 pageData_sales-order-manage_。
const LEGACY_PREFIX: Record<BusinessRecordKind, string> = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales_order-manage_',
  bills: 'pageData_customer_bill-detail_',
  purchases: 'purchaser_bills_',
};

const migrationInflight = new Map<string, Promise<void>>();
const versionQueues = new Map<string, { tail: Promise<void>; last: number }>();

export interface LegacyDatasetTarget {
  kind: BusinessRecordKind;
  owner: string;
  prefix: string;
}

export function parseLegacyBusinessDatasetKey(key: string): LegacyDatasetTarget | null {
  for (const kind of Object.keys(LEGACY_PREFIX) as BusinessRecordKind[]) {
    const prefix = LEGACY_PREFIX[kind];
    if (!key.startsWith(prefix)) continue;
    const owner = key.slice(prefix.length);
    return owner ? { kind, owner, prefix } : null;
  }
  return null;
}

export function recordKeyOf(kind: BusinessRecordKind, record: any): string {
  if (!record || typeof record !== 'object') return '';
  const candidates = kind === 'products'
    ? [record.key, record.productKey, record.id]
    : kind === 'orders'
      ? [record.key, record.id]
      : [record.key, record.id];
  for (const value of candidates) {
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

/** 已发货/已完成是履约终态，不能再保留审核流转标签。 */
export function isTerminalOrderStatus(status: unknown): boolean {
  const value = String(status ?? '').trim();
  return value === '已发货' || value === '已完成';
}

/**
 * 清理终态订单残留的旧审核状态。
 * 旧客户端或历史冲突可能把 auditStatus=已审核 再传回来，服务端统一兜底，
 * 保证记录表、接口响应与迁移入口采用同一口径。
 */
export function normalizeOrderRecord<T extends Record<string, any>>(record: T): T {
  if (!record || !isTerminalOrderStatus(record.orderStatus)) return record;
  if (record.auditStatus === undefined || record.auditStatus === null || record.auditStatus === '') return record;
  return { ...record, auditStatus: '' };
}

const ORDER_STATUS_RANK: Record<string, number> = {
  '': 0,
  '待付款': 0,
  '部分付款': 1,
  '已付款': 2,
  '待发货': 2,
  '已发货': 3,
  '已完成': 4,
};

/**
 * 订单并发写入保护：
 * - 旧浏览器发来的低阶段状态不能覆盖服务器已经推进的订单；
 * - 已发货/已完成订单不能被发货前快照整行覆盖；
 * - orderLog 是追加事实，只做并集，任何快照都不能清空已有日志。
 */
export function mergeProtectedOrderRecord<T extends Record<string, any>>(
  existing: T | null | undefined,
  incoming: T,
): T {
  if (!existing || !incoming) return incoming;
  const mergedLog = mergeBillLogs(existing.orderLog, incoming.orderLog);
  const existingStatus = String(existing.orderStatus || '').trim();
  const incomingStatus = String(incoming.orderStatus || '').trim();
  const existingRank = ORDER_STATUS_RANK[existingStatus] ?? -1;
  const incomingRank = ORDER_STATUS_RANK[incomingStatus] ?? -1;

  // 服务器已经处于更高履约阶段（尤其已发货/已完成）时，旧快照整行作废，
  // 只接受其中可能新增的日志事件。
  if (existingRank >= 0 && incomingRank >= 0 && existingRank > incomingRank) {
    return normalizeOrderRecord({ ...existing, orderLog: mergedLog });
  }
  if (isTerminalOrderStatus(existingStatus)) {
    // 同为终态时以服务器现状为准；只有“已发货 -> 已完成”这种正向推进才接收 incoming。
    if (!(existingStatus === '已发货' && incomingStatus === '已完成')) {
      return normalizeOrderRecord({ ...existing, orderLog: mergedLog });
    }
  }
  return normalizeOrderRecord({ ...existing, ...incoming, orderLog: mergedLog });
}

const BILL_PRICE_LOCKED: Record<'bills' | 'purchases', string[]> = {
  bills: ['对账完成', '确认无误', '按采方入账'],
  purchases: ['对账完成', '已对账', '按供方入账', '确认无误'],
};

const hasOwnField = (obj: any, key: string): boolean => !!obj && Object.prototype.hasOwnProperty.call(obj, key);
const cloneJsonValue = <T,>(value: T): T => {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
};

function isValidServerBillLock(lock: any): boolean {
  return !!lock && typeof lock === 'object' && Array.isArray(lock.items)
    && Number.isFinite(Number(lock.totalAmount));
}

function createServerBillLock(record: any): any {
  const items = cloneJsonValue(Array.isArray(record?.items) ? record.items : []);
  const totalQtyRaw = hasOwnField(record, 'totalQty') ? Number(record.totalQty) : Number(record?.totalCount);
  const totalQty = Number.isFinite(totalQtyRaw)
    ? totalQtyRaw
    : items.reduce((sum: number, it: any) => sum + (Number(it?.quantity) || 0), 0);
  const lock: any = {
    items,
    totalAmount: Number(record?.totalAmount) || 0,
    totalQty,
    lockedAt: new Date().toISOString(),
  };
  if (hasOwnField(record, 'totalCount')) lock.totalCount = Number(record.totalCount) || 0;
  if (hasOwnField(record, 'productDetail')) lock.productDetail = String(record.productDetail || '');
  const status = String(record?.reconcileResult ?? record?.reconResult ?? '').trim();
  if (status) lock.status = status;
  return lock;
}

function applyServerBillLock(record: any, lock: any): any {
  const out: any = {
    ...record,
    items: cloneJsonValue(lock.items),
    totalAmount: Number(lock.totalAmount) || 0,
    _priceLock: cloneJsonValue(lock),
  };
  if (hasOwnField(record, 'totalQty')) out.totalQty = Number(lock.totalQty) || 0;
  if (hasOwnField(record, 'totalCount') || lock.totalCount !== undefined) {
    out.totalCount = Number(lock.totalCount ?? lock.totalQty) || 0;
  }
  if (hasOwnField(record, 'productDetail') || lock.productDetail !== undefined) {
    out.productDetail = String(lock.productDetail ?? record?.productDetail ?? '');
  }
  return out;
}

function isLockedBillRecord(kind: 'bills' | 'purchases', record: any): boolean {
  const status = String((kind === 'bills' ? record?.reconResult : record?.reconcileResult) || '').trim();
  return BILL_PRICE_LOCKED[kind].includes(status);
}

function mergeBillLogs(existingLog: any, incomingLog: any): any {
  if (existingLog === undefined || existingLog === null || existingLog === '') return incomingLog;
  const parseLog = (raw: any): any[] | null => {
    if (Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  };
  const existingEntries = parseLog(existingLog);
  const incomingEntries = parseLog(incomingLog);
  if (!existingEntries) return incomingLog ?? existingLog;
  if (!incomingEntries || incomingEntries.length === 0) return JSON.stringify(existingEntries);
  const logKey = (entry: any): string => [
    String(entry?.time || ''),
    String(entry?.action || ''),
    String(entry?.operator || ''),
    String(entry?.detail || ''),
  ].join('\u0001');
  const seen = new Set(existingEntries.map(logKey));
  const merged = [...existingEntries];
  incomingEntries.forEach((entry: any) => {
    const key = logKey(entry);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(entry);
  });
  return JSON.stringify(merged);
}

/** 只有新客户端明确撤回对账/撤回确认时携带的新解锁时间戳，才允许解除既有价格锁。 */
function isExplicitBillLockRelease(incoming: any, existing: any): boolean {
  if (!hasOwnField(incoming, '_priceLock') || incoming._priceLock !== null) return false;
  const releasedAt = Number(incoming?._priceLockReleasedAt) || 0;
  const existingReleasedAt = Number(existing?._priceLockReleasedAt) || 0;
  return releasedAt > 0 && releasedAt > existingReleasedAt;
}

/** 服务端统一兜底：终态账单必须带不可变价格锁，并始终以锁内金额/明细为准。 */
export function normalizeLockedBillRecord<T extends Record<string, any>>(
  kind: BusinessRecordKind,
  record: T,
): T {
  if (kind !== 'bills' && kind !== 'purchases') return record;
  if (!isLockedBillRecord(kind, record)) {
    if (hasOwnField(record, '_priceLock') && record._priceLock !== null) {
      return { ...record, _priceLock: null };
    }
    return record;
  }
  const lock = isValidServerBillLock(record._priceLock) ? record._priceLock : createServerBillLock(record);
  const locked = applyServerBillLock(record, lock);
  const sameQty = (!hasOwnField(record, 'totalQty') && !hasOwnField(locked, 'totalQty'))
    || Number(record.totalQty) === Number(locked.totalQty);
  const sameCount = (!hasOwnField(record, 'totalCount') && !hasOwnField(locked, 'totalCount'))
    || Number(record.totalCount) === Number(locked.totalCount);
  const same = JSON.stringify(record.items ?? []) === JSON.stringify(locked.items)
    && JSON.stringify(record._priceLock ?? null) === JSON.stringify(locked._priceLock)
    && Number(record.totalAmount) === Number(locked.totalAmount)
    && sameQty && sameCount;
  return same ? record : locked;
}

/**
 * 旧客户端未带 _priceLock 时，用数据库已有锁保护已锁定账单；
 * _priceLock:null 是新客户端“已撤回、允许重新计价”的显式解锁标记。
 */
export function preserveExistingBillPriceLock<T extends Record<string, any>>(
  kind: BusinessRecordKind,
  incoming: T,
  existingJson?: string,
): T {
  if ((kind !== 'bills' && kind !== 'purchases') || !existingJson) return incoming;
  let existing: any = null;
  try { existing = JSON.parse(existingJson); } catch { return incoming; }
  if (!existing || typeof existing !== 'object') return incoming;
  const existingLock = isValidServerBillLock(existing._priceLock)
    ? existing._priceLock
    : (isLockedBillRecord(kind, existing) ? createServerBillLock(existing) : null);
  if (existingLock && !isExplicitBillLockRelease(incoming, existing)) {
    const statusField = kind === 'bills' ? 'reconResult' : 'reconcileResult';
    const diffField = kind === 'bills' ? 'diffDesc' : 'diffNote';
    const protectedRecord: any = {
      ...incoming,
      [statusField]: existing[statusField],
      [diffField]: existing[diffField] ?? incoming[diffField],
      supplierReconPerson: existing.supplierReconPerson ?? incoming.supplierReconPerson,
      purchaserReconPerson: existing.purchaserReconPerson ?? incoming.purchaserReconPerson,
      confirmTime: existing.confirmTime ?? incoming.confirmTime,
      lastReconWithdrawAt: existing.lastReconWithdrawAt ?? incoming.lastReconWithdrawAt,
      billLog: mergeBillLogs(existing.billLog, incoming.billLog),
    };
    if (existing._billEdited === true) protectedRecord._billEdited = true;
    if (existing._priceLockReleasedAt) protectedRecord._priceLockReleasedAt = existing._priceLockReleasedAt;
    else delete protectedRecord._priceLockReleasedAt;
    return applyServerBillLock(protectedRecord, existingLock);
  }
  // 尚未进入对账终态但人工编辑过的行：旧页面按订单重建出的未编辑整行不得覆盖编辑后的数量/单价/金额。
  if (existing._billEdited === true && incoming._billEdited !== true) {
    const protectedRecord: any = { ...incoming };
    ['items', 'totalCount', 'totalAmount', 'totalQty', 'productDetail', 'customerCode', '_custEdited'].forEach((field) => {
      if (hasOwnField(existing, field)) protectedRecord[field] = cloneJsonValue(existing[field]);
    });
    protectedRecord._billEdited = true;
    protectedRecord.billLog = mergeBillLogs(existing.billLog, incoming.billLog);
    return protectedRecord;
  }
  return incoming;
}

export function normalizeBusinessRows(kind: BusinessRecordKind, rows: any[]): Array<{ key: string; record: any }> {
  const byKey = new Map<string, { key: string; record: any }>();
  for (const original of Array.isArray(rows) ? rows : []) {
    if (!original || typeof original !== 'object') continue;
    const key = recordKeyOf(kind, original);
    let record = key ? { ...original } : { ...original, key: autoRecordKey(kind, original) };
    if (kind === 'orders') record = normalizeOrderRecord(record);
    if (kind === 'bills' || kind === 'purchases') record = normalizeLockedBillRecord(kind, record);
    if (kind === 'products') {
      // 身份与来源字段只在接口响应中临时注入；数据库正文不保存客户端可伪造的副本。
      delete record._recordUid;
      delete record._originTenant;
      delete record._sourceRecordUid;
      // 编码类字段按文本规范化：避免 Excel 数字单元格导致前导零丢失和前端搜索异常。
      ['styleCode', 'productCode', 'shortName', 'name', 'unit', 'supplierName'].forEach((field) => {
        if (record[field] !== undefined && record[field] !== null) {
          record[field] = String(record[field]).trim();
        }
      });
    }
    const actualKey = key || String(record.key || '');
    if (actualKey) byKey.set(actualKey, { key: actualKey, record });
  }
  return Array.from(byKey.values());
}

async function runMigration(kind: BusinessRecordKind, owner: string): Promise<void> {
  // 订单旧键拼写纠正后必须重跑一次迁移：旧键时代写入时已经打过 v1 标记（当时读的是空旁桶），
  // 沿用 v1 会让迁移继续被跳过，页面切到记录表后存量订单会全部“消失”。
  const marker = `sys_biz_records_migrated_${kind === 'orders' ? 'v2' : 'v1'}_${kind}_${owner}`;
  try {
    if (await store.getDataset(marker)) return;
    const legacyKey = `${LEGACY_PREFIX[kind]}${owner}`;
    const legacy = await store.getDataset(legacyKey);
    let parsed: any[] = [];
    if (legacy) {
      try {
        const value = JSON.parse(legacy.dataset_json || '[]');
        parsed = Array.isArray(value) ? value : [];
      } catch {
        // 坏 JSON 不写迁移标记，也不允许新表先写入一半。
        throw new Error(`旧数据 JSON 无法解析: ${legacyKey}`);
      }
      parsed = await filterLedgerRows(legacyKey, parsed);
    }
    const normalized = normalizeBusinessRows(kind, parsed);
    if (normalized.length !== parsed.length) {
      console.warn(
        `[business-records] ${legacyKey} 有 ${parsed.length - normalized.length} 条记录缺少可用 key，已跳过`,
      );
    }
    const version = Number(legacy?.updated_at) || Date.now();
    await upsertBusinessRecordsBulk(
      kind,
      owner,
      normalized.map((row, i) => ({
        recKey: row.key,
        recordJson: JSON.stringify(row.record),
        updatedAt: version + i,
        sortOrder: i,
      })),
    );
    if (normalized.length > 0) {
      console.log(`[business-records] ${legacyKey} -> ${kind} ${normalized.length} 行`);
    }
    await store.forceUpsertDataset(marker, '1', '', Date.now());
  } catch (err: any) {
    console.error(`[business-records] ${kind}/${owner} 迁移失败:`, err?.message || err);
    throw err;
  }
}

export async function ensureBusinessRecordsMigrated(kind: BusinessRecordKind, owner: string): Promise<void> {
  const key = `${kind}\0${owner}`;
  const existing = migrationInflight.get(key);
  if (existing) return existing;
  const task = runMigration(kind, owner).finally(() => {
    if (migrationInflight.get(key) === task) migrationInflight.delete(key);
  });
  migrationInflight.set(key, task);
  return task;
}

/**
 * 为同一租户的数据集分配单调版本区间。
 * 当前部署为单 PM2 实例；进程重启后会从数据库最大版本继续，避免同一毫秒的
 * 并发写造成增量游标漏记录。未来多实例部署时应把此锁迁到数据库/Redis。
 */
export function reserveBusinessRecordVersion(
  kind: BusinessRecordKind,
  owner: string,
  slots: number,
  requested = 0,
): Promise<number> {
  const queueKey = `${kind}\0${owner}`;
  const state = versionQueues.get(queueKey) || { tail: Promise.resolve(), last: 0 };
  versionQueues.set(queueKey, state);
  return new Promise<number>((resolve, reject) => {
    state.tail = state.tail.then(async () => {
      try {
        const persisted = await latestBusinessRecordVersion(kind, owner);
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
    }).catch(() => { /* 队列继续，不让一次失败阻断后续版本分配 */ });
  });
}

function rowsToRecords(kind: BusinessRecordKind, rows: Array<{
  rec_key?: string;
  record_json: string;
  record_uid?: string | null;
  origin_tenant?: string;
  source_record_uid?: string | null;
}>): any[] {
  const out: any[] = [];
  const provenance = new Map<string, {
    recordUid: string;
    originTenant: string;
    sourceRecordUid: string;
  }>();
  for (const row of rows) {
    try {
      const record = JSON.parse(row.record_json);
      if (record && typeof record === 'object') {
        if (!record.key && row.rec_key) record.key = row.rec_key;
        if (kind === 'products' && row.record_uid && row.rec_key) {
          provenance.set(String(row.rec_key), {
            recordUid: String(row.record_uid),
            originTenant: String(row.origin_tenant || ''),
            sourceRecordUid: String(row.source_record_uid || ''),
          });
        }
        out.push(record);
      }
    } catch { /* 坏行不阻断整表 */ }
  }
  return normalizeBusinessRows(kind, out).map(row => {
    if (kind !== 'products') return row.record;
    const meta = provenance.get(String(recordKeyOf(kind, row.record) || row.key || ''));
    if (!meta) return row.record;
    return {
      ...row.record,
      _recordUid: meta.recordUid,
      _originTenant: meta.originTenant,
      ...(meta.sourceRecordUid ? { _sourceRecordUid: meta.sourceRecordUid } : {}),
    };
  });
}

export async function businessRecordSnapshot(
  kind: BusinessRecordKind,
  owner: string,
  options: { limit?: number; offset?: number } = {},
): Promise<{ list: any[]; total: number; updatedAt: number; hasMore: boolean; sortOrders: Record<string, number> }> {
  await ensureBusinessRecordsMigrated(kind, owner);
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 20000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const [rows, total, updatedAt] = await Promise.all([
    listBusinessRecords(kind, owner, { limit, offset }),
    countBusinessRecords(kind, owner),
    latestBusinessRecordVersion(kind, owner),
  ]);
  return {
    list: rowsToRecords(kind, rows),
    total,
    updatedAt,
    hasMore: offset + rows.length < total,
    sortOrders: Object.fromEntries(rows.map(row => [row.rec_key, Number(row.sort_order) || 0])),
  };
}

export async function businessRecordChanges(
  kind: BusinessRecordKind,
  owner: string,
  since: number,
  options: { limit?: number; offset?: number } = {},
): Promise<{
  list: any[];
  deletes: string[];
  sortOrders: Record<string, number>;
  total: number;
  updatedAt: number;
  hasMore: boolean;
  count: number;
}> {
  await ensureBusinessRecordsMigrated(kind, owner);
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 20000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const [rows, total] = await Promise.all([
    listBusinessRecordsChangedSince(kind, owner, since, { limit, offset }),
    countBusinessRecords(kind, owner),
  ]);
  const activeRows = rows.filter(row => !row.deleted);
  return {
    list: rowsToRecords(kind, activeRows),
    deletes: rows.filter(row => row.deleted).map(row => String(row.rec_key)),
    sortOrders: Object.fromEntries(
      activeRows.map(row => [row.rec_key, Number(row.sort_order) || 0]),
    ),
    total,
    updatedAt: rows.reduce((max, row) => Math.max(max, Number(row.updated_at) || 0), since),
    hasMore: rows.length >= limit,
    count: rows.length,
  };
}

async function allBusinessRecordRows(kind: BusinessRecordKind, owner: string): Promise<any[]> {
  const pageSize = 20000;
  const rows: any[] = [];
  let offset = 0;
  while (true) {
    const page = await listBusinessRecords(kind, owner, { limit: pageSize, offset });
    rows.push(...page);
    if (page.length < pageSize) break;
    offset += page.length;
  }
  return rows;
}

export async function allBusinessRecordList(kind: BusinessRecordKind, owner: string): Promise<any[]> {
  await ensureBusinessRecordsMigrated(kind, owner);
  return rowsToRecords(kind, await allBusinessRecordRows(kind, owner));
}

export async function businessRecordVersion(kind: BusinessRecordKind, owner: string): Promise<number> {
  await ensureBusinessRecordsMigrated(kind, owner);
  return latestBusinessRecordVersion(kind, owner);
}

export async function readBusinessRecordsForLegacyKey(key: string): Promise<any[] | null> {
  const target = parseLegacyBusinessDatasetKey(key);
  if (!target) return null;
  const list = await allBusinessRecordList(target.kind, target.owner);
  return filterLedgerRows(key, list);
}

/**
 * 小程序和旧服务端入口仍按完整数组读写。这里把完整数组写入转换为记录级差分，
 * 不再覆盖 dataset_store 中那份巨大的旧 JSON。
 */
export async function replaceBusinessRecordsFromLegacyRows(key: string, rows: any[]): Promise<boolean> {
  const target = parseLegacyBusinessDatasetKey(key);
  if (!target) return false;
  await ensureBusinessRecordsMigrated(target.kind, target.owner);
  const existing = await allBusinessRecordRows(target.kind, target.owner);
  const existingByKey = new Map(existing.map(row => [row.rec_key, row]));
  const preparedRows = (Array.isArray(rows) ? rows : []).map((row: any) => {
    const key = recordKeyOf(target.kind, row);
    const prev = key ? existingByKey.get(key) : undefined;
    return preserveExistingBillPriceLock(
      target.kind,
      row,
      prev && !Number(prev.deleted) ? prev.record_json : undefined,
    );
  });
  const normalized = normalizeBusinessRows(target.kind, preparedRows);
  const nextKeys = new Set(normalized.map(row => row.key));
  const changed: Array<{ key: string; record: any; position: number }> = [];
  normalized.forEach((row, position) => {
    const prev = existingByKey.get(row.key);
    const json = JSON.stringify(row.record);
    if (!prev || prev.deleted || prev.record_json !== json) changed.push({ ...row, position });
  });
  const removed = existing.filter(row => !nextKeys.has(row.rec_key));
  const version = await reserveBusinessRecordVersion(
    target.kind,
    target.owner,
    changed.length + removed.length + 1,
    Date.now(),
  );
  await upsertBusinessRecordsBulk(
    target.kind,
    target.owner,
    changed.map((row, i) => ({
      recKey: row.key,
      recordJson: JSON.stringify(row.record),
      updatedAt: version + i,
      sortOrder: row.position,
    })),
  );
  await deleteBusinessRecordsBulk(
    target.kind,
    target.owner,
    removed.map((row, i) => ({
      recKey: row.rec_key,
      updatedAt: version + changed.length + i,
    })),
  );
  if (changed.length > 0 || existing.some(row => !nextKeys.has(row.rec_key))) {
    await setBusinessRecordOrder(
      target.kind,
      target.owner,
      normalized.map(row => row.key),
      version + changed.length + removed.length + 1,
    );
  }
  return true;
}

export async function businessRecordBelongsToActor(
  kind: BusinessRecordKind,
  owner: string,
  recKey: string,
  actorRoot: string,
  rootOf: (username: string) => string,
): Promise<boolean> {
  if (kind === 'products') return false;
  const row = await getBusinessRecord(kind, owner, recKey);
  if (!row || row.deleted) return false;
  let record: any = null;
  try { record = JSON.parse(row.record_json); } catch { return false; }
  return recordReferencesRoot(kind, record, actorRoot, rootOf);
}

export function recordReferencesRoot(
  kind: BusinessRecordKind,
  record: any,
  actorRoot: string,
  rootOf: (username: string) => string,
): boolean {
  if (!record || typeof record !== 'object' || !actorRoot) return false;
  const pushRef = String(record.pushRef || '');
  const at = pushRef.lastIndexOf('@');
  if (at > 0 && rootOf(pushRef.slice(at + 1)) === actorRoot) return true;
  const fields = kind === 'orders'
    ? ['purchaserUsername', 'buyerUsername', 'customerUsername', 'createdByUsername']
    : ['purchaserUsername', 'buyerUsername', 'customerUsername', 'supplierUsername', 'createdByUsername'];
  return fields.some(field => {
    const value = String(record[field] || '');
    return !!value && rootOf(value) === actorRoot;
  });
}

export async function reorderBusinessRecords(
  kind: BusinessRecordKind,
  owner: string,
  keys: string[],
  version?: number,
): Promise<void> {
  await setBusinessRecordOrder(kind, owner, keys, version);
}

