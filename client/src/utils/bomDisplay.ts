/**
 * 物料明细（BOM）的显示口径纯函数。
 *
 * 记录详情里的物料明细把数量原样拼进"单价 × 数量 = 小计"，
 * BOM 数量常是跨规格摊薄后的长小数（0.008696552173913044），
 * 直接显示既撑破行宽又和小计对不上，故统一收敛显示位数；
 * 名称则要求按「款式编码 + 商品编码」定位货品，而不是只显示其中一个简称。
 */

/** 与页面计算口径一致：数量缺失或为 0 时按 1 参与乘法，显示也按 1 呈现。 */
const effectiveQty = (qty: unknown): number => {
  const n = Number(qty);
  return Number.isFinite(n) && n !== 0 ? n : 1;
};

/**
 * 数量显示：整数保持原样（1 不显示成 1.000000），
 * 非整数默认保留小数点后 6 位。
 */
export function formatBomQty(qty: unknown): string {
  const n = effectiveQty(qty);
  return Number.isInteger(n) ? String(n) : n.toFixed(6);
}

/**
 * 物料明细的名称：把配置字段的非空值按顺序拼成「款式编码 / 商品编码」。
 * 重复值（原材料常出现款式编码与商品编码相同）只保留一次；
 * 全部缺失时回退到调用方给出的名称，仍为空则显示占位。
 */
export function joinBomLabels(values: unknown[], fallback = ''): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of values || []) {
    const val = String(raw ?? '').trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    parts.push(val);
  }
  return parts.join(' / ') || String(fallback ?? '').trim() || '—';
}

/** 金额显示：固定两位小数，供分组汇总与总成本同源。 */
export function formatBomAmount(value: unknown): string {
  const n = Number(value);
  return (Number.isFinite(n) ? n : 0).toFixed(2);
}
