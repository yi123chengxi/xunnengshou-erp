import { attachImageToRecord } from './imageSpace';

export const RECHARGE_QR_IMAGE_FOLDER = '提现记录';

export interface RechargeQrRecordLike {
  key: string;
  shopName?: string;
  qrcode?: string;
  qrcodeImageId?: string;
}

/** 单个充值二维码写入图片空间「提现记录」文件夹，返回可直接落库的 URL 与图片 ID。 */
export async function uploadRechargeQrImage(
  source: File | string,
  opts: { recordKey: string; shopName?: string },
): Promise<{ imageId: string; url: string; thumbUrl: string }> {
  const recordName = opts.shopName || opts.recordKey || '充值二维码';
  const attached = await attachImageToRecord(source, {
    name: `充值二维码-${recordName}`,
    tags: [RECHARGE_QR_IMAGE_FOLDER, '充值二维码'],
    module: 'withdrawal',
    moduleLabel: RECHARGE_QR_IMAGE_FOLDER,
    childKey: 'recharge',
    childLabel: '充值记录',
    recordKey: opts.recordKey,
    recordName,
    field: 'qrcode',
    folder: RECHARGE_QR_IMAGE_FOLDER,
    public: false,
  });
  return { imageId: attached.imageId, url: attached.url, thumbUrl: attached.thumbUrl };
}

/**
 * 历史充值记录中的 Base64 二维码迁移到图片空间。
 * 迁移后记录只保留 URL 与图片 ID，避免整表 JSON 占满浏览器 localStorage。
 */
export async function migrateRechargeQrImages<T extends RechargeQrRecordLike>(
  records: T[],
  options: { strict?: boolean } = {},
): Promise<{ list: T[]; migratedRecords: number; migratedImages: number }> {
  let migratedRecords = 0;
  let migratedImages = 0;
  const list: T[] = [];

  for (const record of records || []) {
    if (!record || typeof record !== 'object') {
      list.push(record);
      continue;
    }
    const qrcode = typeof record.qrcode === 'string' ? record.qrcode : '';
    if (!/^data:image\//i.test(qrcode)) {
      list.push(record);
      continue;
    }
    try {
      const uploaded = await uploadRechargeQrImage(qrcode, {
        recordKey: String(record.key || ''),
        shopName: record.shopName,
      });
      list.push({ ...record, qrcode: uploaded.url, qrcodeImageId: uploaded.imageId });
      migratedRecords += 1;
      migratedImages += 1;
    } catch (err: any) {
      if (options.strict) {
        throw new Error(`充值二维码上传图片空间失败：${err?.message || '网络异常'}`);
      }
      console.warn('[recharge-qr-image] 二维码迁移失败:', err?.message || err);
      list.push(record);
    }
  }

  return { list, migratedRecords, migratedImages };
}
