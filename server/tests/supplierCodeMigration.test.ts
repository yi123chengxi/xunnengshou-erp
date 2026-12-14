import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/database/store';
import { listSupplierDirectory, upsertSupplierDirectoryRow } from '../src/database/cooperation-store';
import { allBusinessRecordList, replaceBusinessRecordsFromLegacyRows } from '../src/services/business-records';
import { genericRecordSnapshot, syncGenericRecords } from '../src/services/generic-sync';
import { runSupplierCodeMigration, normalizeSupplierName, generateSupplierCode } from '../src/services/supplierCodeMigration';

/**
 * 历史采购数据补写 supplierCode 的迁移回归：
 * - Phase0 给目录缺码条目补发唯一编码并登记 entity_codes；
 * - Phase1 按「归一化名称 -> 唯一编码」补写账单/付款/推送订单；
 * - 无匹配/歧义/冲突一律跳过，只补编码不改其它字段，幂等可重跑，按 owner 隔离。
 */

const OWNERS = ['mig1', 'mig2', 'mig3', 'mig4', 'mig5', 'migA', 'migB'];

async function seedUsers(): Promise<void> {
  await store.forceUpsertDataset('registeredUsers', JSON.stringify(
    OWNERS.map((u) => ({ username: u, companyName: u, companyNo: `NO-${u}` })),
  ), '', Date.now());
}

function parse(json: string | undefined | null): any[] {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

test('编码格式与名称归一化：SUP- + 8 位、去零宽 + NFKC + trim', () => {
  const used = new Set<string>();
  for (let i = 0; i < 200; i += 1) {
    const code = generateSupplierCode(used);
    assert.match(code, /^SUP-[2356789A-HJ-NP-Z]{8}$/);
  }
  assert.equal(used.size, 200, '生成的编码不得重复');
  assert.equal(normalizeSupplierName('  甲公司\u200B '), '甲公司');
  assert.equal(normalizeSupplierName('ＡＢＣ'), 'ABC', 'NFKC 应把全角折叠为半角');
});

test('Phase0 补发目录编码 + Phase1 唯一补写账单/付款，幂等重跑零补写', async () => {
  await seedUsers();
  const owner = 'mig1';
  // 通用记录 upsert 为行级合并且 operationId 幂等去重：跨进程重跑时同 id 种子会被跳过、
  // 旧行残留的 supplierCode 抹不掉，键与 operationId 须每次运行唯一
  const payKey = `p1-${Date.now()}`;
  // 目录：一条已带码、一条缺码（缺码名称唯一）
  await upsertSupplierDirectoryRow(owner, 'sp-coded', JSON.stringify({
    id: 'sp-coded', supplierName: '已编码鞋业', supplierCode: 'SUP-EXIST001',
  }), Date.now());
  await upsertSupplierDirectoryRow(owner, 'sp-blank', JSON.stringify({
    id: 'sp-blank', supplierName: '待编码鞋业',
  }), Date.now());
  // 账单：名称命中缺码目录（补发后可唯一补写）+ 名称命中已编码目录
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner}`, [
    { key: 'b1', supplier: '待编码鞋业', totalAmount: 100, date: '2026-12-01' },
    { key: 'b2', supplier: '已编码鞋业', totalAmount: 50, date: '2026-12-02' },
  ]);
  // 付款：名称命中已编码目录
  await syncGenericRecords({
    key: `supplier_payments_${owner}`,
    operationId: `seed-mig1-pays-${Date.now()}`,
    upserts: [{ key: payKey, supplierName: '已编码鞋业', amountCents: 3000, payDate: '2026-12-03 10:00:00' }],
  });

  // dry-run：应有可补写、且 Phase0 报告 1 条待补发，但不落库
  const dry = await runSupplierCodeMigration({ owner, dryRun: true });
  assert.equal(dry.phase0.codesIssued, 1);
  assert.equal(dry.phase0.alreadyCoded, 1);
  assert.equal(dry.byFamily.purchaserBills.fillable, 2, '两张账单名称都能唯一命中');
  assert.equal(dry.byFamily.supplierPayments.fillable, 1);
  assert.equal(dry.totals.filled, 0, 'dry-run 不得写库');
  const dirAfterDry = await listSupplierDirectory(owner);
  const blankAfterDry = dirAfterDry.find((r) => r.rec_key === 'sp-blank');
  assert.equal(String(JSON.parse(blankAfterDry!.record_json).supplierCode || ''), '', 'dry-run 不得给目录补码');

  // 正式执行
  const exec = await runSupplierCodeMigration({ owner, dryRun: false });
  assert.equal(exec.totals.filled, 3, '账单2 + 付款1 全部补写');
  const dirAfter = await listSupplierDirectory(owner);
  const blank = dirAfter.find((r) => r.rec_key === 'sp-blank');
  const issuedCode = String(JSON.parse(blank!.record_json).supplierCode || '');
  assert.match(issuedCode, /^SUP-[2356789A-HJ-NP-Z]{8}$/, '目录缺码条目应被补发编码');
  // entity_codes 登记簿应含新码
  const registry = parse((await store.getDataset('entity_codes'))?.dataset_json);
  assert.ok(registry.some((r) => r.code === issuedCode && r.kind === 'supplier'), '新码应登记进 entity_codes');
  // 账单已按名称补上对应目录编码
  const bills = await allBusinessRecordList('purchases', owner);
  const b1 = bills.find((b) => b.key === 'b1');
  const b2 = bills.find((b) => b.key === 'b2');
  assert.equal(b1.supplierCode, issuedCode);
  assert.equal(b2.supplierCode, 'SUP-EXIST001');
  assert.equal(b1.totalAmount, 100, '金额不得被改动');
  const pays = await genericRecordSnapshot(`supplier_payments_${owner}`, { limit: 100 });
  assert.equal(pays.list.find((p) => p.key === payKey).supplierCode, 'SUP-EXIST001');

  // 幂等：再跑 dry-run 应为 0 可补写
  const dry2 = await runSupplierCodeMigration({ owner, dryRun: true });
  assert.equal(dry2.totals.fillable, 0, '重跑不得再有可补写');
  assert.equal(dry2.phase0.codesIssued, 0);
});

test('同名歧义跳过：两条同名目录各自补码后名称命中 2 个编码，账单不补写', async () => {
  const owner = 'mig2';
  await upsertSupplierDirectoryRow(owner, 'dup-a', JSON.stringify({ id: 'dup-a', supplierName: '重名鞋业' }), Date.now());
  await upsertSupplierDirectoryRow(owner, 'dup-b', JSON.stringify({ id: 'dup-b', supplierName: '重名鞋业' }), Date.now());
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner}`, [
    { key: 'db1', supplier: '重名鞋业', totalAmount: 10, date: '2026-12-01' },
  ]);
  const dry = await runSupplierCodeMigration({ owner, dryRun: true });
  assert.equal(dry.phase0.codesIssued, 2);
  assert.equal(dry.byFamily.purchaserBills.ambiguous, 1);
  assert.equal(dry.byFamily.purchaserBills.fillable, 0);
  await runSupplierCodeMigration({ owner, dryRun: false });
  const bills = await allBusinessRecordList('purchases', owner);
  assert.equal(String(bills.find((b) => b.key === 'db1').supplierCode || ''), '', '歧义账单不得被补码');
});

