import {
  applyOrderImageUrls,
  hasEmbeddedOrderImages,
  uploadEmbeddedOrderImages,
} from '../orderImageMigration';

jest.mock('../imageSpace', () => ({
  attachImageToRecord: jest.fn(),
  registerImageRef: jest.fn(),
}));

const imageSpaceMock: any = require('../imageSpace');
const attachImageToRecord: any = imageSpaceMock.attachImageToRecord;
const registerImageRef: any = imageSpaceMock.registerImageRef;

const IMG_A = 'data:image/jpeg;base64,AAAA';
const IMG_B = 'data:image/jpeg;base64,BBBB';

describe('orderImageMigration', () => {
  beforeEach(() => {
    attachImageToRecord.mockReset();
    registerImageRef.mockReset();
    registerImageRef.mockResolvedValue(true);
  });

  it('同一张图片被多张订单和出库单复用时只上传一次，并登记全部引用', async () => {
    attachImageToRecord.mockResolvedValue({
      imageId: 'img-1',
      url: '/uploads/images/wangli/订单管理/img-1.jpg',
    });
    const orders = [
      { id: 'MC1', shipImages: [IMG_A], sellerImages: [] },
      { id: 'MC2', shipImages: [IMG_A], sellerImages: [] },
    ];
    const outbounds = [
      { docNo: 'OUT1', images: [IMG_A] },
    ];

    const res = await uploadEmbeddedOrderImages(orders, outbounds);

    expect(attachImageToRecord).toHaveBeenCalledTimes(1);
    expect(res.uploaded).toBe(1);
    expect(res.urlByRaw[IMG_A]).toBe('/api/images/file/wangli/订单管理/img-1');
    expect(registerImageRef).toHaveBeenCalledTimes(2);
    expect(registerImageRef.mock.calls.map((call: any[]) => call[1].recordKey)).toEqual(['MC2', 'OUT1']);
  });

  it('替换 URL 时保留原数组顺序和未内嵌图片，不修改原对象', () => {
    const original = [
      { id: 'MC1', shipImages: [IMG_A, '/existing/img.jpg'], sellerImages: [IMG_B] },
      { id: 'MC2', shipImages: ['/existing/img2.jpg'] },
    ];
    const result = applyOrderImageUrls(original, [], {
      [IMG_A]: '/uploads/images/a.jpg',
      [IMG_B]: '/uploads/images/b.jpg',
    });

    expect(result.changed).toBe(true);
    expect(result.orders[0].shipImages).toEqual(['/uploads/images/a.jpg', '/existing/img.jpg']);
    expect(result.orders[0].sellerImages).toEqual(['/uploads/images/b.jpg']);
    expect(result.orders[1]).toBe(original[1]);
    expect(original[0].shipImages[0]).toBe(IMG_A);
  });

  it('上传失败时保留原 Base64，下一次可以重试', async () => {
    attachImageToRecord.mockRejectedValue(new Error('offline'));
    const orders = [{ id: 'MC1', shipImages: [IMG_A] }];

    const res = await uploadEmbeddedOrderImages(orders);
    const applied = applyOrderImageUrls(orders, [], res.urlByRaw);

    expect(res.uploaded).toBe(0);
    expect(res.failed).toBe(1);
    expect(applied.changed).toBe(false);
    expect(applied.orders[0].shipImages).toEqual([IMG_A]);
    expect(hasEmbeddedOrderImages(applied.orders)).toBe(true);
  });
});
