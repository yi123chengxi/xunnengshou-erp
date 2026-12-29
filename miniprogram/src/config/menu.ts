// 小程序主菜单配置（与 Web 端主菜单同语义的精简移动映射）
// 规则：点击主菜单 → 进入第一个子菜单；底部子菜单条切换同模块其他子菜单
import Taro from '@tarojs/taro'
import { getWxMenus } from '../services/api'
import { isPreviewMode } from '../services/auth'
import { isGuestMode } from '../services/session'
export interface MenuChild { key: string; title: string }
export interface MenuModule { key: string; title: string; icon: string; children: MenuChild[] }

export const MODULES: MenuModule[] = [
  {
    key: 'finance', title: '财务管理', icon: '💰',
    children: [
      { key: 'approvals', title: '审批中心' },
      { key: 'reimburse', title: '报销申请' },
      { key: 'bookkeeping', title: '日常记账' },
      { key: 'bank-account', title: '银行账户' },
      { key: 'boss-dashboard', title: '老板看板' },
    ],
  },
  {
    key: 'order', title: '订单管理', icon: '📋',
    children: [
      { key: 'orders', title: '订单查询' },
      // 打单拣货：与 Web「销售管理→打单拣货」同一份订单数据（已审核+已付款的订单派生视图，只读）
      { key: 'print-picking', title: '打单拣货' },
      { key: 'production', title: '生产订单' },
      { key: 'purchase', title: '采购订单' },
    ],
  },
  {
    key: 'production-mgmt', title: '生产管理', icon: '🛠️',
    children: [
      { key: 'production-order', title: '生产订单' },
      { key: 'processing-order', title: '加工订单' },
      { key: 'purchase-requisition', title: '采购申请单' },
      { key: 'workflow-templates', title: '生产流程模板' },
      { key: 'production-schedule', title: '生产排期' },
    ],
  },
  {
    key: 'warehouse', title: '仓库管理', icon: '📦',
    children: [
      { key: 'inventory', title: '库存查询' },
      { key: 'check', title: '库存盘点' },
      { key: 'scan', title: '扫码查货' },
    ],
  },
  {
    key: 'market', title: '商机市场', icon: '🛒',
    children: [
      { key: 'finished', title: '成品市场' },
      { key: 'semi', title: '发包市场' },
      { key: 'mold', title: '模具租售' },
    ],
  },
  {
    key: 'ecommerce', title: '电商常用', icon: '🛍️',
    children: [
      { key: 'progress', title: '新款进度' },
      { key: 'shop-management', title: '店铺管理' },
      { key: 'opportunity', title: '商机市场' },
      { key: 'warehouse-stats', title: '仓库统计' },
      { key: 'manage', title: '品牌管理' },
    ],
  },
  {
    key: 'hr', title: '人事管理', icon: '🧑‍💼',
    children: [
      { key: 'attendance', title: '上下班打卡' },
      { key: 'shift', title: '班次设置' },
      { key: 'leave', title: '请假管理' },
      { key: 'staff', title: '员工档案' },
    ],
  },
  {
    key: 'customer', title: '客户管理', icon: '🤝',
    children: [
      { key: 'customers', title: '客户列表' },
      { key: 'bill-detail', title: '账单明细' },
      { key: 'reconciliation', title: '对账管理' },
    ],
  },
  {
    key: 'product', title: '商品资料', icon: '🏷️',
    children: [
      { key: 'products', title: '商品列表' },
      { key: 'molds', title: '模具管理' },
    ],
  },
  // 采购商平台的「供应商」主菜单（与 Web PurchaserLayout 的 suppliers 分组同语义）。
  // 加工厂列表（contract_factories_<owner>）从未参与跨端同步、服务端无此数据，暂不纳入，避免为此改动同步链路。
  {
    key: 'suppliers', title: '供应商', icon: '🏢',
    children: [
      { key: 'sup-list', title: '供应商列表' },
      { key: 'sup-cooperation', title: '合作申请' },
      { key: 'sup-bill', title: '采购账单' },
      { key: 'sup-recon', title: '对账管理' },
    ],
  },
]

// 主菜单中属于底部固定 Tab 的：从「更多」点击时直接 reLaunch 到对应 Tab 页
export const TAB_MODULE_PATHS: Record<string, string> = {
  finance: '/pages/finance/index',
  order: '/pages/order/index',
  market: '/pages/market/index',
}

