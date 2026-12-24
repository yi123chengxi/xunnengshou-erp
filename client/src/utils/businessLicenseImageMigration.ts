/**
 * 营业执照图片 → 图片空间「店铺管理」文件夹。
 *
 * 新图上传后营业执照记录只保存 URL / 图片 ID；历史 Base64 图片在进入页面时幂等迁移，
 * 避免整张业务数据集超过浏览器 localStorage 配额。
 */
import { attachImageToRecord } from './imageSpace';

export const BUSINESS_LICENSE_IMAGE_FOLDER = '店铺管理';
export const BUSINESS_LICENSE_IMAGE_TAGS = ['店铺管理', '营业执照'];

export interface BusinessLicenseImageRecordLike {
  key?: string;
  companyName?: string;
  image?: string;
  imageId?: string;
}

export function isBusinessLicenseDataImage(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\//i.test(value);
}

export async function uploadBusinessLicenseImage(
  source: File | string,
  opts: { recordKey: string; companyName?: string },
): Promise<{ imageId: string; url: string; thumbUrl: string }> {
  const recordName = String(opts.companyName || opts.recordKey || '营业执照').trim();
  const attached = await attachImageToRecord(source, {
    name: `营业执照-${recordName}`,
    tags: BUSINESS_LICENSE_IMAGE_TAGS,
    module: 'shop-management',
    moduleLabel: BUSINESS_LICENSE_IMAGE_FOLDER,
    childKey: 'business-license',
    childLabel: '营业执照列表',
    recordKey: opts.recordKey || `bl-${Date.now()}`,
    recordName,
    field: 'image',
    folder: BUSINESS_LICENSE_IMAGE_FOLDER,
    public: false,
  });
  return { imageId: attached.imageId, url: attached.url, thumbUrl: attached.thumbUrl };
}

export async function migrateBusinessLicenseImages<T extends BusinessLicenseImageRecordLike>(
  records: T[],
  options: { strict?: boolean } = {},
): Promise<{ list: T[]; migratedRecords: number; migratedImages: number }> {
  let migratedRecords = 0;
  let migratedImages = 0;
  const list: T[] = [];

  for (const record of records || []) {
    if (!record || typeof record !== 'object' || !isBusinessLicenseDataImage(record.image)) {
      list.push(record);
      continue;
    }
    try {
      const uploaded = await uploadBusinessLicenseImage(record.image, {
        recordKey: String(record.key || ''),
        companyName: record.companyName,
      });
      list.push({ ...record, image: uploaded.url, imageId: uploaded.imageId });
      migratedRecords += 1;
      migratedImages += 1;
    } catch (err: any) {
      if (options.strict) {
        throw new Error(`营业执照图片上传图片空间失败：${err?.message || '网络异常'}`);
      }
      console.warn('[business-license-image] 图片迁移失败:', err?.message || err);
      list.push(record);
    }
  }

  return { list, migratedRecords, migratedImages };
}
