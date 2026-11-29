/**
 * 银行账户（财务管理-银行账户）数据源统一读取。
 * 契约：本地缓存（localStorage）优先；缓存为空时回源服务器数据库并回填缓存，
 * 解决「下拉框只读 localStorage，未打开过银行账户页时缓存为空导致下拉无数据」的问题。
 */
import { fetchServerDataset } from './serverSync';
import { readFreshDataset } from './dataStore';

export const bankAccountKey = (owner: string): string => `pageData_finance_bank-account_${owner}`;

// 同步读本地缓存（首帧初值用）
export const readLocalBankAccounts = (owner: string): any[] => {
  try {
    const raw = localStorage.getItem(bankAccountKey(owner));
    if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) return arr; }
  } catch { /* ignore */ }
  return [];
};

// 本地有数据直接返回；为空则依次回源本机 IndexedDB 主存、服务器数据库，并回填缓存后返回
export const loadBankAccountsAsync = async (owner: string): Promise<any[]> => {
  const local = readLocalBankAccounts(owner);
  if (local.length) return local;
  const key = bankAccountKey(owner);
  const backfill = (arr: any[]) => { try { localStorage.setItem(key, JSON.stringify(arr)); } catch { /* ignore */ } return arr; };
  // 1) 本机可信副本（IndexedDB 主存，localStorage 仅为首屏缓存）
  try {
    const json = await readFreshDataset(key);
    if (json) { const arr = JSON.parse(json); if (Array.isArray(arr) && arr.length) return backfill(arr); }
  } catch { /* ignore */ }
  // 2) 服务器数据库
  try {
    const rec = await fetchServerDataset(key);
    if (rec?.json) {
      const arr = JSON.parse(rec.json);
      if (Array.isArray(arr) && arr.length) return backfill(arr);
    }
  } catch { /* ignore */ }
  return local;
};
