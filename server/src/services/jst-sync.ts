import crypto from 'crypto';
import {
  createJstSyncLog,
  finishJstSyncLog,
  getJstConnectionForTenant,
  getJstCursor,
  jstHasRecordOccurredBy,
  listJstRecords,
  markJstConnectionExpired,
  saveJstCursor,
  updateJstConnectionFields,
  upsertJstRecords,
  type JstConnectionRow,
  type JstRecordInput,
  type JstResource,
} from '../database/jst-store';
import { store } from '../database/store';
import {
  callJstApi,
  extractJstRows,
  jstPayloadHasNext,
  JstApiError,
  type JstApiResponse,
} from './jushuitan-client';
import { getJstAccessToken } from './jst-integration';
import { localizeJstStatus } from './jst-status';

export const JST_RESOURCES: JstResource[] = [
  'shop',
  'product',
  'shop_sku',
  'inventory',
  'order',
  'outbound',
  'refund',
  'distributor',
];

export interface JstSyncResourceResult {
  resource: JstResource;
  status: 'success' | 'error' | 'skipped';
  fetched: number;
  upserted: number;
  pages: number;
  error?: string;
  apiCode?: number;
}

export interface JstSyncResult {
  status: 'success' | 'partial' | 'error';
  connectionId: string;
  startedAt: number;
  finishedAt: number;
  fetched: number;
  upserted: number;
  resources: JstSyncResourceResult[];
}

export interface JstSyncOptions {
  resources?: JstResource[];
  action?: 'manual' | 'background';
  orderBackfillDays?: number;
  now?: () => number;
  apiCall?: (
    resource: JstResource,
    biz: Record<string, unknown>,
    accessToken: string,
    rateKey: string,
  ) => Promise<JstApiResponse>;
}

interface ResourceConfig {
  pageSize: number;
  useTimeWindow: boolean;
  fullSnapshotOnFirstSync: boolean;
  maxPages: number;
  /** 少数接口不使用通用 page_index，例如分销商接口要求 page_num。 */
  pageNumberParam?: 'page_index' | 'page_num';
  /** 少数接口的更新时间字段不是 modified_begin / modified_end。 */
  timeBeginParam?: string;
  timeEndParam?: string;
  /** 个别接口要求结束时间严格早于接口服务器当前时间，预留少量秒级时钟偏差。 */
  timeWindowEndLagMs?: number;
}

const RESOURCE_CONFIG: Record<JstResource, ResourceConfig> = {
  shop: { pageSize: 100, useTimeWindow: false, fullSnapshotOnFirstSync: true, maxPages: 1000 },
  product: { pageSize: 100, useTimeWindow: true, fullSnapshotOnFirstSync: true, maxPages: 1000 },
  shop_sku: { pageSize: 100, useTimeWindow: true, fullSnapshotOnFirstSync: true, maxPages: 1000 },
  inventory: { pageSize: 100, useTimeWindow: true, fullSnapshotOnFirstSync: true, maxPages: 1000 },
  order: { pageSize: 100, useTimeWindow: true, fullSnapshotOnFirstSync: false, maxPages: 1000 },
  outbound: { pageSize: 100, useTimeWindow: true, fullSnapshotOnFirstSync: false, maxPages: 1000 },
  refund: { pageSize: 100, useTimeWindow: true, fullSnapshotOnFirstSync: false, maxPages: 1000 },
  distributor: {
    pageSize: 100,
    useTimeWindow: true,
    fullSnapshotOnFirstSync: true,
    maxPages: 1000,
    pageNumberParam: 'page_num',
    timeBeginParam: 'updated_start',
    timeEndParam: 'updated_end',
    timeWindowEndLagMs: 2_000,
  },
};

const activeSyncs = new Map<string, Promise<JstSyncResult>>();

