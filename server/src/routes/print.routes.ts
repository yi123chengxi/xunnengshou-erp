/**
 * 打印任务 REST API
 *
 * POST /api/print/render       — 存储打印 HTML，返回可访问 URL（免鉴权）
 * GET  /api/print/render/:id   — 获取存储的打印 HTML（免鉴权）
 * POST /api/print/job          — 提交打印任务（需 JWT）
 * GET  /api/print/job/:id      — 查询任务状态（需 JWT）
 * GET  /api/print/printers     — 获取当前租户在线打印机列表（需 JWT）
 */
import { Router, Request, Response } from 'express';
import { execFile } from 'child_process';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { verifyJWT, JWTPayload } from './auth.routes';
import { readSyncUser } from '../middleware/syncGuard';
import { getJwtSecret } from '../utils/jwtSecret';
import { createJob, getJob } from '../ws/print-job-store';
import {
  sendPrintJob,
  getTenantPrinters,
  getTenantClientCount,
  cancelPrintJob,
  notifyPrintClients,
} from '../ws/print-ws';
import { companyIndex, rootOfAccount } from './cooperation.routes';
import {
  getPrintNotification,
  listPrintNotifications,
  markPrintNotification,
  shouldFallbackPrintNotificationToRoot,
  storePrintNotification,
} from '../services/printNotificationInbox';
import {
  backfillPendingRechargeNotifications,
  confirmRechargeFromPrintClient,
  getPrintNotificationDetail,
} from '../services/printNotificationActions';
import {
  getPrintNotificationSettings,
  isPrintNotificationEnabledForType,
  PRINT_NOTIFICATION_SETTING_ITEMS,
  savePrintNotificationSettings,
} from '../services/printNotificationPreferences';

const router = Router();

// ============ 打印 HTML 渲染存储（P1 任务10：JWT 提交 + 短时签名 + 一次性 + CSP） ============
interface RenderEntry { html: string; createdAt: number; expiresAt: number; tenantId: string; userId: string; used: boolean; }
const renderStore = new Map<string, RenderEntry>();
// 每 5 分钟清理已过期条目
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of renderStore) { if (v.expiresAt < now) renderStore.delete(k); }
}, 5 * 60 * 1000).unref?.();

const RENDER_URL_TTL_MS = 5 * 60 * 1000;       // 签名 URL 5 分钟过期
const RENDER_MAX_HTML_BYTES = 2 * 1024 * 1024; // 单次打印 HTML ≤ 2MB
const RENDER_MAX_PER_TENANT = 50;              // 单租户活跃渲染条目上限（防内存被打爆）
// 渲染页 CSP：禁脚本/外部资源，仅允许同源与 data:/https: 图片、内联样式（打印版式靠内联 style）
const RENDER_CSP = "default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const renderSig = (id: string, exp: number): string =>
  crypto.createHmac('sha256', getJwtSecret() + ':print').update(`${id}.${exp}`).digest('base64url');

/** 单租户活跃渲染条目超限时淘汰最旧的（fail-safe，不阻断合法打印） */
function evictTenantRenders(tenantId: string): void {
  const mine: [string, RenderEntry][] = [];
  for (const [k, v] of renderStore) if (v.tenantId === tenantId) mine.push([k, v]);
  if (mine.length < RENDER_MAX_PER_TENANT) return;
  mine.sort((a, b) => a[1].createdAt - b[1].createdAt);
  for (let i = 0; i <= mine.length - RENDER_MAX_PER_TENANT; i++) renderStore.delete(mine[i][0]);
}

/**
 * 打印任务 URL 白名单校验（P1 任务10）：
 * 仅允许 http/https，host 必须与服务端 SERVER_PUBLIC_URL（或当前请求 host）一致，
 * 且 pathname 以 /api/print/render/ 开头 —— 杜绝把打印客户端当作 SSRF 跳板去加载任意站点/内网地址。
 */
