import { shouldAutoSyncOrderToPurchaseBill } from '../purchaseBillAutoSync';

describe('订单自动同步采购账单', () => {
  it('开关开启时，余额支付订单能匹配采购商账号即同步（不要求必须由采购商推送）', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(true, '余额支付', true)).toBe(true);
  });

  it('银行转账和分段付款不同步', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(true, '银行转账', true)).toBe(false);
    expect(shouldAutoSyncOrderToPurchaseBill(true, '分段付款', true)).toBe(false);
  });

  it('客户无法匹配到采购商账号时不同步，避免跨租户误写', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(true, '余额支付', false)).toBe(false);
  });

  it('开关关闭后即使余额支付也不同步', () => {
    expect(shouldAutoSyncOrderToPurchaseBill(false, '余额支付', true)).toBe(false);
  });
});
