import { useState, useEffect } from 'react'
import { Image } from '@tarojs/components'
import { fullImageUrl } from '../utils/imageUrl'
import { loadImageDataUrl, peekImageDataUrl } from '../utils/imageDataUrl'

interface Props {
  /** 记录里存的原始图片地址（相对路径/完整 URL/data URL 均可，内部统一归一） */
  src: string
  mode?: 'aspectFill' | 'aspectFit' | 'widthFix' | 'heightFix' | 'scaleToFill'
  style?: any
  onClick?: () => void
}

/**
 * 业务图片：先用 data URL 渲染（见 utils/imageDataUrl.ts 的真机 <image> 限制说明），
 * 转不出来时回退原始地址碰运气，避免个别地址因转换失败而彻底不显示。
 * 替代各视图里裸写的 <Image src={fullImageUrl(x)} />——那种写法在真机上对本站图片就是空白。
 */
const SmartImage = ({ src, mode = 'aspectFill', style, onClick }: Props) => {
  const url = fullImageUrl(src)
  const [data, setData] = useState(() => peekImageDataUrl(src))
  useEffect(() => {
    if (!url) return
    const hit = peekImageDataUrl(src)
    if (hit) { setData(hit); return }
    let alive = true
    loadImageDataUrl(src).then(d => { if (alive && d) setData(d) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])
  if (!url) return null
  return <Image src={data || url} mode={mode} style={style} onClick={onClick} />
}

export default SmartImage
