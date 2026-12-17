import { useState, useEffect } from 'react'
import { View, Text, Input } from '@tarojs/components'
import Taro from '@tarojs/taro'
import {
  getPurchaserSuppliers, createPaymentRequest, PurchaserSupplierBrief,
} from '../services/api'
import SmartImage from './SmartImage'

/** 合作状态 → 文案与配色（与 Web PurchaserSupplierList 的状态语义一致） */
const STATUS: Record<string, { text: string; color: string; bg: string; border: string }> = {
  approved: { text: '已合作', color: '#52c41a', bg: '#f6ffed', border: '#b7eb8f' },
  pending: { text: '待确认', color: '#fa8c16', bg: '#fff7e6', border: '#ffd591' },
  rejected: { text: '已拒绝', color: '#ff4d4f', bg: '#fff1f0', border: '#ffa39e' },
  terminating: { text: '终止中', color: '#d48806', bg: '#fffbe6', border: '#ffe58f' },
  terminated: { text: '已终止', color: '#8c8c8c', bg: '#fafafa', border: '#d9d9d9' },
}
const statusOf = (s: string) => STATUS[s] || { text: s || '—', color: '#8c8c8c', bg: '#fafafa', border: '#d9d9d9' }

/**
 * 采购商「供应商列表」：数据源为服务端权威真表 supplier_directory（已替代 purchaser_suppliers_<owner>），
 * 与 Web PurchaserSupplierList 同源；只读，不含 cooperationToken 等凭证字段。
 */