function errorWithStatus(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

function positiveInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * 首次/升级后的订单历史回补天数。
 * 聚水潭接口单次最多 7 天，因此这里会拆成多个 7 天窗口连续回补，避免只看到最近 7 天里某个平台的订单。
 */
export function jstOrderBackfillDays(): number {
  return positiveInt(process.env.JST_ORDER_BACKFILL_DAYS, 90, 1, 365);
}

function jstOrderBackfillMarker(tenantOwner: string, connectionId: string, days: number): string {
  return `jst_backfill_v1_order_${days}_${tenantOwner}_${connectionId}`;
}

function chineseTime(ms: number): string {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

function parseChineseTime(value: string): number | null {
  const raw = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) return null;
  const ms = Date.parse(`${raw.replace(' ', 'T')}+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 深度移除买家、收货人等个人信息。同步入库和 API 响应都不会保留这些字段。
 * 这里返回新对象，绝不修改调用方传入的原始数据。
 */
export function stripJstSensitiveFields(value: any): any {
  if (Array.isArray(value)) return value.map(stripJstSensitiveFields);
  if (value === null || typeof value !== 'object') return value;
  const output: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    const isSensitive = normalized.includes('receiver')
      || normalized.includes('consignee')
      || normalized.includes('buyer')
      || [
        'address', 'addressdetail', 'fulladdress',
        'mobile', 'phone', 'telephone', 'tel', 'contactphone', 'contactmobile',
        'email', 'zip', 'zipcode', 'postcode',
        'idcard', 'idnumber', 'encrypteddata', 'decryptdata',
      ].includes(normalized);
    if (isSensitive) continue;
    output[key] = stripJstSensitiveFields(child);
  }
  return output;
}

function asText(value: any, max = 191): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function firstText(row: any, keys: string[], max = 191): string {
  for (const key of keys) {
    const value = asText(row?.[key], max);
    if (value) return value;
  }
  return '';
}

function amountCents(row: any, keys: string[]): number | undefined {
  for (const key of keys) {
    if (row?.[key] === undefined || row?.[key] === null || row?.[key] === '') continue;
    const n = Number(row[key]);
    // 聚水潭业务接口金额字段按“元”返回（可带小数），落库统一换算为“分”保存。
    if (Number.isFinite(n)) return Math.round(n * 100);
  }
  return undefined;
}

function stableFallbackKey(row: any): string {
  const hash = crypto.createHash('sha1').update(JSON.stringify(row || {})).digest('hex');
  return `h:${hash}`;
}

function recordKeyFor(resource: JstResource, row: any): string {
  const shopId = firstText(row, ['shop_id'], 64);
  const oId = firstText(row, ['o_id'], 128);
  const soId = firstText(row, ['so_id'], 128);
  switch (resource) {
    case 'shop':
      return firstText(row, ['shop_id', 'nick'], 191) || stableFallbackKey(row);
    case 'product':
      return firstText(row, ['sku_id', 'i_id'], 191) || stableFallbackKey(row);
    case 'shop_sku': {
      const skuId = firstText(row, ['sku_id', 'i_id'], 100);
      const shopSkuId = firstText(row, ['shop_sku_id', 'mall_sku_id'], 64);
      const key = [shopId, skuId, shopSkuId].filter(Boolean).join(':');
      return key.slice(0, 191) || stableFallbackKey(row);
    }
    case 'inventory': {
      const warehouse = firstText(row, ['wms_co_id', 'wms_name', 'warehouse'], 64);
      const skuId = firstText(row, ['sku_id', 'i_id'], 120);
      const key = [warehouse, skuId].filter(Boolean).join(':');
      return key.slice(0, 191) || stableFallbackKey(row);
    }
    case 'order':
      return (oId || [shopId, soId].filter(Boolean).join(':')) || stableFallbackKey(row);
    case 'outbound':
      return firstText(row, ['io_id', 'o_id', 'so_id'], 191) || stableFallbackKey(row);
    case 'refund':
      return firstText(row, ['as_id', 'refund_id', 'id'], 191)
        || [oId, firstText(row, ['type'], 32)].filter(Boolean).join(':')
        || stableFallbackKey(row);
    case 'distributor':
      return firstText(row, ['channel_co_id', 'drp_co_id', 'drp_shop_id', 'id'], 191) || stableFallbackKey(row);
    default:
      return stableFallbackKey(row);
  }
}

export function mapJstRecord(resource: JstResource, original: any): JstRecordInput | null {
  if (!original || typeof original !== 'object' || Array.isArray(original)) return null;
  const raw = stripJstSensitiveFields(original);
  if (resource === 'order' || resource === 'outbound' || resource === 'refund') {
    const localized = localizeJstStatus(raw?.status || raw?.good_status, raw?.status_zh);
    if (localized && !String(raw.status_zh ?? '').trim()) raw.status_zh = localized;
  }
  const recordKey = recordKeyFor(resource, original);
  const shopId = firstText(original, ['shop_id', 'mall_id'], 64);
  const commonModified = firstText(original, ['modified', 'modified_at', 'updated_at', 'update_time'], 32);

  switch (resource) {
    case 'shop':
      return {
        recordKey,
        shopId,
        docNo: shopId,
        status: firstText(original, ['enabled', 'status'], 64),
        title: firstText(original, ['shop_name', 'short_name', 'nick', 'name'], 500),
        occurredAt: firstText(original, ['created', 'created_at'], 32),
        modifiedAt: commonModified,
        raw,
      };
    case 'product':
      return {
        recordKey,
        docNo: firstText(original, ['sku_id', 'i_id'], 191),
        status: firstText(original, ['enabled', 'status'], 64),
        title: firstText(original, ['name', 'short_name', 'properties_value'], 500),
        occurredAt: firstText(original, ['created', 'created_at'], 32),
        modifiedAt: commonModified,
        raw,
      };
    case 'shop_sku':
      return {
        recordKey,
        shopId,
        docNo: firstText(original, ['sku_id', 'i_id', 'shop_sku_id'], 191),
        status: firstText(original, ['enabled', 'status'], 64),
        title: firstText(original, ['name', 'short_name', 'shop_name', 'properties_value'], 500),
        amountCents: amountCents(original, ['shop_price', 'sale_price_min', 'sale_price_max']),
        currency: firstText(original, ['currency', 'currency_code'], 16),
        occurredAt: firstText(original, ['created', 'created_at'], 32),
        modifiedAt: commonModified,
        raw,
      };
    case 'inventory':
      return {
        recordKey,
        shopId,
        docNo: firstText(original, ['sku_id', 'i_id'], 191),
        status: firstText(original, ['status'], 64),
        title: firstText(original, ['name', 'wms_name', 'warehouse'], 500),
        occurredAt: firstText(original, ['created', 'created_at'], 32),
        modifiedAt: commonModified,
        raw,
      };
    case 'order':
      return {
        recordKey,
        shopId,
        docNo: firstText(original, ['o_id', 'so_id'], 191),
        status: localizeJstStatus(original.status, original.status_zh).slice(0, 64),
        title: [firstText(original, ['shop_name'], 250), firstText(original, ['so_id', 'o_id'], 240)]
          .filter(Boolean)
          .join(' '),
        amountCents: amountCents(original, ['pay_amount', 'amount', 'total_amount']),
        currency: firstText(original, ['currency', 'currency_code'], 16),
        occurredAt: firstText(original, ['order_date', 'created', 'created_at'], 32),
        modifiedAt: commonModified || firstText(original, ['order_date'], 32),
        raw,
      };
    case 'outbound':
      return {
        recordKey,
        shopId,
        docNo: firstText(original, ['io_id', 'o_id', 'so_id'], 191),
        status: localizeJstStatus(original.status, original.status_zh).slice(0, 64),
        title: [
          firstText(original, ['shop_name'], 220),
          firstText(original, ['so_id', 'o_id'], 180),
          firstText(original, ['logistics_company'], 80),
        ].filter(Boolean).join(' '),
        amountCents: amountCents(original, ['pay_amount', 'amount']),
        currency: firstText(original, ['currency', 'currency_code'], 16),
        occurredAt: firstText(original, ['io_date', 'created', 'created_at'], 32),
        modifiedAt: commonModified || firstText(original, ['io_date'], 32),
        raw,
      };
    case 'refund':
      return {
        recordKey,
        shopId,
        docNo: firstText(original, ['as_id', 'refund_id', 'o_id', 'so_id'], 191),
        status: localizeJstStatus(original.status || original.good_status, original.status_zh).slice(0, 64),
        title: [
          firstText(original, ['shop_name'], 220),
          firstText(original, ['as_id', 'refund_id'], 130),
          firstText(original, ['so_id', 'o_id'], 130),
        ].filter(Boolean).join(' '),
        amountCents: amountCents(original, ['refund', 'refund_fee', 'refund_amount', 'seller_real_refund', 'payment', 'amount']),
        currency: firstText(original, ['currency', 'currency_code'], 16),
        occurredAt: firstText(original, ['created', 'created_at', 'refund_created'], 32),
        modifiedAt: commonModified,
        raw,
      };
    case 'distributor':
      return {
        recordKey,
        shopId,
        docNo: firstText(original, ['channel_co_id', 'drp_co_id', 'drp_shop_id', 'id'], 191),
        status: firstText(original, ['status', 'enabled'], 64),
        title: firstText(original, ['co_name', 'shop_name', 'name', 'drp_co_name', 'channel_name', 'company_name', 'bill_name'], 500),
        occurredAt: firstText(original, ['apply_time', 'confirm_time', 'created', 'created_at'], 32),
        modifiedAt: firstText(original, ['updated', 'modified', 'modified_at', 'updated_at', 'update_time'], 32),
        raw,
      };
    default:
      return null;
  }
}

function effectivePageSize(response: JstApiResponse, requested: number): number {
  const raw = Number(response?.data?.page_size);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : requested;
}

function syncTimeWindows(args: {
  nowMs: number;
  cursorEnd: string;
  initialDays: number;
}): Array<{ begin: number; end: number }> {
  const endMs = args.nowMs;
  const cursorMs = parseChineseTime(args.cursorEnd);
  const overlapMs = 5 * 60_000;
  let startMs = cursorMs !== null && cursorMs <= endMs
    ? Math.max(0, cursorMs - overlapMs)
    : endMs - args.initialDays * 24 * 60 * 60_000;
  if (startMs >= endMs) startMs = Math.max(0, endMs - 60_000);

  // 聚水潭限制为“不能超过 7 天”，恰好 7 天合法，避免无谓拆成第二段造成重复请求。
  const maxSpanMs = 7 * 24 * 60 * 60_000;
  const windows: Array<{ begin: number; end: number }> = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const next = Math.min(endMs, cursor + maxSpanMs);
    windows.push({ begin: cursor, end: next });
    cursor = next;
  }
  if (windows.length === 0) windows.push({ begin: startMs, end: endMs });
  return windows;
}

async function syncOneResource(args: {
  tenantOwner: string;
  connection: JstConnectionRow;
  resource: JstResource;
  accessToken: string;
  action: 'manual' | 'background';
  nowMs: number;
  orderBackfillDays: number;
  apiCall: NonNullable<JstSyncOptions['apiCall']>;
}): Promise<JstSyncResourceResult> {
  const { tenantOwner, connection, resource, accessToken, action, nowMs, apiCall } = args;
  const cfg = RESOURCE_CONFIG[resource];
  const maxPages = positiveInt(process.env.JST_MAX_PAGES_PER_RESOURCE, cfg.maxPages, 1, 10_000);
  const logId = await createJstSyncLog({
    tenantOwner,
    connectionId: connection.connection_id,
    resource,
    action,
  });
  const cursor = await getJstCursor(tenantOwner, connection.connection_id, resource);
  const orderBackfillDays = resource === 'order'
    ? positiveInt(args.orderBackfillDays, 90, 1, 365)
    : 0;
  const orderBackfillMarker = orderBackfillDays
    ? jstOrderBackfillMarker(tenantOwner, connection.connection_id, orderBackfillDays)
    : '';
  let needsOrderBackfill = !!orderBackfillMarker
    && !(await store.getDataset(orderBackfillMarker).catch(() => null));
  if (
    needsOrderBackfill
    && orderBackfillDays > 0
    && await jstHasRecordOccurredBy({
      tenantOwner,
      connectionId: connection.connection_id,
      resource,
      occurredBy: chineseTime(nowMs - orderBackfillDays * 24 * 60 * 60_000),
    }).catch(() => false)
  ) {
    // 已有更深的历史订单（老版本或人工回补过）时只需落标记，避免升级后重复拉取数万条。
    await store.forceUpsertDataset(orderBackfillMarker, '1', '', nowMs).catch(() => { /* 下次再判定 */ });
    needsOrderBackfill = false;
  }
  let fetched = 0;
  let upserted = 0;
  let pages = 0;

  const rateKey = `jst-co:${connection.co_id || connection.connection_id}`;
  const runPages = async (
    baseBiz: Record<string, unknown>,
  ): Promise<number> => {
    let written = 0;
    let mayHaveMore = false;
    let pageIndex = 0;
    while (pageIndex < maxPages) {
      pageIndex += 1;
      const pageNumberParam = cfg.pageNumberParam || 'page_index';
      const response = await apiCall(
        resource,
        { ...baseBiz, [pageNumberParam]: pageIndex, page_size: cfg.pageSize },
        accessToken,
        rateKey,
      );
      pages += 1;
      const rows = extractJstRows(response, resource);
      fetched += rows.length;
      const mapped = rows
        .map(row => mapJstRecord(resource, row))
        .filter((row): row is JstRecordInput => !!row);
      if (mapped.length > 0) {
        const count = await upsertJstRecords(tenantOwner, connection, resource, mapped);
        written += count;
        upserted += count;
      }
      if (rows.length === 0) {
        mayHaveMore = false;
        break;
      }
      const hasNext = jstPayloadHasNext(response, rows.length, effectivePageSize(response, cfg.pageSize));
      if (hasNext === false) {
        mayHaveMore = false;
        break;
      }
      if (hasNext === null) {
        // 无 has_next 字段时，仅当本页满页才继续请求下一页。
        mayHaveMore = rows.length >= effectivePageSize(response, cfg.pageSize);
        if (!mayHaveMore) break;
      } else {
        mayHaveMore = true;
      }
    }
    if (mayHaveMore) {
      throw new Error(`同步超过单次上限 ${maxPages} 页，已中止且未推进游标，请缩短初次同步范围或提高 JST_MAX_PAGES_PER_RESOURCE`);
    }
    return written;
  };

  try {
    if (!cfg.useTimeWindow) {
      await runPages({});
    } else {
      const initialDays = positiveInt(process.env.JST_INITIAL_SYNC_DAYS, 7, 1, 7);
      const runWindows = async (override?: { cursorEnd?: string; initialDays?: number }) => {
        const windows = syncTimeWindows({
          nowMs: nowMs - Math.max(0, cfg.timeWindowEndLagMs || 0),
          cursorEnd: override?.cursorEnd !== undefined ? override.cursorEnd : (cursor?.cursorEnd || ''),
          initialDays: override?.initialDays ?? initialDays,
        });
        for (const window of windows) {
          await runPages({
            [cfg.timeBeginParam || 'modified_begin']: chineseTime(window.begin),
            [cfg.timeEndParam || 'modified_end']: chineseTime(window.end),
          });
        }
      };

      if (needsOrderBackfill) {
        // 老账号可能已有 7 天游标；用独立版本标记补跑一次更长的订单历史窗口，兼容所有平台订单。
        await runWindows({ cursorEnd: '', initialDays: orderBackfillDays });
      } else if (!cursor?.cursorEnd && cfg.fullSnapshotOnFirstSync) {
        try {
          // 商品、店铺商品、库存属于当前快照：首次优先全量分页，避免只同步近 7 天导致旧资料空白。
          await runPages({});
        } catch (err) {
          if (
            pages === 0
            && fetched === 0
            && err instanceof JstApiError
            && (err.code === 130 || err.code === 140)
          ) {
            // 某些账号/接口版本强制要求时间窗，自动回退到近 7 天增量窗口。
            await runWindows();
          } else {
            throw err;
          }
        }
      } else {
        await runWindows();
      }
    }
    await saveJstCursor(
      tenantOwner,
      connection.connection_id,
      resource,
      chineseTime(nowMs),
    );
    if (needsOrderBackfill && orderBackfillMarker) {
      await store.forceUpsertDataset(orderBackfillMarker, '1', '', nowMs).catch(() => { /* 下次同步重试回补 */ });
    }
    await finishJstSyncLog(logId, {
      status: 'success',
      fetched,
      upserted,
      message: pages > 1 ? `完成 ${pages} 页同步` : '同步完成',
    });
    return { resource, status: 'success', fetched, upserted, pages };
  } catch (err: any) {
    const message = String(err?.message || '同步失败').slice(0, 1000);
    await saveJstCursor(
      tenantOwner,
      connection.connection_id,
      resource,
      cursor?.cursorEnd || '',
      message,
    ).catch(() => { /* ignore */ });
    await finishJstSyncLog(logId, {
      status: 'error',
      fetched,
      upserted,
      error: message,
    }).catch(() => { /* ignore */ });
    return {
      resource,
      status: 'error',
      fetched,
      upserted,
      pages,
      error: message,
      apiCode: err instanceof JstApiError ? err.code : undefined,
    };
  }
}

async function performJstSync(
  tenantOwner: string,
  originalConnection: JstConnectionRow,
  options: JstSyncOptions,
): Promise<JstSyncResult> {
  const now = options.now || Date.now;
  const startedAt = now();
  const action = options.action || 'manual';
  const requested = (options.resources && options.resources.length > 0
    ? options.resources
    : JST_RESOURCES
  ).filter((resource, index, list) => JST_RESOURCES.includes(resource) && list.indexOf(resource) === index);
  if (requested.length === 0) throw errorWithStatus('没有可同步的聚水潭资源', 400);
  const jobLogId = await createJstSyncLog({
    tenantOwner,
    connectionId: originalConnection.connection_id,
    resource: 'all',
    action,
  });

  let connection = originalConnection;
  let accessToken: string;
  try {
    accessToken = await getJstAccessToken(connection, startedAt);
  } catch (err) {
    const finishedAt = now();
    const message = String((err as any)?.message || '授权不可用');
    const failedResult: JstSyncResult = {
      status: 'error',
      connectionId: connection.connection_id,
      startedAt,
      finishedAt,
      fetched: 0,
      upserted: 0,
      resources: requested.map(resource => ({
        resource,
        status: 'skipped',
        fetched: 0,
        upserted: 0,
        pages: 0,
        error: message,
      })),
    };
    await finishJstSyncLog(jobLogId, {
      status: 'error',
      fetched: 0,
      upserted: 0,
      error: message,
    }).catch(() => { /* ignore */ });
    return failedResult;
  }

  const apiCall = options.apiCall || ((resource, biz, token, rateKey) =>
    callJstApi(resource, biz, token, rateKey));
  const results: JstSyncResourceResult[] = [];
  let fatal: any = null;

  for (const resource of requested) {
    if (fatal) {
      results.push({
        resource,
        status: 'skipped',
        fetched: 0,
        upserted: 0,
        pages: 0,
        error: String(fatal?.message || '授权已失效'),
        apiCode: typeof fatal?.code === 'number' ? fatal.code : undefined,
      });
      continue;
    }
    const result = await syncOneResource({
      tenantOwner,
      connection,
      resource,
      accessToken,
      action,
      nowMs: now(),
      orderBackfillDays: positiveInt(options.orderBackfillDays, jstOrderBackfillDays(), 1, 365),
      apiCall,
    });
    results.push(result);
    if (result.status === 'error') {
      if (result.apiCode === 100) {
        fatal = new JstApiError(100, result.error || '聚水潭授权已过期');
        await markJstConnectionExpired(connection.connection_id).catch(() => { /* ignore */ });
      }
    } else if (resource === 'shop') {
      // 极少数授权响应没有 coid，店铺同步成功后立即用店铺记录补齐，后续资源沿用同一公司编号。
      const effective = await getJstConnectionForTenant(tenantOwner, connection.connection_id);
      if (effective) connection = effective;
      if (!connection.co_id) {
        const sample = await listJstRecords({
          tenantOwner,
          connectionId: connection.connection_id,
          resource: 'shop',
          limit: 1,
          offset: 0,
        }).catch(() => ({ rows: [] as any[] }));
        const coId = asText(sample.rows[0]?.raw?.co_id ?? sample.rows[0]?.raw?.coid, 64);
        if (coId) {
          const companyName = asText(
            sample.rows[0]?.raw?.company_name ?? sample.rows[0]?.raw?.co_name,
            255,
          ) || connection.company_name || `聚水潭公司 ${coId}`;
          await updateJstConnectionFields(connection.connection_id, { co_id: coId, company_name: companyName })
            .catch(() => { /* ignore */ });
          connection = { ...connection, co_id: coId, company_name: companyName };
        }
      }
    }
  }

  const succeeded = results.filter(item => item.status === 'success').length;
  const status: JstSyncResult['status'] = succeeded === results.length
    ? 'success'
    : succeeded > 0
      ? 'partial'
      : 'error';
  const finalResult: JstSyncResult = {
    status,
    connectionId: connection.connection_id,
    startedAt,
    finishedAt: now(),
    fetched: results.reduce((sum, item) => sum + item.fetched, 0),
    upserted: results.reduce((sum, item) => sum + item.upserted, 0),
    resources: results,
  };
  await finishJstSyncLog(jobLogId, {
    status: status === 'success' ? 'success' : 'error',
    fetched: finalResult.fetched,
    upserted: finalResult.upserted,
    message: `资源成功 ${succeeded}/${results.length}`,
    error: status === 'success' ? '' : '部分或全部资源同步失败，详情见对应资源日志',
  }).catch(() => { /* ignore */ });
  return finalResult;
}

/**
 * 增量同步入口。同一连接的并发调用会复用正在执行的 Promise，避免重复拉取与重复写日志。
 */
export function syncJstConnection(
  tenantOwner: string,
  connection: JstConnectionRow,
  options: JstSyncOptions = {},
): Promise<JstSyncResult> {
  if (!tenantOwner || !connection?.connection_id) {
    return Promise.reject(errorWithStatus('缺少租户或聚水潭连接', 400));
  }
  const lockKey = `${tenantOwner}:${connection.connection_id}`;
  const running = activeSyncs.get(lockKey);
  if (running) return running;
  const task = performJstSync(tenantOwner, connection, options)
    .finally(() => {
      if (activeSyncs.get(lockKey) === task) activeSyncs.delete(lockKey);
    });
  activeSyncs.set(lockKey, task);
  return task;
}
