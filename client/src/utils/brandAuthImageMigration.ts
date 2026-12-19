/**
 * 授权品牌图片 → 图片空间“品牌管理”文件夹。
 *
 * 新上传在保存时直接转存；历史记录在页面打开时幂等迁移。
 * 成功后授权记录只保留图片读取地址，不再存 Base64。
 */
import { attachImageToRecord } from './imageSpace';

export const BRAND_AUTH_IMAGE_FOLDER = '品牌管理';

const SINGLE_FIELDS: Array<{ field: string; label: string }> = [
  { field: 'laierShot', label: '转我方截图' },
  { field: 'brandShot', label: '转账品牌方截图' },
  { field: 'license', label: '营业执照' },
  { field: 'idcard', label: '身份证' },
  { field: 'guarantee', label: '保证书' },
  { field: 'image', label: '图片' },
];

function isDataImage(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\//i.test(value);
}

export async function migrateBrandAuthImages<T extends Record<string, any>>(
  owner: string,
  records: T[],
  options: { strict?: boolean } = {},
): Promise<{ list: T[]; migratedRecords: number; migratedImages: number }> {
  let migratedRecords = 0;
  let migratedImages = 0;
  const list: T[] = [];
  for (const record of records || []) {
    if (!record || typeof record !== 'object') { list.push(record); continue; }
    const next: any = { ...record };
    const recordName = String(record.brandName || record.companyName || record.shopName || record.key || '品牌授权');
    let changed = false;
    const uploadOne = async (dataUrl: string, field: string, label: string): Promise<string | null> => {
      try {
        const asset = await attachImageToRecord(dataUrl, {
          name: `${recordName}-${label}`,
          tags: [BRAND_AUTH_IMAGE_FOLDER, label],
          module: 'brandauth',
          moduleLabel: BRAND_AUTH_IMAGE_FOLDER,
          childKey: 'authorized-brands',
          childLabel: '授权品牌',
          recordKey: String(record.key || recordName),
          recordName,
          field,
          folder: BRAND_AUTH_IMAGE_FOLDER,
          public: false,
        });
        migratedImages += 1;
        return asset.url;
      } catch (err: any) {
        if (options.strict) throw new Error(`图片上传图片空间失败：${err?.message || '网络异常'}`);
        console.warn('[brand-auth-image] 图片转存失败:', err?.message || err);
        return null;
      }
    };
    for (const item of SINGLE_FIELDS) {
      if (!isDataImage(next[item.field])) continue;
      const url = await uploadOne(next[item.field], item.field, item.label);
      if (url) { next[item.field] = url; changed = true; }
    }
    if (Array.isArray(next.depositReturnImages)) {
      const images: any[] = [];
      for (let index = 0; index < next.depositReturnImages.length; index += 1) {
        const value = next.depositReturnImages[index];
        if (!isDataImage(value)) { images.push(value); continue; }
        const url = await uploadOne(value, `depositReturnImage-${index + 1}`, `保证金退回凭证${index + 1}`);
        if (url) { images.push(url); changed = true; } else images.push(value);
      }
      next.depositReturnImages = images;
    }
    if (changed) migratedRecords += 1;
    list.push(next as T);
  }
  return { list, migratedRecords, migratedImages };
}
