/**
 * 本机设备凭证持久化（登录「新设备验证」的主锚点）
 *
 * 背景：服务端在短信验证通过时签发随机 deviceToken，浏览器持有它即可在 90 天内免验证登录，
 * 换网络（出口 IP 变化）也不再被拦。早期只写 localStorage 一份，而本系统 localStorage 常年被
 * 业务数据（图片块/页面缓存）逼近配额，写满时 setItem 静默失败；一旦这份凭证丢失，就只剩
 * 「出口 IP 精确匹配」这一弱锚点，表现为「同一台电脑同一个浏览器，昨天验证过今天又要验证码」。
 *
 * 因此改为 localStorage + Cookie 双写、双读：两者是相互独立的配额与清理路径，任一份存活即可免验证；
 * 读到 Cookie 时回填 localStorage，读到 localStorage 时不动 Cookie（避免每页都写）。
 * 落盘结果如实返回布尔，调用方据此提示，不再出现「静默失败 → 下次被拦却不知原因」的无解循环。
 */
import { safeSetItem } from './storageQuota';

/** 凭证形状与服务端一致：64 位十六进制（randomBytes(32)），放宽到 40–128 位以兼容轮换 */
export const DEVICE_TOKEN_SHAPE = /^[0-9a-f]{40,128}$/;
/** 与服务端 sys_trusted_devices 的 90 天硬轮回对齐，Cookie 不晚于服务端失效 */
export const DEVICE_TOKEN_TTL_S = 90 * 24 * 60 * 60;

export const deviceTokenKeyOf = (username: string) => `login_device_token_${username}`;
export const deviceTokenCookieOf = (username: string) => `login_dt_${encodeURIComponent(username)}`;

const writeDeviceTokenCookie = (username: string, token: string) => {
  try {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${deviceTokenCookieOf(username)}=${token}; path=/; max-age=${DEVICE_TOKEN_TTL_S}; SameSite=Lax${secure}`;
  } catch { /* Cookie 被禁用：仍有 localStorage 一份，或由调用方如实提示 */ }
};

const readDeviceTokenCookie = (username: string): string => {
  try {
    const name = deviceTokenCookieOf(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    const tk = m ? decodeURIComponent(m[1]) : '';
    return DEVICE_TOKEN_SHAPE.test(tk) ? tk : '';
  } catch { return ''; }
};

/** 读本机设备凭证：以 localStorage 为准，缺失/损坏时回落 Cookie 并回填，两份都无才返回空串 */
export function getDeviceToken(username: string): string {
  if (!username) return '';
  let tk = '';
  try { tk = String(localStorage.getItem(deviceTokenKeyOf(username)) || '').trim(); } catch { tk = ''; }
  if (DEVICE_TOKEN_SHAPE.test(tk)) return tk;
  const ck = readDeviceTokenCookie(username);
  if (ck) { try { safeSetItem(deviceTokenKeyOf(username), ck); } catch { /* ignore */ } }
  return ck;
}

/**
 * 落盘服务端下发的设备凭证（双写）。返回是否至少有一份真正写入成功：
 * localStorage 写失败时以 Cookie 实读结果为准，两份都不成才返回 false。
 */
export function saveDeviceToken(username: string, token: unknown): boolean {
  const tk = String(token || '').trim();
  if (!username || !DEVICE_TOKEN_SHAPE.test(tk)) return false;
  let ok = false;
  try { ok = safeSetItem(deviceTokenKeyOf(username), tk); } catch { ok = false; }
  writeDeviceTokenCookie(username, tk);
  return ok || readDeviceTokenCookie(username) === tk;
}

// 注：退出登录不清这份凭证 —— 凭证只代表「本机已通过一次短信验证」，
// 清掉会让同机下次登录重新弹验证码，正是要修的问题；服务端 90 天硬轮回负责收敛有效期。
