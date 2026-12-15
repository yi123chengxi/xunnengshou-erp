// 日常记账凭证编号单测：锁定「新增记账出现两条相同凭证号」的回归
// 不变量：
// 1) 编号只增不复用 —— 删除/作废记录后不得把已用过的尾号再发给新凭证（旧实现按当日条数+1，删一条就撞号）；
// 2) 一张凭证多行明细共用同一编号时，下一条仍须顺延而非按行数计算；
// 3) 尾号位数不固定（历史数据超 999 进 4 位）也要正确取最大值。
import { nextDailyVoucherNo, dailyVoucherPrefix } from '../dailyVoucherNo';

const DATE = '2026-12-15';
const PREFIX = 'PZ-20261215';
const book = (voucherNo: string, extra: Record<string, any> = {}) => ({ voucherNo, ...extra });

describe('日常记账凭证编号取号', () => {
  it('前缀按日期拼接', () => {
    expect(dailyVoucherPrefix(DATE)).toBe(PREFIX);
  });

  it('当日无记录时从 001 开始', () => {
    expect(nextDailyVoucherNo([], DATE)).toBe(`${PREFIX}-001`);
  });

  it('按最大尾号顺延，删除记录后不复用已发编号', () => {
    const before = [book(`${PREFIX}-001`), book(`${PREFIX}-002`), book(`${PREFIX}-003`)];
    expect(nextDailyVoucherNo(before, DATE)).toBe(`${PREFIX}-004`);
    // 旧条数口径：删掉 002 后剩 2 条 → 又算出 003，与现存记录撞号
    const afterDelete = [book(`${PREFIX}-001`), book(`${PREFIX}-003`)];
    expect(nextDailyVoucherNo(afterDelete, DATE)).toBe(`${PREFIX}-004`);
  });

  it('一张凭证多行明细共用编号时按编号而非行数顺延', () => {
    const lines = [book(`${PREFIX}-001`), book(`${PREFIX}-001`), book(`${PREFIX}-001`)];
    expect(nextDailyVoucherNo(lines, DATE)).toBe(`${PREFIX}-002`);
  });

  it('已作废凭证仍占用编号', () => {
    const withVoid = [book(`${PREFIX}-016`, { isVoided: true })];
    expect(nextDailyVoucherNo(withVoid, DATE)).toBe(`${PREFIX}-017`);
  });

  it('尾号超过 3 位后继续按数值递增', () => {
    const big = [book(`${PREFIX}-999`), book(`${PREFIX}-1000`)];
    expect(nextDailyVoucherNo(big, DATE)).toBe(`${PREFIX}-1001`);
  });

  it('忽略其他日期与非法编号', () => {
    const mixed = [
      book('PZ-20261214-099'),
      book(''),
      book('XS-20261215-500'),
      book(`${PREFIX}-临时`),
      book(`${PREFIX}-020`),
    ];
    expect(nextDailyVoucherNo(mixed, DATE)).toBe(`${PREFIX}-021`);
  });

  it('容忍空行与缺字段', () => {
    expect(nextDailyVoucherNo([null, undefined, {}] as any[], DATE)).toBe(`${PREFIX}-001`);
  });
});
