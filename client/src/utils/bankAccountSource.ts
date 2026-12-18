/**
 * 银行账户（财务管理-银行账户）数据源统一读取。
 * 契约：本地缓存只作首帧兜底；异步读取先向服务器记录表增量对账并回填缓存，
 * 解决「没打开过银行账户页导致下拉为空」及「本地是旧账户列表」两类问题。
 */
import { fetchServerDataset } from './serverSync';
import { readFreshDataset } from './dataStore';
import { hydrateGenericRecord } from './genericRecordApi';
import { getOriginalSetItem } from './storageQuota';

export const bankAccountKey = (owner: string): string => `pageData_finance_bank-account_${owner}`;

// 同步读本地缓存（首帧初值用）
export const readLocalBankAccounts = (owner: string): any[] => {
  try {
    const raw = localStorage.getItem(bankAccountKey(owner));
    if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) return arr; }
  } catch { /* ignore */ }
  return [];
};

// 先向记录级服务器增量核对；网络不可用或服务端尚无记录时再回退本机主存/本地缓存。
export const loadBankAccountsAsync = async (owner: string): Promise<any[]> => {
  const local = readLocalBankAccounts(owner);
  const key = bankAccountKey(owner);
  const backfill = (arr: any[]) => {
    try { getOriginalSetItem()(key, JSON.stringify(arr)); } catch { /* ignore */ }
    return arr;
  };
  // 1) 服务器记录级真表（自动合并其他电脑刚新增/修改的账户，并更新本地镜像）
  try {
    const snapshot = await hydrateGenericRecord(key, false);
    if (Array.isArray(snapshot.list) && (snapshot.list.length > 0 || snapshot.updatedAt > 0)) {
      return snapshot.list;
    }
  } catch { /* 离线时继续使用本机副本 */ }
  // 2) 本机主存（IndexedDB，localStorage 仅为首屏缓存）
  try {
    const json = await readFreshDataset(key);
    if (json) { const arr = JSON.parse(json); if (Array.isArray(arr) && arr.length) return backfill(arr); }
  } catch { /* ignore */ }
  if (local.length) return local;
  // 3) 兼容旧数据集渠道
  try {
    const rec = await fetchServerDataset(key);
    if (rec?.json) {
      const arr = JSON.parse(rec.json);
      if (Array.isArray(arr) && arr.length) return backfill(arr);
    }
  } catch { /* ignore */ }
  return local;
};
