import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { currentSyncUser, type SyncUser } from '../middleware/syncGuard';
import { resolveCompanyRoot } from '../services/storageUsage';
import {
  getJstRecordTitleMap,
  getJstConnectionForTenant,
  getJstSyncSwitches,
  jstConnectionStats,
  listJstConnections,
  listJstRecords,
  listJstSyncLogs,
  setJstSyncSwitch,
  type JstResource,
} from '../database/jst-store';
import {
  completeJstOAuthCallback,
  createJstAuthorizationUrl,
  revokeTenantJstConnection,
  testJstConnection,
  toPublicJstConnection,
} from '../services/jst-integration';
import { isJstAppConfigured, jstPublicConfig } from '../services/jushuitan-client';
import { isJstTokenEncryptionConfigured } from '../services/jst-token-crypto';
import { JST_RESOURCES, jstOrderBackfillDays, syncJstConnection } from '../services/jst-sync';
import { applyJstDistributorNamesToOrderRows } from '../services/jst-distributor-map';
import { jstStatusCodeForStatus } from '../services/jst-status';

const router = Router();

const RESOURCE_LABELS: Record<JstResource, string> = {
  shop: '店铺',
  product: '普通商品',
  shop_sku: '店铺商品',
  inventory: '库存',
  order: '电商订单',
  outbound: '销售出库',
  refund: '退款售后',
  distributor: '分销商',
};

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

function fail(res: Response, err: any): void {
  const status = Math.max(400, Math.min(599, Number(err?.status) || 500));
  if (status >= 500) {
    // 只输出错误消息，绝不输出请求体、Token、Secret 或签名。
    console.error('[jst] request error:', String(err?.message || err).slice(0, 500));
  }
  res.status(status).json({
    code: status,
    message: String(err?.message || '聚水潭对接操作失败').slice(0, 500),
  });
}

function isResource(value: unknown): value is JstResource {
  return typeof value === 'string' && (JST_RESOURCES as string[]).includes(value);
}

function connectionIdOf(req: Request): string {
  return String(req.params.id || '').trim().slice(0, 64);
}

function callbackUrl(req: Request): string {
  const configured = String(process.env.JST_OAUTH_CALLBACK_URL || '').trim();
  if (configured) return configured;
  return `${req.protocol}://${req.get('host')}/api/jst/oauth/callback`;
}

async function actorOf(req: Request): Promise<{ owner: string; username: string; user: SyncUser }> {
  const user = currentSyncUser(req);
  if (!user?.username) throw Object.assign(new Error('未登录'), { status: 401 });
  const owner = await resolveCompanyRoot(user.username).catch(() => user.owner || user.username);
  return { owner, username: user.username, user };
}

async function mainAccountOf(req: Request): Promise<{ owner: string; username: string }> {
  const actor = await actorOf(req);
  if (actor.owner !== actor.username) {
    throw Object.assign(new Error('仅租户主账号可以授权、同步或解除聚水潭连接'), { status: 403 });
  }
  return { owner: actor.owner, username: actor.username };
}

// ============ 公开 OAuth 回调（必须位于 verifyJWT 之前） ============
router.get('/oauth/callback', async (req: Request, res: Response) => {
  noStore(res);
  try {
    await completeJstOAuthCallback({ query: req.query as Record<string, unknown> });
    // 聚水潭平台要求成功响应严格为 {"code":0}，否则未来 10 分钟会重试 10 次。
    res.status(200).json({ code: 0 });
  } catch (err: any) {
    // 不记录回调 query（可能含 code 与签名）。
    console.warn('[jst] OAuth 回调失败:', String(err?.message || '未知错误').slice(0, 300));
    const status = Number(err?.status) || 400;
    res.status(status).json({ code: status, message: String(err?.message || '授权回调失败').slice(0, 300) });
  }
});

// ============ 以下接口全部要求登录 ============
router.use(verifyJWT);
router.use((_req: Request, res: Response, next) => {
  noStore(res);
  next();
});

