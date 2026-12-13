import test from 'node:test';
import assert from 'node:assert/strict';
import { bossDashboard, isSaleCountedOrder, monthOrderSales } from '../src/services/analytics';
import { replaceBusinessRecordsFromLegacyRows } from '../src/services/business-records';
import { syncGenericRecords } from '../src/services/generic-sync';

/**
 * 老板看板「本月销售收入」取数口径回归（用户指令：该卡要算供应商平台订单管理里所有订单金额，
 * 排除状态为已取消、待付款的订单）：
 * - 旧实现把客户账单与采购账单合并成单一 monthSales，供应商端看到的实际是当月采购额；
 * - 现与首页 supplierDashboard 共用 isSaleCountedOrder / monthOrderSales，金额取订单货品总额；
 * - 采购商端「本月采购金额」另出 monthPurchases（本月采购账单合计），两端不再共用一个数；
 * - 银行收支补笔数（monthInCount / monthOutCount），否则卡片常驻「0 笔」。
 */

const OWNER = 'bodysalescaliber';
const localMonth = (offset: number): string => {
  const now = new Date();
  const date = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};
const CUR = localMonth(0);
const PREV = localMonth(-1);

test('订单销售判定：只排除已取消与待付款，其余订单一律计入销售', () => {
  assert.equal(isSaleCountedOrder({ orderStatus: '已付款' }), true);
  assert.equal(isSaleCountedOrder({ orderStatus: '已发货' }), true);
  assert.equal(isSaleCountedOrder({ orderStatus: '已完成' }), true);
  assert.equal(isSaleCountedOrder({ orderStatus: '待付款' }), false);
  assert.equal(isSaleCountedOrder({ orderStatus: '已取消' }), false);
  assert.equal(isSaleCountedOrder({ orderStatus: '已付款', auditStatus: '已取消' }), false);
  assert.equal(isSaleCountedOrder(null), false);
});

test('订单口径月度销售：金额取货品总额，归月按付款时间优先、回退创建时间', () => {
  const rows = [
    // 跨月订单按付款时间归月：上月下单、本月付款算本月
    { key: 'o1', orderStatus: '已付款', productAmount: 1000, payTime: `${CUR}-05`, createTime: `${PREV}-28` },
    { key: 'o2', orderStatus: '已完成', productAmount: 500, createTime: `${CUR}-06` },
    { key: 'o3', orderStatus: '待付款', productAmount: 300, createTime: `${CUR}-07` },
    { key: 'o4', orderStatus: '已取消', productAmount: 800, createTime: `${CUR}-08` },
    { key: 'o5', orderStatus: '已付款', productAmount: 200, payTime: `${PREV}-11`, createTime: `${PREV}-10` },
  ];
  assert.deepEqual(monthOrderSales(rows, CUR), { amount: 1500, count: 2 });
  assert.deepEqual(monthOrderSales(rows, PREV), { amount: 200, count: 1 });
  assert.deepEqual(monthOrderSales([], CUR), { amount: 0, count: 0 });
});

test('看板本月销售收入改按订单管理取数，采购账单只进 monthPurchases，银行收支补笔数', async () => {
  await replaceBusinessRecordsFromLegacyRows(`pageData_sales_order-manage_${OWNER}`, [
    { key: 'o1', orderStatus: '已付款', productAmount: 1200, payTime: `${CUR}-03` },
    { key: 'o2', orderStatus: '待付款', productAmount: 300, createTime: `${CUR}-04` },
    { key: 'o3', orderStatus: '已付款', auditStatus: '已取消', productAmount: 800, createTime: `${CUR}-05` },
  ]);
  await replaceBusinessRecordsFromLegacyRows(`purchaser_bills_${OWNER}`, [
    { key: 'b1', supplier: '某供应商', totalAmount: 5000, date: `${CUR}-02`, voided: false },
    { key: 'b2', supplier: '某供应商', totalAmount: 900, date: `${PREV}-02`, voided: false },
  ]);
  await syncGenericRecords({
    key: `pageData_finance_bank-account_${OWNER}`,
    operationId: 'seed-boss-sales-caliber-bank',
    upserts: [
      {
        key: 'bank-1', name: '基本户', balance: 88,
        transactions: [
          { key: 't1', type: 'in', amount: 100, date: `${CUR}-01` },
          { key: 't2', type: '收入', amount: 50, date: `${CUR}-02` },
          { key: 't3', type: 'out', amount: 30, date: `${CUR}-03` },
          { key: 't4', type: 'in', amount: 70, date: `${PREV}-03` },
        ],
      },
    ],
  });
  const boss = await bossDashboard(OWNER);
  // 待付款 300 与审核层已取消 800 都不计；本月订单只剩 1200
  assert.equal(boss.monthSales, 1200);
  assert.equal(boss.monthSalesCount, 1);
  // 采购账单不再污染销售口径，但仍按采购商端需求单独出数（上月 900 不计）
  assert.equal(boss.monthPurchases, 5000);
  assert.equal(boss.monthPurchasesCount, 1);
  assert.equal(boss.monthIn, 150);
  assert.equal(boss.monthInCount, 2);
  assert.equal(boss.monthOut, 30);
  assert.equal(boss.monthOutCount, 1);
  assert.equal(boss.curMonthLabel, CUR);
});