function isSafePrintRenderUrl(raw: unknown, reqHost: string): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (!u.pathname.startsWith('/api/print/render/')) return false;
  const allowedHosts = new Set<string>();
  const pub = String(process.env.SERVER_PUBLIC_URL || '').replace(/\/+$/, '');
  if (pub) { try { allowedHosts.add(new URL(pub).host); } catch { /* 非法 SERVER_PUBLIC_URL 忽略 */ } }
  if (reqHost) allowedHosts.add(reqHost.replace(/\/+$/, ''));
  return allowedHosts.size > 0 && allowedHosts.has(u.host);
}

/**
 * POST /api/print/render —— 存储打印 HTML，返回短时签名 URL（供打印客户端加载）
 * P1 任务10：必须持 JWT（渲染内容绑定租户，便于限额与审计）；HTML ≤2MB；5 分钟过期；单租户限额淘汰。
 */
router.post('/render', (req: Request, res: Response) => {
  const jwtUser = readSyncUser(req) as unknown as JWTPayload | null;
  if (!jwtUser) { res.status(401).json({ code: 401, message: '未登录或登录已过期，无法生成打印内容' }); return; }
  const { html } = req.body;
  if (!html || typeof html !== 'string') { res.status(400).json({ code: 400, message: 'html 不能为空' }); return; }
  if (Buffer.byteLength(html, 'utf8') > RENDER_MAX_HTML_BYTES) {
    res.status(413).json({ code: 413, message: '打印内容超过 2MB 上限' }); return;
  }
  const tenantId = String((jwtUser as any).owner || jwtUser.username || '');
  evictTenantRenders(tenantId);
  const id = uuidv4();
  const now = Date.now();
  const exp = now + RENDER_URL_TTL_MS;
  renderStore.set(id, { html, createdAt: now, expiresAt: exp, tenantId, userId: String(jwtUser.username || ''), used: false });
  // 使用 SERVER_PUBLIC_URL 确保打印客户端能访问（而非浏览器请求的 host，后者可能是 localhost）
  const baseUrl = process.env.SERVER_PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  res.json({ code: 0, data: { id, url: `${baseUrl}/api/print/render/${id}?exp=${exp}&sig=${renderSig(id, exp)}` } });
});

/**
 * GET /api/print/render/:id —— 验签取打印 HTML（打印客户端加载）
 * P1 任务10：签名/过期不符 403；一次性（取后即焚）；响应带 CSP + nosniff，杜绝渲染页执行脚本/加载外部资源。
 */
router.get('/render/:id', (req: Request, res: Response) => {
  const exp = Number(req.query.exp) || 0;
  const sig = String(req.query.sig || '');
  const expect = renderSig(req.params.id, exp);
  // timingSafeEqual 要求等长：先比长度避免异常型 500
  if (!exp || !sig || Date.now() > exp || sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) {
    res.status(403).json({ code: 403, message: '打印链接已过期或签名无效' });
    return;
  }
  const entry = renderStore.get(req.params.id);
  if (!entry || entry.used || entry.expiresAt < Date.now()) {
    res.status(404).json({ code: 404, message: '打印内容已过期或不存在' });
    return;
  }
  // 一次性：取后即焚，打印后链接立即失效（防存储型 XSS 链接被反复回访/爬取）
  renderStore.delete(req.params.id);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', RENDER_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(entry.html);
});

/**
 * GET /api/print/printers-public?owner=<租户名>
 * P1 任务10：改为必须持 JWT；仅允许查询本人/本租户主账号的打印机（dev 可查任意），
 * 查询他司一律返回空列表，杜绝任意登录者枚举全站打印机清单。
 */
