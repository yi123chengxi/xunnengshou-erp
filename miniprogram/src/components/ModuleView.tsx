import { useState, useEffect } from 'react'
import { View, Text, ScrollView, Button, Image } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { findModule, loadMenuPerms, invalidateMenuPerms, childAllowed, getMenuPermError } from '../config/menu'
import { isGuestMode } from '../services/session'
import scanCameraIcon from '../assets/scan-camera.png'
import ApprovalsEmbed from './ApprovalsEmbed'
import InventoryEmbed from './InventoryEmbed'
import OrdersEmbed from './OrdersEmbed'
import ReimburseForm from './ReimburseForm'
import AttendanceView from './AttendanceView'
import ShiftSettingsView from './ShiftSettingsView'
import LeaveView from './LeaveView'
import ListView from './ListView'
import BookkeepingView from './BookkeepingView'
import BankAccountsView from './BankAccountsView'
import BossDashboardView from './BossDashboardView'
import WarehouseStatsView from './WarehouseStatsView'
import NewStyleProgressView from './NewStyleProgressView'
import ScheduleBoardView from './ScheduleBoardView'
import CustomersView from './CustomersView'
import ReconView from './ReconView'
import MarketView from './MarketView'
import PickingView from './PickingView'
import InventoryCheckView from './InventoryCheckView'
import PurchaserSuppliersView from './PurchaserSuppliersView'
import PurchaserCooperationView from './PurchaserCooperationView'
import PurchaseBillsView from './PurchaseBillsView'
import PurchaserReconView from './PurchaserReconView'

// 扫码入口视图：扫码后回调把关键字交给库存查询子菜单
const ScanLauncher = ({ onScanned }: { onScanned: (code: string) => void }) => {
  const onScan = async () => {
    try {
      const res = await Taro.scanCode({ scanType: ['barCode', 'qrCode'] })
      const code = String(res.result || '').trim()
      if (!code) {
        Taro.showToast({ title: '未识别到内容', icon: 'none' })
        return
      }
      onScanned(code)
    } catch { /* 用户取消 */ }
  }
  return (
    <View style={{ padding: '80px 48px', textAlign: 'center' }}>
      <Image src={scanCameraIcon} style={{ width: 160, height: 160, display: 'block', margin: '0 auto' }} />
      <Text className="muted" style={{ display: 'block', margin: '24px 0 48px' }}>扫描商品条码或款号二维码，快速查询商品与库存</Text>
      <Button className="btn-primary" onClick={onScan}>开始扫码</Button>
    </View>
  )
}

/**
 * 模块容器：主菜单 → 默认第一子菜单；底部子菜单条切换。
 * 子菜单条固定在底部 Tab 栏上方，任何子菜单页面都在同一容器内切换。
 */
