import { useState, useEffect } from 'react'
import { View, Text } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { readSelectCtx, selectCompany, WxAccountBrief } from '../../services/auth'

// 选择公司：微信绑定多个公司账号时，扫码/一键登录后在此选定进入（selectCompany 落 token 后进工作台）
const CompanySelect = () => {
  const [ctx, setCtx] = useState<{ ticket: string; list: WxAccountBrief[] } | null>(null)
  const [busy, setBusy] = useState('')

  useEffect(() => {
    const c = readSelectCtx()
    if (!c || !c.ticket || !(c.list || []).length) {
      // 凭证失效时原路返回登录页（本页由 navigateTo 打开）；用 redirectTo 会清掉返回链路把用户锁住
      Taro.navigateBack().catch(() => Taro.redirectTo({ url: '/pages/login/index' }))
      return
    }
    setCtx(c)
  }, [])

  const choose = async (username: string) => {
    if (busy) return
    setBusy(username)
    try {
      await selectCompany(username)
      // 无原生 tabBar，Tab 页跳转须用 reLaunch（switchTab 会 fail 致页面不跳转）
      Taro.reLaunch({ url: '/pages/workbench/index' })
    } catch (e: any) {
      Taro.showToast({ title: e.message || '选择失败，请重新登录', icon: 'none' })
      setBusy('')
    }
  }

  return (
    <View style={{ padding: '40px 32px' }}>
      {/* 表头与说明字号减半：40 → 20、26 → 13。
          注意：顶部蓝色系统导航栏的「选择公司」是原生 navigationBarTitleText，字号由微信控制，页面代码改不了 */}
      <Text style={{ fontSize: 20, fontWeight: 700, color: '#1f2733', display: 'block', marginBottom: 4 }}>选择公司</Text>
      <Text className="muted" style={{ display: 'block', marginBottom: 16, fontSize: 13 }}>该微信绑定了多个公司账号，请选择要进入的公司</Text>
      {(ctx?.list || []).map(it => (
        <View
          key={it.username}
          style={{ background: '#fff', borderRadius: 0, padding: '24px 28px', marginBottom: 20, boxShadow: '0 1px 4px rgba(31,39,51,0.06)' }}
          onClick={() => choose(it.username)}
        >
          <View style={{ display: 'flex', alignItems: 'center' }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              {/* 公司名字号 32 → 16（减半）：原先 32 在 weapp 按真实 px 渲染（约等于 64rpx），
                  长公司名会折成三行、把卡片撑高、账号行被挤到溢出；减半后单行即可容纳，
                  最后一行（账号行）得以完整显示 */}
              <Text style={{ display: 'block', fontSize: 16, fontWeight: 600, color: '#1f2733', lineHeight: 1.4 }}>{it.company || it.username}</Text>
              {/* 账号行与「选择」字号减半：24 → 12、26 → 13 */}
              <Text className="muted" style={{ display: 'block', fontSize: 12, marginTop: 2 }}>账号 {it.username}{it.name ? ` · ${it.name}` : ''}</Text>
            </View>
            <Text style={{ flexShrink: 0, marginLeft: 16, fontSize: 13, color: busy === it.username ? '#9ec9ff' : '#1677ff' }}>
              {busy === it.username ? '进入中…' : '选择 ›'}
            </Text>
          </View>
        </View>
      ))}
      <View style={{ marginTop: 24, textAlign: 'center' }}>
        {/* 返回登录改为蓝底白字实心按键，视觉上与卡片内的文字链「选择」区分开 */}
        <Text
          style={{ display: 'inline-block', fontSize: 13, color: '#fff', background: '#1677ff', padding: '8px 20px', borderRadius: 4 }}
          onClick={() => Taro.navigateBack().catch(() => Taro.redirectTo({ url: '/pages/login/index' }))}
        >
          返回登录
        </Text>
      </View>
    </View>
  )
}

export default CompanySelect
