import { useState, useEffect } from 'react'
import { View, Text } from '@tarojs/components'
import { getPurchaserRecon, PurchaserReconBrief } from '../services/api'

const money = (v: number) => `¥${(Math.round((Number(v) || 0) * 100) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/**
 * 采购商「对账管理」：数据源为服务端分平台对账库 recon_db_purchaser_<owner> 存活记录
 * （与 Web ReconciliationManage 采购商平台同库同源，墓碑不入列）。
 * 本方为采购商，故 ourAmount=采方金额、theirAmount=供方金额。
 * 只读：确认对账仍在网页版进行（供方确认走小程序 /wx/recon/:key/confirm，采方确认口径不同，未移植）。
 */
const PurchaserReconView = ({ tick = 0 }: { tick?: number }) => {
  const [list, setList] = useState<PurchaserReconBrief[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [detailItem, setDetailItem] = useState<PurchaserReconBrief | null>(null)

  useEffect(() => {
    setLoaded(false)
    getPurchaserRecon()
      .then(d => { setList(d.list || []); setFailed(false) })
      .catch(() => setFailed(true))
      .finally(() => setLoaded(true))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  const detailFields = (r: PurchaserReconBrief): [string, string][] => [
    ['单据编号', r.docNo || r.key || '—'],
    ['供应商', r.supplierName || '—'],
    ['采方金额', money(r.ourAmount)],
    ['供方金额', money(r.theirAmount)],
    ['发起方', r.initiator === 'supplier' ? '供应商' : (r.initiator === 'purchaser' ? '采购商' : (r.initiator || '—'))],
    ['发起时间', r.createdAt || '—'],
    ['对账状态', r.reconResult || '待对账'],
    ['差异说明', r.diffDesc || '—'],
  ]

  return (
    <View>
      {loaded && !failed && (
        <View style={{ padding: '8px 24px 0' }}>
          <Text className="muted" style={{ fontSize: 15 }}>共 {list.length} 条对账记录</Text>
        </View>
      )}
      {loaded && failed && <View className="empty">对账数据暂不可用（服务端部署后即可用）</View>}
      {loaded && !failed && list.length === 0 && <View className="empty">暂无对账记录</View>}
      <View style={{ padding: '0 24px' }}>
        {list.map(r => (
          <View
            key={r.key}
            style={{ background: '#fff', borderRadius: 0, padding: '10px 14px', marginTop: 8 }}
            onClick={() => setDetailItem(r)}
          >
            <View style={{ display: 'flex', alignItems: 'center' }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 17, fontWeight: 600, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{r.docNo || r.key}</Text>
              <Text style={{ flexShrink: 0, marginLeft: 8, fontSize: 12, color: r.initiator === 'supplier' ? '#1677ff' : '#fa8c16', background: r.initiator === 'supplier' ? '#e6f4ff' : '#fff7e6', border: `1px solid ${r.initiator === 'supplier' ? '#91caff' : '#ffd591'}`, borderRadius: 6, padding: '1px 8px' }}>
                {r.initiator === 'supplier' ? '供方发起' : '采方发起'}
              </Text>
            </View>
            <Text style={{ display: 'block', fontSize: 13, color: '#1f2733', marginTop: 4 }}>供应商：{r.supplierName || '—'}</Text>
            <Text style={{ display: 'block', fontSize: 13, color: '#1f2733', marginTop: 2 }}>采方 {money(r.ourAmount)}　供方 {money(r.theirAmount)}</Text>
            {r.reconResult ? <Text style={{ display: 'block', fontSize: 12, color: '#5a6d85', marginTop: 2 }}>{r.reconResult}</Text> : null}
            {r.createdAt ? <Text style={{ display: 'block', fontSize: 12, color: '#5a6d85', marginTop: 2 }}>{r.createdAt}</Text> : null}
          </View>
        ))}
      </View>
      {detailItem && (
        <View>
          <View style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 }} onClick={() => setDetailItem(null)} />
          <View style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', padding: '16px 20px 28px', zIndex: 1001, maxHeight: '70%', boxSizing: 'border-box', overflowY: 'scroll' }}>
            <View style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>{detailItem.docNo || detailItem.key}</Text>
              <Text style={{ fontSize: 18, color: '#86909c' }} onClick={() => setDetailItem(null)}>×</Text>
            </View>
            {detailFields(detailItem).map(([label, value]) => (
              <View key={label} style={{ display: 'flex', alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid #f2f4f7' }}>
                <Text style={{ flexShrink: 0, width: 80, fontSize: 13, color: '#86909c' }}>{label}</Text>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: '#1f2733', wordBreak: 'break-all' }}>{value}</Text>
              </View>
            ))}
            <View style={{ marginTop: 12, fontSize: 12, color: '#86909c' }}>确认对账请在网页版「供应商 → 对账管理」中进行</View>
          </View>
        </View>
      )}
    </View>
  )
}

export default PurchaserReconView