export const findModule = (key: string): MenuModule | undefined => MODULES.find(m => m.key === key)

// 子菜单图标（首页常用功能宫格与查看更多卡片共用）
// 值为资源路径（含 '.'）时渲染端改用 Image，而非 Text 表情
import scanCameraOrangeIcon from '../assets/scan-camera-orange.png'
export const CHILD_ICONS: Record<string, string> = {
  approvals: '✅', reimburse: '🧾', bookkeeping: '📔', 'bank-account': '🏦',
  orders: '📋', 'print-picking': '🖨️', production: '🏭', purchase: '📥',
  'production-order': '🏭', 'processing-order': '⚙️', 'purchase-requisition': '📥',
  'workflow-templates': '🧭', 'production-schedule': '📅',
  inventory: '📦', check: '📋', scan: scanCameraOrangeIcon,
  finished: '🛒', semi: '📤', mold: '🧰',
  progress: '📈', 'shop-management': '🏪', opportunity: '🛒', 'warehouse-stats': '📊', manage: '🏅',
  attendance: '⏰', shift: '🕘', staff: '🧑‍💼', leave: '📝',
  customers: '🤝', products: '🏷️',
  'bill-detail': '🧾', reconciliation: '⚖️',
  molds: '🧰',
  // 采购商「供应商」模块
  'sup-list': '🏢', 'sup-cooperation': '🤝', 'sup-bill': '🧾', 'sup-recon': '⚖️',
}

/** 收藏 id（module:child）→ 子菜单标题 */
export const childTitle = (id: string): string => {
  const [mk, ck] = id.split(':')
  const m = findModule(mk)
  return m?.children.find(c => c.key === ck)?.title || ck
}

/** 平台级撮合入口标记：Web 端「商机市场」不受客户菜单白名单限制，小程序对应成品/发包/模具租售同样放行 */
export const MARKET_PUBLIC_KEY = '__market_public__'

/** 子菜单 → 网页版菜单点映射（服务端 /wx/menus 按 PERM_V2 复算下发）；全部 38 个子菜单显式登记，未登记一律拒绝。
 *  多个菜单点取「任一可见即可见」（如审批中心同时承载报销与收付款两类单据） */
export const CHILD_MENU_KEYS: Record<string, string[]> = {
  // 财务管理
  approvals: ['finance/reimbursement', 'finance/payment-request'],
  reimburse: ['finance/reimbursement'],
  bookkeeping: ['finance/daily-bookkeeping'],
  'bank-account': ['finance/bank-account'],
  'boss-dashboard': ['finance/boss-dashboard'],
  // 订单管理
  orders: ['sales/order-manage'],
  'print-picking': ['sales/order-manage'],
  production: ['production/production-order'],
  purchase: ['production/purchase-requisition'],
  // 生产管理
  'production-order': ['production/production-order'],
  'processing-order': ['production/processing-order'],
  'purchase-requisition': ['production/purchase-requisition'],
  'workflow-templates': ['production/workflow-templates'],
  'production-schedule': ['production/production-schedule'],
  // 仓库管理（库存查询/扫码查货与 Web「基础数据→全部商品」同源）
  inventory: ['basic-data/product-list'],
  check: ['inventory/inventory-check'],
  scan: ['basic-data/product-list'],
  // 商机市场（平台级撮合入口，与 Web 同口径不受客户菜单白名单限制）
  finished: [MARKET_PUBLIC_KEY],
  semi: [MARKET_PUBLIC_KEY],
  mold: [MARKET_PUBLIC_KEY],
  // 电商常用
  progress: ['ecommerce/progress'],
  'shop-management': ['ecommerce/shop-management'],
  opportunity: ['ecommerce/opportunity'],
  'warehouse-stats': ['ecommerce/warehouse-stats'],
  manage: ['ecommerce/manage'],
  // 人事管理
  attendance: ['hr-manage/attendance'],
  shift: ['hr-manage/shift'],
  leave: ['hr-manage/leave'],
  staff: ['hr-manage/employee'],
  // 客户管理
  customers: ['customer/customer-info'],
  'bill-detail': ['customer/bill-detail'],
  reconciliation: ['customer/reconciliation'],
  // 商品资料
  products: ['basic-data/product-list'],
  molds: ['basic-data/mold'],
  // 采购商「供应商」模块：映射到网页版采购商平台菜单点（服务端按 resolvePerm('purchaser') 复算，
  // 且非采购商身份一律 false），因此供应商/加工厂账号在「查看更多」与首页常用里都看不到这些入口
  'sup-list': ['purchaser/suppliers/list'],
  'sup-cooperation': ['purchaser/suppliers/cooperation'],
  'sup-bill': ['purchaser/suppliers/bill'],
  'sup-recon': ['purchaser/suppliers/reconciliation'],
}

