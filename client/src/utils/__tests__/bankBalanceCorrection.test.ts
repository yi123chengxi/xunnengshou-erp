// 银行账户余额纠正：手改余额必须同步落一笔差额明细，且与统一原子通道共用行版本提交。
import { correctBankBalance, pushBankTransaction, buildBalanceCorrectionTxn, auditBankBalances } from '../accountingBridge';

const OWNER = 'lell';
const KEY = `pageData_finance_bank-account_${OWNER}`;
let serverRows: any[];

const seed = () => {
  serverRows = [
    { key: 'bank-A', name: '瑞安市将登鞋业有限公司', bankAccountNo: '1203280109100000357', balance: 1, transactions: [] },
    { key: 'bank-B', name: '瑞安市将登鞋业有限公司', bankAccountNo: '1203280109100170357', balance: 5, transactions: [] },
  ];
  localStorage.setItem(KEY, JSON.stringify(serverRows));
};

const read = (): any[] => JSON.parse(localStorage.getItem(KEY) || '[]');
const account = (key: string): any => read().find((row: any) => row.key === key);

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

describe('correctBankBalance', () => {
  it('调增余额记一笔收入明细，余额与交易后余额同时落到目标值', async () => {
    const res = await correctBankBalance(OWNER, 'bank-A', 2, { person: '林法燕', sourceKey: 'balance-fix:bank-A:1' });
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(true);
    expect(res.delta).toBe(1);
    const acc = account('bank-A');
    expect(acc.balance).toBe(2);
    expect(acc.transactions).toHaveLength(1);
    expect(acc.transactions[0]).toMatchObject({
      type: 'in', amount: 1, balanceAfter: 2, voided: false,
      sourceKey: 'balance-fix:bank-A:1', person: '林法燕',
    });
    expect(acc.transactions[0].remark).toContain('纠正余额');
    expect(acc.transactions[0].remark).toContain('¥1.00 调整为 ¥2.00');
  });

  it('调减余额记一笔支出明细', async () => {
    const res = await correctBankBalance(OWNER, 'bank-B', 2, { sourceKey: 'balance-fix:bank-B:2' });
    expect(res.delta).toBe(-3);
    const txn = account('bank-B').transactions[0];
    expect(txn.type).toBe('out');
    expect(txn.amount).toBe(3);
    expect(txn.balanceAfter).toBe(2);
  });

  it('目标值与当前余额一致时不产生明细', async () => {
    const res = await correctBankBalance(OWNER, 'bank-A', 1, { sourceKey: 'balance-fix:bank-A:3' });
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(false);
    expect(account('bank-A').transactions).toHaveLength(0);
  });

  it('同一纠正重复提交只保留一条明细', async () => {
    await correctBankBalance(OWNER, 'bank-A', 2, { sourceKey: 'balance-fix:bank-A:4' });
    const again = await correctBankBalance(OWNER, 'bank-A', 2, { sourceKey: 'balance-fix:bank-A:4' });
    expect(again.ok).toBe(true);
    expect(account('bank-A').transactions).toHaveLength(1);
    expect(account('bank-A').balance).toBe(2);
  });

  it('同名多账户按唯一键命中正确账户', async () => {
    await correctBankBalance(OWNER, 'bank-B', 8, { accountName: '瑞安市将登鞋业有限公司', sourceKey: 'balance-fix:bank-B:5' });
    expect(account('bank-A').transactions).toHaveLength(0);
    expect(account('bank-A').balance).toBe(1);
    expect(account('bank-B').balance).toBe(8);
  });

  it('差额按服务端最新余额计算，不覆盖并发写入的流水', async () => {
    await pushBankTransaction(OWNER, '', 'in', 4, '日常记账', 'lell', undefined, 'bank-A', 'daily:x:in');
    // 服务端余额已变为 5，用户界面上看到的仍是旧值 1，改成 2 时补的是 -3 而不是 -1
    const res = await correctBankBalance(OWNER, 'bank-A', 2, { sourceKey: 'balance-fix:bank-A:6' });
    expect(res.delta).toBe(-3);
    const txns = account('bank-A').transactions;
    expect(txns).toHaveLength(2);
    expect(txns[0].sourceKey).toBe('daily:x:in');
    expect(txns[1].type).toBe('out');
    expect(account('bank-A').balance).toBe(2);
  });

  it('账户不存在时返回失败且不改动其他账户', async () => {
    const res = await correctBankBalance(OWNER, 'bank-X', 100, { sourceKey: 'balance-fix:bank-X:7' });
    expect(res.ok).toBe(false);
    expect(read().map((row: any) => row.transactions.length)).toEqual([0, 0]);
  });
});

