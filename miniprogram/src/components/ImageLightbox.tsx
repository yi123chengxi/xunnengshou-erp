import { View, Text } from '@tarojs/components'
import SmartImage from './SmartImage'

/**
 * 全屏图片预览：点缩略图后弹出的大图层（点击任意处关闭）。
 * 不用 Taro.previewImage：它对 data: 地址的支持在真机上不稳定，
 * 而本站图片恰恰必须转成 data URL 才能渲染（见 utils/imageDataUrl.ts），故自绘一层保证必然可见。
 */
const ImageLightbox = ({ src, onClose }: { src: string; onClose: () => void }) => {
  if (!src) return null
  return (
    <View
      style={{ position: 'fixed', left: 0, right: 0, top: 0, bottom: 0, zIndex: 600, background: 'rgba(0,0,0,0.92)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      onClick={onClose}
    >
      <SmartImage src={src} mode="aspectFit" style={{ width: '100vw', height: '76vh', display: 'block' }} />
      <Text style={{ position: 'absolute', left: 0, right: 0, bottom: 'calc(48rpx + env(safe-area-inset-bottom))', textAlign: 'center', fontSize: '26rpx', color: 'rgba(255,255,255,0.75)' }}>
        点击任意处关闭
      </Text>
    </View>
  )
}

export default ImageLightbox
