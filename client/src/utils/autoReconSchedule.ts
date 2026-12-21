/**
 * 自动发起对账计时：
 * - 首次发起以账单创建时间为起点；
 * - 撤回对账后以撤回时间为新起点，重新等待设置中的延时；
 * - 修改延时设置后，下一次检查会自然按新设置重算。
 */
export const parseAutoReconTimeMs = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (/^\d{10,}$/.test(text)) {
    const numeric = Number(text);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
  }
  const parsed = Date.parse(text.replace(/\//g, '-'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

export const autoReconCountdownStart = (record: any): number => {
  const created = parseAutoReconTimeMs(record?.createdAt || record?.createTime);
  const withdrawn = parseAutoReconTimeMs(record?.lastReconWithdrawAt);
  return Math.max(created, withdrawn);
};

export const isAutoReconDue = (record: any, delayHours: number, now = Date.now()): boolean => {
  const start = autoReconCountdownStart(record);
  if (!start) return false;
  const delayMs = Math.max(0, Number(delayHours) || 0) * 60 * 60 * 1000;
  return now - start >= delayMs;
};

export const formatAutoReconDelay = (delayHours: number): string => {
  const hours = Math.max(0, Number(delayHours) || 0);
  if (hours === 0) return '下一次检查时';
  if (hours < 1) return `${Math.round(hours * 60)} 分钟`;
  return `${hours} 小时`;
};