test('展示行优先：同名一条展示行+一条遗留行时归展示行；两条展示行仍歧义', async () => {
  const owner = 'mig5';
  await upsertSupplierDirectoryRow(owner, 'l-on', JSON.stringify({ id: 'l-on', supplierName: '同名鞋业', supplierCode: 'SUP-LISTED1', cooperationStatus: 'pending' }), Date.now());
  await upsertSupplierDirectoryRow(owner, 'l-off', JSON.stringify({ id: 'l-off', supplierName: '同名鞋业', supplierCode: 'SUP-LEGACY1' }), Date.now());
  await upsertSupplierDirectoryRow(owner, 't-on', JSON.stringify({ id: 't-on', supplierName: '双展示鞋业', supplierCode: 'SUP-TWOLST1', cooperationStatus: 'approved' }), Date.now());
  await upsertSupplierDirectoryRow(owner, 't-off', JSON.stringify({ id: 't-off', supplierName: '双展示鞋业', supplierCode: 'SUP-TWOLST2', cooperationStatus: 'pending' }), Date.now());
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner}`, [
    { key: 'lb1', supplier: '同名鞋业', totalAmount: 10, date: '2026-12-01' },
    { key: 'lb2', supplier: '双展示鞋业', totalAmount: 20, date: '2026-12-02' },
  ]);
  const dry = await runSupplierCodeMigration({ owner, dryRun: true });
  assert.equal(dry.byFamily.purchaserBills.fillable, 1, '仅展示行唯一的那张账单可补');
  assert.equal(dry.byFamily.purchaserBills.ambiguous, 1, '两条展示行同名仍歧义');
  await runSupplierCodeMigration({ owner, dryRun: false });
  const bills = await allBusinessRecordList('purchases', owner);
  assert.equal(bills.find((b) => b.key === 'lb1').supplierCode, 'SUP-LISTED1', '历史账单应落到列表可见的展示行编码');
  assert.equal(String(bills.find((b) => b.key === 'lb2').supplierCode || ''), '', '双展示行同名不得猜');
});

test('冲突不覆盖：账单已有编码与目录唯一命中不同，记冲突且保留原值', async () => {
  const owner = 'mig3';
  await upsertSupplierDirectoryRow(owner, 'c-a', JSON.stringify({ id: 'c-a', supplierName: '冲突鞋业', supplierCode: 'SUP-DIR0001' }), Date.now());
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner}`, [
    { key: 'cb1', supplier: '冲突鞋业', supplierCode: 'SUP-OTHER99', totalAmount: 66, date: '2026-12-01' },
  ]);
  const dry = await runSupplierCodeMigration({ owner, dryRun: true });
  assert.equal(dry.byFamily.purchaserBills.conflict, 1);
  assert.equal(dry.byFamily.purchaserBills.fillable, 0);
  assert.equal(dry.conflicts[0].existingCode, 'SUP-OTHER99');
  assert.equal(dry.conflicts[0].matchedCode, 'SUP-DIR0001');
  await runSupplierCodeMigration({ owner, dryRun: false });
  const bills = await allBusinessRecordList('purchases', owner);
  assert.equal(bills.find((b) => b.key === 'cb1').supplierCode, 'SUP-OTHER99', '冲突记录原编码不得被覆盖');
});