const ModuleView = ({
  moduleKey, initialChild, initialQ, initialExtra, tick = 0,
}: { moduleKey: string; initialChild?: string; initialQ?: string; initialExtra?: string; tick?: number }) => {
  const mod = findModule(moduleKey)
  const [child, setChild] = useState(() =>
    initialChild && mod?.children.some(c => c.key === initialChild) ? initialChild : (mod?.children[0]?.key || ''))
  const [scanQ, setScanQ] = useState(initialQ || '')
  // 菜单点权限（服务端按网页版 PERM_V2 复算）：无权限的子菜单从底部子菜单条隐藏，直达时展示无权限空态
  const [perms, setPerms] = useState<Record<string, boolean> | null>(null)
  // 加载失败与加载中区分：失败展示重试入口，避免偶发失败后永久卡「加载中」
  const [permFailed, setPermFailed] = useState(false)
  const loadPerms = () => {
    setPermFailed(false)
    setPerms(null)
    loadMenuPerms(true).then(p => { setPerms(p); if (!p) setPermFailed(true) })
  }
  useEffect(() => {
    loadPerms()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])
  // 底部子菜单条须钉在 Tab 栏正上方：Tab 栏实际高度受字号/安全区影响，
  // 硬编码偏移会在部分端被遮挡，改为挂载后实测 .app-tab-bar 高度再定位
  const [tabBarH, setTabBarH] = useState(0)
  useEffect(() => {
    const t = setTimeout(() => {
      Taro.createSelectorQuery()
        .select('.app-tab-bar')
        .boundingClientRect((rect: any) => {
          if (rect && rect.height) setTabBarH(rect.height)
        })
        .exec()
    }, 60)
    return () => clearTimeout(t)
  }, [])

  // 模块页 params 晚于首次挂载到达：惰性初始化器拿不到，须在其后同步一次
  useEffect(() => {
    const m = findModule(moduleKey)
    if (initialChild && m?.children.some(c => c.key === initialChild)) setChild(initialChild)
    else if (m && !m.children.some(c => c.key === child)) setChild(m.children[0]?.key || '')
    if (initialQ) setScanQ(initialQ)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moduleKey, initialChild, initialQ])

  // 权限到达后若当前子菜单被隐藏，回落到第一个可见子菜单（避免停在无权限空态）
  useEffect(() => {
    if (!perms) return
    const m = findModule(moduleKey)
    if (!m) return
    if (!childAllowed(perms, child)) {
      const first = m.children.find(c => childAllowed(perms, c.key))
      setChild(first ? first.key : '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perms, moduleKey])

  if (!mod) return <View className="empty">菜单不存在</View>

  const visibleChildren = perms ? mod.children.filter(c => childAllowed(perms, c.key)) : []

  const renderChild = () => {
    // fail-closed：权限未知（加载/接口异常）与显式无权均不渲染业务内容；加载中/加载失败区分展示，失败可重试
    if (!perms || !childAllowed(perms, child)) {
      if (perms) return <View className="empty">无该菜单权限（与网页版菜单权限一致）</View>
      return (
        <View className="empty" style={{ textAlign: 'center' }}>
          <View>{permFailed ? `菜单加载失败：${getMenuPermError() || '请稍后重试'}` : '菜单权限加载中…'}</View>
          {permFailed && (
            <View
              style={{ display: 'inline-block', marginTop: 10, padding: '6px 24px', fontSize: 14, color: '#fff', background: '#1677ff', borderRadius: 8 }}
              onClick={() => { invalidateMenuPerms(); loadPerms() }}
            >
              重试
            </View>
          )}
        </View>
      )
    }
    switch (child) {
      case 'approvals': return <ApprovalsEmbed tick={tick} />
      case 'reimburse': return <ReimburseForm embedded />
      case 'orders': return <OrdersEmbed tick={tick} />
      case 'inventory':
      case 'products': return <InventoryEmbed tick={tick} initialQ={scanQ} />
      case 'check': return <InventoryCheckView tick={tick} />
      case 'scan': return <ScanLauncher onScanned={code => { setScanQ(code); setChild('inventory') }} />
      case 'attendance': return <AttendanceView tick={tick} />
      // 班次设置：与 Web ShiftPage 同库 hr_shifts_<owner>，整表保存并实时通知网页端
      case 'shift': return <ShiftSettingsView tick={tick} />
      case 'leave': return <LeaveView tick={tick} />
      // 以下子菜单与 Web 同页面同源数据，服务端 /wx/lists/:page 映射展示结构
      case 'bookkeeping': return <BookkeepingView tick={tick} />
      case 'bank-account': return <BankAccountsView tick={tick} />
      // 老板看板：服务端 /analytics/summary?scope=boss 算好后下发，手机端只展示
      case 'boss-dashboard': return <BossDashboardView tick={tick} />
      case 'production': return <ListView page="production" square detail tick={tick} />
      case 'purchase': return <ListView page="purchase" square tick={tick} />
      // 打单拣货：订单派生视图（已审核+已付款），卡片三行 + 订单详情 + 立即发货（可改数量、缺货拆分）
      case 'print-picking': return <PickingView tick={tick} />
      // 生产管理子菜单（与 Web production 分组同口径）
      case 'production-order': return <ListView page="production" tick={tick} />
      case 'processing-order': return <ListView page="processing-order" headers={['加工单号', '来源生产单号', '款式编码', '需求总数量', '状态']} tick={tick} />
      case 'purchase-requisition': return <ListView page="purchase" tick={tick} />
      case 'workflow-templates': return <ListView page="workflow-templates" headers={['模板名称', '行业', '节点数', '默认']} tick={tick} />
      case 'production-schedule': return <ScheduleBoardView tick={tick} />
      case 'progress': return <NewStyleProgressView tick={tick} />
      case 'shop-management': return <ListView page="shops" tick={tick} />
      case 'warehouse-stats': return <WarehouseStatsView tick={tick} />
      case 'manage': return <ListView page="brands" tick={tick} />
      case 'staff': return <ListView page="staff" tick={tick} />
      case 'customers': return <CustomersView tick={tick} />
      // 账单明细/对账管理：与 Web 账单明细同键；客户卡入口带 extra=客户名按客过滤；方形卡片与客户列表同风格
      case 'bill-detail': return <ListView page="bill-detail" extra={initialExtra ? `extra=${encodeURIComponent(initialExtra)}` : ''} square detail tick={tick} />
      // 对账管理：recon_db_supplier 真值记录 + 小程序内确认对账（不再复用账单明细行）
      case 'reconciliation': return <ReconView tick={tick} />
      // 模具管理：与 Web MoldPage 同源服务端 molds 真表
      case 'molds': return <ListView page="molds" detail tick={tick} />
      case 'opportunity': return <MarketView tick={tick} />
      case 'finished':
      case 'semi':
      case 'mold': return <MarketView fixedType={child as 'finished' | 'semi' | 'mold'} tick={tick} />
      // 采购商「供应商」模块（只读，与 Web 采购商平台同源）
      case 'sup-list': return <PurchaserSuppliersView tick={tick} />
      case 'sup-cooperation': return <PurchaserCooperationView tick={tick} />
      case 'sup-bill': return <PurchaseBillsView tick={tick} />
      case 'sup-recon': return <PurchaserReconView tick={tick} />
      default: return <View className="empty">「{mod.children.find(c => c.key === child)?.title || child}」功能迁移中，请先使用网页端</View>
    }
  }

  return (
    <View style={{ paddingBottom: 340 }}>
      {/* 游客浏览模式提示：与首页同一口径，避免未登录进入模块页时把空列表误认为加载失败 */}
      {isGuestMode() && (
        <View style={{ background: '#e6f4ff', padding: '12px 24px', display: 'flex', alignItems: 'center' }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 24, color: '#0958d9', display: 'block' }}>当前为浏览模式</Text>
            <Text style={{ fontSize: 20, color: '#4096ff' }}>登录后展示公司真实数据</Text>
          </View>
          <View
            style={{ marginLeft: 16, background: '#1677ff', color: '#fff', fontSize: 22, padding: '6px 18px', borderRadius: 4, flexShrink: 0 }}
            onClick={() => Taro.navigateTo({ url: '/pages/login/index' })}
          >
            登录
          </View>
        </View>
      )}
      {/* 页头标题：财务管理/仓库管理/订单管理/人事管理按用户要求缩小 50%；电商常用显示当前子菜单名称并缩小 30%；其余模块维持原字号 */}
      <View
        style={{
          padding: '20px 24px 0', fontWeight: 600,
          fontSize: moduleKey === 'finance' || moduleKey === 'warehouse' || moduleKey === 'order' || moduleKey === 'product' || moduleKey === 'production-mgmt' || moduleKey === 'customer' || moduleKey === 'hr' || moduleKey === 'suppliers' ? 16 : (moduleKey === 'ecommerce' ? 22 : 32),
        }}
      >
        {mod.icon} {moduleKey === 'ecommerce' || moduleKey === 'order' || moduleKey === 'hr' || moduleKey === 'finance' || (moduleKey === 'product' && child === 'molds') ? (mod.children.find(c => c.key === child)?.title || mod.title) : (moduleKey === 'suppliers' && child === 'sup-bill' ? '采购账单' : (moduleKey === 'production-mgmt' && child === 'production-schedule' ? '生产排期' : (moduleKey === 'customer' ? (mod.children.find(c => c.key === child)?.title || '客户列表') : mod.title)))}
      </View>
      {renderChild()}
      {/* 底部子菜单条：固定在 Tab 栏上方（实测高度定位，未测得前用 96px 兜底） */}
      <View
        style={{
          position: 'fixed', left: 0, right: 0, bottom: tabBarH ? `${tabBarH}px` : 'calc(96px + env(safe-area-inset-bottom))', zIndex: 190,
          background: '#fff', borderTop: '1px solid #ebedf0', boxShadow: '0 -2px 8px rgba(31,39,51,0.05)',
        }}
      >
        <ScrollView scrollX style={{ whiteSpace: 'nowrap', padding: '6px 16px' }}>
          {visibleChildren.map(c => (
            <Text
              key={c.key}
              className={`tag ${child === c.key ? 'tag-blue' : 'tag-gray'}`}
              style={{ marginRight: 6, fontSize: 13, lineHeight: '24px', padding: '0 12px' }}
              onClick={() => setChild(c.key)}
            >
              {c.title}
            </Text>
          ))}
        </ScrollView>
      </View>
    </View>
  )
}

export default ModuleView
