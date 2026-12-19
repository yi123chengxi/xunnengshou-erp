import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/database/store';
import { upsertCustomerArchiveRow, upsertCustomerProfileRow } from '../src/database/customer-store';
import { upsertBoundPurchaserRow } from '../src/database/cooperation-store';
import { accountingReport, bossDashboard, customerCreditSummary, debtTotals } from '../src/services/analytics';
import { replaceBusinessRecordsFromLegacyRows } from '../src/services/business-records';
import { syncGenericRecords } from '../src/services/generic-sync';

/**
 * 客户欠款取数同源回归（老板看板/首页/简易账薄/已归档客户页签 对同一批账单必须给同一个数）：
 * - 在册主体（客户档案 ∪ 绑定采购商）进 rows，看板与账薄只取 rows；
 * - 归档主体同批现算但只进 archivedRows，供「已归档客户」页签展示，不得回流到看板总额；
 * - 无档案的历史名称散客行两边都不算；作废账单不算；已收货款照实冲减。
 */

const OWNER = 'debtsourcing';
const DAY = 24 * 60 * 60_000;
const recentDate = (offsetDays: number): string => new Date(Date.now() - offsetDays * DAY).toISOString().slice(0, 10);
const currentPeriod = (): string => new Date().toISOString().slice(0, 7);

async function seed(): Promise<void> {
  const ts = Date.now();
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, companyName: '甲源制刷厂', companyNo: 'AAA11111' },
    { username: 'custactive', companyName: '在册客户甲', companyNo: 'ACT22222' },
    { username: 'custarch', companyName: '归档客户乙', companyNo: 'ARC33333' },
  ]), OWNER, ts);
  await upsertCustomerProfileRow(OWNER, 'cust-1', JSON.stringify({
    id: 'cust-1', name: '在册客户甲', purchaserUsername: 'custactive', purchaserNo: 'ACT22222', credit: 5000,
  }), ts);
  await upsertCustomerArchiveRow(OWNER, 'arch-1', JSON.stringify({
    id: 'arch-1', username: 'custarch', no: 'ARC33333', name: '归档客户乙',
    archivedAt: ts, archivedBy: '老板', origin: 'manual',
    snapshot: { directProfile: { id: 'cust-2', name: '归档客户乙', purchaserUsername: 'custarch', purchaserNo: 'ARC33333' } },
  }), ts);
  await replaceBusinessRecordsFromLegacyRows(`pageData_customer_bill-detail_${OWNER}`, [
    { key: 'bill-1', customerName: '在册客户甲', customerUsername: 'custactive', totalAmount: 1000, date: recentDate(3), voided: false },
    { key: 'bill-2', customerName: '在册客户甲', customerUsername: 'custactive', totalAmount: 50, date: recentDate(2), voided: true },
    { key: 'bill-3', customerName: '归档客户乙', customerUsername: 'custarch', totalAmount: 500, date: recentDate(1), voided: false },
    { key: 'bill-4', customerName: '无档案散客', totalAmount: 900, date: recentDate(1), voided: false },
  ]);
  await syncGenericRecords({
    key: `customerReceipts_${OWNER}`,
    operationId: 'seed-debt-sourcing-receipts',
    upserts: [
      { key: 'rcpt-1', customerName: '在册客户甲', customerUsername: 'custactive', amount: 400, date: recentDate(1) },
      { key: 'rcpt-voided', customerName: '在册客户甲', customerUsername: 'custactive', amount: 100, date: recentDate(1), voided: true },
    ],
  });
}

test('在册主体进 rows：作废账单不计、已收货款冲减、无档案散客不算', async () => {
  await seed();
  const res = await customerCreditSummary(OWNER);
  const rows = res.rows as any[];
  assert.deepEqual(rows.map(row => row.customerName), ['在册客户甲']);
  assert.equal(rows[0].purchaseAmount, 1000);
  assert.equal(rows[0].receivedAmount, 400);
  assert.equal(rows[0].dueAmount, 600);
  assert.equal((rows[0].receiptRecords || []).some((row: any) => row.key === 'rcpt-voided'), false, '管理员撤销的收款不得出现在收款明细');
  assert.equal(res.totals.dueAmount, 600);
});

