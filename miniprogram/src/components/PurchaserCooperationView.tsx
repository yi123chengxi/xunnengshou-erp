import { useState, useEffect } from 'react'
import { View, Text, Input } from '@tarojs/components'
import { getCooperationApps, CooperationAppBrief } from '../services/api'

/** 申请状态 → 文案与配色 */
const STATUS: Record<string, { text: string; color: string; bg: string; border: string }> = {
  pending: { text: '待处理', color: '#fa8c16', bg: '#fff7e6', border: '#ffd591' },
  approved: { text: '已通过', color: '#52c41a', bg: '#f6ffed', border: '#b7eb8f' },
  rejected: { text: '已拒绝', color: '#ff4d4f', bg: '#fff1f0', border: '#ffa39e' },
}
const statusOf = (s: string) => STATUS[s] || { text: s || '—', color: '#8c8c8c', bg: '#fafafa', border: '#d9d9d9' }

/**
 * 采购商「合作申请」：数据源为服务端权威真表 cooperation_apps（已替代全局键 cooperation_applications），
 * 过滤口径与 Web PurchaserCooperationManage 一致（只看本租户发起的申请、排除已作废）。
 * 只读：审批动作仍走网页版，避免小程序误写权威真表。
 */
const PurchaserCooperationView = ({ tick = 0 }: { tick?: number }) => {
  const [input, setInput] = useState('')
  const [applied, setApplied] = useState('')
  const [list, setList] = useState<CooperationAppBrief[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [detailItem, setDetailItem] = useState<CooperationAppBrief | null>(null)

  useEffect(() => {
    setLoaded(false)
    getCooperationApps(applied)
      .then(d => { setList(d.list || []); setFailed(false) })
      .catch(() => setFailed(true))
      .finally(() => setLoaded(true))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, applied])

  const detailFields = (a: CooperationAppBrief): [string, string][] => [
    ['申请编号', a.applicationId || '—'],
    ['目标供应商', a.targetSupplierName || '—'],
    ['供应商编号', a.targetSupplierNo || '—'],
    ['申请类型', a.type === 'terminate' ? '终止合作' : '合作申请'],
    ['申请状态', statusOf(a.status).text],
    ['发起方', a.supplierInitiated ? '供应商发起' : '采购商发起'],
    ['申请日期', a.applyDate || '—'],
    ['采购商公司', a.purchaserCompanyName || '—'],
    ['备注', a.remark || '—'],
  ]

  return (
    <View>
      <View style={{ display: 'flex', padding: '16px 24px 0', alignItems: 'center' }}>
        <Input
          style={{ flex: 1, marginBottom: 0, height: 36, lineHeight: '36px', fontSize: 17, padding: '0 11px', background: '#fff', border: '1px solid #c9d1da', borderRadius: 0, boxSizing: 'border-box' }}
          placeholderStyle="color:#9aa3ad;font-size:17px"
          placeholder="搜索供应商/备注/编号"
          value={input}
          onInput={e => setInput(e.detail.value)}
          onConfirm={() => setApplied(input.trim())}
        />
        <View
          style={{ marginLeft: 8, height: 36, lineHeight: '36px', padding: '0 16px', fontSize: 15, color: '#fff', background: '#1677ff', borderRadius: 0, flexShrink: 0, boxSizing: 'border-box' }}
          onClick={() => setApplied(input.trim())}
        >
          查询
        </View>
      </View>
      {loaded && !failed && (
        <View style={{ padding: '8px 24px 0' }}>
          <Text className="muted" style={{ fontSize: 15 }}>共 {list.length} 条申请</Text>
        </View>
      )}
      {loaded && failed && <View className="empty">合作申请数据暂不可用（服务端部署后即可用）</View>}
      {loaded && !failed && list.length === 0 && <View className="empty">暂无合作申请</View>}
      <View style={{ padding: '0 24px' }}>
        {list.map(a => {
          const st = statusOf(a.status)
          return (
            <View
              key={a.applicationId}
              style={{ background: '#fff', borderRadius: 0, padding: '10px 14px', marginTop: 8 }}
              onClick={() => setDetailItem(a)}
            >
              <View style={{ display: 'flex', alignItems: 'center' }}>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 17, fontWeight: 600, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                  {a.targetSupplierName || '—'}
                </Text>
                <Text style={{ flexShrink: 0, marginLeft: 8, fontSize: 12, color: st.color, background: st.bg, border: `1px solid ${st.border}`, borderRadius: 6, padding: '1px 8px' }}>
                  {st.text}
                </Text>
              </View>
              <Text style={{ display: 'block', fontSize: 13, color: '#1f2733', marginTop: 4 }}>
                {a.type === 'terminate' ? '终止合作' : '合作申请'}　{a.supplierInitiated ? '供应商发起' : '采购商发起'}
              </Text>
              {a.applyDate ? <Text style={{ display: 'block', fontSize: 12, color: '#5a6d85', marginTop: 2 }}>{a.applyDate}</Text> : null}
            </View>
          )
        })}
      </View>
      {detailItem && (
        <View>
          <View style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 }} onClick={() => setDetailItem(null)} />
          <View style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', padding: '16px 20px 28px', zIndex: 1001, maxHeight: '70%', boxSizing: 'border-box', overflowY: 'scroll' }}>
            <View style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>{detailItem.targetSupplierName || '申请详情'}</Text>
              <Text style={{ fontSize: 18, color: '#86909c' }} onClick={() => setDetailItem(null)}>×</Text>
            </View>
            {detailFields(detailItem).map(([label, value]) => (
              <View key={label} style={{ display: 'flex', alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid #f2f4f7' }}>
                <Text style={{ flexShrink: 0, width: 80, fontSize: 13, color: '#86909c' }}>{label}</Text>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: '#1f2733', wordBreak: 'break-all' }}>{value}</Text>
              </View>
            ))}
            <View style={{ marginTop: 12, fontSize: 12, color: '#86909c' }}>审批操作请在网页版「供应商 → 合作申请」中进行</View>
          </View>
        </View>
      )}
    </View>
  )
}

export default PurchaserCooperationView
