/**
 * 讯能手 ERP 本地打印客户端 — Electron 主进程
 *
 * 职责：
 *   1. 创建窗口（登录 → 主界面）
 *   2. 调用服务器 /api/auth/login 获取 JWT
 *   3. 连接 WebSocket，上报打印机列表，监听打印任务
 *   4. 静默打印（URL 或 PDF）
 *   5. 系统托盘 + 断线自动重连
 */
import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, dialog, screen, Notification } from 'electron';
import { autoUpdater } from 'electron-updater';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import crypto from 'crypto';
import WebSocket from 'ws';
import { v4 as uuid } from 'uuid';

// ============ 本地文件日志 ============
// 运行日志全量落盘到「文档/讯能手打印日志」，按天一个文件；仅保留最近 3 天，超期自动删除
const LOG_RETENTION_DAYS = 3;
let logDirCache = '';
let logDateKey = '';

function logDir(): string {
  if (!logDirCache) logDirCache = path.join(app.getPath('documents'), '讯能手打印日志');
  return logDirCache;
}

function dateKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 按文件名日期清理超过保留天数的日志（跨天写新文件时顺带执行）
function purgeOldLogs() {
  try {
    const dir = logDir();
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    for (const f of fs.readdirSync(dir)) {
      const m = /^print-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (!m) continue;
      const t = new Date(`${m[1]}T00:00:00`).getTime();
      if (!Number.isNaN(t) && (now - t) / 86_400_000 > LOG_RETENTION_DAYS) {
        try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ }
      }
    }
  } catch { /* 清理失败不影响主流程 */ }
}

function writeLog(level: string, text: string) {
  try {
    const now = new Date();
    const key = dateKey(now);
    if (key !== logDateKey) {
      fs.mkdirSync(logDir(), { recursive: true });
      logDateKey = key;
      purgeOldLogs();
    }
    const p = (n: number) => String(n).padStart(2, '0');
    const ts = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')}`;
    fs.appendFileSync(path.join(logDir(), `print-${key}.log`), `[${ts}] [${level}] ${text}\n`);
  } catch { /* 写盘失败静默忽略，绝不影响打印主流程 */ }
}

// 包装 console 四方法：现有 console.* 调用零改动全量入日志文件
function fmtArgs(args: any[]): string {
  return args.map(a => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}
const origConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};
console.log = (...args: any[]) => { writeLog('INFO', fmtArgs(args)); origConsole.log(...args); };
console.info = (...args: any[]) => { writeLog('INFO', fmtArgs(args)); origConsole.info(...args); };
console.warn = (...args: any[]) => { writeLog('WARN', fmtArgs(args)); origConsole.warn(...args); };
console.error = (...args: any[]) => { writeLog('ERROR', fmtArgs(args)); origConsole.error(...args); };

// 闪退兜底：未捕获异常 / 未处理拒绝也落盘，避免崩溃无迹可查
process.on('uncaughtException', (err: Error) => writeLog('FATAL', `uncaughtException: ${err?.stack || err}`));
process.on('unhandledRejection', (reason: any) => writeLog('FATAL', `unhandledRejection: ${reason?.stack || reason}`));

// ============ 状态 ============
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let ws: WebSocket | null = null;
let jwtToken = '';
let serverUrl = '';

// 内置生产服务器地址：登录页不再询问服务器地址，由后端统一持有
// 用域名 + HTTPS（而非旧 ECS 公网 IP + 明文 HTTP）：IP 变动即全量失效，且明文通道会被浏览器/路由拦截
const DEFAULT_SERVER_URL = 'https://www.xns114.com';
let username = '';
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 30_000;
let isAuthenticated = false;

/**
 * 打印 URL 白名单（P1 任务10，纵深防御）：
 * 仅允许 http/https 协议且路径以 /api/print/render/ 开头的本服务短时签名渲染地址。
 * 说明：渲染 URL 的 host 由服务端 SERVER_PUBLIC_URL 决定，可能与客户端登录域名（IP vs 域名）不同，
 * 故此处不强校 host（服务端已按 SERVER_PUBLIC_URL 校验），只锁定协议与路径，足以挡住 file://、javascript:、外站与内网地址。
 */
function isSafePrintUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return u.pathname.startsWith('/api/print/render/');
}

// 打印任务日志（最近 100 条，推送给渲染进程显示）
interface JobLog {
  id: string;
  time: string;
  jobType: string;
  printerName: string;
  status: 'pending' | 'printing' | 'completed' | 'failed';
  error?: string;
}
const jobLogs: JobLog[] = [];

// 待取消的任务 ID 集合（前端发起取消时加入，handlePrintJob 检查后移除）
const cancelledJobs = new Set<string>();
const shownErpNotifications = new Map<string, number>();
const urgentRechargeShown = new Set<string>();
const erpToastWindows = new Map<string, BrowserWindow>();
// 提醒窗 id → 原始事件：点击卡片跳转业务页时需要回读 url 等 data 字段
const erpToastPayloads = new Map<string, any>();
const toastDeadlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
const toastShakeIntervals = new Map<string, ReturnType<typeof setInterval>>();
const shakingToastIds = new Set<string>();
const rechargeDeadlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
const rechargeEscalationTimers = new Map<string, ReturnType<typeof setTimeout>>();
const rechargeDeadlineValues = new Map<string, number>();
const rechargeEscalationValues = new Map<string, number>();
const rechargeEscalationInFlight = new Set<string>();
// 服务端审批通知 id → 用于到期关闭、升级红色弹窗的上下文
const rechargeKnownNotices = new Map<string, {
  apiId: string;
  recordKey: string;
  deadlineAt: number;
  escalateAt: number;
  own: boolean;
  notification: any;
}>();
let notificationCache: any[] = [];
let notificationRefreshInflight: Promise<any[]> | null = null;

