import {
  paymentRequestTimeMs,
  sortPaymentRequestsByPaidTimeDesc,
} from '../paymentRequestTime';

describe('收/付申请支付时间', () => {
  it('同时识别浏览器本地化时间和 ISO 时间', () => {
    expect(paymentRequestTimeMs('2026/12/15 10:30:05')).toBe(
      new Date(2026, 11, 15, 10, 30, 5).getTime(),
    );
    expect(paymentRequestTimeMs('2026-12-16T08:00:00.000Z')).toBe(
      Date.parse('2026-12-16T08:00:00.000Z'),
    );
    expect(paymentRequestTimeMs('')).toBe(0);
    expect(paymentRequestTimeMs('无效时间')).toBe(0);
  });

  it('已支付记录按支付时间倒序，最近支付的排在最上面', () => {
    const rows = [
      { key: 'old', paidAt: '2026/12/10 09:00:00' },
      { key: 'newest', paidAt: '2026/12/20 18:30:00' },
      { key: 'middle', paidAt: '2026/12/15 12:00:00' },
    ];
    expect(sortPaymentRequestsByPaidTimeDesc(rows).map(row => row.key)).toEqual([
      'newest',
      'middle',
      'old',
    ]);
  });

  it('历史记录缺少 paidAt 时按更新时间兜底，同时间保持原顺序', () => {
    const rows = [
      { key: 'a', paidAt: '2026/12/15 10:00:00', updatedAt: '2026-12-15T02:00:00.000Z' },
      { key: 'b', updatedAt: '2026-12-17T02:00:00.000Z' },
      { key: 'c', paidAt: '2026/12/15 10:00:00', updatedAt: '2026-12-14T02:00:00.000Z' },
    ];
    expect(sortPaymentRequestsByPaidTimeDesc(rows).map(row => row.key)).toEqual([
      'b',
      'a',
      'c',
    ]);
  });
});
