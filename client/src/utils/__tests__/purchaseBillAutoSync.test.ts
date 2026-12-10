import { shouldAutoSyncOrderToPurchaseBill } from '../purchaseBillAutoSync';

describe('订单自动同步采购账单', () => {
  it('开关开启时只同步采购商推送的余额支付订单', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(true, '采购商推送', '余额支付')).toBe(true);
  });

  it('银行转账和分段付款不同步', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(true, '采购商推送', '银行转账')).toBe(false);
    expect(shouldAutoSyncOrderToPurchaseBill(true, '采购商推送', '分段付款')).toBe(false);
  });

  it('非采购商推送订单不同步', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(true, '手工新增', '余额支付')).toBe(false);
  });

  it('开关关闭后即使余额支付也不同步', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(false, '采购商推送', '余额支付')).toBe(false);
  });
});
