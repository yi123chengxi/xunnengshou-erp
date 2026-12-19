// 财务快照口径单测：金额以「分」整数累加、采购总额只取账单明细行、改名不拆主体、校验与重算同源
import {
  toCents, toYuan,
  computePurchaseCents, computeCustomerPurchaseCents, computeCustomerReceivedCents,
  refreshCustomerPurchase, refreshCustomerReceived, loadCustomerSummary,
  repairCustomerSummaryBulk, verifyCustomerPurchase, verifyCustomerSummary,
  incrementCustomerReceived, makeReceiptMatcher, scheduleCustomerRefresh,
  refreshSupplierPurchase, refreshSupplierPaid, loadSupplierSummary, verifySupplierSummary,
  loadSupplierPayments, computeSupplierPartyCents,
} from '../paySummary';

const OWNER = 'supA';
const K_BILLS = `pageData_customer_bill-detail_${OWNER}`;
const K_ORDERS = `pageData_sales_order-manage_${OWNER}`;
const K_RECEIPTS = `customerReceipts_${OWNER}`;
const K_SUMMARY = `customer_pay_summary_${OWNER}`;
const K_SUP_BILLS = `purchaser_bills_${OWNER}`;
const K_SUP_PAY = `supplier_payments_${OWNER}`;
const K_SUP_SUMMARY = `supplier_pay_summary_${OWNER}`;

/** 注册账号表：u1 已改名（旧名→新名）；未注册主体只能按名称归一 */
const seedUsers = () => {
  localStorage.setItem('registeredUsers', JSON.stringify([
    { username: 'u1', companyName: '甲公司新名', companyShortName: '甲公司', companyNo: 'N1' },
  ]));
  localStorage.setItem('company_renames', JSON.stringify([
    { key: 'r1', username: 'u1', oldName: '甲公司旧名', newName: '甲公司新名', ts: 1000 },
  ]));
};

const put = (key: string, val: any) => localStorage.setItem(key, JSON.stringify(val));

beforeEach(() => {
  localStorage.clear();
  seedUsers();
});

describe('金额基础函数', () => {
  it('金额以分整数累加，杜绝浮点误差', () => {
    expect(toCents(0.1) + toCents(0.2)).toBe(30);
    expect(toYuan(30)).toBe(0.3);
    expect(toCents('12.34')).toBe(1234);
    expect(toCents(null)).toBe(0);
    expect(toCents('abc')).toBe(0);
  });
});

