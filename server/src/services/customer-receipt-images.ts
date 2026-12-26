/**
 * 客户收款凭证图片空间化。
 *
 * 新收款确认由客户端先上传图片空间，customerReceipts_<owner>.voucher 只保存图片地址；
 * 这里幂等迁移历史台账中仍内嵌的 Base64 收款凭证，迁移前重新读取最新记录，避免覆盖
 * 同时发生的撤销/修改。
 */
import crypto from 'crypto';
import { readGenericRecordsAsLegacy, syncGenericRecords } from './generic-sync';
import {
  ServerImageReferenceInput,
  createImageAssetOnServer,
  findImageAssetByReference,
  imageDeliveryUrl,
} from '../routes/image.routes';

export interface CustomerReceiptImageMigrationResult {
  migrated: number;
  scanned: number;
}

const inFlight = new Map<string, Promise<CustomerReceiptImageMigrationResult>>();
const IMAGE_FIELDS = ['voucher', 'screenshot'] as const;

const keyOf = (owner: string): string => `customerReceipts_${owner}`;

function dataImageOf(value: unknown): string {
  const raw = String(value || '').trim();
  return /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(raw) ? raw : '';
}

function refOf(recordKey: string, recordName: string): ServerImageReferenceInput {
  return {
    module: 'finance',
    moduleLabel: '收付申请',
    childKey: 'customer-receipts',
    childLabel: '客户收款凭证',
    recordKey,
    recordName,
    field: 'voucher',
  };
}

async function runMigration(owner: string): Promise<CustomerReceiptImageMigrationResult> {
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
  const pending = rows.filter(row => row && String(row.key || '').trim()
    && IMAGE_FIELDS.some(field => !!dataImageOf(row[field])));
  if (pending.length === 0) return { migrated: 0, scanned: rows.length };

  const uploaded = new Map<string, Partial<Record<(typeof IMAGE_FIELDS)[number], { dataUrl: string; url: string; imageId: string }>>>();
  for (const row of pending) {
    const recordKey = String(row.key || '').trim();
    const customerName = String(row.customerName || row.payerName || row.customer || '客户').trim() || '客户';
    for (const field of IMAGE_FIELDS) {
      const dataUrl = dataImageOf(row[field]);
      if (!dataUrl) continue;
      const recordName = `${customerName}${field === 'voucher' ? '收款凭证' : '收款截图'}`.slice(0, 120);
      try {
        const ref = { ...refOf(recordKey, recordName), field };
        const existing = await findImageAssetByReference(owner, ref);
        const asset = existing || await createImageAssetOnServer({
          owner,
          uploader: String(row.operator || row.applicant || 'system').slice(0, 191),
          dataUrl,
          name: recordName,
          tags: ['收款凭证', '存量迁移'],
          folder: '收付申请',
          ref,
        });
        const entry = uploaded.get(recordKey) || {};
        entry[field] = { dataUrl, url: imageDeliveryUrl(asset.url), imageId: asset.id };
        uploaded.set(recordKey, entry);
      } catch (err: any) {
        console.warn(`[customer-receipt-images] ${owner}/${recordKey}/${field} 凭证迁移失败:`, err?.message || err);
      }
    }
  }
  if (uploaded.size === 0) return { migrated: 0, scanned: rows.length };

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
  let migrated = 0;
  for (const row of latestRows) {
    const recordKey = String(row?.key || '').trim();
    const images = uploaded.get(recordKey);
    if (!images) continue;
    const next = { ...row };
    let changed = false;
    for (const field of IMAGE_FIELDS) {
      const image = images[field];
      if (!image || dataImageOf(row[field]) !== image.dataUrl) continue;
      next[field] = image.url;
      next[`${field}ImageId`] = image.imageId;
      changed = true;
      migrated += 1;
    }
    if (changed) upserts.push(next);
  }
  if (upserts.length === 0) return { migrated: 0, scanned: latestRows.length };

  const digest = crypto.createHash('sha256').update([
    key,
    String(latest.updatedAt || 0),
    upserts.map(row => `${row.key}:${row.voucherImageId || ''}:${row.screenshotImageId || ''}`).join('|'),
  ].join('\u0000')).digest('hex').slice(0, 40);
  await syncGenericRecords({
    key,
    operationId: `customer-receipt-image-${digest}`,
    upserts,
    deletes: [],
    baseVersion: Number(snapshot.updatedAt) || 0,
  });
  return { migrated, scanned: latestRows.length };
}

export function migrateLegacyCustomerReceiptVouchers(owner: string): Promise<CustomerReceiptImageMigrationResult> {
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
