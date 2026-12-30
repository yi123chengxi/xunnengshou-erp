import { summarizePurchaseBills } from '../purchaseBillSummary';

describe('采购账单筛选结果汇总', () => {
  it('汇总筛选结果金额和数量，并排除作废账单', () => {
    expect(summarizePurchaseBills([
      { totalAmount: 100.12, totalQty: 2 },
      { totalAmount: -10.5, totalQty: -1 },
      { totalAmount: 999, totalQty: 99, voided: true },
      { totalAmount: 0.025, totalQty: 0.5 },
    ])).toEqual({
      totalAmount: 89.645,
      totalQty: 1.5,
      count: 3,
      voidedCount: 1,
    });
  });

  it('筛选结果为空时返回全零', () => {
    expect(summarizePurchaseBills([])).toEqual({
      totalAmount: 0,
      totalQty: 0,
      count: 0,
      voidedCount: 0,
    });
  });
});
