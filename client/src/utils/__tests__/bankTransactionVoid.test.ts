// 银行流水统一写入：同名账户必须按 key；行版本冲突后重读；来源键幂等；作废回滚余额。
import {
  applyBankTransactions, pushBankTransaction, repairDailyBankTransactions,
  voidBankTransaction, hasBankAccount,
} from '../accountingBridge';

const OWNER = 'lell';
const KEY = `pageData_finance_bank-account_${OWNER}`;
const REMARK = '日常记账-其他业务收入-其他收入（凭证PZ-20261205-004）';
let serverRows: any[];

const seed = () => {
  serverRows = [
    { key: 'bank-A', name: '瑞安市将登鞋业有限公司', bankAccountNo: '1203280109100000357', bankName: '中国工商银行', balance: 100000, transactions: [] },
    { key: 'bank-B', name: '瑞安市将登鞋业有限公司', bankAccountNo: '1203280109100170357', bankName: '中国工商银行', balance: 131240, transactions: [] },
  ];
  localStorage.setItem(KEY, JSON.stringify(serverRows));
};

const read = (): any[] => JSON.parse(localStorage.getItem(KEY) || '[]');

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('username', OWNER);
  localStorage.setItem('token', 'test-token');
  seed();
  (global as any).fetch = async (url: string, init?: any) => {
    const text = String(url);
    if (text.includes('/records/snapshot')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: serverRows,
            total: serverRows.length,
            updatedAt: 1000,
            hasMore: false,
            sortOrders: { 'bank-A': 0, 'bank-B': 1 },
            recordVersions: { 'bank-A': 100, 'bank-B': 200 },
          },
        }),
      } as any;
    }
    if (text.includes('/records/sync') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const versions: Record<string, number> = {};
      (body.upserts || []).forEach((row: any) => {
        const index = serverRows.findIndex(item => item.key === row.key);
        if (index >= 0) serverRows[index] = row;
        versions[row.key] = 300;
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            written: (body.upserts || []).length,
            deleted: 0,
            rejected: [],
            updatedAt: 300,
            total: serverRows.length,
            recordVersions: versions,
          },
        }),
      } as any;
    }
    return { ok: false, status: 404, json: async () => ({}) } as any;
  };
});

afterEach(() => localStorage.clear());

describe('pushBankTransaction', () => {
  it('有 key 时按 key 落账，不受同名账户排在前面影响', async () => {
    expect(await pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'lell', undefined, 'bank-B')).toBe(true);
    const bas = read();
    expect(bas[0].transactions).toHaveLength(0);
    expect(bas[1].transactions).toHaveLength(1);
    expect(bas[1].balance).toBe(134673);
  });

  it('无 key 且存在同名账户时拒绝猜测', async () => {
    expect(await pushBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 100, REMARK)).toBe(false);
    expect(read().every((b: any) => b.transactions.length === 0)).toBe(true);
  });

  it('同一来源键重复提交只保留一条流水', async () => {
    expect(await pushBankTransaction(OWNER, '', 'in', 100, REMARK, 'lell', undefined, 'bank-B', 'source-1')).toBe(true);
    expect(await pushBankTransaction(OWNER, '', 'in', 100, REMARK, 'lell', undefined, 'bank-B', 'source-1')).toBe(true);
    expect(read()[1].transactions).toHaveLength(1);
    expect(read()[1].balance).toBe(131340);
  });

  it('其他浏览器先写入导致 409 时，重读最新账户后再追加，不覆盖并发流水', async () => {
    const baseFetch = (global as any).fetch;
    let conflicted = false;
    (global as any).fetch = async (url: string, init?: any) => {
      if (!conflicted && String(url).includes('/records/sync') && init?.method === 'POST') {
        conflicted = true;
        serverRows[0].transactions.push({
          key: 'txn-concurrent',
          time: '2026-12-07 12:00:00',
          type: 'in',
          amount: 50,
          balanceAfter: 100050,
          remark: '并发流水',
        });
        serverRows[0].balance = 100050;
        return { ok: false, status: 409, json: async () => ({ message: 'record conflict' }) } as any;
      }
      return baseFetch(url, init);
    };

    expect(await pushBankTransaction(OWNER, '', 'in', 100, REMARK, 'lell', undefined, 'bank-B', 'concurrent-source')).toBe(true);
    const bas = read();
    expect(bas[0].transactions.some((txn: any) => txn.key === 'txn-concurrent')).toBe(true);
    expect(bas[1].transactions.some((txn: any) => txn.sourceKey === 'concurrent-source')).toBe(true);
    expect(bas[0].balance).toBe(100050);
    expect(bas[1].balance).toBe(131340);
  });

  it('编辑业务时同一事务先作废旧流水，再写入新账户和新方向', async () => {
    await pushBankTransaction(OWNER, '', 'in', 100, REMARK, 'lell', undefined, 'bank-B', 'daily-edit-1:in');
    const result = await applyBankTransactions(OWNER, [{
      accountName: '',
      accountKey: 'bank-A',
      type: 'out',
      amount: 120,
      remark: REMARK,
      person: 'lell',
      sourceKey: 'daily-edit-1:out',
    }], { replaceSourceKeys: ['daily-edit-1:in', 'daily-edit-1:out'] });
    expect(result.ok).toBe(true);
    const bas = read();
    expect(bas[1].transactions[0].voided).toBe(true);
    expect(bas[1].balance).toBe(131240);
    expect(bas[0].transactions).toHaveLength(1);
    expect(bas[0].transactions[0].type).toBe('out');
    expect(bas[0].balance).toBe(99880);
  });

  it('编辑历史记录时可按旧备注/金额定位无来源键流水并替换', async () => {
    await pushBankTransaction(OWNER, '', 'in', 100, REMARK, 'lell', undefined, 'bank-B');
    const result = await applyBankTransactions(OWNER, [{
      accountName: '',
      accountKey: 'bank-B',
      type: 'in',
      amount: 150,
      remark: REMARK,
      person: 'lell',
      sourceKey: 'daily-legacy-edit:in',
    }], {
      replaceSourceKeys: ['daily-legacy-edit:in'],
      replaceLegacy: [{
        accountKey: 'bank-B',
        type: 'in',
        amount: 100,
        remark: REMARK,
      }],
    });
    expect(result.ok).toBe(true);
    const txns = read()[1].transactions;
    expect(txns).toHaveLength(2);
    expect(txns[0].voided).toBe(true);
    expect(txns[1].amount).toBe(150);
    expect(txns[1].sourceKey).toBe('daily-legacy-edit:in');
    expect(read()[1].balance).toBe(131390);
  });

  it('金额为 0 或账户不存在时不写入', async () => {
    expect(await pushBankTransaction(OWNER, '', 'in', 0, REMARK, undefined, undefined, 'bank-B')).toBe(false);
    expect(await pushBankTransaction(OWNER, '不存在的公司', 'in', 10, REMARK)).toBe(false);
    expect(read().every((b: any) => b.transactions.length === 0)).toBe(true);
  });
});