test('无匹配跳过：账单供应商名不在本目录，不补写', async () => {
  const owner = 'mig4';
  await upsertSupplierDirectoryRow(owner, 'n-a', JSON.stringify({ id: 'n-a', supplierName: '在册鞋业', supplierCode: 'SUP-INLIST1' }), Date.now());
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${owner}`, [
    { key: 'nb1', supplier: '不在册鞋业', totalAmount: 5, date: '2026-12-01' },
  ]);
  const dry = await runSupplierCodeMigration({ owner, dryRun: true });
  assert.equal(dry.byFamily.purchaserBills.noMatch, 1);
  assert.equal(dry.byFamily.purchaserBills.fillable, 0);
});

test('owner 隔离 + 推送订单仅改本采购商：同名不同码不跨租户串', async () => {
  const ownerA = 'migA';
  const ownerB = 'migB';
  await upsertSupplierDirectoryRow(ownerA, 'a-sp', JSON.stringify({ id: 'a-sp', supplierName: '共享名鞋业', supplierCode: 'SUP-AAAA001' }), Date.now());
  await upsertSupplierDirectoryRow(ownerB, 'b-sp', JSON.stringify({ id: 'b-sp', supplierName: '共享名鞋业', supplierCode: 'SUP-BBBB002' }), Date.now());
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${ownerA}`, [
    { key: 'ab1', supplier: '共享名鞋业', totalAmount: 10, date: '2026-12-01' },
  ]);
  // 全局推送订单：A 的一条可匹配、B 的一条（B 也有目录，但仅跑 A 时不动 B）
  await store.forceUpsertDataset('purchaser_pushed_orders', JSON.stringify([
    { key: 'po-a', purchaserUsername: ownerA, supplierCompany: '共享名鞋业', status: '已推送', totalAmount: 20 },
    { key: 'po-b', purchaserUsername: ownerB, supplierCompany: '共享名鞋业', status: '已推送', totalAmount: 30 },
  ]), '', Date.now());

  await runSupplierCodeMigration({ owner: ownerA, dryRun: false });
  const billsA = await allBusinessRecordList('purchases', ownerA);
  assert.equal(billsA.find((b) => b.key === 'ab1').supplierCode, 'SUP-AAAA001', 'A 的账单只能补 A 目录里的码');
  const pushed = parse((await store.getDataset('purchaser_pushed_orders'))?.dataset_json);
  assert.equal(pushed.find((p) => p.key === 'po-a').supplierCode, 'SUP-AAAA001');
  assert.equal(String(pushed.find((p) => p.key === 'po-b').supplierCode || ''), '', '仅跑 A 时不得改动 B 的推送订单');
});
