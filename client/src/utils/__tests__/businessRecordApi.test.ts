type Api = typeof import('../businessRecordApi');

const OWNER = 'bizowner1';
const PRODUCT_KEY = `pageData_basic-data_product-list_${OWNER}`;
const ORDER_KEY = `pageData_sales_order-manage_${OWNER}`;
const BILL_KEY = `pageData_customer_bill-detail_${OWNER}`;
const PURCHASE_KEY = `purchaser_bills_${OWNER}`;

let api: Api;
let batches: any[];
let snapshotPages: Record<string, any[][]>;
let batchOk: boolean;
let batchResponse: Record<string, any> | null;
let forbiddenKinds: Set<string>;
let deltaData: { list: any[]; deletes: string[]; sortOrders: Record<string, number>; updatedAt: number };
let deltaTotal: number;
let snapshotCalls: string[];

beforeEach(() => {
  jest.resetModules();
  localStorage.clear();
  localStorage.setItem('username', OWNER);
  localStorage.setItem('token', 'test-token');
  batches = [];
  snapshotPages = { products: [[]], orders: [[]], bills: [[]], purchases: [[]] };
  batchOk = true;
  batchResponse = null;
  forbiddenKinds = new Set();
  deltaData = { list: [], deletes: [], sortOrders: {}, updatedAt: 1000 };
  deltaTotal = 0;
  snapshotCalls = [];
  (global as any).fetch = async (url: string, init?: any) => {
    const text = String(url);
    if (text.includes('/batch') || text.includes('/sync')) {
      if (!batchOk) return { ok: false, status: 503, json: async () => ({}) } as any;
      batches.push(JSON.parse(init?.body || '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 200, data: { written: 1, deleted: 0, rejected: [], ...(batchResponse || {}) } }),
      } as any;
    }
    const match = text.match(/\/bizdata\/(products|orders|bills|purchases)\/snapshot/);
    const kind = match?.[1] || 'products';
    snapshotCalls.push(text);
    if (forbiddenKinds.has(kind)) {
      return { ok: false, status: 403, json: async () => ({ code: 403 }) } as any;
    }
    const u = new URL(text, 'http://localhost');
    if (u.searchParams.has('since')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            ...deltaData,
            total: deltaTotal || deltaData.list.length,
            hasMore: false,
            count: deltaData.list.length + deltaData.deletes.length,
          },
        }),
      } as any;
    }
    const offset = Number(u.searchParams.get('offset') || 0);
    const limit = Number(u.searchParams.get('limit') || 20000);
    const pages = snapshotPages[kind] || [[]];
    const pageIndex = Math.floor(offset / limit);
    const list = pages[pageIndex] || [];
    const total = pages.reduce((sum, page) => sum + page.length, 0);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        code: 200,
        data: {
          list,
          total,
          updatedAt: 1000,
          hasMore: pageIndex < pages.length - 1,
        },
      }),
    } as any;
  };
  api = require('../businessRecordApi');
});

afterEach(() => {
  localStorage.clear();
});