// 菜单权限会话级缓存：首次拉取后复用，避免每个页面重复请求导致菜单栏闪烁；
// 正常模式接口异常/perms 未下发 resolve null（权限未知），调用方按 fail-closed 渲染中性态，不再默认全可见；
// 预览模式（服务端未部署）与游客模式（未登录浏览布局）按 CHILD_MENU_KEYS 生成全 true 权限表，
// 避免未登录时打需要 JWT 的 /wx/menus 吃 401 后被误显示为「菜单权限加载失败」。
let menuPermCache: Promise<Record<string, boolean> | null> | null = null
// 最近一次权限加载失败的真实原因，供页面展示，避免把网络故障伪装成权限不足
let lastMenuPermError = ''
export const getMenuPermError = (): string => lastMenuPermError
export function loadMenuPerms(force = false): Promise<Record<string, boolean> | null> {
  // 管理员可能在小程序未关闭时调整了账号权限；页面重新显示时强制回源，
  // 不能把首次拉取的菜单结果缓存到整个小程序生命周期结束。
  if (force) {
    menuPermCache = null
    lastMenuPermError = ''
  }
  if (!menuPermCache) {
    if (isPreviewMode() || isGuestMode()) {
      const allowAll: Record<string, boolean> = {}
      Object.values(CHILD_MENU_KEYS).forEach(ks => ks.forEach(k => { allowAll[k] = true }))
      menuPermCache = Promise.resolve(allowAll)
    } else {
      // 失败自动重试一次吸收瞬时网络抖动；且失败结果（null）不入缓存——
      // 旧实现把偶发失败的 null 钉死在会话级缓存里，后续每个页面复用后 fail-closed 永久卡「加载中」
      menuPermCache = getWxMenus()
        .then(d => (d && d.perms) || null)
        .catch((e1: any) => getWxMenus()
          .then(d => (d && d.perms) || null)
          .catch((e2: any) => {
            lastMenuPermError = String(e2?.message || e1?.message || '网络异常，请检查网络后重试')
            return null
          }))
        .then(p => {
          if (!p) menuPermCache = null
          else lastMenuPermError = ''
          return p
        })
    }
  }
  return menuPermCache
}

/** 清空菜单权限缓存：页面重试按钮在加载失败后重新拉取用 */
export function invalidateMenuPerms(): void {
  menuPermCache = null
  lastMenuPermError = ''
}

/** 子菜单是否可见（fail-closed）：全部子菜单必须显式登记到 CHILD_MENU_KEYS，
 *  未登记或权限未知（perms 为 null）一律不可见，杜绝新增页面默认绕过门禁 */
export function childAllowed(perms: Record<string, boolean> | null, childKey: string): boolean {
  const keys = CHILD_MENU_KEYS[childKey]
  if (!keys || !keys.length) return false
  if (keys.includes(MARKET_PUBLIC_KEY)) return true
  if (!perms) return false
  return keys.some(k => perms[k] === true)
}

/** 打开某主菜单下的子菜单：若恰为该模块默认子菜单且模块有固定 Tab，则直跳 Tab 页 */
export function openMenuChild(moduleKey: string, childKey: string): void {
  const mod = findModule(moduleKey)
  const tabPath = TAB_MODULE_PATHS[moduleKey]
  if (tabPath && mod && mod.children[0]?.key === childKey) {
    Taro.reLaunch({ url: tabPath })
    return
  }
  // H5 路由按完整页路径匹配，缺 /index 会静默匹配失败（weapp 虽容忍但须统一写全）
  Taro.navigateTo({ url: `/pages/module/index?key=${moduleKey}&child=${childKey}` })
}
