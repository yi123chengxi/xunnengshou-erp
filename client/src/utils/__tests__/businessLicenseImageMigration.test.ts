jest.mock('../imageSpace', () => ({
  attachImageToRecord: jest.fn((_source: File | string, opts: any) => ({
    imageId: `img_${opts.recordKey}`,
    url: `/uploads/images/owner/店铺管理/img_${opts.recordKey}.jpg`,
    thumbUrl: `/uploads/images/owner/店铺管理/img_${opts.recordKey}_t.jpg`,
    asset: {},
  })),
}));

import { attachImageToRecord } from '../imageSpace';
import {
  BUSINESS_LICENSE_IMAGE_FOLDER,
  migrateBusinessLicenseImages,
  uploadBusinessLicenseImage,
} from '../businessLicenseImageMigration';

describe('营业执照图片迁移到图片空间', () => {
  beforeEach(() => {
    (attachImageToRecord as any).mockClear();
    (attachImageToRecord as any).mockImplementation((_source: File | string, opts: any) => ({
      imageId: `img_${opts.recordKey}`,
      url: `/uploads/images/owner/店铺管理/img_${opts.recordKey}.jpg`,
      thumbUrl: `/uploads/images/owner/店铺管理/img_${opts.recordKey}_t.jpg`,
      asset: {},
    }));
  });

  it('历史 Base64 图片上传到店铺管理文件夹，记录只保留图片地址和 ID', async () => {
    const result = await migrateBusinessLicenseImages([
      { key: 'bl-1', companyName: '甲公司', image: 'data:image/jpeg;base64,AAAA' },
      { key: 'bl-2', companyName: '乙公司', image: '/uploads/images/owner/店铺管理/existing.jpg', imageId: 'img_done' },
    ]);

    expect(attachImageToRecord).toHaveBeenCalledTimes(1);
    expect(result.migratedRecords).toBe(1);
    expect(result.migratedImages).toBe(1);
    expect(result.list[0].image).toContain('/店铺管理/');
    expect(result.list[0].imageId).toBe('img_bl-1');
    expect(result.list[1].image).toBe('/uploads/images/owner/店铺管理/existing.jpg');
    expect(JSON.stringify(result.list)).not.toContain('data:image/');
    expect((attachImageToRecord as any).mock.calls[0][1]).toMatchObject({
      module: 'shop-management',
      childKey: 'business-license',
      folder: BUSINESS_LICENSE_IMAGE_FOLDER,
      field: 'image',
      public: false,
    });
  });

  it('上传单张新图片返回地址与图片 ID', async () => {
    const uploaded = await uploadBusinessLicenseImage('data:image/png;base64,BBBB', {
      recordKey: 'bl-new',
      companyName: '新公司',
    });
    expect(uploaded.url).toContain('/店铺管理/');
    expect(uploaded.imageId).toBe('img_bl-new');
  });

  it('严格模式上传失败时不返回会写入 Base64 的记录', async () => {
    (attachImageToRecord as any).mockRejectedValueOnce(new Error('网络异常'));
    let error: any = null;
    try {
      await migrateBusinessLicenseImages([
        { key: 'bl-3', image: 'data:image/png;base64,CCCC' },
      ], { strict: true });
    } catch (err) {
      error = err;
    }
    expect(String(error?.message || '')).toContain('营业执照图片上传图片空间失败');
  });
});