describe('businessRecordApi 记录级同步', () => {
  it('识别四个记录键，但不把 _ts 时间戳键当成业务记录', () => {
    expect(api.isBusinessRecordKey(PRODUCT_KEY)).toBe(true);
    expect(api.isBusinessRecordKey(ORDER_KEY)).toBe(true);
    expect(api.isBusinessRecordKey(`pageData_customer_bill-detail_${OWNER}`)).toBe(true);
    expect(api.isBusinessRecordKey(PURCHASE_KEY)).toBe(true);
    expect(api.isBusinessRecordKey(`${PRODUCT_KEY}_ts`)).toBe(false);
    expect(api.isBusinessRecordKey('purchaser_bills')).toBe(false);
  });

  it('采购账单本地桶少一行时不申报墓碑（作废靠改行，旧「永不缩水」不变量搬到记录级）', async () => {
    snapshotPages.purchases = [[
      { key: 'pb-1', outboundNo: 'OB-1' },
      { key: 'pb-2', outboundNo: 'OB-2' },
      { key: 'pb-3', outboundNo: 'OB-3' },
    ]];
    await api.hydrateBusinessRecord(PURCHASE_KEY, true);
    batches = [];
    // 页面只留下两行并把 pb-2 标为作废；若按整表 diff，pb-3 会被当成删除上报
    const ok = await api.flushBusinessRecordUploadAsync(PURCHASE_KEY, JSON.stringify([
      { key: 'pb-1', outboundNo: 'OB-1' },
      { key: 'pb-2', outboundNo: 'OB-2', voided: true },
    ]));
    expect(ok).toBe(true);
    expect(batches.every(body => (body.deletes || []).length === 0)).toBe(true);
    expect(
      batches.some(body => (body.upserts || []).some((row: any) => row.key === 'pb-2' && row.voided === true)),
    ).toBe(true);
  });

  it('供应商跨租户回写采购账单：只推带本方凭证的行，不把对方整桶回推', async () => {
    const foreignKey = 'purchaser_bills_otherco';
    snapshotPages.purchases = [[{ key: 'pb-a', supplier: '别家供应商' }]];
    await api.hydrateBusinessRecord(foreignKey, true);
    batches = [];
    await api.flushBusinessRecordUploadAsync(foreignKey, JSON.stringify([
      { key: 'pb-a', supplier: '别家供应商', supplierUsername: 'otherco', reconcileResult: '已对账' },
      { key: 'pb-mine', supplier: '本公司', supplierUsername: OWNER, totalAmount: 10 },
      // 本端陈旧副本里没有、但对方桶内存在别的供应商的行：只能不申报，否则会把别人推的账单抹掉
      { key: 'pb-other', supplier: '第三家', supplierUsername: 'thirdco' },
    ]));
    expect(batches.length).toBeGreaterThan(0);
    const upserted = batches.flatMap(body => body.upserts || []).map((row: any) => row.key);
    expect(upserted).toEqual(['pb-mine']);
    expect(batches.every(body => (body.deletes || []).length === 0)).toBe(true);
  });

  it('采购账单不接受显式删除通道', async () => {
    snapshotPages.purchases = [[{ key: 'pb-1', outboundNo: 'OB-1' }]];
    await api.hydrateBusinessRecord(PURCHASE_KEY, true);
    batches = [];
    expect(await api.deleteBusinessRecordsExplicit('purchases', OWNER, ['pb-1'])).toBe(false);
    expect(batches.length).toBe(0);
  });

  it('跨租户追加采购账单声明 insertOnly，服务端命中已有行仍算幂等成功', async () => {
    const ok = await api.upsertBusinessRecords(
      'purchases',
      'otherco',
      [{ key: 'pb-ord-O1', supplierUsername: OWNER, totalAmount: 3 }],
      { insertOnly: true },
    );
    expect(ok).toBe(true);
    expect(batches[0].insertOnly).toBe(true);
    expect(batches[0].owner).toBe('otherco');
    expect(batches[0].deletes).toEqual([]);

    batches = [];
    batchResponse = { written: 0, existedKeys: ['pb-ord-O1'] };
    const again = await api.upsertBusinessRecords(
      'purchases',
      'otherco',
      [{ key: 'pb-ord-O1', supplierUsername: OWNER, totalAmount: 3 }],
      { insertOnly: true },
    );
    expect(again).toBe(true);
    // 跳过的行不得扰动本机的对方镜像（本端并不持有整桶）
    expect(localStorage.getItem('purchaser_bills_otherco')).toBeNull();
  });

  it('分页拉取完整快照并写入兼容镜像', async () => {
    snapshotPages.products = [
      [{ key: 'p1', shortName: '商品1' }],
      [{ key: 'p2', shortName: '商品2' }],
    ];
    const snap = await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    expect(snap.list.map(row => row.key)).toEqual(['p1', 'p2']);
    expect(JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]').map((row: any) => row.key)).toEqual(['p1', 'p2']);
  });

  it('订单快照与上传都会清理已完成订单残留的已审核状态', async () => {
    snapshotPages.orders = [[
      { key: 'MC000003', id: 'MC000003', orderStatus: '已完成', auditStatus: '已审核' },
    ]];
    const snap = await api.hydrateBusinessRecord(ORDER_KEY, true);
    expect(snap.list[0].auditStatus).toBe('');
    expect(JSON.parse(localStorage.getItem(ORDER_KEY) || '[]')[0].auditStatus).toBe('');

    batches = [];
    await api.upsertBusinessRecords('orders', OWNER, [
      { key: 'MC000003', id: 'MC000003', orderStatus: '已完成', auditStatus: '已审核' },
    ]);
    expect(batches[0].upserts[0].auditStatus).toBe('');
  });

  it('旧页面缺少新订单时不能误报删除，只有明确授权拆分撤回的子单才允许删除', async () => {
    snapshotPages.orders = [[
      { key: 'order-1', id: 'MC000001', orderStatus: '待付款' },
      { key: 'order-2', id: 'MC000007', orderStatus: '待付款' },
    ]];
    await api.hydrateBusinessRecord(ORDER_KEY, true);
    batches = [];
    // 模拟旧页面只持有 order-1：order-2 必须被保护并恢复到本地镜像。
    await api.flushBusinessRecordUploadAsync(ORDER_KEY, JSON.stringify([
      { key: 'order-1', id: 'MC000001', orderStatus: '待付款' },
    ]));
    expect(batches.flatMap(body => body.deletes || [])).not.toContain('order-2');
    expect(JSON.parse(localStorage.getItem(ORDER_KEY) || '[]').some((r: any) => r.key === 'order-2')).toBe(true);

    batches = [];
    await api.upsertBusinessRecords('orders', OWNER, [
      { key: 'so-split-1', id: 'MC000010-1', splitFromId: 'MC000010', orderStatus: '已付款' },
    ]);
    api.authorizeBusinessRecordDeletion(ORDER_KEY, ['so-split-1']);
    batches = [];
    await api.flushBusinessRecordUploadAsync(ORDER_KEY, JSON.stringify([
      { key: 'order-1', id: 'MC000001', orderStatus: '待付款' },
      { key: 'order-2', id: 'MC000007', orderStatus: '待付款' },
    ]));
    expect(batches.flatMap(body => body.deletes || [])).toContain('so-split-1');
  });

  it('缺少 key/id 的旧记录会生成稳定内部键，不会在迁移时静默丢失', async () => {
    snapshotPages.products = [[{ productCode: 'NO-KEY', shortName: '无主键商品' }]];
    const snap = await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    expect(snap.list).toHaveLength(1);
    expect(String(snap.list[0].key || '').startsWith('auto-products-')).toBe(true);
    expect(snap.list[0].shortName).toBe('无主键商品');
  });

  it('首次全量后再次刷新只拉增量并正确合并新增、修改和删除', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    snapshotCalls = [];
    deltaData = {
      list: [
        { key: 'p3', shortName: '商品3' },
        { key: 'p2', shortName: '商品2-修改' },
      ],
      deletes: ['p1'],
      sortOrders: { p3: -1, p2: 1 },
      updatedAt: 2000,
    };
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    const rows = JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]');
    expect(rows.map((row: any) => row.key)).toEqual(['p3', 'p2']);
    expect(rows.find((row: any) => row.key === 'p2')?.shortName).toBe('商品2-修改');
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0]).toContain('since=1000');
  });

  it('浏览器刷新后仍使用本机保存的增量游标，不重新拉全量', async () => {
    snapshotPages.products = [[{ key: 'p1', shortName: '商品1' }]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    snapshotCalls = [];
    deltaData = {
      list: [{ key: 'p2', shortName: '商品2' }],
      deletes: [],
      sortOrders: { p1: 0, p2: 1 },
      updatedAt: 2000,
    };
    deltaTotal = 2;
    jest.resetModules();
    api = require('../businessRecordApi');
    const snap = await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    expect(snap.list.map(row => row.key)).toEqual(['p1', 'p2']);
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0]).toContain('since=1000');
  });

  it('整表本地保存只上传变化行、删除行和顺序，不上传未变化记录', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1', actualStock: 1 },
      { key: 'p2', shortName: '商品2', actualStock: 2 },
      { key: 'p3', shortName: '商品3', actualStock: 3 },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);

    const next = [
      { key: 'p1', shortName: '商品1-修改', actualStock: 1 },
      { key: 'p4', shortName: '商品4', actualStock: 4 },
      { key: 'p3', shortName: '商品3', actualStock: 3 },
    ];
    localStorage.setItem(PRODUCT_KEY, JSON.stringify(next));
    const ok = await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, JSON.stringify(next));
    expect(ok).toBe(true);

    const upsertKeys = new Set<string>();
    const deletedKeys = new Set<string>();
    let order: string[] = [];
    batches.forEach((body) => {
      (body.upserts || []).forEach((row: any) => upsertKeys.add(row.key));
      (body.deletes || []).forEach((key: string) => deletedKeys.add(key));
      if (Array.isArray(body.order) && body.order.length) order = body.order;
    });
    expect(Array.from(upsertKeys).sort()).toEqual(['p1', 'p4']);
    expect(Array.from(deletedKeys)).toEqual(['p2']);
    expect(order).toEqual(['p1', 'p4', 'p3']);
    expect(batches.some(body => (body.upserts || []).some((row: any) => row.key === 'p3'))).toBe(false);
  });

  it('本地刚清空但时间戳更新时，只有明确删除授权才把整表删除同步到服务端', async () => {
    snapshotPages.orders = [[{ key: 'o1', orderNo: 'SO-1' }]];
    await api.hydrateBusinessRecord(ORDER_KEY, true);
    localStorage.setItem(ORDER_KEY, '[]');
    localStorage.setItem(`${ORDER_KEY}_ts`, String(Date.now() + 5000));
    api.authorizeBusinessRecordDeletion(ORDER_KEY, ['o1']);
    const ok = await api.flushBusinessRecordUploadAsync(ORDER_KEY, '[]');
    expect(ok).toBe(true);
    expect(batches.some(body => (body.deletes || []).includes('o1'))).toBe(true);
    expect(batches.some(body => body.allowBulkDelete === true)).toBe(true);
  });

  it('普通在途保存不能提前消费待提交的删除授权', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '待转回收站商品' },
      { key: 'p2', shortName: '普通商品' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    api.authorizeBusinessRecordDeletion(PRODUCT_KEY, ['p1']);

    // 先成功保存一笔只修改 p2 的普通编辑；该请求不含删除，不能清掉 p1 的待删除授权。
    await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, JSON.stringify([
      { key: 'p1', shortName: '待转回收站商品' },
      { key: 'p2', shortName: '普通商品-修改' },
    ]));
    expect(localStorage.getItem(`bizdata_delete_auth_v1_${PRODUCT_KEY}`)).not.toBeNull();

    batches = [];
    const ok = await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, JSON.stringify([
      { key: 'p2', shortName: '普通商品-修改' },
    ]));
    expect(ok).toBe(true);
    expect(batches.some(body => (body.deletes || []).includes('p1'))).toBe(true);
    expect(batches.some(body => body.allowBulkDelete === true)).toBe(true);
    expect(localStorage.getItem(`bizdata_delete_auth_v1_${PRODUCT_KEY}`)).toBeNull();
  });

  it('商品转回收站使用明确的删除通道，服务端确认后才能移除本机正式商品', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);

    const ok = await api.deleteBusinessRecordsExplicit('products', OWNER, ['p1']);
    expect(ok).toBe(true);
    const deleteBody = batches.find(body => (body.deletes || []).includes('p1'));
    expect(deleteBody?.allowBulkDelete).toBe(true);
  });

  it('显式删除成功后本机镜像同步收敛，不会只改内存基线而留下待回推的已删行', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);

    expect(await api.deleteBusinessRecordsExplicit('products', OWNER, ['p1'])).toBe(true);
    // 仅更新内存快照时，兼容镜像仍会显示 p1，重启或另开标签页都会把它当新行推回去
    expect(JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]').map((row: any) => row.key)).toEqual(['p2']);
  });

  it('服务端回答“已删 N 条”但整批未命中任何记录时判定失败，本机商品不被假成功移除', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);

    // 删除键口径与服务器 rec_key 不一致（例如只报了旧的 productCode 身份）
    batchResponse = { deleted: 1, deleteMisses: ['NO-KEY-1'] };
    const ok = await api.deleteBusinessRecordsExplicit('products', OWNER, ['NO-KEY-1']);
    expect(ok).toBe(false);
    expect(JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]').map((row: any) => row.key)).toEqual(['p1', 'p2']);
  });

  it('陈旧副本回推被服务端墓碑守卫拦下时，本机镜像按服务端结论收敛', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);

    // p1 已在其他电脑转进回收站，本机这份陈旧副本还带着它并试图改回写
    batchResponse = { resurrectBlocked: ['p1'] };
    const ok = await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, JSON.stringify([
      { key: 'p1', shortName: '商品1-陈旧副本' },
      { key: 'p2', shortName: '商品2' },
    ]));
    expect(ok).toBe(true);
    expect(JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]').map((row: any) => row.key)).toEqual(['p2']);
  });

  it('本机有未推送编辑时，水合仍会先剔除服务器已删除的商品再回推', async () => {
    snapshotPages.products = [[
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);

    // 本机镜像留着已被另一台电脑转进回收站的 p1，并带一个未推送的编辑
    localStorage.setItem(PRODUCT_KEY, JSON.stringify([
      { key: 'p1', shortName: '商品1' },
      { key: 'p2', shortName: '商品2-本机修改' },
    ]));
    localStorage.setItem(`bizdata_dirty_v1_${PRODUCT_KEY}`, '1');
    deltaData = { list: [], deletes: ['p1'], sortOrders: {}, updatedAt: 2000 };
    deltaTotal = 1;

    const snap = await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    expect(snap.list.map(row => row.key)).toEqual(['p2']);
    expect(JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]').map((row: any) => row.key)).toEqual(['p2']);
    const sentUpserts = batches.flatMap(body => (body.upserts || []).map((row: any) => row.key));
    expect(sentUpserts).not.toContain('p1');
    expect(sentUpserts).toContain('p2');
  });

  it('新电脑初始空白未获删除授权时，不会上传整表删除，后续水合恢复服务器副本', async () => {
    snapshotPages.products = [[
      { key: 'raw-1', productType: '原材料', productCode: 'RAW-1' },
      { key: 'raw-2', productType: '原材料', productCode: 'RAW-2' },
    ]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    localStorage.setItem(PRODUCT_KEY, '[]');
    localStorage.setItem(`${PRODUCT_KEY}_ts`, String(Date.now() + 5000));

    const ok = await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, '[]');
    expect(ok).toBe(false);
    expect(batches.some(body => (body.deletes || []).includes('raw-1'))).toBe(false);
    expect(batches.some(body => (body.deletes || []).includes('raw-2'))).toBe(false);

    // 服务器仍有数据时，后续水合必须采用服务器副本，而不是继续显示本机伪空列表。
    const snap = await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    expect(snap.list.map(row => row.key)).toEqual(['raw-1', 'raw-2']);
  });

  it('上传失败保留本地镜像，后续再次 flush 会重试', async () => {
    snapshotPages.products = [[{ key: 'p1', actualStock: 1 }]];
    await api.hydrateBusinessRecord(PRODUCT_KEY, true);
    const next = [{ key: 'p1', actualStock: 9 }];
    localStorage.setItem(PRODUCT_KEY, JSON.stringify(next));
    batchOk = false;
    expect(await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, JSON.stringify(next))).toBe(false);
    expect(JSON.parse(localStorage.getItem(PRODUCT_KEY) || '[]')).toEqual(next);
    expect(localStorage.getItem(`bizdata_dirty_v1_${PRODUCT_KEY}`)).toBe('1');
    batchOk = true;
    expect(await api.flushBusinessRecordUploadAsync(PRODUCT_KEY, JSON.stringify(next))).toBe(true);
    expect(batches.some(body => (body.upserts || []).some((row: any) => row.actualStock === 9))).toBe(true);
    expect(localStorage.getItem(`bizdata_dirty_v1_${PRODUCT_KEY}`)).toBeNull();
  });

  it('本机镜像变成空表且脏标记残留时，水合必须回源全量而不是永久显示空白', async () => {
    snapshotPages.bills = [[
      { key: 'b1', docNo: 'ZD-1' },
      { key: 'b2', docNo: 'ZD-2' },
      { key: 'b3', docNo: 'ZD-3' },
    ]];
    await api.hydrateBusinessRecord(BILL_KEY, true);
    expect(JSON.parse(localStorage.getItem(BILL_KEY) || '[]')).toHaveLength(3);

    // 复刻线上现场：刷新后本机镜像只剩空表（缓存被清/启动期空态落盘），
    // 增量游标与脏标记同时残留，而服务器桶里仍有 3 条账单。
    jest.resetModules();
    localStorage.setItem(BILL_KEY, '[]');
    localStorage.setItem(`bizdata_dirty_v1_${BILL_KEY}`, '1');
    api = require('../businessRecordApi');
    deltaData = { list: [], deletes: [], sortOrders: {}, updatedAt: 1000 };
    deltaTotal = 3;

    const snap = await api.hydrateBusinessRecord(BILL_KEY, true);
    expect(snap.list.map(row => row.key)).toEqual(['b1', 'b2', 'b3']);
    expect(JSON.parse(localStorage.getItem(BILL_KEY) || '[]')).toHaveLength(3);
    // 伪脏标记必须作废，否则每 30 秒的补传会把它永久钉住
    expect(localStorage.getItem(`bizdata_dirty_v1_${BILL_KEY}`)).toBeNull();
  });

  it('本地内容与基线一致时补传属空操作，必须清掉脏标记而不是留到下次', async () => {
    snapshotPages.bills = [[{ key: 'b1', docNo: 'ZD-1' }]];
    await api.hydrateBusinessRecord(BILL_KEY, true);
    const current = JSON.stringify([{ key: 'b1', docNo: 'ZD-1' }]);
    localStorage.setItem(BILL_KEY, current);
    localStorage.setItem(`bizdata_dirty_v1_${BILL_KEY}`, '1');
    expect(await api.flushBusinessRecordUploadAsync(BILL_KEY, current)).toBe(true);
    expect(batches).toHaveLength(0);
    expect(localStorage.getItem(`bizdata_dirty_v1_${BILL_KEY}`)).toBeNull();
  });

  it('本地镜像被存储配额整键删掉后，服务端无变更时水合也必须把镜像复位', async () => {
    snapshotPages.purchases = [[
      { key: 'pb-1', outboundNo: 'OB-1' },
      { key: 'pb-2', outboundNo: 'OB-2' },
      { key: 'pb-3', outboundNo: 'OB-3' },
    ]];
    await api.hydrateBusinessRecord(PURCHASE_KEY, true);
    expect(JSON.parse(localStorage.getItem(PURCHASE_KEY) || '[]')).toHaveLength(3);

    // 复刻线上现场：切到别的页面撑满配额 → 兜底清理把 >100KB 的账单镜像整键删除，
    // 而内存基线、增量游标都还在，服务端这一轮也没有任何变化。
    localStorage.removeItem(PURCHASE_KEY);
    deltaData = { list: [], deletes: [], sortOrders: {}, updatedAt: 1000 };
    deltaTotal = 3;

    const snap = await api.hydrateBusinessRecord(PURCHASE_KEY, true);
    expect(snap.list.map(row => row.key)).toEqual(['pb-1', 'pb-2', 'pb-3']);
    // 页面是同步读镜像的，镜像不复位就会一直显示「暂无采购账单」
    expect(JSON.parse(localStorage.getItem(PURCHASE_KEY) || '[]')).toHaveLength(3);
  });

  it('跨租户推单没有对方读权限时，以空基线提交且只发送带本人凭证的订单', async () => {
    const otherOwner = 'othersupplier';
    const key = `pageData_sales_order-manage_${otherOwner}`;
    forbiddenKinds.add('orders');
    const rows = [
      { key: 'mine', purchaserUsername: OWNER, pushRef: `mine@${OWNER}`, orderNo: 'SO-MINE' },
      { key: 'foreign', purchaserUsername: 'someoneelse', orderNo: 'SO-FOREIGN' },
    ];
    localStorage.setItem(key, JSON.stringify(rows));
    expect(await api.flushBusinessRecordUploadAsync(key, JSON.stringify(rows))).toBe(true);
    const sentKeys = batches.flatMap(body => (body.upserts || []).map((row: any) => row.key));
    expect(sentKeys).toEqual(['mine']);
  });

  it('记录快照返回 304 时自动无缓存重取，不把采购账单显示为空', async () => {
    const urls: string[] = [];
    const inits: any[] = [];
    (global as any).fetch = async (url: string, init?: any) => {
      urls.push(String(url));
      inits.push(init || {});
      if (urls.length === 1) {
        return { ok: false, status: 304, json: async () => null } as any;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 200,
          data: {
            list: [{ key: 'pb-1', outboundNo: 'OB-304' }],
            total: 1,
            updatedAt: 2000,
            hasMore: false,
            sortOrders: { 'pb-1': 0 },
          },
        }),
      } as any;
    };

    const snapshot = await api.hydrateBusinessRecord(PURCHASE_KEY, true);
    expect(snapshot.list.map(row => row.key)).toEqual(['pb-1']);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('_nc=');
    expect(inits[0].cache).toBe('no-store');
  });
});

export {};