describe('computePurchaseCents 采购总额', () => {
  it('账单行合计为准（含负数退货行），同主体旧名行也归入', async () => {
    put(K_BILLS, [
      { customerName: '甲公司新名', totalAmount: 1000.5 },
      { customerName: '甲公司旧名', totalAmount: -200.25 },
    ]);
    put(K_ORDERS, [{ customerName: '甲公司新名', orderStatus: '已完成', payMethod: '余额支付', productAmount: 9999 }]);
    const per = await computePurchaseCents(OWNER, new Set(['甲公司新名']));
    expect(per?.get('甲公司新名')).toBe(80025);
  });

  it('采购总额只看账单明细：无账单行客户不回退订单表（批次2口径回归）', async () => {
    put(K_BILLS, []);
    put(K_ORDERS, [
      { customerName: '乙公司', orderStatus: '待付款', payMethod: '余额支付', productAmount: 500 },
      { customerName: '乙公司', orderStatus: '已发货', payMethod: '余额支付', productAmount: 300 },
      { customerName: '乙公司', orderStatus: '已完成', payMethod: '微信支付', productAmount: 700 },
      { customerName: '乙公司', orderStatus: '已发货', payMethod: '余额支付', productAmount: 25.5 },
    ]);
    expect((await computePurchaseCents(OWNER, new Set(['乙公司'])))?.get('乙公司')).toBeUndefined();
    expect(await computeCustomerPurchaseCents(OWNER, '乙公司')).toBe(0);
  });

  it('同一客户有账单行时，只看账单行金额，订单金额不叠加', async () => {
    put(K_BILLS, [{ customerName: '乙公司', totalAmount: 100 }]);
    put(K_ORDERS, [{ customerName: '乙公司', orderStatus: '已发货', payMethod: '余额支付', productAmount: 9999 }]);
    expect(await computeCustomerPurchaseCents(OWNER, '乙公司')).toBe(10000);
  });

  it('目标集合内含两个账单行的客户各自独立汇总，互不串账', async () => {
    put(K_BILLS, [
      { customerName: '甲公司新名', totalAmount: 100 },
      { customerName: '乙公司', totalAmount: 200 },
      { customerName: '丙公司', totalAmount: 300 },
    ]);
    const per = await computePurchaseCents(OWNER, new Set(['甲公司新名', '乙公司']));
    expect(per?.get('甲公司新名')).toBe(10000);
    expect(per?.get('乙公司')).toBe(20000);
    expect(per?.has('丙公司')).toBe(false);
  });

  it('改名前后名称同时出现在目标集时只保留一个条目，金额不翻倍（批次3回归）', async () => {
    put(K_BILLS, [
      { customerName: '甲公司旧名', totalAmount: 60 },
      { customerName: '甲公司新名', totalAmount: 40 },
    ]);
    const per = await computePurchaseCents(OWNER, new Set(['甲公司旧名', '甲公司新名']));
    expect(per?.size).toBe(1);
    expect(per?.get('甲公司新名')).toBe(10000);
    expect(Array.from(per?.values() || [])).toEqual([10000]);
  });

  it('单客户取数与快照重算严格同源', async () => {
    put(K_BILLS, [{ customerName: '甲公司新名', totalAmount: 800.25 }]);
    await refreshCustomerPurchase(OWNER, ['甲公司新名']);
    const snap = loadCustomerSummary(OWNER)['甲公司新名'];
    expect(snap.purchaseTotal).toBe(80025);
    expect(await computeCustomerPurchaseCents(OWNER, '甲公司新名')).toBe(snap.purchaseTotal);
  });

  it('重复重算幂等，不会逐次累加', async () => {
    put(K_BILLS, [{ customerName: '甲公司新名', totalAmount: 100 }]);
    await refreshCustomerPurchase(OWNER, ['甲公司新名']);
    await refreshCustomerPurchase(OWNER, ['甲公司新名']);
    expect(loadCustomerSummary(OWNER)['甲公司新名'].purchaseTotal).toBe(10000);
  });

  it('空白名称被忽略，不产生垃圾条目', async () => {
    put(K_BILLS, [{ customerName: '', totalAmount: 100 }]);
    await refreshCustomerPurchase(OWNER, ['', '   ']);
    expect(Object.keys(loadCustomerSummary(OWNER)).length).toBe(0);
  });

  it('客户公司含子账号：账单行凭证存子/孙账号也计入同一主体（生产全为0回归）', async () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'm1', companyName: '甲公司新名', companyShortName: '甲公司', companyNo: 'N1' },
      { username: 's1', isSubAccount: true, parentAccount: 'm1', companyName: '甲公司新名' },
      { username: 's2', isSubAccount: true, parentAccount: 's1', companyName: '甲公司新名' },
    ]));
    put(K_BILLS, [
      { customerName: '甲公司新名', customerUsername: 'm1', totalAmount: 100 },
      { customerName: '甲公司新名', customerUsername: 's1', totalAmount: 50 },
      { customerName: '甲公司旧名', totalAmount: 25 },
      { customerName: '甲公司新名', customerUsername: 's2', totalAmount: 12.5 },
    ]);
    await refreshCustomerPurchase(OWNER, ['甲公司新名']);
    expect(loadCustomerSummary(OWNER)['甲公司新名'].purchaseTotal).toBe(18750);
    expect(await computeCustomerPurchaseCents(OWNER, '甲公司新名')).toBe(18750);
  });

  it('同名多个独立账号时行凭证被补到另一账号，名称身份键兜底仍计入', async () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'a1', companyName: '星尚鞋业', companyNo: 'A1N' },
      { username: 'a2', companyName: '星尚鞋业', companyNo: 'A2N' },
    ]));
    localStorage.setItem('company_renames', '[]');
    put(K_BILLS, [
      { customerName: '星尚鞋业', customerUsername: 'a2', totalAmount: 80 },
      { customerName: '星尚鞋业', totalAmount: 20 },
    ]);
    expect(await computeCustomerPurchaseCents(OWNER, '星尚鞋业')).toBe(10000);
  });

  it('源表本地完全缺失时重算不得把快照覆写为 0（跳动根因防线）', async () => {
    put(K_SUMMARY, { '甲公司新名': { purchaseTotal: 80025, receivedTotal: 0, receivedCount: 0, updatedAt: '' } });
    // K_BILLS 未写入：readFreshRows present=false → refresh 直接返回，快照保持原值
    await refreshCustomerPurchase(OWNER, ['甲公司新名']);
    expect(loadCustomerSummary(OWNER)['甲公司新名'].purchaseTotal).toBe(80025);
    expect(await verifyCustomerPurchase(OWNER, ['甲公司新名'])).toEqual([]);
  });
});

