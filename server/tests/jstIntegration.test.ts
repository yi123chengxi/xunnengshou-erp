import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

import {
  buildJstAuthorizeUrl,
  extractJstRows,
  jstApiPath,
  JstApiError,
  signJstParams,
  verifyJstSignedParams,
} from '../src/services/jushuitan-client';
import {
  decryptJstSecret,
  encryptJstSecret,
} from '../src/services/jst-token-crypto';
import {
  consumeJstOAuthState,
  createJstOAuthState,
  getJstConnectionForTenant,
  getJstCursor,
  getJstRecordTitleMap,
  getJstSyncSwitches,
  jstConnectionStats,
  listJstRecords,
  newJstConnectionId,
  saveJstConnection,
  setJstSyncSwitch,
  updateJstConnectionFields,
  upsertJstRecords,
} from '../src/database/jst-store';
import {
  completeJstOAuthCallback,
  createJstAuthorizationUrl,
} from '../src/services/jst-integration';
import {
  JST_RESOURCES,
  mapJstRecord,
  stripJstSensitiveFields,
  syncJstConnection,
} from '../src/services/jst-sync';
import { applyJstDistributorNamesToOrderRows } from '../src/services/jst-distributor-map';

const TEST_SECRET = 'e9c5ca33fecb404b8e6cdbd0ef4a6d25';
const TEST_KEY = '5b53060f23d84ddf9703056e84fa5a2d';
const ENC_KEY = Buffer.alloc(32, 7).toString('base64');

function configureJst(overrides: Record<string, string> = {}): void {
  process.env.JST_APP_KEY = TEST_KEY;
  process.env.JST_APP_SECRET = TEST_SECRET;
  process.env.JST_TOKEN_ENCRYPTION_KEY = ENC_KEY;
  process.env.JST_API_PREFIX = '/open';
  Object.assign(process.env, overrides);
}

function jsonResponse(payload: any, status = 200): any {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(payload),
  };
}

test('聚水潭签名与官方示例一致', () => {
  const authParams = {
    app_key: TEST_KEY,
    timestamp: '1639128407',
    grant_type: 'authorization_code',
    charset: 'utf-8',
    code: '123456',
  };
  assert.equal(signJstParams(authParams, TEST_SECRET), '05e3a51e19e0883afd1882ccd309e0b9');

  const businessParams = {
    app_key: TEST_KEY,
    access_token: 'd7b01bf0842a4742a9450e21ffd95f60',
    timestamp: '1639128407',
    version: '2',
    charset: 'utf-8',
    biz: '{"page_index":"1","page_size":"100","nicks":["老板"]}',
  };
  assert.equal(signJstParams(businessParams, TEST_SECRET), '395f5a78b446be465ac03a02491296c7');
});

test('OAuth 回调签名校验能识别篡改', () => {
  configureJst();
  const params: Record<string, string> = {
    app_key: TEST_KEY,
    code: 'one-time-code',
    state: 'random-state',
  };
  params.sign = signJstParams(params, TEST_SECRET);
  assert.equal(verifyJstSignedParams(params), true);
  assert.equal(verifyJstSignedParams({ ...params, code: 'tampered' }), false);
  assert.equal(verifyJstSignedParams({ ...params, app_key: 'other' }), false);
});

test('聚水潭令牌使用 AES-256-GCM 加密且密文可检测篡改', () => {
  configureJst();
  const plain = 'access-token-value-中文';
  const first = encryptJstSecret(plain);
  const second = encryptJstSecret(plain);
  assert.notEqual(first, plain);
  assert.notEqual(first, second);
  assert.equal(decryptJstSecret(first), plain);
  const parts = first.split('.');
  const cipherBytes = Buffer.from(parts[3], 'base64url');
  cipherBytes[0] = cipherBytes[0] ^ 0x01;
  parts[3] = cipherBytes.toString('base64url');
  assert.throws(() => decryptJstSecret(parts.join('.')));
  delete process.env.JST_TOKEN_ENCRYPTION_KEY;
  assert.throws(() => encryptJstSecret(plain), /JST_TOKEN_ENCRYPTION_KEY/);
  configureJst();
});

