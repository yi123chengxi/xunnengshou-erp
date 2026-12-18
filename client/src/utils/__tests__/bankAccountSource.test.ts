let mockHydrateGenericRecord: any;
let mockReadFreshDataset: any;
let mockFetchServerDataset: any;
let mockGetOriginalSetItem: any;

jest.mock('../genericRecordApi', () => ({
  hydrateGenericRecord: (...args: any[]) => mockHydrateGenericRecord(...args),
}));
jest.mock('../dataStore', () => ({
  readFreshDataset: (...args: any[]) => mockReadFreshDataset(...args),
}));
jest.mock('../serverSync', () => ({
  fetchServerDataset: (...args: any[]) => mockFetchServerDataset(...args),
}));
jest.mock('../storageQuota', () => ({
  getOriginalSetItem: () => (...args: any[]) => mockGetOriginalSetItem(...args),
}));

import { bankAccountKey, loadBankAccountsAsync } from '../bankAccountSource';

describe('bankAccountSource 银行账户服务器优先读取', () => {
  const owner = 'buyer01';

  beforeEach(() => {
    localStorage.clear();
    mockHydrateGenericRecord = jest.fn(async () => ({
      list: [], total: 0, updatedAt: 0, hasMore: false, sortOrders: {}, recordVersions: {}, deletes: [],
    }));
    mockReadFreshDataset = jest.fn(async () => null);
    mockFetchServerDataset = jest.fn(async () => null);
    mockGetOriginalSetItem = jest.fn((key: string, value: string) => localStorage.setItem(key, value));
  });

  it('从未打开过银行账户页面、本地缓存为空时，仍从服务器记录表加载付款账户', async () => {
    mockHydrateGenericRecord.mockResolvedValue({
      list: [{ key: 'bank-1', name: '基本户', bankAccountNo: '6228' }],
      total: 1, updatedAt: 100, hasMore: false, sortOrders: {}, recordVersions: {}, deletes: [],
    });
    const list = await loadBankAccountsAsync(owner);
    expect(list.map((b: any) => b.key)).toEqual(['bank-1']);
    expect(mockHydrateGenericRecord.mock.calls[0][0]).toBe(bankAccountKey(owner));
  });

  it('本地存在旧缓存时，以服务器最新账户列表为准', async () => {
    localStorage.setItem(bankAccountKey(owner), JSON.stringify([{ key: 'old-bank', name: '旧账户' }]));
    mockHydrateGenericRecord.mockResolvedValue({
      list: [{ key: 'new-bank', name: '新账户' }],
      total: 1, updatedAt: 200, hasMore: false, sortOrders: {}, recordVersions: {}, deletes: [],
    });
    const list = await loadBankAccountsAsync(owner);
    expect(list.map((b: any) => b.key)).toEqual(['new-bank']);
  });

  it('网络完全不可用时仍回退本地缓存，不把下拉框清空', async () => {
    localStorage.setItem(bankAccountKey(owner), JSON.stringify([{ key: 'local-bank', name: '本地账户' }]));
    mockHydrateGenericRecord.mockRejectedValue(new Error('offline'));
    mockReadFreshDataset.mockResolvedValue(null);
    mockFetchServerDataset.mockRejectedValue(new Error('offline'));
    const list = await loadBankAccountsAsync(owner);
    expect(list.map((b: any) => b.key)).toEqual(['local-bank']);
  });
});
