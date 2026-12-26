/**
 * 付款/退款凭证图片空间化。
 *
 * 页面只保存图片空间地址，不再把 Base64 截图写进付款台账、付款申请或待登记收件箱。
 * 上传前截图已由页面压缩到合理尺寸；这里直接提交原压缩图，避免二次 canvas 重编码。
 */
import { absoluteImageUrl, isRenderableImageValue, uploadImage } from './imageSpace';

export interface UploadedPaymentScreenshot {
  url: string;
  imageId: string;
}

function imageIdFromUrl(value: string): string {
  const match = /\/(?:uploads\/images|api\/images\/file)\/[^?#]*?\/(img_[a-zA-Z0-9_-]+?)(?:_t)?(?:\.[a-z0-9]+)?(?:[?#]|$)/i.exec(value);
  return match ? match[1] : '';
}

/**
 * 把付款截图上传统一落到图片空间「收付申请」目录。
 * - 已是图片空间/网络地址时直接复用，保证重复调用幂等不重传；
 * - 空值返回空地址；
 * - 上传失败抛错，由调用方阻止付款写入，绝不退回把 Base64 写进业务台账。
 */
export async function uploadPaymentScreenshot(input: {
  screenshot?: string;
  recordKey: string;
  recordName?: string;
  module?: string;
  moduleLabel?: string;
  childKey?: string;
  folder?: string;
  tags?: string[];
}): Promise<UploadedPaymentScreenshot> {
  const raw = String(input.screenshot || '').trim();
  if (!raw) return { url: '', imageId: '' };
  if (/^data:image\//i.test(raw)) {
    const asset = await uploadImage({
      dataUrl: raw,
      thumbDataUrl: '',
      width: 0,
      height: 0,
      name: (input.recordName || '付款截图').slice(0, 120),
      tags: input.tags || ['付款截图'],
      folder: input.folder || '收付申请',
      ref: {
        module: input.module || 'finance',
        moduleLabel: input.moduleLabel || '收付申请',
        childKey: input.childKey || 'supplier-payments',
        childLabel: '付款记录',
        recordKey: input.recordKey,
        recordName: input.recordName || '',
        field: 'screenshot',
      },
      public: false,
    });
    // 写绝对读取地址：旧页面即使直接 <Image src={字段}> 也能正常显示。
    return { url: absoluteImageUrl(asset.url), imageId: asset.id };
  }
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('/')) {
    return { url: isRenderableImageValue(raw) ? raw : absoluteImageUrl(raw), imageId: imageIdFromUrl(raw) };
  }
  throw new Error('付款截图格式不正确，请重新选择图片');
}
