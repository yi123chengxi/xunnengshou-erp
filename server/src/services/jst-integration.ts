import crypto from 'crypto';
import {
  createJstOAuthState,
  consumeJstOAuthState,
  findJstConnectionByCoId,
  getJstConnectionForTenant,
  markJstConnectionExpired,
  newJstConnectionId,
  revokeJstConnection,
  saveJstConnection,
  updateJstConnectionFields,
  type JstConnectionRow,
} from '../database/jst-store';
import {
  buildJstAuthorizeUrl,
  callJstApi,
  exchangeJstAuthorizationCode,
  extractJstRows,
  isJstAppConfigured,
  JstApiError,
  verifyJstSignedParams,
} from './jushuitan-client';
import {
  decryptJstSecret,
  encryptJstSecret,
  isJstTokenEncryptionConfigured,
} from './jst-token-crypto';

export interface JstConnectionPublic {
  connectionId: string;
  coId: string;
  companyName: string;
  status: string;
  tokenExpiresAt: number;
  tokenExpired: boolean;
  scope: string;
  authorizedBy: string;
  authorizedAt: number;
  updatedAt: number;
  lastError: string;
}

function errorWithStatus(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

function isConnectionExpired(connection: JstConnectionRow, now = Date.now()): boolean {
  return Number(connection.token_expires_at || 0) > 0
    && Number(connection.token_expires_at) <= now;
}

export function toPublicJstConnection(connection: JstConnectionRow, now = Date.now()): JstConnectionPublic {
  return {
    connectionId: connection.connection_id,
    coId: connection.co_id,
    companyName: connection.company_name || (connection.co_id ? `聚水潭公司 ${connection.co_id}` : '聚水潭授权公司'),
    status: isConnectionExpired(connection, now) && connection.status === 'active' ? 'expired' : connection.status,
    tokenExpiresAt: connection.token_expires_at,
    tokenExpired: isConnectionExpired(connection, now),
    scope: connection.scope,
    authorizedBy: connection.authorized_by,
    authorizedAt: connection.authorized_at,
    updatedAt: connection.updated_at,
    lastError: connection.last_error,
  };
}

export function assertJstReady(): void {
  if (!isJstAppConfigured()) {
    throw errorWithStatus('未配置 JST_APP_KEY / JST_APP_SECRET', 503);
  }
  if (!isJstTokenEncryptionConfigured()) {
    throw errorWithStatus('未配置有效的 JST_TOKEN_ENCRYPTION_KEY，不能保存授权令牌', 503);
  }
}

export async function createJstAuthorizationUrl(
  tenantOwner: string,
  username: string,
): Promise<{ url: string; expiresAt: number; requestedAt: number; connectionId: string }> {
  assertJstReady();
  if (!tenantOwner || !username) throw errorWithStatus('未登录', 401);
  const state = crypto.randomBytes(32).toString('base64url');
  const connectionId = newJstConnectionId();
  const now = Date.now();
  const ttlMs = 15 * 60_000;
  await createJstOAuthState({
    state,
    tenantOwner,
    username,
    connectionId,
    ttlMs,
  });
  return {
    url: buildJstAuthorizeUrl({ state, timestamp: now }),
    expiresAt: now + ttlMs,
    requestedAt: now,
    connectionId,
  };
}

function scalarQuery(input: Record<string, unknown>): Record<string, string> {
  const allowed = new Set(['app_key', 'code', 'state', 'sign']);
  const out: Record<string, string> = Object.create(null);
  for (const [key, raw] of Object.entries(input || {})) {
    if (!allowed.has(key)) {
      throw errorWithStatus('聚水潭授权回调包含未知参数', 400);
    }
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw) || typeof raw === 'object') {
      throw errorWithStatus('聚水潭授权回调参数格式无效', 400);
    }
    out[key] = String(raw);
  }
  return out;
}

function companyNameFromTokenAndShops(
  tokenName: string,
  coId: string,
  shops: any[],
  fallbackName = '',
): string {
  if (tokenName) return tokenName.slice(0, 255);
  for (const shop of shops) {
    const candidate = shop?.company_name ?? shop?.companyName ?? shop?.co_name ?? shop?.seller_company_name;
    if (candidate && String(candidate).trim()) return String(candidate).trim().slice(0, 255);
  }
  if (fallbackName) return fallbackName.slice(0, 255);
  return coId ? `聚水潭公司 ${coId}` : '聚水潭授权公司';
}

/**
 * 聚水潭 OAuth 回调处理。调用方必须先把公开回调路由挂在 verifyJWT 之前；
 * 本函数自行验证平台签名、一次性 state 和 code，不接受任何租户参数。
 */
