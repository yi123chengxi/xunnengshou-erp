import { store } from '../database/store';
import { v4 as uuidv4 } from 'uuid';

export type PrintNotificationStatus = 'pending' | 'done' | 'dismissed';

export interface PrintNotificationRecord {
  id: string;
  owner: string;
  recipient: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  status: PrintNotificationStatus;
  completedAt?: number;
  completedBy?: string;
  data: Record<string, any>;
}

const MAX_NOTIFICATIONS = 300;
const inboxTails = new Map<string, Promise<void>>();
const inboxKey = (owner: string) => `print_notification_inbox_${owner}`;
// 店铺提现等任务只允许指定负责人查看；主账号仅能看发给自己的那条，不接管其他负责人的提醒。
const RECIPIENT_ONLY_TYPES = new Set(['withdraw-task']);
// 充值审批与支付结果必须严格投递给指定的人：财务负责人离线时不能回退给主账号（申请人），
// 否则申请人在自己电脑上会收到本应发给财务的审批弹窗。
const NO_ROOT_FALLBACK_TYPES = new Set([
  ...RECIPIENT_ONLY_TYPES,
  'recharge',
  'recharge-paid',
  'recharge-rejected',
]);

export function shouldFallbackPrintNotificationToRoot(
  dataType: unknown,
  sent: number,
  targetRoot: string,
  targetUsername: string,
): boolean {
  return !NO_ROOT_FALLBACK_TYPES.has(String(dataType || '').trim())
    && sent === 0
    && !!targetRoot
    && targetRoot !== targetUsername;
}

function canAccessNotification(
  row: PrintNotificationRecord,
  owner: string,
  actorUsername: string,
): boolean {
  if (row.recipient === actorUsername) return true;
  if (actorUsername !== owner) return false;
  return !RECIPIENT_ONLY_TYPES.has(String(row.data?.type || ''));
}

async function withInboxLock<T>(owner: string, task: () => Promise<T>): Promise<T> {
  const previous = inboxTails.get(owner) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  inboxTails.set(owner, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (inboxTails.get(owner) === tail) inboxTails.delete(owner);
  }
}

async function readInbox(owner: string): Promise<PrintNotificationRecord[]> {
  try {
    const row = await store.getDataset(inboxKey(owner));
    const parsed = row?.dataset_json ? JSON.parse(row.dataset_json) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeInbox(owner: string, rows: PrintNotificationRecord[]): Promise<void> {
  await store.forceUpsertDataset(
    inboxKey(owner),
    JSON.stringify(rows.slice(0, MAX_NOTIFICATIONS)),
    owner,
    Date.now(),
  );
}

export async function storePrintNotification(
  owner: string,
  recipient: string,
  notification: any,
): Promise<{ notification: PrintNotificationRecord; shouldBroadcast: boolean }> {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : {};
  const type = String(data.type || '').trim();
  const recordKey = String(data.recordKey || '').trim();
  const stableId = type && recordKey ? `${type}:${recordKey}` : String(notification.id || `notice:${uuidv4()}`);
  const now = Date.now();
  return withInboxLock(owner, async () => {
    const rows = await readInbox(owner);
    const existingIndex = rows.findIndex(row => row.id === stableId);
    const existing = existingIndex >= 0 ? rows[existingIndex] : null;
    const nextTitle = String(notification.title || '').slice(0, 120);
    const nextBody = String(notification.body || '').slice(0, 500);
    const nextEventId = String(data.eventId || '').trim();
    const existingEventId = String(existing?.data?.eventId || '').trim();
    // 业务方可能周期性重发同一条提醒。内容未变化时保留已读/已处理状态，
    // 否则用户刚在客户端标记已读，下一轮轮询又会把它改回待处理。
    const contentChanged = !existing
      || existing.title !== nextTitle
      || existing.body !== nextBody
      || existingEventId !== nextEventId;
    const shouldBroadcast = !existing || contentChanged;
    const nextStatus: PrintNotificationStatus = existing && !contentChanged
      ? existing.status
      : 'pending';
    const record: PrintNotificationRecord = {
      id: stableId,
      owner,
      recipient,
      title: nextTitle,
      body: nextBody,
      createdAt: existing?.createdAt || Number(notification.createdAt) || now,
      updatedAt: now,
      status: nextStatus,
      completedAt: nextStatus === 'done' ? existing?.completedAt : undefined,
      completedBy: nextStatus === 'done' ? existing?.completedBy : undefined,
      data,
    };
    if (existingIndex >= 0) rows.splice(existingIndex, 1);
    rows.unshift(record);
    await writeInbox(owner, rows);
    return { notification: record, shouldBroadcast };
  });
}

export async function listPrintNotifications(
  owner: string,
  actorUsername: string,
  status?: PrintNotificationStatus | 'all',
): Promise<PrintNotificationRecord[]> {
  const rows = await readInbox(owner);
  return rows
    .filter(row => canAccessNotification(row, owner, actorUsername))
    .filter(row => !status || status === 'all' || row.status === status)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getPrintNotification(
  owner: string,
  actorUsername: string,
  id: string,
): Promise<PrintNotificationRecord | null> {
  const rows = await readInbox(owner);
  const row = rows.find(item => item.id === id) || null;
  if (!row) return null;
  if (!canAccessNotification(row, owner, actorUsername)) return null;
  return row;
}

/** 内部迁移判重：不看当前查看人，只判断该业务提醒是否已经进入收件箱。 */
export async function hasPrintNotification(owner: string, id: string): Promise<boolean> {
  const rows = await readInbox(owner);
  return rows.some(item => item.id === id);
}

/** 内部维护读取：用于兼容升级前已进入收件箱但缺少倒计时字段的提醒。 */
export async function getAnyPrintNotification(owner: string, id: string): Promise<PrintNotificationRecord | null> {
  const rows = await readInbox(owner);
  return rows.find(item => item.id === id) || null;
}

export async function markPrintNotification(
  owner: string,
  actorUsername: string,
  id: string,
  status: PrintNotificationStatus,
): Promise<PrintNotificationRecord | null> {
  return withInboxLock(owner, async () => {
    const rows = await readInbox(owner);
    const idx = rows.findIndex(item => item.id === id);
    if (idx < 0) return null;
    const row = rows[idx];
    if (!canAccessNotification(row, owner, actorUsername)) return null;
    // 已处理是终态，客户端误点“忽略”或其他页面重试时不能把它降级。
    if (row.status === 'done' && status !== 'done') return row;
    if (row.status === status) return row;
    const next: PrintNotificationRecord = {
      ...row,
      status,
      updatedAt: Date.now(),
      completedAt: status === 'done' ? Date.now() : undefined,
      completedBy: status === 'done' ? actorUsername : undefined,
    };
    rows[idx] = next;
    await writeInbox(owner, rows);
    return next;
  });
}
