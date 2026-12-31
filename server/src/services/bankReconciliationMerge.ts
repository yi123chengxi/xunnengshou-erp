export const BANK_RECONCILIATION_PREFIX = 'bank_reconciliation_';

export const isBankReconciliationKey = (key: string): boolean =>
  String(key || '').startsWith(BANK_RECONCILIATION_PREFIX);

type ReconciliationMap = Record<string, Record<string, any>>;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const parseMap = (raw: string | null | undefined): ReconciliationMap => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed).filter(([key, value]) => !UNSAFE_KEYS.has(key) && isPlainObject(value)),
      ) as ReconciliationMap;
    }
    // 兼容极少数曾按记录数组写入的副本：转回账户_月份对象后再合并。
    if (Array.isArray(parsed)) {
      return Object.fromEntries(
        parsed
          .filter(row => isPlainObject(row) && String(row.key || '').trim())
          .map(row => [String(row.key).trim(), row]),
      ) as ReconciliationMap;
    }
  } catch { /* 损坏的旧副本按空对象参与合并 */ }
  return {};
};

const reconciledMs = (value: Record<string, any>): number => {
  const parsed = Date.parse(String(value.reconciledAt || ''));
  if (Number.isFinite(parsed)) return parsed;
  const numeric = Number(value.updatedAt || value.updatedAtTs);
  return Number.isFinite(numeric) ? numeric : 0;
};

/**
 * 银行账户对账结果是“账户key_月份 → 对账结果”的对象。
 * 多电脑可能分别确认不同银行账户：按对象键并集，同一键取 reconciledAt 较新的结果。
 */
export const mergeBankReconciliationJson = (
  existingJson: string | null | undefined,
  incomingJson: string,
): string => {
  let incomingRaw: unknown;
  try {
    incomingRaw = JSON.parse(incomingJson);
  } catch {
    throw new Error('银行对账数据格式错误');
  }
  if (!isPlainObject(incomingRaw)) {
    throw new Error('银行对账数据必须是按账户和月份保存的对象');
  }
  const incoming = incomingRaw as ReconciliationMap;
  for (const [key, value] of Object.entries(incoming)) {
    if (UNSAFE_KEYS.has(key)) throw new Error('银行对账记录键不合法');
    if (!isPlainObject(value)) {
      throw new Error(`银行对账记录 ${key} 格式错误`);
    }
  }

  const existing = parseMap(existingJson);
  const merged: ReconciliationMap = { ...existing };
  Object.entries(incoming).forEach(([key, value]) => {
    const current = merged[key];
    if (!current || reconciledMs(value) >= reconciledMs(current)) {
      merged[key] = value;
    }
  });
  return JSON.stringify(merged);
};