describe('已收货款与收款明细判定', () => {
  it('台账按身份键归一：改名前的收款仍计入当前客户名下', () => {
    put(K_RECEIPTS, [
      { customerName: '甲公司旧名', amount: 500 },
      { customerId: 'c9', amount: 250 },
      { customerName: '甲公司新名', amount: 888, voided: true },
      { customerName: '乙公司', amount: 999 },
    ]);
    const idNameMap = { c9: '甲公司新名' };
    expect(computeCustomerReceivedCents(OWNER, '甲公司新名', idNameMap)).toBe(75000);
    refreshCustomerReceived(OWNER, ['甲公司新名'], idNameMap);
    const e = loadCustomerSummary(OWNER)['甲公司新名'];
    expect(e.receivedTotal).toBe(75000);
    expect(e.receivedCount).toBe(2);
  });

  it('makeReceiptMatcher 命中 ID 直配、名称直配与改名后身份配', () => {
    put(K_RECEIPTS, [
      { customerName: '甲公司旧名', amount: 500 },
      { customerId: 'c9', amount: 250 },
      { customerName: '乙公司', amount: 10 },
    ]);
    const idNameMap = { c9: '甲公司新名' };
    const rows: any[] = JSON.parse(localStorage.getItem(K_RECEIPTS) || '[]');
    expect(rows.filter(makeReceiptMatcher('甲公司新名', 'c9', idNameMap))).toHaveLength(2);
    expect(rows.filter(makeReceiptMatcher('甲公司旧名', 'c9', idNameMap))).toHaveLength(2);
    expect(rows.filter(makeReceiptMatcher('乙公司', undefined, idNameMap))).toHaveLength(1);
    expect(rows.filter(makeReceiptMatcher('路人公司', undefined, idNameMap))).toHaveLength(0);
  });

  it('收款登记增量结果与台账全量重算一致', () => {
    put(K_RECEIPTS, [{ customerName: '甲公司新名', amount: 500 }]);
    refreshCustomerReceived(OWNER, ['甲公司新名'], {});
    const rows: any[] = JSON.parse(localStorage.getItem(K_RECEIPTS) || '[]');
    rows.push({ customerName: '甲公司新名', amount: 120.5 });
    put(K_RECEIPTS, rows);
    incrementCustomerReceived(OWNER, '甲公司新名', 120.5);
    expect(loadCustomerSummary(OWNER)['甲公司新名'].receivedTotal)
      .toBe(computeCustomerReceivedCents(OWNER, '甲公司新名', {}));
  });
});

