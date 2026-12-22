import { request } from './request'

export interface SummaryData {
  today: { orderCount: number; salesAmount: number }
  month: { orderCount: number; salesAmount: number }
  todos: { reimbPending: number; payPending: number; recvPending: number }
}

export interface ApprovalItem {
  type: 'reimbursement' | 'payment'
  key: string
  no: string
  title: string
  applicant: string
  applicantName: string
  amount: number
  status: string
  statusText: string
  time: string
  recordType: string
  receiptCount: number
  isReceipt?: boolean
}

export interface ApprovalDetail {
  record: any
  item: ApprovalItem
  pending: boolean
  canAudit: boolean
}

export const getSummary = () => request<SummaryData>('/wx/summary')

/**
 * 工作台经营看板（服务端 /wx/dashboard 按网页版同口径计算后下发）
 * - metrics 中无权限的指标服务端直接下发 null（手机端显示 —），不是 0
 * - pendingStats 为「生产管理-待生产数据统计」快照，无权限时为 null（整块不渲染）
 */
export interface BoardMetrics {
  pendingQty: number | null; pendingCount: number | null; allOrderCount: number | null; planQtyAll: number | null
  todayDoneQty: number | null; todayDoneCount: number | null
  todaySalesCount: number | null; todaySalesQty: number | null; todaySalesAmount: number | null
  monthSalesCount: number | null; monthSalesAmount: number | null
  todayIncome: number | null; todayExpense: number | null
  monthIncome: number | null; monthExpense: number | null
  balanceTotal: number | null; accountCount: number | null
  overdueCount: number | null; overdueRate: number | null; unscheduledQty: number | null; done30Qty: number | null
}

/** 待生产统计行（与网页版 PendingRow 同名精简字段） */
export interface PendingRowBrief {
  id: string; productName: string; customerName: string; statusLabel: string
  nodeName: string; pendingQty: number; remainScheduleQty: number; progress: number
  elapsedDays: number; limitDays: number; overdue: boolean; planEnd: string
  hasCgsq: boolean; jgDone: number; jgTotal: number; person: string
}

export interface PendingStats {
  generatedAt: string
  totals: {
    allCount: number; poolCount: number; pendingCount: number; processingCount: number; warningCount: number
    doneCount: number; poolQty: number; planQty: number; doneQty: number; planQtyAll: number
    scheduledQty: number; unscheduledQty: number; unscheduledCount: number
    deferredCount: number; deferredQty: number; avgProgress: number
  }
  bom: {
    noCgsqCount: number; noJgCount: number; readyCount: number; jgTotalCount: number; jgDoneCount: number
    jgDoneRate: number; jgOpenCount: number; jgOpenQty: number; jgOpenAmount: number
    cgsqOpenCount: number; cgsqOpenQty: number; blockedCount: number
  }
  risk: {
    overdueCount: number; overdueRate: number; avgOverDays: number; maxOverDays: number
    nodeOverCount: number; dueSoonCount: number; planEndPassedCount: number; noPlanEndCount: number
  }
  nodes: { index: number; name: string; count: number; qty: number; avgStayDays: number; estDays: number; overCount: number }[]
  persons: { name: string; count: number; qty: number; overdueCount: number }[]
  styles: { styleCode: string; moldCode: string; qty: number; orderCount: number; colors: number; sizes: number }[]
  colors: { name: string; qty: number; orderCount: number }[]
  sizes: { name: string; qty: number; orderCount: number }[]
  capacity: {
    lines: { line: string; standard: number; avgShiftOutput: number; usedCapacity: number; scheduled7: number; capacity7: number }[]
    days: { date: string; label: string; scheduled: number; capacity: number }[]
    capacity7: number; unscheduledQty: number; gap: number
    backlogDays: number | null; hasStandard: boolean; lineCount: number
  }
  efficiency: { done30Count: number; done30Qty: number; avgCycleDays: number | null; completeRate: number; scheduleRate: number }
  doneTodayQty: number; doneTodayCount: number
  poolTop: PendingRowBrief[]
  overdueTop: PendingRowBrief[]
}

export interface DashboardData {
  perm: { productionStats: boolean; productionOrder: boolean; salesOrder: boolean; bankAccount: boolean }
  metrics: BoardMetrics
  pendingStats: PendingStats | null
  updatedAt: string
}

