import {
  enqueueReconciliationRecords,
  fetchReconciliationList,
  flushReconciliationOutbox,
} from '../reconciliationApi';

describe('对账记录级接口与 outbox', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', 'reconowner01');
    localStorage.setItem('token', 'test-token');
    (global as any).fetch = jest.fn();
  });

  it('同一条记录短时间多次修改只提交最新版，并合并为一次批量请求', async () => {
    const fetchMock: any = (global as any).fetch;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        code: 200,
        data: {
          applied: [
            { key: 'rec-1', record: { key: 'rec-1', docNo: 'DOC-1', diffDesc: '第二次修改', _rowVersion: 101 }, updatedAt: 101 },
            { key: 'rec-2', record: { key: 'rec-2', docNo: 'DOC-2', _rowVersion: 102 }, updatedAt: 102 },
          ],
          conflicts: [],
          rejected: [],
        },
      }),
    });
    const savedEvents: any[] = [];
    const onSaved = (e: Event) => savedEvents.push((e as CustomEvent).detail);
    window.addEventListener('reconciliation-saved', onSaved);

    enqueueReconciliationRecords([{ key: 'rec-1', docNo: 'DOC-1', diffDesc: '第一次修改', _rowVersion: 12 }]);
    enqueueReconciliationRecords([{ key: 'rec-1', docNo: 'DOC-1', diffDesc: '第二次修改', _rowVersion: 12 }]);
    enqueueReconciliationRecords([{ key: 'rec-2', docNo: 'DOC-2' }]);
    await flushReconciliationOutbox();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/reconciliation/records/batch');
    expect(init.headers.Authorization).toBe('Bearer test-token');
    const body = JSON.parse(init.body);
    expect(body.role).toBe('supplier');
    expect(body.upserts).toHaveLength(2);
    const rec1 = body.upserts.find((item: any) => item.key === 'rec-1');
    expect(rec1.record.diffDesc).toBe('第二次修改');
    expect(rec1.expectedVersion).toBe(12);
    expect(savedEvents).toHaveLength(1);
    expect(savedEvents[0].applied).toHaveLength(2);

    window.removeEventListener('reconciliation-saved', onSaved);
  });

  it('列表读取走记录级接口并按角色传入 scope', async () => {
    const fetchMock: any = (global as any).fetch;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        code: 200,
        data: { list: [{ key: 'rec-1', docNo: 'DOC-1', _rowVersion: 5 }], deletes: [], total: 1, updatedAt: 5 },
      }),
    });
    const data = await fetchReconciliationList('purchaser');
    expect(data.list).toHaveLength(1);
    expect(data.updatedAt).toBe(5);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/reconciliation?role=purchaser');
  });
});
