import { normalizeOrderPaymentState } from '../orderPaymentState';

describe('normalizeOrderPaymentState', () => {
  it('余额支付收满且已有收款凭证时推进为已付款', () => {
    const record = normalizeOrderPaymentState({
      orderStatus: '待付款',
      payMethod: '余额支付',
      productAmount: 81,
      freight: 0,
      paidAmount: 81,
      payTime: '2026/12/3 13:31:41',
      orderLog: JSON.stringify([{ action: '确认收款' }]),
    });
    expect(record.orderStatus).toBe('已付款');
  });

  it('未收满或没有收款凭证时保持原状态', () => {
    const partial = normalizeOrderPaymentState({
      orderStatus: '部分付款', payMethod: '余额支付',
      productAmount: 100, paidAmount: 30, payTime: '2026/12/3 13:31:41',
    });
    expect(partial.orderStatus).toBe('部分付款');

    const noReceipt = normalizeOrderPaymentState({
      orderStatus: '待付款', payMethod: '余额支付',
      productAmount: 100, paidAmount: 100,
    });
    expect(noReceipt.orderStatus).toBe('待付款');
  });

  it('不覆盖已发货、已完成、已取消等后续状态', () => {
    const done = normalizeOrderPaymentState({
      orderStatus: '已完成', payMethod: '余额支付',
      productAmount: 100, paidAmount: 100, payTime: '2026/12/3 13:31:41',
    });
    expect(done.orderStatus).toBe('已完成');
  });
});
