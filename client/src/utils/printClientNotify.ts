/**
 * 打印客户端弹窗提醒通道
 *
 * 网页端把提醒（充值审批 / 收付申请待办）经服务端 /ws/print 推送到目标账号
 * 在线的「讯能手打印客户端」，由客户端以系统级弹窗呈现（浏览器关闭也能提醒）。
 * 服务端无在线客户端时返回 delivered=false，调用方静默忽略（网页通知仍走原通道）。
 */
import { API_BASE } from './apiBase';

/** 向目标账号的打印客户端推送弹窗提醒；失败/不在线一律返回 false 不抛错 */
export async function sendPrintClientPopup(
  targetUsername: string,
  payload: Record<string, any>,
): Promise<boolean> {
  try {
    if (!targetUsername) return false;
    const token = (() => { try { return localStorage.getItem('token') || ''; } catch { return ''; } })();
    const res = await fetch(`${API_BASE}/print/notify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ targetUsername, payload }),
    });
    const j = await res.json().catch(() => null);
    return !!(j && j.code === 0 && j.delivered);
  } catch {
    return false;
  }
}
