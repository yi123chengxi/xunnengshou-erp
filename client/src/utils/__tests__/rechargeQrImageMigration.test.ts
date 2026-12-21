jest.mock('../imageSpace', () => ({
  attachImageToRecord: jest.fn((_source: File | string, opts: any) => ({
    imageId: `img_${opts.recordKey}`,
    url: `/uploads/images/owner/提现记录/img_${opts.recordKey}.jpg`,
    thumbUrl: `/uploads/images/owner/提现记录/img_${opts.recordKey}_t.jpg`,
    asset: {},
  })),
}));

import { attachImageToRecord } from '../imageSpace';
import {
  migrateRechargeQrImages,
  RECHARGE_QR_IMAGE_FOLDER,
  type RechargeQrRecordLike,
  uploadRechargeQrImage,
} from '../rechargeQrImageMigration';

describe('充值二维码迁移到图片空间', () => {
  beforeEach(() => {
    (attachImageToRecord as any).mockClear();
    (attachImageToRecord as any).mockImplementation((_source: File | string, opts: any) => ({
      imageId: `img_${opts.recordKey}`,
      url: `/uploads/images/owner/提现记录/img_${opts.recordKey}.jpg`,
      thumbUrl: `/uploads/images/owner/提现记录/img_${opts.recordKey}_t.jpg`,
      asset: {},
    }));
  });

  it('历史 Base64 二维码迁移到提现记录文件夹，记录只保留地址和图片 ID', async () => {
    const records: Array<RechargeQrRecordLike & { shopName?: string }> = [
      { key: 'rech-1', shopName: '测试店铺', qrcode: 'data:image/png;base64,AAAA' },
      { key: 'rech-2', shopName: '已完成店铺', qrcode: '/uploads/images/owner/提现记录/existing.jpg' },
    ];
    const result = await migrateRechargeQrImages(records);
    expect(attachImageToRecord).toHaveBeenCalledTimes(1);
    expect(result.migratedRecords).toBe(1);
    expect(result.migratedImages).toBe(1);
    expect(result.list[0].qrcode).toContain('/提现记录/');
    expect(result.list[0].qrcodeImageId).toBe('img_rech-1');
    expect(result.list[1].qrcode).toBe('/uploads/images/owner/提现记录/existing.jpg');
    expect(JSON.stringify(result.list)).not.toContain('data:image/');
    expect((attachImageToRecord as any).mock.calls[0][1]).toMatchObject({
      folder: RECHARGE_QR_IMAGE_FOLDER,
      moduleLabel: RECHARGE_QR_IMAGE_FOLDER,
      field: 'qrcode',
      public: false,
      tags: [RECHARGE_QR_IMAGE_FOLDER, '充值二维码'],
    });
  });

  it('已经是图片空间地址时不重复上传', async () => {
    const result = await migrateRechargeQrImages([
      { key: 'rech-3', qrcode: '/uploads/images/owner/提现记录/img_3.jpg', qrcodeImageId: 'img_3' },
    ]);
    expect(result.migratedRecords).toBe(0);
    expect(attachImageToRecord).not.toHaveBeenCalled();
  });

  it('单个二维码上传并返回 URL 与图片 ID', async () => {
    const result = await uploadRechargeQrImage('data:image/png;base64,BBBB', {
      recordKey: 'rech-4',
      shopName: '新店铺',
    });
    expect(result.imageId).toBe('img_rech-4');
    expect(result.url).toContain('/提现记录/');
  });
});
