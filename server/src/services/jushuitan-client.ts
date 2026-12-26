import crypto from 'crypto';

export type JstApiResource =
  | 'shop'
  | 'product'
  | 'shop_sku'
  | 'inventory'
  | 'order'
  | 'outbound'
  | 'refund'
  | 'distributor';

export interface JstApiResponse {
  code: number;
  msg?: string;
  data?: any;
}

export interface JstTokenResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  coId: string;
  scope: string;
  companyName: string;
}

const RESOURCE_SUFFIX: Record<JstApiResource, string> = {
  shop: '/shops/query',
  product: '/sku/query',
  shop_sku: '/skumap/query',
  inventory: '/inventory/query',
  order: '/orders/single/query',
  outbound: '/orders/out/simple/query',
  refund: '/refund/single/query',
  distributor: '/api/drp/inneropen/partner/supplier/querymychannel',
};

function config() {
  const prefixRaw = String(process.env.JST_API_PREFIX || '/open').trim();
  const prefix = prefixRaw === '/openErp' ? '/openErp' : '/open';
  return {
    appKey: String(process.env.JST_APP_KEY || '').trim(),
    appSecret: String(process.env.JST_APP_SECRET || '').trim(),
    apiBase: String(process.env.JST_SERVER_URL || 'https://openapi.jushuitan.com').replace(/\/+$/, ''),
    openWebBase: String(process.env.JST_OPENWEB_URL || 'https://openweb.jushuitan.com').replace(/\/+$/, ''),
    prefix,
    timeoutMs: Math.max(3_000, Math.min(60_000, Number(process.env.JST_HTTP_TIMEOUT_MS) || 20_000)),
  };
}

export function isJstAppConfigured(): boolean {
  const cfg = config();
  return !!(cfg.appKey && cfg.appSecret);
}

export function jstPublicConfig() {
  const cfg = config();
  return {
    appConfigured: !!(cfg.appKey && cfg.appSecret),
    apiBase: cfg.apiBase,
    openWebBase: cfg.openWebBase,
    apiPrefix: cfg.prefix,
  };
}

export class JstApiError extends Error {
  code: number;
  status: number;
  retryable: boolean;

  constructor(code: number, message: string, status = 502) {
    super(message);
    this.name = 'JstApiError';
    this.code = Number(code) || -1;
    this.status = status;
    this.retryable = [150, 199, 200, -1].includes(this.code);
  }
}

/**
 * 聚水潭官方签名：
 * secret + 按 key ASCII 升序拼接的 key/value，空值与 sign 不参与，MD5 32 位小写。
 */
export function signJstParams(
  params: Record<string, unknown>,
  appSecret: string,
): string {
  const keys = Object.keys(params)
    .filter(key => key !== 'sign')
    .sort();
  let source = String(appSecret || '');
  for (const key of keys) {
    const raw = params[key];
    if (raw === undefined || raw === null) continue;
    const value = String(raw);
    if (value === '') continue;
    source += key + value;
  }
  return crypto.createHash('md5').update(source, 'utf8').digest('hex');
}

