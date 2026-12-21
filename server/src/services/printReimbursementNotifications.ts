import { store } from '../database/store';
import { resolveCompanyRoot } from './storageUsage';
import {
  getAnyPrintNotification,
  markPrintNotification,
  storePrintNotification,
} from './printNotificationInbox';
import { isPrintNotificationEnabledForType } from './printNotificationPreferences';
import { notifyPrintClients } from '../ws/print-ws';

const REIMBURSEMENT_PREFIX = 'reimbursement_';
const REVIEW_TYPE = 'reimbursement-review';
const PAY_TYPE = 'reimbursement-pay';

const textOf = (value: unknown): string => String(value ?? '').trim();
const moneyText = (value: unknown): string => `¥${(Number(value) || 0).toFixed(2)}`;

/** 是否为报销单数据键（排除报销付款批次与负责人配置两个同前缀数据集）。 */
export const isReimbursementNotificationKey = (key: string): boolean => {
  const normalized = textOf(key);
  return normalized.startsWith(REIMBURSEMENT_PREFIX)
    && !normalized.startsWith('reimbursement_payments_')
    && !normalized.startsWith('reimbursement_managers_');
};

const parseRows = (raw: unknown): any[] => {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const indexRows = (rows: any[]): Map<string, any> => {
  const map = new Map<string, any>();
  rows.forEach(row => {
    const key = textOf(row?.key || row?.id);
    if (key) map.set(key, row);
  });
  return map;
};

const isPendingReview = (status: unknown): boolean => textOf(status) === 'pending_review';
const isPendingPayment = (status: unknown): boolean => {
  const normalized = textOf(status);
  return normalized === 'approved' || normalized === 'pending_payment';
};

async function readManagers(owner: string): Promise<{ review: string[]; payment: string[] }> {
  let parsed: any = {};
  let users: any[] = [];
  try {
    const row = await store.getDataset(`reimbursement_managers_${owner}`);
    parsed = row?.dataset_json ? JSON.parse(row.dataset_json) : {};
  } catch {
    parsed = {};
  }
  try {
    const registry = await store.getDataset('registeredUsers');
    const list = registry?.dataset_json ? JSON.parse(registry.dataset_json) : [];
    users = Array.isArray(list) ? list : [];
  } catch {
    users = [];
  }
  const clean = async (list: unknown): Promise<string[]> => {
    const values = Array.isArray(list) ? list.map(textOf).filter(Boolean) : [];
    const result: string[] = [];
    for (const raw of Array.from(new Set(values))) {
      const matched = users.find((user: any) => [
        user?.username, user?.displayName, user?.contactPerson, user?.name,
      ].map(textOf).includes(raw));
      const username = textOf(matched?.username) || raw;
      const root = await resolveCompanyRoot(username);
      if (root === owner && !result.includes(username)) result.push(username);
    }
    return result;
  };
  return {
    review: await clean(parsed?.review),
    payment: await clean(parsed?.payment),
  };
}

async function settlePendingNotice(owner: string, type: string, recordKey: string): Promise<void> {
  const id = `${type}:${recordKey}`;
  try {
    const existing = await getAnyPrintNotification(owner, id);
    if (existing?.status === 'pending') {
      await markPrintNotification(owner, owner, existing.id, 'done');
    }
  } catch { /* 状态收口失败不影响业务写入 */ }
}

async function notifyPhase(
  owner: string,
  record: any,
  phase: 'review' | 'pay',
  actor = '',
): Promise<void> {
  const recordKey = textOf(record?.key || record?.id);
  if (!recordKey) return;
  const managers = await readManagers(owner);
  const configured = phase === 'review' ? managers.review : managers.payment;
  const recipients = configured.length > 0 ? configured : [owner];
  const type = phase === 'review' ? REVIEW_TYPE : PAY_TYPE;
  const reimbursementNo = textOf(record.reimbursementNo) || recordKey;
  const titleText = textOf(record.title || record.category) || '报销申请';
  const amountText = moneyText(record.amount);
  const applicant = textOf(record.applicantName || record.applicant) || '申请人';
  const title = phase === 'review'
    ? `【报销待审核】${reimbursementNo}`
    : `【报销待支付】${reimbursementNo}`;
  const body = phase === 'review'
    ? `${applicant}提交「${titleText}」${amountText}，请及时审核`
    : `「${titleText}」${amountText} 已审核通过，请及时支付`;
  const eventId = [
    textOf(record.status),
    textOf(record.updatedAt || record.financeReviewDate || record.applyDate || record.createTime),
  ].filter(Boolean).join(':') || String(Date.now());
  const notificationBase = {
    id: `${type}:${recordKey}`,
    title,
    body,
    createdAt: Date.now(),
    data: {
      type,
      recordKey,
      eventId,
      url: `/finance/reimbursement?tab=${phase === 'review' ? 'review' : 'payment'}&reim=${encodeURIComponent(recordKey)}`,
      applicant,
      applicantName: applicant,
      amount: Number(record.amount) || 0,
      reimbursementNo,
      title: titleText,
      status: textOf(record.status),
    },
  };

  let fellBackToOwner = false;
  for (const recipient of recipients) {
    if (!recipient || recipient === actor) continue;
    if (!(await isPrintNotificationEnabledForType(recipient, owner, type))) continue;
    try {
      const stored = await storePrintNotification(owner, recipient, notificationBase);
      if (!stored.shouldBroadcast) continue;
      const sent = notifyPrintClients(recipient, stored.notification);
      if (
        sent === 0
        && !fellBackToOwner
        && owner
        && owner !== recipient
        && owner !== actor
        && await isPrintNotificationEnabledForType(owner, owner, type)
      ) {
        fellBackToOwner = notifyPrintClients(owner, stored.notification) > 0;
      }
    } catch {
      /* 单个接收人失败不影响其他接收人 */
    }
  }
}

/**
 * 比对报销数据写入前后的变化，在进入“待审核/待支付”时给对应负责人发客户端提醒。
 * 离开对应状态时收口旧的待处理提醒；内容未变的普通编辑不会重复弹窗。
 */
export async function notifyReimbursementChanges(
  key: string,
  oldRaw: unknown,
  newRaw: unknown,
  actor = '',
  ownerOverride = '',
): Promise<void> {
  if (!isReimbursementNotificationKey(key)) return;
  const owner = textOf(ownerOverride) || textOf(key.slice(REIMBURSEMENT_PREFIX.length));
  if (!owner) return;
  const before = indexRows(parseRows(oldRaw));
  const after = indexRows(parseRows(newRaw));

  for (const [recordKey, record] of after.entries()) {
    const old = before.get(recordKey);
    const status = textOf(record?.status);
    const oldStatus = textOf(old?.status);

    if (isPendingReview(status) && !isPendingReview(oldStatus)) {
      await notifyPhase(owner, record, 'review', actor);
    } else if (isPendingReview(oldStatus) && !isPendingReview(status)) {
      await settlePendingNotice(owner, REVIEW_TYPE, recordKey);
    }

    if (isPendingPayment(status) && !isPendingPayment(oldStatus)) {
      await notifyPhase(owner, record, 'pay', actor);
    } else if (isPendingPayment(oldStatus) && !isPendingPayment(status)) {
      await settlePendingNotice(owner, PAY_TYPE, recordKey);
    }
  }

  for (const [recordKey, record] of before.entries()) {
    if (after.has(recordKey)) continue;
    if (isPendingReview(record?.status)) await settlePendingNotice(owner, REVIEW_TYPE, recordKey);
    if (isPendingPayment(record?.status)) await settlePendingNotice(owner, PAY_TYPE, recordKey);
  }
}