describe('voidBankTransaction', () => {
  it('作废传 key：保留流水行并打标记，同时回滚余额', async () => {
    await pushBankTransaction(OWNER, '', 'in', 3433, REMARK, 'lell', undefined, 'bank-B', 'void-source-1');
    expect(await voidBankTransaction(OWNER, '', 'in', 3433, REMARK, 'bank-B', 'void-source-1')).toBe(true);
    const bas = read();
    expect(bas[1].transactions).toHaveLength(1);
    expect(bas[1].transactions[0].voided).toBe(true);
    expect(bas[1].transactions[0].voidedAt).toBeTruthy();
    expect(bas[1].balance).toBe(131240);
    expect(bas[0].balance).toBe(100000);
  });

  it('历史记录没存 key：扫描同名账户，只标记真正含该流水的账户', async () => {
    await pushBankTransaction(OWNER, '', 'in', 3433, REMARK, 'lell', undefined, 'bank-B');
    expect(await voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK)).toBe(true);
    const bas = read();
    expect(bas[0].transactions).toHaveLength(0);
    expect(bas[1].transactions[0].voided).toBe(true);
    expect(bas[1].balance).toBe(131240);
  });

  it('重复作废返回 false，且不会二次回滚余额', async () => {
    await pushBankTransaction(OWNER, '', 'in', 3433, REMARK, 'lell', undefined, 'bank-B', 'void-source-2');
    expect(await voidBankTransaction(OWNER, '', 'in', 3433, REMARK, 'bank-B', 'void-source-2')).toBe(true);
    expect(await voidBankTransaction(OWNER, '', 'in', 3433, REMARK, 'bank-B', 'void-source-2')).toBe(false);
    expect(read()[1].balance).toBe(131240);
  });

  it('流水不存在时不误改余额', async () => {
    expect(await voidBankTransaction(OWNER, '瑞安市将登鞋业有限公司', 'in', 3433, REMARK, 'bank-B')).toBe(false);
    expect(read().map((b: any) => b.balance)).toEqual([100000, 131240]);
  });
});

describe('hasBankAccount', () => {
  it('区分非银行账户与存在账户', () => {
    expect(hasBankAccount(OWNER, '瑞安市将登鞋业有限公司', 'bank-B')).toBe(true);
    expect(hasBankAccount(OWNER, '支付宝（个人）', undefined)).toBe(false);
  });
});

describe('repairDailyBankTransactions', () => {
  it('唯一旧流水只认领来源键；真正缺失的补记；同日同额多笔不猜测', async () => {
    serverRows[1].transactions = [{
      key: 'legacy-1', time: '2026-12-07 09:00:00', type: 'in', amount: 100,
      balanceAfter: 131340, remark: '旧版日常记账', voided: false,
    }];
    serverRows[1].balance = 131340;
    serverRows[0].transactions = [
      { key: 'amb-1', time: '2026-12-07 10:00:00', type: 'out', amount: 50, remark: 'A' },
      { key: 'amb-2', time: '2026-12-07 11:00:00', type: 'out', amount: 50, remark: 'B' },
    ];

    const result = await repairDailyBankTransactions(OWNER, [
      { key: 'book-1', bookDate: '2026-12-07', bookType: '收入', amount: 100, recvAccountKey: 'bank-B', recvAccount: '瑞安市将登鞋业有限公司', category: '收入' },
      { key: 'book-2', bookDate: '2026-12-07', bookType: '收入', amount: 200, recvAccountKey: 'bank-B', recvAccount: '瑞安市将登鞋业有限公司', category: '收入' },
      { key: 'book-3', bookDate: '2026-12-07', bookType: '支出', amount: 50, payAccountKey: 'bank-A', payAccount: '瑞安市将登鞋业有限公司', category: '支出' },
    ]);

    expect(result.ok).toBe(true);
    expect(result.added).toBe(1);
    expect(result.adopted).toBe(1);
    expect(result.ambiguous).toBe(1);
    expect(read()[1].transactions.find((txn: any) => txn.key === 'legacy-1')?.sourceKey).toBe('daily:book-1:in');
    expect(read()[1].transactions.some((txn: any) => txn.sourceKey === 'daily:book-2:in')).toBe(true);
    expect(read()[1].balance).toBe(131540);
    expect(read()[0].balance).toBe(100000);
  });
});
