import {
  completeReconciliationAction,
  enqueueReconciliationRecords,
  fetchReconciliationList,
  flushReconciliationOutbox,
  initiateReconciliationRecord,
  withdrawReconciliationRecord,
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

  it('完成对账走服务器事务动作，不再由客户端自行写对方账单', async () => {
    const fetchMock: any = (global as any).fetch;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        code: 200,
        data: {
          ok: true,
          record: { key: 'rec-1', _workflowStatus: 'completed', _completionAction: 'entryBySupplier' },
          workflowStatus: 'completed',
          supplierRoot: 'supplier-root',
          purchaserRoot: 'purchaser-root',
          supplierBillKey: 'sup-bill',
          purchaserBillKey: 'pur-bill',
          targets: ['supplier-root', 'purchaser-root'],
          updatedAt: 1001,
          billVersions: { supplier: 1000, purchaser: 1001 },
        },
      }),
    });
    const result = await completeReconciliationAction('rec-1', 'entryBySupplier');
    expect(result.workflowStatus).toBe('completed');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/reconciliation/records/rec-1/complete');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ action: 'entryBySupplier', mismatchReason: '' });
  });

  it('发起对账等待服务器返回记录，并接受服务器幂等去重结果', async () => {
    const fetchMock: any = (global as any).fetch;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        code: 200,
        data: {
          created: true,
          key: 'recon-SD-1',
          record: { key: 'recon-SD-1', orderNo: 'SD-1', reconResult: 'pending', _rowVersion: 88 },
          updatedAt: 88,
        },
      }),
    });
    const result = await initiateReconciliationRecord({ key: 'recon-SD-1', orderNo: 'SD-1' });
    expect(result.created).toBe(true);
    expect(result.updatedAt).toBe(88);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/reconciliation/records/initiate');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body).record.orderNo).toBe('SD-1');
  });

  it('撤回对账把单据凭证交给服务器校验，不在本机判定能否撤回', async () => {
    const fetchMock: any = (global as any).fetch;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        code: 200,
        data: {
          ok: true,
          record: { key: 'rec-2', _workflowStatus: 'withdrawn' },
          workflowStatus: 'withdrawn',
          supplierRoot: 'supplier-root',
          purchaserRoot: 'purchaser-root',
          supplierBillKey: 'sup-bill',
          purchaserBillKey: 'pur-bill',
          targets: ['supplier-root', 'purchaser-root'],
          updatedAt: 1002,
          billVersions: { supplier: 1002, purchaser: 1002 },
        },
      }),
    });
    const result = await withdrawReconciliationRecord({ key: 'rec-2', orderNo: 'bill-row-1', docNo: 'OUT-001' });
    expect(result.workflowStatus).toBe('withdrawn');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/reconciliation/withdraw');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ key: 'rec-2', orderNo: 'bill-row-1', docNo: 'OUT-001' });
  });
});
