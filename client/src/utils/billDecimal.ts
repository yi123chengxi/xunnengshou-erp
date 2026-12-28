/**
 * 账单单价/金额精度口径（供应商账单明细、采购商采购账单共用）。
 *
 * - 输入与落库最多保留 4 位小数；
 * - 展示默认 2 位小数；第 3/4 位存在有效数字时原样保留，不截断；
 * - 行金额 = 数量 × 单价，按 4 位小数计算，避免先按 2 位四舍五入造成误差。
 */
export const BILL_DECIMAL_DIGITS = 4;
const BILL_DECIMAL_FACTOR = 10 ** BILL_DECIMAL_DIGITS;

/** 最多 4 位小数四舍五入；忽略非法值，负零归一为 0。 */
export function roundBillDecimal(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const rounded = sign * Math.round((Math.abs(n) + Number.EPSILON) * BILL_DECIMAL_FACTOR) / BILL_DECIMAL_FACTOR;
  return rounded === 0 ? 0 : rounded;
}

/** 非负单价，最多 4 位小数。 */
export function normalizeBillUnitPrice(value: unknown): number {
  return Math.max(0, roundBillDecimal(value));
}

/** 行金额：数量 × 单价，保留最多 4 位小数。 */
export function calculateBillLineAmount(quantity: unknown, unitPrice: unknown): number {
  return roundBillDecimal((Number(quantity) || 0) * (Number(unitPrice) || 0));
}

/** 总金额：对已算好的行金额求和，保留最多 4 位小数。 */
export function sumBillAmounts(amounts: unknown[]): number {
  return roundBillDecimal((Array.isArray(amounts) ? amounts : []).reduce<number>((sum, value) => sum + (Number(value) || 0), 0));
}

/**
 * 展示格式：默认补足 2 位；出现第 3/4 位有效小数时分别展示 3/4 位。
 * 示例：12 → 12.00；12.3 → 12.30；12.345 → 12.345；12.3456 → 12.3456。
 */
export function formatBillDecimal(value: unknown): string {
  const rounded = roundBillDecimal(value);
  const fixed4 = rounded.toFixed(BILL_DECIMAL_DIGITS);
  if (fixed4.endsWith('00')) return rounded.toFixed(2);
  if (fixed4.endsWith('0')) return rounded.toFixed(3);
  return fixed4;
}

/** 与 formatBillDecimal 相同的小数位规则，额外加千分位，用于原页面带千分位的金额列。 */
export function formatBillDecimalGrouped(value: unknown): string {
  const text = formatBillDecimal(value);
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [integer, fraction] = unsigned.split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${fraction ? `.${fraction}` : ''}`;
}

/** Ant Design InputNumber 失焦/受控回显格式：默认两位，3/4 位有效小数保留。 */
export function formatBillDecimalInput(
  value: string | number | null | undefined,
  info?: { userTyping?: boolean; input?: string },
): string {
  if (info?.userTyping) {
    // 输入过程中保留 "12." 这类中间态，同时把小数位限制在 4 位内。
    const raw = String(info.input ?? value ?? '').replace(/。/g, '.');
    return limitTypedDecimal(raw);
  }
  const raw = String(value ?? '').trim();
  if (!raw || raw === '-' || raw.endsWith('.')) return raw;
  return formatBillDecimal(raw);
}

/** 配合 formatter 的解析器：只保留数字/负号/小数点，小数部分最多 4 位。 */
export function parseBillDecimalInput(displayValue?: string): string {
  const raw = String(displayValue ?? '').replace(/。/g, '.').replace(/[^\d.-]/g, '');
  if (!raw) return '';
  const negative = raw.startsWith('-');
  const unsigned = raw.replace(/-/g, '');
  const dot = unsigned.indexOf('.');
  if (dot < 0) return `${negative ? '-' : ''}${unsigned}`;
  const integer = unsigned.slice(0, dot) || '0';
  const fraction = unsigned.slice(dot + 1).replace(/\./g, '').slice(0, BILL_DECIMAL_DIGITS);
  return `${negative ? '-' : ''}${integer}.${fraction}`;
}

function limitTypedDecimal(raw: string): string {
  const cleaned = String(raw || '').replace(/。/g, '.').replace(/[^\d.-]/g, '');
  if (!cleaned) return '';
  const negative = cleaned.startsWith('-');
  const unsigned = cleaned.replace(/-/g, '');
  const dot = unsigned.indexOf('.');
  if (dot < 0) return `${negative ? '-' : ''}${unsigned}`;
  const integer = unsigned.slice(0, dot) || '0';
  const fraction = unsigned.slice(dot + 1).replace(/\./g, '').slice(0, BILL_DECIMAL_DIGITS);
  return `${negative ? '-' : ''}${integer}.${fraction}`;
}
