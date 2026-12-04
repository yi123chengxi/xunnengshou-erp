/**
 * 旧版回退通道（前端产物双代投递）
 *
 * nginx 按 cookie fm_ui 做 map：prev → /client/build-prev（上一代产物），默认 → /client/build（当前版）。
 * 部署脚本（server-update.sh）在覆盖前把当前版移为 build-prev，保证旧版通道恒可用。
 * 租户经顶栏用户菜单自助「返回旧版」继续正式使用；旧版页面顶部横幅可一键「返回新版」。
 *
 * 兼容契约：后端对「当前前端 + 上一代前端」同时兼容（API 只增不改、旧同步通道保留至少一个版本周期）；
 * 涉及存储换轨的发版须同版交付读写桥接（见 server/src/routes/sync.routes.ts 的 workflow 桥接段），
 * 保证旧版期间写入的数据回新版后不丢。
 */

export const UI_CHANNEL_COOKIE = 'fm_ui';

/** 构建号：CI 构建注入 REACT_APP_BUILD_ID=github.sha；本地开发回退标识 */
export const BUILD_ID: string = process.env.REACT_APP_BUILD_ID || 'local-dev';

export type UiChannel = 'prev' | 'current';

export function getUiChannel(): UiChannel {
  try {
    const hit = document.cookie.split(';').some(c => c.trim() === `${UI_CHANNEL_COOKIE}=prev`);
    return hit ? 'prev' : 'current';
  } catch { return 'current'; }
}

export const isPrevUi = (): boolean => getUiChannel() === 'prev';

/** 切换版本通道并整页重载（cookie 作用域为整站，30 天有效；返回新版即清除） */
export function switchUiChannel(channel: UiChannel): void {
  try {
    if (channel === 'prev') {
      document.cookie = `${UI_CHANNEL_COOKIE}=prev; path=/; max-age=2592000; SameSite=Lax`;
    } else {
      document.cookie = `${UI_CHANNEL_COOKIE}=; path=/; max-age=0`;
    }
  } catch { /* ignore */ }
  window.location.reload();
}