const PurchaserSuppliersView = ({ tick = 0 }: { tick?: number }) => {
  const [input, setInput] = useState('')
  const [applied, setApplied] = useState('')
  const [list, setList] = useState<PurchaserSupplierBrief[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [detailItem, setDetailItem] = useState<PurchaserSupplierBrief | null>(null)
  const [payDetailItem, setPayDetailItem] = useState<PurchaserSupplierBrief | null>(null)
  const [payTarget, setPayTarget] = useState<PurchaserSupplierBrief | null>(null)
  const [payAmount, setPayAmount] = useState('')
  const [payBusy, setPayBusy] = useState(false)

  useEffect(() => {
    setLoaded(false)
    // 应付欠款随列表由服务端算好下发（与网页 supplier-pay 同源），无需单独统计请求
    getPurchaserSuppliers(applied)
      .then(d => { setList(d.list || []); setFailed(false) })
      .catch(() => setFailed(true))
      .finally(() => setLoaded(true))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, applied])

  // 账款字段单独渲染（已付货款旁带「明细」按钮），其余字段走下方 map
  const detailFields = (s: PurchaserSupplierBrief): [string, string][] => [
    ['供应商名称', s.supplierName || '—'],
    ['简称', s.shortName || '—'],
    ['合作状态', statusOf(s.cooperationStatus).text],
    ['联系人', s.contactPerson || '—'],
    ['联系电话', s.contactPhone || '—'],
    ['邮箱', s.email || '—'],
    ['添加日期', s.addedDate || '—'],
    ['合作日期', s.cooperationDate || '—'],
    ['终止申请日', s.terminateApplyDate || '—'],
    ['供应商账号', s.supplierUsername || '—'],
    ['备注', s.remark || '—'],
  ]

  const openPay = (s: PurchaserSupplierBrief) => {
    setPayTarget(s)
    setPayAmount('')
  }

  const submitPay = async () => {
    const amt = Number(payAmount)
    if (!(amt > 0)) {
      Taro.showToast({ title: '请输入大于 0 的付款金额', icon: 'none' })
      return
    }
    if (!payTarget) return
    if (!payTarget.accountName || !payTarget.bankAccountNo) {
      Taro.showToast({ title: '供应商银行账户信息不完整，请先在网页端补充', icon: 'none' })
      return
    }
    if (payBusy) return
    setPayBusy(true)
    try {
      await createPaymentRequest({
        supplierName: payTarget.supplierName,
        supplierUsername: payTarget.supplierUsername,
        amount: amt,
        accountName: payTarget.accountName,
        bankName: payTarget.bankName,
        branchName: payTarget.branchName,
        bankAccountNo: payTarget.bankAccountNo,
      })
      Taro.showToast({ title: '付款申请已提交，等待审核', icon: 'success' })
      setPayTarget(null)
      setPayAmount('')
    } catch (e: any) {
      Taro.showToast({ title: e.message || '提交失败', icon: 'none' })
    } finally {
      setPayBusy(false)
    }
  }

  // 应付欠款总额 = 当前列表所有供应商欠款之和（负数即预付/多付，一并计入）
  const totalDue = list.reduce((sum, s) => sum + (Number(s.dueAmount) || 0), 0)

  return (
    <View>
      <View style={{ display: 'flex', padding: '16px 24px 0', alignItems: 'center' }}>
        <Input
          style={{ flex: 1, marginBottom: 0, height: 36, lineHeight: '36px', fontSize: 17, padding: '0 11px', background: '#fff', border: '1px solid #c9d1da', borderRadius: 0, boxSizing: 'border-box' }}
          placeholderStyle="color:#9aa3ad;font-size:17px"
          placeholder="搜索供应商/联系人/电话"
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
        <View style={{ padding: '8px 24px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text className="muted" style={{ fontSize: 15 }}>共 {list.length} 家供应商</Text>
          <Text style={{ fontSize: 15, fontWeight: 600, color: totalDue > 0 ? '#f5222d' : '#52c41a' }}>
            应付欠款总额 ¥{totalDue.toFixed(2)}
          </Text>
        </View>
      )}
      {loaded && failed && <View className="empty">供应商数据暂不可用（服务端部署后即可用）</View>}
      {loaded && !failed && list.length === 0 && <View className="empty">暂无供应商</View>}
      <View style={{ padding: '0 24px' }}>
        {list.map(s => {
          const st = statusOf(s.cooperationStatus)
          const due = Number(s.dueAmount || 0)
          return (
            <View
              key={s.id}
              style={{ background: '#fff', borderRadius: 0, padding: '10px 14px', marginTop: 8 }}
              onClick={() => setDetailItem(s)}
            >
              <View style={{ display: 'flex', alignItems: 'flex-start' }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ display: 'block', fontSize: 17, fontWeight: 600, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                    {s.supplierName || s.shortName || '—'}
                  </Text>
                  <Text style={{ display: 'block', fontSize: 15.6, marginTop: 4, color: due > 0 ? '#f5222d' : '#52c41a' }}>
                    应付欠款 ¥{due.toFixed(2)}
                  </Text>
                </View>
                <View style={{ flexShrink: 0, marginLeft: 8, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
                  <Text style={{ fontSize: 12, color: st.color, background: st.bg, border: `1px solid ${st.border}`, borderRadius: 6, padding: '1px 8px' }}>
                    {st.text}
                  </Text>
                  <View
                    style={{ marginTop: 8, padding: '2px 10px', fontSize: 12, color: '#fff', background: '#fa8c16', borderRadius: 4 }}
                    onClick={e => { e.stopPropagation(); openPay(s) }}
                  >
                    申请付款
                  </View>
                </View>
              </View>
            </View>
          )
        })}
      </View>

      {/* 详情弹层 */}
      {detailItem && (
        <View>
          <View style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 }} onClick={() => setDetailItem(null)} />
          <View style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', padding: '16px 20px 28px', zIndex: 1001, maxHeight: '70%', boxSizing: 'border-box', overflowY: 'scroll' }}>
            <View style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>{detailItem.supplierName || '供应商详情'}</Text>
              <Text style={{ fontSize: 18, color: '#86909c' }} onClick={() => setDetailItem(null)}>×</Text>
            </View>
            {/* 账款信息：采购金额 / 已付货款（带明细）/ 应付欠款，与网页端 supplier-pay 同源 */}
            <View style={{ background: '#f7f9fc', padding: '8px 12px', marginBottom: 8 }}>
              <View style={{ display: 'flex', alignItems: 'center', padding: '4px 0' }}>
                <Text style={{ width: 80, fontSize: 13, color: '#86909c' }}>采购金额</Text>
                <Text style={{ flex: 1, fontSize: 13, color: '#1f2733' }}>¥{Number(detailItem.purchaseAmount || 0).toFixed(2)}</Text>
              </View>
              <View style={{ display: 'flex', alignItems: 'center', padding: '4px 0' }}>
                <Text style={{ width: 80, fontSize: 13, color: '#86909c' }}>已付货款</Text>
                <Text style={{ flex: 1, fontSize: 13, color: '#1f2733' }}>¥{Number(detailItem.paidAmount || 0).toFixed(2)}</Text>
                <View
                  style={{ padding: '2px 10px', fontSize: 12, color: '#1677ff', border: '1px solid #1677ff', borderRadius: 4 }}
                  onClick={() => setPayDetailItem(detailItem)}
                >
                  明细
                </View>
              </View>
              <View style={{ display: 'flex', alignItems: 'center', padding: '4px 0' }}>
                <Text style={{ width: 80, fontSize: 13, color: '#86909c' }}>应付欠款</Text>
                <Text style={{ flex: 1, fontSize: 13, fontWeight: 600, color: Number(detailItem.dueAmount || 0) > 0 ? '#f5222d' : '#52c41a' }}>
                  ¥{Number(detailItem.dueAmount || 0).toFixed(2)}
                </Text>
              </View>
            </View>
            {detailFields(detailItem).map(([label, value]) => (
              <View key={label} style={{ display: 'flex', alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid #f2f4f7' }}>
                <Text style={{ flexShrink: 0, width: 80, fontSize: 13, color: '#86909c' }}>{label}</Text>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: '#1f2733', wordBreak: 'break-all' }}>{value}</Text>
              </View>
            ))}
          </View>
        </View>
      )}

      {/* 已付货款明细弹层（付款台账，与网页端「已付货款明细」同源同源字段） */}
      {payDetailItem && (
        <View>
          <View style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1300 }} onClick={() => setPayDetailItem(null)} />
          <View style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', padding: '16px 20px 28px', zIndex: 1301, maxHeight: '80%', boxSizing: 'border-box', overflowY: 'scroll' }}>
            <View style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>
                已付货款明细 - {payDetailItem.supplierName || ''}
              </Text>
              <Text style={{ fontSize: 18, color: '#86909c' }} onClick={() => setPayDetailItem(null)}>×</Text>
            </View>
            {(payDetailItem.paymentRecords || []).length === 0 && (
              <View style={{ padding: '24px 0', textAlign: 'center', fontSize: 14, color: '#86909c' }}>暂无付款记录</View>
            )}
            {(payDetailItem.paymentRecords || []).map((r, i) => {
              const no = String(r.bankAccountNo || '').replace(/\s/g, '')
              const masked = no.length <= 8 ? no : `${no.slice(0, 4)} **** **** ${no.slice(-4)}`
              return (
                <View key={r.key || i} style={{ padding: '10px 0', borderBottom: '1px solid #f2f4f7' }}>
                  <View style={{ display: 'flex', alignItems: 'center' }}>
                    <Text style={{ flex: 1, fontSize: 13, color: '#86909c' }}>付款日期</Text>
                    <Text style={{ fontSize: 13, color: '#1f2733' }}>{r.payDate || '—'}</Text>
                  </View>
                  <View style={{ display: 'flex', alignItems: 'center', marginTop: 4 }}>
                    <Text style={{ flex: 1, fontSize: 13, color: '#86909c' }}>付款金额</Text>
                    <Text style={{ fontSize: 14, fontWeight: 600, color: '#f5222d' }}>¥{Number(r.amount || 0).toFixed(2)}</Text>
                  </View>
                  <View style={{ display: 'flex', alignItems: 'flex-start', marginTop: 4 }}>
                    <Text style={{ width: 72, fontSize: 13, color: '#86909c' }}>付款账户</Text>
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: '#1f2733', wordBreak: 'break-all' }}>
                      {r.bankAccount || '—'}{r.bankName ? ` ${r.bankName}` : ''}{masked ? ` ${masked}` : ''}
                    </Text>
                  </View>
                  <View style={{ display: 'flex', alignItems: 'center', marginTop: 4 }}>
                    <Text style={{ flex: 1, fontSize: 13, color: '#86909c' }}>操作人</Text>
                    <Text style={{ fontSize: 13, color: '#1f2733' }}>{r.operator || '—'}</Text>
                  </View>
                  {!!r.screenshot && (
                    <View style={{ display: 'flex', alignItems: 'flex-start', marginTop: 6 }}>
                      <Text style={{ width: 72, fontSize: 13, color: '#86909c' }}>付款截图</Text>
                      <SmartImage src={r.screenshot} mode="aspectFit" style={{ width: 96, height: 96, border: '1px solid #d9e2ef', background: '#fff' }} />
                    </View>
                  )}
                </View>
              )
            })}
            <View
              style={{ marginTop: 16, height: 40, lineHeight: '40px', textAlign: 'center', fontSize: 15, color: '#fff', background: '#1677ff', borderRadius: 0 }}
              onClick={() => setPayDetailItem(null)}
            >
              关闭
            </View>
          </View>
        </View>
      )}

      {/* 申请付款弹层（与网页端申请付款同口径：供应商银行账户 + 金额 → 财务付款申请待审核） */}
      {payTarget && (
        <View>
          <View style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1100 }} onClick={() => setPayTarget(null)} />
          <View style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', padding: '16px 20px 28px', zIndex: 1101, maxHeight: '80%', boxSizing: 'border-box', overflowY: 'scroll' }}>
            <View style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>
                申请付款 - {payTarget.supplierName || ''}
              </Text>
              <Text style={{ fontSize: 18, color: '#86909c' }} onClick={() => setPayTarget(null)}>×</Text>
            </View>
            {([
              ['账户名称', payTarget.accountName],
              ['开户银行', payTarget.bankName],
              ['支行名称', payTarget.branchName],
              ['银行账户', payTarget.bankAccountNo],
            ] as [string, string][]).map(([label, value]) => (
              <View key={label} style={{ display: 'flex', alignItems: 'flex-start', padding: '5px 0', borderBottom: '1px solid #f2f4f7' }}>
                <Text style={{ flexShrink: 0, width: 80, fontSize: 13, color: '#86909c' }}>{label}</Text>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: '#1f2733', wordBreak: 'break-all' }}>{value || '—'}</Text>
              </View>
            ))}
            {(!payTarget.accountName || !payTarget.bankAccountNo) && (
              <Text style={{ display: 'block', marginTop: 8, padding: '6px 10px', fontSize: 12, color: '#874d00', background: '#fffbe6', border: '1px solid #ffe58f' }}>
                供应商银行账户信息不完整，请先在网页端补充后再申请
              </Text>
            )}
            <View style={{ display: 'flex', alignItems: 'center', marginTop: 12 }}>
              <Text style={{ width: 92, fontSize: 14, color: '#1f2733' }}>付款金额</Text>
              <Input
                style={{ flex: 1, height: 38, lineHeight: '38px', fontSize: 15, padding: '0 10px', background: '#fff', border: '1px solid #c9d4e3', borderRadius: 0, boxSizing: 'border-box' }}
                type="digit"
                placeholder="请输入付款金额"
                placeholderStyle="color:#b0bcca"
                value={payAmount}
                onInput={e => setPayAmount(e.detail.value)}
              />
            </View>
            <Text style={{ display: 'block', marginTop: 8, fontSize: 11, color: '#999' }}>
              提交后进入「财务管理-收/付申请」待审核，出纳支付后写入已付货款明细
            </Text>
            <View style={{ display: 'flex', marginTop: 16 }}>
              <View
                style={{ flex: 1, height: 40, lineHeight: '40px', textAlign: 'center', fontSize: 15, color: '#5a6d85', background: '#f2f4f7', borderRadius: 0 }}
                onClick={() => setPayTarget(null)}
              >
                取消
              </View>
              <View
                style={{ flex: 1, marginLeft: 12, height: 40, lineHeight: '40px', textAlign: 'center', fontSize: 15, color: '#fff', background: payBusy ? '#ffc069' : '#fa8c16', borderRadius: 0, opacity: payBusy ? 0.7 : 1 }}
                onClick={submitPay}
              >
                {payBusy ? '提交中...' : '提交申请'}
              </View>
            </View>
          </View>
        </View>
      )}
    </View>
  )
}

export default PurchaserSuppliersView
