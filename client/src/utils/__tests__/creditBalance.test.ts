import { calculateRemainingCredit } from '../creditBalance';

describe('剩余额度统一口径', () => {
  it('扣除已收货款后必须再扣除订单占用', () => {
    expect(calculateRemainingCredit({
      credit: 60000,
      totalPurchase: 5000,
      receivedPayment: 3538,
      orderOccupied: 1011,
    })).toBe(57527);
  });

  it('订单快照未同步时不把订单占用误当作 0', () => {
    expect(calculateRemainingCredit({
      credit: 60000,
      totalPurchase: 5000,
      receivedPayment: 3538,
      orderOccupied: undefined,
    })).toBeNull();
  });
});

export {};
