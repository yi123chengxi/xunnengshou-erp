import {
  findReimbursementBankPayment,
  reconcilePaidReimbursementsFromBank,
  reimbursementPaymentSourceKey,
} from '../reimbursementPayment';

const record = {
  key: 'reim-100',
  amount: 122.5,
  status: 'approved',
  title: '采购鞋子的样品',
};

const account = {
  key: 'bank-1',
  name: '测试银行账户',
  bankName: '中国银行',
  branchName: '瑞安支行',
  transactions: [{
    sourceKey: reimbursementPaymentSourceKey(record.key),
    type: 'out',
    amount: 122.5,
    time: '2026-12-13 17:05:00',
    person: '出纳',
    remark: '报销支付-采购鞋子的样品',
    voided: false,
  }],
};

describe('reimbursementPayment 报销支付对账', () => {
  it('按来源键、支出方向与金额匹配银行流水', () => {
    expect(findReimbursementBankPayment(record, [account])?.transaction.person).toBe('出纳');
  });

  it('金额不一致、非支出或已作废时不补支付状态', () => {
    expect(findReimbursementBankPayment({ ...record, amount: 100 }, [account])).toBeNull();
    expect(findReimbursementBankPayment(record, [{
      ...account,
      transactions: [{ ...account.transactions[0], type: 'in' }],
    }])).toBeNull();
    expect(findReimbursementBankPayment(record, [{
      ...account,
      transactions: [{ ...account.transactions[0], voided: true }],
    }])).toBeNull();
  });

  it('同一报销来源出现多条有效流水时不自动判定', () => {
    expect(findReimbursementBankPayment(record, [
      account,
      { ...account, key: 'bank-2', name: '重复银行账户' },
    ])).toBeNull();
  });

  it('把已出银行流水但未落状态的报销单补成已支付', () => {
    const result = reconcilePaidReimbursementsFromBank(
      [record, { ...record, key: 'reim-paid', status: 'paid' }],
      [account],
      '2026-12-13T09:10:00.000Z',
    );
    expect(result.repaired).toBe(1);
    expect(result.upserts).toHaveLength(1);
    expect(result.upserts[0]).toMatchObject({
      key: 'reim-100',
      status: 'paid',
      payDate: '2026-12-13',
      payBankAccount: '测试银行账户',
      payOperator: '出纳',
    });
    expect(result.records.find(r => r.key === 'reim-paid')?.status).toBe('paid');
  });
});