async function callServerApi(endpoint: string, init: RequestInit = {}): Promise<any> {
  if (!serverUrl || !jwtToken) throw new Error('尚未登录');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(`${serverUrl.replace(/\/+$/, '')}${endpoint}`, {
      ...init,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwtToken}`,
        ...(init.headers || {}),
      },
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.code !== 0) {
      throw new Error(body?.message || `请求失败（${response.status}）`);
    }
    return body?.data;
  } finally {
    clearTimeout(timer);
  }
}

function closeToastForApiId(apiId: string): void {
  const target = String(apiId || '');
  if (!target) return;
  for (const [toastId, payload] of erpToastPayloads) {
    if (String(payload?.apiId || '') !== target) continue;
    const win = erpToastWindows.get(toastId);
    if (win && !win.isDestroyed()) win.close();
  }
}

function closeAllToastWindows(): void {
  for (const win of erpToastWindows.values()) {
    if (win && !win.isDestroyed()) win.close();
  }
  for (const key of Array.from(rechargeDeadlineTimers.keys())) cancelRechargeLifecycle(key, true);
  for (const timer of toastDeadlineTimers.values()) clearTimeout(timer);
  toastDeadlineTimers.clear();
  for (const timer of toastShakeIntervals.values()) clearInterval(timer);
  toastShakeIntervals.clear();
  shakingToastIds.clear();
  rechargeKnownNotices.clear();
  rechargeEscalationInFlight.clear();
  urgentRechargeShown.clear();
  erpToastWindows.clear();
  erpToastPayloads.clear();
}

const RECHARGE_URGENT_LIMIT_MS = 5 * 60 * 1000;
const RECHARGE_NORMAL_LIMIT_MS = 10 * 60 * 1000;
const RECHARGE_URGENT_AFTER_MS = 60 * 1000;

function isUrgentRechargePlatform(platform: unknown): boolean {
  const value = String(platform || '').trim().toLowerCase();
  return !!value && (value.includes('拼多多') || value.includes('抖音'));
}

function resolveRechargeDeadline(notification: any): number {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const explicit = Number(data.deadlineAt);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const createdAtMs = Number(data.createdAtMs);
  if (Number.isFinite(createdAtMs) && createdAtMs > 0) {
    return createdAtMs + (isUrgentRechargePlatform(data.platform)
      ? RECHARGE_URGENT_LIMIT_MS
      : RECHARGE_NORMAL_LIMIT_MS);
  }
  // 升级前的旧提醒没有 deadlineAt，以服务端入箱时间为保守起点，默认 10 分钟。
  const noticeCreatedAt = Number(notification?.createdAt);
  return Number.isFinite(noticeCreatedAt) && noticeCreatedAt > 0
    ? noticeCreatedAt + RECHARGE_NORMAL_LIMIT_MS
    : 0;
}

function resolveRechargeEscalateAt(notification: any): number {
  const explicit = Number(notification?.data?.escalateAt);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return 0;
}

function urgentNotificationId(recordKey: string, deadlineAt: number): string {
  const deadlineSig = crypto.createHash('sha256').update(String(deadlineAt)).digest('hex').slice(0, 12);
  return `erp-business-recharge-urgent-${recordKey}-${deadlineSig}`;
}

function closeRechargeToastWindows(recordKey: string): void {
  if (!recordKey) return;
  for (const [toastId, payload] of Array.from(erpToastPayloads.entries())) {
    if (String(payload?.data?.type || '') !== 'recharge') continue;
    if (String(payload?.data?.recordKey || '') !== recordKey) continue;
    const win = erpToastWindows.get(toastId);
    if (win && !win.isDestroyed()) win.close();
  }
}

async function dismissRechargeApproval(apiId: string): Promise<void> {
  if (!apiId) return;
  try {
    await callServerApi(`/api/print/notifications/${encodeURIComponent(apiId)}/dismiss`, {
      method: 'POST',
      body: '{}',
    });
  } catch {
    // 已处理/已关闭的提醒会返回 404，属于预期情况，不重复打扰。
  }
}

function deleteKnownRechargeNotices(recordKey: string): void {
  for (const [apiId, info] of Array.from(rechargeKnownNotices.entries())) {
    if (info.recordKey === recordKey) rechargeKnownNotices.delete(apiId);
  }
}

function cancelRechargeLifecycle(recordKey: string, clearKnown = true): void {
  if (!recordKey) return;
  const deadlineTimer = rechargeDeadlineTimers.get(recordKey);
  if (deadlineTimer) clearTimeout(deadlineTimer);
  rechargeDeadlineTimers.delete(recordKey);
  rechargeDeadlineValues.delete(recordKey);
  const escalationTimer = rechargeEscalationTimers.get(recordKey);
  if (escalationTimer) clearTimeout(escalationTimer);
  rechargeEscalationTimers.delete(recordKey);
  rechargeEscalationValues.delete(recordKey);
  rechargeEscalationInFlight.delete(recordKey);
  if (clearKnown) deleteKnownRechargeNotices(recordKey);
}

function handleRechargeDeadline(recordKey: string, deadlineAt: number): void {
  if (!recordKey) return;
  const known = Array.from(rechargeKnownNotices.values()).filter(info => info.recordKey === recordKey);
  closeRechargeToastWindows(recordKey);
  cancelRechargeLifecycle(recordKey, true);
  known.forEach(info => {
    if (info.own && info.apiId) void dismissRechargeApproval(info.apiId);
  });
  writeLog('NOTIFY', `充值倒计时结束，关闭提醒: ${recordKey} (${deadlineAt})`);
}

function ensureRechargeDeadline(recordKey: string, deadlineAt: number): void {
  if (!recordKey || !(deadlineAt > 0)) return;
  const oldValue = rechargeDeadlineValues.get(recordKey);
  const oldTimer = rechargeDeadlineTimers.get(recordKey);
  if (oldTimer && oldValue === deadlineAt) return;
  if (oldTimer) clearTimeout(oldTimer);
  rechargeDeadlineValues.set(recordKey, deadlineAt);
  const delay = deadlineAt - Date.now();
  if (delay <= 0) {
    handleRechargeDeadline(recordKey, deadlineAt);
    return;
  }
  const timer = setTimeout(() => {
    rechargeDeadlineTimers.delete(recordKey);
    rechargeDeadlineValues.delete(recordKey);
    handleRechargeDeadline(recordKey, deadlineAt);
  }, Math.min(delay, 2_147_000_000));
  rechargeDeadlineTimers.set(recordKey, timer);
}

function showRechargeUrgentToast(notification: any): void {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const recordKey = String(data.recordKey || '').trim();
  const deadlineAt = resolveRechargeDeadline(notification);
  if (!recordKey || !(deadlineAt > 0) || Date.now() >= deadlineAt) {
    if (recordKey && deadlineAt > 0) handleRechargeDeadline(recordKey, deadlineAt);
    return;
  }
  const id = urgentNotificationId(recordKey, deadlineAt);
  if (urgentRechargeShown.has(id)) return;
  closeRechargeToastWindows(recordKey);
  urgentRechargeShown.add(id);
  const apiId = String(notification.id || '');
  const event = {
    ...notification,
    id,
    apiId,
    variant: 'urgent',
    deadlineAt,
    data: { ...data, urgent: true, deadlineAt },
  };
  writeLog('NOTIFY', `充值支付超时升级提醒: ${recordKey}`);
  showSystemNotificationWindow(event);
}

async function triggerRechargeUrgent(notification: any): Promise<void> {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const recordKey = String(data.recordKey || '').trim();
  if (!recordKey || rechargeEscalationInFlight.has(recordKey)) return;
  const deadlineAt = resolveRechargeDeadline(notification);
  if (!(deadlineAt > 0) || Date.now() >= deadlineAt) {
    handleRechargeDeadline(recordKey, deadlineAt);
    return;
  }
  rechargeEscalationInFlight.add(recordKey);
  try {
    const apiId = String(notification.id || '');
    // 升级前确认服务端待办仍在：若已由其他端确认支付/驳回，则直接收掉本地倒计时。
    const list = await Promise.race<any[] | null>([
      callServerApi('/api/print/notifications?status=pending')
        .then((data: any) => Array.isArray(data?.list) ? data.list : [])
        .catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 3000)),
    ]);
    if (Array.isArray(list)) {
      const fresh = list.find((item: any) => String(item?.id || '') === apiId);
      if (!fresh) {
        cancelRechargeLifecycle(recordKey, true);
        closeRechargeToastWindows(recordKey);
        return;
      }
      if (String(fresh?.recipient || '') !== username) return;
      if (Date.now() >= resolveRechargeDeadline(fresh)) {
        handleRechargeDeadline(recordKey, resolveRechargeDeadline(fresh));
        return;
      }
      // 再核对一次充值单本身：即使审批提醒还没来得及标为已处理，只要已经支付/驳回也不能弹红色催办。
      const detail = await Promise.race<any>([
        callServerApi(`/api/print/notifications/${encodeURIComponent(apiId)}/detail`).catch(() => null),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 2000)),
      ]);
      if (detail && detail.form?.kind === 'recharge' && detail.form?.actionable !== true) {
        cancelRechargeLifecycle(recordKey, true);
        closeRechargeToastWindows(recordKey);
        return;
      }
      showRechargeUrgentToast(fresh);
      return;
    }
    showRechargeUrgentToast(notification);
  } finally {
    rechargeEscalationInFlight.delete(recordKey);
  }
}

function ensureRechargeEscalation(notification: any): void {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const recordKey = String(data.recordKey || '').trim();
  if (!recordKey) return;
  const deadlineAt = resolveRechargeDeadline(notification);
  const escalateAt = resolveRechargeEscalateAt(notification);
  if (!(deadlineAt > 0) || !(escalateAt > 0) || Date.now() >= deadlineAt) return;
  const urgentId = urgentNotificationId(recordKey, deadlineAt);
  if (urgentRechargeShown.has(urgentId)) return;
  const oldValue = rechargeEscalationValues.get(recordKey);
  const oldTimer = rechargeEscalationTimers.get(recordKey);
  if (oldTimer && oldValue === escalateAt) return;
  if (oldTimer) clearTimeout(oldTimer);
  rechargeEscalationValues.set(recordKey, escalateAt);
  const delay = escalateAt - Date.now();
  if (delay <= 0) {
    void triggerRechargeUrgent(notification);
    return;
  }
  const timer = setTimeout(() => {
    rechargeEscalationTimers.delete(recordKey);
    rechargeEscalationValues.delete(recordKey);
    void triggerRechargeUrgent(notification);
  }, Math.min(delay, 2_147_000_000));
  rechargeEscalationTimers.set(recordKey, timer);
}

function registerRechargeLifecycle(notification: any): { deadlineAt: number; escalateAt: number } {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const recordKey = String(data.recordKey || '').trim();
  const apiId = String(notification.id || '');
  const deadlineAt = resolveRechargeDeadline(notification);
  const escalateAt = resolveRechargeEscalateAt(notification);
  if (recordKey) {
    rechargeKnownNotices.set(apiId, {
      apiId,
      recordKey,
      deadlineAt,
      escalateAt,
      own: String(notification.recipient || '') === username,
      notification,
    });
    ensureRechargeDeadline(recordKey, deadlineAt);
    ensureRechargeEscalation(notification);
  }
  return { deadlineAt, escalateAt };
}

function expireRechargeNotification(notification: any, deadlineAt: number): void {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const recordKey = String(data.recordKey || '').trim();
  const apiId = String(notification.id || '');
  if (recordKey) handleRechargeDeadline(recordKey, deadlineAt);
  if (apiId && String(notification.recipient || '') === username) {
    void dismissRechargeApproval(apiId);
  }
}

async function fetchNotifications(status = 'pending', keepApiId = ''): Promise<any[]> {
  const data = await callServerApi(`/api/print/notifications?status=${encodeURIComponent(status)}`);
  const next: any[] = Array.isArray(data?.list) ? data.list : [];
  notificationCache = next;
  if (status === 'pending') {
    // 另一窗口已确认/忽略的提醒，旧弹窗也同步收掉，避免继续操作同一笔。
    const pendingIds = new Set(next.map(item => String(item?.id || '')));
    for (const [toastId, payload] of Array.from(erpToastPayloads.entries())) {
      if (!payload?.apiId) continue;
      if (keepApiId && String(payload.apiId) === keepApiId) continue;
      if (pendingIds.has(String(payload.apiId))) continue;
      const payloadType = String(payload?.data?.type || '');
      const payloadRecordKey = String(payload?.data?.recordKey || '');
      if (payloadType === 'recharge' && payloadRecordKey) {
        cancelRechargeLifecycle(payloadRecordKey, true);
      }
      const win = erpToastWindows.get(toastId);
      if (win && !win.isDestroyed()) win.close();
    }
    // 离线期间进入收件箱的充值/报销提醒：客户端上线后补弹一次。
    // 只补弹 recipient 明确等于当前登录账号的提醒，避免主账号替子账号接口人弹窗。
    next.forEach((item: any) => {
      const type = String(item?.data?.type || '').trim();
      if (!['recharge', 'recharge-paid', 'reimbursement-review', 'reimbursement-pay'].includes(type)) return;
      if (String(item?.recipient || '') !== username) return;
      if (item?.status && item.status !== 'pending') return;
      showErpNotification({ notification: item }, { skipRefresh: true });
    });
    // 已经支付/驳回/忽略的审批提醒不再维持本地倒计时；对应弹窗随列表刷新一并关闭。
    for (const [apiId, info] of Array.from(rechargeKnownNotices.entries())) {
      if (pendingIds.has(apiId)) continue;
      rechargeKnownNotices.delete(apiId);
      const stillPending = Array.from(rechargeKnownNotices.values()).some(item => item.recordKey === info.recordKey);
      if (!stillPending) {
        cancelRechargeLifecycle(info.recordKey, false);
        if (!(keepApiId && keepApiId === info.apiId)) {
          closeRechargeToastWindows(info.recordKey);
        }
      }
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('notifications-updated', notificationCache);
  }
  return next;
}

async function refreshNotifications(status = 'pending', keepApiId = ''): Promise<any[]> {
  if (notificationRefreshInflight) {
    try { await notificationRefreshInflight; } catch { /* 下一轮重新拉取 */ }
  }
  const task = fetchNotifications(status, keepApiId).catch((err: any) => {
    writeLog('WARN', `提醒列表刷新失败: ${err?.message || err}`);
    return notificationCache;
  }).finally(() => {
    if (notificationRefreshInflight === task) notificationRefreshInflight = null;
  });
  notificationRefreshInflight = task;
  try {
    return await task;
  } finally {
    if (notificationRefreshInflight === task) notificationRefreshInflight = null;
  }
}

// 服务端推送的租户打印机快照（含归属电脑名，共享打印用）
let sharedSnapshot: any[] = [];

// 自动更新：新版本是否已下载完成（供“立即安装”判断）
let updateDownloaded = false;

// 本机标记为共享的打印机（UI 手动添加；空数组 = 不共享任何打印机）
let sharedFilter: string[] = [];

function pushLog(log: JobLog) {
  writeLog('JOB', `任务 ${log.id} → ${log.status}（打印机: ${log.printerName}）${log.error ? ` 错误: ${log.error}` : ''}`);
  jobLogs.unshift(log);
  if (jobLogs.length > 100) jobLogs.pop();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('job-log', log);
  }
}

// 从任务日志中彻底移除某条记录（手动取消的任务不保留残行）
function removeJobLog(jobId: string) {
  const idx = jobLogs.findIndex(l => l.id === jobId);
  if (idx >= 0) jobLogs.splice(idx, 1);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('job-log-remove', jobId);
  }
}

function openSafeServerUrl(rawUrl: unknown): boolean {
  try {
    const base = new URL(serverUrl || DEFAULT_SERVER_URL);
    const target = new URL(String(rawUrl || ''), base);
    if ((target.protocol === 'https:' || target.protocol === 'http:') && target.host === base.host) {
      void shell.openExternal(target.toString());
      return true;
    }
  } catch { /* 无效链接 */ }
  return false;
}

function openErpNotificationTarget(notification: any): void {
  if (openSafeServerUrl(notification?.data?.url)) return;
  mainWindow?.show();
  mainWindow?.focus();
}

function notificationHistoryPath(): string {
  return path.join(app.getPath('userData'), 'erp-notification-history.json');
}

function loadNotificationHistory(): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const raw = fs.readFileSync(notificationHistoryPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      Object.entries(parsed).forEach(([id, ts]) => {
        const value = Number(ts) || 0;
        if (id && value > 0) out.set(id, value);
      });
    }
  } catch { /* 首次运行或文件损坏时从空历史开始 */ }
  return out;
}

function persistNotificationHistory(): void {
  try {
    fs.mkdirSync(path.dirname(notificationHistoryPath()), { recursive: true });
    fs.writeFileSync(
      notificationHistoryPath(),
      JSON.stringify(Object.fromEntries(shownErpNotifications), null, 2),
      'utf8',
    );
  } catch (err: any) {
    writeLog('WARN', `通知历史保存失败: ${err?.message || err}`);
  }
}

function escapeNotificationHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function notificationToastHtml(
  title: string,
  body: string,
  applicant?: string,
  options: { urgent?: boolean; deadlineAt?: number } = {},
): string {
  const urgent = options.urgent === true;
  const deadlineAt = Number(options.deadlineAt) > 0 ? Number(options.deadlineAt) : 0;
  const applicantRow = applicant
    ? `  <div class="applicant">申请人：${escapeNotificationHtml(applicant)}</div>\n`
    : '';
  const countdownRow = deadlineAt > 0
    ? `  <div class="countdown" id="countdown" data-deadline="${deadlineAt}">剩余支付时间 --:--</div>\n`
    : '';
  const closeButton = urgent
    ? ''
    : '  <button class="close" id="close" title="关闭通知">×</button>\n';
  const appLabel = urgent ? '讯能手 ERP 打印客户端 · 支付超时提醒' : '讯能手 ERP 打印客户端';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;overflow:hidden;background:transparent}
body{font-family:"Microsoft YaHei","Segoe UI",sans-serif;padding:10px}
.toast{position:relative;height:100%;border:1px solid #8ec5ff;border-left:5px solid #1677ff;border-radius:12px;
background:linear-gradient(135deg,#ffffff 0%,#f3f8ff 100%);box-shadow:0 12px 38px rgba(0,0,0,.32);
padding:18px 46px 16px 18px;color:#1f2937}
.app{font-size:12px;color:#1677ff;font-weight:700;letter-spacing:.5px;margin-bottom:8px}
.title{font-size:16px;font-weight:800;line-height:1.35;color:#153b66;margin-bottom:8px;word-break:break-all}
.body{font-size:13px;line-height:1.55;color:#4b5563;word-break:break-all;max-height:58px;overflow:hidden}
.actions{display:flex;gap:8px;margin-top:12px}
.btn{height:30px;padding:0 12px;border-radius:6px;border:1px solid #91caff;background:#e6f4ff;color:#0958d9;font-size:12px;cursor:pointer;font-weight:600}
.btn.primary{background:#1677ff;border-color:#1677ff;color:#fff}
.bar{position:absolute;left:0;bottom:0;height:4px;width:100%;background:linear-gradient(90deg,#1677ff,#36cfc9)}
.close{position:absolute;right:10px;top:9px;width:28px;height:28px;border:0;border-radius:50%;
background:#e6f4ff;color:#5a6d85;font-size:20px;line-height:26px;cursor:pointer;font-weight:700}
.close:hover{background:#ff4d4f;color:#fff}
.applicant{font-size:12px;color:#153b66;font-weight:700;margin-top:8px;word-break:break-all}
.countdown{font-size:12px;color:#1677ff;font-weight:700;margin-top:8px;font-variant-numeric:tabular-nums}
.hint{font-size:11px;color:#8c8c8c;margin-top:8px}
.toast{cursor:default}
.toast.urgent{border:2px solid #ff4d4f;border-left:6px solid #d93025;background:linear-gradient(135deg,#fff2f0 0%,#ffe1de 100%);box-shadow:0 12px 42px rgba(217,48,37,.5)}
.toast.urgent .app,.toast.urgent .title,.toast.urgent .applicant{color:#b42318}
.toast.urgent .body{color:#7a271a}
.toast.urgent .countdown{color:#d93025}
.toast.urgent .btn.primary{background:#d93025;border-color:#d93025}
.toast.urgent .bar{background:linear-gradient(90deg,#d93025,#ff7875)}
</style>
</head>
<body>
<div class="toast${urgent ? ' urgent' : ''}">
${closeButton}  <div class="app">${appLabel}</div>
  <div class="title">${escapeNotificationHtml(title)}</div>
  <div class="body">${escapeNotificationHtml(body)}</div>
${applicantRow}${countdownRow}  <div class="actions">
    <button class="btn primary" id="detail">查看并处理</button>
    <button class="btn" id="open">浏览器打开</button>
  </div>
  <div class="bar"></div>
</div>
<script>
var closeBtn=document.getElementById('close');
if(closeBtn) closeBtn.addEventListener('click',()=>{location.href='erp-toast://close'});
document.getElementById('detail').addEventListener('click',()=>{location.href='erp-toast://detail';});
document.getElementById('open').addEventListener('click',()=>{location.href='erp-toast://open';});
(function(){
  var el=document.getElementById('countdown');
  if(!el) return;
  var deadline=Number(el.getAttribute('data-deadline')||0);
  function tick(){
    if(!(deadline>0)) return;
    var remaining=Math.max(0,deadline-Date.now());
    var total=Math.ceil(remaining/1000);
    var m=Math.floor(total/60),s=total%60;
    el.textContent='剩余支付时间 '+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');
  }
  tick();
  setInterval(tick,1000);
})();
</script>
</body>
</html>`;
}

function resolveNotificationImage(raw: string): string {
  const value = String(raw || '').trim();
  if (!value || /^data:image\//i.test(value) || /^https?:\/\//i.test(value)) return value;
  try { return new URL(value, serverUrl || DEFAULT_SERVER_URL).toString(); } catch { return ''; }
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value ?? '')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function notificationDetailHtml(detail: any): string {
  const notification = detail?.notification || {};
  const form = detail?.form || {};
  const fields = form.fields || {};
  const isRecharge = form.kind === 'recharge';
  const actionable = isRecharge && form.actionable === true;
  const countdownDeadline = isRecharge ? resolveRechargeDeadline(notification) : 0;
  const countdownEscalateAt = isRecharge ? resolveRechargeEscalateAt(notification) : 0;
  const countdownHtml = countdownDeadline > 0
    ? `<div class="detail-countdown" id="detailCountdown" data-deadline="${countdownDeadline}" data-escalate="${countdownEscalateAt}">支付倒计时：--:--</div>`
    : '';
  const imageSrc = resolveNotificationImage(String(form.image || ''));
  const row = (label: string, value: any) =>
    `<div class="field"><span>${escapeNotificationHtml(label)}</span><b>${escapeNotificationHtml(value || '—')}</b></div>`;
  const fieldsHtml = isRecharge ? [
    row('店铺名称', fields.shopName),
    row('店铺编码', fields.shopCode),
    row('所属平台', fields.platform),
    row('充值金额', `¥${Number(fields.amount || 0).toFixed(2)}`),
    row('申请人', fields.applicant),
    row('申请时间', fields.createdAt),
    row('当前状态', fields.status === 'pending' ? '待支付' : fields.status === 'paid' ? '已支付' : fields.status === 'rejected' ? '已驳回' : fields.status),
  ].join('') : (Array.isArray(form.summary) && form.summary.length
    ? form.summary.map((item: any) => row(item.label, item.value)).join('')
    : `<div class="body" style="color:#374151">${escapeNotificationHtml(notification.body || '')}</div>`);
  const banksHtml = (form.banks || []).map((bank: any) => {
    const label = `${bank.name || '银行账户'} ${bank.accountNoMasked || ''}${bank.bankName ? `（${bank.bankName}）` : ''} 余额 ¥${Number(bank.balance || 0).toFixed(2)}`;
    return `<option value="${escapeNotificationHtml(bank.key)}">${escapeNotificationHtml(label)}</option>`;
  }).join('');
  const subjectsHtml = (form.subjects || []).map((subject: any) =>
    `<option value="${escapeNotificationHtml(subject.value)}">${escapeNotificationHtml(subject.label || subject.value)}</option>`,
  ).join('');
  const accountingHtml = actionable && form.accounting ? `
      <div class="field"><span>借方科目</span><select id="debit">${subjectsHtml}</select></div>
      <div class="field"><span>贷方科目</span><select id="credit">${subjectsHtml}</select></div>` : '';
  const browserAction = form.url ? '<button class="btn" id="open">浏览器打开业务页</button>' : '';
  const dismissAction = notification.status === 'pending' ? '<button class="btn danger" id="dismiss">忽略提醒</button>' : '';
  const actionsHtml = actionable ? `
    <div class="form-box">
      <div class="field"><span>付款银行账户</span><select id="bank">${banksHtml || '<option value="">暂无可用银行账户</option>'}</select></div>
      ${accountingHtml}
      <div class="actions">
        <button class="btn primary" id="confirm" ${banksHtml ? '' : 'disabled'}>确认支付</button>
        <button class="btn danger" id="dismiss">忽略</button>
        ${browserAction}
      </div>
      <div class="msg" id="msg">${banksHtml ? '' : '暂无可用付款银行账户，请先到财务页面维护银行账户。'}</div>
    </div>` : `
    <div class="actions">
      ${form.missing ? '' : browserAction}
      ${dismissAction}
    </div>`;
  const imageHtml = imageSrc ? `
    <div class="image-label">充值二维码 / 申请图片</div>
    <img class="qr" id="receiptImage" src="${escapeNotificationHtml(imageSrc)}" alt="充值申请图片" title="点击放大查看">
    <div class="image-hint">点击图片可放大查看</div>
    <div class="lightbox" id="lightbox" hidden><img src="${escapeNotificationHtml(imageSrc)}" alt="充值申请图片放大"><button class="lightbox-close" id="lightboxClose">关闭预览</button></div>` : '';
  const messageHtml = form.message
    ? `<div class="msg">${escapeNotificationHtml(form.message)}</div>`
    : '';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: http: https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:"Microsoft YaHei","Segoe UI",sans-serif;background:#f3f7fc;color:#1f2937}
.wrap{height:100%;display:flex;flex-direction:column;border:2px solid #1677ff;border-radius:12px;overflow:hidden;background:#fff;position:relative}
.head{padding:14px 46px 14px 18px;background:linear-gradient(135deg,#1677ff,#36cfc9);color:#fff}
.app{font-size:12px;opacity:.9;margin-bottom:5px}.title{font-size:17px;font-weight:800}.body{font-size:13px;line-height:1.55;opacity:.95;margin-top:6px}
.content{padding:14px 18px;overflow:auto;flex:1}.panel,.form-box{background:#f7faff;border:1px solid #d6e8ff;border-radius:10px;padding:12px;margin-bottom:12px}
.field{display:flex;align-items:center;gap:12px;margin:7px 0}.field span{width:100px;color:#6b7280;font-size:12px;flex:none}.field b{font-size:13px;word-break:break-all}
.field select{flex:1;height:34px;border:1px solid #bfd7f5;border-radius:6px;padding:0 8px;background:#fff;font-size:13px}
.image-label{font-size:12px;color:#6b7280;margin:10px 0 6px}.qr{max-width:100%;max-height:320px;object-fit:contain;display:block;margin:0 auto;border-radius:8px;border:1px solid #e3e8ee;cursor:zoom-in;background:#fff}
.image-hint{text-align:center;font-size:11px;color:#8c8c8c;margin-top:5px}
.lightbox{position:fixed;inset:0;z-index:20;background:rgba(15,23,42,.88);display:flex;align-items:center;justify-content:center;padding:24px}
.lightbox[hidden]{display:none}.lightbox img{max-width:100%;max-height:calc(100% - 54px);object-fit:contain;background:#fff;border-radius:8px}
.lightbox-close{position:absolute;right:16px;top:14px;border:0;border-radius:6px;background:#fff;color:#1f2937;height:30px;padding:0 12px;cursor:pointer;font-weight:600}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.btn{height:34px;padding:0 14px;border-radius:6px;border:1px solid #91caff;background:#e6f4ff;color:#0958d9;font-size:13px;cursor:pointer;font-weight:600}
.btn.primary{background:#1677ff;border-color:#1677ff;color:#fff}.btn.danger{background:#fff1f0;border-color:#ffa39e;color:#cf1322}
.btn:disabled{opacity:.55;cursor:not-allowed}.msg{font-size:12px;color:#cf1322;margin-top:8px;min-height:18px}
.detail-countdown{padding:10px 12px;margin-bottom:12px;border:1px solid #91caff;border-radius:8px;background:#e6f4ff;color:#0958d9;font-size:14px;font-weight:700;font-variant-numeric:tabular-nums}
.detail-countdown.urgent{border-color:#ff7875;background:#fff1f0;color:#cf1322}
.close{position:absolute;right:12px;top:10px;width:30px;height:30px;border:0;border-radius:50%;background:rgba(255,255,255,.2);color:#fff;font-size:20px;cursor:pointer}
</style></head><body><div class="wrap">
<button class="close" id="close">×</button>
<div class="head"><div class="app">讯能手 ERP 打印客户端 · 待处理表单</div><div class="title">${escapeNotificationHtml(notification.title || '')}</div><div class="body">${escapeNotificationHtml(notification.body || '')}</div></div>
<div class="content">${countdownHtml}<div class="panel">${fieldsHtml}${imageHtml}${messageHtml}</div>${actionsHtml}</div>
</div>
<script>
document.getElementById('close').addEventListener('click',()=>{location.href='erp-toast://close';});
const dismiss=document.getElementById('dismiss');if(dismiss)dismiss.addEventListener('click',()=>{location.href='erp-toast://dismiss';});
const open=document.getElementById('open');if(open)open.addEventListener('click',()=>{location.href='erp-toast://open';});
const receiptImage=document.getElementById('receiptImage');const lightbox=document.getElementById('lightbox');
if(receiptImage&&lightbox){receiptImage.addEventListener('click',()=>{lightbox.hidden=false;});}
const lightboxClose=document.getElementById('lightboxClose');if(lightboxClose&&lightbox){lightboxClose.addEventListener('click',()=>{lightbox.hidden=true;});}
if(lightbox)lightbox.addEventListener('click',e=>{if(e.target===lightbox)lightbox.hidden=true;});
const detailCountdown=document.getElementById('detailCountdown');
if(detailCountdown){
  const deadline=Number(detailCountdown.getAttribute('data-deadline')||0);
  const escalateAt=Number(detailCountdown.getAttribute('data-escalate')||0);
  const tickCountdown=()=>{
    if(!(deadline>0))return;
    const remaining=Math.max(0,deadline-Date.now());
    const total=Math.ceil(remaining/1000),m=Math.floor(total/60),s=total%60;
    detailCountdown.textContent=remaining>0
      ? '支付倒计时：'+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0')
      : '支付倒计时：00:00（已超时）';
    if((remaining<=0)||(escalateAt>0&&Date.now()>=escalateAt)) detailCountdown.classList.add('urgent');
  };
  tickCountdown();setInterval(tickCountdown,1000);
}
const confirm=document.getElementById('confirm');
if(confirm)confirm.addEventListener('click',()=>{
  const bank=document.getElementById('bank');const msg=document.getElementById('msg');
  if(!bank||!bank.value){if(msg)msg.textContent='请选择付款银行账户';return;}
  confirm.disabled=true;if(msg)msg.textContent='正在确认支付，请稍候…';
  const debit=document.getElementById('debit');const credit=document.getElementById('credit');const q=new URLSearchParams();
  q.set('bank',bank.value);if(debit)q.set('debit',debit.value);if(credit)q.set('credit',credit.value);
  location.href='erp-toast://confirm?'+q.toString();
});
if(${safeInlineJson(actionable && !!form.accounting)}){
  const d=document.getElementById('debit'),c=document.getElementById('credit');
  if(d)d.value=${safeInlineJson(form.defaultDebitSubject || '销售费用')};
  if(c)c.value=${safeInlineJson(form.defaultCreditSubject || '银行存款')};
}
</script></body></html>`;
}

function notificationResultHtml(title: string, message: string, ok: boolean, allowRetry = false): string {
  const actions = allowRetry
    ? '<div class="actions"><button onclick="location.href=\'erp-toast://detail\'">返回重试</button><button class="secondary" onclick="location.href=\'erp-toast://close\'">关闭</button></div>'
    : '<button onclick="location.href=\'erp-toast://close\'">关闭</button>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;font-family:"Microsoft YaHei","Segoe UI",sans-serif;background:#f3f7fc}
.box{height:100%;border:2px solid ${ok ? '#52c41a' : '#ff4d4f'};border-radius:12px;background:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:28px;text-align:center}
.icon{width:52px;height:52px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:${ok ? '#f6ffed' : '#fff1f0'};color:${ok ? '#389e0d' : '#cf1322'};font-size:28px;font-weight:800;margin-bottom:14px}
.title{font-size:18px;font-weight:800;color:#1f2937;margin-bottom:8px}.msg{font-size:13px;color:#6b7280;line-height:1.6}
.actions{display:flex;gap:8px;margin-top:18px}button{margin-top:18px;height:34px;padding:0 18px;border:0;border-radius:6px;background:#1677ff;color:#fff;cursor:pointer;font-weight:600}.actions button{margin-top:0}button.secondary{background:#e6f4ff;color:#0958d9}
</style></head><body><div class="box"><div class="icon">${ok ? '✓' : '!'}</div><div class="title">${escapeNotificationHtml(title)}</div><div class="msg">${escapeNotificationHtml(message)}</div>${actions}</div></body></html>`;
}

/**
 * 详情页可能携带较大的申请图片（base64）。用本地临时 HTML 加载，
 * 避免把整张图片编码进 data: URL 后触发 Chromium URL 长度限制。
 */
async function loadNotificationHtml(win: BrowserWindow, html: string): Promise<void> {
  const tempDir = path.join(app.getPath('temp'), 'xns-print-notify');
  fs.mkdirSync(tempDir, { recursive: true });
  const file = path.join(tempDir, `notification-${uuid()}.html`);
  fs.writeFileSync(file, html, 'utf8');
  try {
    await win.loadFile(file);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      setTimeout(() => { try { fs.unlinkSync(file); } catch { /* ignore */ } }, 3000);
    }
  }
}

function layoutErpToastWindows(): void {
  if (erpToastWindows.size === 0) return;
  const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const gap = 10;
  const margin = 16;
  let bottom = workArea.y + workArea.height - margin;
  Array.from(erpToastWindows.values()).reverse().forEach(win => {
    if (!win || win.isDestroyed()) return;
    const [width, height] = win.getSize();
    bottom -= height;
    const x = workArea.x + workArea.width - width - margin;
    const y = Math.max(workArea.y + margin, bottom);
    win.setPosition(Math.round(x), Math.round(y), false);
    bottom = y - gap;
  });
}

/**
 * 自绘提醒窗不可用时的兜底：改走 Windows 原生通知（系统右下角 + 操作中心）。
 * 原生通知会被系统专注助手/通知开关静默拦截，故只作兜底，主通道仍是自绘置顶窗。
 */
function showNativeNotificationFallback(event: any): void {
  try {
    if (Notification.isSupported()) {
      const native = new Notification({
        title: String(event.title || ''),
        body: String(event.body || ''),
      });
      native.on('click', () => openErpNotificationTarget(event));
      native.show();
      return;
    }
  } catch (err: any) {
    writeLog('WARN', `原生系统通知兜底失败: ${err?.message || err}`);
  }
  writeLog('WARN', `提醒无可用系统通道，已仅落日志: ${String(event.title || '')}`);
}

function shakeToastWindow(win: BrowserWindow, toastId: string): void {
  if (win.isDestroyed() || shakingToastIds.has(toastId)) return;
  shakingToastIds.add(toastId);
  const origin = win.getBounds();
  const offsets = [9, -9, 7, -7, 4, -4, 0];
  let index = 0;
  const timer = setInterval(() => {
    if (win.isDestroyed()) {
      clearInterval(timer);
      shakingToastIds.delete(toastId);
      return;
    }
    win.setPosition(origin.x + offsets[index], origin.y);
    index += 1;
    if (index >= offsets.length) {
      clearInterval(timer);
      setTimeout(() => shakingToastIds.delete(toastId), 60);
    }
  }, 55);
}

function showSystemNotificationWindow(event: any): void {
  const id = String(event.id);
  const apiId = String(event.apiId || event.id || '');
  const applicant = String(event?.data?.applicant || '').trim().slice(0, 60);
  const urgent = event?.variant === 'urgent' || event?.data?.urgent === true;
  const deadlineAt = Number(event?.deadlineAt || event?.data?.deadlineAt || 0);
  const hasCountdown = deadlineAt > Date.now();
  const existing = erpToastWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.showInactive();
    layoutErpToastWindows();
    return;
  }
  let win: BrowserWindow;
  try {
    win = new BrowserWindow({
      width: 390,
      height: (applicant ? 245 : 225) + (hasCountdown ? 26 : 0),
      show: false,
      frame: false,
      transparent: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      closable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      focusable: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
  } catch (err: any) {
    writeLog('ERROR', `系统级通知窗口创建失败: ${err?.message || err}`);
    showNativeNotificationFallback(event);
    return;
  }
  erpToastPayloads.set(id, event);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (navigationEvent, targetUrl) => {
    navigationEvent.preventDefault();
    void (async () => {
      try {
        const target = new URL(targetUrl);
        if (target.protocol !== 'erp-toast:') return;
        if (target.hostname === 'close') {
          win.close();
          return;
        }
        if (target.hostname === 'open') {
          const payload = erpToastPayloads.get(id);
          win.close();
          if (payload) openErpNotificationTarget(payload);
          return;
        }
        if (target.hostname === 'detail') {
          try {
            const detail = await callServerApi(`/api/print/notifications/${encodeURIComponent(apiId)}/detail`);
            const display = screen.getDisplayMatching(win.getBounds()).workArea;
            const width = Math.min(680, display.width - 32);
            const height = Math.min(760, display.height - 32);
            win.setSize(width, height, true);
            win.setResizable(true);
            await loadNotificationHtml(win, notificationDetailHtml(detail));
            layoutErpToastWindows();
            win.setAlwaysOnTop(true, 'screen-saver');
          } catch (err: any) {
            await loadNotificationHtml(
              win,
              notificationResultHtml('表单加载失败', String(err?.message || err || '请稍后重试'), false, true),
            );
          }
          return;
        }
        if (target.hostname === 'dismiss') {
          try {
            await callServerApi(`/api/print/notifications/${encodeURIComponent(apiId)}/dismiss`, { method: 'POST', body: '{}' });
            win.close();
            await refreshNotifications('pending');
          } catch (err: any) {
            await loadNotificationHtml(
              win,
              notificationResultHtml('操作失败', String(err?.message || err || '请稍后重试'), false, true),
            );
          }
          return;
        }
        if (target.hostname === 'confirm') {
          try {
            const result = await callServerApi(`/api/print/notifications/${encodeURIComponent(apiId)}/confirm-recharge`, {
              method: 'POST',
              body: JSON.stringify({
                bankAccountKey: target.searchParams.get('bank') || '',
                debitSubject: target.searchParams.get('debit') || '',
                creditSubject: target.searchParams.get('credit') || '',
              }),
            });
            await loadNotificationHtml(
              win,
              notificationResultHtml(
                '支付已确认',
                result?.warning || '充值状态、银行流水和记账已同步，通知已归入已处理。',
                true,
              ),
            );
            // 刷新主界面的同时保留结果页，让财务看清处理结果后再自动关闭弹窗。
            await refreshNotifications('pending', apiId);
            setTimeout(() => { if (!win.isDestroyed()) win.close(); }, result?.warning ? 5000 : 2600);
          } catch (err: any) {
            await loadNotificationHtml(
              win,
              notificationResultHtml('确认支付失败', String(err?.message || err || '请稍后重试'), false, true),
            );
          }
        }
      } catch (err: any) {
        writeLog('WARN', `提醒窗处理失败: ${err?.message || err}`);
      }
    })();
  });
  win.on('closed', () => {
    const deadlineTimer = toastDeadlineTimers.get(id);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    toastDeadlineTimers.delete(id);
    const shakeTimer = toastShakeIntervals.get(id);
    if (shakeTimer) clearInterval(shakeTimer);
    toastShakeIntervals.delete(id);
    shakingToastIds.delete(id);
    erpToastWindows.delete(id);
    erpToastPayloads.delete(id);
    layoutErpToastWindows();
  });
  erpToastWindows.set(id, win);
  if (hasCountdown) {
    const deadlineTimer = setTimeout(() => {
      if (!win.isDestroyed()) win.close();
    }, Math.min(deadlineAt - Date.now(), 2_147_000_000));
    toastDeadlineTimers.set(id, deadlineTimer);
  }
  if (urgent) {
    const shakeTimer = setInterval(() => shakeToastWindow(win, id), 10_000);
    toastShakeIntervals.set(id, shakeTimer);
  }
  void win.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(
    notificationToastHtml(
      String(event.title || ''),
      String(event.body || ''),
      applicant,
      { urgent, deadlineAt: hasCountdown ? deadlineAt : 0 },
    ),
  )}`).then(() => {
    layoutErpToastWindows();
    win.showInactive();
    win.setAlwaysOnTop(true, 'screen-saver');
    writeLog('NOTIFY', `提醒窗已显示（独立于主窗口，主窗口隐藏时同样弹出）: ${String(event.title || '')}`);
  }).catch((err: any) => {
    writeLog('ERROR', `系统级通知窗口加载失败: ${err?.message || err}`);
    try { win.close(); } catch { /* ignore */ }
    showNativeNotificationFallback(event);
  });
}

function showErpNotification(payload: any, options: { skipRefresh?: boolean } = {}): void {
  const notification = payload?.notification;
  if (!notification || typeof notification !== 'object') return;
  // 同一业务记录+同一内容只提醒一次；内容变化（如驳回后重新申请、任务进入新月份）
  // 使用新的去重键，避免同一店铺后续周期任务永远不再弹窗。
  const eventType = String(notification?.data?.type || '').trim();
  const recordKey = String(notification?.data?.recordKey || '').trim();
  const title = String(notification.title || '').trim().slice(0, 120);
  const body = String(notification.body || '').trim().slice(0, 500);
  if (!title || !body) return;
  const now = Date.now();
  if (recordKey && (eventType === 'recharge-paid' || eventType === 'recharge-rejected')) {
    cancelRechargeLifecycle(recordKey, true);
    closeRechargeToastWindows(recordKey);
  }
  const eventId = String(notification?.data?.eventId || '').trim();
  const contentSig = crypto.createHash('sha256').update(`${title}\n${body}`).digest('hex').slice(0, 12);
  const eventSig = eventId
    ? crypto.createHash('sha256').update(eventId).digest('hex').slice(0, 16)
    : contentSig;
  const apiId = String(notification.id || '');
  const id = eventType && recordKey
    ? `erp-business-${eventType}-${recordKey}-${eventSig}`
    : String(apiId || `erp-notify-${Date.now()}`);
  if (eventType === 'recharge' && recordKey) {
    const deadlineAt = resolveRechargeDeadline(notification);
    if (deadlineAt > 0 && now >= deadlineAt) {
      expireRechargeNotification(notification, deadlineAt);
      return;
    }
    const lifecycle = registerRechargeLifecycle(notification);
    if (lifecycle.escalateAt > 0 && now >= lifecycle.escalateAt) {
      // 离线后补弹时已经超过 1 分钟：跳过普通蓝色弹窗，直接进入红色升级提醒。
      if (urgentRechargeShown.has(urgentNotificationId(recordKey, lifecycle.deadlineAt))) return;
      if (!shownErpNotifications.has(id)) {
        shownErpNotifications.set(id, now);
        persistNotificationHistory();
      }
      void triggerRechargeUrgent(notification);
      return;
    }
  }
  if (shownErpNotifications.has(id)) return;
  shownErpNotifications.set(id, now);
  persistNotificationHistory();
  writeLog('NOTIFY', `${title} - ${body}`);

  if (apiId) closeToastForApiId(apiId);
  const event = { ...notification, id, apiId: apiId || id, title, body, receivedAt: now };
  showSystemNotificationWindow(event);
  if (!options.skipRefresh) void refreshNotifications('pending');
}

// ============ 自动更新 ============

function sendUpdateEvent(payload: any) {
  console.log(`[update] ${payload?.type}${payload?.version ? ` v${payload.version}` : ''}${payload?.message ? ` ${payload.message}` : ''}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-event', payload);
  }
}

/** 检查更新：更新源为登录服务器的 /downloads/ 目录（与网页首页下载入口同源，存放 latest.yml + 安装包） */
function checkForUpdate() {
  const base = (serverUrl || '').replace(/\/+$/, '');
  if (!base) {
    sendUpdateEvent({ type: 'error', message: '尚未登录，无法确定更新源' });
    return;
  }
  try {
    autoUpdater.setFeedURL({ provider: 'generic', url: `${base}/downloads/` });
    autoUpdater.checkForUpdates().catch((e: any) => sendUpdateEvent({ type: 'error', message: e?.message || '检查更新失败' }));
  } catch (e: any) {
    sendUpdateEvent({ type: 'error', message: e?.message || '检查更新失败' });
  }
}

function setupAutoUpdate() {
  autoUpdater.autoDownload = true;          // 发现新版本后台静默下载
  autoUpdater.autoInstallOnAppQuit = true;  // 退出时自动安装（兑底）

  autoUpdater.on('checking-for-update', () => sendUpdateEvent({ type: 'checking' }));
  autoUpdater.on('update-available', (info: any) => sendUpdateEvent({ type: 'available', version: info?.version || '' }));
  autoUpdater.on('update-not-available', () => sendUpdateEvent({ type: 'not-available' }));
  autoUpdater.on('download-progress', (p: any) => sendUpdateEvent({ type: 'progress', percent: Math.round(Number(p?.percent) || 0) }));
  autoUpdater.on('update-downloaded', (info: any) => {
    updateDownloaded = true;
    sendUpdateEvent({ type: 'downloaded', version: info?.version || '' });
  });
  autoUpdater.on('error', (err: Error) => sendUpdateEvent({ type: 'error', message: err?.message || '更新失败' }));

  // 每 4 小时定期检查一次
  setInterval(() => { if (isAuthenticated) checkForUpdate(); }, 4 * 60 * 60 * 1000);
  // 页面打开期间定时刷新待处理提醒，避免只依赖 WebSocket 推送导致漏项。
  setInterval(() => {
    if (jwtToken && serverUrl) void refreshNotifications('pending');
  }, 20_000);
}

// ============ 窗口创建 ============

// 应用图标：32x32 蓝底白色打印机字形 PNG（base64 内嵌，无外部文件依赖），托盘与窗口共用
const APP_ICON_DATAURL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAW0lEQVR42mNgGGxAzqvuPy3xgFlM0CED6gB6W47hiCHjAGLBqAOGhwOoDQbEAUFHpMB4+DiAkrQy6oDh4YAhlw2HtgNG64JRB4w6YFA6YFj1DQZf12zAO6cDBQC0dLC3jZdVAQAAAABJRU5ErkJggg==';

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 920,
    height: 720,
    minWidth: 680,
    minHeight: 560,
    resizable: true,
    title: '讯能手打印客户端',
    icon: nativeImage.createFromDataURL(APP_ICON_DATAURL),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '../src/renderer/index.html'));

  // 渲染进程控制台日志转发落盘（level: 0 verbose / 1 info / 2 warning / 3 error）
  mainWindow.webContents.on('console-message', (_e: any, level: number, message: string, line: number, sourceId: string) => {
    writeLog('RENDER', `[L${level}] ${message}（${sourceId}:${line}）`);
  });

  // 关闭窗口 → 最小化到托盘
  mainWindow.on('close', (e) => {
    if (tray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ============ 系统托盘 ============
function createTray() {
  // 内嵌蓝底打印机图标：Windows 托盘对空图标不渲染（此前 createEmpty 导致托盘无图标）
  const icon = nativeImage.createFromDataURL(APP_ICON_DATAURL);
  tray = new Tray(icon);
  tray.setToolTip('讯能手打印客户端');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: () => mainWindow?.show(),
    },
    {
      label: '切换账户',
      click: () => {
        // 登出当前账户并通知渲染进程显示登录页
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (ws) { ws.close(); ws = null; }
        jwtToken = ''; username = ''; serverUrl = ''; isAuthenticated = false;
        notificationCache = [];
        closeAllToastWindows();
        sendStatusChange('logged_out');
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('notifications-updated', []);
          mainWindow.webContents.send('switch-account');
          mainWindow.show();
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        tray = null;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => mainWindow?.show());
}

// ============ 登录 ============

// 单次登录尝试：地址不可达或响应非 API（JSON）时返回 notApi 标记，供自动端口探测使用
async function attemptLogin(base: string, user: string, password: string): Promise<{ ok: boolean; message?: string; name?: string; token?: string; notApi?: boolean }> {
  try {
    const resp = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password }),
    });
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      return { ok: false, notApi: true, message: '服务器响应异常（返回了网页内容），请稍后重试或联系管理员' };
    }
    const data = await resp.json();
    if (data.code !== 200 || !data.data?.token) return { ok: false, message: data.message || '登录失败' };
    return { ok: true, token: data.data.token, name: data.data.user?.name || user };
  } catch (err: any) {
    return { ok: false, notApi: true, message: `无法连接服务器（${err.message}），请检查网络后重试` };
  }
}

async function handleLogin(_event: any, user: string, password: string) {
  // 服务器地址由后端内置（阿里云生产），渲染进程不再传入
  let base = DEFAULT_SERVER_URL.replace(/\/+$/, '');
  let r = await attemptLogin(base, user, password);
  // 填了网页端口或错误端口时：自动探测一次 API 默认端口 3000
  if (!r.ok && r.notApi) {
    try {
      const u = new URL(base);
      if (u.port !== '3000') {
        u.port = '3000';
        const probeBase = u.toString().replace(/\/$/, '');
        const r2 = await attemptLogin(probeBase, user, password);
        if (r2.ok) { r = r2; base = probeBase; }
      }
    } catch { /* 忽略探测失败 */ }
  }
  if (!r.ok || !r.token) {
    console.log(`[auth] 登录失败: ${user} → ${r.message || '登录失败'}`);
    return { ok: false, message: r.message || '登录失败' };
  }
  jwtToken = r.token;
  serverUrl = base;
  username = user;
  isAuthenticated = true;
  console.log(`[auth] 登录成功: ${user} → ${base}`);

  connectWebSocket();
  // 登录成功后检查一次客户端更新
  setTimeout(() => checkForUpdate(), 1500);
  return { ok: true, username: user, name: r.name || user };
}

// ============ WebSocket 连接 ============
function connectWebSocket() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
  }

  const wsUrl = serverUrl.replace(/^http/, 'ws') + '/ws/print';
  ws = new WebSocket(wsUrl);

  ws.on('open', () => {
    console.log('[ws] 已连接:', wsUrl);
    reconnectDelay = 1000;

    // 发送认证
    ws!.send(JSON.stringify({ type: 'auth', token: jwtToken }));
  });

  ws.on('message', (raw: WebSocket.RawData) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    switch (msg.type) {
      case 'auth_ok':
        console.log('[ws] 认证成功:', msg.username);
        sendStatusChange('connected');
        reportPrinters();
        void refreshNotifications('pending');
        break;

      case 'auth_fail':
        console.error('[ws] 认证失败:', msg.message);
        sendStatusChange('auth_failed');
        break;

      case 'print_job':
        handlePrintJob(msg);
        break;

      case 'erp_notification':
        showErpNotification(msg);
        break;

      case 'printers_snapshot': {
        // 共享打印快照：按电脑名标记本机/共享，推送给渲染进程分区展示
        const local = os.hostname();
        sharedSnapshot = (Array.isArray(msg.printers) ? msg.printers : []).map((p: any) => ({ ...p, isLocal: p.clientName === local }));
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('shared-printers', sharedSnapshot);
        }
        break;
      }

      case 'ping':
        ws?.send(JSON.stringify({ type: 'pong' }));
        break;

      case 'cancel_job': {
        // 前端发起取消：标记任务 ID，handlePrintJob 在关键节点检查并中止；同时立即从日志移除该条
        const cancelId = String(msg.jobId || '');
        if (cancelId) {
          cancelledJobs.add(cancelId);
          removeJobLog(cancelId);
          console.log(`[ws] 收到取消任务: ${cancelId}`);
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    console.log('[ws] 连接关闭');
    isAuthenticated = false;
    sendStatusChange('disconnected');
    scheduleReconnect();
  });

  ws.on('error', (err: Error) => {
    console.error('[ws] 连接错误:', err.message);
  });
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (!jwtToken) return; // 未登录，不重连

  reconnectTimer = setTimeout(() => {
    console.log(`[ws] 重连 (delay: ${reconnectDelay}ms)...`);
    sendStatusChange('reconnecting');
    connectWebSocket();
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }, reconnectDelay);
}

// ============ 打印机枚举 & 上报 ============
async function getPrinterList(): Promise<{ name: string; isDefault: boolean }[]> {
  if (!mainWindow) return [];
  try {
    const printers = await mainWindow.webContents.getPrintersAsync();
    return printers.map(p => ({
      name: p.name,
      isDefault: p.isDefault,
    }));
  } catch (err) {
    console.error('获取打印机列表失败:', err);
    return [];
  }
}

async function reportPrinters() {
  const printers = await getPrinterList();
  // 上报口径：本机全量打印机上报（同租户网页打印下拉始终可见在线电脑的全部打印机）；
  // sharedNames 为手动添加的共享名单，服务端仅将这部分对其他电脑的客户端可见（对方“共享打印机”区）
  if (ws && ws.readyState === WebSocket.OPEN) {
    // 携带本机电脑名：服务端据此标记打印机归属，实现同租户共享路由
    ws.send(JSON.stringify({ type: 'register_printers', printers, sharedNames: sharedFilter, clientName: os.hostname() }));
    console.log(`[ws] 上报本机打印机 ${printers.length} 台（其中共享 ${sharedFilter.length} 台，${os.hostname()}）`);
  }
  // 同时推送给渲染进程
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('printers-updated', printers);
  }
}

// ============ 静默打印 ============
async function handlePrintJob(msg: {
  id: string;
  jobType: 'url' | 'pdf';
  content: string;
  printerName: string;
  copies: number;
}) {
  const log: JobLog = {
    id: msg.id,
    time: new Date().toLocaleTimeString(),
    jobType: msg.jobType,
    printerName: msg.printerName || '默认打印机',
    status: 'pending',
  };
  pushLog(log);

  // 取消标志：外部可通过 cancelledJobs Set 标记取消
  let cancelled = false;
  const checkCancelled = () => { if (cancelledJobs.has(msg.id)) cancelled = true; };
  // 隐藏打印窗口引用：失败/超时时统一清理，避免残留窗口后台续跑
  let printWinRef: BrowserWindow | null = null;

  try {
    // 更新状态为 printing
    log.status = 'printing';
    pushLog({ ...log });
    ws?.send(JSON.stringify({ type: 'job_status', jobId: msg.id, status: 'printing' }));
    console.log(`[print] 任务 ${msg.id} 开始加载打印内容（${msg.jobType}）: ${msg.jobType === 'url' ? msg.content : 'base64 PDF'}`);

    // 创建隐藏的打印窗口
    // P1 任务10：打印窗口加载的是服务端渲染 HTML（不可信内容），必须彻底隔离——
    // contextIsolation+sandbox 杜绝渲染进程触达 Node/Electron 主进程能力，nodeIntegration 关闭。
    const printWin = new BrowserWindow({
      show: false,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    printWinRef = printWin;

    // 阻断渲染页的导航与新窗口：打印内容只应是静态 HTML，任何跳转/弹窗一律拦截（防重定向到恶意站点）
    printWin.webContents.on('will-navigate', (e: any) => { e.preventDefault(); });
    printWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    // 带超时的 loadURL/loadFile（60 秒，服务器带宽较低时 15s 不够用）
    const loadTimeout = 60_000;
    if (msg.jobType === 'url') {
      // P1 任务10：URL 白名单——仅允许本服务 /api/print/render/ 短时签名地址，
      // 杜绝被诱导加载 file://、javascript: 或任意外部/内网地址（服务端已校验，此处为纵深防御）
      if (!isSafePrintUrl(msg.content)) {
        printWin.close();
        throw new Error('打印 URL 非法：仅允许本服务的渲染地址');
      }
      await Promise.race([
        printWin.loadURL(msg.content),
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('加载打印内容超时（60s），请检查网络或服务端是否可达')), loadTimeout)),
      ]);
    } else {
      const tmpFile = path.join(os.tmpdir(), `print-${uuid()}.pdf`);
      fs.writeFileSync(tmpFile, Buffer.from(msg.content, 'base64'));
      await Promise.race([
        printWin.loadFile(tmpFile),
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('加载 PDF 超时（60s）')), loadTimeout)),
      ]);
      setTimeout(() => { try { fs.unlinkSync(tmpFile); } catch { /* ignore */ } }, 60_000);
    }
    console.log(`[print] 任务 ${msg.id} 内容加载完成`);

    checkCancelled();
    if (cancelled) { printWin.close(); throw new Error('任务已取消'); }

    // 走到这里说明文档本身已加载完成（loadURL/loadFile 的 promise 已 resolve，即 did-finish-load 已发生），
    // 因此这里只需等图片等子资源：最多 10s，超时放弃等待直接出纸（标签内容不依赖图片时仍可正常打印）。
    // 旧写法在此另设一道 60s 硬失败（报“页面加载超时，请检查网络或服务端是否可达”），而 isLoading() 会被
    // 单张不可达图片长期撑成 true → 任务必挂满 60s 判失败，且紧随其后的 10s 兜底永远执行不到（实机复现）。
    await Promise.race([
      new Promise<void>((resolve) => {
        const wc = printWin.webContents;
        if (!wc.isLoading()) { resolve(); return; }
        wc.once('did-finish-load', () => resolve());
        wc.once('did-stop-loading', () => resolve());
        wc.once('dom-ready', () => resolve());
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
    ]);
    console.log(`[print] 任务 ${msg.id} DOM 就绪（子资源等待封顶 10s，不判失败）`);

    // 打印前校验打印机名：网页保存的选择可能是历史缓存（打印机已移除/换机），
    // Electron 对不存在的 deviceName 既不回调也不报错→任务永久挂起；失配时回退本机默认打印机
    const printers = await getPrinterList();
    if (!printers.length) { printWin.close(); throw new Error('本机无任何可用打印机，请先安装打印机'); }
    let deviceName = msg.printerName || '';
    if (deviceName && !printers.some(p => p.name === deviceName)) {
      const fb = printers.find(p => p.isDefault) || printers[0];
      const note = `打印机"${deviceName}"不在本机名单，已改用"${fb.name}"`;
      console.log(`[print] ${note}`);
      log.printerName = fb.name;
      log.error = note;
      pushLog({ ...log });
      deviceName = fb.name;
    }
    console.log(`[print] 任务 ${msg.id} 调用静默打印 deviceName="${deviceName || '系统默认'}" copies=${msg.copies || 1}`);

    // 静默打印（带超时 60 秒，打印机不存在时回调可能不触发）
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        printWin.webContents.print(
          {
            silent: true,
            deviceName: deviceName || undefined,
            copies: msg.copies || 1,
            // 边距设为 none：页眉页脚（日期/标题/网址/页码）无边距空间可画，确保只打印模板内容；同时保留背景色
            printBackground: true,
            margins: { marginType: 'none' },
          },
          (success: boolean, failureReason: string) => {
            if (success) {
              resolve();
            } else {
              reject(new Error(failureReason || '打印失败'));
            }
          }
        );
      }),
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`打印超时（60s），打印机"${deviceName || '默认'}"可能不存在或无响应`)), loadTimeout)),
    ]);
    console.log(`[print] 任务 ${msg.id} 打印回调成功`);

    // 关闭打印窗口
    printWin.close();

    log.status = 'completed';
    pushLog({ ...log });
    ws?.send(JSON.stringify({ type: 'job_status', jobId: msg.id, status: 'completed' }));
  } catch (err: any) {
    // 失败/超时：立即停载并关闭隐藏窗口，防止残留窗口后台续跑或迟到的 print 回调干扰
    if (printWinRef && !printWinRef.isDestroyed()) {
      try { printWinRef.webContents.stop(); } catch { /* ignore */ }
      printWinRef.close();
    }
    checkCancelled();
    if (cancelled || cancelledJobs.has(msg.id)) {
      // 手动取消的任务：直接从任务日志中移除，不保留失败残行
      cancelledJobs.delete(msg.id);
      removeJobLog(msg.id);
      ws?.send(JSON.stringify({ type: 'job_status', jobId: msg.id, status: 'cancelled' }));
      return;
    }
    console.error(`[print] 任务 ${msg.id} 失败: ${err.message}`);
    log.status = 'failed';
    log.error = err.message;
    pushLog({ ...log });
    ws?.send(JSON.stringify({ type: 'job_status', jobId: msg.id, status: 'failed', error: err.message }));
  }
}

