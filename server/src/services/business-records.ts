/**
 * 商品 / 销售订单 / 账单的记录级业务层。
 *
 * 旧 pageData_* JSON 只用于首次迁移和旧小程序入口兼容；迁移完成后，
 * 增量读写都以三张记录表为准。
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
  setBusinessRecordOrder,
  allocateOrderSequence,
} from '../database/business-record-store';
import { filterLedgerRows } from './deleteLedger';

const LEGACY_PREFIX: Record<BusinessRecordKind, string> = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales-order-manage_',
  bills: 'pageData_customer_bill-detail_',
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

export function normalizeBusinessRows(kind: BusinessRecordKind, rows: any[]): Array<{ key: string; record: any }> {
  const byKey = new Map<string, { key: string; record: any }>();
  for (const original of Array.isArray(rows) ? rows : []) {
    if (!original || typeof original !== 'object') continue;
    const key = recordKeyOf(kind, original);
    let record = key ? original : { ...original, key: autoRecordKey(kind, original) };
    if (kind === 'orders') {
      const payMethod = String(record.payMethod || '');
      const tags = `${String(record.orderTag || '')},${String(record.orderTags || '')}`;
      const isBalancePay = payMethod === '余额支付' || tags.includes('余额支付');
      const status = String(record.orderStatus || '');
      const total = (Number(record.productAmount) || 0) + (Number(record.freight) || 0);
      const paid = Number(record.paidAmount) || 0;
      const hasReceipt = Boolean(record.payTime || record.payConfirmed)
        || String(record.orderLog || '').includes('确认收款');
      // 收款是业务事实，状态是它的派生结果。成熟 ERP 不会允许“已收满但仍待付款”的订单长期存在；
      // 这里仅纠正待付款/部分付款，不覆盖已发货、已完成、已取消等后续人工流程状态。
      if (isBalancePay && (status === '待付款' || status === '部分付款')
        && total > 0 && paid + 0.01 >= total && hasReceipt) {
        record = {
          ...record,
          orderStatus: '已付款',
          payTime: record.payTime || new Date().toLocaleString('zh-CN'),
        };
      }
    }
    const actualKey = key || String(record.key || '');
    if (actualKey) byKey.set(actualKey, { key: actualKey, record });
  }
  return Array.from(byKey.values());
}

async function runMigration(kind: BusinessRecordKind, owner: string): Promise<void> {
  const marker = `sys_biz_records_migrated_v1_${kind}_${owner}`;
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

/** 服务端创建订单并分配不可重复的 MC 编号。 */
export async function createBusinessOrder(owner: string, input: any) {
  if (!owner || !input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('订单内容无效'), { status: 400 });
  }
  const normalized = normalizeBusinessRows('orders', [input])[0];
  if (!normalized) throw Object.assign(new Error('订单内容无效'), { status: 400 });
  const normalizedInput = normalized.record;
  let maxExisting = 0;
  let minSortOrder: number | null = null;
  let offset = 0;
  while (true) {
    const rows = await listBusinessRecords('orders', owner, {
      includeDeleted: true,
      limit: 20000,
      offset,
    });
    for (const row of rows) {
      const sortOrder = Number(row.sort_order);
      if (Number.isFinite(sortOrder)) {
        minSortOrder = minSortOrder === null ? sortOrder : Math.min(minSortOrder, sortOrder);
      }
      const candidates = [row.rec_key];
      try {
        const rec = JSON.parse(row.record_json);
        candidates.push(rec?.id, rec?.key);
      } catch { /* ignore bad historical row */ }
      candidates.forEach(value => {
        const match = /^MC(\d+)/i.exec(String(value || '').trim());
        if (match) maxExisting = Math.max(maxExisting, Number(match[1]) || 0);
      });
    }
    if (rows.length < 20000) break;
    offset += rows.length;
  }
  const sequence = await allocateOrderSequence(owner, maxExisting + 1);
  const orderNo = `MC${String(sequence).padStart(6, '0')}`;
  const updatedAt = await reserveBusinessRecordVersion('orders', owner, 1, Date.now());
  const record = {
    ...normalizedInput,
    key: orderNo,
    id: orderNo,
    orderNo,
    updatedAtTs: updatedAt,
  };
  await upsertBusinessRecordsBulk('orders', owner, [{
    recKey: orderNo,
    recordJson: JSON.stringify(record),
    updatedAt,
    // 订单列表按 sort_order 升序。新订单必须排到第一页顶部；历史实现写入毫秒时间戳，
    // 会让新订单同步一次后被排到列表末尾，表现为“新增后刷新才偶尔看到”。
    sortOrder: minSortOrder === null ? -1 : minSortOrder - 1,
  }]);
  return { orderNo, record, updatedAt };
}

function rowsToRecords(kind: BusinessRecordKind, rows: Array<{ rec_key?: string; record_json: string }>): any[] {
  const out: any[] = [];
  for (const row of rows) {
    try {
      const record = JSON.parse(row.record_json);
      if (record && typeof record === 'object') {
        if (!record.key && row.rec_key) record.key = row.rec_key;
        out.push(record);
      }
    } catch { /* 坏行不阻断整表 */ }
  }
  return normalizeBusinessRows(kind, out).map(row => row.record);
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
  const normalized = normalizeBusinessRows(target.kind, rows);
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

