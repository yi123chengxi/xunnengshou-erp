/**
 * 供应商付款截图图片空间化。
 *
 * 新付款由客户端先上传图片空间，台账只保存图片地址；这里负责把存量
 * supplier_payments_<owner> 中仍内嵌的 Base64 截图幂等迁入图片空间，
 * 再把台账对应字段替换成图片读取地址。迁移前后都会重新读取记录，避免覆盖
 * 迁移期间发生的撤销/编辑等并发修改。
 */
import crypto from 'crypto';
import { readGenericRecordsAsLegacy, syncGenericRecords } from './generic-sync';
import {
  ServerImageReferenceInput,
  createImageAssetOnServer,
  findImageAssetByReference,
  imageDeliveryUrl,
} from '../routes/image.routes';

export interface SupplierPaymentScreenshotMigrationResult {
  migrated: number;
  scanned: number;
}

const inFlight = new Map<string, Promise<SupplierPaymentScreenshotMigrationResult>>();

function keyOf(owner: string): string {
  return `supplier_payments_${owner}`;
}

function dataImageOf(value: unknown): string {
  const raw = String(value || '').trim();
  return /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(raw) ? raw : '';
}

function refOf(recordKey: string, recordName: string): ServerImageReferenceInput {
  return {
    module: 'finance',
    moduleLabel: '收付申请',
    childKey: 'supplier-payments',
    childLabel: '供应商付款截图',
    recordKey,
    recordName,
    field: 'screenshot',
  };
}

async function runMigration(owner: string): Promise<SupplierPaymentScreenshotMigrationResult> {
  const key = keyOf(owner);
  const snapshot = await readGenericRecordsAsLegacy(key).catch(() => null);
  if (!snapshot) return { migrated: 0, scanned: 0 };
  let rows: any[] = [];
  try {
    const parsed = JSON.parse(snapshot.json || '[]');
    if (Array.isArray(parsed)) rows = parsed;
  } catch {
    return { migrated: 0, scanned: 0 };
  }
  const pending = rows.filter(row => row && String(row.key || '').trim() && dataImageOf(row.screenshot));
  if (pending.length === 0) return { migrated: 0, scanned: rows.length };

  const uploaded = new Map<string, { dataUrl: string; url: string; imageId: string }>();
  for (const row of pending) {
    const recordKey = String(row.key || '').trim();
    const dataUrl = dataImageOf(row.screenshot);
    const recordName = `${String(row.supplierName || row.supplier || '供应商').trim() || '供应商'}付款截图`.slice(0, 120);
    try {
      const ref = refOf(recordKey, recordName);
      const existing = await findImageAssetByReference(owner, ref);
      const asset = existing || await createImageAssetOnServer({
        owner,
        uploader: String(row.operator || 'system').slice(0, 191),
        dataUrl,
        name: recordName,
        tags: ['付款截图', '存量迁移'],
        folder: '收付申请',
        ref,
      });
      uploaded.set(recordKey, {
        dataUrl,
        url: imageDeliveryUrl(asset.url),
        imageId: asset.id,
      });
    } catch (err: any) {
      console.warn(`[supplier-payment-images] ${owner}/${recordKey} 截图迁移失败:`, err?.message || err);
    }
  }
  if (uploaded.size === 0) return { migrated: 0, scanned: rows.length };

  // 上传可能耗时数秒：重新读取最新记录，只替换仍是同一张 Base64 的行，保留并发撤销/编辑结果。
  const latest = await readGenericRecordsAsLegacy(key).catch(() => null);
  if (!latest) return { migrated: 0, scanned: rows.length };
  let latestRows: any[] = [];
  try {
    const parsed = JSON.parse(latest.json || '[]');
    if (Array.isArray(parsed)) latestRows = parsed;
  } catch {
    return { migrated: 0, scanned: rows.length };
  }
  const upserts: any[] = [];
  for (const row of latestRows) {
    const recordKey = String(row?.key || '').trim();
    const uploadedImage = uploaded.get(recordKey);
    if (!uploadedImage) continue;
    if (dataImageOf(row.screenshot) !== uploadedImage.dataUrl) continue;
    upserts.push({
      ...row,
      screenshot: uploadedImage.url,
      screenshotImageId: uploadedImage.imageId,
    });
  }
  if (upserts.length === 0) return { migrated: 0, scanned: latestRows.length };

  const digest = crypto.createHash('sha256').update([
    key,
    String(latest.updatedAt || 0),
    upserts.map(row => `${row.key}:${row.screenshotImageId}`).join('|'),
  ].join('\u0000')).digest('hex').slice(0, 40);
  await syncGenericRecords({
    key,
    operationId: `supplier-payment-image-${digest}`,
    upserts,
    deletes: [],
    baseVersion: Number(snapshot.updatedAt) || 0,
  });
  return { migrated: upserts.length, scanned: latestRows.length };
}

/** 幂等迁移某采购商全部历史付款截图；同一租户并发调用复用同一任务。 */
export function migrateLegacySupplierPaymentScreenshots(owner: string): Promise<SupplierPaymentScreenshotMigrationResult> {
  const clean = String(owner || '').trim();
  if (!clean) return Promise.resolve({ migrated: 0, scanned: 0 });
  const existing = inFlight.get(clean);
  if (existing) return existing;
  const task = runMigration(clean).finally(() => {
    if (inFlight.get(clean) === task) inFlight.delete(clean);
  });
  inFlight.set(clean, task);
  return task;
}
