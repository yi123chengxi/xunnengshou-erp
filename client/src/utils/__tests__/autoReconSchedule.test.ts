import {
  autoReconCountdownStart,
  formatAutoReconDelay,
  isAutoReconDue,
} from '../autoReconSchedule';

describe('autoReconSchedule', () => {
  const now = new Date('2026-12-19T12:00:00').getTime();

  it('首次自动发起仍按账单创建时间计算延时', () => {
    const record = { createdAt: new Date(now - 30 * 60_000).toISOString() };
    expect(isAutoReconDue(record, 1, now)).toBe(false);
    expect(isAutoReconDue(record, 0.5, now)).toBe(true);
  });

  it('撤回后即使账单创建已久，也从撤回时间重新等待', () => {
    const record = {
      createdAt: new Date(now - 5 * 60 * 60_000).toISOString(),
      lastReconWithdrawAt: now - 10 * 60_000,
    };
    expect(autoReconCountdownStart(record)).toBe(now - 10 * 60_000);
    expect(isAutoReconDue(record, 1, now)).toBe(false);
  });

  it('撤回后达到当前设置的延时即可重新自动发起', () => {
    const withdrawnAt = now - 61 * 60_000;
    const record = {
      createdAt: new Date(now - 5 * 60 * 60_000).toISOString(),
      lastReconWithdrawAt: withdrawnAt,
    };
    expect(isAutoReconDue(record, 1, now)).toBe(true);
    expect(isAutoReconDue(record, 2, now)).toBe(false);
  });

  it('延时文案支持 0、半小时和整小时', () => {
    expect(formatAutoReconDelay(0)).toBe('下一次检查时');
    expect(formatAutoReconDelay(0.5)).toBe('30 分钟');
    expect(formatAutoReconDelay(1)).toBe('1 小时');
  });
});