router.get('/printers-public', (req: Request, res: Response) => {
  const jwtUser = readSyncUser(req) as unknown as JWTPayload | null;
  if (!jwtUser) { res.status(401).json({ code: 401, message: '未认证' }); return; }
  const requested = String(req.query.owner || '').trim();
  const self = String(jwtUser.username || '');
  const ownerAcct = String((jwtUser as any).owner || self);
  const allowed = jwtUser.role === 'dev' || !requested || requested === self || requested === ownerAcct;
  const owner = allowed ? (requested || ownerAcct) : '';
  const printers = owner ? getTenantPrinters(owner) : [];
  res.json({ code: 0, data: { printers, clientCount: owner ? getTenantClientCount(owner) : 0 } });
});

// ============ 服务端本机打印机枚举（30s 缓存） ============
let localPrinterCache: { ts: number; printers: { name: string; isDefault: boolean }[] } | null = null;
function getLocalPrinters(): Promise<{ name: string; isDefault: boolean }[]> {
  if (localPrinterCache && Date.now() - localPrinterCache.ts < 30000) return Promise.resolve(localPrinterCache.printers);
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_Printer | Select-Object Name,Default | ConvertTo-Json -Compress'],
      { timeout: 8000, windowsHide: true }, (err, stdout) => {
        let list: { name: string; isDefault: boolean }[] = [];
        if (!err && stdout) {
          try {
            const j = JSON.parse(stdout);
            const arr = Array.isArray(j) ? j : [j];
            list = arr.map((x: any) => ({ name: String(x.Name || ''), isDefault: Boolean(x.Default) })).filter(x => x.name);
          } catch { /* 解析失败返回空列表 */ }
        }
        localPrinterCache = { ts: Date.now(), printers: list };
        resolve(list);
      });
  });
}

/**
 * GET /api/print/local-printers
 * P1 任务10：改为必须持 JWT（服务端本机打印机清单不再对匿名暴露）。
 */
router.get('/local-printers', (req: Request, res: Response) => {
  const jwtUser = readSyncUser(req) as unknown as JWTPayload | null;
  if (!jwtUser) { res.status(401).json({ code: 401, message: '未认证' }); return; }
  getLocalPrinters().then(printers => {
    res.json({ code: 0, data: { printers, source: 'server' } });
  });
});

/**
 * POST /api/print/job
 * 提交打印任务，通过 WebSocket 转发给租户的打印客户端
 * 安全收口：必须持有效 JWT（Web 登录后 request 拦截器已附令牌、Electron 打印客户端亦有 JWT）；
 * tenantId 以令牌为准，body.username 仅允许为调用者本人/本人公司主账号，
 * 否则匹名可把任意内容投递给受害租户的在线打印机
 */
