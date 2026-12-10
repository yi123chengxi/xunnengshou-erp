import { useState, useEffect } from 'react'
import { View, Text, Input, Picker } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { createBookkeeping, getBankAccounts, BankAccount } from '../services/api'
import ListView from './ListView'

// 预置两级分类与 Web DailyBookkeepingPage 的 INCOME/EXPENSE_HIERARCHY 逐字同口径
const INCOME_MAINS = [
  { name: '主营业务收入', subs: ['销售收入', '销售退货'] },
  { name: '其他业务收入', subs: ['其他收入'] },
  { name: '营业外收入', subs: [] as string[] },
]
const EXPENSE_MAINS = [
  { name: '销售费用', subs: ['采购支出', '差旅费', '运输费', '广告推广费'] },
  { name: '管理费用', subs: ['办公费用', '水电费', '工资社保', '税费'] },
  { name: '财务费用', subs: ['报销', '其他支出'] },
]

// 收支类型按键：未选中浅底灰字，选中后底色加深 + 白字。
// 全部走行内样式：weapp 端类选择器优先级高于行内 style，混用会被 .tag-* 的浅底覆盖。
const TYPE_BTN = {
  marginRight: 12, fontSize: 18, lineHeight: '32px', padding: '0 18px',
  borderRadius: 6, boxSizing: 'border-box', display: 'inline-block',
} as const
const TYPE_ON = { background: '#389e0d', color: '#ffffff', fontWeight: 600 } as const
const TYPE_OFF = { background: '#f0f0f0', color: '#8c8c8c' } as const

// 子分类按键：选中态按是否退货取红/蓝深底白字，未选中浅底灰字
const SUB_BTN = {
  marginRight: 12, marginBottom: 10, fontSize: 18, lineHeight: '30px', padding: '0 16px',
  borderRadius: 6, boxSizing: 'border-box', display: 'inline-block',
} as const
const SUB_ON_RETURN = { background: '#cf1322', color: '#ffffff', fontWeight: 600 } as const
const SUB_ON = { background: '#0958d9', color: '#ffffff', fontWeight: 600 } as const
const SUB_OFF = { background: '#f0f0f0', color: '#8c8c8c' } as const