export const getDashboard = () => request<DashboardData>('/wx/dashboard')

/** 老板看板（服务端 /analytics/summary?scope=boss 按网页版同口径算好后下发，手机端只展示）
 *  与网页端 BossDashboard 的 Metrics 结构逐字段一致；所有指标均为服务端计算值 */
export interface BossDashboardMetrics {
  bankBalance: number; bankCount: number
  arTotal: number; arCount: number
  apTotal: number; apCount: number
  raw: { amount: number; qty: number; count: number }
  semi: { amount: number; qty: number; count: number }
  finished: { amount: number; qty: number; count: number }
  lastMonthSalary: number; lastMonthSalaryCount: number; lastMonthLabel: string
  monthSales: number; monthSalesCount: number
  monthIn: number; monthInCount: number
  monthOut: number; monthOutCount: number
  curMonthLabel: string
}
export const getBossDashboard = () => request<BossDashboardMetrics>('/analytics/summary?scope=boss')

/** 菜单点可见性（服务端按网页版 PERM_V2 复算）：用于小程序菜单栏与网页版同权限隐藏 */
export const getWxMenus = () => request<{ perms: Record<string, boolean> }>('/wx/menus')

export const getApprovals = (type: 'reimbursement' | 'payment', tab: string) =>
  request<{ list: ApprovalItem[] }>(`/wx/approvals?type=${type}&tab=${tab}`)

export const getApprovalDetail = (type: string, key: string) =>
  request<ApprovalDetail>(`/wx/approvals/${type}/${encodeURIComponent(key)}`)

export const auditApproval = (type: string, key: string, body: { approved: boolean; comment?: string; mainCategory?: string }) =>
  request<{ saved: boolean; record: any }>(`/wx/approvals/${type}/${encodeURIComponent(key)}/audit`, { method: 'POST', data: body })

/** 收款账户（与网页 receiving_accounts_<登录账号> 同库，供报销申请选择） */
export interface ReceivingAccount {
  key: string
  type: '支付宝' | '银行账户' | '收款码'
  name: string
  account: string
  bankName?: string
  image?: string
  imageId?: string
}

/** 报销单收款账户快照字段（与网页 ReimbursementRecord 同口径） */
export interface ReimbursementAccountFields {
  receivingAccount?: string
  receivingAccountName?: string
  receivingAccountNo?: string
  receivingAccountType?: string
  receivingAccountBank?: string
  receivingAccountImage?: string
  receivingAccountImageId?: string
}

export const getReceivingAccounts = () =>
  request<{ list: ReceivingAccount[] }>('/wx/receiving-accounts')

export const createReceivingAccount = (body: {
  type: ReceivingAccount['type']; name: string; account: string; bankName?: string; image?: string; imageId?: string
}) => request<{ saved: boolean; record: ReceivingAccount }>('/wx/receiving-accounts', { method: 'POST', data: body })

export const updateReceivingAccountImage = (key: string, body: { image: string; imageId?: string }) =>
  request<{ saved: boolean; record: ReceivingAccount }>(
    `/wx/receiving-accounts/${encodeURIComponent(key)}`,
    { method: 'PUT', data: body },
  )

export const createReimbursement = (body: {
  title: string; category: string; amount: number; description?: string; receipts?: string[]
} & ReimbursementAccountFields) =>
  request<{ saved: boolean; record: any }>('/wx/reimbursements', { method: 'POST', data: body })

export const getInventory = (q: string) =>
  request<{ list: any[]; total: number }>(`/wx/inventory?q=${encodeURIComponent(q)}`)

/** 库存盘点选品：下发本租户成品列表 + 按款式编码聚合（含款式下商品数），供新增盘点弹窗按款式/按编码勾选 */
export interface CheckProduct {
  key: string
  productCode: string
  shortName: string
  styleCode: string
  unit: string
  spec: string
  stock: number
}
export interface CheckStyle { styleCode: string; count: number; name: string }
export const getCheckProducts = (q = '') =>
  request<{ list: CheckProduct[]; styles: CheckStyle[]; total: number }>(`/wx/check-products?q=${encodeURIComponent(q)}`)

