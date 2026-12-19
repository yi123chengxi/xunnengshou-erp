const mockState: Record<string, any[]> = {};
let mockHydrateGenericRecord: any;
let mockMutateGenericRecordsAtomic: any;
let mockVoidBankTransactions: any;
let mockWriteAutoEntries: any;
let mockRefreshCustomerReceived: any;

jest.mock('../genericRecordApi', () => ({
  hydrateGenericRecord: (...args: any[]) => mockHydrateGenericRecord(...args),
  mutateGenericRecordsAtomic: (...args: any[]) => mockMutateGenericRecordsAtomic(...args),
}));
jest.mock('../accountingBridge', () => ({
  voidBankTransactions: (...args: any[]) => mockVoidBankTransactions(...args),
  writeAutoEntries: (...args: any[]) => mockWriteAutoEntries(...args),
}));
jest.mock('../paySummary', () => ({
  refreshCustomerReceived: (...args: any[]) => mockRefreshCustomerReceived(...args),
}));

import { revokeCustomerReceipt } from '../customerReceiptRevoke';

/**
 * naive 本地时间串（页面上的收款时间）与带 Z 的 ISO 瞬时只在同一时区才等价：
 * 直接把 UTC+8 换算出的字面瞬时写死，在 UTC 的 CI runner 上会差整 8 小时而超出时间窗，
 * 因此成对的时间必须按「同一本地时刻」派生，保证用例与运行时区无关。
 */
const isoAtLocal = (local: string): string => new Date(local.replace(' ', 'T')).toISOString();

