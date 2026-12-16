import { API_BASE } from './apiBase';
import { attachImageToRecord } from './imageSpace';
import { syncGenericRecordChanges } from './genericRecordApi';
import { getOriginalSetItem } from './storageQuota';
import { saveDatasetAt } from './dataStore';
import { dailyBookkeepingRecordImages } from './dailyBookkeepingImages';

export interface DailyBookkeepingRecordLike {
  key: string;
  image?: string;
  images?: string[];
  hasImage?: boolean;
  imagePendingMigration?: boolean;
  _rowVersion?: number;
  voucherNo?: string;
  [key: string]: any;
}

export interface DailyBookkeepingLightResult {
  list: DailyBookkeepingRecordLike[];
  total: number;
  updatedAt: number;
}

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  return headers;
}

export const dailyBookkeepingViewCacheKey = (owner: string): string =>
  `daily_bookkeeping_view_${owner}`;

export function readDailyBookkeepingViewCache(owner: string): DailyBookkeepingRecordLike[] {
  if (!owner) return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(dailyBookkeepingViewCacheKey(owner)) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeDailyBookkeepingViewCache(owner: string, list: DailyBookkeepingRecordLike[]): void {
  if (!owner) return;
  try {
    localStorage.setItem(dailyBookkeepingViewCacheKey(owner), JSON.stringify(list));
  } catch { /* 轻量缓存写不进时仍保留当前页面内存数据 */ }
}

/** 记录级保存后同步维护旧整表镜像，兼容仍在读取 daily_bookkeeping_* 的财务联动页面。 */
export function mergeDailyBookkeepingMirror(
  owner: string,
  upserts: DailyBookkeepingRecordLike[],
  deletes: string[] = [],
): void {
  if (!owner) return;
  const key = `daily_bookkeeping_${owner}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return;
    const byKey = new Map<string, any>(
      (Array.isArray(parsed) ? parsed : [])
        .filter(row => row && row.key)
        .map(row => [String(row.key), row]),
    );
    deletes.forEach(recordKey => byKey.delete(String(recordKey || '')));
    upserts.forEach(record => {
      if (!record?.key) return;
      const { hasImage, imagePendingMigration, _rowVersion, ...clean } = record as any;
      byKey.set(String(record.key), clean);
    });
    const json = JSON.stringify(Array.from(byKey.values()));
    const ts = Date.now();
    getOriginalSetItem()(key, json);
    getOriginalSetItem()(`${key}_ts`, String(ts));
    saveDatasetAt(key, json, ts);
  } catch { /* 记录级真表仍是权威；镜像写不进时由后续同步重建 */ }
}

export async function fetchDailyBookkeepingLight(owner: string): Promise<DailyBookkeepingLightResult> {
  const res = await fetch(`${API_BASE}/records/daily-bookkeeping/list`, {
    headers: authHeaders(),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.code !== 200 || !Array.isArray(body?.data?.list)) {
    throw new Error(String(body?.message || '日常记账加载失败'));
  }
  const result: DailyBookkeepingLightResult = {
    list: body.data.list,
    total: Number(body.data.total) || body.data.list.length,
    updatedAt: Number(body.data.updatedAt) || 0,
  };
  writeDailyBookkeepingViewCache(owner, result.list);
  return result;
}

export async function fetchDailyBookkeepingRecord(
  recordKey: string,
): Promise<DailyBookkeepingRecordLike> {
  const res = await fetch(
    `${API_BASE}/records/daily-bookkeeping/record?key=${encodeURIComponent(recordKey)}`,
    { headers: authHeaders() },
  );
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.code !== 200 || !body?.data?.record) {
    throw new Error(String(body?.message || '凭证加载失败'));
  }
  return body.data.record;
}

async function fetchPendingImageBatch(limit = 5): Promise<DailyBookkeepingRecordLike[]> {
  const res = await fetch(
    `${API_BASE}/records/daily-bookkeeping/pending-images?limit=${limit}`,
    { headers: authHeaders() },
  );
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.code !== 200 || !Array.isArray(body?.data?.list)) return [];
  return body.data.list;
}

/**
 * 历史账簿图片迁移：每次只取少量 Base64 凭证，上传图片空间后再以记录级补丁更新。
 * 页面先显示轻量账务数据，图片迁移在后台分批进行。
 */
export async function migrateLegacyDailyBookkeepingImages(
  owner: string,
  maxBatches = 8,
): Promise<{ migrated: number; failed: number }> {
  let migrated = 0;
  let failed = 0;
  const datasetKey = `daily_bookkeeping_${owner}`;
  for (let batch = 0; batch < maxBatches; batch++) {
    const pending = await fetchPendingImageBatch(5);
    if (pending.length === 0) break;
    const upserts: DailyBookkeepingRecordLike[] = [];
    const rowVersions: Record<string, number> = {};
    for (const source of pending) {
      const rawImages = dailyBookkeepingRecordImages(source);
      if (!rawImages.some(raw => /^data:image\//i.test(raw))) continue;
      try {
        const nextImages: string[] = [];
        for (let index = 0; index < rawImages.length; index += 1) {
          const rawImage = rawImages[index];
          if (!/^data:image\//i.test(rawImage)) {
            nextImages.push(rawImage);
            continue;
          }
          const attached = await attachImageToRecord(rawImage, {
            module: 'finance',
            moduleLabel: '日常记账',
            childKey: 'daily-bookkeeping',
            childLabel: '日常记账',
            recordKey: source.key,
            recordName: source.voucherNo || source.key,
            field: index === 0 ? 'image' : `images[${index}]`,
            public: false,
          });
          nextImages.push(attached.url);
        }
        const { _rowVersion, hasImage, imagePendingMigration, ...record } = source;
        rowVersions[source.key] = Number(_rowVersion) || 0;
        upserts.push({
          ...record,
          image: nextImages[0] || '',
          images: nextImages,
        });
      } catch {
        failed++;
      }
    }
    if (upserts.length === 0) break;
    const result = await syncGenericRecordChanges(datasetKey, { upserts, rowVersions });
    if (!result.ok) {
      failed += upserts.length;
      break;
    }
    mergeDailyBookkeepingMirror(owner, upserts);
    migrated += result.written || upserts.length;
  }
  return { migrated, failed };
}