export async function completeJstOAuthCallback(input: {
  query: Record<string, unknown>;
  fetchImpl?: any;
  now?: () => number;
}): Promise<JstConnectionPublic> {
  assertJstReady();
  const params = scalarQuery(input.query || {});
  if (!verifyJstSignedParams(params)) {
    throw errorWithStatus('聚水潭授权回调签名无效', 400);
  }
  const code = String(params.code || '').trim();
  const state = String(params.state || '').trim();
  if (!code || !state) throw errorWithStatus('聚水潭授权回调缺少 code 或 state', 400);

  const stateRow = await consumeJstOAuthState(state);
  if (!stateRow) throw errorWithStatus('授权链接已过期或已被使用，请重新发起授权', 400);

  const token = await exchangeJstAuthorizationCode(code, input.fetchImpl);
  let shops: any[] = [];
  if (!token.coId) {
    try {
      const shopResult = await callJstApi(
        'shop',
        { page_index: 1, page_size: 100 },
        token.accessToken,
        `conn:${stateRow.connectionId}`,
        input.fetchImpl,
      );
      shops = extractJstRows(shopResult, 'shop');
    } catch (err) {
      // 店铺权限或暂时网络故障不应吞掉已经成功换到的 Token；后续可继续重试同步。
      if (err instanceof JstApiError && err.code === 100) {
        throw errorWithStatus('聚水潭授权令牌无效，请重新授权', 502);
      }
    }
  }
  const firstShop = shops.find(item => item && typeof item === 'object');
  const coId = token.coId
    || String(firstShop?.co_id ?? firstShop?.coid ?? '').trim();
  const existing = coId
    ? await findJstConnectionByCoId(stateRow.tenantOwner, coId)
    : undefined;
  const connectionId = existing?.connection_id || stateRow.connectionId;
  const now = (input.now || Date.now)();
  const companyName = companyNameFromTokenAndShops(
    token.companyName || '',
    coId,
    shops,
    existing?.company_name || '',
  );

  const saved = await saveJstConnection({
    connectionId,
    tenantOwner: stateRow.tenantOwner,
    coId,
    companyName,
    appKey: String(process.env.JST_APP_KEY || '').trim(),
    accessTokenEnc: encryptJstSecret(token.accessToken),
    refreshTokenEnc: encryptJstSecret(token.refreshToken),
    tokenExpiresAt: now + token.expiresIn * 1000,
    scope: token.scope,
    status: 'active',
    authorizedBy: stateRow.username,
    authorizedAt: now,
  });
  return toPublicJstConnection(saved, now);
}

export async function getJstAccessToken(
  connection: JstConnectionRow,
  now = Date.now(),
): Promise<string> {
  if (connection.status !== 'active') {
    throw errorWithStatus(connection.status === 'expired'
      ? '聚水潭授权已过期，请租户主账号重新授权'
      : '聚水潭连接已解除授权', 409);
  }
  if (isConnectionExpired(connection, now)) {
    await markJstConnectionExpired(connection.connection_id);
    throw errorWithStatus('聚水潭授权已过期，请租户主账号重新授权', 409);
  }
  if (!connection.access_token_enc) {
    throw errorWithStatus('聚水潭连接没有可用令牌，请重新授权', 409);
  }
  return decryptJstSecret(connection.access_token_enc);
}

export async function testJstConnection(
  tenantOwner: string,
  connectionId: string,
  fetchImpl?: any,
): Promise<{ ok: true; shopCountReturned: number; firstShopName: string }> {
  assertJstReady();
  const connection = await getJstConnectionForTenant(tenantOwner, connectionId);
  if (!connection) throw errorWithStatus('聚水潭连接不存在', 404);
  try {
    const accessToken = await getJstAccessToken(connection);
    const result = await callJstApi(
      'shop',
      { page_index: 1, page_size: 1 },
      accessToken,
      `conn:${connection.connection_id}`,
      fetchImpl,
    );
    const rows = extractJstRows(result, 'shop');
    await updateJstConnectionFields(connection.connection_id, { status: 'active', last_error: '' });
    return {
      ok: true,
      shopCountReturned: rows.length,
      firstShopName: String(rows[0]?.shop_name || '').slice(0, 200),
    };
  } catch (err: any) {
    if (err instanceof JstApiError && err.code === 100) {
      await markJstConnectionExpired(connection.connection_id);
    } else {
      await updateJstConnectionFields(connection.connection_id, {
        last_error: String(err?.message || '连接测试失败').slice(0, 1000),
      }).catch(() => { /* ignore */ });
    }
    throw err;
  }
}

export async function revokeTenantJstConnection(
  tenantOwner: string,
  connectionId: string,
): Promise<boolean> {
  return revokeJstConnection(tenantOwner, connectionId);
}