/** 库存盘点确认：只提交修改过的商品编码（数量与系统库存一致的行后端自动忽略），生效后覆盖实际库存并写日志 */
export const submitInventoryCheck = (body: {
  items: { productCode: string; productName?: string; unit?: string; spec?: string; checkQty: number }[];
  remark?: string;
}) => request<{ saved: boolean; docNo: string; count: number }>('/wx/inventory-check', { method: 'POST', data: body })

/** 盘点单列表（服务端读同步白名单键 inventory_check_<owner>，与网页端同源） */
export const getInventoryChecks = () =>
  request<{ list: any[] }>('/wx/inventory-checks')

/** 商品成本明细（服务端 /wx/product-cost 与 Web「物料明细」同口径：半成品/原材料/工艺/生产费用 + 合计） */
export const getProductCost = (key: string) =>
  request<{ semi: any[]; raw: any[]; proc: any[]; fees: any[]; totalCost: number; hasBom: boolean }>(`/wx/product-cost/${encodeURIComponent(key)}`)

export const getOrders = (q: string, status = '') =>
  request<{ list: any[]; total: number }>(`/wx/orders?q=${encodeURIComponent(q)}${status ? `&status=${encodeURIComponent(status)}` : ''}`)

export const getMarket = (type: 'finished' | 'semi' | 'mold', q = '') =>
  request<{ list: any[] }>(`/wx/market?type=${type}&q=${encodeURIComponent(q)}`)

/** 市场产品详情（字段与 Web 详情弹窗同口径；报价记录仅发布方自己下发） */
export interface MarketDetail {
  id: string
  type: string
  shortName?: string
  styleCode?: string
  productCode?: string
  unit?: string
  quantity?: number
  totalStock?: number
  targetPrice?: number
  status?: string
  deadline?: string
  processTypes?: string[]
  deposit?: number
  depositStatus?: string
  remark?: string
  publishTime?: string
  shoeUpper?: string
  shoeSole?: string
  images?: string[]
  variants?: { color: string; spec: string; productCode: string; unitPrice: number; stock: number; status: string }[]
  quoteCount?: number
  quotes?: {
    company: string; unitPrice: number; totalPrice: number; quantity: number;
    deliveryDays: number; contactPerson: string; contactPhone: string; time: string; status: string
  }[]
  publisherUsername?: string
  publisherCompany?: string
  canContact?: boolean
  /** 是否本人发布（决定报价价格是否全量、是否显示报价入口） */
  isMine?: boolean
  /** 是否可见实际库存（供应商库存同步设置白名单命中或本人；false 时库存字段下发 -1，界面显示 ***） */
  canViewInventory?: boolean
  /** 模具租售 */
  title?: string
  moldCode?: string
  moldName?: string
  spec?: string
  mode?: string
  price?: number
  rent?: boolean
  specs?: { spec: string; qty: number }[]
  totalQty?: number
}

export const getMarketDetail = (type: string, id: string) =>
  request<{ detail: MarketDetail }>(`/wx/market/${type}/${encodeURIComponent(id)}`)

/** 加工厂对发包单提交报价（同厂重复报价覆盖自身那条） */
export const submitMarketQuote = (id: string, body: { unitPrice: number; totalPrice?: number; deliveryDays?: number; contactPerson?: string; contactPhone?: string; remark?: string }) =>
  request<{ saved: boolean; quoteCount: number }>(`/wx/market/${encodeURIComponent(id)}/quote`, { method: 'POST', data: body })

/** 站内消息（与网页版 ChatPage 同一份消息库；手机端 HTTP + 轮询） */
export interface ChatMsg {
  id: string; from: string; to: string; content: string; type: string; subject: string; ts: number; mine: boolean
}

export interface ChatPeer { username: string; name: string; company: string; online?: boolean }

export const getChatHistory = (to: string) =>
  request<{ convId: string; other: ChatPeer; messages: ChatMsg[] }>(
    `/wx/chat/history?to=${encodeURIComponent(to)}&limit=100`,
  )

export const sendChatMessage = (body: { to: string; content: string; msg_type?: 'text' | 'image'; subject?: string }) =>
  request<{ saved: boolean; message: ChatMsg }>('/wx/chat/send', { method: 'POST', data: body })

export const markChatRead = (to: string) =>
  request<{ saved: boolean }>('/wx/chat/read', { method: 'POST', data: { to } })

