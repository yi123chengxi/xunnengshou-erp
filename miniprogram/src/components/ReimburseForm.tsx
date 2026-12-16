import { useEffect, useState } from 'react'
import { View, Text, Input, Textarea, Button, Image, Picker } from '@tarojs/components'
import Taro from '@tarojs/taro'
import {
  createReimbursement, getReceivingAccounts, createReceivingAccount,
  updateReceivingAccountImage, ReceivingAccount,
} from '../services/api'
import { chooseAndUploadImageAsset, uploadImageDataUrl } from '../services/upload'
import SmartImage from './SmartImage'

// —— 行内样式常量（weapp 中类选择器会压过行内样式；.input/.textarea 类灰底无边框且字号大，全部去类改纯行内）——
const FORM_ROW = { display: 'flex', alignItems: 'center', marginTop: 12 } as const
const FORM_ROW_TOP = { display: 'flex', alignItems: 'flex-start', marginTop: 12 } as const
const FORM_LBL = { flexShrink: 0, width: 84, fontSize: 15, color: '#1f2733', lineHeight: '40px' } as const
const FIELD_INPUT = { flex: 1, minWidth: 0, height: 40, background: '#ffffff', border: '1px solid #c9d4e3', borderRadius: 0, padding: '0 12px', fontSize: 15, boxSizing: 'border-box' } as const
const FIELD_TEXTAREA = { flex: 1, minWidth: 0, height: 88, background: '#ffffff', border: '1px solid #c9d4e3', borderRadius: 0, padding: '10px 12px', fontSize: 15, boxSizing: 'border-box' } as const
const ACCOUNT_TYPES = ['支付宝', '银行账户', '收款码'] as const

/** 与网页端 ReimbursementPage 的 EXPENSE_CATEGORIES 同一份预设，点击下拉选择 */
const EXPENSE_CATEGORIES = [
  '差旅费', '交通费', '餐饮费', '办公用品', '通讯费', '招待费', '培训费', '维修费', '其他费用',
] as const

/** 与网页端 receivingAccountOptions 同一展示口径（不用 emoji，避免小程序字体差异） */
const accountLabel = (a: ReceivingAccount) =>
  `[${a.type}] ${a.name} ${a.account}${a.bankName ? ` (${a.bankName})` : ''}`

