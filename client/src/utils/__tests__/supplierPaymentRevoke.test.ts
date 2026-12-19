const mockState: Record<string, any[]> = {};
let mockHydrateGenericRecord: any;
let mockMutateGenericRecordsAtomic: any;
let mockVoidBankTransactions: any;
let mockWriteAutoEntries: any;
let mockRefreshSupplierPaid: any;
let mockLoadSupplierReceiptInbox: any;
let mockMarkReceiptInboxHandled: any;
let mockResolveSupplierAccount: any;

jest.mock('../genericRecordApi', () => ({
  hydrateGenericRecord: (...args: any[]) => mockHydrateGenericRecord(...args),
  mutateGenericRecordsAtomic: (...args: any[]) => mockMutateGenericRecordsAtomic(...args),
}));
jest.mock('../accountingBridge', () => ({
  voidBankTransactions: (...args: any[]) => mockVoidBankTransactions(...args),
  writeAutoEntries: (...args: any[]) => mockWriteAutoEntries(...args),
}));
jest.mock('../paySummary', () => ({
  refreshSupplierPaid: (...args: any[]) => mockRefreshSupplierPaid(...args),
}));
jest.mock('../supplierReceiptInbox', () => ({
  loadSupplierReceiptInbox: (...args: any[]) => mockLoadSupplierReceiptInbox(...args),
  markReceiptInboxHandled: (...args: any[]) => mockMarkReceiptInboxHandled(...args),
  resolveSupplierAccount: (...args: any[]) => mockResolveSupplierAccount(...args),
}));

import { revokeSupplierPayment } from '../supplierPaymentRevoke';

describe('revokeSupplierPayment 撤销支付联动', () => {
  const owner = 'buyer01';
  const paymentKey = 'pay-1';
  const requestKey = 'payreq-1';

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
    mockRefreshSupplierPaid = jest.fn();
    mockLoadSupplierReceiptInbox = jest.fn(async () => []);
    mockMarkReceiptInboxHandled = jest.fn(async () => true);
    mockResolveSupplierAccount = jest.fn(() => 'supplier01');

    mockState[`supplier_payments_${owner}`] = [{
      key: paymentKey,
      supplierName: '正一',
      supplierUsername: 'supplier01',
      amount: 500000,
      amountCents: 50000000,
      bankAccount: '踏风者账户',
      bankAccountKey: 'bank-1',
      payDate: '2026-12-18 17:42:38',
      createdAt: '2026-12-18T09:42:38.000Z',
    }];
    mockState[`pageData_finance_bank-account_${owner}`] = [{
      key: 'bank-1',
      name: '踏风者账户',
      balance: 98938.14,
      transactions: [{
        sourceKey: `payment-request:${requestKey}`,
        type: 'out',
        amount: 500000,
        time: '2026-12-18 17:42:38',
        remark: '付货款 — 正一',
        voided: false,
      }],
    }];
    mockState[`daily_bookkeeping_${owner}`] = [{
      key: `bk-pay-${requestKey}`,
      amount: 500000,
      counterparty: '正一',
      payAccountKey: 'bank-1',
      linkedPaymentRequestKey: requestKey,
      bankTxnSourceKey: `payment-request:${requestKey}`,
      createdAt: '2026-12-18T09:42:39.000Z',
      isVoided: false,
    }];
    mockState[`payment_requests_${owner}`] = [{
      key: requestKey,
      requestNo: 'FK-TEST-001',
      status: 'paid',
      amount: 500000,
      payer: '林法燕',
      paidAt: '2026/12/18 17:42:39',
      payAccount: '踏风者账户',
      linkedBookKey: `bk-pay-${requestKey}`,
    }];
  });

  it('管理员撤销后银行流水、日常记账、付款台账和付款申请一起回退', async () => {
    mockLoadSupplierReceiptInbox.mockResolvedValue([{
      key: `pin-${owner}-${requestKey}`,
      paymentKey: requestKey,
      purchaserUsername: owner,
      supplierName: '正一',
      amount: 500000,
      handled: false,
      handledMode: '',
    }]);
    const res = await revokeSupplierPayment({
      owner,
      paymentKey,
      reason: '误选了旧申请',
      operator: '管理员',
    });
    expect(res.ok).toBe(true);
    expect(mockVoidBankTransactions.mock.calls[0]).toEqual([owner, { sourceKey: `payment-request:${requestKey}` }]);
    expect(mockState[`daily_bookkeeping_${owner}`][0].isVoided).toBe(true);
    expect(mockState[`supplier_payments_${owner}`][0].voided).toBe(true);
    expect(mockState[`supplier_payments_${owner}`][0].voidReason).toBe('误选了旧申请');
    expect(mockState[`payment_requests_${owner}`][0].status).toBe('revoked');
    expect(mockState[`payment_requests_${owner}`][0].revokeReason).toBe('误选了旧申请');
    expect(mockState[`payment_requests_${owner}`][0].revocationHistory[0].action).toBe('revoke-paid');
    expect(mockState[`payment_requests_${owner}`][0].paidAt).toBe('');
    expect(mockMarkReceiptInboxHandled.mock.calls[0]).toEqual([
      'supplier01',
      [`pin-${owner}-${requestKey}`],
      'revoke',
      '管理员',
    ]);
    expect(mockRefreshSupplierPaid.mock.calls[0]).toEqual([owner, ['正一']]);
  });

  it('供应商已登记为已收款时，拒绝自动撤销且不改任何账目', async () => {
    mockLoadSupplierReceiptInbox.mockResolvedValue([{
      key: `pin-${owner}-${requestKey}`,
      paymentKey: requestKey,
      purchaserUsername: owner,
      supplierName: '正一',
      amount: 500000,
      handled: true,
      handledMode: 'fill',
    }]);
    const res = await revokeSupplierPayment({ owner, paymentKey, operator: '管理员' });
    expect(res.ok).toBe(false);
    expect(String(res.msg)).toContain('供应商已登记');
    expect(mockVoidBankTransactions).not.toHaveBeenCalled();
    expect(mockState[`supplier_payments_${owner}`][0].voided).toBeUndefined();
    expect(mockState[`payment_requests_${owner}`][0].status).toBe('paid');
  });

  it('子账号即使直接调用撤销函数也会被拒绝', async () => {
    localStorage.setItem('isSubAccount', 'true');
    const res = await revokeSupplierPayment({ owner, paymentKey });
    expect(res.ok).toBe(false);
    expect(String(res.msg)).toBe('请联系管理员撤销');
    expect(mockHydrateGenericRecord).not.toHaveBeenCalled();
  });
});