describe('revokeCustomerReceipt 撤销已收货款联动', () => {
  const owner = 'supplier01';
  const receiptKey = 'RC-1';
  const requestKey = 'recvreq-1';

  beforeEach(() => {
    Object.keys(mockState).forEach(key => delete mockState[key]);
    localStorage.clear();
    mockHydrateGenericRecord = jest.fn(async (key: string) => ({
      list: JSON.parse(JSON.stringify(mockState[key] || [])),
      total: (mockState[key] || []).length,
      updatedAt: 1,
      hasMore: false,
      sortOrders: {},
      recordVersions: {},
      deletes: [],
    }));
    mockMutateGenericRecordsAtomic = jest.fn(async (key: string, mutate: any) => {
      const result = mutate(JSON.parse(JSON.stringify(mockState[key] || [])));
      if (result.changed) mockState[key] = result.rows;
      return { ok: true, changed: result.changed, result: result.result };
    });
    mockVoidBankTransactions = jest.fn(async () => ({ ok: true, voided: 1 }));
    mockWriteAutoEntries = jest.fn(() => 'PZ-TEST');
    mockRefreshCustomerReceived = jest.fn();

    mockState[`customerReceipts_${owner}`] = [{
      key: receiptKey,
      receiptNo: 'SK-20261219-001',
      customerId: 'cust-1',
      customerName: '测试客户',
      amount: 12222,
      account: '基本户',
      date: '2026-12-19 14:17:08',
      createdAt: isoAtLocal('2026-12-19 14:17:08'),
      paymentRequestKey: requestKey,
      bankTxnSourceKey: `receipt-confirm:${requestKey}`,
      dailyBookKey: `bk-receipt-${requestKey}`,
      autoEntrySourceKey: `receipt-confirm-${requestKey}`,
      voided: false,
    }];
    mockState[`payment_requests_${owner}`] = [{
      key: requestKey,
      requestNo: 'SK20261219001',
      recordType: 'receipt',
      status: 'confirmed',
      payerName: '测试客户',
      customerId: 'cust-1',
      amount: 12222,
      confirmedAt: isoAtLocal('2026-12-19 14:17:08'),
      linkedBookKey: `bk-receipt-${requestKey}`,
      bankTxnSourceKey: `receipt-confirm:${requestKey}`,
      autoEntrySourceKey: `receipt-confirm-${requestKey}`,
    }];
    mockState[`pageData_finance_bank-account_${owner}`] = [{
      key: 'bank-1',
      name: '基本户',
      balance: 100000,
      transactions: [{
        sourceKey: `receipt-confirm:${requestKey}`,
        type: 'in',
        amount: 12222,
        time: '2026-12-19 14:17:08',
        remark: '客户收款确认 — 测试客户（SK20261219001）',
        voided: false,
      }],
    }];
    mockState[`daily_bookkeeping_${owner}`] = [{
      key: `bk-receipt-${requestKey}`,
      bookType: '收入',
      amount: 12222,
      counterparty: '测试客户',
      recvAccountKey: 'bank-1',
      bankTxnSourceKey: `receipt-confirm:${requestKey}`,
      bookDate: '2026-12-19',
      isVoided: false,
    }];
    mockState[`general_ledger_entries_${owner}`] = [
      { autoSourceKey: `receipt-confirm-${requestKey}`, debitAmount: 12222, creditAmount: 0, subjectName: '银行存款' },
      { autoSourceKey: `receipt-confirm-${requestKey}`, debitAmount: 0, creditAmount: 12222, subjectName: '应收账款' },
    ];
  });

  it('管理员撤销后银行流水、日常记账、收款台账、会计分录和收款确认一起回退', async () => {
    const res = await revokeCustomerReceipt({
      owner,
      receiptKey,
      reason: '误确认到账',
      operator: '管理员',
    });
    expect(res.ok).toBe(true);
    expect(mockVoidBankTransactions.mock.calls[0]).toEqual([owner, { sourceKey: `receipt-confirm:${requestKey}` }]);
    expect(mockState[`daily_bookkeeping_${owner}`][0].isVoided).toBe(true);
    expect(mockState[`customerReceipts_${owner}`][0].voided).toBe(true);
    expect(mockState[`customerReceipts_${owner}`][0].voidReason).toBe('误确认到账');
    expect(mockState[`payment_requests_${owner}`][0].status).toBe('pending_confirm');
    expect(mockState[`payment_requests_${owner}`][0].confirmedAt).toBe('');
    const autoCall = mockWriteAutoEntries.mock.calls[0];
    expect(autoCall[0]).toBe(owner);
    expect(autoCall[1].sourceKey).toBe(`revoke-customer-receipt-${receiptKey}`);
    expect(autoCall[1].reversesAutoSourceKey).toBe(`receipt-confirm-${requestKey}`);
    expect(autoCall[1].debitSubject).toBe('应收账款');
    expect(autoCall[1].creditSubject).toBe('银行存款');
    expect(mockRefreshCustomerReceived.mock.calls[0][1]).toEqual(['测试客户']);
  });

  it('旧台账没有申请/流水键时可按客户、金额、时间唯一关联并撤销', async () => {
    mockState[`payment_requests_${owner}`][0] = {
      ...mockState[`payment_requests_${owner}`][0],
      key: 'recvreq-old',
      requestNo: 'SK-OLD',
      confirmedAt: isoAtLocal('2026-12-19 14:17:08'),
    };
    mockState[`customerReceipts_${owner}`][0] = {
      ...mockState[`customerReceipts_${owner}`][0],
      key: 'RC-legacy',
      paymentRequestKey: '',
      bankTxnSourceKey: '',
      dailyBookKey: '',
      autoEntrySourceKey: '',
      account: '基本户',
    };
    mockState[`pageData_finance_bank-account_${owner}`][0].transactions[0] = {
      type: 'in',
      amount: 12222,
      time: '2026-12-19 14:17:08',
      remark: '客户收款确认 — 测试客户（SK-OLD）',
      voided: false,
    };
    const res = await revokeCustomerReceipt({ owner, receiptKey: 'RC-legacy', operator: '管理员' });
    expect(res.ok).toBe(true);
    expect(mockState[`customerReceipts_${owner}`][0].voided).toBe(true);
    expect(mockState[`payment_requests_${owner}`][0].status).toBe('pending_confirm');
  });

  it('子账号直接调用也会被拒绝并提示联系管理员', async () => {
    localStorage.setItem('isSubAccount', 'true');
    const res = await revokeCustomerReceipt({ owner, receiptKey });
    expect(res.ok).toBe(false);
    expect(res.msg).toBe('请联系管理员撤销');
    expect(mockHydrateGenericRecord).not.toHaveBeenCalled();
  });

  it('订单分期收款带订单联动时不自动撤销，且不改任何账目', async () => {
    mockState[`customerReceipts_${owner}`][0] = {
      ...mockState[`customerReceipts_${owner}`][0],
      key: 'cr-payrec-1',
      source: 'order-installment',
      orderId: 'SO-1',
      paymentRequestKey: '',
    };
    mockState[`payment_requests_${owner}`] = [];
    const res = await revokeCustomerReceipt({ owner, receiptKey: 'cr-payrec-1', operator: '管理员' });
    expect(res.ok).toBe(false);
    expect(String(res.msg)).toContain('订单分期');
    expect(mockVoidBankTransactions).not.toHaveBeenCalled();
    expect(mockState[`customerReceipts_${owner}`][0].voided).toBe(false);
  });
});
