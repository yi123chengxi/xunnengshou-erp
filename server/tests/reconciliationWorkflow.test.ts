import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/database/store';
import sqliteDb from '../src/database/sqlite';
import {
  getBusinessRecord,
  upsertBusinessRecordsBulk,
  ensureBusinessRecordTables,
} from '../src/database/business-record-store';
import {
  getReconciliationDocument,
  ensureReconciliationSchema,
} from '../src/database/reconciliation-store';
import {
  initiateReconciliationForActor,
  listReconciliationRecordsForRole,
  saveReconciliationRecordForActor,
} from '../src/services/reconciliation-records';
import {
  applyReconciliationWorkflowAction,
  backfillLegacyCompletedReconciliations,
  completedReconciliationProtectsBill,
  withdrawReconciliationWorkflow,
} from '../src/services/reconciliation-workflow';

const SUPPLIER = 'wf-supplier-01';
const PURCHASER = 'wf-purchaser-02';
const OTHER = 'wf-other-003';

async function seedUsers(): Promise<void> {
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: SUPPLIER, companyName: '流程测试供方', companyNo: 'WF-SUP-01', contactPerson: '供方经办人' },
    { username: PURCHASER, companyName: '流程测试采方', companyNo: 'WF-PUR-02', contactPerson: '采方经办人' },
    { username: OTHER, companyName: '无关测试公司', companyNo: 'WF-OTH-03', contactPerson: '无关人员' },
  ]), '', Date.now());
}

function reconRecord(key: string, docNo: string, over: Record<string, any> = {}): any {
  return {
    key,
    docNo,
    orderNo: `sup-${docNo}`,
    matchedBillKey: `pur-${docNo}`,
    reconType: 'customer',
    counterparty: '流程测试采方',
    supplierUsername: SUPPLIER,
    supplierName: '流程测试供方',
    supplierNo: 'WF-SUP-01',
    supplierReconPerson: '供方经办人',
    customerUsername: PURCHASER,
    customerName: '流程测试采方',
    customerNo: 'WF-PUR-02',
    initiator: 'supplier',
    ourAmount: 160,
    theirAmount: 0,
    reconResult: 'pending',
    diffDesc: '等待采购商入账',
    date: '2026-12-24',
    ourEntryDate: '2026-12-24',
    theirEntryDate: '-',
    source: 'bill',
    details: [
      { itemNo: 'BN019-4', styleCode: 'BN019', itemName: '蓝色皮料', ourQty: 4, theirQty: 0, ourPrice: 40, theirPrice: 0, ourSubTotal: 160, theirSubTotal: 0, match: false },
    ],
    ...over,
  };
}

async function seedBills(key: string, docNo: string, over: {
  supplierStatus?: string;
  purchaserStatus?: string;
  supplierTotal?: number;
  supplierVoided?: boolean;
  purchaserVoided?: boolean;
} = {}): Promise<void> {
  await upsertBusinessRecordsBulk('bills', SUPPLIER, [{
    recKey: `sup-${docNo}`,
    recordJson: JSON.stringify({
      key: `sup-${docNo}`,
      id: `sup-${docNo}`,
      outboundNo: docNo,
      customerName: '流程测试采方',
      customerUsername: PURCHASER,
      customerNo: 'WF-PUR-02',
      items: [{ productCode: 'BN019-4', quantity: 4, price: 40 }],
      totalAmount: over.supplierTotal ?? 160,
      totalQty: 4,
      reconResult: over.supplierStatus || '已发起对账',
      diffDesc: '',
      createdAt: '2026-12-24 10:00:00',
      ...(over.supplierVoided ? { voided: true, voidedAt: '2026-12-24T10:05:00.000Z' } : {}),
    }),
    updatedAt: Date.now() + 1,
    sortOrder: 1,
  }]);
  await upsertBusinessRecordsBulk('purchases', PURCHASER, [{
    recKey: `pur-${docNo}`,
    recordJson: JSON.stringify({
      key: `pur-${docNo}`,
      outboundNo: docNo,
      supplier: '流程测试供方',
      supplierUsername: SUPPLIER,
      items: [{ productCode: 'BN019-4', quantity: 4, unitPrice: 40, price: 40 }],
      totalAmount: 160,
      totalQty: 4,
      reconcileResult: over.purchaserStatus || '一致',
      diffNote: '',
      auxDocNo: docNo,
      date: '2026-12-24',
      ...(over.purchaserVoided ? { voided: true, voidedAt: '2026-12-24T10:05:00.000Z' } : {}),
    }),
    updatedAt: Date.now() + 2,
    sortOrder: 1,
  }]);
}

