type RecycleApi = typeof import('../productRecycleBin');

const OWNER = 'recycleowner1';
let api: RecycleApi;
let puts: any[];

beforeEach(() => {
  jest.resetModules();
  localStorage.clear();
  localStorage.setItem('username', OWNER);
  localStorage.setItem('token', 'test-token');
  puts = [];
  (global as any).fetch = async (url: string, init?: any) => {
    const text = String(url);
    if (text.includes('/health')) return { ok: true, status: 200, json: async () => ({ status: 'ok' }) } as any;
    if (text.includes('/sync/dataset') && init?.method === 'PUT') {
      puts.push(JSON.parse(init.body || '{}'));
      return { ok: true, status: 200, json: async () => ({ saved: true, newTs: Date.now() }) } as any;
    }
    return { ok: false, status: 404, json: async () => ({}) } as any;
  };
  api = require('../productRecycleBin');
});

afterEach(() => localStorage.clear());

describe('商品回收站', () => {
  it('先把商品写入回收站并上传，再允许正式页面移除', async () => {
    const result = await api.addProductsToRecycleBin(
      OWNER,
      [{ key: 'raw-1', productCode: 'RAW-1', productType: '原材料' }],
      '原材料',
      'operator1',
    );
    expect(result.uploaded).toBe(true);
    expect(result.accepted).toHaveLength(1);
    const stored = JSON.parse(localStorage.getItem(api.productRecycleBinKey(OWNER)) || '[]');
    expect(stored[0].key).toBe('raw-1');
    expect(stored[0].productCode).toBe('RAW-1');
    expect(stored[0]._recycledBy).toBe('operator1');
    expect(stored[0]._recycleSource).toBe('原材料');
    expect(puts.some(body => body.key === api.productRecycleBinKey(OWNER))).toBe(true);
  });

});

export {};
