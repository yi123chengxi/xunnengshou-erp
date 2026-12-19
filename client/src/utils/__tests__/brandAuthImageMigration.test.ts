jest.mock('../imageSpace', () => ({
  attachImageToRecord: jest.fn((_data: string, opts: any) => ({
    imageId: `img_${opts.field}`,
    url: `/uploads/images/owner/品牌管理/img_${opts.field}.jpg`,
    thumbUrl: `/uploads/images/owner/品牌管理/img_${opts.field}_t.jpg`,
    asset: {},
  })),
}));

import { attachImageToRecord } from '../imageSpace';
import { migrateBrandAuthImages } from '../brandAuthImageMigration';

describe('授权品牌图片迁移到图片空间', () => {
  beforeEach(() => {
    (attachImageToRecord as any).mockClear();
    (attachImageToRecord as any).mockImplementation((_data: string, opts: any) => ({
      imageId: `img_${opts.field}`,
      url: `/uploads/images/owner/品牌管理/img_${opts.field}.jpg`,
      thumbUrl: `/uploads/images/owner/品牌管理/img_${opts.field}_t.jpg`,
      asset: {},
    }));
  });

  it('单图与保证金退回多图都写入品牌管理文件夹，记录只保留图片地址', async () => {
    const result = await migrateBrandAuthImages('owner', [{
      key: 'BR-1', brandName: '测试品牌',
      laierShot: 'data:image/jpeg;base64,AAAA',
      brandShot: 'data:image/png;base64,BBBB',
      license: '/uploads/images/owner/品牌管理/img_existing.jpg',
      idcard: '', guarantee: '', image: '',
      depositReturnImages: ['data:image/jpeg;base64,CCCC', '/uploads/images/owner/品牌管理/img_done.jpg'],
    }]);
    expect(attachImageToRecord).toHaveBeenCalledTimes(3);
    expect(result.migratedRecords).toBe(1);
    expect(result.migratedImages).toBe(3);
    expect(result.list[0].laierShot).toContain('/品牌管理/');
    expect(result.list[0].brandShot).toContain('/品牌管理/');
    expect(result.list[0].depositReturnImages[0]).toContain('/品牌管理/');
    expect(result.list[0].depositReturnImages[1]).toContain('img_done.jpg');
    expect(JSON.stringify(result.list)).not.toContain('data:image/');
    expect(attachImageToRecord).toHaveBeenCalledTimes(3);
    expect((attachImageToRecord as any).mock.calls.every((call: any[]) => call[1].folder === '品牌管理')).toBe(true);
  });

  it('没有 Base64 的图片地址不重复上传', async () => {
    const result = await migrateBrandAuthImages('owner', [
      { key: 'BR-2', laierShot: '/uploads/images/owner/品牌管理/img_a.jpg', depositReturnImages: [] },
    ]);
    expect(result.migratedRecords).toBe(0);
    expect(attachImageToRecord).not.toHaveBeenCalled();
  });
});
