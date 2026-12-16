export const RECHARGE_URGENT_LIMIT_MS = 5 * 60 * 1000;
export const RECHARGE_NORMAL_LIMIT_MS = 10 * 60 * 1000;
export const RECHARGE_URGENT_AFTER_MS = 60 * 1000;

const URGENT_PLATFORMS = ['拼多多', '抖音'];

/** 拼多多、抖音统一按短时限支付规则处理；兼容“抖音小店”等包含平台名的写法。 */
export const isUrgentRechargePlatform = (platform?: string): boolean => {
  const value = String(platform || '').trim().toLowerCase();
  if (!value) return false;
  return URGENT_PLATFORMS.some(name => value.includes(name));
};

export const rechargePayLimitMs = (platform?: string): number =>
  isUrgentRechargePlatform(platform) ? RECHARGE_URGENT_LIMIT_MS : RECHARGE_NORMAL_LIMIT_MS;

export const rechargeUrgentAfterMs = (platform?: string): number =>
  isUrgentRechargePlatform(platform) ? RECHARGE_URGENT_AFTER_MS : 0;

export const rechargeDeadlineAt = (createdAtMs: number, platform?: string): number =>
  (Number(createdAtMs) > 0 ? Number(createdAtMs) : Date.now()) + rechargePayLimitMs(platform);

export const formatRechargeCountdown = (remainingMs: number): string => {
  const totalSeconds = Math.max(0, Math.ceil((Number(remainingMs) || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};