// 报销申请表单（内嵌/独立页共用）：手机填单 + 微信相册/拍照传票据；字段名在左、描边输入框在右
const ReimburseForm = ({ embedded = false }: { embedded?: boolean }) => {
  const [title, setTitle] = useState('')
  const [category, setCategory] = useState('')
  const [amount, setAmount] = useState('')
  const [description, setDescription] = useState('')
  const [receipts, setReceipts] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  // 收款账户：与网页端共用 receiving_accounts_<登录账号> 账户库
  const [accounts, setAccounts] = useState<ReceivingAccount[]>([])
  const [recvKey, setRecvKey] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [addTypeIdx, setAddTypeIdx] = useState(0)
  const [addName, setAddName] = useState('')
  const [addAccount, setAddAccount] = useState('')
  const [addBank, setAddBank] = useState('')
  const [addImage, setAddImage] = useState('')
  const [addImageId, setAddImageId] = useState('')
  const [uploadingImage, setUploadingImage] = useState(false)
  const [savingAccount, setSavingAccount] = useState(false)

  const selected = accounts.find(a => a.key === recvKey)
  const pickerRange = [...accounts.map(accountLabel), '＋ 新增收款账户']

  useEffect(() => {
    getReceivingAccounts()
      .then(r => setAccounts(Array.isArray(r?.list) ? r.list : []))
      .catch(() => { /* 账户库暂不可用，填写时仍可选新增 */ })
  }, [])

  const saveAccount = async () => {
    if (!addName.trim() || !addAccount.trim()) {
      Taro.showToast({ title: '请填写账户名称和账号', icon: 'none' })
      return
    }
    if (addTypeIdx === 2 && !addImage) {
      Taro.showToast({ title: '请上传收款码图片', icon: 'none' })
      return
    }
    if (savingAccount) return
    setSavingAccount(true)
    try {
      const type = ACCOUNT_TYPES[addTypeIdx]
      const res = await createReceivingAccount({
        type,
        name: addName.trim(),
        account: addAccount.trim(),
        bankName: type === '银行账户' ? addBank.trim() : undefined,
        image: type === '收款码' ? addImage : undefined,
        imageId: type === '收款码' ? addImageId || undefined : undefined,
      })
      setAccounts(prev => [...prev, res.record])
      setRecvKey(res.record.key)
      setAddOpen(false)
      setAddName(''); setAddAccount(''); setAddBank(''); setAddTypeIdx(0)
      setAddImage(''); setAddImageId('')
      Taro.showToast({ title: '已新增并选中', icon: 'success' })
    } catch (e: any) {
      Taro.showToast({ title: e.message || '账户保存失败', icon: 'none' })
    } finally {
      setSavingAccount(false)
    }
  }

  const pickReceivingQrImage = async () => {
    if (uploadingImage) return
    setUploadingImage(true)
    try {
      const asset = await chooseAndUploadImageAsset(['album', 'camera'])
      setAddImage(asset.url)
      setAddImageId(asset.id)
    } catch (e: any) {
      const msg = String((e && (e.errMsg || e.message)) || '')
      if (!/cancel|取消/i.test(msg)) {
        Taro.showToast({ title: e.message || '收款码上传失败', icon: 'none' })
      }
    } finally {
      setUploadingImage(false)
    }
  }

  const pickImages = async () => {
    try {
      const res = await Taro.chooseImage({ count: 9 - receipts.length, sizeType: ['compressed'], sourceType: ['album', 'camera'] })
      const added: string[] = []
      for (const path of res.tempFilePaths) {
        let finalPath = path
        try {
          const compressed = await Taro.compressImage({ src: path, quality: 60 })
          finalPath = compressed.tempFilePath
        } catch { /* 压缩失败用原图 */ }
        const b64 = Taro.getFileSystemManager().readFileSync(finalPath, 'base64')
        added.push(`data:image/jpeg;base64,${b64}`)
      }
      setReceipts(prev => [...prev, ...added].slice(0, 9))
    } catch { /* 用户取消 */ }
  }

  const reset = () => { setTitle(''); setCategory(''); setAmount(''); setDescription(''); setReceipts([]) }

  const onSubmit = async () => {
    const amt = Number(amount)
    if (!title.trim() || !category.trim() || !(amt > 0)) {
      Taro.showToast({ title: '请填写标题/费用分类/金额(>0)', icon: 'none' })
      return
    }
    if (busy) return
    setBusy(true)
    try {
      let selectedForSubmit = selected
      if (selected?.type === '收款码') {
        if (!selected.image) {
          Taro.showToast({ title: '该收款码账户缺少图片，请重新新增带图片的收款码账户', icon: 'none' })
          return
        }
        // 兼容历史 Base64 收款码：提交前先搬到图片空间，并把 URL/ID 写回账户库与报销快照。
        if (/^data:image\//i.test(selected.image)) {
          const asset = await uploadImageDataUrl(selected.image)
          selectedForSubmit = { ...selected, image: asset.url, imageId: asset.id }
          try {
            await updateReceivingAccountImage(selected.key, { image: asset.url, imageId: asset.id })
            setAccounts(prev => prev.map(acc => acc.key === selected.key
              ? { ...acc, image: asset.url, imageId: asset.id }
              : acc))
          } catch { /* 快照仍会保存图片空间 URL，账户回写可下次重试 */ }
        }
      }
      // 收款账户 key + 快照，与网页端 ReimbursementRecord 落库口径一致
      await createReimbursement({
        title: title.trim(), category: category.trim(), amount: amt,
        description: description.trim(), receipts,
        ...(selectedForSubmit ? {
          receivingAccount: selectedForSubmit.key,
          receivingAccountName: selectedForSubmit.name,
          receivingAccountNo: selectedForSubmit.account,
          receivingAccountType: selectedForSubmit.type,
          receivingAccountBank: selectedForSubmit.bankName || '',
          receivingAccountImage: selectedForSubmit.type === '收款码' ? (selectedForSubmit.image || '') : '',
          receivingAccountImageId: selectedForSubmit.type === '收款码' ? (selectedForSubmit.imageId || '') : '',
        } : {}),
      })
      Taro.showToast({ title: '已提交，等待审核', icon: 'success' })
      if (embedded) reset()
      else setTimeout(() => Taro.navigateBack(), 600)
    } catch (e: any) {
      Taro.showToast({ title: e.message || '提交失败', icon: 'none' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={{ padding: '16px 24px' }}>
      <View style={{ ...FORM_ROW }}>
        <Text style={{ ...FORM_LBL }}>报销标题</Text>
        <Input style={{ ...FIELD_INPUT }} placeholder="如：10月差旅报销" placeholderStyle="color:#b0bcca" value={title} onInput={e => setTitle(e.detail.value)} />
      </View>
      <View style={{ ...FORM_ROW }}>
        <Text style={{ ...FORM_LBL }}>费用分类</Text>
        <Picker
          mode="selector"
          range={EXPENSE_CATEGORIES.slice()}
          value={Math.max(0, EXPENSE_CATEGORIES.indexOf(category as any))}
          onChange={e => setCategory(EXPENSE_CATEGORIES[Number(e.detail.value)])}
        >
          <View style={{ ...FIELD_INPUT, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ color: category ? '#1f2733' : '#b0bcca', fontSize: 15 }}>
              {category || '请选择费用分类'}
            </Text>
            <Text style={{ color: '#1677ff', fontSize: 15 }}>▾</Text>
          </View>
        </Picker>
      </View>
      <View style={{ ...FORM_ROW }}>
        <Text style={{ ...FORM_LBL }}>金额（元）</Text>
        <Input style={{ ...FIELD_INPUT }} type="digit" placeholder="请输入金额" placeholderStyle="color:#b0bcca" value={amount} onInput={e => setAmount(e.detail.value)} />
      </View>
      <View style={{ ...FORM_ROW }}>
        <Text style={{ ...FORM_LBL }}>收款账户</Text>
        <Picker
          mode="selector"
          range={pickerRange}
          onChange={e => {
            const idx = Number(e.detail.value)
            if (idx >= accounts.length) { setAddOpen(true); return }
            setRecvKey(accounts[idx]?.key || '')
          }}
        >
          <View style={{ ...FIELD_INPUT, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ color: selected ? '#1f2733' : '#b0bcca', fontSize: 15, overflow: 'hidden' }}>
              {selected ? accountLabel(selected) : '请选择申请人收款账户'}
            </Text>
            <Text style={{ color: '#1677ff', fontSize: 15 }}>▾</Text>
          </View>
        </Picker>
      </View>
      {selected?.type === '收款码' && selected.image && !addOpen && (
        <View style={{ display: 'flex', alignItems: 'center', marginTop: 8, paddingLeft: 96 }}>
          <SmartImage
            src={selected.image}
            mode="aspectFit"
            style={{ width: 120, height: 120, border: '1px solid #d9e2ef', background: '#fff' }}
          />
          <Text style={{ marginLeft: 12, fontSize: 13, color: '#86909c' }}>申请人收款码</Text>
        </View>
      )}
      {(!selected || addOpen) && (
        <View style={{ marginTop: 8, padding: 12, border: '1px solid #d9e2ef', background: '#f7f9fc' }}>
          <View style={{ ...FORM_ROW, marginTop: 0 }}>
            <Text style={{ ...FORM_LBL }}>账户类型</Text>
            <Picker mode="selector" range={ACCOUNT_TYPES.slice()} value={addTypeIdx} onChange={e => setAddTypeIdx(Number(e.detail.value))}>
              <View style={{ ...FIELD_INPUT, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={{ fontSize: 15 }}>{ACCOUNT_TYPES[addTypeIdx]}</Text>
                <Text style={{ color: '#1677ff', fontSize: 15 }}>▾</Text>
              </View>
            </Picker>
          </View>
          <View style={{ ...FORM_ROW }}>
            <Text style={{ ...FORM_LBL }}>账户名称</Text>
            <Input style={{ ...FIELD_INPUT }} placeholder="如：张三" placeholderStyle="color:#b0bcca" value={addName} onInput={e => setAddName(e.detail.value)} />
          </View>
          <View style={{ ...FORM_ROW }}>
            <Text style={{ ...FORM_LBL }}>{addTypeIdx === 1 ? '银行账号' : '账号'}</Text>
            <Input style={{ ...FIELD_INPUT }} placeholder={addTypeIdx === 2 ? '收款码编号/账号' : '请输入账号'} placeholderStyle="color:#b0bcca" value={addAccount} onInput={e => setAddAccount(e.detail.value)} />
          </View>
          {addTypeIdx === 1 && (
            <View style={{ ...FORM_ROW }}>
              <Text style={{ ...FORM_LBL }}>开户行</Text>
              <Input style={{ ...FIELD_INPUT }} placeholder="选填" placeholderStyle="color:#b0bcca" value={addBank} onInput={e => setAddBank(e.detail.value)} />
            </View>
          )}
          {addTypeIdx === 2 && (
            <View style={{ ...FORM_ROW_TOP }}>
              <Text style={{ ...FORM_LBL }}>收款码图片</Text>
              <View style={{ flex: 1 }}>
                {addImage ? (
                  <View style={{ display: 'flex', alignItems: 'center' }}>
                    <SmartImage
                      src={addImage}
                      mode="aspectFit"
                      style={{ width: 120, height: 120, border: '1px solid #d9e2ef', background: '#fff' }}
                    />
                    <Text
                      style={{ marginLeft: 12, fontSize: 13, color: '#ff4d4f' }}
                      onClick={() => { setAddImage(''); setAddImageId('') }}
                    >
                      移除
                    </Text>
                  </View>
                ) : (
                  <Button size="mini" loading={uploadingImage} onClick={pickReceivingQrImage}>上传收款码图片</Button>
                )}
              </View>
            </View>
          )}
          <View style={{ display: 'flex', marginTop: 12 }}>
            <Button size="mini" loading={savingAccount} onClick={saveAccount}>保存并选择</Button>
            {accounts.length > 0 && (
              <Button size="mini" style={{ marginLeft: 12 }} onClick={() => setAddOpen(false)}>取消</Button>
            )}
          </View>
        </View>
      )}
      <View style={{ ...FORM_ROW_TOP }}>
        <Text style={{ ...FORM_LBL }}>费用说明</Text>
        <Textarea style={{ ...FIELD_TEXTAREA }} placeholder="选填" placeholderStyle="color:#b0bcca" value={description} onInput={e => setDescription(e.detail.value)} />
      </View>

      <View className="card" style={{ margin: '20px 0', borderRadius: 0 }}>
        <View className="card-title">票据（{receipts.length}/9）</View>
        <View style={{ display: 'flex', flexWrap: 'wrap' }}>
          {receipts.map((src, i) => (
            <View key={i} style={{ position: 'relative', marginRight: 12, marginBottom: 12 }}>
              <Image src={src} mode="aspectFill" style={{ width: 160, height: 160, borderRadius: 0 }} />
              <Text
                style={{ position: 'absolute', top: -12, right: -12, background: '#f5222d', color: '#fff', borderRadius: 20, fontSize: 20, padding: '0 10px' }}
                onClick={() => setReceipts(prev => prev.filter((_, idx) => idx !== i))}
              >
                ×
              </Text>
            </View>
          ))}
          {receipts.length < 9 && (
            <View
              style={{ width: 160, height: 160, border: '1px dashed #91a7c9', borderRadius: 0, textAlign: 'center', lineHeight: '160px', color: '#5a6d85' }}
              onClick={pickImages}
            >
              + 拍照/相册
            </View>
          )}
        </View>
      </View>

      <Button className="btn-primary" loading={busy} onClick={onSubmit}>提交申请</Button>
    </View>
  )
}

export default ReimburseForm
