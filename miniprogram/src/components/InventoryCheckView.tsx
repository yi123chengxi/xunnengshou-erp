import { useState, useEffect, useMemo } from 'react'
import { View, Text, Input, ScrollView } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { getCheckProducts, getInventoryChecks, submitInventoryCheck } from '../services/api'
import type { CheckProduct, CheckStyle } from '../services/api'

// 库存盘点：与 Web「库存盘点」同口径——盘点数量覆盖实际库存 + 写库存日志 + 存盘点单；
// 差异点在契约：小程序只提交「数量被修改过」的商品编码，未动的一律不进盘点单。
// 弹窗两步：① 选商品（按款式编码 / 按商品编码）→ ② 改数量（改动标红）→ 确认盘点生效。

const MASK = { position: 'fixed', left: 0, right: 0, top: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 } as const
const PANEL = {
  position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 1001, background: '#f7f9fb',
  borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingBottom: 'calc(16px + env(safe-area-inset-bottom))',
  maxHeight: '86vh', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', overflow: 'hidden',
} as const
const HEAD = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px 10px' } as const
const BTN_PRIMARY = {
  height: 40, lineHeight: '40px', borderRadius: 8, background: '#1677ff', color: '#fff',
  fontSize: 15, fontWeight: 600, textAlign: 'center',
} as const
const BTN_GHOST = {
  height: 34, lineHeight: '34px', borderRadius: 6, background: '#fff', color: '#5a6d85',
  fontSize: 13, textAlign: 'center', border: '1px solid #d9e1ec',
} as const
const CARD = { background: '#fff', borderRadius: 10, padding: '10px 12px', margin: '0 16px 8px' } as const
const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } as const
const MUTED = { color: '#8a94a6', fontSize: 11 } as const

interface CheckItem {
  productCode: string
  productName: string
  styleCode: string
  unit: string
  spec: string
  systemStock: number
  checkQty: number
}