test('OAuth state 只能成功消费一次', async () => {
  const state = `state-${crypto.randomBytes(8).toString('hex')}`;
  await createJstOAuthState({
    state,
    tenantOwner: 'stateowner01',
    username: 'stateowner01',
    connectionId: newJstConnectionId(),
  });
  const first = await consumeJstOAuthState(state);
  const second = await consumeJstOAuthState(state);
  assert.ok(first);
  assert.equal(first?.tenantOwner, 'stateowner01');
  assert.equal(second, null);
});

test('聚水潭连接和记录严格按租户隔离', async () => {
  const ownerA = `isolationA${crypto.randomBytes(3).toString('hex')}`;
  const ownerB = `isolationB${crypto.randomBytes(3).toString('hex')}`;
  const connectionA = newJstConnectionId();
  const connectionB = newJstConnectionId();
  await saveJstConnection({
    connectionId: connectionA,
    tenantOwner: ownerA,
    coId: 'co-a',
    companyName: 'A 公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('token-a'),
    refreshTokenEnc: encryptJstSecret('refresh-a'),
    tokenExpiresAt: Date.now() + 60_000,
    scope: 'all',
    authorizedBy: ownerA,
  });
  await saveJstConnection({
    connectionId: connectionB,
    tenantOwner: ownerB,
    coId: 'co-b',
    companyName: 'B 公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('token-b'),
    refreshTokenEnc: encryptJstSecret('refresh-b'),
    tokenExpiresAt: Date.now() + 60_000,
    scope: 'all',
    authorizedBy: ownerB,
  });
  await upsertJstRecords(ownerA, { connection_id: connectionA, co_id: 'co-a' }, 'shop', [{
    recordKey: 'same-key',
    shopId: 'same-key',
    docNo: 'same-key',
    title: 'A 的店铺',
    raw: { shop_name: 'A 的店铺' },
  }]);
  await upsertJstRecords(ownerB, { connection_id: connectionB, co_id: 'co-b' }, 'shop', [{
    recordKey: 'same-key',
    shopId: 'same-key',
    docNo: 'same-key',
    title: 'B 的店铺',
    raw: { shop_name: 'B 的店铺' },
  }]);
  const rowsA = await listJstRecords({ tenantOwner: ownerA, resource: 'shop' });
  const rowsB = await listJstRecords({ tenantOwner: ownerB, resource: 'shop' });
  assert.equal(rowsA.total, 1);
  assert.equal(rowsB.total, 1);
  assert.equal(rowsA.rows[0].title, 'A 的店铺');
  assert.equal(rowsB.rows[0].title, 'B 的店铺');
  assert.equal(await getJstConnectionForTenant(ownerA, connectionB), undefined);
  assert.deepEqual(await jstConnectionStats(ownerA, connectionA), { shop: 1 });
});

