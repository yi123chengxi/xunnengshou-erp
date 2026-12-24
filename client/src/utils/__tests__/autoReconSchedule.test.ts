import {
  autoReconCountdownStart,
  formatAutoReconDelay,
  hasAliveReconForBill,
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

  it('账单行短暂退回待对账但已有存活记录时，不允许自动重复发起', () => {
    const bill = { id: 'SD-99594497', outboundNo: '69-6511995' };
    const alive = [{ source: 'bill', orderNo: 'SD-99594497', docNo: '69-6511995' }];
    expect(hasAliveReconForBill(bill, alive)).toBe(true);
    expect(hasAliveReconForBill(bill, [])).toBe(false);
    expect(hasAliveReconForBill(bill, [{ source: 'bill', orderNo: 'SD-OTHER', docNo: '69-6511995' }])).toBe(false);
  });

  it('已撤回或已完成的历史记录不算存活对账，不阻断撤回后的重新计时', () => {
    const bill = {
      id: 'SD-99594497',
      outboundNo: '69-6511995',
      createdAt: '2026-12-24 16:06:34',
      lastReconWithdrawAt: '2026-12-24 17:10:00',
    };
    const withdrawn = {
      source: 'bill',
      orderNo: 'SD-99594497',
      docNo: '69-6511995',
      _workflowStatus: 'withdrawn',
    };
    const completed = { ...withdrawn, _workflowStatus: 'completed' };
    expect(hasAliveReconForBill(bill, [withdrawn])).toBe(false);
    expect(hasAliveReconForBill(bill, [completed])).toBe(false);
    expect(autoReconCountdownStart(bill)).toBe(new Date('2026-12-24T17:10:00').getTime());
  });
});