export function verifyJstSignedParams(params: Record<string, unknown>): boolean {
  const cfg = config();
  if (!cfg.appKey || !cfg.appSecret) return false;
  if (String(params.app_key || '') !== cfg.appKey) return false;
  const supplied = String(params.sign || '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(supplied)) return false;
  const expected = signJstParams(params, cfg.appSecret);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(supplied, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function buildJstAuthorizeUrl(input: {
  state: string;
  timestamp?: number;
}): string {
  const cfg = config();
  if (!cfg.appKey || !cfg.appSecret) {
    throw Object.assign(new Error('未配置 JST_APP_KEY / JST_APP_SECRET'), { status: 503 });
  }
  const params: Record<string, string> = {
    app_key: cfg.appKey,
    timestamp: String(Math.floor((input.timestamp || Date.now()) / 1000)),
    charset: 'utf-8',
    state: String(input.state || ''),
  };
  params.sign = signJstParams(params, cfg.appSecret);
  const query = Object.entries(params)
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
  return `${cfg.openWebBase}/auth?${query}`;
}

function getFetch(): any {
  const fetchImpl = (globalThis as any).fetch;
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('当前 Node.js 运行环境不支持 fetch，请升级到 Node.js 18+'), { status: 500 });
  }
  return fetchImpl;
}

async function postForm(
  url: string,
  params: Record<string, string>,
  fetchImpl?: any,
): Promise<JstApiResponse> {
  const cfg = config();
  const body = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  timer.unref?.();
  try {
    const response = await (fetchImpl || getFetch())(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new JstApiError(-1, `聚水潭返回了无法解析的响应（HTTP ${response.status}）`, 502);
    }
    if (!response.ok && (parsed == null || typeof parsed !== 'object')) {
      throw new JstApiError(-1, `聚水潭接口请求失败（HTTP ${response.status}）`, 502);
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new JstApiError(-1, '聚水潭响应格式无效', 502);
    }
    return {
      code: Number(parsed.code),
      msg: String(parsed.msg || parsed.message || '').slice(0, 500),
      data: parsed.data,
    };
  } catch (err: any) {
    if (err instanceof JstApiError) throw err;
    const timedOut = err?.name === 'AbortError';
    throw new JstApiError(-1, timedOut ? '请求聚水潭超时' : '无法连接聚水潭开放平台', timedOut ? 504 : 502);
  } finally {
    clearTimeout(timer);
  }
}

function tokenErrorMessage(code: number, fallback: string): string {
  switch (code) {
    case 10: return '聚水潭签名校验失败，请检查应用密钥配置';
    case 100: return '聚水潭授权已过期，请租户主账号重新授权';
    case 110: return '服务器 IP 不在聚水潭白名单中';
    case 130: return '聚水潭请求参数不能为空';
    case 140: return '聚水潭请求参数不符合规范';
    case 180: return '服务器时间与聚水潭标准时间相差超过 10 分钟';
    case 190: return '聚水潭应用未获得该接口权限';
    case 199: return '聚水潭接口并发调用过高，请稍后重试';
    case 200: return '聚水潭接口调用频次超过限制，请稍后重试';
    default: return fallback || `聚水潭接口返回错误（code=${code}）`;
  }
}

function redactSecrets(message: string, secrets: string[]): string {
  let safe = String(message || '');
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    safe = safe.split(secret).join('[REDACTED]');
  }
  return safe.slice(0, 500);
}

export async function exchangeJstAuthorizationCode(
  code: string,
  fetchImpl?: any,
): Promise<JstTokenResult> {
  const cfg = config();
  if (!cfg.appKey || !cfg.appSecret) {
    throw Object.assign(new Error('未配置 JST_APP_KEY / JST_APP_SECRET'), { status: 503 });
  }
  if (!String(code || '').trim()) {
    throw Object.assign(new Error('缺少聚水潭授权 code'), { status: 400 });
  }
  const params: Record<string, string> = {
    app_key: cfg.appKey,
    timestamp: String(Math.floor(Date.now() / 1000)),
    grant_type: 'authorization_code',
    charset: 'utf-8',
    code: String(code).trim(),
  };
  params.sign = signJstParams(params, cfg.appSecret);
  const result = await postForm(`${cfg.apiBase}/openWeb/auth/accessToken`, params, fetchImpl);
  if (Number(result.code) !== 0) {
    const message = redactSecrets(
      tokenErrorMessage(Number(result.code), result.msg || ''),
      [cfg.appSecret, String(code || '')],
    );
    throw new JstApiError(result.code, message, 502);
  }
  const data = result.data || {};
  const accessToken = String(data.access_token || '');
  const refreshToken = String(data.refresh_token || '');
  const expiresIn = Math.max(0, Math.floor(Number(data.expires_in) || 0));
  if (!accessToken || !expiresIn) {
    throw new JstApiError(-1, '聚水潭授权响应缺少 access_token 或 expires_in', 502);
  }
  return {
    accessToken,
    refreshToken,
    expiresIn,
    coId: String(data.coid ?? data.co_id ?? '').trim(),
    scope: String(data.scope || '').trim().slice(0, 64),
    companyName: String(data.company_name ?? data.companyName ?? data.co_name ?? '').trim().slice(0, 255),
  };
}

interface LimitBucket {
  active: number;
  starts: number[];
}

