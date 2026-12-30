import { roundBillDecimal, sumBillAmounts } from './billDecimal';

export interface PurchaseBillSummaryRow {
  totalAmount?: unknown;
  totalQty?: unknown;
  voided?: unknown;
}

export interface PurchaseBillSummary {
  totalAmount: number;
  totalQty: number;
  count: number;
  voidedCount: number;
}

/** 采购账单筛选结果汇总：作废账单保留在列表中，但不计入金额、数量和有效单据数。 */
export const summarizePurchaseBills = (
  rows: PurchaseBillSummaryRow[],
): PurchaseBillSummary => {
  const list = Array.isArray(rows) ? rows : [];
  let voidedCount = 0;
  let totalQty = 0;
  const amounts: unknown[] = [];
  let count = 0;
  list.forEach(row => {
    if (row?.voided) {
      voidedCount += 1;
      return;
    }
    count += 1;
    totalQty += Number(row?.totalQty) || 0;
    amounts.push(row?.totalAmount);
  });
  return {
    totalAmount: sumBillAmounts(amounts),
    totalQty: roundBillDecimal(totalQty),
    count,
    voidedCount,
  };
};
