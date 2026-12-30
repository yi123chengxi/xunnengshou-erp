import { API_BASE } from './apiBase';

/**
 * 网页端只保存“已登录”非敏感标记；真正的 JWT 放在 HttpOnly Cookie 中，JavaScript 不可读取。
 * Bearer/localStorage 仅保留给小程序和打印客户端，不再写入浏览器 localStorage。
 */
export function markBrowserSession(token?: string): void {
  try {
    localStorage.setItem('authSession', '1');
    // 本地预览是 localhost:3005 → localhost:3000 的跨端口请求，浏览器默认不会发送 Cookie。
    // 仅开发模式保留 Bearer 回退；生产构建 NODE_ENV=production，始终只使用 HttpOnly Cookie。
    if (process.env.NODE_ENV === 'development' && token) localStorage.setItem('token', token);
    else localStorage.removeItem('token');
  } catch { /* ignore */ }
}

export function hasBrowserSession(): boolean {
  try { return localStorage.getItem('authSession') === '1' || !!localStorage.getItem('token'); } catch { return false; }
}

export function clearBrowserSession(): void {
  try {
    localStorage.removeItem('authSession');
    localStorage.removeItem('token');
  } catch { /* ignore */ }
  try {
    void fetch(`${API_BASE}/auth/logout`, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => { /* 页面退出场景允许静默失败 */ });
  } catch { /* ignore */ }
}

/**
 * 平滑迁移旧网页会话：旧版 Bearer 请求会被服务端自动换取 HttpOnly Cookie，
 * 并下发非敏感 xns_session_hint；前端确认后删除历史 localStorage JWT。
 */
export function installLegacySessionMigration(): void {
  if (typeof window === 'undefined') return;
  let cleaned = false;
  const migrate = () => {
    if (cleaned) return;
    try {
      const cookieReady = document.cookie.split(';').some(part => part.trim() === 'xns_session_hint=1');
      if (cookieReady && localStorage.getItem('token')) {
        localStorage.removeItem('token');
        localStorage.setItem('authSession', '1');
        cleaned = true;
      }
    } catch { /* ignore */ }
  };
  const timer = window.setInterval(migrate, 750);
  window.setTimeout(() => window.clearInterval(timer), 60_000);
  migrate();
}