test('已作废采购账单不能参与对账完成或入账', async () => {
  await seedUsers();
  await ensureBusinessRecordTables();
  const key = 'wf-recon-voided-purchase';
  const docNo = 'VOID-PUR-0001';
  await seedBills(key, docNo, { purchaserVoided: true, purchaserStatus: '一致' });
  await createActiveRecord(key, docNo, { ourAmount: 160, theirAmount: 160, reconResult: 'matched' });

  const result = await applyReconciliationWorkflowAction({
    key,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'entryBySupplier',
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.match(result.message, /作废/);
  }
  const supplierBill = await parseBusiness('bills', SUPPLIER, `sup-${docNo}`);
  const purchaserBill = await parseBusiness('purchases', PURCHASER, `pur-${docNo}`);
  assert.equal(supplierBill.reconResult, '已发起对账');
  assert.equal(purchaserBill.reconcileResult, '一致');
  assert.equal(purchaserBill.voided, true);
});

test('金额一致但明细不一致时，采购商与供应商均可确认完成对账', async () => {
  await seedUsers();
  await ensureBusinessRecordTables();
  const detailDiff = [
    {
      itemNo: 'BN019-4', styleCode: 'BN019', itemName: '蓝色皮料',
      ourQty: 4, theirQty: 3, ourPrice: 40, theirPrice: 40,
      ourSubTotal: 160, theirSubTotal: 120, match: false,
    },
  ];

  const purchaserKey = 'wf-recon-amount-equal-detail-purchaser';
  const purchaserDocNo = 'EQ-DETAIL-P-01';
  await seedBills(purchaserKey, purchaserDocNo);
  await createActiveRecord(purchaserKey, purchaserDocNo, {
    ourAmount: 160,
    theirAmount: 160,
    reconResult: 'detail_diff',
    diffDesc: '明细不一致',
    details: detailDiff,
  });
  const purchaserResult = await applyReconciliationWorkflowAction({
    key: purchaserKey,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'confirm',
  });
  assert.equal(purchaserResult.ok, true);
  if (purchaserResult.ok) assert.equal(purchaserResult.workflowStatus, 'completed');
  assert.equal((await parseBusiness('bills', SUPPLIER, `sup-${purchaserDocNo}`)).reconResult, '对账完成');
  assert.equal((await parseBusiness('purchases', PURCHASER, `pur-${purchaserDocNo}`)).reconcileResult, '已对账');

  const supplierKey = 'wf-recon-amount-equal-detail-supplier';
  const supplierDocNo = 'EQ-DETAIL-S-01';
  await seedBills(supplierKey, supplierDocNo);
  await createActiveRecord(supplierKey, supplierDocNo, {
    initiator: 'purchaser',
    ourAmount: 160,
    theirAmount: 160,
    reconResult: 'detail_diff',
    diffDesc: '明细不一致',
    details: detailDiff,
  });
  const supplierResult = await applyReconciliationWorkflowAction({
    key: supplierKey,
    actor: SUPPLIER,
    actorRoot: SUPPLIER,
    action: 'confirmSupplier',
  });
  assert.equal(supplierResult.ok, true);
  if (supplierResult.ok) assert.equal(supplierResult.workflowStatus, 'completed');
  assert.equal((await parseBusiness('bills', SUPPLIER, `sup-${supplierDocNo}`)).reconResult, '对账完成');
  assert.equal((await parseBusiness('purchases', PURCHASER, `pur-${supplierDocNo}`)).reconcileResult, '已对账');
});

test('金额不一致或尚未入账时，服务器拒绝确认对账且不修改双方账单', async () => {
  await seedUsers();
  await ensureBusinessRecordTables();
  const key = 'wf-recon-amount-mismatch-blocked';
  const docNo = 'AMOUNT-DIFF-01';
  await seedBills(key, docNo, { supplierStatus: '已发起对账', purchaserStatus: '一致' });
  await createActiveRecord(key, docNo, {
    // 千分位差异也必须识别为金额不一致（账单已支持四位小数单价/金额）。
    ourAmount: 160.001,
    theirAmount: 160,
    reconResult: 'amount_diff',
    diffDesc: '金额不一致',
  });

  const purchaserResult = await applyReconciliationWorkflowAction({
    key,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'confirm',
  });
  assert.equal(purchaserResult.ok, false);
  if (!purchaserResult.ok) {
    assert.equal(purchaserResult.status, 409);
    assert.match(purchaserResult.message, /金额一致/);
  }
  const supplierResult = await applyReconciliationWorkflowAction({
    key,
    actor: SUPPLIER,
    actorRoot: SUPPLIER,
    action: 'confirmSupplier',
  });
  assert.equal(supplierResult.ok, false);
  if (!supplierResult.ok) assert.equal(supplierResult.status, 409);

  const row = await getReconciliationDocument(key);
  const record = JSON.parse(row?.record_json || '{}');
  assert.notEqual(record._workflowStatus, 'completed');
  assert.equal((await parseBusiness('bills', SUPPLIER, `sup-${docNo}`)).reconResult, '已发起对账');
  assert.equal((await parseBusiness('purchases', PURCHASER, `pur-${docNo}`)).reconcileResult, '一致');
});

async function createActiveRecord(key: string, docNo: string, over: Record<string, any> = {}): Promise<void> {
  const saved = await saveReconciliationRecordForActor(SUPPLIER, 'supplier', reconRecord(key, docNo, over));
  assert.equal(saved.ok, true);
}

function parseBusiness(kind: 'bills' | 'purchases', owner: string, key: string): any {
  return getBusinessRecord(kind, owner, key).then(row => JSON.parse(row?.record_json || '{}'));
}

test('采购商按供方入账：服务器事务同时更新双方账单并归档为已完成', async () => {
  await seedUsers();
  await ensureBusinessRecordTables();
  const key = 'wf-recon-entry-supplier';
  const docNo = '112-551230';
  await seedBills(key, docNo);
  await createActiveRecord(key, docNo, { ourAmount: 160, theirAmount: 160, reconResult: 'matched' });

  const result = await applyReconciliationWorkflowAction({
    key,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'entryBySupplier',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.workflowStatus, 'completed');

  const supplierBill = await parseBusiness('bills', SUPPLIER, `sup-${docNo}`);
  const purchaserBill = await parseBusiness('purchases', PURCHASER, `pur-${docNo}`);
  assert.equal(supplierBill.reconResult, '对账完成');
  assert.equal(supplierBill.diffDesc, '按供方入账，采购商已确认');
  assert.equal(supplierBill.totalAmount, 160);
  assert.equal(supplierBill._priceLock.totalAmount, 160);
  assert.equal(purchaserBill.reconcileResult, '按供方入账');
  assert.equal(purchaserBill.billSource, '按供方入账');
  assert.equal(purchaserBill._priceLock.totalAmount, 160);
  assert.equal(await completedReconciliationProtectsBill('bills', SUPPLIER, {
    key: `sup-${docNo}`, outboundNo: docNo,
  }), true);
  assert.equal(await completedReconciliationProtectsBill('purchases', PURCHASER, {
    key: `pur-${docNo}`, outboundNo: docNo,
  }), true);

  const supplierView = await listReconciliationRecordsForRole(SUPPLIER, 'supplier');
  const archived = supplierView.list.find((row: any) => row.key === key);
  assert.ok(archived);
  assert.equal(archived._workflowStatus, 'completed');
  assert.equal(archived._completionAction, 'entryBySupplier');
  assert.equal(archived.delisted, false);

  const overwrite = await saveReconciliationRecordForActor(SUPPLIER, 'supplier', {
    ...archived,
    diffDesc: '试图把已完成记录改回待处理',
    _workflowStatus: 'open',
  });
  assert.equal(overwrite.ok, false);

  // 已完成记录不可普通撤回，即使调用者篡改本机缓存直接打接口也一样。
  const blocked = await withdrawReconciliationWorkflow({
    key,
    actor: SUPPLIER,
    actorRoot: SUPPLIER,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.status, 409);
  assert.equal((await parseBusiness('bills', SUPPLIER, `sup-${docNo}`)).reconResult, '对账完成');
  assert.equal((await parseBusiness('purchases', PURCHASER, `pur-${docNo}`)).reconcileResult, '按供方入账');

  // 同一动作重复提交是幂等的，不会重复追加日志或二次改金额。
  const repeat = await applyReconciliationWorkflowAction({
    key,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'entryBySupplier',
  });
  assert.equal(repeat.ok, true);
});

test('采购商按供方账单入账时自动补建缺失采购账单，并记录完整明细、创建时间和创建人', async () => {
  await seedUsers();
  await ensureBusinessRecordTables();
  const key = 'wf-recon-auto-purchaser-bill';
  const docNo = 'AUTO-PUR-0001';
  await seedBills(key, docNo);
  sqliteDb.prepare('DELETE FROM purchase_bill_records WHERE owner = ? AND rec_key = ?')
    .run(PURCHASER, `pur-${docNo}`);
  await createActiveRecord(key, docNo, { theirAmount: 160, reconResult: 'matched' });

  const nowMs = Date.UTC(2026, 11, 24, 8, 6, 57);
  const result = await applyReconciliationWorkflowAction({
    key,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'entryBySupplier',
    nowMs,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const purchaserBill = await parseBusiness('purchases', PURCHASER, result.purchaserBillKey);
  assert.equal(purchaserBill.key, result.purchaserBillKey);
  assert.equal(purchaserBill.outboundNo, docNo);
  assert.equal(purchaserBill.reconcileResult, '按供方入账');
  assert.equal(purchaserBill.billSource, '按供方入账');
  assert.equal(purchaserBill.totalQty, 4);
  assert.equal(purchaserBill.totalAmount, 160);
  assert.equal(purchaserBill.items.length, 1);
  assert.equal(purchaserBill.items[0].productCode, 'BN019-4');
  assert.equal(purchaserBill.items[0].quantity, 4);
  assert.equal(purchaserBill.items[0].unitPrice, 40);
  assert.equal(purchaserBill.items[0].amount, 160);
  assert.equal(purchaserBill.supplierUsername, SUPPLIER);
  assert.equal(purchaserBill.createdAt, '2026-12-24 16:06:57');
  assert.equal(purchaserBill.creator, '采方经办人');
  assert.equal(purchaserBill.recorder, '采方经办人');

  const supplierBill = await parseBusiness('bills', SUPPLIER, `sup-${docNo}`);
  assert.equal(supplierBill.reconResult, '对账完成');
  assert.equal(supplierBill.diffDesc, '按供方入账，采购商已确认');
});

test('按采方入账自动补建供应商账单时记录完整创建时间和创建人', async () => {
  await seedUsers();
  await ensureBusinessRecordTables();
  const key = 'wf-recon-auto-supplier-bill';
  const docNo = 'AUTO-SUP-0001';
  await seedBills(key, docNo);
  sqliteDb.prepare('DELETE FROM bill_records WHERE owner = ? AND rec_key = ?')
    .run(SUPPLIER, `sup-${docNo}`);
  await createActiveRecord(key, docNo, {
    theirAmount: 160,
    reconResult: 'matched',
    details: [
      { itemNo: 'BN019-4', styleCode: 'BN019', itemName: '蓝色皮料', ourQty: 4, theirQty: 4, ourPrice: 40, theirPrice: 40, ourSubTotal: 160, theirSubTotal: 160, match: true },
    ],
  });

  const nowMs = Date.UTC(2026, 11, 24, 8, 6, 57);
  const result = await applyReconciliationWorkflowAction({
    key,
    actor: SUPPLIER,
    actorRoot: SUPPLIER,
    action: 'entryByPurchaser',
    nowMs,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const supplierBill = await parseBusiness('bills', SUPPLIER, result.supplierBillKey);
  assert.equal(supplierBill.createdAt, '2026-12-24 16:06:57');
  assert.equal(supplierBill.creator, '供方经办人');
  assert.equal(supplierBill.recorder, '供方经办人');
  assert.equal(supplierBill.billSource, '按采方入账');
  assert.equal(supplierBill.reconResult, '按采方入账');
});

test('在途对账允许双方撤回：服务器原子还原双方账单和辅助单号', async () => {
  await seedUsers();
  const key = 'wf-recon-withdraw';
  const docNo = 'WD-0001';
  await seedBills(key, docNo, { supplierStatus: '已发起对账', purchaserStatus: '一致' });
  await createActiveRecord(key, docNo);

  const withdrawn = await withdrawReconciliationWorkflow({
    orderNo: `sup-${docNo}`,
    docNo,
    actor: SUPPLIER,
    actorRoot: SUPPLIER,
  });
  assert.equal(withdrawn.ok, true);
  if (!withdrawn.ok) return;
  assert.equal(withdrawn.workflowStatus, 'withdrawn');

  const supplierBill = await parseBusiness('bills', SUPPLIER, `sup-${docNo}`);
  const purchaserBill = await parseBusiness('purchases', PURCHASER, `pur-${docNo}`);
  assert.equal(supplierBill.reconResult, '待对账');
  assert.equal(supplierBill._priceLock, null);
  assert.equal(purchaserBill.reconcileResult, '');
  assert.equal(purchaserBill.auxDocNo, '');
  assert.equal(purchaserBill._priceLock, null);

  const again = await withdrawReconciliationWorkflow({ key, actor: SUPPLIER, actorRoot: SUPPLIER });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.status, 409);
});

test('账单缺失导致无法联动时整笔回滚，不会出现只完成对账记录', async () => {
  await seedUsers();
  const key = 'wf-recon-rollback';
  const docNo = 'RB-0001';
  await seedBills(key, docNo);
  // 人为删除采购账单，模拟另一边缺单。
  sqliteDb.prepare('DELETE FROM purchase_bill_records WHERE owner = ? AND rec_key = ?').run(PURCHASER, `pur-${docNo}`);
  await createActiveRecord(key, docNo, { theirAmount: 160, reconResult: 'matched' });

  const result = await applyReconciliationWorkflowAction({
    key,
    actor: PURCHASER,
    actorRoot: PURCHASER,
    action: 'confirm',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 409);
  const row = await getReconciliationDocument(key);
  const record = JSON.parse(row?.record_json || '{}');
  assert.notEqual(record._workflowStatus, 'completed');
  assert.equal((await parseBusiness('bills', SUPPLIER, `sup-${docNo}`)).reconResult, '已发起对账');
});

test('旧完成墓碑启动回填：恢复供应商账单终态并转为可审计完成记录', async () => {
  await seedUsers();
  await ensureReconciliationSchema();
  const key = 'wf-recon-legacy-tomb';
  const docNo = 'OLD-551230';
  await seedBills(key, docNo, { supplierStatus: '待对账', purchaserStatus: '按供方入账' });
  await createActiveRecord(key, docNo, { ourAmount: 160, theirAmount: 160, reconResult: 'matched' });

  const legacy = {
    ...reconRecord(key, docNo, { ourAmount: 160, theirAmount: 160, reconResult: 'matched' }),
    delisted: true,
    delistedAt: '2026-12-24T05:00:00.000Z',
    withdrawn: undefined,
    confirmedBy: '采方经办人',
    confirmedAt: '2026-12-24 13:00:00',
    supResult: '对账完成',
    supDiff: '按供方入账，采购商已确认',
    supPerson: '采方经办人',
    purPerson: '采方经办人',
  };
  sqliteDb.prepare(
    `UPDATE reconciliation_documents
     SET record_json = ?, deleted = 1, deleted_at = ?, updated_at = ?
     WHERE rec_key = ?`,
  ).run(JSON.stringify(legacy), Date.now(), Date.now() + 10, key);

  const fixed = await backfillLegacyCompletedReconciliations();
  assert.ok(fixed >= 1);
  const row = await getReconciliationDocument(key);
  assert.equal(row?.deleted, 0);
  const record = JSON.parse(row?.record_json || '{}');
  assert.equal(record._workflowStatus, 'completed');
  assert.equal(record._completionAction, 'entryBySupplier');

  const supplierBill = await parseBusiness('bills', SUPPLIER, `sup-${docNo}`);
  assert.equal(supplierBill.reconResult, '对账完成');
  assert.equal(supplierBill.diffDesc, '按供方入账，采购商已确认');
  assert.equal(supplierBill._priceLock.totalAmount, 160);
});

test('同一账单行并发发起对账时只创建一条在途记录', async () => {
  await seedUsers();
  await ensureReconciliationSchema();
  const docNo = 'RACE-0001';
  const record = reconRecord('wf-recon-initiate-race', docNo);
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) => (
    initiateReconciliationForActor(SUPPLIER, {
      ...record,
      key: `recon-race-${index}`,
    })
  )));

  const succeeded = results.filter(result => result.ok);
  assert.equal(succeeded.length, 5);
  assert.equal(succeeded.filter(result => result.created).length, 1);
  assert.equal(new Set(succeeded.map(result => result.key)).size, 1);

  const list = await listReconciliationRecordsForRole(SUPPLIER, 'supplier');
  assert.equal(list.list.filter((row: any) => row.orderNo === record.orderNo).length, 1);
});
