type RecycleApi = typeof import('../productRecycleBin');

const OWNER = 'recycleowner1';
let api: RecycleApi;
let patches: any[];

beforeEach(() => {
  jest.resetModules();
  localStorage.clear();
  localStorage.setItem('username', OWNER);
  localStorage.setItem('token', 'test-token');
  patches = [];
  (global as any).fetch = async (url: string, init?: any) => {
    const text = String(url);
    if (text.includes('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) } as any;
    if (text.includes('/records/sync') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      patches.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            written: (body.upserts || []).length,
            deleted: (body.deletes || []).length,
            rejected: [],
            updatedAt: Date.now(),
            total: (body.upserts || []).length,
            recordVersions: Object.fromEntries(
              (body.upserts || []).map((row: any) => [String(row.key || row.id || ''), Date.now()]),
            ),
          },
        }),
      } as any;
    }
    if (text.includes('/records/snapshot')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: [],
            total: 0,
            updatedAt: 0,
            hasMore: false,
            sortOrders: {},
            recordVersions: {},
          },
        }),
      } as any;
    }
    return { ok: false, status: 404, json: async () => ({}) } as any;
  };
  api = require('../productRecycleBin');
});

afterEach(() => localStorage.clear());

describe('商品回收站', () => {
  it('只提交本次转入的行，不再读取或上传整份回收站', async () => {
    const result = await api.addProductsToRecycleBin(
      OWNER,
      [{ key: 'raw-1', productCode: 'RAW-1', productType: '原材料' }],
      '原材料',
      'operator1',
    );
    expect(result.uploaded).toBe(true);
    expect(result.accepted).toHaveLength(1);
    expect(patches).toHaveLength(1);
    expect(patches[0].key).toBe(api.productRecycleBinKey(OWNER));
    expect(patches[0].upserts).toHaveLength(1);
    expect(patches[0].upserts[0].key).toBe('raw-1');
    expect(patches[0].upserts[0].productCode).toBe('RAW-1');
    expect(patches[0].upserts[0]._recycledBy).toBe('operator1');
    expect(patches[0].upserts[0]._recycleSource).toBe('原材料');
    expect(patches[0].upserts[0].updatedAtTs > 0).toBe(true);
    expect(patches[0].deletes).toEqual([]);
  });

  it('恢复或永久删除时只提交明确删除的回收站记录', async () => {
    expect(await api.permanentlyRemoveRecycleBinRows(OWNER, ['raw-1', 'raw-2'])).toBe(true);
    expect(patches).toHaveLength(1);
    expect(patches[0].upserts).toEqual([]);
    expect(patches[0].deletes).toEqual(['raw-1', 'raw-2']);
  });
});

export {};