router.get('/status', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await actorOf(req);
    const connections = await listJstConnections(owner);
    const publicCfg = jstPublicConfig();
    const intervalRaw = Number(process.env.JST_SYNC_INTERVAL_MINUTES);
    res.json({
      code: 200,
      data: {
        appConfigured: isJstAppConfigured(),
        encryptionConfigured: isJstTokenEncryptionConfigured(),
        ready: isJstAppConfigured() && isJstTokenEncryptionConfigured(),
        canManage: owner === username,
        apiBase: publicCfg.apiBase,
        callbackUrl: callbackUrl(req),
        syncIntervalMinutes: Number.isFinite(intervalRaw)
          ? Math.max(1, Math.min(1440, Math.floor(intervalRaw)))
          : 5,
        initialSyncDays: Math.max(1, Math.min(7, Number(process.env.JST_INITIAL_SYNC_DAYS) || 7)),
        orderBackfillDays: jstOrderBackfillDays(),
        activeConnectionCount: connections.filter(item => item.status === 'active').length,
        connectionCount: connections.length,
        resources: JST_RESOURCES.map(resource => ({
          key: resource,
          label: RESOURCE_LABELS[resource],
        })),
      },
    });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/connections', async (req: Request, res: Response) => {
  try {
    const { owner } = await actorOf(req);
    const [connections, logs] = await Promise.all([
      listJstConnections(owner),
      listJstSyncLogs(owner, undefined, 300),
    ]);
    const latestByConnection = new Map<string, any>();
    for (const log of logs) {
      if (!latestByConnection.has(log.connection_id)) latestByConnection.set(log.connection_id, log);
    }
    const items = await Promise.all(connections.map(async connection => ({
      ...toPublicJstConnection(connection),
      stats: await jstConnectionStats(owner, connection.connection_id).catch(() => ({})),
      syncSettings: await getJstSyncSwitches(owner, connection.connection_id),
      lastSync: latestByConnection.get(connection.connection_id) || null,
    })));
    res.json({ code: 200, data: items });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/connections/authorize-url', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await mainAccountOf(req);
    const data = await createJstAuthorizationUrl(owner, username);
    res.json({ code: 200, data });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/connections/:id/test', async (req: Request, res: Response) => {
  try {
    const { owner } = await mainAccountOf(req);
    const data = await testJstConnection(owner, connectionIdOf(req));
    res.json({ code: 200, data });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/connections/:id/sync', async (req: Request, res: Response) => {
  try {
    const { owner } = await mainAccountOf(req);
    const connectionId = connectionIdOf(req);
    const connection = await getJstConnectionForTenant(owner, connectionId);
    if (!connection) {
      res.status(404).json({ code: 404, message: '聚水潭连接不存在' });
      return;
    }
    const publicConnection = toPublicJstConnection(connection);
    if (publicConnection.status !== 'active' || publicConnection.tokenExpired) {
      res.status(409).json({ code: 409, message: '聚水潭授权不可用，请租户主账号重新授权' });
      return;
    }
    const requestedResource = req.body?.resource;
    if (requestedResource !== undefined && requestedResource !== '' && !isResource(requestedResource)) {
      res.status(400).json({ code: 400, message: '不支持的聚水潭资源类型' });
      return;
    }
    const requestedList = Array.isArray(req.body?.resources) ? req.body.resources : [];
    if (requestedList.some((item: unknown) => !isResource(item))) {
      res.status(400).json({ code: 400, message: '同步分类中包含不支持的聚水潭资源类型' });
      return;
    }
    const explicitResources = Array.from(new Set<string>(
      requestedList.filter(isResource),
    )) as JstResource[];
    const enabledResources = JST_RESOURCES.filter(resource => {
      if (explicitResources.length > 0) return explicitResources.includes(resource);
      if (isResource(requestedResource)) return requestedResource === resource;
      return true;
    });
    let resources: JstResource[] = enabledResources;
    if (explicitResources.length === 0 && !isResource(requestedResource)) {
      const switches = await getJstSyncSwitches(owner, connectionId);
      resources = JST_RESOURCES.filter(resource => switches[resource] !== false);
    }
    if (resources.length === 0) {
      res.status(409).json({ code: 409, message: '请先至少打开一个同步分类开关' });
      return;
    }
    const task = syncJstConnection(owner, connection, {
      action: 'manual',
      resources,
    });
    // 大租户首次同步可能超过 Nginx 的 5 分钟代理超时，因此默认立即返回任务已启动，
    // 前端根据 /logs 中的 resource_type=all 主任务日志轮询完成状态。调试调用可传 wait=true。
    if (req.body?.wait === true) {
      const data = await task;
      res.json({ code: 200, data });
      return;
    }
    void task.catch((err: any) => {
      console.error('[jst] background manual sync failed:', String(err?.message || err).slice(0, 500));
    });
    res.status(202).json({
      code: 200,
      data: {
        started: true,
        connectionId,
        startedAt: Date.now(),
        resource: resources.length === 1 ? resources[0] : undefined,
        resources,
      },
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/connections/:id/sync-settings', async (req: Request, res: Response) => {
  try {
    const { owner } = await mainAccountOf(req);
    const connectionId = connectionIdOf(req);
    const connection = await getJstConnectionForTenant(owner, connectionId);
    if (!connection) {
      res.status(404).json({ code: 404, message: '聚水潭连接不存在' });
      return;
    }
    const resource = req.body?.resource;
    if (!isResource(resource) || typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ code: 400, message: '同步分类或开关状态无效' });
      return;
    }
    const syncSettings = await setJstSyncSwitch(owner, connectionId, resource, req.body.enabled);
    res.json({ code: 200, data: { connectionId, syncSettings } });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/connections/:id/revoke', async (req: Request, res: Response) => {
  try {
    const { owner } = await mainAccountOf(req);
    const connectionId = connectionIdOf(req);
    const connection = await getJstConnectionForTenant(owner, connectionId);
    if (!connection) {
      res.status(404).json({ code: 404, message: '聚水潭连接不存在' });
      return;
    }
    const revoked = await revokeTenantJstConnection(owner, connectionId);
    res.json({ code: 200, data: { revoked } });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/records', async (req: Request, res: Response) => {
  try {
    const { owner } = await actorOf(req);
    const resource = String(req.query.resource || '');
    if (!isResource(resource)) {
      res.status(400).json({ code: 400, message: 'resource 参数必须是有效的聚水潭资源类型' });
      return;
    }
    const data = await listJstRecords({
      tenantOwner: owner,
      resource,
      connectionId: String(req.query.connectionId || '').trim().slice(0, 64) || undefined,
      search: String(req.query.search || '').trim().slice(0, 191) || undefined,
      filters: resource === 'order' ? {
        soId: String(req.query.soId || '').trim().slice(0, 191) || undefined,
        oId: String(req.query.oId || '').trim().slice(0, 191) || undefined,
        outerSoId: String(req.query.outerSoId || '').trim().slice(0, 191) || undefined,
        shop: String(req.query.shop || '').trim().slice(0, 191) || undefined,
        platform: String(req.query.platform || '').trim().slice(0, 64) || undefined,
        status: jstStatusCodeForStatus(String(req.query.status || '').trim().slice(0, 64)) || undefined,
        distributorSource: String(req.query.distributorSource || '').trim().slice(0, 191) || undefined,
      } : undefined,
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
    });
    // 订单/退款接口的 drp_from 在部分记录中可能为空；按来源分销商编号从已同步的分销商资料回填名称。
    // 回填只作用于本次接口响应，不修改数据库原始记录（金额、商品、状态等均保持不变）。
    if ((resource === 'order' || resource === 'refund') && data.rows.length > 0) {
      try {
        const idsByConnection = new Map<string, Set<string>>();
        for (const row of data.rows) {
          const connectionId = String(row.connectionId || '').trim();
          const distributorId = String(row.raw?.drp_co_id_from ?? '').trim();
          if (!connectionId || !distributorId) continue;
          if (!idsByConnection.has(connectionId)) idsByConnection.set(connectionId, new Set());
          idsByConnection.get(connectionId)!.add(distributorId);
        }
        const namesByConnection = new Map<string, Map<string, string>>();
        await Promise.all(Array.from(idsByConnection.entries()).map(async ([connectionId, idSet]) => {
          const titleMap = await getJstRecordTitleMap({
            tenantOwner: owner,
            connectionId,
            resource: 'distributor',
            keys: Array.from(idSet),
          });
          namesByConnection.set(connectionId, titleMap);
        }));
        data.rows = applyJstDistributorNamesToOrderRows(data.rows, namesByConnection);
      } catch (err: any) {
        // 名称解析失败不能阻断列表读取；保留接口原有字段。
        console.warn('[jst] 分销商名称回填失败:', String(err?.message || err).slice(0, 300));
      }
    }
    res.json({ code: 200, data });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/logs', async (req: Request, res: Response) => {
  try {
    const { owner } = await actorOf(req);
    const data = await listJstSyncLogs(
      owner,
      String(req.query.connectionId || '').trim().slice(0, 64) || undefined,
      Number(req.query.limit) || 50,
    );
    res.json({ code: 200, data });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