describe('快照校验与批量修复（巡检自愈）', () => {
  it('快照与源表一致时校验返回空名单，不得反复重写', async () => {
    put(K_BILLS, [{ customerName: '甲公司新名', totalAmount: 100 }]);
    put(K_RECEIPTS, [{ customerName: '甲公司新名', amount: 30 }]);
    await refreshCustomerPurchase(OWNER, ['甲公司新名']);
    refreshCustomerReceived(OWNER, ['甲公司新名'], {});
    const names = ['甲公司新名'];
    expect(await verifyCustomerPurchase(OWNER, names)).toEqual([]);
    expect(verifyCustomerSummary(OWNER, names, {})).toEqual([]);
  });

  it('快照漂移后被修复回源表口径', async () => {
    put(K_BILLS, [{ customerName: '甲公司新名', totalAmount: 100 }]);
    put(K_RECEIPTS, []);
    put(K_SUMMARY, { '甲公司新名': { purchaseTotal: 1, receivedTotal: 999, receivedCount: 3, updatedAt: '' } });
    const names = ['甲公司新名'];
    expect(await verifyCustomerPurchase(OWNER, names)).toEqual(names);
    expect(verifyCustomerSummary(OWNER, names, {})).toEqual(names);
    const e = loadCustomerSummary(OWNER)['甲公司新名'];
    expect(e.purchaseTotal).toBe(10000);
    expect(e.receivedTotal).toBe(0);
    expect(e.receivedCount).toBe(0);
  });

  it('批量修复返回名单且第二次为幂等空操作', async () => {
    put(K_BILLS, [
      { customerName: '甲公司新名', totalAmount: 100 },
      { customerName: '乙公司', totalAmount: 200 },
    ]);
    put(K_RECEIPTS, [{ customerName: '乙公司', amount: 50 }]);
    put(K_SUMMARY, {});
    const names = ['甲公司新名', '乙公司'];
    const fixed = await repairCustomerSummaryBulk(OWNER, names, {});
    // 不依赖中文排序顺序，只断言「两个客户均被列入修复名单」
    expect(fixed).toHaveLength(2);
    expect(fixed).toContain('甲公司新名');
    expect(fixed).toContain('乙公司');
    const s = loadCustomerSummary(OWNER);
    expect(s['甲公司新名'].purchaseTotal).toBe(10000);
    expect(s['乙公司'].purchaseTotal).toBe(20000);
    expect(s['乙公司'].receivedTotal).toBe(5000);
    expect(await repairCustomerSummaryBulk(OWNER, names, {})).toEqual([]);
  });

  it('空目标名单不触发任何写入', async () => {
    expect(await repairCustomerSummaryBulk(OWNER, [], {})).toEqual([]);
    expect(localStorage.getItem(K_SUMMARY)).toBeNull();
  });
});

describe('刷新调度器合并（防逐事件全表扫描）', () => {
  it('连发多次调度只重算一次并合并客户名单', async () => {
    put(K_BILLS, [
      { customerName: '甲公司新名', totalAmount: 100 },
      { customerName: '乙公司', totalAmount: 200 },
    ]);
    put(K_SUMMARY, {});
    let doneCount = 0;
    const onDone = () => { doneCount += 1; };
    scheduleCustomerRefresh(OWNER, ['甲公司新名'], onDone, 50);
    scheduleCustomerRefresh(OWNER, ['乙公司'], onDone, 50);
    // 等待窗口留足余量：CI runner 上多个 suite 并行时定时器回调可能被阻塞
    await new Promise(r => setTimeout(r, 1500));
    expect(doneCount).toBe(1);
    const s = loadCustomerSummary(OWNER);
    expect(s['甲公司新名'].purchaseTotal).toBe(10000);
    expect(s['乙公司'].purchaseTotal).toBe(20000);
  });
});

describe('供应商侧快照同源', () => {
  it('采购金额与已付货款分别聚合，校验一致后不再重写', async () => {
    put(K_SUP_BILLS, [
      { supplier: '乙供应商', totalAmount: 1200.34, supplierNo: 'S1' },
      { supplier: '乙供应商', totalAmount: 0.66, supplierNo: 'S1' },
      { supplier: '丙供应商', totalAmount: 700 },
    ]);
    put(K_SUP_PAY, [
      { supplierName: '乙供应商', amount: 500 },
      { supplierName: '乙供应商', amountCents: 25000 },
    ]);
    const names = ['乙供应商'];
    await refreshSupplierPurchase(OWNER, names);
    refreshSupplierPaid(OWNER, names);
    const e = loadSupplierSummary(OWNER)['乙供应商'];
    expect(e.purchaseTotal).toBe(120100);
    expect(e.paidTotal).toBe(75000);
    expect(e.paidCount).toBe(2);
    expect(await verifySupplierSummary(OWNER, names)).toEqual([]);
  });

  it('付款明细按身份键归一，改名前的付款仍可查到', () => {
    put(K_SUP_PAY, [
      { supplierName: '乙供应商', amount: 500, createdAt: '2026-01-01T00:00:00.000Z' },
      { supplierName: '乙供应商', amount: 300, createdAt: '2026-02-01T00:00:00.000Z' },
      { supplierName: '丙供应商', amount: 100, createdAt: '2026-03-01T00:00:00.000Z' },
    ]);
    const list = loadSupplierPayments(OWNER, '乙供应商');
    expect(list).toHaveLength(2);
    expect(String(list[0].supplierName)).toBe('乙供应商');
  });

  it('撤销后的作废付款保留台账但不计入已付货款和明细', () => {
    put(K_SUP_PAY, [
      { key: 'pay-1', supplierName: '乙供应商', amount: 500, createdAt: '2026-01-01T00:00:00.000Z' },
      { key: 'pay-2', supplierName: '乙供应商', amount: 300, voided: true, createdAt: '2026-02-01T00:00:00.000Z' },
    ]);
    refreshSupplierPaid(OWNER, ['乙供应商']);
    const e = loadSupplierSummary(OWNER)['乙供应商'];
    expect(e.paidTotal).toBe(50000);
    expect(e.paidCount).toBe(1);
    expect(loadSupplierPayments(OWNER, '乙供应商').map((p: any) => p.key)).toEqual(['pay-1']);
  });
});

