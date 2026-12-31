let mockUploadImage: jest.Mock;

jest.mock('../imageSpace', () => ({
  uploadImage: (...args: any[]) => mockUploadImage(...args),
  absoluteImageUrl: (url: string) => (url.startsWith('/uploads/images/')
    ? `https://xns114.com/api/images/file/${url.slice('/uploads/images/'.length).replace(/\.[a-z0-9]+$/i, '')}`
    : url),
  isRenderableImageValue: (value: string) => /^(data:image\/|https?:\/\/|\/)/i.test(String(value || '')),
}));

import { uploadPaymentQrcode, uploadPaymentScreenshot } from '../paymentImage';

describe('paymentImage 付款截图统一上传图片空间', () => {
  beforeEach(() => {
    mockUploadImage = jest.fn(async () => ({
      id: 'img_pay_1',
      url: '/uploads/images/buyer_123/img_pay_1.jpg',
      thumbUrl: '/uploads/images/buyer_123/img_pay_1.jpg',
    }));
  });

  it('空截图不请求图片空间', async () => {
    expect(await uploadPaymentScreenshot({ screenshot: '', recordKey: 'pay-1' })).toEqual({ url: '', imageId: '' });
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  it('已经上传过的图片地址直接复用，不重复上传', async () => {
    const existing = '/api/images/file/buyer_123/img_pay_1';
    expect(await uploadPaymentScreenshot({ screenshot: existing, recordKey: 'pay-1' })).toEqual({
      url: existing,
      imageId: 'img_pay_1',
    });
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  it('Base64 截图上传统一进入收付申请目录并只返回图片地址', async () => {
    const dataUrl = 'data:image/jpeg;base64,AAAA';
    const result = await uploadPaymentScreenshot({
      screenshot: dataUrl,
      recordKey: 'pay-88',
      recordName: '测试供应商付款截图',
    });
    expect(result.imageId).toBe('img_pay_1');
    expect(result.url).toBe('https://xns114.com/api/images/file/buyer_123/img_pay_1');
    expect(result.url).not.toContain('data:image');
    expect(mockUploadImage).toHaveBeenCalledTimes(1);
    const payload = mockUploadImage.mock.calls[0][0];
    expect(payload).toMatchObject({
      dataUrl,
      folder: '收付申请',
      public: false,
      tags: ['付款截图'],
      ref: {
        module: 'finance',
        moduleLabel: '收付申请',
        childKey: 'supplier-payments',
        recordKey: 'pay-88',
        field: 'screenshot',
      },
    });
  });

  it('非图片内容拒绝写入台账', async () => {
    let caught: any = null;
    try {
      await uploadPaymentScreenshot({ screenshot: 'not-an-image', recordKey: 'pay-1' });
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error).toBe(true);
    expect(String(caught?.message || '')).toContain('付款截图格式不正确');
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  it('超过体积上界的 Base64 拒绝写入图片空间', async () => {
    let caught: any = null;
    try {
      await uploadPaymentScreenshot({ screenshot: `data:image/jpeg;base64,${'A'.repeat(1_200_001)}`, recordKey: 'pay-2' });
    } catch (err) {
      caught = err;
    }
    expect(String(caught?.message || '')).toContain('付款截图体积过大');
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  it('上传未返回可用图片地址时 fail-closed', async () => {
    // 本项目 jest 类型为精简版，不提供 mockImplementationOnce：直接换掉一层实现即可
    mockUploadImage = jest.fn(async () => ({ id: 'img_bad', url: '', thumbUrl: '' }));
    let caught: any = null;
    try {
      await uploadPaymentScreenshot({ screenshot: 'data:image/jpeg;base64,AAAA', recordKey: 'pay-3' });
    } catch (err) {
      caught = err;
    }
    expect(String(caught?.message || '')).toContain('未写入图片空间');
  });

  it('付款申请收款码上传图片空间，只返回地址和图片 ID', async () => {
    const dataUrl = 'data:image/jpeg;base64,AAAA';
    const result = await uploadPaymentQrcode({
      qrcode: dataUrl,
      recordKey: 'payreq-88',
      recordName: '测试公司付款申请',
    });
    expect(result).toEqual({
      url: 'https://xns114.com/api/images/file/buyer_123/img_pay_1',
      imageId: 'img_pay_1',
    });
    expect(mockUploadImage).toHaveBeenCalledTimes(1);
    expect(mockUploadImage.mock.calls[0][0]).toMatchObject({
      dataUrl,
      folder: '收付申请',
      public: false,
      tags: ['收款码', '付款申请'],
      ref: {
        module: 'finance',
        moduleLabel: '收付申请',
        childKey: 'payment-requests',
        recordKey: 'payreq-88',
        field: 'recvQrcode',
      },
    });
  });
});
