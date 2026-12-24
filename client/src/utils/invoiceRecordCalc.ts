/**
 * 开票记录平均单价：金额 ÷ 数量，保留两位小数。
 * 数量为空、为 0 或负数时不计算，避免除零和产生无效单价。
 */
export function calculateAverageUnitPrice(
  amount: number | null | undefined,
  quantity: number | null | undefined,
): number {
  const amountNum = Number(amount);
  const quantityNum = Number(quantity);
  if (!Number.isFinite(amountNum) || !Number.isFinite(quantityNum) || quantityNum <= 0) return 0;
  return Math.round((amountNum / quantityNum) * 100) / 100;
}
