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

/**
 * 写入图片空间前的显式体积上界（Base64 字符数）。
 * 页面粘贴/选图链路已由 compressImageFile 压到 ~800k 字符（约 600KB），这里兜住
 * 未经压缩的历史大图与外部传入值：付款凭证一旦入图片空间就会以地址形式跨租户投递，
 * 不能允许数 MB 的原图被永久落盘并对外可达。
 */
const MAX_SCREENSHOT_DATAURL_CHARS = 1_200_000;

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
    if (raw.length > MAX_SCREENSHOT_DATAURL_CHARS) {
      throw new Error('付款截图体积过大，请重新截图或压缩后再试');
    }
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
    // fail-closed：服务端没回一个可用的图片空间地址就直接报错，调用方据此阻止付款写入，
    // 不能把空地址写进台账后当作“已空图”默默放行。
    const url = absoluteImageUrl(asset?.url || '');
    if (!asset?.id || !url || !/(?:^|\/)(?:api\/images\/file|uploads\/images)\//i.test(url)) {
      throw new Error('付款截图未写入图片空间，请重试后再付款');
    }
    return { url, imageId: asset.id };
  }
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('/')) {
    const url = isRenderableImageValue(raw) ? raw : absoluteImageUrl(raw);
    if (!url) throw new Error('付款截图地址无效，请重新选择图片');
    return { url, imageId: imageIdFromUrl(url) || imageIdFromUrl(raw) };
  }
  throw new Error('付款截图格式不正确，请重新选择图片');
}

/**
 * 付款申请收款码统一进入图片空间「收付申请」目录。
 * 申请单只保存地址与图片 ID，避免 Base64 进入记录快照后拖慢整页加载。
 */
export async function uploadPaymentQrcode(input: {
  qrcode?: string;
  recordKey: string;
  recordName?: string;
}): Promise<UploadedPaymentScreenshot> {
  const raw = String(input.qrcode || '').trim();
  if (!raw) return { url: '', imageId: '' };
  if (/^data:image\//i.test(raw)) {
    if (raw.length > MAX_SCREENSHOT_DATAURL_CHARS) {
      throw new Error('收款码体积过大，请重新选择或压缩后再试');
    }
    const asset = await uploadImage({
      dataUrl: raw,
      thumbDataUrl: '',
      width: 0,
      height: 0,
      name: `收款码-${(input.recordName || input.recordKey || '付款申请').slice(0, 100)}`,
      tags: ['收款码', '付款申请'],
      folder: '收付申请',
      ref: {
        module: 'finance',
        moduleLabel: '收付申请',
        childKey: 'payment-requests',
        childLabel: '收/付申请',
        recordKey: input.recordKey,
        recordName: input.recordName || '',
        field: 'recvQrcode',
      },
      public: false,
    });
    const url = absoluteImageUrl(asset?.url || '');
    if (!asset?.id || !url || !/(?:^|\/)(?:api\/images\/file|uploads\/images)\//i.test(url)) {
      throw new Error('收款码未写入图片空间，请重试后再提交');
    }
    return { url, imageId: asset.id };
  }
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('/')) {
    const url = isRenderableImageValue(raw) ? raw : absoluteImageUrl(raw);
    if (!url) throw new Error('收款码地址无效，请重新选择图片');
    return { url, imageId: imageIdFromUrl(url) || imageIdFromUrl(raw) };
  }
  throw new Error('收款码格式不正确，请重新选择图片');
}
