/**
 * 日常记账凭证编号：PZ-YYYYMMDD-XXX
 *
 * 取「当日同前缀已有编号的最大尾号 +1」，不是「当日记录条数 +1」：
 * 记录被删除、作废，或一张凭证拆成多行明细（多行共用同一编号）时，
 * 按条数算出的尾号会撞上已经占用的编号，出现两张不同凭证同号（线上出现过 PZ-xxx-016 重复）。
 *
 * 尾号一律整体解析（不假定固定位数）：历史数据一旦超过 999 变成 4 位，
 * 用 slice(-3) 这类固定位数截取的写法会静默解析出错误序号并继续产生命中过的编号。
 */
export const DAILY_VOUCHER_PREFIX = 'PZ';

/** 当日凭证编号前缀，如 2026-12-15 → PZ-20261215 */
export const dailyVoucherPrefix = (date: string): string =>
  `${DAILY_VOUCHER_PREFIX}-${String(date || '').replace(/-/g, '')}`;

/** 当日下一个可用凭证编号（已作废记录同样占用编号，不参与复用） */
export function nextDailyVoucherNo(
  records: Array<{ voucherNo?: string } | null | undefined>,
  date: string,
): string {
  const prefix = dailyVoucherPrefix(date);
  let maxSeq = 0;
  (records || []).forEach(record => {
    const value = String(record?.voucherNo || '').trim();
    if (!value.startsWith(`${prefix}-`)) return;
    const tail = value.slice(prefix.length + 1);
    if (!/^\d+$/.test(tail)) return;
    const seq = parseInt(tail, 10);
    if (seq > maxSeq) maxSeq = seq;
  });
  return `${prefix}-${String(maxSeq + 1).padStart(3, '0')}`;
}
