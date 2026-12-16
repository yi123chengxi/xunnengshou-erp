import {
  RECHARGE_NORMAL_LIMIT_MS,
  RECHARGE_URGENT_AFTER_MS,
  RECHARGE_URGENT_LIMIT_MS,
  formatRechargeCountdown,
  isUrgentRechargePlatform,
  rechargeDeadlineAt,
  rechargePayLimitMs,
  rechargeUrgentAfterMs,
} from '../rechargeCountdown';

describe('充值支付倒计时', () => {
  it('拼多多、抖音 5 分钟且 1 分钟后升级催办', () => {
    expect(isUrgentRechargePlatform('拼多多')).toBe(true);
    expect(isUrgentRechargePlatform('抖音')).toBe(true);
    expect(isUrgentRechargePlatform('抖音小店')).toBe(true);
    expect(rechargePayLimitMs('拼多多')).toBe(RECHARGE_URGENT_LIMIT_MS);
    expect(rechargeUrgentAfterMs('抖音')).toBe(RECHARGE_URGENT_AFTER_MS);
  });

  it('其他平台 10 分钟且不触发 1 分钟红色升级', () => {
    expect(isUrgentRechargePlatform('淘宝')).toBe(false);
    expect(rechargePayLimitMs('淘宝')).toBe(RECHARGE_NORMAL_LIMIT_MS);
    expect(rechargeUrgentAfterMs('淘宝')).toBe(0);
    expect(rechargeDeadlineAt(1000, '天猫')).toBe(1000 + RECHARGE_NORMAL_LIMIT_MS);
  });

  it('倒计时格式为 mm:ss 且不会显示负时间', () => {
    expect(formatRechargeCountdown(5 * 60 * 1000)).toBe('05:00');
    expect(formatRechargeCountdown(61_001)).toBe('01:02');
    expect(formatRechargeCountdown(-5000)).toBe('00:00');
  });
});
