const mockState: Record<string, any[]> = {};
let mockMutateGenericRecordsAtomic: any;

jest.mock('../genericRecordApi', () => ({
  mutateGenericRecordsAtomic: (...args: any[]) => mockMutateGenericRecordsAtomic(...args),
}));

import {
  migrateLegacyRevivedPaymentRequests,
  restoreRevokedPaymentRequest,
  revokePendingPaymentRequest,
} from '../paymentRequestRevoke';

describe('付款申请撤销/恢复状态流转', () => {
  const owner = 'buyer01';
  const key = `payment_requests_${owner}`;
  const requestKey = 'payreq-1';

  beforeEach(() => {
    Object.keys(mockState).forEach(k => delete mockState[k]);
    localStorage.clear();
    mockState[key] = [{
      key: requestKey,
      requestNo: 'FK20261219001',
      amount: 1000,
      status: 'approved',
      recordType: 'payment',
      applicant: owner,
      updatedAt: '2026-12-19T00:00:00.000Z',
    }];
    mockMutateGenericRecordsAtomic = jest.fn(async (datasetKey: string, mutate: any) => {
      const result = mutate(JSON.parse(JSON.stringify(mockState[datasetKey] || [])));
      if (result.changed) mockState[datasetKey] = result.rows;
      return { ok: true, changed: result.changed, result: result.result };
    });
  });

  it('待支付申请撤销必须填写原因，撤销后进入 revoked 终态且不能直接再次撤销', async () => {
    const missing = await revokePendingPaymentRequest({ owner, requestKey, reason: '  ' });
    expect(missing.ok).toBe(false);
    expect(missing.msg).toBe('请填写撤销原因');
    expect(mockMutateGenericRecordsAtomic).not.toHaveBeenCalled();

    const ok = await revokePendingPaymentRequest({ owner, requestKey, reason: '重复申请', operator: '管理员' });
    expect(ok.ok).toBe(true);
    expect(mockState[key][0].status).toBe('revoked');
    expect(mockState[key][0].revokeReason).toBe('重复申请');
    expect(mockState[key][0].revokedBy).toBe('管理员');
    expect(mockState[key][0].revocationHistory).toHaveLength(1);

    const again = await revokePendingPaymentRequest({ owner, requestKey, reason: '重复申请' });
    expect(again.ok).toBe(true);
    expect(again.already).toBe(true);
  });

  it('已支付/已拒绝申请不能从待支付入口撤销', async () => {
    mockState[key][0].status = 'paid';
    const res = await revokePendingPaymentRequest({ owner, requestKey, reason: '测试' });
    expect(res.ok).toBe(false);
    expect(String(res.msg)).toContain('不能撤销付款');
    expect(mockState[key][0].status).toBe('paid');
  });

  it('已撤销申请只有在管理员显式恢复后才回到待支付，并保留历史记录', async () => {
    await revokePendingPaymentRequest({ owner, requestKey, reason: '误申请', operator: '管理员' });
    const restored = await restoreRevokedPaymentRequest({ owner, requestKey, operator: '管理员' });
    expect(restored.ok).toBe(true);
    expect(mockState[key][0].status).toBe('approved');
    expect(mockState[key][0].revokeReason).toBe('');
    expect(mockState[key][0].lastRevocationReason).toBe('误申请');
    expect(mockState[key][0].restorationHistory).toHaveLength(1);
  });

  it('旧版本撤销支付后被改回待支付的记录自动收口为已撤销，重新支付过的 paid 不受影响', async () => {
    mockState[key].push({
      key: 'payreq-paid-again',
      requestNo: 'FK20261219002',
      amount: 200,
      status: 'paid',
      recordType: 'payment',
      lastRevokedAt: '2026-12-19T01:00:00.000Z',
      lastRevocationReason: '曾撤销',
    });
    mockState[key][0] = {
      ...mockState[key][0],
      lastRevokedAt: '2026-12-19T01:00:00.000Z',
      lastRevokedBy: '管理员',
      lastRevocationReason: '误点了旧申请',
      revocationHistory: [{ paymentKey: 'pay-old', action: 'revoke-paid' }],
    };
    const count = await migrateLegacyRevivedPaymentRequests(owner);
    expect(count).toBe(1);
    expect(mockState[key][0].status).toBe('revoked');
    expect(mockState[key][0].revokeReason).toBe('误点了旧申请');
    expect(mockState[key][1].status).toBe('paid');
  });

  it('显式恢复后的申请不得被旧数据收口重新改回已撤销', async () => {
    await revokePendingPaymentRequest({ owner, requestKey, reason: '误申请', operator: '管理员' });
    await restoreRevokedPaymentRequest({ owner, requestKey, operator: '管理员' });
    // 恢复只清 revokedAt/理由，撤销审计字段仍在，正是收口判据的误伤面
    expect(mockState[key][0].status).toBe('approved');
    expect(mockState[key][0].lastRevokedAt).toBeTruthy();
    expect(await migrateLegacyRevivedPaymentRequests(owner)).toBe(0);
    expect(mockState[key][0].status).toBe('approved');
  });

  it('恢复之后再次撤销的申请仍按最新状态处理，不被旧的恢复记录兜住', async () => {
    await revokePendingPaymentRequest({ owner, requestKey, reason: '第一次撤销', operator: '管理员' });
    await restoreRevokedPaymentRequest({ owner, requestKey, operator: '管理员' });
    // 手工造一个“恢复在前、撤销在后”的行，模拟撤销→恢复→再撤销
    mockState[key][0] = {
      ...mockState[key][0],
      status: 'approved',
      lastRevokedAt: '2026-12-19T05:00:00.000Z',
      revocationHistory: [{ paymentKey: 'pay-again' }],
      restoredAt: '2026-12-19T03:00:00.000Z',
    };
    const count = await migrateLegacyRevivedPaymentRequests(owner);
    expect(count).toBe(1);
    expect(mockState[key][0].status).toBe('revoked');
  });
});
