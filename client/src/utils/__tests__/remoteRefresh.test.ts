import { REMOTE_UPDATE_EVENT } from '../chatSocket';
import { subscribeRemoteDataset } from '../remoteRefresh';

describe('远端数据集刷新订阅', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('只响应匹配前缀，并把同一时间窗的多条通知合并为一次刷新', () => {
    const refresh = jest.fn();
    const unsubscribe = subscribeRemoteDataset(['customers_', 'credit_adjustments_'], refresh, 400);

    window.dispatchEvent(new CustomEvent(REMOTE_UPDATE_EVENT, { detail: { key: 'unrelated_owner' } }));
    window.dispatchEvent(new CustomEvent(REMOTE_UPDATE_EVENT, { detail: { key: 'customers_owner' } }));
    window.dispatchEvent(new CustomEvent(REMOTE_UPDATE_EVENT, { detail: { key: 'credit_adjustments_owner' } }));
    jest.advanceTimersByTime(399);
    expect(refresh).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0][0]).toBe('credit_adjustments_owner');

    unsubscribe();
    window.dispatchEvent(new CustomEvent(REMOTE_UPDATE_EVENT, { detail: { key: 'customers_owner' } }));
    jest.advanceTimersByTime(500);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

export {};
