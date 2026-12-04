export interface CreditBalanceInput {
  credit?: any;
  totalPurchase?: any;
  receivedPayment?: any;
  orderOccupied?: any;
}

/**
 * 剩余额度统一公式：
 * 有效信用额度 + 已收货款 - 采购总额 - 订单占用。
 *
 * 订单占用 undefined 表示订单快照尚未同步到本机，此时不能按 0 计算，
 * 否则订单弹窗会比客户基础信息多出一整块未完成订单金额。
 */
export function calculateRemainingCredit(input: CreditBalanceInput): number | null {
  if (input.orderOccupied === undefined || input.orderOccupied === null) return null;
  const raw =
    (Number(input.credit) || 0)
    + (Number(input.receivedPayment) || 0)
    - (Number(input.totalPurchase) || 0)
    - (Number(input.orderOccupied) || 0);
  return Math.round(raw * 100) / 100;
}