router.post('/job', (req: Request, res: Response) => {
  // 本路由在 router.use(verifyJWT) 之前，req.user 不会被填充；主动解析令牌（必须）
  const jwtUser = readSyncUser(req) as unknown as JWTPayload | null;
  if (!jwtUser) {
    res.status(401).json({ code: 401, message: '未登录或登录已过期，无法提交打印任务' });
    return;
  }
  const { type, content, printerName, copies, username } = req.body;
  // 租户标识优先 body.username（Web 端子账号会话以主账号名义打印），缺省时用令牌 owner/username；
  // 下方一致性校验保证 body.username 只能是调用者自己/自己公司主账号
  const tenantId = String(username || '') || String((jwtUser as any).owner || jwtUser.username || '');
  if (!tenantId) {
    res.status(400).json({ code: 400, message: '缺少租户标识（JWT 或 username）' });
    return;
  }
  // 持令牌时校验中递租户一致性：仅允许投给自己/自己公司主账号的打印客户端
  if (String(username || '') && String(username) !== jwtUser.username && String(username) !== String((jwtUser as any).owner || '')) {
    res.status(403).json({ code: 403, message: '无权向其他租户的打印客户端投递任务' });
    return;
  }

  // 参数校验
  if (!type || !['url', 'pdf'].includes(type)) {
    res.status(400).json({ code: 400, message: 'type 必须为 url 或 pdf' });
    return;
  }
  if (!content || typeof content !== 'string') {
    res.status(400).json({ code: 400, message: 'content 不能为空' });
    return;
  }
  // P1 任务10：URL 类任务必须指向本服务的 /api/print/render/ 短时签名地址（防 SSRF/加载任意站点）；
  // PDF 类任务 base64 解码后约算 ≤20MB（防超大负载打爆打印客户端内存）
  if (type === 'url') {
    if (!isSafePrintRenderUrl(content, String(req.get('host') || ''))) {
      res.status(400).json({ code: 400, message: '打印 URL 非法：仅允许本服务的渲染地址' });
      return;
    }
  } else if (type === 'pdf') {
    const approxBytes = Math.floor((content.length * 3) / 4);
    if (approxBytes > 20 * 1024 * 1024) {
      res.status(413).json({ code: 413, message: 'PDF 打印内容超过 20MB 上限' });
      return;
    }
  }

  // 检查是否有在线客户端
  const clientCount = getTenantClientCount(tenantId);
  if (clientCount === 0) {
    res.status(503).json({
      code: 503,
      message: '当前租户无在线打印客户端，请先启动打印客户端并登录',
    });
    return;
  }

  // 创建任务
  const job = createJob({
    tenantId,
    type,
    content,
    printerName,
    copies,
  });

  // 通过 WebSocket 下发
  const sent = sendPrintJob(tenantId, job);
  if (!sent) {
    job.status = 'failed';
    job.error = 'WebSocket 发送失败';
    res.status(503).json({
      code: 503,
      message: '打印任务下发失败，客户端连接异常',
      taskId: job.id,
    });
    return;
  }

  res.json({
    code: 0,
    data: { taskId: job.id, status: 'pending' },
    message: '打印任务已提交',
  });
});

/**
 * POST /api/print/job/:id/cancel
 * 取消打印任务：必须持有效 JWT，body.username 必须与令牌同租户（与 /job 同口径）
 */
router.post('/job/:id/cancel', (req: Request, res: Response) => {
  const jwtUser = readSyncUser(req) as unknown as JWTPayload | null;
  if (!jwtUser) {
    res.status(401).json({ code: 401, message: '未登录或登录已过期' });
    return;
  }
  const { username } = req.body;
  const tenantId = String(username || '') || String((jwtUser as any).owner || jwtUser.username || '');
  if (!tenantId) {
    res.status(400).json({ code: 400, message: '缺少 username' });
    return;
  }
  if (String(username || '') && String(username) !== jwtUser.username && String(username) !== String((jwtUser as any).owner || '')) {
    res.status(403).json({ code: 403, message: '无权取消其他租户的打印任务' });
    return;
  }
  const sent = cancelPrintJob(tenantId, req.params.id);
  if (sent) {
    res.json({ code: 0, message: '取消指令已发送' });
  } else {
    res.status(503).json({ code: 503, message: '无在线打印客户端' });
  }
});

/**
 * POST /api/print/notify
 * 向指定财务负责人的在线打印客户端发送业务提醒。
 * 目标账号必须与申请人属于同一租户，避免跨租户弹窗骚扰。
 */
