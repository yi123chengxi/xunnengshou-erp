import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/database/store';
import { upsertSupplierDirectoryRow } from '../src/database/cooperation-store';
import { supplierPaySummary } from '../src/services/analytics';
import { syncGenericRecords } from '../src/services/generic-sync';
import { replaceBusinessRecordsFromLegacyRows } from '../src/services/business-records';

/**
 * 供应商编码归属回归（用户需求：没有建立合作的供应商不应再出现同名串数据）：
 * - 未建立合作的供应商在平台没有账号也没有公司编号，两家公司同名时身份键只能解析出 n:名称，
 *   账单与付款会被并进同一个主体（表现为一家供应商的已付货款明细里冒出另一家的钱）；
 * - 采购商列表给每条供应商发了全系统唯一的编码并随单落库后，服务端须「编码优先」：
 *   行带编码 → 只认编码；编码不在本所有者目录 → 不归任何目录主体（独立成 c:<编码> 实体），
 *   绝不按名称并入同名供应商。
 */

const OWNER = 'codesourcing';
const DUP_NAME = '同名鞋业';
const CODE_A = 'SUP-CODE000A';
const CODE_B = 'SUP-CODE000B';
const FOREIGN = 'SUP-NOTMINE';

async function seedBillsAndPayments(owner: string): Promise<void> {
  // registeredUsers 是全平台单键，必须写超集，不能把上一批用例的账号抹掉
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, companyName: '采购方甲', companyNo: 'BUY1001' },
    { username: 'codesourcing2', companyName: '采购方乙', companyNo: 'BUY1002' },
  ]), owner, Date.now());
  // 采购账单是记录级真表（非通用记录键），走 legacy 行注入通道
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner}`, [
    { key: 'bill-a', supplier: DUP_NAME, supplierCode: CODE_A, totalAmount: 100, date: '2026-12-01' },
    { key: 'bill-b', supplier: DUP_NAME, supplierCode: CODE_B, totalAmount: 200, date: '2026-12-02' },
    // 编码不在本目录：这张账单不属于本方任何供应商
    { key: 'bill-x', supplier: DUP_NAME, supplierCode: FOREIGN, totalAmount: 888, date: '2026-12-03' },
    // 未带编码的历史行：退回凭证/名称口径，不因上线编码而丢历史数据
    { key: 'bill-legacy', supplier: DUP_NAME, totalAmount: 7, date: '2026-12-04' },
  ]);
  await syncGenericRecords({
    key: `supplier_payments_${owner}`,
    operationId: `seed-code-pays-${owner}`,
    upserts: [
      { key: 'pay-a', supplierName: DUP_NAME, supplierCode: CODE_A, amountCents: 5000, bankAccount: '基本户', payDate: '2026-12-13 10:00:00' },
      { key: 'pay-x', supplierName: DUP_NAME, supplierCode: FOREIGN, amountCents: 77700, bankAccount: '基本户', payDate: '2026-12-13 11:00:00' },
    ],
  });
}

test('同名未合作供应商按编码各自成主体：账单与付款不互串', async () => {
  await seedBillsAndPayments(OWNER);
  // 两条同名目录条目，均无平台账号/公司编号，只有编码可区分
  await upsertSupplierDirectoryRow(OWNER, 'sp-a', JSON.stringify({
    id: 'sp-a', supplierName: DUP_NAME, supplierCode: CODE_A, cooperationStatus: 'pending',
  }), Date.now());
  await upsertSupplierDirectoryRow(OWNER, 'sp-b', JSON.stringify({
    id: 'sp-b', supplierName: DUP_NAME, supplierCode: CODE_B, cooperationStatus: 'pending',
  }), Date.now());

  const res = await supplierPaySummary(OWNER);
  const rows = (res.summary || []) as any[];
  const a = rows.find(row => row.identity === `c:${CODE_A}`);
  const b = rows.find(row => row.identity === `c:${CODE_B}`);
  assert.ok(a, '编码 A 应独立成主体');
  assert.ok(b, '编码 B 应独立成主体');
  assert.equal(a.supplierCode, CODE_A);
  assert.deepEqual(a.supplierCodes, [CODE_A]);
  assert.equal(a.supplierName, DUP_NAME);
  assert.equal(a.purchaseAmount, 100);
  assert.equal(a.paidAmount, 50);
  assert.equal(a.paidCount, 1);
  assert.equal((a.paymentRecords || []).length, 1);
  assert.equal((a.paymentRecords || [])[0].key, 'pay-a');
  assert.equal((a.paymentRecords || [])[0].supplierCode, CODE_A);
  // B 只有自己的账单，A 的付款一分都不并过来
  assert.equal(b.purchaseAmount, 200);
  assert.equal(b.paidAmount, 0);
  assert.equal(b.paidCount, 0);
  assert.equal((b.paymentRecords || []).length, 0);
});

test('编码不在本目录的行不归任何目录主体：付款独立可见、账单不并入', async () => {
  const res = await supplierPaySummary(OWNER);
  const rows = (res.summary || []) as any[];
  const foreign = rows.find(row => row.identity === `c:${FOREIGN}`);
  assert.ok(foreign, '列表外编码应独立成实体（金额可见但不串到同名供应商头上）');
  assert.equal(foreign.paidAmount, 777);
  // 账单侧：列表外编码的行直接不计入任何主体
  assert.equal(foreign.purchaseAmount, 0);
  // 名称实体不得持有带编码的行（未带编码的历史行仍按名称口径落在名称实体上）
  const byName = rows.find(row => row.identity === `n:${DUP_NAME}`);
  assert.equal(Number(byName?.paidAmount || 0), 0);
  assert.equal(Number(byName?.purchaseAmount || 0), 7);
});

test('历史未带编码的账单/付款按名称唯一命中编码锚定目录条目归属', async () => {
  const owner3 = 'codesourcing3';
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, companyName: '采购方甲', companyNo: 'BUY1001' },
    { username: 'codesourcing2', companyName: '采购方乙', companyNo: 'BUY1002' },
    { username: owner3, companyName: '采购方丙', companyNo: 'BUY1003' },
  ]), owner3, Date.now());
  // 目录：唯一一条无凭证仅有编码的条目
  await upsertSupplierDirectoryRow(owner3, 'sp-h', JSON.stringify({
    id: 'sp-h', supplierName: '历史鞋业', supplierCode: 'SUP-HIST0001', cooperationStatus: 'pending',
  }), Date.now());
  // 历史账单/付款均未带编码（迁移补写前的存量形态）
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner3}`, [
    { key: 'hb1', supplier: '历史鞋业', totalAmount: 500, date: '2026-11-01' },
  ]);
  await syncGenericRecords({
    key: `supplier_payments_${owner3}`,
    operationId: 'seed-code-hist-pays',
    upserts: [{ key: 'hp1', supplierName: '历史鞋业', amountCents: 10000, payDate: '2026-11-02 10:00:00' }],
  });
  const res = await supplierPaySummary(owner3);
  const rows = (res.summary || []) as any[];
  const anchored = rows.find(row => row.identity === 'c:SUP-HIST0001');
  assert.ok(anchored, '编码锚定主体应存在');
  assert.equal(anchored.purchaseAmount, 500, '未带编码的历史账单应按名称归入编码锚定主体');
  assert.equal(anchored.paidAmount, 100, '未带编码的历史付款应按名称归入编码锚定主体');
  // 不得再落到 n:名称 幽灵主体
  const phantom = rows.find(row => row.identity === 'n:历史鞋业');
  assert.equal(Number(phantom?.purchaseAmount || 0), 0);
  assert.equal(Number(phantom?.paidAmount || 0), 0);
});

