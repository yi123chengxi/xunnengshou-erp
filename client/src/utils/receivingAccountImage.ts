import { attachImageToRecord, isRenderableImageValue } from './imageSpace';

export interface ReceivingQrSnapshot {
  image: string;
  imageId: string;
}

const uploadInflight = new Map<string, Promise<ReceivingQrSnapshot>>();

export const isReceivingQrDataUrl = (value: unknown): boolean =>
  /^data:image\//i.test(String(value ?? '').trim());

export const isReceivingQrImageValue = (value: unknown): boolean => {
  const raw = String(value ?? '').trim();
  if (!raw || /^(wxfile:|http:\/\/tmp\/)/i.test(raw)) return false;
  return isRenderableImageValue(raw);
};

/**
 * 收款码统一入图片空间：
 * - 新图片（data:image）上传后返回服务器 URL + 图片 ID；
 * - 已是服务器 URL/历史可显示地址时原样复用；
 * - 空值或无效文本返回空，避免把坏值写进报销快照。
 */
export async function storeReceivingQrSnapshot(input: {
  image?: unknown;
  imageId?: unknown;
  accountKey?: string;
  accountName?: string;
  recordKey: string;
  recordName?: string;
  field?: string;
}): Promise<ReceivingQrSnapshot> {
  const raw = String(input.image ?? '').trim();
  const existingId = String(input.imageId ?? '').trim();
  if (!raw) return { image: '', imageId: existingId };
  if (!isReceivingQrDataUrl(raw)) {
    return {
      image: isReceivingQrImageValue(raw) ? raw : '',
      imageId: existingId,
    };
  }
  const cacheKey = `${input.recordKey}\u0000${input.accountKey || ''}\u0000${input.field || 'receivingAccountImage'}`;
  const existing = uploadInflight.get(cacheKey);
  if (existing) return existing;
  const task = attachImageToRecord(raw, {
    name: `收款码-${input.accountName || input.recordName || input.accountKey || input.recordKey}`,
    tags: ['报销', '收款码'],
    module: 'finance',
    moduleLabel: '财务管理-报销',
    childKey: 'receiving-account',
    childLabel: '收款账户',
    recordKey: input.recordKey,
    recordName: input.recordName || input.accountName || '',
    field: input.field || 'receivingAccountImage',
    public: false,
  }).then(attached => ({ image: attached.url, imageId: attached.imageId }))
    .finally(() => {
      if (uploadInflight.get(cacheKey) === task) uploadInflight.delete(cacheKey);
    });
  uploadInflight.set(cacheKey, task);
  return task;
}
