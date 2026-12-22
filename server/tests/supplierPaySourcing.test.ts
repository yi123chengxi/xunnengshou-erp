import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/database/store';
import { upsertSupplierDirectoryRow } from '../src/database/cooperation-store';
import { supplierPaySummary } from '../src/services/analytics';
import { syncGenericRecords } from '../src/services/generic-sync';
import { replaceBusinessRecordsFromLegacyRows } from '../src/services/business-records';

/**
 * 供应商已付货款归属回归（生产实测 FK20261213001：支付成功但供应商已付货款明细查不到）：
 * - 付款台账历史行只存供应商名称；平台存在同名独立账号时全局名称解析判歧义，
 *   名称行会落进 n:名称 实体，与目录 u:账号 实体分裂，明细与合计永远缺这笔；
 * - 服务端须用「本所有者目录」二次归属：目录内名称唯一命中带凭证实体才并过去；
 * - 目录内同名多实体时不得归属，保持名称实体，绝不跨主体错并。
 */

const OWNER = 'paysourcing';
const DUP_NAME = '同名鞋业';

async function seedPayments(owner: string): Promise<void> {
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: owner, companyName: '采购方', companyNo: 'BUY0001' },
    { username: 'xingA', companyName: DUP_NAME, companyNo: 'AAA0001' },
    { username: 'xingB', companyName: DUP_NAME, companyNo: 'BBB0002' },
  ]), owner, Date.now());
  await syncGenericRecords({
    key: `supplier_payments_${owner}`,
    operationId: 'seed-supplier-pay-sourcing',
    upserts: [
      // 与生产坏行同形态：只有名称、没有账号/编号
      { key: 'pay-1', supplierName: DUP_NAME, amountCents: 13081500, bankAccount: '基本户', operator: '出纳', payDate: '2026-12-13 13:59:12', createdAt: '2026-12-13T05:59:12.000Z' },
    ],
  });
}

test('目录内名称唯一命中：名称付款行归属目录主体，明细与合计可查', async () => {
  await seedPayments(OWNER);
  await upsertSupplierDirectoryRow(OWNER, 'sup-1', JSON.stringify({
    id: 'sup-1', supplierUsername: 'xingA', supplierNo: 'AAA0001', supplierName: DUP_NAME, cooperationStatus: 'approved',
  }), Date.now());
  const res = await supplierPaySummary(OWNER);
  const rows = (res.summary || []) as any[];
  const listed = rows.find(row => row.identity === 'u:xingA');
  assert.ok(listed, '目录主体 u:xingA 应存在');
  assert.equal(listed.paidAmount, 130815);
  assert.equal(listed.paidCount, 1);
  assert.equal((listed.paymentRecords || []).length, 1);
  assert.equal((listed.paymentRecords || [])[0].key, 'pay-1');
  // 名称实体不得再持有这笔付款
  const byName = rows.filter(row => row.identity === `n:${DUP_NAME}`);
  assert.equal(byName.reduce((sum: number, row: any) => sum + Number(row.paidAmount || 0), 0), 0);
});

test('目录内同名多实体：不做归属，付款保留在名称实体防错并', async () => {
  const owner2 = 'paysourcing2';
  await seedPayments(owner2);
  await upsertSupplierDirectoryRow(owner2, 'sup-1', JSON.stringify({
    id: 'sup-1', supplierUsername: 'xingA', supplierNo: 'AAA0001', supplierName: DUP_NAME, cooperationStatus: 'approved',
  }), Date.now());
  await upsertSupplierDirectoryRow(owner2, 'sup-2', JSON.stringify({
    id: 'sup-2', supplierUsername: 'xingB', supplierNo: 'BBB0002', supplierName: DUP_NAME, cooperationStatus: 'approved',
  }), Date.now());
  const res = await supplierPaySummary(owner2);
  const rows = (res.summary || []) as any[];
  const a = rows.find(row => row.identity === 'u:xingA');
  const b = rows.find(row => row.identity === 'u:xingB');
  assert.equal(Number(a?.paidAmount || 0), 0);
  assert.equal(Number(b?.paidAmount || 0), 0);
  const byName = rows.find(row => row.identity === `n:${DUP_NAME}`);
  assert.equal(Number(byName?.paidAmount || 0), 130815);
});

test('撤销支付后的作废台账保留审计行，但不计入已付货款和付款明细', async () => {
  const owner3 = 'paysourcing3';
  await seedPayments(owner3);
  await upsertSupplierDirectoryRow(owner3, 'sup-1', JSON.stringify({
    id: 'sup-1', supplierUsername: 'xingA', supplierNo: 'AAA0001', supplierName: DUP_NAME, cooperationStatus: 'approved',
  }), Date.now());
  await syncGenericRecords({
    key: `supplier_payments_${owner3}`,
    operationId: 'seed-supplier-pay-voided',
    upserts: [
      {
        key: 'pay-voided',
        supplierName: DUP_NAME,
        supplierUsername: 'xingA',
        amountCents: 99900,
        voided: true,
        voidedAt: '2026-12-18T10:00:00.000Z',
        voidedBy: '管理员',
        voidReason: '操作失误',
        payDate: '2026-12-18 18:00:00',
      },
    ],
    allowBulkDelete: false,
  });
  const res = await supplierPaySummary(owner3);
  const listed = (res.summary || []).find((row: any) => row.identity === 'u:xingA');
  assert.equal(listed?.paidAmount, 130815, '作废付款不能继续扣减应付欠款');
  assert.equal(listed?.paidCount, 1);
  assert.equal((listed?.paymentRecords || []).some((row: any) => row.key === 'pay-voided'), false);
});

test('已被关系视图软隐藏的旧目录行不算展示行，不进入供应商统计总额', async () => {
  const owner4 = 'paysourcing4';
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner4}`, [
    { key: 'bill-hidden', supplierName: '隐藏鞋业', supplierCode: 'SUP-HIDDEN01', totalAmount: 706263, date: '2026-12-18' },
  ]);
  await upsertSupplierDirectoryRow(owner4, 'sup-visible', JSON.stringify({
    id: 'sup-visible', supplierName: '可见鞋业', supplierCode: 'SUP-VISIBLE1',
    supplierUsername: 'visible-user', cooperationStatus: 'approved',
  }), Date.now());
  await upsertSupplierDirectoryRow(owner4, 'sup-hidden', JSON.stringify({
    id: 'sup-hidden', supplierName: '隐藏鞋业', supplierCode: 'SUP-HIDDEN01',
    cooperationStatus: 'terminated', hiddenForBuyer: true,
  }), Date.now());
  const res = await supplierPaySummary(owner4);
  const rows = (res.summary || []) as any[];
  const hidden = rows.find(row => (row.supplierCodes || []).includes('SUP-HIDDEN01'));
  assert.equal(hidden?.listed, false, '软隐藏旧镜像行不能标记为展示行');
  assert.equal(Number((res.totals as any)?.dueAmount || 0), 0, '统计总额不得包含列表不可见的隐藏行');
});