/** 会话列表（我的消息）：与 Web ChatPage 左列同源，含对方展示信息与各自未读数 */
export interface ConvItem {
  convId: string
  other: ChatPeer
  lastMessage: string
  lastMessageType: string
  lastTime: number
  subject: string
  unread: number
}

export const getChatConversations = () =>
  request<{ list: ConvItem[] }>('/wx/chat/conversations')

export const getChatUnread = () =>
  request<{ count: number }>('/wx/chat/unread')

/** 企业信息（与网页版右上角「企业信息」弹窗基本信息同口径） */
export interface CompanyProfile {
  username: string
  role: string
  name: string
  companyName: string
  legalPerson: string
  companyNo: string
  orderPrefix: string
  taxpayerCode: string
  contactPerson: string
  phone: string
  address: string
  email: string
  registerDate: string
  status: string
  trialEndDate: string
  authorizedUntil: string
}

export const getProfile = () => request<{ profile: CompanyProfile }>('/wx/profile')

/** 银行账户交易流水（与 Web normalizeBankTxns 口径一致） */
export interface BankTxn {
  time: string
  type: 'in' | 'out'
  amount: number
  balanceAfter: number | null
  counterparty: string
  person: string
  remark: string
}

/** 银行账户（服务端 /wx/bank-accounts 只读下发，不含密码类字段） */
export interface BankAccount {
  key: string
  name: string
  shortName: string
  bankName: string
  branchName: string
  bankAccountNo: string
  accountType: string
  balance: number
  status: string
  openDate: string
  person: string
  txnCount?: number
  transactions?: BankTxn[]
}

export const getBankAccounts = (q = '') =>
  request<{ list: BankAccount[]; total: number; totalBalance: number }>(`/wx/bank-accounts?q=${encodeURIComponent(q)}`)

export interface AttendanceRecord { key: string; username: string; name?: string; date: string; in: string; out: string; photoIn?: string; photoOut?: string }

/** 班次打卡配置（服务端 GET /wx/attendance 下发，驱动小程序范围/拍照打卡） */
export interface AttendanceShift {
  name: string
  startTime: string
  endTime: string
  punchLat: number | null
  punchLng: number | null
  punchRadius: number
  requirePhoto: boolean
  clockInLocation: string
  clockInAddress: string
}

export const getAttendance = () => request<{ record: AttendanceRecord | null; date: string; shift: AttendanceShift | null }>('/wx/attendance')

/** 打卡：type 上/下班；lat/lng 为 wgs84 定位（班次设了范围时必传）；photo 为拍照上传后的 URL（requirePhoto 时必传） */
export const postAttendance = (body: { type: 'in' | 'out'; lat?: number; lng?: number; photo?: string }) =>
  request<{ saved: boolean; record: AttendanceRecord }>('/wx/attendance', { method: 'POST', data: body })

/** 班次设置条目（与 Web ShiftPage 的 Shift 同字段口径，服务端 GET /wx/shifts 下发已规范化） */
export interface ShiftSetting {
  key: string
  name: string
  shiftType: 'fixed' | 'scheduled' | 'free'
  parentId?: string
  startTime: string
  endTime: string
  lateThreshold: number
  isCrossDay: boolean
  breakStart: string
  breakEnd: string
  isDefault: boolean
  assignedGroups: string[]
  assignedUsers: string[]
  restDays: number[]
  holidays: string[]
  clockInLocation: string
  clockInAddress: string
  punchLat?: number
  punchLng?: number
  punchRadius: number
  requirePhoto: boolean
  overtimeEnabled: boolean
  standardHours: number
  overtimeThreshold: number
  workdayOvertimeRate: number
  restDayOvertimeRate: number
  holidayOvertimeRate: number
  requiredHours: number
}

/** 班次设置：列表 + 可分配分组/人员（均为网页端班次设置页同口径） */
export const getShifts = () =>
  request<{ list: ShiftSetting[]; groups: { name: string }[]; employees: { username: string; displayName: string; group: string }[] }>('/wx/shifts')

/** 整表保存班次（与 Web ShiftPage 整表写盘同源） */
export const saveShifts = (list: ShiftSetting[]) =>
  request<{ saved: boolean; list: ShiftSetting[] }>('/wx/shifts', { method: 'POST', data: { list } })