test('归档主体只进 archivedRows，不回流到看板与账薄取数集合', async () => {
  const res = await customerCreditSummary(OWNER);
  const archived = res.archivedRows as any[];
  assert.deepEqual(archived.map(row => row.customerName), ['归档客户乙']);
  assert.equal(archived[0].dueAmount, 500);
  assert.equal((res.rows as any[]).some(row => row.archived), false);
  // 看板/账薄只吃 rows：归档客户的 500 与无档案散客的 900 都不得混入
  assert.deepEqual(
    Object.values(debtTotals(res.rows as any[])),
    [600, 600, 1],
  );
});

test('老板看板客户欠款总和与账薄应收账款取数同源于在册主体', async () => {
  const boss = await bossDashboard(OWNER);
  assert.equal(boss.arTotal, 600);
  assert.equal(boss.arCount, 1);
  const report = await accountingReport(OWNER, currentPeriod());
  assert.equal(report.sourceValues.ar, 600);
});

/**
 * 归档压制回归（线上实测：历史脏数据主体归档后仍留在客户欠款总和里）：
 * 同主体同时挂在 customer_profiles 与 bound_purchasers 时，只要归档登记册有一条命中，
 * 就必须整族移出在册口径——服务端原实现按「在册优先」放行，导致用户归档成功的客户继续被算进总额。
 * 语义与前端 customerArchive.archiveActiveForParty 一致：命中即压制、不做时间戳让位。
 */
const GHOST = 'debtarchghost';

async function seedGhost(): Promise<void> {
  const ts = Date.now();
  // registeredUsers 是全平台单键，必须写超集，不能把上一批用例的账号抹掉
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, companyName: '甲源制刷厂', companyNo: 'AAA11111' },
    { username: 'custactive', companyName: '在册客户甲', companyNo: 'ACT22222' },
    { username: 'custarch', companyName: '归档客户乙', companyNo: 'ARC33333' },
    { username: GHOST, companyName: '丙源制刷厂', companyNo: 'CCC00000' },
    { username: 'custghost', companyName: '串数据客户丙', companyNo: 'GST44444' },
  ]), GHOST, ts);
  await upsertCustomerProfileRow(GHOST, 'cust-9', JSON.stringify({
    id: 'cust-9', name: '串数据客户丙', purchaserUsername: 'custghost', purchaserNo: 'GST44444',
  }), ts);
  await upsertBoundPurchaserRow(GHOST, 'bind-9', JSON.stringify({
    id: 'bind-9', purchaserUsername: 'custghost', purchaserNo: 'GST44444', purchaserName: '串数据客户丙',
  }), ts);
  await replaceBusinessRecordsFromLegacyRows(`pageData_customer_bill-detail_${GHOST}`, [
    { key: 'bill-9', customerName: '串数据客户丙', customerUsername: 'custghost', totalAmount: 300, date: recentDate(1), voided: false },
  ]);
}

test('归档前：档案表与绑定表同时在册的主体计入欠款总和', async () => {
  await seedGhost();
  const before = await customerCreditSummary(GHOST);
  assert.deepEqual((before.rows as any[]).map(row => row.customerName), ['串数据客户丙']);
  assert.equal(before.totals.dueAmount, 300);
});

test('归档命中即无条件压制：仍在档案表/绑定表也整族移出在册口径，只留 archivedRows', async () => {
  // 客户端「归档」按钮写入的真实形状：只有 username/no/name，不带 snapshot
  await upsertCustomerArchiveRow(GHOST, 'arch-9', JSON.stringify({
    id: 'arch-9', username: 'custghost', no: 'GST44444', name: '串数据客户丙',
    archivedAt: Date.now(), archivedBy: '老板', origin: 'manual',
  }), Date.now());
  const after = await customerCreditSummary(GHOST);
  assert.deepEqual(after.rows as any[], []);
  assert.equal(after.totals.dueAmount, 0);
  assert.deepEqual(Object.values(debtTotals(after.rows as any[])), [0, 0, 0]);
  const archived = after.archivedRows as any[];
  assert.deepEqual(archived.map(row => row.customerName), ['串数据客户丙']);
  assert.equal(archived[0].dueAmount, 300);
  assert.equal(archived[0].archived, true);
  // 看板与账薄只吃 rows：归档主体的 300 不得回流
  assert.equal((await bossDashboard(GHOST)).arTotal, 0);
});
