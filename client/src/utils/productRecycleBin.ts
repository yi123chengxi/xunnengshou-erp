import { readFreshDataset } from './dataStore';
import { hydrateGenericRecord, syncGenericRecordChanges } from './genericRecordApi';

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
  try {
    const snapshot = await hydrateGenericRecord(key, false);
    return normalizeRows(JSON.stringify(snapshot.list));
  } catch {
    // 离线时仍保留本机镜像；恢复联网后记录级增量会补齐服务端变化。
    const raw = await readFreshDataset(key).catch(() => null);
    return normalizeRows(raw);
  }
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
): Promise<{ uploaded: boolean; accepted: any[] }> {
  const recycledAtTs = Date.now();
  const recycledAt = new Date(recycledAtTs).toISOString();
  const accepted = (Array.isArray(products) ? products : [])
    .filter(row => row && productIdentity(row))
    .map(row => ({
      ...row,
      _recycledAt: recycledAt,
      // 通用记录表用行时间判断是否可以覆盖已删除墓碑。再次把同一商品转入
      // 回收站时，时间必须晚于上次永久删除，否则会被墓碑防复活保护拒绝。
      updatedAtTs: recycledAtTs,
      _recycledBy: recycledBy || '',
      _recycleSource: sourcePage || '',
    }));
  if (accepted.length === 0 || !owner) return { uploaded: false, accepted: [] };

  const result = await syncGenericRecordChanges(productRecycleBinKey(owner), { upserts: accepted });
  return { uploaded: result.ok, accepted: result.ok ? accepted : [] };
}

/** 只有回收站页面应调用本函数；正式商品页不提供永久删除。 */
export async function permanentlyRemoveRecycleBinRows(owner: string, keys: string[]): Promise<boolean> {
  if (!owner) return false;
  const wanted = new Set((keys || []).map(value => String(value || '').trim()).filter(Boolean));
  if (wanted.size === 0) return false;
  const result = await syncGenericRecordChanges(productRecycleBinKey(owner), {
    deletes: Array.from(wanted),
  });
  return result.ok;
}

/** 正式商品恢复确认成功后调用；服务器写入失败时保留回收站副本。 */
export async function removeRestoredRowsFromRecycleBin(owner: string, keys: string[]): Promise<boolean> {
  return permanentlyRemoveRecycleBinRows(owner, keys);
}

export function stripRecycleMetadata(row: any): any {
  if (!row || typeof row !== 'object') return row;
  const clean = { ...row };
  delete clean._recycledAt;
  delete clean.updatedAtTs;
  delete clean._recycledBy;
  delete clean._recycleSource;
  return clean;
}
