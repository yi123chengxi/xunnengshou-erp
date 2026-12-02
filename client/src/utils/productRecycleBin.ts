import { readFreshDataset, saveDataset } from './dataStore';
import { safeSetItem } from './storageQuota';
import { declareShrink, flushDatasetUploadAsync } from './serverSync';

export const PRODUCT_RECYCLE_BIN_PREFIX = 'basic_data_product_recycle_bin_';

export function productRecycleBinKey(owner: string): string {
  return `${PRODUCT_RECYCLE_BIN_PREFIX}${owner}`;
}

export function productIdentity(row: any): string {
  return String(row?.key || row?.productCode || row?.id || '').trim();
}

function normalizeRows(raw: string | null): any[] {
  try {
    const rows = JSON.parse(raw || '[]');
    return Array.isArray(rows) ? rows.filter(row => row && productIdentity(row)) : [];
  } catch {
    return [];
  }
}

export async function loadProductRecycleBin(owner: string): Promise<any[]> {
  if (!owner) return [];
  const key = productRecycleBinKey(owner);
  const raw = await readFreshDataset(key).catch(() => null);
  return normalizeRows(raw);
}

async function persistRecycleBin(owner: string, rows: any[]): Promise<boolean> {
  const key = productRecycleBinKey(owner);
  const json = JSON.stringify(rows);
  safeSetItem(key, json);
  safeSetItem(`${key}_ts`, String(Date.now()));
  saveDataset(key, json);
  return flushDatasetUploadAsync(key, json).catch(() => false);
}

/**
 * 必须先让回收站副本落库，调用方才能从正式商品列表移除。
 * 若服务器不可用则返回 uploaded=false，正式列表保持不变。
 */
export async function addProductsToRecycleBin(
  owner: string,
  products: any[],
  sourcePage: string,
  recycledBy: string,
): Promise<{ uploaded: boolean; accepted: any[]; list: any[] }> {
  const accepted = (Array.isArray(products) ? products : [])
    .filter(row => row && productIdentity(row))
    .map(row => ({
      ...row,
      _recycledAt: new Date().toISOString(),
      _recycledBy: recycledBy || '',
      _recycleSource: sourcePage || '',
    }));
  if (accepted.length === 0 || !owner) return { uploaded: false, accepted: [], list: await loadProductRecycleBin(owner) };

  const current = await loadProductRecycleBin(owner);
  const byKey = new Map<string, any>();
  current.forEach(row => byKey.set(productIdentity(row), row));
  accepted.forEach(row => byKey.set(productIdentity(row), row));
  const list = Array.from(byKey.values());
  const uploaded = await persistRecycleBin(owner, list);
  return { uploaded, accepted, list };
}

/** 只有回收站页面应调用本函数；正式商品页不提供永久删除。 */
export async function permanentlyRemoveRecycleBinRows(owner: string, keys: string[]): Promise<boolean> {
  if (!owner) return false;
  const wanted = new Set((keys || []).map(value => String(value || '').trim()).filter(Boolean));
  if (wanted.size === 0) return false;
  const key = productRecycleBinKey(owner);
  const current = await loadProductRecycleBin(owner);
  const list = current.filter(row => !wanted.has(productIdentity(row)));
  declareShrink(key, Array.from(wanted));
  return persistRecycleBin(owner, list);
}

/** 正式商品恢复确认成功后调用；服务器写入失败时保留回收站副本。 */
export async function removeRestoredRowsFromRecycleBin(owner: string, keys: string[]): Promise<boolean> {
  return permanentlyRemoveRecycleBinRows(owner, keys);
}

export function stripRecycleMetadata(row: any): any {
  if (!row || typeof row !== 'object') return row;
  const clean = { ...row };
  delete clean._recycledAt;
  delete clean._recycledBy;
  delete clean._recycleSource;
  return clean;
}