router.post('/notify', async (req: Request, res: Response) => {
  const jwtUser = readSyncUser(req) as unknown as JWTPayload | null;
  if (!jwtUser) {
    res.status(401).json({ code: 401, message: '未登录或登录已过期' });
    return;
  }
  const targetUsername = String(req.body?.username || '').trim();
  const title = String(req.body?.title || '').trim().slice(0, 120);
  const body = String(req.body?.body || '').trim().slice(0, 500);
  if (!targetUsername || !title || !body) {
    res.status(400).json({ code: 400, message: '缺少通知目标、标题或内容' });
    return;
  }
  try {
    let sameTenant = jwtUser.role === 'dev' || targetUsername === jwtUser.username;
    const idx = await companyIndex();
    const actorRoot = rootOfAccount(idx, jwtUser.username)
      || String((jwtUser as any).owner || jwtUser.username);
    const targetRoot = rootOfAccount(idx, targetUsername) || targetUsername;
    if (!sameTenant) {
      sameTenant = actorRoot === targetRoot;
    }
    if (!sameTenant) {
      res.status(403).json({ code: 403, message: '无权向其他租户发送打印客户端通知' });
      return;
    }
    const sourceData = req.body?.data && typeof req.body.data === 'object' ? req.body.data : {};
    const data: Record<string, unknown> = {};
    [
      'type', 'recordKey', 'eventId', 'url', 'shopName', 'amount', 'applicant', 'applicantName',
      'platform', 'deadlineAt', 'escalateAt',
    ].forEach((key) => {
      const value = (sourceData as any)[key];
      if (typeof value === 'string') {
        const maxLength = key === 'url' ? 2048 : key === 'recordKey' || key === 'type' || key === 'eventId' ? 191 : 200;
        data[key] = value.trim().slice(0, maxLength);
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        data[key] = value;
      }
    });
    const inboxOwner = targetRoot || targetUsername;
    if (!(await isPrintNotificationEnabledForType(targetUsername, inboxOwner, data.type))) {
      res.json({ code: 0, data: { sent: 0, online: false, disabled: true } });
      return;
    }
    const pendingNotification = {
      id: `print-notify-${uuidv4()}`,
      title,
      body,
      createdAt: Date.now(),
      data,
    };
    const stored = await storePrintNotification(inboxOwner, targetUsername, pendingNotification);
    const notification = stored.notification;
    let sent = stored.shouldBroadcast ? notifyPrintClients(targetUsername, notification) : 0;
    // 提现任务只发给店铺负责人；负责人离线时不能改投主账号。
    // 充值审批/支付结果同样只发指定人；其他类型保留原回退逻辑，避免原有业务提醒静默丢失。
    if (
      stored.shouldBroadcast
      && shouldFallbackPrintNotificationToRoot(data.type, sent, targetRoot, targetUsername)
      && await isPrintNotificationEnabledForType(targetRoot, targetRoot, data.type)
    ) {
      sent = notifyPrintClients(targetRoot, notification);
    }
    res.json({ code: 0, data: { sent, online: sent > 0 } });
  } catch (err: any) {
    console.error('[print] notify error:', err?.message || err);
    res.status(500).json({ code: 500, message: '打印客户端通知发送失败' });
  }
});

// 其余打印接口都需要 JWT 认证
router.use(verifyJWT);

async function notificationOwner(req: Request): Promise<{ owner: string; username: string }> {
  const user = (req as any).user as JWTPayload;
  const username = String(user?.username || '');
  const idx = await companyIndex();
  const owner = rootOfAccount(idx, username) || String((user as any)?.owner || username);
  return { owner, username };
}

/** 打印客户端弹窗开关：读取当前账号设置与全部开关目录。 */
router.get('/settings', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await notificationOwner(req);
    const settings = await getPrintNotificationSettings(username, owner);
    res.json({ code: 0, data: { items: PRINT_NOTIFICATION_SETTING_ITEMS, settings } });
  } catch (error: any) {
    res.status(500).json({ code: 500, message: error?.message || '弹窗设置加载失败' });
  }
});

/** 打印客户端弹窗开关：按当前登录账号保存。 */
router.put('/settings', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await notificationOwner(req);
    const patch = req.body?.settings;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      res.status(400).json({ code: 400, message: '缺少弹窗设置内容' });
      return;
    }
    const settings = await savePrintNotificationSettings(username, owner, patch);
    res.json({ code: 0, data: { items: PRINT_NOTIFICATION_SETTING_ITEMS, settings } });
  } catch (error: any) {
    res.status(500).json({ code: 500, message: error?.message || '弹窗设置保存失败' });
  }
});

