type Api = typeof import('../genericRecordApi');

const OWNER = 'genericowner1';
const SHOP_KEY = `shop_info_${OWNER}`;

beforeEach(() => {
  jest.resetModules();
  localStorage.clear();
  localStorage.setItem('username', OWNER);
  localStorage.setItem('token', 'test-token');
});

afterEach(() => {
  localStorage.clear();
});

function installFetch(options: {
  snapshot?: any[];
  changes?: any;
  syncOk?: boolean;
  batches?: any[];
} = {}): void {
  const batches = options.batches || [];
  (global as any).fetch = async (url: string, init?: any) => {
    const text = String(url);
    if (text.includes('/records/snapshot')) {
      const rows = options.snapshot || [];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: rows,
            total: rows.length,
            updatedAt: 1000,
            hasMore: false,
            sortOrders: {},
            recordVersions: Object.fromEntries(
              rows.map((row: any) => [String(row.key || row.id || ''), 500]),
            ),
          },
        }),
      } as any;
    }
    if (text.includes('/records/changes')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: [],
            deletes: [],
            sortOrders: {},
            total: (options.snapshot || []).length,
            updatedAt: 2000,
            hasMore: false,
            count: 0,
            recordVersions: Object.fromEntries(
              (options.snapshot || []).map((row: any) => [String(row.key || row.id || ''), 500]),
            ),
            ...(options.changes || {}),
          },
        }),
      } as any;
    }
    if (text.includes('/records/sync')) {
      if (options.syncOk === false) {
        return { ok: false, status: 503, json: async () => ({}) } as any;
      }
      const body = JSON.parse(init?.body || '{}');
      batches.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            written: 1,
            deleted: 0,
            rejected: [],
            updatedAt: 3000,
            total: 3,
            recordVersions: Object.fromEntries(
              (body.upserts || []).map((row: any) => [String(row.key || row.id || ''), 3000]),
            ),
          },
        }),
      } as any;
    }
    return { ok: false, status: 404, json: async () => ({}) } as any;
  };
}