const todayStr = () => {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 日常记账：新增记账表单（手机填单）+ 流水列表。
 * 落库口径与 Web 同：凭证号 PZ-YYYYMMDD-XXX、分类「主-子」字符串、
 * 收入侧子分类含「退货」记负数、已结转月份服务端拒写。
 */
const BookkeepingView = ({ tick = 0 }: { tick?: number }) => {
  const [formVisible, setFormVisible] = useState(false)
  const [typeIdx, setTypeIdx] = useState(0)
  const [mainIdx, setMainIdx] = useState(0)
  const [subIdx, setSubIdx] = useState(-1)
  const [date, setDate] = useState(todayStr())
  const [amount, setAmount] = useState('')
  const [account, setAccount] = useState('')
  // 选中的银行账户唯一键：与网页端 recvAccountKey/payAccountKey 同口径落库，供网页端账户筛选精确命中
  const [accountKey, setAccountKey] = useState('')
  const [banks, setBanks] = useState<BankAccount[]>([])
  const [remark, setRemark] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)

  const mains = typeIdx === 0 ? INCOME_MAINS : EXPENSE_MAINS
  const subs = mains[mainIdx]?.subs || []

  // 银行账户下拉数据源：与网页端记账表单同源（pageData_finance_bank-account_<owner>）。
  // 无该菜单权限时接口回 403，此时下拉为空，账户退化为不可选（记账本身不依赖账户，仍可保存）。
  useEffect(() => {
    let alive = true
    getBankAccounts()
      .then(d => { if (alive) setBanks(Array.isArray(d?.list) ? d.list : []) })
      .catch(() => { if (alive) setBanks([]) })
    return () => { alive = false }
  }, [])

  // 下拉展示文本：账户名称优先，回退简称；带银行名与账号尾 4 位便于区分同名账户（与网页端 buildBankAccountOptions 同思路）
  const bankLabel = (b: BankAccount): string => {
    const name = String(b.name || b.shortName || '').trim() || '未命名账户'
    const tail = String(b.bankAccountNo || '').replace(/\s+/g, '').slice(-4)
    const bank = String(b.bankName || '').trim()
    const extra = [bank, tail ? `尾号${tail}` : ''].filter(Boolean).join(' ')
    return extra ? `${name}（${extra}）` : name
  }
  const bankRanges = banks.length ? banks.map(bankLabel) : ['暂无银行账户，请先在网页版财务管理→银行账户新增']
  const bankIdx = Math.max(0, banks.findIndex(b => String(b.key) === accountKey))
  const selectedBank = banks.find(b => String(b.key) === accountKey)

  const submit = async (then: 'back' | 'stay') => {
    if (busy) return
    const amt = Number(amount)
    if (!(amt > 0)) {
      Taro.showToast({ title: '请输入大于 0 的金额', icon: 'none' })
      return
    }
    setBusy(true)
    try {
      await createBookkeeping({
        bookDate: date,
        bookType: typeIdx === 0 ? '收入' : '支出',
        mainCategory: mains[mainIdx].name,
        subCategory: subIdx >= 0 ? subs[subIdx] : '',
        amount: amt,
        account: account.trim(),
        accountKey,
        remark: remark.trim(),
      })
      Taro.showToast({ title: '记账已保存', icon: 'success' })
      // 保存并返回：关窗回列表；保存并继续：留在填单页只清金额类字段（日期/类型/分类保留）接着记
      if (then === 'back') setFormVisible(false)
      setAmount('')
      setAccount('')
      setAccountKey('')
      setRemark('')
      setSubIdx(-1)
      setReload(v => v + 1)
    } catch (e: any) {
      Taro.showToast({ title: e.message || '保存失败', icon: 'none' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <View>
      {formVisible ? (
        /* 填单态：整页只呈现记账表单（下方列表隐藏），保存或点「返回列表」后回到列表 */
        <View className="card" style={{ borderRadius: 0 }}>
          <View style={{ display: 'flex', alignItems: 'center', marginBottom: '20rpx' }}>
            <Text style={{ flex: 1, fontSize: '30rpx', fontWeight: 600 }}>新增记账</Text>
            <Text style={{ fontSize: '26rpx', color: '#1677ff' }} onClick={() => setFormVisible(false)}>返回列表 ›</Text>
          </View>
          <Picker mode="date" value={date} onChange={e => setDate(e.detail.value)}>
            <View className="row">
              <Text className="muted">记账日期</Text>
              <Text style={{ color: '#1677ff' }}>{date} ▾</Text>
            </View>
          </Picker>
          <View className="row">
            <Text className="muted">收支类型</Text>
            <View style={{ display: 'flex' }}>
              <Text
                style={{ ...TYPE_BTN, ...(typeIdx === 0 ? TYPE_ON : TYPE_OFF) }}
                onClick={() => { setTypeIdx(0); setMainIdx(0); setSubIdx(-1) }}
              >
                收入
              </Text>
              <Text
                style={{ ...TYPE_BTN, marginRight: 0, ...(typeIdx === 1 ? { ...TYPE_ON, background: '#cf1322' } : TYPE_OFF) }}
                onClick={() => { setTypeIdx(1); setMainIdx(0); setSubIdx(-1) }}
              >
                支出
              </Text>
            </View>
          </View>
          <Picker
            mode="selector"
            range={mains.map(m => m.name)}
            value={mainIdx}
            onChange={e => { setMainIdx(Number(e.detail.value)); setSubIdx(-1) }}
          >
            <View className="row">
              <Text className="muted">主分类</Text>
              <Text style={{ color: '#1677ff' }}>{mains[mainIdx].name} ▾</Text>
            </View>
          </Picker>
          {subs.length > 0 && (
            <View style={{ display: 'flex', flexWrap: 'wrap', padding: '4px 0 10px' }}>
              {subs.map((s, i) => (
                <Text
                  key={s}
                  style={{ ...SUB_BTN, ...(subIdx === i ? (s.includes('退货') ? SUB_ON_RETURN : SUB_ON) : SUB_OFF) }}
                  onClick={() => setSubIdx(subIdx === i ? -1 : i)}
                >
                  {s}
                </Text>
              ))}
            </View>
          )}
          <Input className="input" type="digit" placeholder="金额（元）" value={amount} onInput={e => setAmount(e.detail.value)} />
          {/* 收/付款账户：点整行唤起银行账户下拉（与网页端记账表单同源），不再手输 */}
          <Picker
            mode="selector"
            range={bankRanges}
            value={bankIdx}
            onChange={e => {
              const hit = banks[Number(e.detail.value)]
              if (!hit) return
              // 落库口径与网页端一致：account 存账户名称，accountKey 存唯一键
              setAccount(String(hit.name || hit.shortName || '').trim())
              setAccountKey(String(hit.key || ''))
            }}
          >
            <View style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px', marginTop: 12, border: '1px solid #c9d4e3', borderRadius: 0, boxSizing: 'border-box' }}>
              <Text className="muted">{typeIdx === 0 ? '收款账户' : '付款账户'}</Text>
              <Text style={{ fontSize: 18, color: selectedBank ? '#1f2733' : '#1677ff' }}>
                {selectedBank ? bankLabel(selectedBank) : (banks.length ? '点击选择（选填）' : '暂无账户可选')} ▾
              </Text>
            </View>
          </Picker>
          {accountKey ? (
            <View style={{ display: 'flex', justifyContent: 'flex-end', marginTop: -6, marginBottom: 6 }}>
              <Text style={{ fontSize: 16, color: '#8a94a6' }} onClick={() => { setAccount(''); setAccountKey('') }}>清除账户</Text>
            </View>
          ) : null}
          <Input className="input" placeholder="备注（选填）" value={remark} onInput={e => setRemark(e.detail.value)} />
          {/* 保存拆两键：左「保存并返回」存完回列表，右「保存并继续」存完留在本页接着记 */}
          <View style={{ display: 'flex' }}>
            <View
              style={{ flex: 1, height: '72rpx', lineHeight: '72rpx', textAlign: 'center', fontSize: '28rpx', color: '#fff', background: '#1677ff', borderRadius: 0, boxSizing: 'border-box', opacity: busy ? 0.6 : 1 }}
              onClick={() => submit('back')}
            >
              保存并返回
            </View>
            <View
              style={{ flex: 1, marginLeft: '20rpx', height: '72rpx', lineHeight: '72rpx', textAlign: 'center', fontSize: '28rpx', color: '#1677ff', background: '#e6f4ff', borderRadius: 0, boxSizing: 'border-box', opacity: busy ? 0.6 : 1 }}
              onClick={() => submit('stay')}
            >
              保存并继续
            </View>
          </View>
        </View>
      ) : (
        /* 紧凑列表模式；新增入口为查询行（查询右侧）的「新增记账」小按键 */
        <ListView page="bookkeeping" tick={tick + reload} compact square addLabel="新增记账" onAdd={() => setFormVisible(true)} />
      )}
    </View>
  )
}

export default BookkeepingView
