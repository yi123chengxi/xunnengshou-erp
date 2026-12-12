import { useState, useEffect } from 'react'
import { View, Text, Input } from '@tarojs/components'
import { getPurchaseBills, PurchaseBillBrief } from '../services/api'

const money = (v: number) => `¥${(Math.round((Number(v) || 0) * 100) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/**
 * 采购商「采购账单」：数据源为同步数据集 purchaser_bills_<owner>，与 Web PurchaserBillPage 同源。
 * 只读：账单新增/编辑/对账仍在网页版进行。退货登记（docType=return）为负数账单，金额按带符号展示。
 */
const PurchaseBillsView = ({ tick = 0 }: { tick?: number }) => {
  const [input, setInput] = useState('')
  const [applied, setApplied] = useState('')
  const [list, setList] = useState<PurchaseBillBrief[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [detailItem, setDetailItem] = useState<PurchaseBillBrief | null>(null)

  useEffect(() => {
    setLoaded(false)
    getPurchaseBills(applied)
      .then(d => { setList(d.list || []); setFailed(false) })
      .catch(() => setFailed(true))
      .finally(() => setLoaded(true))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, applied])

  const totalAmount = list.reduce((s, b) => s + (Number(b.totalAmount) || 0), 0)

  return (
    <View>
      <View style={{ display: 'flex', padding: '16px 24px 0', alignItems: 'center' }}>
        <Input
          style={{ flex: 1, marginBottom: 0, height: 36, lineHeight: '36px', fontSize: 17, padding: '0 11px', background: '#fff', border: '1px solid #c9d1da', borderRadius: 0, boxSizing: 'border-box' }}
          placeholderStyle="color:#9aa3ad;font-size:17px"
          placeholder="搜索单号/供应商"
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
          <Text className="muted" style={{ fontSize: 15 }}>共 {list.length} 单，合计 {money(totalAmount)}</Text>
        </View>
      )}
      {loaded && failed && <View className="empty">采购账单数据暂不可用（服务端部署后即可用）</View>}
      {loaded && !failed && list.length === 0 && <View className="empty">暂无采购账单</View>}
      <View style={{ padding: '0 24px' }}>
        {list.map(b => (
          <View
            key={b.key}
            style={{ background: '#fff', borderRadius: 0, padding: '10px 14px', marginTop: 8 }}
            onClick={() => setDetailItem(b)}
          >
            <View style={{ display: 'flex', alignItems: 'center' }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 17, fontWeight: 600, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                {b.outboundNo || b.key || '—'}
              </Text>
              <Text style={{ flexShrink: 0, marginLeft: 8, fontSize: 12, color: b.docType === 'return' ? '#ff4d4f' : '#5a6d85', background: b.docType === 'return' ? '#fff1f0' : '#f2f4f7', border: `1px solid ${b.docType === 'return' ? '#ffa39e' : '#e6e9ee'}`, borderRadius: 6, padding: '1px 8px' }}>
                {b.docType === 'return' ? '退货' : (b.reconcileResult || '未对账')}
              </Text>
            </View>
            <Text style={{ display: 'block', fontSize: 13, color: '#1f2733', marginTop: 4 }}>供应商：{b.supplier || '—'}</Text>
            <Text style={{ display: 'block', fontSize: 13, color: '#1f2733', marginTop: 2 }}>
              数量 {b.totalQty}　金额 {money(b.totalAmount)}
            </Text>
            {b.date ? <Text style={{ display: 'block', fontSize: 12, color: '#5a6d85', marginTop: 2 }}>{b.date}</Text> : null}
          </View>
        ))}
      </View>
      {/* 详情弹层：账单字段 + 明细行（服务端每单最多下发 50 条） */}
      {detailItem && (
        <View>
          <View style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 }} onClick={() => setDetailItem(null)} />
          <View style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', padding: '16px 20px 28px', zIndex: 1001, maxHeight: '70%', boxSizing: 'border-box', overflowY: 'scroll' }}>
            <View style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>{detailItem.outboundNo || '账单详情'}</Text>
              <Text style={{ fontSize: 18, color: '#86909c' }} onClick={() => setDetailItem(null)}>×</Text>
            </View>
            {([
              ['单号', detailItem.outboundNo || '—'],
              ['供应商', detailItem.supplier || '—'],
              ['日期', detailItem.date || '—'],
              ['总数量', String(detailItem.totalQty)],
              ['总金额', money(detailItem.totalAmount)],
              ['对账结果', detailItem.reconcileResult || '未对账'],
              ['差异说明', detailItem.diffNote || '—'],
              ['账单来源', detailItem.billSource || '—'],
              ['单据类型', detailItem.docType === 'return' ? '退货登记' : '出库账单'],
            ] as [string, string][]).map(([label, value]) => (
              <View key={label} style={{ display: 'flex', alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid #f2f4f7' }}>
                <Text style={{ flexShrink: 0, width: 80, fontSize: 13, color: '#86909c' }}>{label}</Text>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: '#1f2733', wordBreak: 'break-all' }}>{value}</Text>
              </View>
            ))}
            <View style={{ marginTop: 12, fontSize: 13, fontWeight: 600, color: '#1f2733' }}>
              货品明细（{detailItem.itemCount} 条{detailItem.itemCount > detailItem.items.length ? `，显示前 ${detailItem.items.length} 条` : ''}）
            </View>
            {detailItem.items.map((it, i) => (
              <View key={`${it.productCode}-${i}`} style={{ padding: '6px 0', borderBottom: '1px solid #f2f4f7' }}>
                <Text style={{ display: 'block', fontSize: 13, color: '#1f2733' }}>
                  {it.productCode || '—'}　{it.color || ''} {it.spec || ''}
                </Text>
                <Text style={{ display: 'block', fontSize: 12, color: '#5a6d85', marginTop: 2 }}>
                  款式编码 {it.styleCode || '—'}　数量 {it.quantity}　单价 {money(it.unitPrice)}　金额 {money(it.amount)}
                </Text>
              </View>
            ))}
          </View>
        </View>
      )}
    </View>
  )
}

export default PurchaseBillsView
