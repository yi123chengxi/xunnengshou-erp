import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/database/store';
import {
  listReconciliationRecordsForRole,
  migrateAllLegacyReconciliationRecords,
  saveReconciliationBatchForActor,
  saveReconciliationRecordForActor,
} from '../src/services/reconciliation-records';

const SUPPLIER = 'reconsupplier01';
const PURCHASER = 'reconpurchaser02';
const OTHER = 'reconother0003';
const KEY = 'recon-test-key-001';

async function seedParties(): Promise<void> {
  const ts = Date.now();
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: SUPPLIER, companyName: '测试供方有限公司', companyNo: 'SUP-TEST-01' },
    { username: PURCHASER, companyName: '测试采购商有限公司', companyNo: 'PUR-TEST-02' },
    { username: OTHER, companyName: '无关公司', companyNo: 'OTH-TEST-03' },
  ]), '', ts);
}

function supplierRecord(over: Record<string, any> = {}): any {
  return {
    key: KEY,
    docNo: 'DOC-RECON-001',
    reconType: 'customer',
    counterparty: '测试采购商有限公司',
    supplierUsername: SUPPLIER,
    supplierName: '测试供方有限公司',
    customerUsername: PURCHASER,
    customerName: '测试采购商有限公司',
    initiator: 'supplier',
    ourAmount: 100,
    theirAmount: 0,
    reconResult: 'pending',
    diffDesc: '等待采购商入账',
    date: '2026-12-23',
    ourEntryDate: '2026-12-23',
    theirEntryDate: '-',
    source: 'bill',
    details: [
      { itemNo: 'SKU-1', itemName: '商品一', ourQty: 2, theirQty: 0, ourPrice: 20, theirPrice: 0, ourSubTotal: 40, theirSubTotal: 0, match: false },
      { itemNo: 'SKU-2', itemName: '商品二', ourQty: 3, theirQty: 0, ourPrice: 20, theirPrice: 0, ourSubTotal: 60, theirSubTotal: 0, match: false },
    ],
    ...over,
  };
}

test('旧 recon_db_* 供采双方副本迁移为一条记录并合并互补字段', async () => {
  await seedParties();
  const ts1 = Date.now() - 2000;
  const ts2 = Date.now() - 1000;
  await store.forceUpsertDataset(
    `recon_db_supplier_${SUPPLIER}`,
    JSON.stringify([supplierRecord()]),
    SUPPLIER,
    ts1,
  );
  await store.forceUpsertDataset(
    `recon_db_purchaser_${PURCHASER}`,
    JSON.stringify([supplierRecord({
      theirAmount: 100,
      theirEntryDate: '2026-12-23',
      customerNo: 'PUR-TEST-02',
      reconResult: 'matched',
      diffDesc: '',
    })]),
    PURCHASER,
    ts2,
  );

  const supplierView = await listReconciliationRecordsForRole(SUPPLIER, 'supplier');
  const purchaserView = await listReconciliationRecordsForRole(PURCHASER, 'purchaser');
  assert.equal(supplierView.list.length, 1);
  assert.equal(purchaserView.list.length, 1);
  const row = supplierView.list[0];
  assert.equal(row.key, KEY);
  assert.equal(row.supplierUsername, SUPPLIER);
  assert.equal(row.customerUsername, PURCHASER);
  assert.equal(row.customerNo, 'PUR-TEST-02');
  assert.equal(row.theirAmount, 100);
  assert.equal(row.details.length, 2);
  assert.equal(purchaserView.list[0].reconResult, 'matched');
});

test('记录级保存支持版本冲突、租户隔离、增量读取和墓碑防复活', async () => {
  const before = await listReconciliationRecordsForRole(SUPPLIER, 'supplier');
  const original = before.list[0];
  const oldVersion = Number(original._rowVersion);
  const saved = await saveReconciliationRecordForActor(SUPPLIER, 'supplier', {
    ...original,
    diffDesc: '供方更新差异说明',
  }, oldVersion);
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.ok(saved.updatedAt > oldVersion);

  const conflict = await saveReconciliationRecordForActor(SUPPLIER, 'supplier', {
    ...original,
    diffDesc: '旧版本覆盖',
  }, oldVersion);
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.status, 409);

  const forbidden = await saveReconciliationRecordForActor(OTHER, 'supplier', {
    ...original,
    diffDesc: '越权修改',
  });
  assert.equal(forbidden.ok, false);
  if (!forbidden.ok) assert.equal(forbidden.status, 403);

  const savedVersion = saved.updatedAt;
  const purchaser = await listReconciliationRecordsForRole(PURCHASER, 'purchaser');
  assert.equal(purchaser.list[0].diffDesc, '供方更新差异说明');
  const incremental = await listReconciliationRecordsForRole(SUPPLIER, 'supplier', { since: oldVersion });
  assert.equal(incremental.list.length, 1);
  assert.equal(incremental.list[0].diffDesc, '供方更新差异说明');
  // 再次执行旧数据迁移必须幂等，不能用旧整库快照覆盖刚保存的新版本。
  await migrateAllLegacyReconciliationRecords();
  const afterMigrateAgain = await listReconciliationRecordsForRole(SUPPLIER, 'supplier');
  assert.equal(afterMigrateAgain.list[0].diffDesc, '供方更新差异说明');

  const tomb = await saveReconciliationBatchForActor(PURCHASER, 'purchaser', [{
    key: KEY,
    expectedVersion: savedVersion,
    record: { ...purchaser.list[0], delisted: true, delistedAt: new Date().toISOString(), reconResult: 'matched' },
  }], []);
  assert.equal(tomb.applied.length, 1);
  assert.equal(tomb.applied[0].record.delisted, true);

  const afterTomb = await listReconciliationRecordsForRole(SUPPLIER, 'supplier');
  assert.equal(afterTomb.list.length, 0);
  const changes = await listReconciliationRecordsForRole(SUPPLIER, 'supplier', { since: savedVersion });
  assert.deepEqual(changes.deletes, [KEY]);
  assert.equal(changes.list.length, 0);

  const revive = await saveReconciliationRecordForActor(SUPPLIER, 'supplier', {
    ...original,
    delisted: false,
  });
  assert.equal(revive.ok, false);
  if (!revive.ok) assert.equal(revive.status, 409);
});