export const getLeaves = (tab: 'mine' | 'pending' | 'all') =>
  request<{ list: any[] }>(`/wx/leaves?tab=${tab}`)

export const createLeave = (body: { type: string; startDate: string; endDate: string; reason?: string }) =>
  request<{ saved: boolean; record: any }>('/wx/leaves', { method: 'POST', data: body })

export const auditLeave = (key: string, approved: boolean, rejectReason = '') =>
  request<{ saved: boolean; record: any }>(`/wx/leaves/${encodeURIComponent(key)}/audit`, { method: 'POST', data: approved ? { approved } : { approved, rejectReason } })

/** 通用列表展示结构（服务端 /wx/lists/:page 按 Web 同口径映射后下发） */
export interface ListItem {
  key: string
  title: string
  sub: string[]
  tag?: string
  tone?: string
  amount?: number
  /** 横向表格行单元格（与列表页 headers 顺序对应） */
  row?: string[]
  /** 详情弹层字段（label/值 对），配合 ListView detail 点击展示 */
  fields?: [string, string][]
  /** 副信息逐行字号（px，缺省 24）：生产订单首行款式编码行按用户要求缩 40% */
  subSizes?: number[]
  /** 副信息首行靠右对齐内容（如生产订单创建日期靠右） */
  subRight?: string
  /** 副信息逐行字体颜色（空串=保持默认灰）：生产订单排产行绿色 */
  subColors?: string[]
  /** tag 行内样式覆盖（如已排产绿底白字），优先于 tone 浅色底 */
  tagStyle?: { color?: string; background?: string; borderColor?: string }
  /** 卡片底色（客户列表逐客不同底色） */
  cardBg?: string
}

export const getListPage = (page: string, q: string, extra = '') =>
  request<{ list: ListItem[]; total: number; sums?: string[]; debtTotal?: number }>(`/wx/lists/${page}?q=${encodeURIComponent(q)}${extra ? `&${extra}` : ''}`)

/** 打单拣货列表项（服务端 /wx/picking 下发：卡片三行字段 + 货品明细） */
export interface PickingItem {
  key: string
  id: string
  outboundNo: string
  /** 款式编码×汇总数量（同款式合并求和） */
  styleQty: string
  receiverName: string
  receiverCity: string
  receiverPhone: string
  receiverAddress: string
  customerName: string
  orderStatus: string
  printStatus: string
  /** 发货凭证图片（发货时上传存档） */
  shipImages: string[]
  /** 无关联订单的遗留拣货单（只读，不可发货） */
  legacy: boolean
  totalQty: number
  productAmount: number
  items: { productCode: string; shortName: string; styleCode: string; color: string; spec: string; unit: string; quantity: number; price: number }[]
}

export const getPicking = (q = '') =>
  request<{ list: PickingItem[]; total: number }>(`/wx/picking?q=${encodeURIComponent(q)}`)

/** 立即发货（可改数量）：quantities 与订单货品明细顺序对齐，逐项 0..原数量；
 *  任一项少于原数量则服务端对缺少部分即时缺货拆分（子单号 = 原单号-1、出库单号 = 原出库单号-1）；
 *  images 为发货凭证图片 URL（小程序侧已压缩上传）；express 为快递名称/单号（选填，与 Web 同字段落订单） */
export const shipPicking = (id: string, quantities: number[], images: string[] = [], express: { name?: string; no?: string } = {}) =>
  request<{ shipped: boolean; docNo: string; splitChildId: string; needSplit: boolean }>(
    `/wx/picking/${encodeURIComponent(id)}/ship`, { method: 'POST', data: { quantities, images, expressName: express.name || '', expressNo: express.no || '' } })

export const createBookkeeping = (body: {
  bookDate: string; bookType: '收入' | '支出'; mainCategory: string;
  subCategory?: string; amount: number; account?: string; accountKey?: string; remark?: string;
}) => request<{ saved: boolean; record: any }>('/wx/bookkeeping', { method: 'POST', data: body })

/** 仓库统计手机录入：备货/配货/急采/奖惩（服务端按 Web 同口径派生工资） */
export const createWsRecord = (kind: 'stock' | 'pick' | 'urgent' | 'note', body: Record<string, any>) =>
  request<{ saved: boolean; record: any }>(`/wx/ws/${kind}`, { method: 'POST', data: body })