describe('buildBalanceCorrectionTxn', () => {
  it('本地兜底通道与原子通道产出同一结构的明细', () => {
    const txn = buildBalanceCorrectionTxn(1, 2, { sourceKey: 'balance-fix:bank-A:8', person: '林法燕' });
    expect(txn).toMatchObject({ type: 'in', amount: 1, balanceAfter: 2, voided: false, isBalanceCorrection: true });
    expect(txn.time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(buildBalanceCorrectionTxn(2, 2, { sourceKey: 'balance-fix:bank-A:9' })).toBeNull();
    expect(buildBalanceCorrectionTxn(1, 2, { sourceKey: '' })).toBeNull();
  });
});

describe('auditBankBalances', () => {
  const acc = (balance: number, transactions: any[], extra: Record<string, any> = {}) => ({
    key: 'bank-A', name: '测试账户', bankName: '工商银行', balance, transactions, ...extra,
  });

  it('账面余额与明细累计一致时判为 ok', () => {
    const rows = auditBankBalances([acc(8, [
      { type: 'in', amount: 10, balanceAfter: 10 },
      { type: 'out', amount: 2, balanceAfter: 8 },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'ok', balance: 8, expected: 8, diff: 0, chainBreaks: 0, txnCount: 2 });
  });

  it('账面多于明细时给出差额与应有余额', () => {
    const rows = auditBankBalances([acc(10, [
      { type: 'in', amount: 8, balanceAfter: 8 },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'diff', expected: 8, diff: 2 });
  });

  it('没有未作废明细的账户不判差异（账面余额即期初值）', () => {
    const rows = auditBankBalances([acc(1000, [])]);
    expect(rows[0].status).toBe('unknown');
    expect(rows[0].expected).toBeNull();
    expect(rows[0].reason).toContain('期初值');
  });

  it('明细缺少「交易后余额」时不强行重算', () => {
    const rows = auditBankBalances([acc(6, [
      { type: 'in', amount: 6 },
      { type: 'out', amount: 1 },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'unknown', expected: null });
  });

  it('以带交易后余额的明细逐笔递推，覆盖更早的未知期初', () => {
    const rows = auditBankBalances([acc(7, [
      { type: 'in', amount: 5 },                     // 无 balanceAfter，含未知期初
      { type: 'in', amount: 3, balanceAfter: 8 },
      { type: 'out', amount: 1, balanceAfter: 7 },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'ok', expected: 7, diff: 0 });
  });

  it('补录日期更早的流水不误判为断点（链式重算走写入顺序）', () => {
    const rows = auditBankBalances([acc(12, [
      { type: 'in', amount: 10, balanceAfter: 10, time: '2026-03-05 10:00:00' },
      { type: 'in', amount: 2, balanceAfter: 12, time: '2026-01-02 09:00:00' },  // 补录，时间在前、数组在后
    ])]);
    expect(rows[0]).toMatchObject({ status: 'ok', expected: 12, chainBreaks: 0 });
  });

  it('明细行自身的交易后余额与上一笔累计不符时计入断点（以读数为应有余额）', () => {
    const rows = auditBankBalances([acc(8, [
      { type: 'in', amount: 10, balanceAfter: 10 },
      { type: 'out', amount: 2, balanceAfter: 7 },  // 累计应为 8，明细读数记的是 7
    ])]);
    expect(rows[0]).toMatchObject({ status: 'diff', expected: 7, diff: 1, chainBreaks: 1 });
    expect(rows[0].reason).toContain('不符');
  });

  it('最后一笔没有读数时从上一个读数按金额累计', () => {
    const rows = auditBankBalances([acc(5, [
      { type: 'in', amount: 10, balanceAfter: 10 },
      { type: 'out', amount: 3 },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'diff', expected: 7, diff: -2, chainBreaks: 0 });
  });

  it('已作废明细不参与重算', () => {
    const rows = auditBankBalances([acc(10, [
      { type: 'in', amount: 10, balanceAfter: 10 },
      { type: 'out', amount: 4, balanceAfter: 6, voided: true },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'ok', expected: 10, txnCount: 1, voidedCount: 1 });
  });

  it('兼容中文收支类型写法', () => {
    const rows = auditBankBalances([acc(4, [
      { type: '收入', amount: 10, balanceAfter: 10 },
      { type: '支出', amount: 6, balanceAfter: 4 },
    ])]);
    expect(rows[0]).toMatchObject({ status: 'ok', expected: 4, diff: 0 });
  });

  it('体检出的差异按明细纠正后再体检即一致（追加一笔纠正明细）', async () => {
    serverRows = [acc(10, [{ key: 't1', type: 'in', amount: 8, balanceAfter: 8 }])];
    localStorage.setItem(KEY, JSON.stringify(serverRows));
    const before = auditBankBalances(serverRows)[0];
    expect(before).toMatchObject({ status: 'diff', expected: 8, diff: 2 });

    const res = await correctBankBalance(OWNER, 'bank-A', before.expected as number, {
      remark: '纠正余额', sourceKey: 'balance-audit:bank-A:8:1',
    });
    expect(res.ok).toBe(true);

    const after = auditBankBalances([account('bank-A')])[0];
    expect(after).toMatchObject({ status: 'ok', balance: 8, expected: 8, diff: 0, chainBreaks: 0, txnCount: 2 });
    expect(account('bank-A').transactions[1]).toMatchObject({ type: 'out', amount: 2, balanceAfter: 8 });
  });
});
