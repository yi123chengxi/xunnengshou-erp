// 银行账户明细联动单测：同户名多账户时定位必须以唯一键为准，作废是“保留行打标记”而不是删行
import { pushBankTransaction, voidBankTransaction, hasBankAccount } from '../accountingBridge';

const OWNER = 'lell';
const KEY = `pageData_finance_bank-account_${OWNER}`;

/** 同一公司名下两个银行账户（户名完全相同，账号/类型不同）——生产环境常态 */
const seed = () => {
  localStorage.setItem(KEY, JSON.stringify([
    { key: 'bank-A', name: '瑞安市将登鞋业有限公司', bankAccountNo: '1203280109100000357', bankName: '中国工商银行', balance: 100000, transactions: [] },
    { key: 'bank-B', name: '瑞安市将登鞋业有限公司', bankAccountNo: '1203280109100170357', bankName: '中国工商银行', balance: 131240, transactions: [] },
  ]));
};
const read = (): any[] => JSON.parse(localStorage.getItem(KEY) || '[]');
const REMARK = '日常记账-其他业务收入-其他收入（凭证PZ-20261205-004）';

beforeEach(seed);

describe('pushBankTransaction', () => {
  it('有 key 时按 key 落账，不受同名账户排在前面影响', () => {
    expect(pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B')).toBe(true);
    const bas = read();
    expect(bas[0].transactions).toHaveLength(0);
    expect(bas[1].transactions).toHaveLength(1);
    expect(bas[1].balance).toBe(134673);
  });

  it('无 key 时按户名兜底命中第一个账户', () => {
    expect(pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 100, REMARK)).toBe(true);
    expect(read()[0].transactions).toHaveLength(1);
  });

  it('金额为 0 或账户不存在时不写入', () => {
    expect(pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 0, REMARK, undefined, undefined, 'bank-B')).toBe(false);
    expect(pushBankTransaction(OWNER, '不存在的公司', 'in', 10, REMARK)).toBe(false);
    expect(read().every((b: any) => b.transactions.length === 0)).toBe(true);
  });
});

describe('voidBankTransaction', () => {
  it('作废传 key：保留流水行并打标记，同时回滚余额', () => {
    pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B')).toBe(true);
    const bas = read();
    expect(bas[1].transactions).toHaveLength(1);
    expect(bas[1].transactions[0].voided).toBe(true);
    expect(bas[1].transactions[0].voidedAt).toBeTruthy();
    expect(bas[1].balance).toBe(131240);
    expect(bas[0].balance).toBe(100000);
  });

  it('历史记录没存 key：按户名扫描同名账户，仍标记真正含该流水的账户', () => {
    pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK)).toBe(true);
    const bas = read();
    expect(bas[0].transactions).toHaveLength(0);
    expect(bas[1].transactions[0].voided).toBe(true);
    expect(bas[1].balance).toBe(131240);
  });

  it('重复作废返回 false，且不会二次回滚余额', () => {
    pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B')).toBe(true);
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B')).toBe(false);
    expect(read()[1].balance).toBe(131240);
  });

  it('流水不存在（本就没写进去）时返回 false 且不动余额', () => {
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B')).toBe(false);
    expect(read().map((b: any) => b.balance)).toEqual([100000, 131240]);
  });

  it('方向或金额不匹配时不误标已作废', () => {
    pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'out', 3433, REMARK, 'bank-B')).toBe(false);
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3434, REMARK, 'bank-B')).toBe(false);
    const txns = read()[1].transactions;
    expect(txns).toHaveLength(1);
    expect(txns[0].voided).toBeFalsy();
  });

  it('只标最近一条未作废流水，同备注的历史作废行不受影响', () => {
    pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B');
    pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    expect(voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B')).toBe(true);
    const txns = read()[1].transactions;
    expect(txns).toHaveLength(2);
    expect(txns.every((t: any) => t.voided)).toBe(true);
    expect(read()[1].balance).toBe(131240);
  });
});

describe('hasBankAccount', () => {
  it('区分“非银行账户”与“回滚失败”，本人垫付的支付宝账户不算命中', () => {
    expect(hasBankAccount(OWNER, '瑞安市将登鞋业有限公司', 'bank-B')).toBe(true);
    expect(hasBankAccount(OWNER, '支付宝（个人）', undefined)).toBe(false);
  });
});
