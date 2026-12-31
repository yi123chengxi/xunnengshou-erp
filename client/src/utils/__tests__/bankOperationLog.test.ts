export {};

type BankLogApi = typeof import('../bankOperationLog');

const OWNER = 'banklogowner1';
const KEY = `bank_access_log_${OWNER}`;

beforeEach(() => {
  jest.resetModules();
  localStorage.clear();
  localStorage.setItem('username', OWNER);
  localStorage.setItem('token', 'test-token');
});

afterEach(() => {
  localStorage.clear();
  delete (global as any).fetch;
});

function installFetch(initialRows: any[], batches: any[]): void {
  (global as any).fetch = async (url: string, init?: any) => {
    const text = String(url);
    if (text.includes('/records/snapshot')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: initialRows,
            total: initialRows.length,
            updatedAt: 1000,
            hasMore: false,
            sortOrders: Object.fromEntries(initialRows.map((row: any, index: number) => [row.key, index])),
            recordVersions: Object.fromEntries(initialRows.map((row: any) => [row.key, 500])),
            deletes: [],
          },
        }),
      } as any;
    }
    if (text.includes('/records/sync') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      batches.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            written: (body.upserts || []).length,
            deleted: 0,
            rejected: [],
            updatedAt: 2000,
            recordVersions: Object.fromEntries((body.upserts || []).map((row: any) => [row.key, 2000])),
          },
        }),
      } as any;
    }
    return { ok: false, status: 404, json: async () => ({}) } as any;
  };
}

describe('bankOperationLog 银行账户操作记录', () => {
  it('旧日志迁移为尾号并按时间倒序，不保留完整银行账号', () => {
    const api: BankLogApi = require('../bankOperationLog');
    const rows = api.normalizeBankOperationLogs([
      {
        key: 'blog-100-a', time: '2026/12/30 09:00:00', operator: '张三',
        recordKey: 'bank-1', accountName: '基本户', bankAccountNo: '6222 0000 1111 9876',
        action: '复制银行信息', detail: '复制',
      },
      {
        key: 'blog-200-b', ts: 200, time: '2026/12/31 09:00:00', operator: '李四',
        recordKey: 'bank-1', accountName: '基本户', bankAccountTail: '4321',
        action: '查看银行账号', detail: '点击查看',
      },
    ]);
    expect(rows.map(row => row.key)).toEqual(['blog-200-b', 'blog-100-a']);
    expect(rows[1].bankAccountTail).toBe('9876');
    expect(rows[1].bankAccountNo).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('6222 0000 1111 9876');
  });

  it('追加日志立即落本机并上传记录级真表，只提交新增日志行', async () => {
    const batches: any[] = [];
    installFetch([], batches);
    const api: BankLogApi = require('../bankOperationLog');
    const entry = await api.appendBankOperationLog(
      OWNER,
      { key: 'bank-1', name: '基本户', bankAccountNo: '6222000011119876' },
      '查看银行账号',
      '点击小眼睛',
      '张三',
    );
    expect(entry?.key).toMatch(/^blog-\d+-/);
    expect(entry?.bankAccountTail).toBe('9876');
    const local = JSON.parse(localStorage.getItem(KEY) || '[]');
    expect(local).toHaveLength(1);
    expect(local[0].bankAccountTail).toBe('9876');
    expect(JSON.stringify(local)).not.toContain('6222000011119876');
    expect(batches).toHaveLength(1);
    expect(batches[0].key).toBe(KEY);
    expect(batches[0].upserts).toHaveLength(1);
    expect(batches[0].upserts[0].recordKey).toBe('bank-1');
    expect(batches[0].upserts[0].bankAccountTail).toBe('9876');
  });

  it('读取时合并服务器日志和本机旧日志，两台电脑历史不会互相覆盖', async () => {
    const remote = {
      key: 'blog-200-remote', ts: 200, time: '2026/12/31 10:00:00', operator: '李四',
      recordKey: 'bank-1', accountName: '基本户', bankAccountTail: '9876',
      action: '编辑账户信息', detail: '服务器记录',
    };
    const legacy = {
      key: 'blog-100-local', time: '2026/12/30 09:00:00', operator: '张三',
      recordKey: 'bank-1', accountName: '基本户', bankAccountNo: '6222000011119876',
      action: '复制银行信息', detail: '本机旧记录',
    };
    localStorage.setItem(KEY, JSON.stringify([legacy]));
    const batches: any[] = [];
    installFetch([remote], batches);
    const api: BankLogApi = require('../bankOperationLog');
    const rows = await api.loadBankOperationLogs(OWNER);
    expect(rows.map(row => row.key)).toEqual(['blog-200-remote', 'blog-100-local']);
    expect(rows[1].bankAccountTail).toBe('9876');
    expect(rows[1].bankAccountNo).toBeUndefined();
    expect(batches.some(body => body.upserts?.some((row: any) => row.key === 'blog-100-local'))).toBe(true);
    expect(JSON.stringify(batches)).not.toContain('6222000011119876');
    expect(JSON.stringify(JSON.parse(localStorage.getItem(KEY) || '[]'))).not.toContain('6222000011119876');
  });
});