describe('按凭证单主体计算（同名供应商终止/删除守卫）', () => {
  const seedSameName = () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'lk888', companyName: '莱库鞋业', companyNo: 'N888' },
      { username: 'lk1101', companyName: '莱库鞋业', companyNo: 'N1101' },
    ]));
    localStorage.setItem('company_renames', '[]');
  };

  it('同名两家独立主体按凭证各自计算，互不串账', async () => {
    seedSameName();
    put(K_SUP_BILLS, [
      { supplier: '莱库鞋业', supplierUsername: 'lk888', supplierNo: 'N888', totalAmount: 8694 },
      { supplier: '莱库鞋业', supplierUsername: 'lk1101', supplierNo: 'N1101', totalAmount: 100 },
    ]);
    put(K_SUP_PAY, [
      { supplierName: '莱库鞋业', supplierUsername: 'lk888', supplierNo: 'N888', amount: 8694 },
    ]);
    const real = await computeSupplierPartyCents(OWNER, { username: 'lk888', no: 'N888', name: '莱库鞋业' });
    expect(real).toEqual({ purchase: 869400, paid: 869400 });
    const test = await computeSupplierPartyCents(OWNER, { username: 'lk1101', no: 'N1101', name: '莱库鞋业' });
    expect(test).toEqual({ purchase: 10000, paid: 0 });
  });

  it('仅公司编号凭证也能分开同名两家', async () => {
    seedSameName();
    put(K_SUP_BILLS, [
      { supplier: '莱库鞋业', supplierNo: 'N888', totalAmount: 50 },
      { supplier: '莱库鞋业', supplierNo: 'N1101', totalAmount: 20 },
    ]);
    expect(await computeSupplierPartyCents(OWNER, { no: 'N1101', name: '莱库鞋业' })).toEqual({ purchase: 2000, paid: 0 });
  });

  it('无凭证且同名歧义时返回 null（不得按 0 放行终止）', async () => {
    seedSameName();
    put(K_SUP_BILLS, [{ supplier: '莱库鞋业', totalAmount: 100 }]);
    expect(await computeSupplierPartyCents(OWNER, { name: '莱库鞋业' })).toBeNull();
  });

  it('无凭证但名称唯一命中注册主体时退名称计算', async () => {
    put(K_SUP_BILLS, [{ supplier: '甲公司新名', totalAmount: 100 }]);
    expect(await computeSupplierPartyCents(OWNER, { name: '甲公司新名' })).toEqual({ purchase: 10000, paid: 0 });
  });

  it('账单源表本地缺失时返回 null', async () => {
    seedSameName();
    expect(await computeSupplierPartyCents(OWNER, { username: 'lk1101', no: 'N1101', name: '莱库鞋业' })).toBeNull();
  });

  it('作废账单行不计入，无凭证同名行不串入任一主体', async () => {
    seedSameName();
    put(K_SUP_BILLS, [
      { supplier: '莱库鞋业', supplierUsername: 'lk1101', totalAmount: 30, voided: true },
      { supplier: '莱库鞋业', supplierUsername: 'lk1101', totalAmount: 10 },
      { supplier: '莱库鞋业', totalAmount: 999 },
    ]);
    expect(await computeSupplierPartyCents(OWNER, { username: 'lk1101', name: '莱库鞋业' })).toEqual({ purchase: 1000, paid: 0 });
    expect(await computeSupplierPartyCents(OWNER, { username: 'lk888', name: '莱库鞋业' })).toEqual({ purchase: 0, paid: 0 });
  });
});
