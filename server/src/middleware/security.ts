/**
 * 基础安全中间件（不引入额外 npm 依赖，避免 CI 的 npm ci 因 lockfile 未更新失败）：
 * - securityHeaders：通用安全响应头（禁止 MIME 嗅探、禁止被第三方 iframe 嵌入等）
 * - corsGuard：CORS 白名单（同源请求不受影响；跨域仅放行 file:// 打印客户端 / 环境变量白名单，
 *   localhost 只在服务端本身走回环地址时豁免）
 * - csrfGuard：状态变更请求的来源校验（网页端会话改为 HttpOnly Cookie 后新增）
 * - rateLimit：进程内固定窗口限流（单实例部署足够；多实例需换共享存储）
 */
import { Request, Response, NextFunction } from 'express';

// ============ 安全响应头 ============

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  // 仅在确实走 HTTPS 时下发 HSTS（Nginx 反代场景看 X-Forwarded-Proto），避免内网 HTTP 部署被锁死
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '');
  if (proto.split(',')[0].trim() === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
}

// ============ CORS 白名单 ============

const blockedLogAt = new Map<string, number>();

function envOrigins(): string[] {
  return String(process.env.CORS_ORIGINS || '')
    .split(',')
    .map(s => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

function isLocalDevOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch {
    return false;
  }
}

/** 服务端自身是否正被回环地址访问（本地/自建实例）；生产公网域名或公网 IP 下为 false。 */
function isLoopbackHost(host: string): boolean {
  const h = hostOf(host);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/**
 * localhost 豁免的必要条件：服务端本身也被回环地址访问。
 * 只看 Origin 是否为 localhost 是不够的 —— 那等于允许受害者机器上任一本地页面（其它开发服务、
 * 桌面应用起的 http 服务、被劫持的本地端口）拿它当来源，对生产站点的登录会话发起写操作并读到
 * CORS 响应。生产站点下的 localhost 来源必须写进 CORS_ORIGINS 显式声明才放行。
 */
function isLocalDevExempt(origin: string, selfHost: string): boolean {
  return isLoopbackHost(selfHost) && isLocalDevOrigin(origin);
}

export function isAllowedOrigin(origin: string, req: Request): boolean {
  if (process.env.NODE_ENV !== 'production') return true; // 开发/自建环境保持宽松，避免本地调试被拦
  if (process.env.CORS_ALLOW_ANY === '1') return true; // 应急开关：白名单配错时可临时放开
  // Origin: null 只放行打印客户端（Electron file://）与更新器实际调用的路径：
  // 无条件放行 null 等于向任意 sandboxed iframe 开放跨域读权（P2 收紧）
  if (origin === 'null') {
    return isOpaqueOriginPath(req.path);
  }
  if (isLocalDevExempt(origin, req.hostname || String(req.headers.host || ''))) return true;
  return envOrigins().includes(origin.replace(/\/$/, ''));
}

/** Origin 为不透明值（file:// / sandboxed iframe）时仍应放行的路径，与 corsGuard 共用同一份口径 */
function isOpaqueOriginPath(path: string): boolean {
  return path.startsWith('/print/') || path.startsWith('/api/print/') || path.startsWith('/downloads/');
}

/**
 * 取来源标识的「主机名」而不是整条 origin：Cookie 不按端口隔离（同一主机的 80/3000/8443
 * 共享同一份 xns_session），因此 CSRF 的有效边界是主机名相同与否，端口差异不构成攻击面，
 * 强校端口只会把「开发机 3000 页面调 3001 接口」这类正常同源用法打掉。
 * 同时兼容传入裸 Host 头（无协议）。
 */
function hostOf(value: string): string {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (!raw.includes('://')) return stripPort(raw);
  try {
    return new URL(raw).hostname;
  } catch {
    return '';
  }
}

/**
 * 去掉裸 host（无协议）的尾随端口：中括号 IPv6（[::1]:3000）取括号内内容；
 * 非中括号形式只在“整串只有一个冒号且后段纯数字”时才当端口，避免把裸 IPv6（::1）切坏。
 * 不做这一步会把 '127.0.0.1:3000' 当成主机名，与 Origin 的主机名永远对不上。
 */
function stripPort(raw: string): string {
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : raw;
  }
  const i = raw.lastIndexOf(':');
  if (i > 0 && raw.indexOf(':') === i && /^\d+$/.test(raw.slice(i + 1))) return raw.slice(0, i);
  return raw;
}

/**
 * CORS 白名单守卫（替代原先全放开的 cors()）：
 * 同源请求不依赖 CORS 响应头，因此不在白名单里的跨域来源只会被浏览器拦截，不会影响本系统页面。
 */
export function corsGuard(req: Request, res: Response, next: NextFunction): void {
  const origin = String(req.headers.origin || '');
  if (!origin) { next(); return; }

  if (isAllowedOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With,X-Username');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
    return;
  }

  // 未放行的跨域来源：记录（同来源 5 分钟最多一条），预检直接拒绝
  const now = Date.now();
  if (now - (blockedLogAt.get(origin) || 0) > 5 * 60_000) {
    blockedLogAt.set(origin, now);
    console.warn(`[security] 已拦截未在白名单的跨域来源 ${origin}（如需放行请配置环境变量 CORS_ORIGINS）`);
  }
  if (req.method === 'OPTIONS') { res.status(403).end(); return; }
  next();
}

// ============ CSRF 来源校验 ============

export interface CsrfProbe {
  method: string;
  path: string;
  /** 服务端看到的本站主机名（req.hostname，已按 trust proxy 取 X-Forwarded-Host） */
  host: string;
  /** Origin 头原值，可能为空 */
  origin?: string;
  /** 是否携带 Authorization: Bearer（小程序 / 打印客户端 / 本地客户端） */
  hasBearer?: boolean;
}

/**
 * 「本次状态变更请求是否可信任其来源」的唯一裁决点（抽成纯函数，便于对全部客户端形态做回归断言）。
 *
 * 为何需要它：网页端会话已从 localStorage 里的 Bearer 改为 HttpOnly Cookie（xns_session）后，
 * verifyJWT 经 readSessionToken() 开始接受浏览器会自动携带的凭证，于是 CSRF 从「不适用」变成一个需要
 * 主动封住的类别。现有防线并不等价：corsGuard 只决定响应能否被跨域读到，并不阻止请求被服务端执行
 * （未白名单的来源照样 next()，仅 OPTIONS 预检被拒）；sameSite:'lax' 挡住了跨站 POST 携带 Cookie，
 * 但挡不住“一旦新增会写的 GET”或未来浏览器 SameSite 语义变化。
 *
 * 只校 Origin、不引入 Referer 作为补充判定的理由：现代浏览器对所有 POST（含同源）都发 Origin，
 * 而 Referer 受 Referrer-Policy 裁剪，小程序（servicewechat.com）与部分客户端的 Referer 必然跨站，
 * 拿 Referer 做判定会直接误杀存量业务，属于不可接受的回归。
 *
 * 四条放行进路都是实测在用、不能被破的形态，因此采「默认严格、只对确实无法判定的形态回退」：
 *   1) 安全方法（GET/HEAD/OPTIONS）不校验 —— CSRF 的破坏面只存在于状态变更；
 *   2) 携带 Bearer 则放行 —— Bearer 不由浏览器跨站自动附加（HttpOnly Cookie 才是），无法被 CSRF 利用；
 *   3) 无 Origin 头则放行 —— 微信小程序、Electron 主进程、curl/健康检查均不发 Origin，强校等于断业务；
 *   4) 非生产环境与 CORS_ALLOW_ANY=1 保持宽松，与 isAllowedOrigin 同口径，避免本地调试被拦。
 * 其余情况：主机名必须与本站一致，或命中 CORS_ORIGINS 白名单；localhost 来源只在本站自己
 * 被回环地址访问时才豁免（与 isAllowedOrigin 同口径），否则一律 403。
 *
 * 同主机但端口/协议不同仍算同源是有意的取舍：Cookie 既不按端口隔离也不按协议隔离，端口差异
 * 不构成 CSRF 攻击面，而强校端口会把「同机 3000 页面调 3001 接口」这类合法入口打掉。
 */
export function isCsrfAllowed(env: NodeJS.ProcessEnv, p: CsrfProbe): { ok: boolean; reason: string } {
  const method = String(p.method || '').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return { ok: true, reason: 'safe-method' };
  if (String(env.NODE_ENV || '') !== 'production') return { ok: true, reason: 'non-production' };
  if (String(env.CORS_ALLOW_ANY || '') === '1') return { ok: true, reason: 'cors-allow-any' };
  if (p.hasBearer) return { ok: true, reason: 'bearer-not-auto-attached' };

  const origin = String(p.origin || '').trim();
  if (!origin) return { ok: true, reason: 'no-origin-non-browser' };
  if (origin === 'null') {
    return isOpaqueOriginPath(String(p.path || ''))
      ? { ok: true, reason: 'opaque-origin-print-path' }
      : { ok: false, reason: 'opaque-origin' };
  }
  const self = hostOf(p.host);
  const from = hostOf(origin);
  if (!from) return { ok: false, reason: 'malformed-origin' };
  if (self && from === self) return { ok: true, reason: 'same-site' };
  if (isLocalDevExempt(origin, self)) return { ok: true, reason: 'local-dev' };
  const allow = String(env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (allow.includes(origin.replace(/\/$/, ''))) return { ok: true, reason: 'cors-allowlist' };
  return { ok: false, reason: 'cross-site-origin' };
}

const csrfBlockedAt = new Map<string, number>();

/**
 * 状态变更请求的 CSRF 闸。挂在 corsGuard 之后、业务路由之前；
 * 拒绝时只回 403 与原因码，不回显任何站点配置或白名单内容。
 */
export function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  const verdict = isCsrfAllowed(process.env, {
    method: req.method,
    path: req.path,
    host: req.hostname || String(req.headers.host || ''),
    origin: String(req.headers.origin || ''),
    hasBearer: /^Bearer\s+\S/i.test(String(req.headers.authorization || '')),
  });
  if (verdict.ok) { next(); return; }

  // 同一来源 5 分钟最多一条，避免被刷日志
  const tag = `${verdict.reason}|${String(req.headers.origin || '')}`;
  const now = Date.now();
  if (now - (csrfBlockedAt.get(tag) || 0) > 5 * 60_000) {
    csrfBlockedAt.set(tag, now);
    console.warn(`[security] 已拦截来源异常的 ${req.method} ${req.path}（${verdict.reason}）`);
  }
  res.status(403).json({ code: 403, message: '请求来源不被允许，请从本系统页面内操作' });
}

// ============ 进程内限流 ============

interface Bucket { count: number; resetAt: number; }

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  name: string;
  message?: string;
}

function clientIp(req: Request): string {
  // app.set('trust proxy', 1) 已由 Express 解析 X-Forwarded-For，避免直接信任客户端伪造头
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function rateLimit(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();
  const { windowMs, max, name } = options;
  const message = options.message || '操作过于频繁，请稍后再试';

  // 定期清理过期桶，避免长期运行内存膨胀
  const timer = setInterval(() => {
    const now = Date.now();
    buckets.forEach((b, k) => { if (b.resetAt <= now) buckets.delete(k); });
  }, Math.max(windowMs, 60_000));
  if (typeof (timer as any).unref === 'function') (timer as any).unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = `${name}:${clientIp(req)}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count++;
    if (b.count > max) {
      const retryAfter = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ code: 429, message });
      return;
    }
    next();
  };
}
