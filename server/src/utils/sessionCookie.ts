import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { getJwtSecret } from './jwtSecret';
import { getTokenVersionSync } from '../services/authVersions';

export const SESSION_COOKIE = 'xns_session';
export const SESSION_HINT_COOKIE = 'xns_session_hint';

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  String(header || '').split(';').forEach((part) => {
    const at = part.indexOf('=');
    if (at <= 0) return;
    const key = part.slice(0, at).trim();
    const raw = part.slice(at + 1).trim();
    if (!key) return;
    try { out[key] = decodeURIComponent(raw); } catch { out[key] = raw; }
  });
  return out;
}

function validSessionToken(token: string): string | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, getJwtSecret()) as any;
    const username = String(payload?.username || '');
    if (!username) return null;
    if (getTokenVersionSync(username) !== Number(payload?.tv ?? 0)) return null;
    return token;
  } catch {
    return null;
  }
}

/**
 * 读取合法的浏览器/客户端会话令牌：优先 Bearer（小程序、打印客户端），
 * Bearer 缺失或无效时回退 HttpOnly Cookie（网页端）。
 */
export function readSessionToken(req: Request): string | null {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) {
    const bearer = validSessionToken(header.slice(7).trim());
    if (bearer) return bearer;
  }
  const cookies = parseCookies(String(req.headers.cookie || ''));
  return validSessionToken(cookies[SESSION_COOKIE] || '');
}

function maxAgeMs(): number {
  const raw = String(process.env.JWT_EXPIRES_IN || '7d').trim();
  const m = raw.match(/^(\d+)([smhd])$/i);
  if (!m) return 7 * 24 * 60 * 60 * 1000;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 's') return n * 1000;
  if (unit === 'm') return n * 60 * 1000;
  if (unit === 'h') return n * 60 * 60 * 1000;
  return n * 24 * 60 * 60 * 1000;
}

/**
 * Cookie 的 Secure 只能由「本次请求实际是否走 HTTPS」决定，绝不能用 NODE_ENV 判定。
 * 两台服务器的 NODE_ENV 都是 production（实测：测试机 /send-device-code 返回的是「生产回退」文案），
 * 而测试机只有 HTTP 入口（IP 直连，Nginx 仅 listen 80，不做 301→HTTPS）。网页端会话已改为
 * Cookie-only（生产构建下不再把 JWT 写入 localStorage），此时若下发带 Secure 的 Cookie，
 * 浏览器会直接丢弃它：登录接口本身返回成功，但紧接着的每一个鉴权请求都没有凭证，
 * 服务端 401 → 前端拦截器清会话跳 /login，表现为「登录后立马被弹回登录页」。
 * app.set('trust proxy', 1) 已开启，req.secure 会正确反映 Nginx 透传的 X-Forwarded-Proto，
 * 因此生产走 HTTPS 时仍为 Secure，行为不变。需要强制约束时可用 COOKIE_SECURE=true/false 覆盖。
 */
export function resolveCookieSecure(env: NodeJS.ProcessEnv, secureRequest: boolean): boolean {
  const override = String(env.COOKIE_SECURE || '').trim().toLowerCase();
  if (override === 'true') return true;
  if (override === 'false') return false;
  return !!secureRequest;
}

/** 本次请求是否为 HTTPS（含 Nginx 反代透传的 X-Forwarded-Proto，依赖 trust proxy 设置）。 */
function isSecureRequest(req: Request): boolean {
  try { return !!req.secure; } catch { return false; }
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  if (!token) return;
  const secure = resolveCookieSecure(process.env, isSecureRequest(req));
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs(),
  });
  // 非敏感提示 Cookie，只供前端确认“浏览器已持有 HttpOnly 会话”，用于清理历史 localStorage JWT。
  res.cookie(SESSION_HINT_COOKIE, '1', {
    httpOnly: false,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs(),
  });
}

export function clearSessionCookie(req: Request, res: Response): void {
  const secure = resolveCookieSecure(process.env, isSecureRequest(req));
  const base = { path: '/', secure, sameSite: 'lax' as const };
  res.clearCookie(SESSION_COOKIE, { ...base, httpOnly: true });
  res.clearCookie(SESSION_HINT_COOKIE, { ...base, httpOnly: false });
}

/** 旧网页会话平滑迁移：有效 Bearer 请求自动换取 HttpOnly Cookie。 */
export function adoptBearerSession(req: Request, res: Response, next: NextFunction): void {
  try {
    const cookies = parseCookies(String(req.headers.cookie || ''));
    if (!cookies[SESSION_COOKIE]) {
      const header = String(req.headers.authorization || '');
      if (header.startsWith('Bearer ')) {
        const token = validSessionToken(header.slice(7).trim());
        if (token) setSessionCookie(req, res, token);
      }
    }
  } catch { /* Cookie 迁移失败不影响原 Bearer 鉴权 */ }
  next();
}