/** 当前账号可查看的打印客户端提醒与被通知表单。 */
router.get('/notifications', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await notificationOwner(req);
    const requested = String(req.query.status || 'pending');
    const status = (['pending', 'done', 'dismissed', 'all'].includes(requested) ? requested : 'pending') as any;
    const publicBase = String(
      process.env.SERVER_PUBLIC_URL || `${req.protocol}://${req.get('host') || ''}`,
    ).replace(/\/+$/, '');
    await backfillPendingRechargeNotifications(
      owner,
      username,
      `${publicBase}/purchaser/finance/shop-management`,
    );
    const list = await listPrintNotifications(owner, username, status);
    res.json({ code: 0, data: { list } });
  } catch (error: any) {
    res.status(500).json({ code: 500, message: error?.message || '提醒列表加载失败' });
  }
});

router.get('/notifications/:id/detail', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await notificationOwner(req);
    const detail = await getPrintNotificationDetail(owner, username, String(req.params.id || ''));
    if (!detail) {
      res.status(404).json({ code: 404, message: '提醒不存在或无权查看' });
      return;
    }
    res.json({ code: 0, data: detail });
  } catch (error: any) {
    const status = Number(error?.status) || 500;
    res.status(status).json({ code: status, message: error?.message || '提醒详情加载失败' });
  }
});

router.post('/notifications/:id/dismiss', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await notificationOwner(req);
    const existing = await getPrintNotification(owner, username, String(req.params.id || ''));
    if (!existing) {
      res.status(404).json({ code: 404, message: '提醒不存在或无权处理' });
      return;
    }
    const updated = await markPrintNotification(owner, username, String(req.params.id || ''), 'dismissed');
    if (!updated) {
      res.status(404).json({ code: 404, message: '提醒不存在或无权处理' });
      return;
    }
    res.json({ code: 0, data: updated });
  } catch (error: any) {
    res.status(500).json({ code: 500, message: error?.message || '提醒关闭失败' });
  }
});

router.post('/notifications/:id/confirm-recharge', async (req: Request, res: Response) => {
  try {
    const { owner, username } = await notificationOwner(req);
    const data = await confirmRechargeFromPrintClient(owner, username, String(req.params.id || ''), {
      bankAccountKey: req.body?.bankAccountKey,
      debitSubject: req.body?.debitSubject,
      creditSubject: req.body?.creditSubject,
    });
    res.json({ code: 0, data });
  } catch (error: any) {
    const status = Number(error?.status) || 500;
    res.status(status).json({ code: status, message: error?.message || '确认支付失败' });
  }
});

/**
 * GET /api/print/job/:id
 * 查询打印任务状态（仅能查询本租户的任务）
 */
router.get('/job/:id', (req: Request, res: Response) => {
  const user = (req as any).user as JWTPayload;
  const job = getJob(req.params.id);

  if (!job) {
    res.status(404).json({ code: 404, message: '任务不存在' });
    return;
  }

  // 租户隔离校验：任务归属为令牌本人或本人公司主账号（子账号会话以主账号名义打印时 tenantId 记为 owner）
  if (job.tenantId !== user.username && job.tenantId !== String((user as any).owner || '')) {
    res.status(403).json({ code: 403, message: '无权查看其他租户的打印任务' });
    return;
  }

  res.json({
    code: 0,
    data: {
      id: job.id,
      type: job.type,
      printerName: job.printerName,
      copies: job.copies,
      status: job.status,
      error: job.error || null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    },
  });
});

/**
 * GET /api/print/printers
 * 获取当前租户的在线打印机列表
 */
router.get('/printers', (req: Request, res: Response) => {
  const user = (req as any).user as JWTPayload;
  const printers = getTenantPrinters(user.username);
  res.json({
    code: 0,
    data: { printers, clientCount: getTenantClientCount(user.username) },
  });
});

export default router;
