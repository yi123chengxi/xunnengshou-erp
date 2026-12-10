import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { View, Text } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { onChatUnread } from '../services/chatBadge'

// 底部固定 Tab：任何页面都渲染同一组按键（首页/财务/市场/订单/我的）
const TABS = [
  { key: 'home', label: '首页', path: '/pages/workbench/index' },
  { key: 'finance', label: '财务', path: '/pages/finance/index' },
  { key: 'market', label: '市场', path: '/pages/market/index' },
  { key: 'order', label: '订单', path: '/pages/order/index' },
  { key: 'mine', label: '我的', path: '/pages/mine/index' },
]

// 黑色线性矢量风格图标：用边框/圆角拼出 24x24 线稿，避免小程序 image 对 SVG 支持不稳定
const LINE = '#111111'
const box = (style: CSSProperties): CSSProperties => ({ position: 'absolute', boxSizing: 'border-box', ...style })

const TabIcon = ({ name }: { name: string }) => {
  if (name === 'home') {
    return (
      <View style={{ position: 'relative', width: 24, height: 24 }}>
        <View style={box({ left: 6.5, top: 5.5, width: 11, height: 11, borderLeft: `2px solid ${LINE}`, borderTop: `2px solid ${LINE}`, transform: 'rotate(45deg)' })} />
        <View style={box({ left: 4, top: 11, width: 16, height: 11, border: `2px solid ${LINE}`, borderTop: 'none' })} />
        <View style={box({ left: 10, top: 15, width: 4, height: 7, background: LINE })} />
      </View>
    )
  }
  if (name === 'finance') {
    return (
      <View style={{ position: 'relative', width: 24, height: 24 }}>
        <View style={box({ left: 2, top: 5, width: 20, height: 14, border: `2px solid ${LINE}`, borderRadius: 2 })} />
        <View style={box({ left: 2, top: 5, width: 20, height: 4, borderBottom: `2px solid ${LINE}` })} />
        <View style={box({ right: 3, top: 10, width: 6, height: 6, border: `2px solid ${LINE}`, borderRadius: 3 })} />
      </View>
    )
  }
  if (name === 'market') {
    return (
      <View style={{ position: 'relative', width: 24, height: 24 }}>
        <View style={box({ left: 2, top: 5, width: 5, height: 2, background: LINE, transform: 'rotate(-20deg)' })} />
        <View style={box({ left: 4, top: 8, width: 17, height: 10, border: `2px solid ${LINE}`, borderTop: 'none', borderRadius: '0 0 3px 3px' })} />
        <View style={box({ left: 6, bottom: 2, width: 4, height: 4, border: `2px solid ${LINE}`, borderRadius: 2 })} />
        <View style={box({ right: 3, bottom: 2, width: 4, height: 4, border: `2px solid ${LINE}`, borderRadius: 2 })} />
      </View>
    )
  }
  if (name === 'order') {
    return (
      <View style={{ position: 'relative', width: 24, height: 24 }}>
        <View style={box({ left: 5, top: 2, width: 14, height: 20, border: `2px solid ${LINE}`, borderRadius: 1 })} />
        <View style={box({ left: 8, top: 7, width: 8, height: 2, background: LINE })} />
        <View style={box({ left: 8, top: 12, width: 8, height: 2, background: LINE })} />
        <View style={box({ left: 8, top: 17, width: 6, height: 2, background: LINE })} />
      </View>
    )
  }
  // mine：头像线条
  return (
    <View style={{ position: 'relative', width: 24, height: 24 }}>
      <View style={box({ left: 8, top: 2, width: 8, height: 8, border: `2px solid ${LINE}`, borderRadius: 4 })} />
      <View style={box({ left: 4, top: 12, width: 16, height: 10, border: `2px solid ${LINE}`, borderBottom: 'none', borderRadius: '8px 8px 0 0' })} />
    </View>
  )
}

// 「我的」键未读气泡：订阅 chatBadge 广播（接口未部署/未登录时静默为 0）
const AppTabBar = ({ current }: { current?: string }) => {
  const [unread, setUnread] = useState(0)
  useEffect(() => onChatUnread(setUnread), [])

  return (
    <View
      className="app-tab-bar"
      style={{
        position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 200,
        background: '#fff', borderTop: '1px solid #ebedf0',
        display: 'flex', padding: '8px 0 calc(8px + env(safe-area-inset-bottom))',
      }}
    >
      {TABS.map(t => (
        <View
          key={t.key}
          style={{ position: 'relative', flex: 1, textAlign: 'center' }}
          onClick={() => { if (t.key !== current) Taro.reLaunch({ url: t.path }) }}
        >
          {t.key === 'mine' && unread > 0 ? (
            <Text
              style={{
                position: 'absolute', top: -3, left: '50%', marginLeft: 6, zIndex: 2,
                minWidth: 17, height: 17, lineHeight: '17px', padding: '0 4px',
                borderRadius: 9, background: '#ff4d4f', color: '#fff', fontSize: 10,
                textAlign: 'center', boxSizing: 'border-box', overflow: 'hidden', whiteSpace: 'nowrap',
              }}
            >
              {unread > 99 ? '99+' : unread}
            </Text>
          ) : null}
          <View style={{ display: 'flex', justifyContent: 'center', marginBottom: 2 }}>
            <TabIcon name={t.key} />
          </View>
          <Text style={{ fontSize: 18, lineHeight: '24px', color: current === t.key ? '#1677ff' : '#8a94a6', fontWeight: current === t.key ? 600 : 400 }}>
            {t.label}
          </Text>
        </View>
      ))}
    </View>
  )
}

export default AppTabBar
