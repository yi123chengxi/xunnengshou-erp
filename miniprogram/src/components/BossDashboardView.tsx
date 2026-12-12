import { useEffect, useState, type ReactNode } from 'react'
import { View, Text } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { getBossDashboard, BossDashboardMetrics } from '../services/api'

/**
 * 老板看板（财务管理子菜单）：指标与网页端 BossDashboard 逐字段同源。
 * 所有数值由服务端 /analytics/summary?scope=boss 用同一套公式算好后下发，
 * 手机端只做展示，不在本地重算，避免两端出现两个数。
 */
const PRIMARY = '#1e4a7e'
const money = (v: number | null | undefined) => `¥${(Number(v) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const qty = (v: number | null | undefined) => (Number(v) || 0).toLocaleString('zh-CN')

/** 指标卡：label / value / sub / 配色，与网页版 Statistic 卡片同结构 */
const Metric = ({ label, value, sub, color = PRIMARY, bg = '#f0f5ff' }: {
  label: string; value: string; sub?: string; color?: string; bg?: string
}) => (
  <View style={{
    width: '48.5%', boxSizing: 'border-box', borderRadius: 10, padding: '10px 12px',
    background: bg, border: `1px solid ${color}22`, marginBottom: 12,
  }}>
    <Text style={{ fontSize: '26rpx', color: '#5a6d85', display: 'block' }}>{label}</Text>
    <Text style={{ fontSize: '36rpx', fontWeight: 700, color, lineHeight: '46rpx', display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</Text>
    <Text style={{ fontSize: '22rpx', color: '#8c9bb6', marginTop: 2, display: 'block' }}>{sub || ''}</Text>
  </View>
)

const EMPTY: BossDashboardMetrics = {
  bankBalance: 0, bankCount: 0,
  arTotal: 0, arCount: 0, apTotal: 0, apCount: 0,
  raw: { amount: 0, qty: 0, count: 0 },
  semi: { amount: 0, qty: 0, count: 0 },
  finished: { amount: 0, qty: 0, count: 0 },
  lastMonthSalary: 0, lastMonthSalaryCount: 0, lastMonthLabel: '',
  monthSales: 0, monthSalesCount: 0,
  monthIn: 0, monthInCount: 0, monthOut: 0, monthOutCount: 0,
  curMonthLabel: '',
}

const BossDashboardView = ({ tick = 0 }: { tick?: number }) => {
  const [m, setM] = useState<BossDashboardMetrics>(EMPTY)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = async (silent = false) => {
    if (!silent) setBusy(true)
    try {
      const data = await getBossDashboard()
      setM(data || EMPTY)
      setFailed(false)
    } catch {
      // 保留上一次成功结果，不清空看板（与网页端一致）
      setFailed(true)
    } finally {
      setBusy(false)
      setLoaded(true)
    }
  }

  useEffect(() => { void load() }, [tick])

  const isPurchaser = false // 小程序财务 Tab 对应供应商平台；指标口径由服务端按账号身份算好

  const cards: { label: string; value: string; sub: string; color: string; bg: string }[] = [
    { label: '银行账户余额总和', value: money(m.bankBalance), sub: `共 ${m.bankCount} 个账户`, color: '#1677ff', bg: '#e6f4ff' },
    { label: '客户欠款总和', value: money(m.arTotal), sub: `${m.arCount} 家客户存在欠款`, color: '#f5222d', bg: '#fff1f0' },
    { label: '供应商应付总和', value: money(m.apTotal), sub: `${m.apCount} 家供应商待付款`, color: '#fa8c16', bg: '#fff7e6' },
    { label: '上月工资发放总额', value: money(m.lastMonthSalary), sub: `${m.lastMonthLabel} · ${m.lastMonthSalaryCount} 条发放记录`, color: '#722ed1', bg: '#f9f0ff' },
    { label: '原材料库存总和', value: money(m.raw.amount), sub: `数量合计 ${qty(m.raw.qty)} · ${m.raw.count} 种物料`, color: '#13c2c2', bg: '#e6fffb' },
    { label: '半成品库存总和', value: money(m.semi.amount), sub: `数量合计 ${qty(m.semi.qty)} · ${m.semi.count} 种半成品`, color: '#2f54eb', bg: '#f0f5ff' },
    { label: '库存商品总和', value: money(m.finished.amount), sub: `数量合计 ${qty(m.finished.qty)} · ${m.finished.count} 种成品`, color: '#faad14', bg: '#fffbe6' },
    { label: isPurchaser ? '本月采购金额' : '本月销售收入', value: money(m.monthSales), sub: `${m.curMonthLabel} · ${m.monthSalesCount} 笔账单`, color: '#52c41a', bg: '#f6ffed' },
    { label: '本月银行收入', value: money(m.monthIn), sub: `${m.curMonthLabel} · ${m.monthInCount} 笔收入`, color: '#52c41a', bg: '#f6ffed' },
    { label: '本月银行支出', value: money(m.monthOut), sub: `${m.curMonthLabel} · ${m.monthOutCount} 笔支出`, color: '#ff4d4f', bg: '#fff1f0' },
  ]

  return (
    <View>
      <View style={{ padding: '16px 24px 0' }}>
        <View style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <View>
            <Text style={{ fontSize: 20, fontWeight: 600, color: PRIMARY, display: 'block' }}>老板看板</Text>
            <Text style={{ fontSize: 13, color: '#8c8c8c', display: 'block', marginTop: 2 }}>
              经营核心指标一览 · 数据由服务器计算
            </Text>
          </View>
          <View
            style={{ padding: '4px 14px', fontSize: 14, color: '#fff', background: '#1677ff', borderRadius: 4 }}
            onClick={() => void load()}
          >
            {busy ? '刷新中' : '刷新'}
          </View>
        </View>

        {failed && (
          <View style={{ background: '#fff7e6', border: '1px solid #ffd591', borderRadius: 6, padding: '8px 12px', marginBottom: 12 }}>
            <Text style={{ fontSize: 13, color: '#d46b08' }}>统计数据加载失败，显示的是上一次结果（部署服务端接口后即可用）</Text>
          </View>
        )}
        {loaded && (
          <View style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between' }}>
            {cards.map((c): ReactNode => (
              <Metric key={c.label} label={c.label} value={c.value} sub={c.sub} color={c.color} bg={c.bg} />
            ))}
          </View>
        )}

        <View style={{ marginTop: 8, padding: '10px 12px', background: '#fafafa', borderRadius: 6 }}>
          <Text style={{ fontSize: 12, color: '#8c8c8c', lineHeight: '20px' }}>
            指标口径：银行余额/收支取银行账户与流水；客户欠款=采购总额−已收总额；供应商应付=采购总额−已付总额；
            库存金额=实际库存×成本价；上月工资=工资表上月实发合计；本月销售/采购取本月账单总额。
          </Text>
        </View>
      </View>
    </View>
  )
}

export default BossDashboardView
