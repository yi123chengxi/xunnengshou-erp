import { useState, useEffect, useMemo } from 'react'
import { View, Text, Input, ScrollView } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { getCheckProducts, getInventoryChecks, submitInventoryCheck } from '../services/api'
import type { CheckProduct, CheckStyle } from '../services/api'

// 库存盘点：与 Web「库存盘点」同口径——盘点数量覆盖实际库存 + 写库存日志 + 存盘点单；
// 差异点在契约：小程序只提交「数量被修改过」的商品编码，未动的一律不进盘点单。
// 弹窗两步：① 选商品（按款式编码 / 按商品编码）→ ② 改数量（改动标红）→ 确认盘点生效。

const MASK = { position: 'fixed', left: 0, right: 0, top: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 } as const
// PANEL 必须给确定高度（height）而非 maxHeight：flex:1 的 ScrollView 需要父容器有确定高度才能收缩滚动，
// 否则列表按内容撑高、把底部操作栏顶出屏幕并被 overflow:hidden 裁掉（按钮既看不到也点不到）。
const PANEL = {
  position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 1001, background: '#f7f9fb',
  borderTopLeftRadius: 16, borderTopRightRadius: 16,
  height: '82vh', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', overflow: 'hidden',
} as const
const HEAD = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px 10px', flexShrink: 0 } as const
const BTN_PRIMARY = {
  height: 40, lineHeight: '40px', borderRadius: 8, background: '#1677ff', color: '#fff',
  fontSize: 15, fontWeight: 600, textAlign: 'center',
} as const
const BTN_GHOST = {
  height: 34, lineHeight: '34px', borderRadius: 6, background: '#fff', color: '#5a6d85',
  fontSize: 13, textAlign: 'center', border: '1px solid #d9e1ec',
} as const
// 底部固定操作栏：flexShrink:0 保证它永远留在弹窗底部，不随列表滚动
const FOOTER = {
  flexShrink: 0, background: '#fff', borderTop: '1px solid #ebedf0',
  padding: '8px 16px calc(8px + env(safe-area-inset-bottom))',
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
  /** 盘点数量输入原值（字符串）。空串 = 不盘点该行，提交时剔除；填了数字才按实际数量盘点 */
  qtyInput: string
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
  /** 选品步骤底部「已选 N 个商品」是否展开为可移除的已选清单 */
  const [pickedOpen, setPickedOpen] = useState(false)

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
    setPickedOpen(false)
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
    // 默认留空：不填代表不改变库存、不新增盘点，避免预填系统库存后用户必须逐个清零
    qtyInput: '',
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
  // 数量录入：保留原始输入（含空串），空串 = 该行不盘点
  const changeQty = (code: string, v: string) => {
    setPicked(prev => prev.map(i => i.productCode === code ? { ...i, qtyInput: v } : i))
  }
  /** 已填数量的行（空串/纯空白不算）；数字非法（NaN/负数）的行由 confirm 拦截提示 */
  const filledItems = useMemo(
    () => picked.filter(i => i.qtyInput.trim() !== ''),
    [picked],
  )
  /** 真正会生效的行：填了数字且与系统库存不同 */
  const changedItems = useMemo(
    () => filledItems.filter(i => {
      const n = Number(i.qtyInput)
      return Number.isFinite(n) && n >= 0 && n !== i.systemStock
    }),
    [filledItems],
  )

  /** 已选商品覆盖的规格种类数（规格为空的不计入），供底部栏左侧展示 */
  const specCount = useMemo(
    () => new Set(picked.map(i => (i.spec || '').trim()).filter(Boolean)).size,
    [picked],
  )

  const confirm = async () => {
    if (!filledItems.length) {
      Taro.showToast({ title: '未填写任何盘点数量（留空表示不盘点）', icon: 'none' })
      return
    }
    // 填了非法数字的行直接拦下，避免被服务端静默丢弃后用户以为已生效
    const bad = filledItems.find(i => {
      const n = Number(i.qtyInput)
      return !Number.isFinite(n) || n < 0
    })
    if (bad) {
      Taro.showToast({ title: `${bad.productCode} 数量需为不小于 0 的数字`, icon: 'none' })
      return
    }
    if (!changedItems.length) {
      Taro.showToast({ title: '填写的数量与系统库存一致，无需盘点', icon: 'none' })
      return
    }
    setSubmitting(true)
    try {
      const r = await submitInventoryCheck({
        items: changedItems.map(i => ({
          productCode: i.productCode, productName: i.productName, unit: i.unit, spec: i.spec,
          checkQty: Number(i.qtyInput),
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
                <View style={{ display: 'flex', padding: '0 16px 8px', flexShrink: 0 }}>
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
                <View style={{ padding: '0 16px 8px', flexShrink: 0 }}>
                  <Input
                    style={{ height: 32, background: '#fff', border: '1px solid #c9d4e3', borderRadius: 6, padding: '0 10px', fontSize: 13, boxSizing: 'border-box' }}
                    placeholder={mode === 'style' ? '搜索款式编码 / 款式名称' : '搜索商品编码 / 简称'}
                    placeholderStyle="color:#b0bcca;font-size:13px"
                    value={kw}
                    onInput={e => setKw(e.detail.value)}
                  />
                </View>
                {/* 候选列表（纵向滚动 + 显示滚动条；enhanced 下 showScrollbar 才生效） */}
                <ScrollView scrollY enhanced showScrollbar style={{ flex: 1, minHeight: 0, padding: '0 0 4px' }}>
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
                {/* 底部固定栏：左侧已选统计（可点击展开已选清单并逐个移除），右侧「下一步」 */}
                <View style={FOOTER}>
                  {pickedOpen ? (
                    /* 已选清单：纵向滚动，每行可移除；高度上限避免把候选列表挤没 */
                    <ScrollView scrollY enhanced showScrollbar style={{ maxHeight: 180, marginBottom: 8, border: '1px solid #e3e8ef', borderRadius: 8, background: '#fafbfc' }}>
                      {picked.length === 0 ? (
                        <View style={{ ...MUTED, textAlign: 'center', padding: '12px 0' }}>尚未选择商品</View>
                      ) : null}
                      {picked.map(it => (
                        <View
                          key={it.productCode}
                          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 10px', borderBottom: '1px solid #eef1f5' }}
                        >
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#1f2733' }}>
                              {it.productCode} {it.productName}
                            </Text>
                            <Text style={{ display: 'block', fontSize: 11, color: '#8a94a6', marginTop: 1 }}>
                              款号 {it.styleCode || '—'}
                              {it.spec ? ` · 规格 ${it.spec}` : ''} · 库存 {it.systemStock}{it.unit ? ` ${it.unit}` : ''}
                            </Text>
                          </View>
                          <Text
                            style={{ flexShrink: 0, marginLeft: 10, fontSize: 12, color: '#f5222d', padding: '2px 6px' }}
                            onClick={() => removeItem(it.productCode)}
                          >
                            移除
                          </Text>
                        </View>
                      ))}
                    </ScrollView>
                  ) : null}
                  <View style={ROW}>
                    <View
                      style={{ flex: 1, minWidth: 0 }}
                      onClick={() => setPickedOpen(v => !v)}
                    >
                      <Text style={{ display: 'block', fontSize: 13, color: '#1677ff' }}>
                        已选 {picked.length} 个商品 {pickedOpen ? '▴' : '▾'}
                      </Text>
                      <Text style={{ display: 'block', fontSize: 11, color: '#8a94a6', marginTop: 1 }}>规格 {specCount} 种</Text>
                    </View>
                    <View
                      style={{ ...BTN_PRIMARY, padding: '0 24px', height: 36, lineHeight: '36px', opacity: picked.length ? 1 : 0.5, flexShrink: 0 }}
                      onClick={() => picked.length ? setStep('edit') : Taro.showToast({ title: '请先选择商品', icon: 'none' })}
                    >
                      下一步 · 填数量
                    </View>
                  </View>
                </View>
              </View>
            ) : (
              <View style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
                <View style={{ ...MUTED, padding: '0 16px 8px', flexShrink: 0 }}>
                  共 {picked.length} 项，已填 {filledItems.length} 项，其中{' '}
                  <Text style={{ color: '#f5222d', fontWeight: 600 }}>{changedItems.length}</Text> 项生效（红色为改动数量）。留空的不盘点、不提交。
                </View>
                <ScrollView scrollY enhanced showScrollbar style={{ flex: 1, minHeight: 0 }}>
                  {picked.map(it => {
                    const filled = it.qtyInput.trim() !== ''
                    const n = Number(it.qtyInput)
                    const changed = filled && Number.isFinite(n) && n >= 0 && n !== it.systemStock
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
                              width: 110, height: 30, lineHeight: '30px', textAlign: 'right',
                              border: '1px solid #c9d4e3', borderRadius: 6, padding: '0 8px', boxSizing: 'border-box',
                              fontSize: 14, fontWeight: 600, color: changed ? '#f5222d' : '#1e4a7e',
                              background: changed ? '#fff5f5' : '#fff',
                            }}
                            placeholder="留空=不盘点"
                            placeholderStyle="color:#b0bcca;font-size:11px;font-weight:400"
                            value={it.qtyInput}
                            onInput={e => changeQty(it.productCode, e.detail.value)}
                          />
                        </View>
                      </View>
                    )
                  })}
                </ScrollView>
                {/* 底部固定栏：备注 + 保存并生效（原先按钮被列表顶出弹窗外，既不可见也点不到） */}
                <View style={FOOTER}>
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
                    {submitting ? '保存中…' : `保存并生效（${changedItems.length} 项）`}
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