describe('genericRecordApi 记录级同步', () => {
  it('识别第一批迁移键，但不把 _ts 时间戳当业务数组', () => {
    const api: Api = require('../genericRecordApi');
    expect(api.isGenericRecordKey(SHOP_KEY)).toBe(true);
    expect(api.isGenericRecordKey(`business_license_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`other_receivables_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`general_ledger_entries_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`payment_requests_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`bank_access_log_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`pageData_production_production-order_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`pageData_production_processing-order_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`pageData_production_purchase-requisition_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`pageData_production_production-schedule_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_stock_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_urgent_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_pick_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_note_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_wage_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_urgentWage_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_pickWage_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`ws_group_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`inventory_check_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`recharge_record_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`reimbursement_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`basic_data_product_recycle_bin_${OWNER}`)).toBe(true);
    expect(api.isGenericRecordKey(`reimbursement_managers_${OWNER}`)).toBe(false);
    expect(api.isGenericRecordKey(`month_end_check_task_status_${OWNER}`)).toBe(false);
    expect(api.isGenericRecordKey(`${SHOP_KEY}_ts`)).toBe(false);
  });

  it('拉取快照后只上传变化行和明确申报的删除行', async () => {
    const batches: any[] = [];
    const serverRows = [
      { key: 'shop-1', shopName: '店铺一', person: OWNER },
      { key: 'shop-2', shopName: '店铺二', person: OWNER },
      { key: 'shop-3', shopName: '店铺三', person: OWNER },
    ];
    installFetch({ snapshot: serverRows, batches });
    const api: Api = require('../genericRecordApi');
    await api.hydrateGenericRecord(SHOP_KEY, true);

    const next = [
      { key: 'shop-1', shopName: '店铺一-修改', person: OWNER },
      { key: 'shop-4', shopName: '店铺四', person: OWNER },
      { key: 'shop-3', shopName: '店铺三', person: OWNER },
    ];
    api.scheduleGenericRecordUpload(SHOP_KEY, JSON.stringify(next));
    expect(await api.flushGenericRecordUploadAsync(SHOP_KEY, JSON.stringify(next))).toBe(true);

    const upsertKeys = batches.flatMap(body => (body.upserts || []).map((row: any) => row.key));
    const deleteKeys = batches.flatMap(body => body.deletes || []);
    expect(upsertKeys.sort()).toEqual(['shop-1', 'shop-4']);
    expect(deleteKeys).toEqual([]);
    expect(upsertKeys).not.toContain('shop-3');
    expect(batches.every(body => body.operationId)).toBe(true);
    expect(batches[0].rowVersions['shop-1']).toBe(500);
    expect(batches[0].rowVersions['shop-4']).toBe(0);
  });

  it('明显删除某行时只提交该行墓碑', async () => {
    const batches: any[] = [];
    installFetch({
      snapshot: [{ key: 'shop-1', shopName: '店铺一', person: OWNER }],
      batches,
    });
    const api: Api = require('../genericRecordApi');
    await api.hydrateGenericRecord(SHOP_KEY, true);

    api.scheduleGenericRecordUpload(SHOP_KEY, '[]');
    // 页面真实删除前会调用 declareShrink；这里从 serverSync 的公开导出使用同一登记表。
    const shrink = require('../shrinkRegistry');
    shrink.declareShrink(SHOP_KEY, ['shop-1']);
    expect(await api.flushGenericRecordUploadAsync(SHOP_KEY, '[]')).toBe(true);

    expect(batches.flatMap(body => body.deletes || [])).toEqual(['shop-1']);
    expect(batches.some(body => body.allowBulkDelete === true)).toBe(true);
  });

  it('新电脑初始空白没有删除申报时，不把服务器记录清空', async () => {
    const batches: any[] = [];
    installFetch({
      snapshot: [
        { key: 'shop-1', shopName: '店铺一', person: OWNER },
        { key: 'shop-2', shopName: '店铺二', person: OWNER },
      ],
      batches,
    });
    const api: Api = require('../genericRecordApi');
    await api.hydrateGenericRecord(SHOP_KEY, true);

    localStorage.setItem(SHOP_KEY, '[]');
    expect(await api.flushGenericRecordUploadAsync(SHOP_KEY, '[]')).toBe(true);
    expect(batches).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(SHOP_KEY) || '[]')).toHaveLength(2);
  });

  it('同步失败时保留脏标记，恢复后再次提交同一批修改', async () => {
    const batches: any[] = [];
    installFetch({
      snapshot: [{ key: 'shop-1', shopName: '店铺一', person: OWNER }],
      syncOk: false,
      batches,
    });
    const api: Api = require('../genericRecordApi');
    await api.hydrateGenericRecord(SHOP_KEY, true);
    const next = [{ key: 'shop-1', shopName: '店铺一-修改', person: OWNER }];
    expect(await api.flushGenericRecordUploadAsync(SHOP_KEY, JSON.stringify(next))).toBe(false);
    expect(localStorage.getItem(`generic_sync_dirty_v1_${SHOP_KEY}`)).toBe('1');

    installFetch({
      snapshot: [{ key: 'shop-1', shopName: '店铺一', person: OWNER }],
      syncOk: true,
      batches,
    });
    expect(await api.flushGenericRecordUploadAsync(SHOP_KEY, JSON.stringify(next))).toBe(true);
    expect(batches.some(body => body.upserts?.some((row: any) => row.shopName === '店铺一-修改'))).toBe(true);
    expect(localStorage.getItem(`generic_sync_dirty_v1_${SHOP_KEY}`)).toBeNull();
  });

  it('通用记录快照返回 304 时自动无缓存重取，不显示为空', async () => {
    let calls = 0;
    let firstCacheMode = '';
    let secondUrl = '';
    (global as any).fetch = async (url: string, init?: any) => {
      calls += 1;
      if (calls === 1) {
        firstCacheMode = String(init?.cache || '');
        return { ok: false, status: 304, json: async () => null } as any;
      }
      secondUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: [{ key: 'shop-1', shopName: '店铺一', person: OWNER }],
            total: 1,
            updatedAt: 1000,
            hasMore: false,
            sortOrders: { 'shop-1': 0 },
            recordVersions: { 'shop-1': 500 },
          },
        }),
      } as any;
    };
    const api: Api = require('../genericRecordApi');
    const snapshot = await api.hydrateGenericRecord(SHOP_KEY, true);
    expect(snapshot.list.map(row => row.key)).toEqual(['shop-1']);
    expect(calls).toBe(2);
    expect(firstCacheMode).toBe('no-store');
    expect(secondUrl).toContain('_nc=');
  });
});

export {};