// ============ IPC 通信 ============
function setupIPC() {
  ipcMain.handle('login', handleLogin);

  ipcMain.handle('get-printers', async () => {
    return getPrinterList();
  });

  ipcMain.handle('get-status', () => {
    return {
      connected: isAuthenticated && ws?.readyState === WebSocket.OPEN,
      username,
      serverUrl,
    };
  });

  ipcMain.handle('get-job-logs', () => {
    return jobLogs;
  });

  ipcMain.handle('get-shared-printers', () => {
    return sharedSnapshot;
  });

  ipcMain.handle('set-shared-printers', (_e, names: string[]) => {
    sharedFilter = Array.isArray(names) ? names.map(String) : [];
    reportPrinters();
    return { ok: true };
  });

  ipcMain.handle('get-notifications', async (_event: any, status = 'pending') => {
    try {
      const list = await fetchNotifications(String(status || 'pending'));
      return { ok: true, list };
    } catch (err: any) {
      return { ok: false, list: [], message: err?.message || '提醒加载失败' };
    }
  });

  ipcMain.handle('get-notification-settings', async () => {
    try {
      const data = await callServerApi('/api/print/settings');
      return { ok: true, items: data?.items || [], settings: data?.settings || {} };
    } catch (err: any) {
      return { ok: false, items: [], settings: {}, message: err?.message || '弹窗设置加载失败' };
    }
  });

  ipcMain.handle('save-notification-settings', async (_event: any, settings: Record<string, unknown>) => {
    try {
      const data = await callServerApi('/api/print/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings: settings && typeof settings === 'object' ? settings : {} }),
      });
      return { ok: true, items: data?.items || [], settings: data?.settings || {} };
    } catch (err: any) {
      return { ok: false, items: [], settings: {}, message: err?.message || '弹窗设置保存失败' };
    }
  });

  ipcMain.handle('get-notification-detail', async (_event: any, id: string) => {
    try {
      const data = await callServerApi(`/api/print/notifications/${encodeURIComponent(String(id || ''))}/detail`);
      return { ok: true, data };
    } catch (err: any) {
      return { ok: false, message: err?.message || '提醒详情加载失败' };
    }
  });

  ipcMain.handle('confirm-recharge-notification', async (_event: any, id: string, payload: any) => {
    try {
      const data = await callServerApi(`/api/print/notifications/${encodeURIComponent(String(id || ''))}/confirm-recharge`, {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      });
      closeToastForApiId(String(id || ''));
      await refreshNotifications('pending');
      return { ok: true, data };
    } catch (err: any) {
      return { ok: false, message: err?.message || '确认支付失败' };
    }
  });

  ipcMain.handle('dismiss-notification', async (_event: any, id: string) => {
    try {
      await callServerApi(`/api/print/notifications/${encodeURIComponent(String(id || ''))}/dismiss`, {
        method: 'POST',
        body: '{}',
      });
      closeToastForApiId(String(id || ''));
      await refreshNotifications('pending');
      return { ok: true };
    } catch (err: any) {
      return { ok: false, message: err?.message || '提醒关闭失败' };
    }
  });

  ipcMain.handle('check-update', () => {
    checkForUpdate();
    return { ok: true };
  });

  ipcMain.handle('open-notification-url', (_event: any, url: string) => {
    if (!openSafeServerUrl(url)) {
      return { ok: false, message: '业务页面地址无效，或不属于当前 ERP 服务器' };
    }
    return { ok: true };
  });

  ipcMain.handle('install-update', () => {
    if (!updateDownloaded) return { ok: false, message: '更新尚未下载完成' };
    autoUpdater.quitAndInstall();
    return { ok: true };
  });

  ipcMain.handle('logout', () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      ws.close();
      ws = null;
    }
    jwtToken = '';
    username = '';
    serverUrl = '';
    isAuthenticated = false;
    notificationCache = [];
    closeAllToastWindows();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('notifications-updated', []);
    }
    sendStatusChange('logged_out');
    return { ok: true };
  });

  // 任务日志取消按钮：主进程用已存储的 username 调服务端取消 API（服务端经 WebSocket 转发回本客户端）
  ipcMain.handle('cancel-job', async (_event: any, jobId: string) => {
    if (!jobId) return { ok: false, message: '缺少任务 ID' };
    const base = (serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, '');
    try {
      const resp = await fetch(`${base}/api/print/job/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        // 服务端 /job/:id/cancel 已收紧为必须持 JWT（缺失即 401）：随请求携带已登录令牌，保持取消按钮可用
        headers: { 'Content-Type': 'application/json', ...(jwtToken ? { Authorization: `Bearer ${jwtToken}` } : {}) },
        body: JSON.stringify({ username }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.code === 0) return { ok: true };
      return { ok: false, message: data?.message || `服务端返回 ${resp.status}` };
    } catch (err: any) {
      return { ok: false, message: err?.message || '无法连接服务器' };
    }
  });
}

function sendStatusChange(status: string) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-change', status);
  }
}

// ============ 应用生命周期 ============

// 中文菜单栏：替换 Electron 默认英文菜单（File/Edit/View/Window/Help）
function setupChineseMenu() {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: '文件',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { type: 'separator' },
        { label: '退出', click: () => { tray = null; app.quit(); } },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重置缩放', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '显示主窗口', click: () => mainWindow?.show() },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '打开日志文件夹',
          click: () => {
            try { fs.mkdirSync(logDir(), { recursive: true }); } catch { /* ignore */ }
            shell.openPath(logDir());
          },
        },
        {
          // 自测入口：不依赖服务端推送即可验证「独立于主窗口的右下角系统级提醒」，
          // 主窗口隐藏/最小化后点本项应仍在屏幕右下角弹出
          label: '测试系统提醒弹窗（独立于主窗口）',
          click: () => {
            showErpNotification({
              notification: {
                id: `selftest-${Date.now()}`,
                title: '【提醒测试】系统级弹窗',
                body: '本提醒为独立窗口：主窗口隐藏或最小化时也会在屏幕右下角弹出；点击卡片可打开处理页。',
                data: {},
              },
            });
          },
        },
        {
          label: '关于讯能手打印客户端',
          click: () => {
            dialog.showMessageBox({
              type: 'info',
              title: '关于讯能手打印客户端',
              message: `讯能手打印客户端 v${app.getVersion()}`,
              detail: '本地打印组件：打印机上报、静默打印、同租户打印机共享。',
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  if (process.platform === 'win32') app.setAppUserModelId('com.xunnengshou.print-client');
  console.log(`[app] 启动 v${app.getVersion()}，日志目录: ${logDir()}`);
  for (const [id, ts] of loadNotificationHistory()) shownErpNotifications.set(id, ts);
  setupChineseMenu();
  createWindow();
  createTray();
  setupIPC();
  setupAutoUpdate();
  // 自测通道：启动参数 --selftest-toast 会在 3 秒后隐藏主窗口并弹一条测试提醒，
  // 用于实机验证「主窗口隐藏后提醒仍出现在屏幕右下角」；正常启动不带该参数，行为不变
  if (process.argv.includes('--selftest-toast')) {
    setTimeout(() => {
      mainWindow?.hide();
      showErpNotification({
        notification: {
          id: `selftest-${Date.now()}`,
          title: '【提醒测试】系统级弹窗',
          body: '主窗口已隐藏：本提醒仍出现在屏幕右下角；点击卡片可打开处理页，点 × 关闭。',
          data: {},
        },
      });
    }, 3000);
  }
});

app.on('window-all-closed', () => {
  // 托盘存在时不退出
  if (!tray) app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