/** 仓库统计记录详情：服务端直出原始字段（工资为已派生值） */
export const getWsRecord = (kind: 'stock' | 'pick' | 'urgent' | 'note', key: string) =>
  request<{ record: any }>(`/wx/ws/${kind}/${encodeURIComponent(key)}`)

/** 仓库统计记录编辑：只提交可录入字段，工资/月份由服务端按 Web 同公式重算 */
export const updateWsRecord = (kind: 'stock' | 'pick' | 'urgent' | 'note', key: string, body: Record<string, any>) =>
  request<{ saved: boolean; record: any }>(`/wx/ws/${kind}/${encodeURIComponent(key)}`, { method: 'PUT', data: body })

/** 材质下拉候选：工价表材质 ∪ 已有记录材质去重（与 Web 材质下拉同源） */
export const getWsMaterials = (kind: 'stock' | 'urgent') =>
  request<{ materials: string[] }>(`/wx/ws-materials/${kind}`)

/** 新款进度主表单手机录入（与 Web 新增新款弹窗同字段，服务端派生状态默认值） */
export const createNewStyle = (body: Record<string, any>) =>
  request<{ saved: boolean; record: any }>('/wx/newstyle', { method: 'POST', data: body })

/** 单条排期记录（服务端下发，用于详情弹层展示与修改） */
export interface ScheduleRec {
  key: string
  id: string
  line: string
  shift: string
  startDate: string
  planQty: number
}

/** 待排产订单卡片（与 Web ScheduleBoard 待排产面板同结构） */
export interface ScheduleOrderItem {
  id: string
  moldCode: string
  styleQty: string
  image: string
  productName: string
  planQty: number
  pending: number
  semiText: string
  scheduledQty: number
  statusText: string
  schedules: ScheduleRec[]
  fields?: [string, string][]
}

/** 生产排期看板：生产线×上午/下午/晚上网格 + 待排产订单卡（与 Web ScheduleBoard 同键同口径） */
export interface ScheduleBoardData {
  date: string
  lines: string[]
  shifts: { key: string; label: string; range: string }[]
  cells: Record<string, { total: number; items: { no: string; qty: number }[] }>
  dayTotal: number
  orders: ScheduleOrderItem[]
}

export const getScheduleBoard = (date: string) =>
  request<ScheduleBoardData>(`/wx/schedule-board?date=${date}`)

/** 手机排期登记（与 Web ScheduleBoard 拖拽落库同源：PS- 编号 + 班次 + 待排量钳制） */
export const postSchedule = (body: { productionOrderId: string; date: string; line: string; shift: string; qty: number }) =>
  request<{ saved: boolean; record: any }>('/wx/schedule', { method: 'POST', data: body })

/** 手机修改排期（按记录 key，与新增同闸同钳制） */
export const putSchedule = (key: string, body: { date: string; line: string; shift: string; qty: number }) =>
  request<{ saved: boolean; record: any }>(`/wx/schedule/${key}`, { method: 'PUT', data: body })

/** 对账记录精简形状（服务端 recon_db_supplier_<owner> 存活记录下发） */
export interface ReconRecordBrief {
  key: string
  docNo: string
  customerName: string
  supplierName: string
  ourAmount: number
  theirAmount: number
  initiator: string
  createdAt: string
  reconResult: string
}

/** 对账管理列表（与 Web ReconciliationManage 供应商平台同库同源） */
export const getReconRecords = () => request<{ list: ReconRecordBrief[] }>('/wx/recon-records')

/** 供方确认对账（与 Web completeRecon('confirmSupplier') 同口径落库） */
export const confirmRecon = (key: string) =>
  request<{ saved: boolean }>(`/wx/recon/${encodeURIComponent(key)}/confirm`, { method: 'POST' })

// ============ 采购商「供应商」模块（只读，与 Web 采购商平台同源） ============

/** 已付货款明细记录（付款台账，与 Web 已付货款明细弹窗同字段） */
export interface SupplierPaymentRecord {
  key: string
  payDate: string
  amount: number
  bankAccount: string
  bankName: string
  bankAccountNo: string
  operator: string
  screenshot: string
}