const InventoryCheckView = ({ tick = 0 }: { tick?: number }) => {
  const [checks, setChecks] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  // 弹窗
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<'pick' | 'edit'>('pick')
  const [mode, setMode] = useState<'style' | 'product'>('style')
  const [kw, setKw] = useState('')
  const [products, setProducts] = useState<CheckProduct[]>([])
  const [styles, setStyles] = useState<CheckStyle[]>([])
  const [picked, setPicked] = useState<CheckItem[]>([])
  const [remark, setRemark] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [expanded, setExpanded] = useState('')

  const loadChecks = () => {
    setLoading(true)
    getInventoryChecks()
      .then(d => setChecks(Array.isArray(d?.list) ? d.list : []))
      .catch(e => Taro.showToast({ title: e.message || '盘点单加载失败', icon: 'none' }))
      .finally(() => setLoading(false))
  }
  useEffect(() => { loadChecks() }, [tick])

  // 打开弹窗时一次性拉取全量成品 + 款式聚合；搜索在前端本地过滤，避免反复请求
  const openModal = () => {
    setOpen(true)
    setStep('pick')
    setMode('style')
    setKw('')
    setPicked([])
    setRemark('')
    setExpanded('')
    setLoading(true)
    getCheckProducts('')
      .then(d => { setProducts(Array.isArray(d?.list) ? d.list : []); setStyles(Array.isArray(d?.styles) ? d.styles : []) })
      .catch(e => Taro.showToast({ title: e.message || '商品列表加载失败', icon: 'none' }))
      .finally(() => setLoading(false))
  }

  const q = kw.trim().toLowerCase()
  // 按款式：本地过滤款式列表；按商品：本地过滤商品（编码/简称/款号）
  const filteredStyles = useMemo(
    () => q ? styles.filter(s => s.styleCode.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)) : styles,
    [styles, q],
  )
  const filteredProducts = useMemo(
    () => q ? products.filter(p => `${p.productCode}${p.shortName}${p.styleCode}`.toLowerCase().includes(q)) : products,
    [products, q],
  )

  const toItem = (p: CheckProduct): CheckItem => ({
    productCode: p.productCode,
    productName: p.shortName,
    styleCode: p.styleCode,
    unit: p.unit,
    spec: p.spec,
    systemStock: Number(p.stock) || 0,
    checkQty: Number(p.stock) || 0, // 默认自动填充当前库存数量
  })

  // 加入明细（按商品编码去重）
  const addItems = (rows: CheckProduct[]) => {
    setPicked(prev => {
      const exist = new Set(prev.map(i => i.productCode))
      const add = rows.filter(p => p.productCode && !exist.has(p.productCode)).map(toItem)
      return [...prev, ...add]
    })
  }
  const pickStyle = async (styleCode: string) => {
    // 按款式编码向服务端取该款式全部商品（不受前端列表 1000 条截断影响），再按编码精确过滤后自动加入盘点单
    try {
      const d = await getCheckProducts(styleCode)
      const rows = (Array.isArray(d?.list) ? d.list : []).filter(p => p.styleCode === styleCode)
      addItems(rows)
      Taro.showToast({ title: `已加入款式 ${styleCode} 的 ${rows.length} 个商品`, icon: 'none' })
    } catch (e: any) {
      Taro.showToast({ title: e.message || '款式商品加载失败', icon: 'none' })
    }
  }
  const pickProduct = (p: CheckProduct) => addItems([p])

  const removeItem = (code: string) => setPicked(prev => prev.filter(i => i.productCode !== code))
  // 数量改动：存数字，空串视为 0（用户可继续输入）
  const changeQty = (code: string, v: string) => {
    const n = Number(v)
    setPicked(prev => prev.map(i => i.productCode === code ? { ...i, checkQty: Number.isFinite(n) ? n : 0 } : i))
  }
  const changedItems = useMemo(
    () => picked.filter(i => i.checkQty !== i.systemStock),
    [picked],
  )

  const confirm = async () => {
    if (!changedItems.length) {
      Taro.showToast({ title: '没有修改任何数量，无需盘点', icon: 'none' })
      return
    }
    setSubmitting(true)
    try {
      const r = await submitInventoryCheck({
        items: changedItems.map(i => ({
          productCode: i.productCode, productName: i.productName, unit: i.unit, spec: i.spec, checkQty: i.checkQty,
        })),
        remark,
      })
      setOpen(false)
      Taro.showToast({ title: `盘点单 ${r.docNo} 已生效（${r.count} 项）`, icon: 'success', duration: 2500 })
      loadChecks()
    } catch (e: any) {
      Taro.showToast({ title: e.message || '盘点提交失败', icon: 'none' })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <View>
      {/* 页头说明 + 新增盘点按钮（醒目） */}
      <View style={{ padding: '4px 24px 10px' }}>
        <View style={{ ...MUTED, lineHeight: '16px' }}>
          盘点数量将覆盖商品实际库存，仅提交数量被修改过的商品编码。
        </View>
        <View
          style={{ ...BTN_PRIMARY, marginTop: 10 }}
          onClick={openModal}
        >
          ＋ 新增盘点
        </View>
      </View>

      {/* 历史盘点单 */}
      <View style={{ padding: '2px 24px 0' }}>
        <Text style={{ fontSize: 13, fontWeight: 600, color: '#1e4a7e' }}>盘点记录（{checks.length}）</Text>
      </View>
      {loading && checks.length === 0 && <View style={{ ...MUTED, textAlign: 'center', padding: '20px 0' }}>加载中…</View>}
      {!loading && checks.length === 0 && <View style={{ ...MUTED, textAlign: 'center', padding: '20px 0' }}>暂无盘点记录</View>}
      {checks.map(c => {
        const openItem = expanded === c.key
        return (
          <View key={c.key} style={CARD} onClick={() => setExpanded(openItem ? '' : c.key)}>
            <View style={ROW}>
              <Text style={{ fontSize: 13, fontWeight: 600 }}>{c.docNo || c.key}</Text>
              <Text style={{ fontSize: 11, color: '#52c41a', background: '#f6ffed', padding: '2px 6px', borderRadius: 4 }}>{c.status || '已生效'}</Text>
            </View>
            <View style={{ ...ROW, marginTop: 4 }}>
              <Text style={MUTED}>{c.createTime}</Text>
              <Text style={MUTED}>{c.items?.length || 0} 项 · {c.operator || '—'}</Text>
            </View>
            {c.remark ? <View style={{ ...MUTED, marginTop: 2 }}>备注：{c.remark}</View> : null}
            {openItem ? (
              <View style={{ marginTop: 6, borderTop: '1px solid #eef1f5', paddingTop: 6 }}>
                {(c.items || []).map((it: any, idx: number) => (
                  <View key={idx} style={{ ...ROW, padding: '3px 0' }}>
                    <Text style={{ fontSize: 11 }}>{it.productCode} {it.productName}</Text>
                    <Text style={{ fontSize: 11, color: it.diff > 0 ? '#f5222d' : '#1677ff' }}>
                      {it.systemStock} → {it.checkQty}（{it.diff > 0 ? '+' : ''}{it.diff}）
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        )
      })}
      <View style={{ height: 20 }} />

      {/* 新增盘点弹窗 */}
      {open ? (
        <View>
          <View style={MASK} onClick={() => setOpen(false)} />
          <View style={PANEL}>
            <View style={HEAD}>
              <View style={{ display: 'flex', alignItems: 'center' }}>
                {step === 'edit' ? (
                  <Text
                    style={{ fontSize: 13, color: '#1677ff', marginRight: 12 }}
                    onClick={() => setStep('pick')}
                  >
                    ‹ 返回选品
                  </Text>
                ) : null}
                <Text style={{ fontSize: 16, fontWeight: 600 }}>
                  {step === 'pick' ? '选择盘点商品' : '填写盘点数量'}
                </Text>
              </View>
              <Text style={{ fontSize: 20, color: '#8a94a6', lineHeight: '20px' }} onClick={() => setOpen(false)}>×</Text>
            </View>

            {step === 'pick' ? (
              <View style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
                {/* 选择模式切换 */}
                <View style={{ display: 'flex', padding: '0 16px 8px' }}>
                  <View
                    style={{ flex: 1, ...BTN_GHOST, background: mode === 'style' ? '#1677ff' : '#fff', color: mode === 'style' ? '#fff' : '#5a6d85', borderColor: mode === 'style' ? '#1677ff' : '#d9e1ec', marginRight: 6 }}
                    onClick={() => { setMode('style'); setKw('') }}
                  >
                    按款式编码
                  </View>
                  <View
                    style={{ flex: 1, ...BTN_GHOST, background: mode === 'product' ? '#1677ff' : '#fff', color: mode === 'product' ? '#fff' : '#5a6d85', borderColor: mode === 'product' ? '#1677ff' : '#d9e1ec', marginLeft: 6 }}
                    onClick={() => { setMode('product'); setKw('') }}
                  >
                    按商品编码
                  </View>
                </View>
                {/* 搜索框 */}
                <View style={{ padding: '0 16px 8px' }}>
                  <Input
                    style={{ height: 32, background: '#fff', border: '1px solid #c9d4e3', borderRadius: 6, padding: '0 10px', fontSize: 13, boxSizing: 'border-box' }}
                    placeholder={mode === 'style' ? '搜索款式编码 / 款式名称' : '搜索商品编码 / 简称'}
                    placeholderStyle="color:#b0bcca;font-size:13px"
                    value={kw}
                    onInput={e => setKw(e.detail.value)}
                  />
                </View>
                {/* 候选列表 */}
                <ScrollView scrollY style={{ flex: 1, minHeight: 120, padding: '0 0 4px' }}>
                  {loading ? <View style={{ ...MUTED, textAlign: 'center', padding: '20px 0' }}>商品加载中…</View> : null}
                  {!loading && mode === 'style' && filteredStyles.length === 0 ? (
                    <View style={{ ...MUTED, textAlign: 'center', padding: '20px 0' }}>无匹配款式</View>
                  ) : null}
                  {!loading && mode === 'style' && filteredStyles.map(s => (
                    <View key={s.styleCode} style={CARD} onClick={() => pickStyle(s.styleCode)}>
                      <View style={ROW}>
                        <Text style={{ fontSize: 13, fontWeight: 600 }}>{s.styleCode}</Text>
                        <Text style={{ fontSize: 12, color: '#1677ff' }}>{s.count} 个商品 ›</Text>
                      </View>
                      <View style={{ ...MUTED, marginTop: 2 }}>{s.name || '—'}（点选自动加入该款式全部商品）</View>
                    </View>
                  ))}
                  {!loading && mode === 'product' && filteredProducts.length === 0 ? (
                    <View style={{ ...MUTED, textAlign: 'center', padding: '20px 0' }}>无匹配商品</View>
                  ) : null}
                  {!loading && mode === 'product' && filteredProducts.map(p => (
                    <View key={p.productCode} style={CARD} onClick={() => pickProduct(p)}>
                      <View style={ROW}>
                        <Text style={{ fontSize: 13, fontWeight: 600 }}>{p.productCode}</Text>
                        <Text style={{ fontSize: 12, color: '#1677ff' }}>库存 {p.stock} ＋</Text>
                      </View>
                      <View style={{ ...MUTED, marginTop: 2 }}>
                        {p.shortName}{p.styleCode ? ` · 款号 ${p.styleCode}` : ''}
                      </View>
                    </View>
                  ))}
                </ScrollView>
                {/* 已选数量 + 下一步 */}
                <View style={{ padding: '8px 16px 4px', borderTop: '1px solid #ebedf0', background: '#fff' }}>
                  <View style={ROW}>
                    <Text style={{ fontSize: 13, color: '#5a6d85' }}>已选 {picked.length} 个商品</Text>
                    <View
                      style={{ ...BTN_PRIMARY, padding: '0 24px', height: 36, lineHeight: '36px', opacity: picked.length ? 1 : 0.5 }}
                      onClick={() => picked.length ? setStep('edit') : Taro.showToast({ title: '请先选择商品', icon: 'none' })}
                    >
                      下一步 · 填数量
                    </View>
                  </View>
                </View>
              </View>
            ) : (
              <View style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
                <View style={{ ...MUTED, padding: '0 16px 8px' }}>
                  共 {picked.length} 项，其中 <Text style={{ color: '#f5222d', fontWeight: 600 }}>{changedItems.length}</Text> 项已修改（红色为改动数量）。未修改的不提交。
                </View>
                <ScrollView scrollY style={{ flex: 1, minHeight: 120 }}>
                  {picked.map(it => {
                    const changed = it.checkQty !== it.systemStock
                    return (
                      <View key={it.productCode} style={CARD}>
                        <View style={ROW}>
                          <Text style={{ fontSize: 12, fontWeight: 600 }}>
                            {it.productCode} {it.productName}
                          </Text>
                          <Text style={{ fontSize: 12, color: '#f5222d' }} onClick={() => removeItem(it.productCode)}>移除</Text>
                        </View>
                        <View style={{ ...MUTED, marginTop: 2 }}>
                          款号 {it.styleCode || '—'}　系统库存 {it.systemStock}{it.unit ? ` ${it.unit}` : ''}
                        </View>
                        <View style={{ ...ROW, marginTop: 6 }}>
                          <Text style={{ fontSize: 12, color: '#5a6d85' }}>盘点数量</Text>
                          <Input
                            type="number"
                            style={{
                              width: 100, height: 30, lineHeight: '30px', textAlign: 'right',
                              border: '1px solid #c9d4e3', borderRadius: 6, padding: '0 8px', boxSizing: 'border-box',
                              fontSize: 14, fontWeight: 600, color: changed ? '#f5222d' : '#1e4a7e',
                              background: changed ? '#fff5f5' : '#fff',
                            }}
                            value={String(it.checkQty)}
                            onInput={e => changeQty(it.productCode, e.detail.value)}
                          />
                        </View>
                      </View>
                    )
                  })}
                </ScrollView>
                {/* 备注 + 确认盘点 */}
                <View style={{ padding: '6px 16px 4px', borderTop: '1px solid #ebedf0', background: '#fff' }}>
                  <Input
                    style={{ height: 32, background: '#fff', border: '1px solid #c9d4e3', borderRadius: 6, padding: '0 10px', fontSize: 13, boxSizing: 'border-box' }}
                    placeholder="盘点备注（选填）"
                    placeholderStyle="color:#b0bcca;font-size:13px"
                    value={remark}
                    onInput={e => setRemark(e.detail.value)}
                  />
                  <View
                    style={{ ...BTN_PRIMARY, marginTop: 8, background: changedItems.length ? '#52c41a' : '#c9d4e3', opacity: submitting ? 0.6 : 1 }}
                    onClick={() => !submitting && confirm()}
                  >
                    {submitting ? '提交中…' : `确认盘点（${changedItems.length} 项）`}
                  </View>
                </View>
              </View>
            )}
          </View>
        </View>
      ) : null}
    </View>
  )
}

export default InventoryCheckView
