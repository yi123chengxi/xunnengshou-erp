import Taro from '@tarojs/taro'
import { fullImageUrl } from './imageUrl'

/**
 * 图片 data URL 缓存（地址 → data URL）。
 *
 * 为什么需要：微信真机 <image> 对「无扩展名、仅靠 Content-Type」的地址可能直接拒绝渲染——
 * 本站 /api/images/file/<目录>/<id> 正是这种形态（带 .jpg 又会被面板 vhost 的图片扩展名正则劫持成 404，
 * 两侧是死锁）。表现就是「上传成功、清除按钮在、但缩略图一片空白」。
 * 已验证可达的通道是 wx.request：同一地址返回 200，于是拉 arraybuffer 转 data URL 回填，
 * data: 不依赖扩展名、也不依赖任何合法域名白名单，微信必然渲染。
 * 缓存按地址收敛：列表卡片与详情弹层读同一份，避免重复拉取。
 */
const cache = new Map<string, string>()
const inflight = new Map<string, Promise<string>>()

/** 已转好的 data URL（未命中返回空串，供组件做首帧同步渲染） */
export const peekImageDataUrl = (raw: string): string => {
  const url = fullImageUrl(raw)
  if (!url) return ''
  if (/^data:/i.test(url)) return url
  return cache.get(url) || ''
}

/** 取图片的 data URL：已缓存直接返回，重复请求复用同一 Promise，失败返回空串（调用方回退原地址） */
export const loadImageDataUrl = (raw: string): Promise<string> => {
  const url = fullImageUrl(raw)
  if (!url) return Promise.resolve('')
  if (/^data:/i.test(url)) return Promise.resolve(url)
  const hit = cache.get(url)
  if (hit) return Promise.resolve(hit)
  const pending = inflight.get(url)
  if (pending) return pending
  const task: Promise<string> = Taro.request({
    url, method: 'GET', responseType: 'arraybuffer', timeout: 20000,
    header: { Accept: 'image/*' },
  })
    .then((res: any) => {
      if (res.statusCode !== 200 || !res.data) return ''
      const h: any = res.header || {}
      const ctype = String(h['content-type'] || h['Content-Type'] || 'image/jpeg').split(';')[0]
      const b64 = (Taro as any).arrayBufferToBase64 ? (Taro as any).arrayBufferToBase64(res.data) : ''
      if (!b64) return ''
      const dataUrl = `data:${ctype};base64,${b64}`
      cache.set(url, dataUrl)
      return dataUrl
    })
    .catch(() => '')
    .then((v: string) => {
      // 无论成败都摘出在途表：成功已进 cache，失败允许后续重试（否则该地址被永久拉黑）
      inflight.delete(url)
      return v
    })
  inflight.set(url, task)
  return task
}