/** 采购商供应商条目（服务端 supplier_directory 真表下发；不含 cooperationToken 等凭证字段） */
export interface PurchaserSupplierBrief {
  id: string
  supplierName: string
  shortName: string
  contactPerson: string
  contactPhone: string
  email: string
  /** pending=待确认 approved=已合作 rejected=已拒绝 terminating=终止中 terminated=已终止 */
  cooperationStatus: string
  addedDate: string
  cooperationDate: string
  terminateApplyDate: string
  supplierInitiated: boolean
  supplierUsername: string
  supplierNo: string
  supplierCode?: string
  /** 采购金额（服务端按 supplier-pay 同源统计算好） */
  purchaseAmount: number
  /** 已付货款（服务端按 supplier-pay 同源统计算好） */
  paidAmount: number
  /** 应付欠款（服务端按 supplier-pay 同源统计算好，= 采购金额 − 已付货款） */
  dueAmount: number
  /** 已付货款明细（付款台账记录，点击「明细」展示） */
  paymentRecords: SupplierPaymentRecord[]
  /** 申请付款所需的供应商收款账户（与网页端同字段口径） */
  accountName: string
  bankName: string
  branchName: string
  bankAccountNo: string
  remark: string
}

export const getPurchaserSuppliers = (q = '') =>
  request<{ list: PurchaserSupplierBrief[]; total: number }>(`/wx/purchaser-suppliers?q=${encodeURIComponent(q)}`)

/** 供应商付款统计行（与 Web supplier-pay 同源，用于显示应付欠款） */
export interface SupplierPaySummaryRow {
  identity: string
  supplierId: string
  supplierIds: string[]
  supplierUsername: string
  supplierUsernames: string[]
  supplierNo: string
  supplierNos: string[]
  supplierName: string
  supplierNames: string[]
  dueAmount: number
}

export const getPurchaserSupplierPay = () =>
  request<{ summary: SupplierPaySummaryRow[]; totals: any }>('/wx/purchaser-supplier-pay')

/** 申请付款（供应商货款 → 财务管理-收/付申请，与网页端同口径） */
export const createPaymentRequest = (body: {
  supplierName: string
  supplierUsername?: string
  amount: number
  accountName: string
  bankName?: string
  branchName?: string
  bankAccountNo: string
}) => request<{ saved: boolean; record: any }>('/wx/payment-requests', { method: 'POST', data: body })

/** 采购商视角的合作申请（服务端 cooperation_apps 真表下发，已排除作废申请） */
export interface CooperationAppBrief {
  applicationId: string
  targetSupplierName: string
  targetSupplierNo: string
  purchaserCompanyName: string
  applyDate: string
  /** pending=待处理 approved=已通过 rejected=已拒绝 */
  status: string
  /** cooperation=合作申请 terminate=终止合作申请 */
  type: string
  supplierInitiated: boolean
  canDirectApprove: boolean
  remark: string
}

export const getCooperationApps = (q = '') =>
  request<{ list: CooperationAppBrief[]; total: number }>(`/wx/cooperation-apps?q=${encodeURIComponent(q)}`)

/** 采购账单明细行 */
export interface PurchaseBillItem {
  styleCode: string
  productCode: string
  color: string
  spec: string
  quantity: number
  unitPrice: number
  amount: number
}

/** 采购账单（服务端 purchaser_bills_<owner> 下发；明细每单最多 50 条） */
export interface PurchaseBillBrief {
  key: string
  outboundNo: string
  prefix: string
  supplier: string
  date: string
  totalQty: number
  totalAmount: number
  reconcileResult: string
  diffNote: string
  billSource: string
  /** outbound=出库账单 return=退货登记（负数账单） */
  docType: string
  returnNo: string
  itemCount: number
  items: PurchaseBillItem[]
}

export const getPurchaseBills = (q = '') =>
  request<{ list: PurchaseBillBrief[]; total: number }>(`/wx/purchase-bills?q=${encodeURIComponent(q)}`)

/** 采购商侧对账记录（服务端 recon_db_purchaser_<owner> 存活记录；ourAmount=采方金额、theirAmount=供方金额） */
export interface PurchaserReconBrief {
  key: string
  docNo: string
  supplierName: string
  customerName: string
  ourAmount: number
  theirAmount: number
  initiator: string
  createdAt: string
  reconResult: string
  diffDesc: string
}

export const getPurchaserRecon = () => request<{ list: PurchaserReconBrief[] }>('/wx/purchaser-recon')
