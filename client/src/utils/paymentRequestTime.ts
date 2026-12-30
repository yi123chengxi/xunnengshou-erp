export interface PaymentRequestTimeFields {
  paidAt?: unknown;
  updatedAt?: unknown;
  createdAt?: unknown;
}

const text = (value: unknown): string => String(value ?? '').trim();

/** 支付时间可能是本地化文本（2026/12/15 10:30:00），也可能是 ISO 时间。 */
export const paymentRequestTimeMs = (value: unknown): number => {
  const raw = text(value);
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;

  const matched = raw.match(
    /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/,
  );
  if (!matched) return 0;
  const [, year, month, day, hour = '0', minute = '0', second = '0'] = matched;
  const ts = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  ).getTime();
  return Number.isFinite(ts) ? ts : 0;
};

/**
 * 支付时间优先取 paidAt；历史已支付记录缺少 paidAt 时用最后更新时间兜底。
 * 时间相同则保持后端返回的原有顺序，避免分页/刷新时无意义跳动。
 */
export const sortPaymentRequestsByPaidTimeDesc = <T extends PaymentRequestTimeFields>(
  records: T[],
): T[] => (Array.isArray(records) ? records : [])
  .map((record, index) => ({
    record,
    index,
    ts: paymentRequestTimeMs(record?.paidAt)
      || paymentRequestTimeMs(record?.updatedAt)
      || paymentRequestTimeMs(record?.createdAt),
  }))
  .sort((a, b) => (b.ts - a.ts) || (a.index - b.index))
  .map(item => item.record);
