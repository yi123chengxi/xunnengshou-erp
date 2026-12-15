const mockAttachImageToRecord: any = jest.fn();

jest.mock('../imageSpace', () => ({
  ...(jest as any).requireActual('../imageSpace'),
  attachImageToRecord: (...args: any[]) => mockAttachImageToRecord(...args),
}));

import {
  isReceivingQrDataUrl,
  isReceivingQrImageValue,
  storeReceivingQrSnapshot,
} from '../receivingAccountImage';

describe('receivingAccountImage', () => {
  beforeEach(() => (mockAttachImageToRecord as any).mockReset());

  it('新收款码 Base64 会先上传图片空间，再返回 URL 和图片 ID', async () => {
    (mockAttachImageToRecord as any).mockResolvedValue({
      imageId: 'img_qr_1',
      url: '/uploads/images/qr/account_1/code.jpg',
    });
    const out = await storeReceivingQrSnapshot({
      image: 'data:image/jpeg;base64,AAA',
      accountKey: 'ra-1',
      accountName: '张三收款码',
      recordKey: 'rb-1',
      recordName: '差旅报销',
    });
    expect(out).toEqual({
      image: '/uploads/images/qr/account_1/code.jpg',
      imageId: 'img_qr_1',
    });
    const calls = (mockAttachImageToRecord as any).mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe('data:image/jpeg;base64,AAA');
    expect(calls[0][1].name).toBe('收款码-张三收款码');
    expect(calls[0][1].recordKey).toBe('rb-1');
    expect(calls[0][1].field).toBe('receivingAccountImage');
    expect(calls[0][1].public).toBe(false);
  });

  it('已经是服务器图片地址时直接复用，不重复上传', async () => {
    const out = await storeReceivingQrSnapshot({
      image: '/uploads/images/qr/account_1/code.jpg',
      imageId: 'img_qr_1',
      recordKey: 'rb-1',
    });
    expect(out).toEqual({
      image: '/uploads/images/qr/account_1/code.jpg',
      imageId: 'img_qr_1',
    });
    expect(mockAttachImageToRecord.mock.calls.length).toBe(0);
  });

  it('过滤小程序临时路径与无效值，避免把不可跨端访问的地址写入报销单', async () => {
    expect(isReceivingQrDataUrl('data:image/png;base64,AAA')).toBe(true);
    expect(isReceivingQrImageValue('wxfile://tmp/a.jpg')).toBe(false);
    expect(isReceivingQrImageValue('http://tmp/a.jpg')).toBe(false);
    expect(isReceivingQrImageValue('/uploads/images/qr/a.jpg')).toBe(true);
    const out = await storeReceivingQrSnapshot({
      image: 'wxfile://tmp/a.jpg',
      recordKey: 'rb-1',
    });
    expect(out).toEqual({ image: '', imageId: '' });
  });
});