test('OAuth 完整回调加密保存令牌、补齐公司编号并拒绝 state 重放', async () => {
  configureJst();
  const owner = `oauthowner${crypto.randomBytes(3).toString('hex')}`;
  const auth = await createJstAuthorizationUrl(owner, owner);
  const state = new URL(auth.url).searchParams.get('state') || '';
  assert.ok(state);

  const query: Record<string, string> = {
    app_key: TEST_KEY,
    code: 'authorization-code-001',
    state,
  };
  query.sign = signJstParams(query, TEST_SECRET);
  const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
  let shopCalls = 0;
  const fakeFetch = async (url: string) => {
    if (url.endsWith('/openWeb/auth/accessToken')) {
      return jsonResponse({
        code: 0,
        data: {
          access_token: 'plain-access-token',
          refresh_token: 'plain-refresh-token',
          expires_in: 3600,
          scope: 'all',
        },
      });
    }
    if (url.endsWith('/open/shops/query')) {
      shopCalls += 1;
      return jsonResponse({
        code: 0,
        data: {
          datas: [{ shop_id: 11, shop_name: '测试店', co_id: 889900, company_name: '测试聚水潭公司' }],
          has_next: false,
        },
      });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const result = await completeJstOAuthCallback({
    query,
    fetchImpl: fakeFetch,
    now: () => fixedNow,
  });
  assert.equal(shopCalls, 1);
  assert.equal(result.coId, '889900');
  assert.equal(result.companyName, '测试聚水潭公司');
  assert.equal(result.tokenExpiresAt, fixedNow + 3600_000);
  assert.equal(JSON.stringify(result).includes('plain-access-token'), false);

  const saved = await getJstConnectionForTenant(owner, result.connectionId);
  assert.ok(saved);
  assert.notEqual(saved?.access_token_enc, 'plain-access-token');
  assert.equal(decryptJstSecret(saved!.access_token_enc), 'plain-access-token');
  assert.equal(decryptJstSecret(saved!.refresh_token_enc), 'plain-refresh-token');

  await assert.rejects(
    completeJstOAuthCallback({ query, fetchImpl: fakeFetch, now: () => fixedNow }),
    (err: any) => Number(err?.status) === 400,
  );
  assert.equal(shopCalls, 1);
});

test('非法 OAuth 回调签名不会消耗 state', async () => {
  configureJst();
  const owner = `badsigowner${crypto.randomBytes(3).toString('hex')}`;
  const auth = await createJstAuthorizationUrl(owner, owner);
  const state = new URL(auth.url).searchParams.get('state') || '';
  await assert.rejects(
    completeJstOAuthCallback({
      query: { app_key: TEST_KEY, code: 'x', state, sign: '0'.repeat(32) },
    }),
    (err: any) => Number(err?.status) === 400,
  );
  // 真实回调仍能使用同一个 state，证明失败验签没有误消费。
  assert.ok(state);
  const fakeFetch = async (url: string) => {
    if (url.endsWith('/openWeb/auth/accessToken')) {
      return jsonResponse({
        code: 0,
        data: {
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 60,
          coid: 123456,
          scope: 'all',
        },
      });
    }
    throw new Error('unexpected');
  };
  const good: Record<string, string> = { app_key: TEST_KEY, code: 'ok', state };
  good.sign = signJstParams(good, TEST_SECRET);
  const result = await completeJstOAuthCallback({ query: good, fetchImpl: fakeFetch });
  assert.equal(result.coId, '123456');

  // 同一租户再次授权同一个 co_id 时复用原连接，并刷新 authorizedAt 供前端确认授权完成。
  const authAgain = await createJstAuthorizationUrl(owner, owner);
  const stateAgain = new URL(authAgain.url).searchParams.get('state') || '';
  const again: Record<string, string> = { app_key: TEST_KEY, code: 'ok-2', state: stateAgain };
  again.sign = signJstParams(again, TEST_SECRET);
  const laterNow = Date.UTC(2026, 0, 2, 0, 0, 0);
  const secondResult = await completeJstOAuthCallback({
    query: again,
    fetchImpl: fakeFetch,
    now: () => laterNow,
  });
  assert.equal(secondResult.connectionId, result.connectionId);
  assert.equal(secondResult.authorizedAt, laterNow);
});

test('同步分页、游标重叠、订单搜索与敏感收货字段剔除', async () => {
  configureJst();
  const owner = `syncowner${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const fixedNow = Date.UTC(2026, 0, 10, 0, 0, 0);
  await saveJstConnection({
    connectionId,
    tenantOwner: owner,
    coId: 'co-sync',
    companyName: '同步测试公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('sync-access-token'),
    refreshTokenEnc: encryptJstSecret('sync-refresh-token'),
    tokenExpiresAt: fixedNow + 24 * 3600_000,
    scope: 'all',
    authorizedBy: owner,
  });
  const connection = (await getJstConnectionForTenant(owner, connectionId))!;
  const calls: Array<{ resource: string; biz: any }> = [];
  const apiCall = async (resource: any, biz: any) => {
    calls.push({ resource, biz });
    if (biz.page_index === 1) {
      return {
        code: 0,
        data: {
          has_next: true,
          page_size: 100,
          orders: [
            {
              o_id: 'O1',
              so_id: 'S1',
              shop_id: 'sh1',
              shop_name: '测试店',
              modified: '2026-01-10 07:00:00',
              pay_amount: 12345,
              status_zh: '已付款',
              receiver_name: '张三',
              receiver_mobile: '13800138000',
              receiver_address: '不该保存的地址',
              items: [{
                sku_id: 'SKU-1',
                name: '鞋子',
                buyer_phone: '13900139000',
                consignee_address: '嵌套地址',
              }],
            },
            {
              o_id: 'O2',
              so_id: 'S2',
              shop_id: 'sh1',
              shop_site: '拼多多',
              drp_co_id_from: 'D100',
              shop_name: '测试店',
              modified: '2026-01-10 07:01:00',
              pay_amount: 200,
              status: '2',
              receiver_phone: '13700137000',
            },
          ],
        },
      };
    }
    return {
      code: 0,
      data: {
        has_next: false,
        page_size: 100,
        orders: [{ o_id: 'O3', so_id: 'S3', shop_name: '测试店', pay_amount: 300, status: 'WaitConfirm' }],
      },
    };
  };

  const result = await syncJstConnection(owner, connection, {
    resources: ['order'],
    action: 'manual',
    orderBackfillDays: 7,
    now: () => fixedNow,
    apiCall,
  });
  assert.equal(result.status, 'success');
  assert.equal(result.fetched, 3);
  assert.equal(result.upserted, 3);
  assert.equal(result.resources[0].pages, 2);
  assert.equal(calls[0].biz.modified_begin, '2026-01-03 08:00:00');
  assert.equal(calls[0].biz.modified_end, '2026-01-10 08:00:00');

  const all = await listJstRecords({ tenantOwner: owner, resource: 'order', limit: 50, offset: 0 });
  assert.equal(all.total, 3);
  const serialized = JSON.stringify(all.rows);
  assert.equal(serialized.includes('张三'), false);
  assert.equal(serialized.includes('13800138000'), false);
  assert.equal(serialized.includes('13900139000'), false);
  assert.equal(serialized.includes('不该保存的地址'), false);
  assert.equal(serialized.includes('嵌套地址'), false);
  const order1 = all.rows.find(row => row.docNo === 'O1');
  assert.equal(order1?.raw?.items?.[0]?.name, '鞋子');
  const order3 = all.rows.find(row => row.docNo === 'O3');
  assert.equal(order3?.raw?.status_zh, '待确认');
  assert.equal(order3?.status, '待确认');
  // 聚水潭接口金额单位为元，落库 amount_cents 统一换算为分。
  assert.equal(order1?.amountCents, 1234500);

  const byOnlineNo = await listJstRecords({ tenantOwner: owner, resource: 'order', search: 'S2' });
  assert.equal(byOnlineNo.total, 1);
  assert.equal(byOnlineNo.rows[0].docNo, 'O2');
  const byPlatform = await listJstRecords({
    tenantOwner: owner,
    resource: 'order',
    filters: { platform: '拼多多' },
  });
  assert.equal(byPlatform.total, 1);
  assert.equal(byPlatform.rows[0].docNo, 'O2');
  await upsertJstRecords(owner, connection, 'distributor', [{
    recordKey: 'D100',
    title: '抖音分销商',
    raw: { channel_co_id: 'D100', co_name: '抖音分销商' },
  }]);
  const byDistributor = await listJstRecords({
    tenantOwner: owner,
    resource: 'order',
    filters: { distributorSource: '抖音分销商' },
  });
  assert.equal(byDistributor.total, 1);
  assert.equal(byDistributor.rows[0].docNo, 'O2');

  const cursor = await getJstCursor(owner, connectionId, 'order');
  assert.equal(cursor?.cursorEnd, '2026-01-10 08:00:00');

  // 第二轮回补必须向前重叠 5 分钟，防止同一秒边界记录漏拉。
  calls.length = 0;
  const secondNow = fixedNow + 10 * 60_000;
  await syncJstConnection(owner, connection, {
    resources: ['order'],
    orderBackfillDays: 7,
    now: () => secondNow,
    apiCall: async (resource: any, biz: any) => {
      calls.push({ resource, biz });
      return { code: 0, data: { orders: [], has_next: false } };
    },
  });
  assert.equal(calls[0].biz.modified_begin, '2026-01-10 07:55:00');
  assert.equal(calls[0].biz.modified_end, '2026-01-10 08:10:00');
});

test('订单历史平台补漏按 7 天窗口回补一次，完成后恢复普通增量', async () => {
  configureJst();
  const owner = `backfillowner${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const fixedNow = Date.UTC(2026, 0, 10, 0, 0, 0);
  await saveJstConnection({
    connectionId,
    tenantOwner: owner,
    coId: 'co-backfill',
    companyName: '历史回补测试公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('backfill-access-token'),
    refreshTokenEnc: encryptJstSecret('backfill-refresh-token'),
    tokenExpiresAt: fixedNow + 24 * 3600_000,
    scope: 'all',
    authorizedBy: owner,
  });
  const connection = (await getJstConnectionForTenant(owner, connectionId))!;
  const calls: any[] = [];
  await syncJstConnection(owner, connection, {
    resources: ['order'],
    orderBackfillDays: 14,
    now: () => fixedNow,
    apiCall: async (_resource: any, biz: any) => {
      calls.push(biz);
      return { code: 0, data: { orders: [], has_next: false } };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].modified_begin, '2025-12-27 08:00:00');
  assert.equal(calls[0].modified_end, '2026-01-03 08:00:00');
  assert.equal(calls[1].modified_end, '2026-01-10 08:00:00');

  calls.length = 0;
  await syncJstConnection(owner, connection, {
    resources: ['order'],
    orderBackfillDays: 14,
    now: () => fixedNow + 10 * 60_000,
    apiCall: async (_resource: any, biz: any) => {
      calls.push(biz);
      return { code: 0, data: { orders: [], has_next: false } };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].modified_begin, '2026-01-10 07:55:00');
  assert.equal(calls[0].modified_end, '2026-01-10 08:10:00');
});

test('已有更早历史订单时升级不会重复执行大批量回补', async () => {
  configureJst();
  const owner = `existingorders${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const fixedNow = Date.UTC(2026, 0, 10, 0, 0, 0);
  await saveJstConnection({
    connectionId,
    tenantOwner: owner,
    coId: 'co-existing',
    companyName: '已有历史订单公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('existing-access-token'),
    refreshTokenEnc: encryptJstSecret('existing-refresh-token'),
    tokenExpiresAt: fixedNow + 24 * 3600_000,
    scope: 'all',
    authorizedBy: owner,
  });
  const connection = (await getJstConnectionForTenant(owner, connectionId))!;
  await upsertJstRecords(owner, connection, 'order', [{
    recordKey: 'OLD-O1',
    docNo: 'OLD-O1',
    occurredAt: '2025-10-01 10:00:00',
    raw: { o_id: 'OLD-O1', order_date: '2025-10-01 10:00:00' },
  }]);
  const calls: any[] = [];
  await syncJstConnection(owner, connection, {
    resources: ['order'],
    orderBackfillDays: 30,
    now: () => fixedNow,
    apiCall: async (_resource: any, biz: any) => {
      calls.push(biz);
      return { code: 0, data: { orders: [], has_next: false } };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].modified_begin, '2026-01-03 08:00:00');
});

test('商品首次同步优先全量；接口强制时间窗时自动回退', async () => {
  configureJst();
  const owner = `snapshotowner${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const nowMs = Date.UTC(2026, 1, 1, 0, 0, 0);
  await saveJstConnection({
    connectionId,
    tenantOwner: owner,
    coId: 'co-snapshot',
    companyName: '快照公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('snapshot-token'),
    refreshTokenEnc: encryptJstSecret('snapshot-refresh'),
    tokenExpiresAt: nowMs + 3600_000,
    scope: 'all',
    authorizedBy: owner,
  });
  const connection = (await getJstConnectionForTenant(owner, connectionId))!;
  const productBiz: any[] = [];
  const productResult = await syncJstConnection(owner, connection, {
    resources: ['product'],
    now: () => nowMs,
    apiCall: async (_resource: any, biz: any) => {
      productBiz.push(biz);
      return {
        code: 0,
        data: {
          has_next: false,
          skus: [{ sku_id: 'OLD-SKU', i_id: 'STYLE-1', name: '老商品' }],
        },
      };
    },
  });
  assert.equal(productResult.status, 'success');
  assert.equal(productBiz[0].modified_begin, undefined);
  const products = await listJstRecords({ tenantOwner: owner, resource: 'product' });
  assert.equal(products.rows[0].docNo, 'OLD-SKU');

  const inventoryBiz: any[] = [];
  const inventoryResult = await syncJstConnection(owner, connection, {
    resources: ['inventory'],
    now: () => nowMs,
    apiCall: async (_resource: any, biz: any) => {
      inventoryBiz.push(biz);
      if (!biz.modified_begin) throw new JstApiError(140, '必须传入时间范围');
      return {
        code: 0,
        data: {
          has_next: false,
          inventories: [{ wms_co_id: 1, sku_id: 'SKU-I', name: '库存商品', qty: 9 }],
        },
      };
    },
  });
  assert.equal(inventoryResult.status, 'success');
  assert.equal(inventoryBiz.length, 2);
  assert.equal(inventoryBiz[0].modified_begin, undefined);
  assert.ok(inventoryBiz[1].modified_begin);
});

test('分销商接口使用 page_num 分页、channel_vos 响应并按 channel_co_id 回填订单分销商名称', async () => {
  configureJst();
  const owner = `drpowner${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const fixedNow = Date.UTC(2026, 0, 10, 0, 0, 0);
  await saveJstConnection({
    connectionId,
    tenantOwner: owner,
    coId: 'co-drp',
    companyName: '分销商测试公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('drp-access-token'),
    refreshTokenEnc: encryptJstSecret('drp-refresh-token'),
    tokenExpiresAt: fixedNow + 24 * 3600_000,
    scope: 'all',
    authorizedBy: owner,
  });
  const connection = (await getJstConnectionForTenant(owner, connectionId))!;
  assert.ok(JST_RESOURCES.includes('distributor'));
  assert.equal(jstApiPath('distributor'), '/open/api/drp/inneropen/partner/supplier/querymychannel');

  const calls: Array<{ resource: string; biz: any }> = [];
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    channel_co_id: String(1000 + index),
    co_name: `分销商${index}`,
    status: 2,
    updated: '2026-01-10 07:59:00',
    ...(index === 0 ? { contact_phone: '13800138000' } : {}),
  }));
  const syncResult = await syncJstConnection(owner, connection, {
    resources: ['distributor'],
    now: () => fixedNow,
    apiCall: async (resource: any, biz: any) => {
      calls.push({ resource, biz });
      if (biz.page_num === 1) {
        return { code: 0, data: { total: 101, channel_vos: firstPage } };
      }
      return {
        code: 0,
        data: {
          total: 101,
          channel_vos: [{ channel_co_id: '2000', co_name: '仅第二页分销商', status: 2 }],
        },
      };
    },
  });
  assert.equal(syncResult.status, 'success');
  assert.equal(syncResult.fetched, 101);
  assert.equal(syncResult.upserted, 101);
  assert.equal(syncResult.resources[0].pages, 2);
  assert.deepEqual(calls.map(call => call.biz.page_num), [1, 2]);
  assert.equal(calls.every(call => call.resource === 'distributor' && call.biz.page_index === undefined), true);

  const records = await listJstRecords({ tenantOwner: owner, connectionId, resource: 'distributor', limit: 500 });
  assert.equal(records.total, 101);
  const first = records.rows.find(row => row.key === '1000');
  assert.equal(first?.title, '分销商0');
  assert.equal(JSON.stringify(first?.raw).includes('13800138000'), false);
  assert.equal(extractJstRows({
    code: 0,
    data: { channel_vos: [{ channel_co_id: '3000', co_name: '数组提取验证' }] },
  }, 'distributor')[0]?.co_name, '数组提取验证');

  const names = await getJstRecordTitleMap({
    tenantOwner: owner,
    connectionId,
    resource: 'distributor',
    keys: ['1000', '2000', 'missing'],
  });
  assert.equal(names.get('1000'), '分销商0');
  assert.equal(names.get('2000'), '仅第二页分销商');
  assert.equal(names.has('missing'), false);

  const sourceRows = [
    { connectionId, raw: { drp_co_id_from: 1000, drp_from: '旧名称', drp_co_id_to: '9999', drp_to: '原供销商' } },
    { connectionId, raw: { drp_co_id_from: '2000', drp_co_id_to: null } },
    { connectionId, raw: { drp_co_id_from: 'missing', drp_from: '订单自带名称' } },
  ];
  const namesByConnection = new Map([[connectionId, names]]);
  const enriched = applyJstDistributorNamesToOrderRows(sourceRows, namesByConnection);
  assert.equal(enriched[0].raw.drp_from, '分销商0');
  assert.equal(enriched[0].raw.drp_to, '原供销商');
  assert.equal(enriched[0].raw.drp_co_id_to, '9999');
  assert.equal(enriched[1].raw.drp_from, '仅第二页分销商');
  assert.equal(enriched[2].raw.drp_from, '订单自带名称');
  assert.equal(sourceRows[0].raw.drp_from, '旧名称');

  // 首次全量落游标后，后续同步改用分销商接口的 updated_start / updated_end 时间窗。
  calls.length = 0;
  const secondNow = fixedNow + 10 * 60_000;
  await syncJstConnection(owner, connection, {
    resources: ['distributor'],
    now: () => secondNow,
    apiCall: async (resource: any, biz: any) => {
      calls.push({ resource, biz });
      return { code: 0, data: { total: 0, channel_vos: [] } };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].biz.page_num, 1);
  assert.equal(calls[0].biz.updated_start, '2026-01-10 07:55:00');
  // 分销商接口要求 updated_end 严格早于接口服务器当前时间，预留 2 秒防同秒边界拒绝。
  assert.equal(calls[0].biz.updated_end, '2026-01-10 08:09:58');
  assert.equal(calls[0].biz.modified_begin, undefined);
});

test('分类同步开关默认全开，并可单独关闭指定资源', async () => {
  const owner = `switchowner${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const defaults = await getJstSyncSwitches(owner, connectionId);
  assert.equal(JST_RESOURCES.every(resource => defaults[resource] === true), true);
  const next = await setJstSyncSwitch(owner, connectionId, 'order', false);
  assert.equal(next.order, false);
  assert.equal(next.shop, true);
  const reloaded = await getJstSyncSwitches(owner, connectionId);
  assert.equal(reloaded.order, false);
  assert.equal(reloaded.product, true);
});

test('单个资源无权限不会阻断其他资源，Token 超时会标记连接过期', async () => {
  configureJst();
  const owner = `partialowner${crypto.randomBytes(3).toString('hex')}`;
  const connectionId = newJstConnectionId();
  const nowMs = Date.UTC(2026, 2, 1, 0, 0, 0);
  await saveJstConnection({
    connectionId,
    tenantOwner: owner,
    coId: 'co-partial',
    companyName: '部分同步公司',
    appKey: TEST_KEY,
    accessTokenEnc: encryptJstSecret('partial-token'),
    refreshTokenEnc: encryptJstSecret('partial-refresh'),
    tokenExpiresAt: nowMs + 3600_000,
    scope: 'all',
    authorizedBy: owner,
  });
  const connection = (await getJstConnectionForTenant(owner, connectionId))!;
  const partial = await syncJstConnection(owner, connection, {
    resources: ['shop', 'order'],
    now: () => nowMs,
    apiCall: async (resource: any) => {
      if (resource === 'shop') throw new JstApiError(190, '无店铺接口权限');
      return { code: 0, data: { orders: [], has_next: false } };
    },
  });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.resources[0].status, 'error');
  assert.equal(partial.resources[0].apiCode, 190);
  assert.equal(partial.resources[1].status, 'success');

  const expiredResult = await syncJstConnection(owner, connection, {
    resources: ['outbound'],
    now: () => nowMs,
    apiCall: async () => { throw new JstApiError(100, 'access_token 已过期'); },
  });
  assert.equal(expiredResult.status, 'error');
  const expired = await getJstConnectionForTenant(owner, connectionId);
  assert.equal(expired?.status, 'expired');
});

test('敏感字段剔除函数会递归处理数组与对象且不修改原对象', () => {
  const source = {
    o_id: 'O1',
    receiver_name: '张三',
    nested: {
      buyer_mobile: '13800138000',
      address: '浙江省测试地址',
      keep: 'ok',
    },
    items: [{ sku_id: 'S1', consignee_phone: '13900139000', price: 100 }],
  };
  const safe = stripJstSensitiveFields(source);
  assert.equal(source.receiver_name, '张三');
  assert.deepEqual(safe, {
    o_id: 'O1',
    nested: { keep: 'ok' },
    items: [{ sku_id: 'S1', price: 100 }],
  });
  const mapped = mapJstRecord('order', source);
  assert.equal(JSON.stringify(mapped).includes('张三'), false);
});

test('授权 URL 包含签名且使用新版正式授权域名', () => {
  configureJst();
  const url = buildJstAuthorizeUrl({ state: 'state-test', timestamp: 1639128407000 });
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'https://openweb.jushuitan.com');
  assert.equal(parsed.pathname, '/auth');
  assert.equal(parsed.searchParams.get('state'), 'state-test');
  assert.equal(parsed.searchParams.get('charset'), 'utf-8');
  assert.equal((parsed.searchParams.get('sign') || '').length, 32);
});
