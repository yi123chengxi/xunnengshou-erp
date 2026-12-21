import { store } from '../database/store';
import { notifyDatasetUpdated } from '../ws/chat-ws';

/**
 * 打印客户端通知弹窗开关（服务端权威）。
 *
 * 所有会弹到打印客户端的提醒，都先通过这里按“接收人 + 通知类别”判断是否开启。
 * 配置存放在现有同步数据集 notification_settings_<username>，网页端和打印客户端共用同一份。
 */
export interface PrintNotificationSettingItem {
  key: string;
  label: string;
  description: string;
  group: string;
}

export const PRINT_NOTIFICATION_SETTING_ITEMS: PrintNotificationSettingItem[] = [
  {
    key: 'recharge-apply',
    label: '充值待审批提醒',
    description: '提交、重新申请或更新充值申请后，提醒财务负责人及时审批和支付。',
    group: '财务审批',
  },
  {
    key: 'recharge-result',
    label: '充值结果提醒',
    description: '充值确认支付或被驳回后，提醒申请人处理结果。',
    group: '财务审批',
  },
  {
    key: 'reimbursement-review',
    label: '报销待审核提醒',
    description: '新报销申请、重新提交或超过审核节点进入待审核时，提醒审核负责人。',
    group: '财务审批',
  },
  {
    key: 'reimbursement-pay',
    label: '报销待支付提醒',
    description: '报销审核通过进入待支付后，提醒付款负责人及时处理。',
    group: '财务审批',
  },
  {
    key: 'pay-request',
    label: '收/付申请待处理提醒',
    description: '收款确认、付款审核、待支付出现新记录时，提醒对应负责人。',
    group: '财务审批',
  },
  {
    key: 'withdraw-task',
    label: '提现任务提醒',
    description: '发起提现任务或任务尚未完成时，提醒店铺负责人。',
    group: '店铺任务',
  },
  {
    key: 'inventory-task',
    label: '盘点任务提醒',
    description: '发布月末盘点任务后，提醒店铺负责人及时录入。',
    group: '店铺任务',
  },
  {
    key: 'sales-task',
    label: '销售额统计任务提醒',
    description: '发起销售额统计任务后，提醒店铺负责人及时处理。',
    group: '店铺任务',
  },
];

const VALID_KEYS = new Set(PRINT_NOTIFICATION_SETTING_ITEMS.map(item => item.key));
const SETTINGS_PREFIX = 'notification_settings_';
const TYPE_TO_SETTING_KEY: Record<string, string> = {
  'recharge': 'recharge-apply',
  'recharge-paid': 'recharge-result',
  'recharge-rejected': 'recharge-result',
  'reimbursement-review': 'reimbursement-review',
  'reimbursement-pay': 'reimbursement-pay',
  'payment-request-receipt': 'pay-request',
  'payment-request-review': 'pay-request',
  'payment-request-pay': 'pay-request',
  'pay-request': 'pay-request',
  'withdraw-task': 'withdraw-task',
  'inventory-task': 'inventory-task',
  'sales-task': 'sales-task',
};

const storageKeyOf = (username: string): string => `${SETTINGS_PREFIX}${username}`;

async function readStoredSettings(username: string): Promise<Record<string, unknown>> {
  if (!username) return {};
  try {
    const row = await store.getDataset(storageKeyOf(username));
    if (!row?.dataset_json) return {};
    const parsed = JSON.parse(row.dataset_json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function printNotificationSettingKeyForType(type: unknown): string {
  const normalized = String(type ?? '').trim();
  return TYPE_TO_SETTING_KEY[normalized] || '';
}

/** 当前账号的有效设置：个人设置优先，未单独保存时兼容原主账号级旧设置。 */
export async function getPrintNotificationSettings(
  username: string,
  owner = '',
): Promise<Record<string, boolean>> {
  const legacyOwnerSettings = owner && owner !== username
    ? await readStoredSettings(owner)
    : {};
  const userSettings = await readStoredSettings(username);
  const merged = { ...legacyOwnerSettings, ...userSettings };
  const result: Record<string, boolean> = {};
  PRINT_NOTIFICATION_SETTING_ITEMS.forEach(item => {
    result[item.key] = merged[item.key] !== false;
  });
  return result;
}

/** 保存当前账号的设置，并通知该账号在线网页端同步刷新。 */
export async function savePrintNotificationSettings(
  username: string,
  owner: string,
  patch: Record<string, unknown>,
): Promise<Record<string, boolean>> {
  const current = await readStoredSettings(username);
  const next: Record<string, unknown> = { ...current };
  PRINT_NOTIFICATION_SETTING_ITEMS.forEach(item => {
    if (typeof patch[item.key] === 'boolean') next[item.key] = patch[item.key];
  });
  await store.forceUpsertDataset(
    storageKeyOf(username),
    JSON.stringify(next),
    owner || username,
    Date.now(),
  );
  notifyDatasetUpdated([username], storageKeyOf(username));
  return getPrintNotificationSettings(username, owner);
}

export async function isPrintNotificationSettingEnabled(
  username: string,
  owner: string,
  settingKey: string,
): Promise<boolean> {
  if (!username || !VALID_KEYS.has(settingKey)) return true;
  const settings = await getPrintNotificationSettings(username, owner);
  return settings[settingKey] !== false;
}

/** 判断某条业务事件是否应弹窗给指定接收人；未知事件类型默认放行。 */
export async function isPrintNotificationEnabledForType(
  username: string,
  owner: string,
  eventType: unknown,
): Promise<boolean> {
  const settingKey = printNotificationSettingKeyForType(eventType);
  if (!settingKey) return true;
  return isPrintNotificationSettingEnabled(username, owner, settingKey);
}