test('目录尚无编码时不启用编码层：带编码的行退回名称口径，汇总不得算成 0', async () => {
  const owner2 = 'codesourcing2';
  await seedBillsAndPayments(owner2);
  // 目录条目还没回填编码（存量未水合窗口）
  await upsertSupplierDirectoryRow(owner2, 'sp-a', JSON.stringify({
    id: 'sp-a', supplierName: DUP_NAME, cooperationStatus: 'pending',
  }), Date.now());
  const res = await supplierPaySummary(owner2);
  const rows = (res.summary || []) as any[];
  const byName = rows.find(row => row.identity === `n:${DUP_NAME}`);
  assert.ok(byName, '应仍按名称实体归集');
  // 全部账单（含带编码的三张 + 历史行）与全部付款都按名称口径计入，不因编码层而丢数
  assert.equal(byName.purchaseAmount, 1195);
  assert.equal(byName.paidAmount, 827);
  assert.equal(byName.paidCount, 2);
});

test('展示行优先：同名一条展示行+一条遗留行时，历史无编码账单归展示行主体', async () => {
  const owner4 = 'codesourcing4';
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, companyName: '采购方甲', companyNo: 'BUY1001' },
    { username: 'codesourcing2', companyName: '采购方乙', companyNo: 'BUY1002' },
    { username: 'codesourcing3', companyName: '采购方丙', companyNo: 'BUY1003' },
    { username: owner4, companyName: '采购方丁', companyNo: 'BUY1004' },
  ]), owner4, Date.now());
  // 同名两条无凭证编码锚定行：一条列表可见（pending）、一条遗留非展示（无状态）
  await upsertSupplierDirectoryRow(owner4, 'sp-listed', JSON.stringify({
    id: 'sp-listed', supplierName: '重名供商', supplierCode: 'SUP-LISTED01', cooperationStatus: 'pending',
  }), Date.now());
  await upsertSupplierDirectoryRow(owner4, 'sp-legacy', JSON.stringify({
    id: 'sp-legacy', supplierName: '重名供商', supplierCode: 'SUP-LEGACY01',
  }), Date.now());
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner4}`, [
    { key: 'lb1', supplier: '重名供商', totalAmount: 300, date: '2026-11-01' },
  ]);
  const res = await supplierPaySummary(owner4);
  const rows = (res.summary || []) as any[];
  const listed = rows.find(row => row.identity === 'c:SUP-LISTED01');
  assert.equal(Number(listed?.purchaseAmount || 0), 300, '历史账单应归列表可见的展示行主体');
  const legacy = rows.find(row => row.identity === 'c:SUP-LEGACY01');
  assert.equal(Number(legacy?.purchaseAmount || 0), 0, '遗留非展示行不得接收历史账单');
});