const limitBuckets = new Map<string, LimitBucket>();
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function acquireRateSlot(key: string): Promise<() => void> {
  const bucketKey = String(key || 'global');
  let bucket = limitBuckets.get(bucketKey);
  if (!bucket) {
    bucket = { active: 0, starts: [] };
    limitBuckets.set(bucketKey, bucket);
  }
  while (true) {
    const now = Date.now();
    bucket.starts = bucket.starts.filter(ts => now - ts < 60_000);
    if (bucket.active < 5 && bucket.starts.length < 100) {
      bucket.active += 1;
      bucket.starts.push(now);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        bucket!.active = Math.max(0, bucket!.active - 1);
      };
    }
    const waitForConcurrency = bucket.active >= 5 ? 50 : 1000;
    const oldest = bucket.starts[0] || Date.now();
    const waitForMinute = bucket.starts.length >= 100 ? Math.max(100, 60_000 - (now - oldest)) : 0;
    await sleep(Math.min(5_000, Math.max(waitForConcurrency, waitForMinute)));
  }
}

export function jstApiPath(resource: JstApiResource): string {
  return `${config().prefix}${RESOURCE_SUFFIX[resource]}`;
}

/**
 * 只允许服务端白名单资源名，不接受浏览器传入任意 URL 或 path。
 */
export async function callJstApi(
  resource: JstApiResource,
  biz: Record<string, unknown>,
  accessToken: string,
  rateKey: string,
  fetchImpl?: any,
): Promise<JstApiResponse> {
  const cfg = config();
  if (!cfg.appKey || !cfg.appSecret) {
    throw Object.assign(new Error('未配置 JST_APP_KEY / JST_APP_SECRET'), { status: 503 });
  }
  if (!accessToken) {
    throw Object.assign(new Error('聚水潭连接缺少访问令牌，请重新授权'), { status: 401 });
  }
  if (!Object.prototype.hasOwnProperty.call(RESOURCE_SUFFIX, resource)) {
    throw Object.assign(new Error('不支持的聚水潭资源类型'), { status: 400 });
  }

  const release = await acquireRateSlot(rateKey);
  try {
    const params: Record<string, string> = {
      app_key: cfg.appKey,
      access_token: accessToken,
      timestamp: String(Math.floor(Date.now() / 1000)),
      version: '2',
      charset: 'utf-8',
      biz: JSON.stringify(biz || {}),
    };
    params.sign = signJstParams(params, cfg.appSecret);
    const response = await postForm(`${cfg.apiBase}${jstApiPath(resource)}`, params, fetchImpl);
    if (Number(response.code) !== 0) {
      const message = redactSecrets(
        tokenErrorMessage(Number(response.code), response.msg || ''),
        [accessToken, cfg.appSecret],
      );
      throw new JstApiError(response.code, message);
    }
    return response;
  } finally {
    release();
  }
}

export function extractJstRows(response: JstApiResponse, resource: JstApiResource): any[] {
  const payload = response?.data;
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  const keys: Record<JstApiResource, string[]> = {
    shop: ['shops', 'datas', 'list'],
    product: ['skus', 'items', 'datas', 'list'],
    shop_sku: ['items', 'skus', 'skumaps', 'datas', 'list'],
    inventory: ['inventories', 'stocks', 'items', 'datas', 'list'],
    order: ['orders', 'datas', 'list'],
    outbound: ['outs', 'orders', 'datas', 'list'],
    refund: ['refunds', 'aftersales', 'as_list', 'datas', 'list'],
    distributor: ['channel_vos', 'channels', 'datas', 'items', 'list', 'distributor_list', 'drp_list'],
  };
  for (const key of keys[resource]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  for (const value of Object.values(payload)) {
    if (Array.isArray(value)) return value as any[];
  }
  return [];
}

export function jstPayloadHasNext(response: JstApiResponse, rowCount: number, pageSize: number): boolean | null {
  const data = response?.data;
  if (data && typeof data === 'object' && typeof data.has_next === 'boolean') return data.has_next;
  if (data && typeof data === 'object' && typeof data.hasNext === 'boolean') return data.hasNext;
  if (rowCount < pageSize) return false;
  return null;
}
