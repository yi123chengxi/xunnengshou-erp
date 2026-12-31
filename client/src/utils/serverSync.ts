/**
 * 跨浏览器数据同步（客户端）：
 * - 服务端（SQLite）是唯一可信数据源，localStorage / IndexedDB 仅作为本地缓存；
 * - 写入钩子：localStorage 业务数据变更后防抖上传到服务端；
 * - 启动拉取：登录后先拉账号/权限等启动数据，业务大表按当前路由加载；
 *   本地有但服务端没有的数据自动上传（首次迁移）；
 * - 服务端不可用时全部静默降级为纯本地模式，不影响现有功能。
 */
import { saveDataset, loadDataset, listDatasetKeys, loadDatasetsUpdatedAt } from './dataStore';
import { getOriginalSetItem, safeSetItem, emergencyFreeSpace } from './storageQuota';
import { API_BASE } from './apiBase';
import { decodePrintTemplateOwnerSegment } from './printTemplateStorage';
import { repairPurchaserSupplierNames } from './cooperationTerminate';
import { reconcileCooperationPairs } from './cooperationReconcile';
import { migrateLegacyReconRecords } from './reconStore';
import { repairCounterpartyNames } from './nameSync';
import { healReconTerminalLinks } from './reconHeal';
import { getSessionOwner, getSessionUsername, authoritativeTenantMembers, mergeStrandedTenantDataset, tenantMembersOf } from './dataOwner';
import { repairOrderBucket } from './orderRepair';
import { queuePut, queueDelete, queueAll } from './uploadQueue';
import { takeRemovedIds, peekRemovedIds, declareShrink, tombstoneIds, removedIdSet, rowIdentities, rowPrimaryId, pruneTombstonesByRows, recordTombstones } from './shrinkRegistry';
import { DatasetUploadCoordinator, UploadConcurrencyGate, UploadOutcome } from './datasetUploadCoordinator';
import { isBootstrapSyncKey, isKeyInPathScope } from './syncScope';
import { isOwnPersonalLayoutKey } from './layoutPreference';
import {
  isBusinessRecordKey,
  scheduleBusinessRecordUpload,
  flushBusinessRecordUpload,
  flushBusinessRecordUploadAsync,
  hydrateBusinessRecord,
} from './businessRecordApi';
import {
  isGenericRecordKey,
  scheduleGenericRecordUpload,
  flushGenericRecordUploadAsync,
  fetchGenericRecordDataset,
  hydrateGenericRecord,
} from './genericRecordApi';
export { declareShrink } from './shrinkRegistry';

// 需要同步的业务数据 key 前缀/精确名
// 注意：supplier_pay_summary_ 为本地派生快照（由订单/账单/台账重算），禁止跨端同步——
// 否则任一端在源数据未拉全时算出 0 快照上传，会经 pull 宽限期覆盖其他端的正确快照，表现为采购总额跳动/归 0
// （customer_pay_summary_ 已迁服务端权威真表 /api/customer/*，行级 updatedAt 防陈旧，见 EXCLUDE_PREFIXES）
const SYNC_PREFIXES = [
  // ==== 原有业务数据 ====（molds_ 已迁服务端权威真表 /api/molds/*，退出全局键同步，本地仅 IndexedDB 只读缓存）
  'pageData_', 'custom_', 'warehouses_', 'purchaser_suppliers_', 'boundPurchasers_', 'accounts_', 'shop_info_', 'shop_phone_list_', 'broadband_accounts_', 'shop_profit_', 'month_end_check_', 'withdrawal_record_', 'dev_', 'hr_', 'newstyle_', 'brandauth_', 'published_credit_', 'payment_requests_', 'payment_request_managers_', 'notification_settings_', 'print_template_', 'price_strategy_', 'user_notice_', 'invoice_record_', 'invoice_apply_requests_', 'purchaser_bills_', 'recon_db_', 'roles_', 'preset_role_overrides_', 'role_permsettings_', 'preset_acct_deny_rev_', 'user_perm_overrides_', 'supplier_payments_', 'customerReceipts_', 'inventory_check_', 'inventory_outbound_', 'purchase_receiving_', 'stock_change_log_', 'sales_outbound_',
  'basic_data_product_recycle_bin_',
  // ==== 财务/账务（此前仅存本机，换电脑即丢）====
  'reimbursement_',            // 报销单 + 报销付款 + 报销负责人（三者同前缀）
  'receiving_accounts_',       // 报销/日常记账-本人垫付收款账户库（键后缀为登录账号，子账号各自独立）
  'daily_bookkeeping_',        // 日常记账流水
  'daily_book_categories_',    // 日常记账支出分类
  'daily_book_main_categories_', // 日常记账主分类
  'general_ledger_subjects_',  // 总账科目
  'general_ledger_entries_',   // 总账/简易账分录（此前漏入白名单，换电脑即丢）
  'general_ledger_closed_periods_', // 会计账簿已结账期间
  'ledger_summary_sources_',   // 科目汇总取数来源配置
  'ledger_auto_subjects_',     // 自动记账科目映射
  'ledger_mode_',              // 简易账/会计账模式
  'ledger_period_amounts_',    // 期间发生额
  'other_payables_',           // 其他应付款
  'other_receivables_',        // 其他应收款
  'customer_statements_',      // 客户对账单
  'autoReconSettings_',        // 自动对账设置
  'invoice_apply_settings_',   // 开票申请设置
  'auto_order_bill_sync_',     // 账单明细：余额支付推送单发货后自动同步采购账单
  'shopmgr_',                  // 店铺管理负责人设置（shopmgr_managers_<主账号>）：店铺列表/月末盘点/提现充值可见性过滤须在负责人电脑也生效，此前只存本机导致换电脑即丢
  'bank_reconciliation_',      // 银行对账记录
  'bank_access_log_',          // 银行账户操作记录（记录级真表；跨设备查看）
  'installment_posted_',       // 分期收款入记账标记（跨端须一致，否则重复入账）
  // ==== 业务配置/模版（用户反馈换电脑后模版丢失）====
  'batchAddTemplates_',        // 批量新增产品模版
  'orderQtyTemplates_',        // 订单数量模版
  'billQtyTemplates_',         // 账单数量模版
  'addColorSpecTemplates_',    // 新款研发颜色规格模版
  'order_tags_',               // 订单标签
  'tax_rate_templates_',       // 税率模版
  'productionFeeQty_',         // 生产管理费产量
  'production_schedule_lines_', // 生产排期明细
  'sb_deferred_',              // 排期看板推迟标记
  'market_settings_',          // 商机市场偏好
  'account_groups_',           // 薪资账号分组
  'business_license_',         // 营业执照信息
  'accounting_companies_',     // 营业执照使用的代账公司名单
  'sales_stats_',              // 店铺销售额统计
  'sales_task_status_',        // 销售额统计任务状态
  'platform_labor_pricing_',   // 月末盘点平台人工单价配置
  'month_end_return_',         // 月末退货统计（开发者后台跨账号读取）
  'month_end_ship_',           // 月末出货统计（开发者后台跨账号读取）
  'recharge_record_',          // 充值记录（开发者后台跨账号读取）
  'recharge_finance_manager_', // 充值记录页设置的财务负责人（主账号维度，换电脑/浏览器须一致）
  'withdrawal_task_status_',   // 提现任务状态（发起提现任务后须同步到负责人电脑，否则负责人端全局通知恢复无数据可弹）
  'bound_purchasers_',         // 已绑定采购商（供应商↔采购商协作）
  'independent_purchasers_',   // 独立采购商（跨账号协作）
  'supplier_receipt_inbox_',   // 采购商已付款待登记（采购商支付成功 → 供应商「新增收款」弹窗）
  // ==== 表格列配置（换电脑后列顺序/显隐保持一致）====
  'colWidths_', 'mainTablePageSize_', 'detail_bom_name_fields_', 'billAddColConfig_', 'billDetailColConfig_', 'billFieldOrder_', 'billFieldVisibility_', 'billItemDisplay_',
  'pickListFields_', 'po_view_mode_', 'print_dialog_tpl_', 'bomPrintCols_', 'prBomFieldConfig_', 'returnRegColConfig_',
  'purchbill_debit_subject_', 'recon_feedback_seen_', 'inventoryBanner_',
  'monthEndFieldOrder_', 'monthEndFieldVis_', 'retFieldOrder_', 'retFieldVis_', 'shipFieldOrder_', 'shipFieldVis_',
  'moldFieldOrder_', 'moldFieldVis_', 'customerFieldOrder_', 'customerFieldVisibility_',
  'supplierFieldOrder_', 'supplierFieldVisibility_', 'facFieldOrder_', 'facFieldVis_',
  'facCoopFieldOrder_', 'facCoopFieldVis_', 'ownbrand_fieldorder_', 'ownbrand_fieldvis_',
  'sos_fieldOrder_', 'sos_fieldVis_', 'ws_stockFieldOrder_', 'ws_stockFieldVis_',
  // ==== 仓库统计（备货/急采/配货/工价/分组/奖惩/负责人/导入数据源，键为 ws_*_<账号>）====
  // 此前只存本机，导致其他电脑登录同账号看不到新增数据（与服务端 STRICT_PRIVATE_PREFIXES 成对补入）
  'ws_',
  'salesFieldOrder_', 'salesFieldVisibility_', 'bizLicenseFieldOrder_', 'bizLicenseFieldVisibility_',
  'rechFieldOrder_', 'rechFieldVis_', 'salesOutboundDisplay_', 'chat_quick_company_', 'chat_quick_personal_',
  'picking_reject_reasons_', 'customBanks_', 'prBomManualQty_',
  // 表格列显隐 / 列排序合并标记（列宽 colWidths_ 早已同步，显隐此前只存本机）
  'visible_columns_', 'vc_merged_', 'product_visible_columns_',
  // 供应商/采购商平台的绩效积分数据（CRM 订单、动作配置、积分记录、奖品、兑换）：键形如
  // supplier_analytics_<账号>_crm_orders，账号在倒数第二段，归属由 keyOwner 特判
  'supplier_analytics_', 'purchaser_analytics_',
  // 合作邀约单令牌（cooperation_token_<token>）：合作链接常由对方在自己电脑打开，
  // 令牌列表本身不同步（避免任意登录用户枚举全部邀请），只按 URL 里的 token 精确取用
  'cooperation_token_',
  // 产品 BOM（规格 bom_<货品key>_<账号>，成品公共/颜色层 bom_scope_*_<账号>）——换电脑后 BOM 必须一致
  'bom_',
  // BOM/款式设计图片的云端 URL 绑定表（prodImgUrl_<账号>）：本机图片键 → 图片空间 URL
  'prodImgUrl_',
  // 客户删除墓碑（customer_del_tomb_<账号>）：供应商删除绑定采购商后阻断派生兜底复活，
  // 须跨端同步（服务端恒并集，见 sync.routes MERGE_ALWAYS_PREFIXES），归属严格私有
  'customer_del_tomb_',
];
const SYNC_EXACT = ['registeredUsers', 'subscription_orders', 'storage_orders', 'market_ratings', 'market_trade_orders', 'market_visitor_cart_shares', 'market_mold_listings', 'purchaser_pushed_orders', 'cooperation_applications', 'cooperation_invites', 'recon_records', 'recon_feedback', 'company_renames', 'entity_codes'];
// market_publish_orders 已退役为「商机市场独立库（/api/market/*）的本地只读缓存」，
// 不再参与全局键同步：写入只走 marketApi.writeMarketCache（safeSetItem，不 saveDataset），
// 读取靠 fetchMarketListings 水合，避免旧全局键整键替换/墓碑并集把权威数据覆盖
// 图片块体积大，不参与跨浏览器同步（各浏览器独立）
const EXCLUDE_PREFIXES = ['prodImg_', 'thumb_', 'payShot_', 'mold_img_',
  // 对账管理已迁 /api/reconciliation 记录级真表：旧 recon_db_* / recon_records 退出整库同步，
  // 否则打开对账页会被路由范围带入数十个旧整库键并触发重复拉取。
  'recon_db_', 'recon_records',
  // 仓库统计“导入数据源”已迁移 /api/warehouse/order-labels 记录级真表，本地仅保留镜像缓存
  'ws_orderLabel_',
  // 商品、订单、账单已迁移 /api/bizdata/* 记录级真表；旧整键只作首次迁移来源。
  // 采购账单同步迁 /api/bizdata/purchases/*：供应商不再整桶回推对方账单，只上传自己新增/改动的行。
  // 订单键是页面真实键 pageData_sales_order-manage_（不是 sales-order-manage_），否则页面写入
  // 不会走行级差分而会整桶上传，而读取又已被服务端记录表接管，表现为两端数据对不上。
  'pageData_basic-data_product-list_', 'pageData_sales_order-manage_', 'pageData_customer_bill-detail_',
  'purchaser_bills_',
  // 新款进度四个数据键已迁服务端权威真表 /api/newstyle/*（行级存储），
  // 退出全局键同步；本地 localStorage 同名键仅作统计页同步读的镜像缓存
  'newstyle_progress_', 'newstyle_photo_', 'newstyle_arrival_', 'newstyle_listing_',
  // 供应商菜单/合作握手三键已迁服务端权威真表 /api/cooperation/*（行级存储 + 授权跨租户代写），
  // 退出全局键同步；本地同名键退化为只读镜像，由 cooperationApi 水合/推送
  'purchaser_suppliers_', 'boundPurchasers_', 'cooperation_applications',
  // 客户数据四键已迁服务端权威真表 /api/customer/*（行级存储 + 授权跨租户代写），
  // 退出全局键同步；本地同名键退化为只读镜像，由 customerApi 水合/推送
  'customers_', 'customer_archive_', 'credit_adjustments_', 'customer_pay_summary_'];
// 仅上传不拉取的键前缀（这类键有独立的恢复机制，避免 pullAllDatasets 的宽限期竞态覆盖本地新数据）
// （credit_adjustments_ 已迁 /api/customer/* 权威真表，退出本名单）
const UPLOAD_ONLY_PREFIXES: string[] = [];
// 只增不删的全局列表键（无删除 UI）：允许愈合回传修复服务端缩水，且不会复活已删除记录
const APPEND_ONLY_GLOBAL_KEYS = ['market_trade_orders', 'purchaser_pushed_orders'];
// 带下架语义的全局列表键：并集合并会在查看端复活已删除记录并回传服务器，
// 拉取时改为“服务端不旧于本地则整体替换；本地有更新写入则保留本地但同步服务端墓碑”
// （market_publish_orders 已迁独立库退出此名单；当前无其它下架语义全局键）
const REPLACE_PULL_GLOBAL_KEYS: string[] = [];
// 一次性 salvage 回灌的账单类私有键前缀：这些键曾被跨端镜像整键覆盖擦除，
// 升级后首轮拉取把「本地有、服务端缺失」的行并集回灌服务端（仅一次，避免长期破坏删除语义）
const SALVAGE_UNION_PREFIXES = ['purchaser_bills_', 'pageData_customer_bill-detail_'];
// 服务端「永不缩水」键（与 server/src/routes/sync.routes.ts 的 NEVER_SHRINK_PREFIXES 同构）：
// 这些键的权威副本只增不减，拉取时不得整键覆盖本地——否则「本地新增但尚未上传成功」的行
// 会被服务端旧版本抹掉（报销新增后过一会自动消失的另一半原因）。
const NEVER_SHRINK_PREFIXES = [
  'basic_data_product_recycle_bin_',
  'purchaser_bills_', 'pageData_customer_bill-detail_', 'pageData_sales_order-manage_',
  'accounts_', 'reimbursement_', 'pageData_finance_bank-account_',
  // 营业执照由主账号和多个子账号共同维护；陈旧整表上传不得抹掉其他账号新增的行。
  'business_license_', 'sales_stats_',
  // 店铺列表多人维护；旧页面不得用缩水快照删除其他端新增店铺。
  'shop_info_', 'shop_phone_list_', 'broadband_accounts_', 'month_end_check_', 'month_end_ship_', 'month_end_return_',
  'shop_profit_', 'withdrawal_record_', 'recharge_record_', 'invoice_record_',
  // 财务总账/简易账的关键账务数据同样只允许显式删除，不能被陈旧空快照覆盖。
  'general_ledger_',
  'ledger_summary_sources_', 'ledger_auto_subjects_', 'ledger_period_amounts_',
  'other_payables_', 'other_receivables_', 'daily_bookkeeping_', 'receiving_accounts_',
  'daily_book_categories_', 'daily_book_main_categories_', 'bank_reconciliation_',
  'payment_requests_', 'customerReceipts_', 'supplier_payments_',
  // 其他业务表格/独立页面统一启用防缩水；删除必须由操作点申报 removedIds。
  'inventory_check_', 'inventory_outbound_', 'purchase_receiving_', 'stock_change_log_',
  'sales_outbound_', 'warehouses_', 'hr_', 'newstyle_', 'brandauth_', 'ws_',
  'custom_', 'price_strategy_', 'published_credit_', 'supplier_analytics_', 'purchaser_analytics_',
  'pageData_',
];
// 导出供页面在删除点申报 removedIds（永不缩水键的合法删除必须显式申报，否则被服务端并集复活）
export const isNeverShrinkKey = (key: string): boolean => {
  // 盘点任务状态是对象映射，不是记录数组；不能走行级并集/删除墓碑逻辑。
  if (key.startsWith('month_end_check_task_status_')) return false;
  return NEVER_SHRINK_PREFIXES.some(p => key.startsWith(p));
};

export function isSyncKey(key: string): boolean {
  if (!key || key.endsWith('_ts')) return false;
  if (EXCLUDE_PREFIXES.some(p => key.startsWith(p))) return false;
  return SYNC_EXACT.includes(key) || SYNC_PREFIXES.some(p => key.startsWith(p));
}

/** 判断是否为仅上传不拉取的键（有独立恢复机制，pullAllDatasets 应跳过） */
export function isUploadOnlyKey(key: string): boolean {
  return UPLOAD_ONLY_PREFIXES.some(p => key.startsWith(p));
}

// 租户内需要实时同步的数据集（与服务端 sync.routes 的 TODO_NOTIFY_PREFIXES 成对登记）：
// 店铺管理、待办和充值记录写入后，服务端经 WebSocket 广播 dataset_updated，
// 在线端收到即做一次增量拉取，不再等 30/60 秒轮询。
const TODO_NOTIFY_PREFIXES = [
  'pageData_basic-data_',
  'recharge_record_', 'recharge_finance_manager_', 'month_end_check_', 'month_end_ship_', 'month_end_return_',
  'withdrawal_record_', 'withdrawal_task_status_',
  'shop_info_', 'shop_phone_list_', 'shop_profit_', 'business_license_', 'accounting_companies_',
  'sales_stats_', 'sales_task_status_', 'platform_labor_pricing_', 'invoice_record_',
];

export function isTodoNotifyKey(key: string): boolean {
  return isGenericRecordKey(key) || TODO_NOTIFY_PREFIXES.some(p => key.startsWith(p));
}

/**
 * 权限域键：从服务端拉取落地后必须派发权限事件，让已挂载布局的菜单/门控立即重算。
 * 否则另一个浏览器即使拉到了新权限，也要手动刷新才生效（本地写入不触发跨标签 storage 事件）。
 */
const PERM_SYNC_PREFIXES = [
  'role_permsettings_', 'roles_', 'preset_role_overrides_',
  'accounts_', 'account_groups_', 'user_perm_overrides_',
];
export function isPermSyncKey(key: string): boolean {
  return key === 'registeredUsers' || key.startsWith('dev_') || PERM_SYNC_PREFIXES.some(p => key.startsWith(p));
}

/**
 * 本地是否真的持有数据行：解析后行数为 0（"[]" / "null" / 空串）一律视为空基。
 * 早期以 getItem(key) !== null 判“有数据”，本地存成 "[]" 也算有数据，
 * 于是宽限期内的键永远不再回拉——本地一旦被意外写空就永久锁死在空副本上再也回不来。
 */
export function localDatasetHasRows(rawJson: string | null): boolean {
  if (rawJson === null || rawJson === '') return false;
  // 快速路径：宽限期判定每次轮询会对每个未变更键调用本函数，
  // 旧实现整段 JSON.parse（MB 级数据集 × 几十键）会把主线程卡秒级，
  // 表现为首页指标卡/整页首帧被后台轮询阻塞；数组/对象形态用字符串首尾判定即可等价
  const t = rawJson.trim();
  if (t.startsWith('[')) return t !== '[]';
  if (t === 'null' || t === '""') return false;
  if (t.startsWith('{')) return true;
  try { const parsed = JSON.parse(t); return parsed !== null && parsed !== ''; } catch { return t.length > 0; }
}

/** 当前登录账号的数据归属者（子账号归父账号），与页面 getDataOwner 保持一致 */
function currentOwner(): string {
  // 单一真相源：直接复用 getSessionOwner，避免它与页面 getDataOwner 走不同解析链
  // （旧实现只读 isSubAccount/parentAccount/username，与页面口径存在启动窗口不一致，
  //  会使页面写出的错桶键被本层当成「别人的键」跳过拉取/补传，数据永远同步不上）
  return getSessionOwner();
}

/** key 的 owner 后缀（pageData_module_child_owner / xxx_owner 的最后一段）；全局 key 返回 null */
function keyOwner(key: string): string | null {
  if (key === 'registeredUsers') return null;
  // 合作申请为双方跨租户协作数据：全局共享同步（并集合并），保证供应商/采购商跨浏览器互见申请与审批结果
  if (key === 'cooperation_applications') return null;
  // 对账记录/对账反馈/公司改名记录为双方跨租户协作数据：全局共享同步，保证发起方与接收方跨浏览器互见
  if (key === 'recon_records' || key === 'recon_feedback' || key === 'company_renames') return null;
  // 供应商/客户编码全局登记簿（entity_codes）：编码必须全系统唯一，各端生成时都要看到全网已占用编码，
  // 故按全局键处理（服务端恒并集合并，任何一端的陈旧副本都不会抹掉他人刚登记的编码）
  if (key === 'entity_codes') return null;
  // 分平台对账独立库（recon_db_supplier_<账号> / recon_db_purchaser_<账号>）：跨租户协作数据，全局同步
  if (key.startsWith('recon_db_')) return null;
  // 账号个人三态覆写（user_perm_overrides_<账号>）：与 registeredUsers 内的 permOverrides 同源共享，
  // 子账号浏览器也必须能拉到自己那份（键内后缀是子账号名，按 owner 判定会被 currentOwner=主账号过滤掉），
  // 故按全局键处理；权限覆写本身已在公共注册表里对全网可见，不构成新的泄露面
  if (key.startsWith('user_perm_overrides_')) return null;
  // 单令牌合作邀约：键内是随机令牌，不含账号；供应商凭 URL 中的 token 精确读取
  if (key.startsWith('cooperation_token_')) return null;
  // 供应商/采购商绩效键为 <platform>_analytics_<账号>_<后缀>，账号在倒数第二段
  if (key.startsWith('supplier_analytics_') || key.startsWith('purchaser_analytics_')) {
    return key.split('_')[2] || '';
  }
  // 商机市场相关键为全局共享数据（跨账号可见），返回 null 使所有账号都能同步
  if (key.startsWith('market_')) return null;
  // 跨租户协作键：键内后缀是对方账号（供应商写的已绑定采购商、开发者后台读取的月末统计/充值记录）
  if (key.startsWith('bound_purchasers_') || key.startsWith('independent_purchasers_') ||
    key.startsWith('month_end_return_') || key.startsWith('month_end_ship_') || key.startsWith('recharge_record_')) return null;
  const idx = key.lastIndexOf('_');
  if (idx < 0) return key;
  const suffix = key.slice(idx + 1);
  return key.startsWith('print_template_') ? decodePrintTemplateOwnerSegment(suffix) : suffix;
}

/** 判断是否为全局共享键（跨账号同步，如 registeredUsers、market_*） */
function isGlobalKey(key: string): boolean {
  return keyOwner(key) === null;
}

/** 仅同步当前账号自己的数据集 + 全局键（registeredUsers / market_*），避免拉取他人账号数据造成本地配额溢出/串号 */
export function isSyncKeyForCurrentAccount(key: string): boolean {
  if (key.startsWith('dev_')) return true; // 开发者后台数据（子账号/客户分组/客户权限）为全局数据，跨浏览器同步
  // 基础数据页面的布局可按登录子账号独立保存/跨端同步；旧版主账号共享键仍按 currentOwner 放行。
  if (isOwnPersonalLayoutKey(key)) return true;
  // 本人垫付收款账户库按登录账号独立存储（receiving_accounts_<登录账号>）：
  // 子账号登录时键后缀是子账号名，而 currentOwner 是父账号，需显式放行本账号自己的库
  if (key.startsWith('receiving_accounts_')) {
    return key === `receiving_accounts_${localStorage.getItem('username') || ''}`;
  }
  const owner = keyOwner(key);
  if (owner === null) return true; // 全局 key
  const cur = currentOwner();
  return owner === cur || owner === '' || owner === 'default';
}

/**
 * 单向下发键：本端把数据写进「对方账号」的键（后缀是对方账号）。
 * 必须允许任意登录账号上传/补传，否则换账号后补传队列会把它们当成“别人的数据”永久跳过；
 * 但不能放行拉取（否则会把所有租户的收件箱整份拉到本机，白吃配额）。
 */
const CROSS_TENANT_PUSH_PREFIXES = [
  'supplier_receipt_inbox_',
  // 品牌方 → 代理商的申请进度、授权书镜像与公开凭证；仅向目标账号单向下发，
  // 由对方页面按自己的 key 拉取，避免品牌数据换电脑后一直停留在提交时的旧镜像。
  'brandauth_appmir_', 'brandauth_cert_', 'brandauth_certpub_',
];
export function canUploadKey(key: string): boolean {
  if (key.startsWith('user_perm_overrides_')) {
    const target = key.slice('user_perm_overrides_'.length);
    const me = getSessionUsername();
    const owner = currentOwner();
    if (!target || target === me || target === owner) return true;
    return tenantMembersOf(owner).includes(target);
  }
  if (isSyncKeyForCurrentAccount(key)) return true;
  return CROSS_TENANT_PUSH_PREFIXES.some(p => key.startsWith(p));
}

// ============ 服务器可用性探测（15s 缓存，超时 1.5s）============
let serverState: { ok: boolean; at: number } = { ok: false, at: 0 };
let serverProbeInFlight: Promise<boolean> | null = null;

// ============ 离线告警全局去重 ============
// 网络抖动时商品页/扫尾对账/弹窗取数等多处各自弹「无法连接服务器」，叠成告警墙；
// 全局 10 分钟内至多提示一次（不分文案），保留信息量的同时消除告警轰炸
let lastOfflineWarnAt = 0;
export function shouldWarnOffline(): boolean {
  const now = Date.now();
  if (now - lastOfflineWarnAt < 10 * 60_000) return false;
  lastOfflineWarnAt = now;
  return true;
}
export async function serverAvailable(): Promise<boolean> {
  const now = Date.now();
  if (now - serverState.at < 15000) return serverState.ok;
  if (serverProbeInFlight) return serverProbeInFlight;
  const task = (async () => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000); // 360浏览器等较慢环境给 5s 超时
      const res = await fetch(`${API_BASE}/health`, { signal: ctrl.signal });
      clearTimeout(t);
      serverState = { ok: res.ok, at: Date.now() };
    } catch {
      serverState = { ok: false, at: Date.now() };
    }
    return serverState.ok;
  })().finally(() => {
    if (serverProbeInFlight === task) serverProbeInFlight = null;
  });
  serverProbeInFlight = task;
  return task;
}

async function fetchWithTimeout(url: string, opts: RequestInit = {}, ms = 5000): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ============ 上传（防抖合并，800ms） ============
const pending = new Map<string, { timer: any; value: string; ts: number }>();

// 客户端已知的服务端版本（meta 时间戳）：上传时携带 baseTs 供服务端乐观并发判断
const knownTs = new Map<string, number>();

// 显式删除申报：删除操作在写存储前调用 declareShrink 登记被删行 id，
// 本次上传随 body 携带 removedIds，服务端据此才允许从「永不缩水键」中移除这些行；
// 未申报的缩水（镜像/重建丢行等意外）在服务端被并集保留，物理杜绝误擦除。
// 登记表本体与 declareShrink 实现已下沉到 shrinkRegistry（供自愈类 util 引用而不形成循环依赖），
// 本模块只负责在上传时消费申报，并以同名导出保持既有调用方（页面/util）的引用路径不变。

/** 上传被拒/超时的节流告警：静默失败会让「服务器到底有没有收到」无法区分，
 *  信用额度跨端不更新等事故正是由这类静默造成；status=-1 表示网络/超时未拿到响应 */
const uploadWarnTs = new Map<string, number>();
function warnUploadFailure(key: string, status: number): void {
  const now = Date.now();
  const last = uploadWarnTs.get(key) || 0;
  if (now - last < 60_000) return;
  uploadWarnTs.set(key, now);
  console.warn(`[serverSync] 数据集上传未成功 key=${key} status=${status}`);
}

/** 同步请求鉴权头：登录后写入的 JWT（未登录时为空对象，仅能访问公开键） */
function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  return headers;
}

// 升级平滑：服务端对私有键要求 JWT，升级前已登录的旧会话没有 token，
// 首次同步会 401。此时清掉旧会话并引导重新登录，避免“看着已登录但数据不再同步”的静默失效。
let reauthTriggered = false;
function handleSyncAuthRequired(): void {
  if (reauthTriggered) return;
  let username = '';
  let atLogin = false;
  try {
    username = localStorage.getItem('username') || '';
    atLogin = (window.location.pathname || '').indexOf('/login') === 0;
  } catch { return; }
  if (!username) return;   // 访客：公共页只写 market_* 公开键，无需登录
  if (atLogin) return;     // 已在登录页：交给登录流程本身处理，避免反复跳转
  // 401 只表示「令牌缺失/失效/过期」，此时清掉旧会话并引导重新登录，
  // 避免“看着已登录但数据不再同步”的静默失效（本地数据保留，重新登录后下次写入会重新上传）
  reauthTriggered = true;
  try {
    sessionStorage.setItem('sync_reauth_required', '1');
    // 必须连身份/归属字段一并清除（等同真正登出）：MainLayout 与 index 的会话守卫都以
    // username 作为登录标，只清 token 会留下“看着已登录、同步始终 401 静默失效”的状态；
    // 且重定向与清除同步执行，页面不会在归属缺失下继续读写业务数据
    ['username', 'userRole', 'isViewOnly', 'isSubAccount', 'parentAccount', 'userRoles', 'userCustomPermissions', 'lastActiveTime', 'token']
      .forEach(k => localStorage.removeItem(k));
  } catch { /* ignore */ }
  try { window.location.href = '/login'; } catch { /* ignore */ }
}

/** 空 owner 污染键：owner 后缀键的后缀为空（如 pageData_sales_order-manage_）说明
 * 会话缺失时页面仍在读写存，上传它会把空 owner 副本污染到服务端并反过来
 * 误导后续拉取；此类键一律不上传、不参与拉取 */
const OWNER_FAMILIES = [
  'pageData_', 'customers_', 'customerReceipts_', 'purchaser_suppliers_', 'purchaser_bills_',
  'newstyle_progress_', 'newstyle_photo_', 'newstyle_arrival_', 'newstyle_listing_', 'accounts_',
  'shop_info_', 'shop_phone_list_', 'shop_profit_', 'business_license_', 'accounting_companies_', 'sales_stats_',
  'month_end_check_', 'month_end_ship_', 'month_end_return_', 'withdrawal_record_', 'recharge_finance_manager_',
  'basic_data_product_recycle_bin_',
];
export function isEmptyOwnerKey(key: string): boolean {
  return key.endsWith('_') && OWNER_FAMILIES.some(p => key.startsWith(p));
}

/** 服务端对 registeredUsers 新建行的拒绝清单（用户名不足 8 位/跨租户重名）：
 * 建号方需据此回滚本地行并提示，否则会出现「本地有号、服务端无号」的登不上账号 */
let registeredRejections: { username: string; reason: string }[] = [];
function collectRegisteredRejections(key: string, data: any): void {
  if (key !== 'registeredUsers' || !data || !Array.isArray(data.rejected) || !data.rejected.length) return;
  registeredRejections.push(...data.rejected);
  try { window.dispatchEvent(new CustomEvent('registered-users-rejected', { detail: data.rejected })); } catch { /* ignore */ }
}
export function takeRegisteredUsersRejections(): { username: string; reason: string }[] {
  const out = registeredRejections;
  registeredRejections = [];
  return out;
}

/**
 * 组装一次上传要携带的 removedIds：本次删除申报 + 仍未被服务端确认的持久删除墓碑。
 *
 * 为什么需要墓碑随每次上传重发：一次性申报只活到第一次上传成功，而「服务端仍持有已删行」
 * 是常态——删除 PUT 超时、弱网下走了另一条带旧清单的上传（会把申报白白消费掉）、
 * 或另一端稍后用陈旧副本并集回灌。没有重发机制时这些情况下被删行永久留在服务端，
 * 下次拉取/点查询又落回本地（表现为「删了又复活」）。
 *
 * 安全约定：待上传清单里真实存在的行不得申报删除（先作废其墓碑），否则会把用户刚重建的
 * 同号数据从服务端删掉；非数组/不可解析的内容一律不推定墓碑作废，保持原申报。
 */
function collectUploadRemovals(key: string, json: string, consumed: string[]): string[] {
  let ids = consumed.slice();
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) {
      pruneTombstonesByRows(key, parsed);
      const present = new Set<string>();
      parsed.forEach((r: any) => { const p = rowPrimaryId(r); if (p) present.add(p); rowIdentities(r).forEach((id) => present.add(id)); });
      ids = Array.from(new Set([...ids, ...tombstoneIds(key).filter((id) => !present.has(id))]));
    }
  } catch { /* 非数组内容：不附带墓碑，按原样申报 */ }
  return ids;
}

/**
 * 服务端副本落本地前剪掉本端已删行（含持久墓碑）。
 * 恢复/兜底类通道（本地为空时从服务端拉回）同样不得让已删账户复活：
 * 落回本地后它会被自动持久化整键上传，经服务端并集变成永久存在。
 */
function dropTombstonedJson(key: string, json: string): string {
  if (!isNeverShrinkKey(key)) return json;
  const rm = removedIdSet(key);
  if (rm.size === 0) return json;
  try {
    const rows = JSON.parse(json);
    if (!Array.isArray(rows)) return json;
    const kept = rows.filter((r: any) => { const p = rowPrimaryId(r); return !p || !rm.has(p); });
    return kept.length === rows.length ? json : JSON.stringify(kept);
  } catch { return json; }
}

async function doUploadDetailed(
  key: string,
  json: string,
  ts?: number,
  baseTs?: number,
  removedIdsOverride?: string[],
  allowCrossTenant = false,
): Promise<UploadOutcome> {
  if (isGenericRecordKey(key)) {
    const ok = await flushGenericRecordUploadAsync(key, json);
    return { ok, status: ok ? 200 : -1, permanent: false };
  }
  if (isEmptyOwnerKey(key)) return { ok: false, status: 400, permanent: true };
  if (!allowCrossTenant && !canUploadKey(key)) {
    return {
      ok: false,
      status: 403,
      // 权限覆写可能因注册表尚未同步暂时无法判定租户成员，保留一次后台重试；
      // 其他跨租户键则直接永久拒绝，绝不发网络请求。
      permanent: !key.startsWith('user_perm_overrides_'),
    };
  }
  if (!(await serverAvailable())) return { ok: false, status: -1, permanent: false };
  // 队列补传时使用入队那一刻的申报快照，避免与后续新写入的申报串味
  const consumed = removedIdsOverride || takeRemovedIds(key) || [];
  const removedIds = collectUploadRemovals(key, json, consumed);
  try {
    // 超时 15s：DB 故障期服务端写兜底需先等 MySQL 写超时（约 5s）才落盘返回，5s 默认超时会把兜底成功误判为失败
    const res = await fetchWithTimeout(`${API_BASE}/sync/dataset`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      // 上传数据本身的写入时间戳（而非上传时刻）+ 已知服务端版本 baseTs + 显式删除申报 removedIds
      body: JSON.stringify({ key, json, updatedAt: ts || Date.now(), baseTs: baseTs ?? knownTs.get(key) ?? 0, ...(removedIds && removedIds.length ? { removedIds } : {}) }),
    }, 15000);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && typeof data.newTs === 'number') knownTs.set(key, data.newTs);
      collectRegisteredRejections(key, data);
      return { ok: true, status: res.status, permanent: false };
    }
    // 未确认落库：把本次消费掉的删除申报放回登记表，下次重传仍能合法删除被删行
    if (consumed.length && !removedIdsOverride) declareShrink(key, consumed);
    if (res.status === 401) handleSyncAuthRequired();
    warnUploadFailure(key, res.status);
    return {
      ok: false,
      status: res.status,
      permanent: res.status === 400 || res.status === 401 || res.status === 403,
    };
  } catch {
    serverState = { ok: false, at: Date.now() };
    if (consumed.length && !removedIdsOverride) declareShrink(key, consumed);
    warnUploadFailure(key, -1);
    return { ok: false, status: -1, permanent: false };
  }
}

async function doUpload(key: string, json: string, ts?: number, baseTs?: number, removedIdsOverride?: string[]): Promise<boolean> {
  return (await doUploadDetailed(key, json, ts, baseTs, removedIdsOverride)).ok;
}

const uploadCoordinator = new DatasetUploadCoordinator();
const uploadGate = new UploadConcurrencyGate(2);

function uploadAccountSignature(): string {
  try {
    return `${getSessionOwner()}|${localStorage.getItem('username') || ''}|${localStorage.getItem('token') || ''}`;
  } catch {
    return '';
  }
}

function coordinatedUpload(
  key: string,
  value: string,
  ts: number,
  baseTs?: number,
  removedIdsOverride?: string[],
  allowCrossTenant = false,
): Promise<UploadOutcome> {
  return uploadCoordinator.request(
    key,
    value,
    ts,
    uploadAccountSignature(),
    (latest, latestTs) => uploadGate.run(
      () => doUploadDetailed(key, latest, latestTs, baseTs, removedIdsOverride, allowCrossTenant),
    ),
  );
}

/** 把一次写入登记进持久化待上传队列（同键只保留最新一份） */
function enqueueUpload(key: string, value: string, ts: number): void {
  try {
    queuePut({ key, value, ts, removedIds: peekRemovedIds(key), attempt: 0, nextAt: 0 });
  } catch { /* 队列写不进不影响主流程 */ }
}

let flushingQueue = false;
/**
 * 补传队列：把 IndexedDB 里等待中的保存逐条推到服务端。
 * 断网期间的保存、页面被关掉前未及上传的保存都由这里补上；失败按指数退避排队重试。
 */
export async function flushUploadQueue(force = false): Promise<number> {
  if (flushingQueue) return 0;
  flushingQueue = true;
  let done = 0;
  try {
    const items = await queueAll();
    if (items.length === 0) return 0;
    if (!(await serverAvailable())) return 0;
    const now = Date.now();
    for (const it of items) {
      if (!isSyncKey(it.key)) { queueDelete(it.key, it.ts); continue; }
      // 换账号后队列里可能残留上一个账号的键：跳过但保留，等该账号登录后再补传，
      // 避免把别人的数据写进当前账号（单向下发键除外：它们本来就要写进对方账号）
      if (!canUploadKey(it.key)) continue;
      if (!force && it.nextAt > now) continue;
      const outcome = await coordinatedUpload(it.key, it.value, it.ts, knownTs.get(it.key) ?? 0, it.removedIds);
      if (outcome.ok) {
        queueDelete(it.key, it.ts);
        done++;
      } else if (outcome.permanent) {
        // 403/400 等权限或协议错误不会因等待而恢复；删除队列项，避免每次联网继续轰炸服务端。
        queueDelete(it.key, it.ts);
      } else {
        const attempt = (it.attempt || 0) + 1;
        const delay = Math.min(60000, 2000 * Math.pow(2, Math.min(attempt, 5)));
        queuePut({ ...it, attempt, nextAt: Date.now() + delay });
      }
    }
  } finally {
    flushingQueue = false;
  }
  return done;
}

let queueRetryInstalled = false;
/** 安装自动补传：联网恢复、切回前台、每 30 秒各尝试一次（队列为空时开销可忽略） */
export function installUploadQueueRetry(): void {
  if (queueRetryInstalled) return;
  queueRetryInstalled = true;
  const kick = () => { void flushUploadQueue(); };
  try { window.addEventListener('online', kick); } catch { /* ignore */ }
  try {
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') kick(); });
  } catch { /* ignore */ }
  try { setInterval(kick, 30000); } catch { /* ignore */ }
  try { setTimeout(kick, 4000); } catch { /* ignore */ }
  // 页面即将隐藏/卸载（刷新、关标签、切后台）：抢在最后时刻做一次强制补传（忽略退避时间）。
  // 来不及送达也不丢：队列条目只在拿到服务端 ack 后删除，下次打开页面/联网恢复会继续送。
  const flushOnHide = () => { void flushUploadQueue(true); };
  try { window.addEventListener('pagehide', flushOnHide); } catch { /* ignore */ }
  try {
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnHide(); });
  } catch { /* ignore */ }
  // 启动自愈：本地副本被异常覆盖/清空时，用上传队列中尚未成功提交的旧值回灌（见 salvageLocalFromUploadQueue）
  try { setTimeout(() => { if (localStorage.getItem('username')) void salvageLocalFromUploadQueue(); }, 1500); } catch { /* ignore */ }
}

/** 从上传队列 salvage 本地数据：队列里保留着每次写入那一刻的完整 JSON（上传失败会一直留存），
 * 当本地副本为空且比队列条目旧时（典型：被服务端陈旧/空副本回灌擦除后），用队列值恢复本地，
 * 并在下次上传成功时回到服务端。幂等：恢复后 localTs === 条目 ts，后续启动自动跳过。 */
export async function salvageLocalFromUploadQueue(): Promise<number> {
  let n = 0;
  // 清理空 owner 污染键：会话缺失期间页面读写存留下的尾下划线键（如 pageData_sales_order-manage_），
  // 不删会在后续 owner 解析异常时被误读为「数据为空」
  try {
    const bad: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && isEmptyOwnerKey(k)) bad.push(k);
    }
    bad.forEach(k => {
      try { localStorage.removeItem(k); } catch { /* ignore */ }
      try { localStorage.removeItem(`${k}_ts`); } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
  try {
    const items = await queueAll();
    for (const it of items) {
      if (!it || !it.key || typeof it.value !== 'string') continue;
      if (isEmptyOwnerKey(it.key) || !isSyncKey(it.key)) continue;
      if (!localDatasetHasRows(it.value)) continue;
      let localHas = false;
      try { localHas = localDatasetHasRows(localStorage.getItem(it.key)); } catch { localHas = false; }
      if (localHas) continue; // 本地仍有行：不干预
      const localTs = await localTimestamp(it.key);
      if (localTs >= (Number(it.ts) || 0)) continue;
      // 队列快照可能早于一次删除（用户把最后几行都删空后本地为空基）：
      // 已申报删除/已下墓碑的行不得从队列回灌本地，否则刷新后又被恢复
      let salvageValue = it.value;
      try {
        if (isNeverShrinkKey(it.key)) {
          const rm = removedIdSet(it.key);
          if (rm.size > 0) {
            const rows = JSON.parse(it.value);
            if (Array.isArray(rows)) {
              const keep = rows.filter((r: any) => { const id = (r && (r.key || r.id)) ? String(r.key || r.id) : ''; return !id || !rm.has(id); });
              if (keep.length !== rows.length) salvageValue = JSON.stringify(keep);
            }
          }
        }
      } catch { /* 解析失败保持原值 */ }
      const raw = getOriginalSetItem();
      raw(it.key, salvageValue);
      raw(`${it.key}_ts`, String(it.ts));
      try { saveDataset(it.key, salvageValue); } catch { /* ignore */ }
      n++;
      console.warn('[sync] salvage：已从上传队列恢复本地数据集', it.key);
    }
    if (n > 0) {
      try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return n;
}

/** 写入钩子回调：业务 key 变更后调度上传，并刷新本地 _ts 时间戳 */
export function scheduleDatasetUpload(key: string, value: string): void {
  if (isGenericRecordKey(key)) {
    scheduleGenericRecordUpload(key, value);
    return;
  }
  if (isBusinessRecordKey(key)) {
    scheduleBusinessRecordUpload(key, value);
    return;
  }
  if (!isSyncKey(key) || isEmptyOwnerKey(key)) return;
  // 记录本地写入时间戳，供启动拉取时新旧比对（原生写入，不触发钩子递归）
  const ts = Date.now();
  const baseTs = knownTs.get(key) ?? 0;
  try { getOriginalSetItem()(`${key}_ts`, String(ts)); } catch { /* ignore */ }
  // 先落持久化队列：即使随后离线/刷新/关页面，这条写入也会在下次联网时自动补传
  enqueueUpload(key, value, ts);
  const exist = pending.get(key);
  if (exist) {
    exist.value = value;
    exist.ts = ts;
    clearTimeout(exist.timer);
    exist.timer = setTimeout(() => {
      pending.delete(key);
      void coordinatedUpload(key, exist.value, exist.ts, baseTs).then(outcome => {
        if (outcome.ok || outcome.permanent) queueDelete(key, exist.ts);
      });
    }, 800);
  } else {
    const entry = { value, ts, timer: null as any };
    entry.timer = setTimeout(() => {
      pending.delete(key);
      void coordinatedUpload(key, entry.value, entry.ts, baseTs).then(outcome => {
        if (outcome.ok || outcome.permanent) queueDelete(key, entry.ts);
      });
    }, 800);
    pending.set(key, entry);
  }
}

/** 立即上传（注册等关键操作后调用） */
export function flushDatasetUpload(key: string, value: string): void {
  if (isGenericRecordKey(key)) {
    void flushGenericRecordUploadAsync(key, value);
    return;
  }
  if (isBusinessRecordKey(key)) {
    flushBusinessRecordUpload(key, value);
    return;
  }
  if (!isSyncKey(key) || isEmptyOwnerKey(key)) return;
  const e = pending.get(key);
  if (e) { clearTimeout(e.timer); pending.delete(key); }
  const ts = Date.now();
  enqueueUpload(key, value, ts);
  void coordinatedUpload(key, value, ts).then(outcome => {
    if (outcome.ok || outcome.permanent) queueDelete(key, ts);
  });
}

/** 立即上传并等待完成（关键数据保存后确保服务端已落库） */
export async function flushDatasetUploadAsync(key: string, value: string): Promise<boolean> {
  if (isGenericRecordKey(key)) return flushGenericRecordUploadAsync(key, value);
  if (isBusinessRecordKey(key)) return flushBusinessRecordUploadAsync(key, value);
  if (!isSyncKey(key) || isEmptyOwnerKey(key)) return false;
  const e = pending.get(key);
  if (e) { clearTimeout(e.timer); pending.delete(key); }
  // 先入队：离线/超时也保证这次保存在下次联网时自动补传，不再“返回 false 就等于丢数据”
  const uploadTs = Date.now();
  enqueueUpload(key, value, uploadTs);
  const outcome = await coordinatedUpload(key, value, uploadTs, knownTs.get(key) ?? 0);
  if (outcome.ok || outcome.permanent) queueDelete(key, uploadTs);
  return outcome.ok;
}

/** 从服务端恢复指定 key 的数据到 localStorage（当本地数据丢失时调用） */
export async function ensureDatasetFromServer(key: string): Promise<boolean> {
  if (isBusinessRecordKey(key)) {
    try {
      const snapshot = await hydrateBusinessRecord(key, true);
      return snapshot.list.length > 0;
    } catch {
      return false;
    }
  }
  if (isGenericRecordKey(key)) {
    try {
      const snapshot = await hydrateGenericRecord(key, true);
      return snapshot.list.length > 0;
    } catch {
      return false;
    }
  }
  if (!isSyncKey(key)) { console.log('[ensureDataset] not sync key:', key); return false; }
  // 先检查 localStorage 是否真的有数据
  try {
    const existing = localStorage.getItem(key);
    console.log('[ensureDataset] key=', key, 'existing=', existing ? existing.substring(0, 100) : existing);
    if (existing && existing !== '[]' && existing !== '""' && existing !== 'null') return false; // 本地有数据，无需恢复
  } catch { /* ignore */ }
  const available = await serverAvailable();
  console.log('[ensureDataset] serverAvailable=', available);
  if (!available) return false;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/sync/dataset?key=${encodeURIComponent(key)}`, { headers: authHeaders() }, 8000);
    console.log('[ensureDataset] fetch status=', res.status);
    if (!res.ok) return false;
    const data = await res.json();
    console.log('[ensureDataset] server data=', data && data.json ? data.json.substring(0, 100) : data);
    if (data && typeof data.json === 'string' && data.json !== '[]' && data.json !== '""') {
      // 尊重本端删除墓碑：服务端仍挂着已删行时不得把它落回本地再整键上传复活
      const restoreJson = dropTombstonedJson(key, data.json);
      if (restoreJson === '[]' || restoreJson === '""') return false;
      // 使用 safeSetItem（配额溢出时自动紧急清理重试），而非裸 setItem 避免 QuotaExceededError
      safeSetItem(key, restoreJson);
      safeSetItem(`${key}_ts`, String(data.updatedAt || Date.now()));
      saveDataset(key, restoreJson);
      console.log('[ensureDataset] restored successfully');
      return true;
    }
    return false;
  } catch (e) {
    console.error('[ensureDataset] error:', e);
    return false;
  }
}

/** 从服务端拉取指定 key 的数据并与本地合并（取并集，按 key/id 去重），返回合并后的 JSON 字符串
 * 用于关键数据的挂载时同步：无论本地是否有数据，都确保服务端数据不丢失 */
export async function mergeDatasetFromServer(key: string): Promise<string | null> {
  if (!isSyncKey(key)) return null;
  if (!(await serverAvailable())) return null;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/sync/dataset?key=${encodeURIComponent(key)}`, { headers: authHeaders() }, 8000);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.json !== 'string') return null;
    let serverData: any[] = [];
    try { serverData = JSON.parse(data.json); } catch { serverData = []; }
    if (!Array.isArray(serverData)) return null;
    // 读取本地数据
    let localData: any[] = [];
    try { localData = JSON.parse(localStorage.getItem(key) || '[]'); } catch { localData = []; }
    if (!Array.isArray(localData)) localData = [];
    // 并集合并：服务端优先 + 保留本地服务端没有的记录
    const idOf = (r: any) => (r && (r.key || r.id || r.applicationId)) ? String(r.key || r.id || r.applicationId) : null;
    const sIds = new Set(serverData.map(idOf));
    const onlyLocal = localData.filter((r: any) => idOf(r) !== null && !sIds.has(idOf(r)));
    const merged = [...serverData, ...onlyLocal];
    const mergedJson = JSON.stringify(merged);
    // 写回 localStorage：先紧急清理配额再用 safeSetItem，确保小体积关键数据能写入
    emergencyFreeSpace(key);
    const wrote = safeSetItem(key, mergedJson);
    safeSetItem(`${key}_ts`, String(data.updatedAt || Date.now()));
    saveDataset(key, mergedJson);
    console.log('[mergeDataset] key=', key, 'server=', serverData.length, 'local=', localData.length, 'merged=', merged.length, 'wrote=', wrote);
    // 即使 localStorage 写入失败也返回合并数据，保证当次会话显示正确
    return mergedJson;
  } catch (e) {
    console.error('[mergeDataset] error:', e);
    return null;
  }
}

// ============ 拉取 ============
/** 登记「本端这份数据是基于服务端哪一版得到的」：后续 PUT 才能走整键替换而不是并集合并。
 * 仅供采纳服务端副本的通道使用（如商品清单对账）：不采纳服务端数据却误报 baseTs，
 * 会让一份陈旧本地副本整键替掉服务端较新的行。 */
export function noteServerVersion(key: string, ts: number): void {
  if (!key || !(Number(ts) > 0)) return;
  knownTs.set(key, Number(ts));
}

const datasetFetchInFlight = new Map<string, Promise<{ json: string; updatedAt: number } | null>>();

export function fetchServerDataset(key: string, timeoutMs = 5000): Promise<{ json: string; updatedAt: number } | null> {
  if (isBusinessRecordKey(key)) {
    const recordTask = (async () => {
      try {
        const snapshot = await hydrateBusinessRecord(key, true);
        return { json: JSON.stringify(snapshot.list), updatedAt: snapshot.updatedAt };
      } catch {
        return null;
      }
    })();
    return recordTask;
  }
  if (isGenericRecordKey(key)) return fetchGenericRecordDataset(key);
  const existing = datasetFetchInFlight.get(key);
  if (existing) return existing;
  const task = (async () => {
    if (!(await serverAvailable())) return null;
    try {
      const res = await fetchWithTimeout(`${API_BASE}/sync/dataset?key=${encodeURIComponent(key)}`, { headers: authHeaders() }, timeoutMs);
      if (res.status === 401) { handleSyncAuthRequired(); return null; }
      if (!res.ok) return null;
      const data = await res.json();
      // 跨端删除收敛：服务端删除账本随 GET 下发 removedIds，本端同步写持久墓碑——
      // 否则未执行删除的端会把「他端已删行」当本地独有新增行并回服务端复活
      if (data && typeof data.json === 'string' && isNeverShrinkKey(key) && Array.isArray(data.removedIds) && data.removedIds.length) {
        try { recordTombstones(key, data.removedIds.map((x: any) => String(x)).filter(Boolean)); } catch { /* ignore */ }
      }
      return data && typeof data.json === 'string' ? { json: data.json, updatedAt: Number(data.updatedAt) || 0 } : null;
    } catch {
      return null;
    }
  })().finally(() => {
    if (datasetFetchInFlight.get(key) === task) datasetFetchInFlight.delete(key);
  });
  datasetFetchInFlight.set(key, task);
  return task;
}

/** 拉服务端数据集清单（key→updatedAt，已按读权限过滤）：供墓碑/错桶等探针提前跳过
 *  「不存在或无权读」的键，避免盲探刷 404/403 控制台噪声；失败返回空清单（探针本轮跳过） */
async function fetchSyncMeta(): Promise<Record<string, number>> {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/sync/meta`, { headers: authHeaders() }, 5000);
    if (res.status === 401) { handleSyncAuthRequired(); return {}; }
    if (!res.ok) return {};
    return (await res.json()) || {};
  } catch {
    return {};
  }
}

/**
 * 跨租户键安全追加（防擦除不变量）：
 * 先取服务端现有内容，与本地、待追加行按 id 做并集（服务端行优先保留、仅补缺失行），
 * 再整键落本地并上传。杜绝「本端浏览器不持有对方私有键→基为空数组→整键覆盖上传擦除对方全部历史数据」。
 * 任何需要写入「非本账号私有键」的场景都必须走本函数，禁止直接 read-local→push→saveDataset。
 */
export async function appendRowsToRemoteKey(key: string, rows: any[], idOf: (r: any) => string | null): Promise<boolean> {
  try {
    let server: any[] = [];
    const rec = await fetchServerDataset(key);
    if (rec && rec.json) { try { const a = JSON.parse(rec.json); if (Array.isArray(a)) server = a; } catch { /* ignore */ } }
    let local: any[] = [];
    try { const a = JSON.parse(localStorage.getItem(key) || '[]'); if (Array.isArray(a)) local = a; } catch { /* ignore */ }
    const merged: any[] = [...server];
    const seen = new Set<string>();
    server.forEach((r: any) => { const id = idOf(r); if (id) seen.add(id); });
    local.forEach((r: any) => { const id = idOf(r); if (!id || seen.has(id)) return; seen.add(id); merged.push(r); });
    let added = 0;
    (rows || []).forEach((r: any) => { const id = idOf(r); if (!id || seen.has(id)) return; seen.add(id); merged.push(r); added++; });
    const json = JSON.stringify(merged);
    const raw = getOriginalSetItem();
    raw(key, json);
    raw(`${key}_ts`, String(Date.now()));
    saveDataset(key, json);
    return added > 0;
  } catch { return false; }
}

/**
 * 跨租户键上传：强制以 baseTs=0 提交，让服务端走「客户端已过期 → 记录级并集」分支，
 * 而不是客户端自认为最新时的整键替换。用于双方都会改写的共享键（如待登记收件箱），
 * 避免两端同时写入时一方的整键快照冲掉另一方刚追加的行。
 * 调用方必须已完成「先拉服务端 → 并集 → 打墓碑」再调用本函数。
 */
export async function uploadWithUnionMerge(key: string, json: string): Promise<boolean> {
  if (!isSyncKey(key)) return false;
  const e = pending.get(key);
  if (e) { clearTimeout(e.timer); pending.delete(key); }
  const ts = Date.now();
  enqueueUpload(key, json, ts);   // 离线/超时也能在下次联网时补传
  try {
    const outcome = await coordinatedUpload(key, json, ts, 0, undefined, true);
    if (outcome.ok || outcome.permanent) queueDelete(key, ts);
    return outcome.ok;
  } catch { return false; }
}

async function localTimestamp(key: string): Promise<number> {
  let ts = 0;
  try {
    ts = Number(localStorage.getItem(`${key}_ts`) || 0) || 0;
    if (!ts && localStorage.getItem(key)) ts = 1;
  } catch { /* ignore */ }
  try {
    const idb = await loadDataset(key);
    if (idb && idb.updatedAt > ts) ts = idb.updatedAt;
  } catch { /* ignore */ }
  return ts;
}

/** 合并服务器账号到本地（并集，本地优先），返回合并后的列表 */
function mergeRegisteredUsers(serverJson: string): any[] | null {
  try {
    const serverUsers = JSON.parse(serverJson);
    if (!Array.isArray(serverUsers)) return null;
    const local: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    // 服务端已按“本人/合作方完整、其他租户仅目录”的规则投影。
    // 对本机旧版本曾缓存过的敏感字段，服务端未下发即视为无权查看并主动清除，
    // 防止升级后旧 localStorage 副本继续保留全网手机号、税号、银行账户和权限明细。
    const SERVER_AUTHORITATIVE_FIELDS = [
      'password', 'passwordHash', 'contactPerson', 'displayName', 'phone', 'email',
      'province', 'city', 'district', 'addressDetail', 'businessAddress', 'legalPerson',
      'taxpayerCode', 'creditCode', 'unifiedSocialCreditCode', 'accountName', 'bankAccountNo',
      'bankName', 'branchName', 'payBankInfo', 'payQrImage', 'wechatQr', 'orderPrefix',
      'trialEndDate', 'authorizedUntil', 'needsPasswordChange', 'isSubAccount', 'parentAccount',
      'roles', 'customPermissions', 'permOverrides', 'groupPermissions', 'status', 'accountStatus',
      'group', '_createTs', '_permTs',
    ] as const;
    let changed = false;
    let permsChanged = false;
    serverUsers.forEach((su: any) => {
      if (!su || !su.username) return;
      const lu = local.find((u: any) => u.username === su.username);
      if (!lu) { local.push(su); changed = true; return; }
      for (const field of SERVER_AUTHORITATIVE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(su, field)) {
          const before = JSON.stringify(lu[field]);
          const after = JSON.stringify(su[field]);
          if (before !== after) {
            lu[field] = su[field];
            changed = true;
            if (field !== 'password' && field !== 'phone') permsChanged = true;
          }
        } else if (Object.prototype.hasOwnProperty.call(lu, field)) {
          delete lu[field];
          changed = true;
          permsChanged = true;
        }
      }
    });
    if (changed) {
      const raw = getOriginalSetItem();
      const json = JSON.stringify(local);
      raw('registeredUsers', json);
      raw('registeredUsers_ts', String(Date.now()));
      saveDataset('registeredUsers', json);
      // 不回传：本次改动只是把服务端内容合并进本地，本地没有服务端不知道的新信息；
      // 回传反而会让一份尚未拉到全量账号的副本去推进版本号（子账号建号已由写入钩子直接上传）
    }
    // 权限字段落地后同标签页派发 perm-changed：已挂载布局的菜单/门控立即按新权限重算
    if (permsChanged) {
      try { window.dispatchEvent(new Event('perm-changed')); } catch { /* ignore */ }
    }
    reconcileSessionIdentity();
    return local;
  } catch {
    return null;
  }
}

/**
 * 删除墓碑剪枝：注册表拉取是「只增不改」的行级合并，服务端删掉的账号行永远无法
 * 经 pull 从本地消失——陈旧副本一经上传又会把它 union 回服务端（表现为账号管理里
 * 删了，负责人设置下拉/其他浏览器仍能看到）。服务端在申报删除时记入墓碑
 * sys_deleted_users={username:删除时刻}，这里拉取墓碑并剪掉本地命中且 _createTs
 * 不晚于删除时刻的行（同名重建 _createTs 晚于删除时刻的放行），返回剪掉的条数。
 */
export async function pruneTombstonedUsers(meta?: Record<string, number> | null): Promise<number> {
  try {
    // meta 清单（服务端按读权限过滤）里没有墓碑键 = 账本尚未创建，跳过探测，
    // 避免每轮拉取都打一条 404 控制台噪声
    if (meta && !('sys_deleted_users' in meta)) return 0;
    const rec = await fetchServerDataset('sys_deleted_users');
    if (!rec || !rec.json) return 0;
    let ledger: Record<string, number> = {};
    try {
      const parsed = JSON.parse(rec.json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ledger = parsed;
    } catch { return 0; }
    if (Object.keys(ledger).length === 0) return 0;
    const local: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    if (!Array.isArray(local) || local.length === 0) return 0;
    const kept = local.filter((u: any) => {
      const name = u && u.username ? String(u.username) : '';
      if (!name || !(name in ledger)) return true;
      return (Number(u._createTs) || 0) > (Number(ledger[name]) || 0);
    });
    if (kept.length === local.length) return 0;
    const raw = getOriginalSetItem();
    const json = JSON.stringify(kept);
    raw('registeredUsers', json);
    raw('registeredUsers_ts', String(Date.now()));
    saveDataset('registeredUsers', json);
    // 剪枝后同标签页派发权限事件：已挂载页面的成员下拉/菜单门控立即重算；
    // 不回传：本地剪掉的行服务端墓碑已覆盖，后续任何副本上传都会被服务端过滤
    try { window.dispatchEvent(new Event('perm-changed')); } catch { /* ignore */ }
    return local.length - kept.length;
  } catch {
    return 0;
  }
}

/**
 * 会话身份与注册表行对齐（身份污染自愈）。
 * 登录时写入的 localStorage isSubAccount/parentAccount 是当时快照；注册表行被修复
 * （主账号被陈旧副本误标为子账号后由服务端/本地恢复）后，若不同步这两个字段，
 * resolvePerm 仍走子账号角色层，主账号菜单继续塌缩。
 * 同时对污染行做本地就地修复：被标为 sub 但父账号悬空（指向不存在的账号）且被其他行
 * 当作父账号引用 → 恢复为主账号并回传服务端（服务端身份守卫认可该修复通道）。
 */
export function reconcileSessionIdentity(): boolean {
  try {
    const username = localStorage.getItem('username') || '';
    if (!username) return false;
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const row = users.find((u: any) => u && u.username === username);
    if (!row) return false;
    let rowIsSub = row.isSubAccount === true;
    let rowParent = String(row.parentAccount || '');
    if (rowIsSub) {
      const names = new Set(users.map((u: any) => String((u && u.username) || '')));
      const referenced = users.some((u: any) => u && u.parentAccount && String(u.parentAccount) === username);
      if ((!rowParent || !names.has(rowParent)) && referenced) {
        row.isSubAccount = false;
        row.parentAccount = '';
        rowIsSub = false;
        rowParent = '';
        const json = JSON.stringify(users);
        localStorage.setItem('registeredUsers', json);
        saveDataset('registeredUsers', json);
      }
    }
    const sesIsSub = localStorage.getItem('isSubAccount') === 'true';
    const sesParent = String(localStorage.getItem('parentAccount') || '');
    if (rowIsSub === sesIsSub && rowParent === sesParent) return false;
    localStorage.setItem('isSubAccount', rowIsSub ? 'true' : 'false');
    localStorage.setItem('parentAccount', rowParent);
    try { window.dispatchEvent(new Event('perm-changed')); } catch { /* ignore */ }
    return true;
  } catch { return false; }
}

/**
 * 启动时拉取（服务端为唯一数据源）：
 * 1. 从服务端获取所有数据集元信息
 * 2. 服务端有的 → 如果比本地新则覆盖本地
 * 3. 本地有但服务端没有的 → 自动上传（首次迁移 localStorage 数据到数据库）
 * 4. 拉取完成后派发 sync-data-updated 事件通知已挂载页面刷新
 */
/* 查询按键统一契约：先同步按本地存储重载（reload 由调用方提供），再异步拉取服务端最新后二次重载，
 * 保证「点击查询」立即看到本机与他端新增/修改的数据，无需手动刷新浏览器 */
export const reloadAfterPull = (reload: () => void, forceKeys: string[] = []): Promise<number> => {
  try { reload(); } catch { /* ignore */ }
  const pull = forceKeys.length > 0
    ? pullDatasetsForKeys(forceKeys, { force: true })
    : pullDatasetsForPath(typeof window !== 'undefined' ? window.location.pathname : '/');
  return pull
    .then(applied => {
      try { reload(); } catch { /* ignore */ }
      return applied;
    })
    .catch(() => 0);
};

let syncMaintenanceScheduled = false;
/** 错桶修复键家族：子账号被当成主账号时写进个人桶的数据，主账号端不拉取这些键，
 * 必须显式回源服务端错桶键归并（本地错桶由 mergeStrandedTenantDataset 处理） */
const STRANDED_REPAIR_FAMILIES = [
  'pageData_sales_order-manage_', 'pageData_customer_bill-detail_', 'sales_outbound_',
  'reimbursement_', 'reimbursement_payments_',
  'shop_info_', 'shop_phone_list_', 'shop_profit_', 'business_license_', 'accounting_companies_',
  'sales_stats_', 'month_end_check_', 'month_end_ship_', 'month_end_return_',
  'withdrawal_record_',
  // 授权品牌记录/台账按企业主账号共享：旧会话曾把子账号新增写进子账号自己的桶，
  // 主账号不会拉取这些键，必须纳入错桶归并，否则表现为“子账号新增后主账号时有时无”。
  'brandauth_records_', 'brandauth_auth_brandledger_', 'brandauth_own_',
];
let strandedRepairRunning = false;

/**
 * 错桶归并（每会话一次，延后于首帧）：把本企业成员名下的错桶数据并回主桶。
 * - 本地错桶：本浏览器曾把子账号当主账号写下的键，mergeStrandedTenantDataset 处理；
 * - 服务端错桶：其他设备浏览器写下的键（主账号端从不拉取），显式 fetch 后把主桶缺失的行补入，
 *   再申报删除+上传空数组排空来源键（不排空会被永不缩水并集复活）。
 * 幂等：来源键排空后后续会话 fetch 到空数组自动跳过。
 *
 * 成员判定只用服务端权威注册表（authoritativeTenantMembers）：本机的 registeredUsers
 * 可能是陈旧/被污染副本，据它判成员会把别家公司的桶当自家错桶并走——既污染本租户桶，
 * 又排空对方桶（已发生过的真实事故：两家公司的订单被归并到同一家名下）。
 * 拿不到服务端注册表时直接跳过本轮归并（归并只是收敛体验，不是正确性前提）。
 */
export async function repairStrandedOwnerBuckets(meta?: Record<string, number> | null): Promise<number> {
  if (strandedRepairRunning) return 0;
  strandedRepairRunning = true;
  try {
    const owner = getSessionOwner();
    if (!owner) return 0;
    const authMembers = await authoritativeTenantMembers(owner);
    if (!authMembers) return 0;
    const members = authMembers.filter(m => m !== owner);
    if (members.length === 0) return 0;
    // 凭 meta 清单跳过「不存在或本账号无权读」的成员桶：旧实现逐键盲探，
    // 每轮拉取刷出一串 404/403 控制台噪声（服务端鉴权拒绝本就是他桶私有的正确行为）
    const metaMap = meta || (await fetchSyncMeta());
    const deps = {
      safeSetItem: (k: string, v: string) => { try { getOriginalSetItem()(k, v); } catch { /* ignore */ } },
      declareShrink,
      flush: flushDatasetUpload,
    };
    const idOf = (r: any): string => (r && (r.key || r.id)) ? String(r.key || r.id) : '';
    let moved = 0;
    for (const family of STRANDED_REPAIR_FAMILIES) {
      const canonical = `${family}${owner}`;
      // 本地错桶（本浏览器历史会话写下）
      try { if (mergeStrandedTenantDataset(canonical, family, deps)) moved++; } catch { /* ignore */ }
      // 服务端错桶（其他设备写下）：主账号端不拉取这些键，必须显式回源
      for (const m of members) {
        const srcKey = `${family}${m}`;
        if (!(srcKey in metaMap)) continue;
        try {
          const rec = await fetchServerDataset(srcKey);
          if (!rec || !rec.json) continue;
          let stranded: any[] = [];
          try { stranded = JSON.parse(rec.json); } catch { stranded = []; }
          if (!Array.isArray(stranded) || stranded.length === 0) continue;
          let local: any[] = [];
          try { local = JSON.parse(localStorage.getItem(canonical) || '[]'); } catch { local = []; }
          if (!Array.isArray(local)) local = [];
          const localIds = new Set(local.map(idOf).filter(Boolean));
          const added = stranded.filter(r => { const id = idOf(r); return !!id && !localIds.has(id); });
          const srcIds = stranded.map(idOf).filter(Boolean);
          if (added.length > 0) {
            const merged = JSON.stringify([...local, ...added]);
            deps.safeSetItem(canonical, merged);
            try { getOriginalSetItem()(`${canonical}_ts`, String(Date.now())); } catch { /* ignore */ }
            try { saveDataset(canonical, merged); } catch { /* ignore */ }
            flushDatasetUpload(canonical, merged);
            moved++;
            console.warn('[sync] 错桶归并：服务端子账号桶已并入主桶', srcKey, '→', canonical, `补入 ${added.length} 行`);
          }
          if (srcIds.length > 0) {
            // 排空来源键：先申报删除再上传空数组，否则永不缩水并集会把行复活回错桶
            declareShrink(srcKey, srcIds);
            deps.safeSetItem(srcKey, '[]');
            flushDatasetUpload(srcKey, '[]');
          }
        } catch { /* 单键失败不影响其余 */ }
      }
      // 订单桶自愈：完全重复行去重 + 编号撞号重编号（每会话一次，幂等）。
      // 重复行来自历史会话 owner 翻转/多次落地的 concat；撞号来自主账号本地视图
      // 缺失子账号订单时取号重启（MC 号是查找回写主键，必须唯一）
      if (family === 'pageData_sales_order-manage_') {
        try {
          let cur: any[] = [];
          try { cur = JSON.parse(localStorage.getItem(canonical) || '[]'); } catch { cur = []; }
          if (Array.isArray(cur) && cur.length > 0) {
            const rep = repairOrderBucket(cur);
            if (rep.removedKeys.length > 0 || rep.renumbered.length > 0) {
              const json = JSON.stringify(rep.rows);
              deps.safeSetItem(canonical, json);
              try { getOriginalSetItem()(`${canonical}_ts`, String(Date.now())); } catch { /* ignore */ }
              try { saveDataset(canonical, json); } catch { /* ignore */ }
              // 重复行删除必须申报，否则服务端永不缩水并集会把它们复活
              if (rep.removedKeys.length > 0) declareShrink(canonical, rep.removedKeys);
              flushDatasetUpload(canonical, json);
              rep.renumbered.forEach(x => console.warn('[sync] 订单编号撞号已重编号', x.from, '→', x.to));
              moved++;
            }
          }
        } catch { /* ignore */ }
      }
    }
    if (moved > 0) {
      try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
    }
    return moved;
  } finally {
    strandedRepairRunning = false;
  }
}
/** 存量迁移/自愈四段：均幂等，改为每会话仅跑一次且延后 3s（首帧之后）。
 * 旧实现随每次 pull（含 60s 轮询与启动闸门）同步扫描本地存储，
 * 与宽限期判定叠加会把主线程卡秒级，拖慢首页指标卡与整页首帧。 */
function scheduleSyncMaintenance(): void {
  if (syncMaintenanceScheduled) return;
  syncMaintenanceScheduled = true;
  setTimeout(() => {
    // 对账记录旧全局键 → 分平台独立库的存量迁移（幂等，墓碑优先）
    try { migrateLegacyReconRecords(); } catch { /* ignore */ }
    // 合作存量数据修复：采购商侧供应商名称统一为已认证公司全称
    try { repairPurchaserSupplierNames(); } catch { /* ignore */ }
    // 合作方公司名称/信息同步：改名链改写 + 账号名快照修正 + 关联账号信息刷新
    try { repairCounterpartyNames(); } catch { /* ignore */ }
    // 对账完成联动自愈：终态账单断言回写供应商明细行 + pending 记录任一侧终态即打墓碑（对抗并集合并复活）
    try { healReconTerminalLinks(); } catch { /* ignore */ }
    // 错桶归并：子账号被当成主账号时写进个人桶的订单/账单等，并回企业主桶（幂等）
    void repairStrandedOwnerBuckets().catch(() => { /* ignore */ });
  }, 3000);
}

export interface PullDatasetOptions {
  keyFilter?: (key: string) => boolean;
  maintenance?: boolean;
  runRepairs?: boolean;
  uploadMissing?: boolean;
  /** 手动刷新时忽略 5 秒宽限期，强制向服务端确认指定范围内的最新版本。 */
  force?: boolean;
}

// 全局串行化同步任务：启动、路由、权限和 WebSocket 触发的拉取不再并发抢 6 条浏览器连接，
// 后到的任务等待前一个完成后按最新 meta 版本跳过已同步键。
let pullExecutionChain: Promise<void> = Promise.resolve();
function runPullExclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = pullExecutionChain.catch(() => undefined).then(task);
  pullExecutionChain = run.then(() => undefined, () => undefined);
  return run;
}

export function pullAllDatasets(options: PullDatasetOptions = {}): Promise<number> {
  return runPullExclusive(() => pullAllDatasetsCore(options));
}

async function pullAllDatasetsCore(options: PullDatasetOptions = {}): Promise<number> {
  if (options.maintenance !== false) scheduleSyncMaintenance();
  if (!(await serverAvailable())) return 0;
  let meta: Record<string, number> = {};
  try {
    const res = await fetchWithTimeout(`${API_BASE}/sync/meta`, { headers: authHeaders() }, 5000);
    if (res.status === 401) { handleSyncAuthRequired(); return 0; }
    if (!res.ok) return 0;
    meta = (await res.json()) || {};
  } catch {
    return 0;
  }
  // 记录服务端各数据集版本，供后续上传作 baseTs（乐观并发）
  for (const k of Object.keys(meta)) knownTs.set(k, Number(meta[k]) || 0);
  let applied = 0;
  // 本轮是否落地了注册表：隶属关系变化后错桶归并必须以新注册表重跑（+3s 维护跑可能早于本次拉取）
  let registryPulled = false;

  // 第一步：从服务端拉取较新数据覆盖本地（仅限当前账号自己的数据集，避免拉取他人账号数据）
  // 安全策略：仅当服务端数据比本地新超过 5 秒时才覆盖，避免时钟偏差导致本地新数据被服务端旧数据覆盖
  // 全局共享键（market_* 等）跳过宽限期，始终拉取并与本地合并（并集），确保跨账号数据实时可见
  const GRACE_PERIOD_MS = 5000;
  // 权限域键拉取前快照：落地后对比，有变化就派发权限事件（子账号/开发者权限跨浏览器即时生效）
  const permSnapBefore = new Map<string, string | null>();
  for (const key of Object.keys(meta)) {
    if (!isPermSyncKey(key)) continue;
    try { permSnapBefore.set(key, localStorage.getItem(key)); } catch { /* ignore */ }
  }
  // —— 阶段0：批量读本地版本（单次 IndexedDB 事务）并逐键判定是否需要拉取 ——
  // 旧实现每键 await localTimestamp（各一次独立 IndexedDB 事务），数百键在主线程串行空转秒级；
  // 批量后版本读取成本降为一次事务
  const pullKeys = Object.keys(meta).filter(k => (
    isSyncKey(k)
    && isSyncKeyForCurrentAccount(k)
    && !isEmptyOwnerKey(k)
    && !isUploadOnlyKey(k)
    && (!options.keyFilter || options.keyFilter(k))
  ));
  const localTsMap = new Map<string, number>();
  {
    const baseTs = new Map<string, number>();
    for (const key of pullKeys) {
      let t = 0;
      try {
        t = Number(localStorage.getItem(`${key}_ts`)) || 0;
        if (!t && localStorage.getItem(key) !== null) t = 1;
      } catch { /* ignore */ }
      baseTs.set(key, t);
    }
    let idbTs: Map<string, number> = new Map();
    try { idbTs = await loadDatasetsUpdatedAt(pullKeys); } catch { /* ignore */ }
    for (const key of pullKeys) localTsMap.set(key, Math.max(baseTs.get(key) || 0, idbTs.get(key) || 0));
  }
  const fetchList: { key: string; serverTs: number; localTs: number; global: boolean }[] = [];
  for (const key of pullKeys) {
    const serverTs = Number(meta[key]) || 0;
    const localTs = localTsMap.get(key) || 0;
    const global = isGlobalKey(key);
    // 私有键保留宽限期保护；全局键改为按 meta 版本比对：
    // 版本未变且本地非空基 ⇒ 内容必然等于上次合并结果，直接跳过拉取。
    // 旧实现全局键每轮无条件整键拉取：market_publish_orders(1.5MB)+registeredUsers(584KB)
    // 每次刷新/每 60s 轮询都重传一遍并在主线程 parse，是刷新与轮询卡顿的最大浪费
    if (!options.force && serverTs <= localTs + (global ? 0 : GRACE_PERIOD_MS)) {
      let hasLocalData = false;
      try {
        // 「有数据」以解析后的行数为准：本地存成 "[]" / 非数组同样视为空基，必须继续回拉服务端全量副本
        hasLocalData = localDatasetHasRows(localStorage.getItem(key));
      } catch { /* ignore */ }
      if (hasLocalData) continue;
    }
    fetchList.push({ key, serverTs, localTs, global });
  }
  // —— 阶段1：变更键并行拉取（并发 3） ——
  // 生产 Nginx 可能仍走 HTTP/1.1；并发过高会占满浏览器同域连接，导致懒加载页面 JS
  // 迟迟排队而永久显示“页面加载中”。业务数据稍后完成可以接受，路由代码必须优先。
  const recs = new Map<string, { json: string; updatedAt: number } | null>();
  const pullConcurrency = 3;
  for (let i = 0; i < fetchList.length; i += pullConcurrency) {
    const batch = fetchList.slice(i, i + pullConcurrency);
    await Promise.all(batch.map(async (it) => {
      try { recs.set(it.key, await fetchServerDataset(it.key)); } catch { recs.set(it.key, null); }
    }));
  }
  // —— 阶段2：按原语义串行落地（写入/合并顺序与旧实现完全一致） ——
  for (const item of fetchList) {
    const key = item.key;
    const serverTs = item.serverTs;
    const localTs = item.localTs;
    const global = item.global;
    try {
      const rec = recs.get(key) || null;
      if (!rec || !rec.json) continue;
      if (key === 'registeredUsers') {
        mergeRegisteredUsers(rec.json);
        registryPulled = true;
        // 未变化也对齐版本：下一轮凭 meta ts 直接跳过（否则每轮重拉 584KB）
        try {
          const cur = Number(localStorage.getItem('registeredUsers_ts')) || 0;
          getOriginalSetItem()('registeredUsers_ts', String(Math.max(cur, rec.updatedAt)));
        } catch { /* ignore */ }
        applied++;
        continue;
      }
      // 本地缓存写不进（配额满）时不能中断后续 saveDataset：
      // 大表已迁移成「IndexedDB 主存 + localStorage 尽力缓存」，本地缓存写失败不影响落库与跨端
      const raw = ((k: string, v: string) => { try { getOriginalSetItem()(k, v); } catch { /* ignore */ } }) as (k: string, v: string) => void;
      if (global) {
        //  raw 相同快速路径：服务端重存但内容未变时跳过 MB 级 parse/合并，仅对齐版本
        let sameRaw = false;
        try { sameRaw = localStorage.getItem(key) === rec.json; } catch { /* ignore */ }
        if (sameRaw) {
          raw(`${key}_ts`, String(rec.updatedAt));
          continue;
        }
        // 下架语义键：并集会让查看端复活已删除记录并经 saveDataset 回传服务器，
        // 服务端版本不旧于本地时直接用服务端整体替换；本地有未上传的新写入时保留本地，
        // 但同步服务端的下架墓碑，避免本地随后上传把已下架卡片复活
        if (REPLACE_PULL_GLOBAL_KEYS.includes(key)) {
          if (serverTs >= localTs) {
            let sameContent = false;
            try { sameContent = localStorage.getItem(key) === rec.json; } catch { /* ignore */ }
            if (!sameContent) { raw(key, rec.json); applied++; }
            raw(`${key}_ts`, String(rec.updatedAt));
          } else {
            let localData: any[] = [];
            try { localData = JSON.parse(localStorage.getItem(key) || '[]'); } catch { localData = []; }
            let serverData: any[] = [];
            try { serverData = JSON.parse(rec.json); } catch { serverData = []; }
            if (Array.isArray(localData) && Array.isArray(serverData)) {
              const idOfR = (r: any) => (r && (r.key || r.id)) ? String(r.key || r.id) : null;
              const tomb = new Map<string, any>();
              serverData.forEach((r: any) => { const id = idOfR(r); if (id && r && r.delisted === true) tomb.set(id, r); });
              let changed = false;
              const mergedLocal = localData.map((r: any) => {
                const id = idOfR(r);
                const t = id ? tomb.get(id) : null;
                if (t && r.delisted !== true) { changed = true; return { ...r, delisted: true, delistedAt: t.delistedAt }; }
                return r;
              });
              const lIds = new Set(localData.map(idOfR));
              serverData.forEach((r: any) => { const id = idOfR(r); if (r && r.delisted === true && id && !lIds.has(id)) { mergedLocal.push(r); changed = true; } });
              if (changed) { raw(key, JSON.stringify(mergedLocal)); applied++; }
            }
          }
          continue;
        }
        // 全局键：与本地数据做并集合并（按 key/id 去重），服务端数据优先
        let localData: any[] = [];
        try { localData = JSON.parse(localStorage.getItem(key) || '[]'); } catch { localData = []; }
        let serverData: any[] = [];
        try { serverData = JSON.parse(rec.json); } catch { serverData = []; }
        if (Array.isArray(localData) && Array.isArray(serverData)) {
          const idOf = (r: any) => (r && (r.key || r.id || r.applicationId)) ? String(r.key || r.id || r.applicationId) : null;
          // 本地墓碑优先：本地已下架/完成但服务端仍是存活版本的记录，不得被服务端旧版复活
          const localById = new Map<string, any>();
          localData.forEach((r: any) => { const id = idOf(r); if (id && r && r.delisted === true) localById.set(id, r); });
          const serverFixed = serverData.map((r: any) => {
            const id = idOf(r);
            const lt = id ? localById.get(id) : null;
            if (lt && r && r.delisted !== true) return { ...r, delisted: true, delistedAt: lt.delistedAt };
            return r;
          });
          const sIds = new Set(serverFixed.map(idOf));
          const onlyLocal = localData.filter((r: any) => !sIds.has(idOf(r)));
          const merged = JSON.stringify([...serverFixed, ...onlyLocal]);
          let sameContent = false;
          try { sameContent = localStorage.getItem(key) === merged; } catch { /* ignore */ }
          if (!sameContent) {
            raw(key, merged);
            raw(`${key}_ts`, String(rec.updatedAt));
            saveDataset(key, merged);
            applied++;
          } else {
            raw(`${key}_ts`, String(rec.updatedAt));
          }
          // 愈合上传：本地持有服务端缺失的记录时，将并集回传服务端（无论本地是否刚被更新），
          // 使任何仍保留历史数据的浏览器能自动修复被意外缩水的服务端数据集；仅限只增不删键
          if (onlyLocal.length > 0 && APPEND_ONLY_GLOBAL_KEYS.includes(key)) {
            void doUpload(key, merged, Date.now()).catch(() => { /* ignore */ });
          }
        } else if (serverTs > localTs) {
          // 非数组全局键（如 recon_feedback 对象映射）：无法并集合并，服务端较新时整体覆盖
          raw(key, rec.json);
          raw(`${key}_ts`, String(rec.updatedAt));
          saveDataset(key, rec.json);
          applied++;
        }
        continue;
      }
      // 私有键：内容相同则仅对齐时间戳，避免无意义的覆盖/事件派发（防止反复重载重置页面筛选）
      let sameContent = false;
      try { sameContent = localStorage.getItem(key) === rec.json; } catch { /* ignore */ }
      if (sameContent) {
        raw(`${key}_ts`, String(rec.updatedAt));
        continue;
      }
      // 永不缩水键：服务端权威副本只增不减，这里改为行级并集——服务端行优先，本地独有的行
      // （尚未上传成功的新增）原样保留并立即回传服务端愈合。已申报删除的行服务端已移除、
      // 本地也不再持有，因此不会被复活。
      if (isNeverShrinkKey(key)) {
        let localRows: any[] = [];
        let serverRows: any[] = [];
        try { localRows = JSON.parse(localStorage.getItem(key) || '[]'); } catch { localRows = []; }
        try { serverRows = JSON.parse(rec.json); } catch { serverRows = []; }
        // LS 缓存可能陈旧（大表跳过缓存只写 IndexedDB）：并集的本地行集取 LS/主存
        // 较新者，否则仅存在于主存的本地新行会被当成不存在，后续服务端副本落地
        // 整键覆盖时连同 IndexedDB 一起被销毁（新增记录反复横跳直至永久丢失）
        try {
          let lsTsN = 0;
          try {
            lsTsN = Number(localStorage.getItem(`${key}_ts`) || 0) || 0;
            if (!lsTsN && localStorage.getItem(key) !== null) lsTsN = 1;
          } catch { /* ignore */ }
          const idbFresh = await loadDataset(key);
          if (idbFresh && typeof idbFresh.json === 'string' && idbFresh.updatedAt > lsTsN) {
            const idbRows = JSON.parse(idbFresh.json);
            if (Array.isArray(idbRows) && idbRows.length > 0) localRows = idbRows;
          }
        } catch { /* ignore */ }
        if (Array.isArray(localRows) && Array.isArray(serverRows)) {
          const idOfR = (r: any) => (r && (r.key || r.id)) ? String(r.key || r.id) : null;
          // 删除防回流：已申报删除的行（含刷新后仍然存活的持久删除墓碑）不得随服务端副本
          // 落回本地，也不得当成「本地独有行」并回服务端——否则「删除上传失败/离线删除/
          // 他端陈旧副本并集」会让下一次拉取（含点击查询）把已删账户直接复活
          const rmSet = removedIdSet(key);
          // 本地副本（LS/主存）里残留的已删行就地清掉：修复上线前落盘的幽灵行不会被
          // 后续任何读取入口过滤，直接读 LS 回写整表的页面（提现记录页改余额等）会把它
          // 连同一表上传，经服务端并集重新变成永久存在（删除又失效）
          if (rmSet.size > 0 && Array.isArray(localRows) && localRows.some((r: any) => { const id = idOfR(r); return !!id && rmSet.has(id); })) {
            const cleanJson = JSON.stringify(localRows.filter((r: any) => { const id = idOfR(r); return !id || !rmSet.has(id); }));
            raw(key, cleanJson);
            saveDataset(key, cleanJson);
            localRows = JSON.parse(cleanJson);
          }
          const kept = rmSet.size > 0
            ? serverRows.filter((r: any) => { const id = idOfR(r); return !(id && rmSet.has(id)); })
            : serverRows;
          if (kept.length !== serverRows.length) {
            const kIds = new Set(kept.map(idOfR));
            const onlyLocalKept = localRows.filter((r: any) => { const id = idOfR(r); return !!id && !kIds.has(id) && !rmSet.has(id); });
            const keptJson = JSON.stringify([...kept, ...onlyLocalKept]);
            raw(key, keptJson);
            raw(`${key}_ts`, String(rec.updatedAt));
            saveDataset(key, keptJson);
            // 服务端仍持有这些已删行：随本次上传携带墓碑申报把它清掉，
            // 否则其他端下次拉取依旧会拿到幽灵行（上传携 removedIds，服务端才允许从永不缩水键删行）
            void doUpload(key, keptJson, Date.now()).catch(() => false);
            applied++;
            continue;
          }
          const sIds = new Set(serverRows.map(idOfR));
          const onlyLocal = localRows.filter((r: any) => { const id = idOfR(r); return !!id && !sIds.has(id) && !rmSet.has(id); });
          if (onlyLocal.length > 0) {
            const merged = JSON.stringify([...serverRows, ...onlyLocal]);
            raw(key, merged);
            raw(`${key}_ts`, String(rec.updatedAt));
            saveDataset(key, merged);
            void doUpload(key, merged, Date.now()).catch(() => false);
            applied++;
            continue;
          }
        }
      }
      // 一次性 salvage 回灌：账单类私有键曾被跨端镜像整键覆盖擦除；升级后首轮拉取把
      // 「本地有、服务端缺失」的行并集回灌服务端（仅一次，避免长期破坏删除语义），尽可能找回历史账单
      if (SALVAGE_UNION_PREFIXES.some(pfx => key.indexOf(pfx) === 0)) {
        const salvageFlag = `salvage_billunion_v1_${key}`;
        if (!localStorage.getItem(salvageFlag)) {
          try {
            localStorage.setItem(salvageFlag, String(Date.now()));
            let localData: any[] = [];
            try { localData = JSON.parse(localStorage.getItem(key) || '[]'); } catch { localData = []; }
            let serverData: any[] = [];
            try { serverData = JSON.parse(rec.json || '[]'); } catch { serverData = []; }
            if (Array.isArray(localData) && Array.isArray(serverData)) {
              const idOfS = (r: any) => (r && (r.key || r.id)) ? String(r.key || r.id) : null;
              const sIds = new Set(serverData.map(idOfS));
              const onlyLocal = localData.filter((r: any) => { const id = idOfS(r); return !!id && !sIds.has(id); });
              if (onlyLocal.length > 0) {
                const mergedSalvage = JSON.stringify([...serverData, ...onlyLocal]);
                raw(key, mergedSalvage);
                raw(`${key}_ts`, String(rec.updatedAt));
                void doUpload(key, mergedSalvage, Date.now()).catch(() => { /* ignore */ });
                applied++;
                continue;
              }
            }
          } catch { /* ignore */ }
        }
      }
      // 大表已迁移为 IndexedDB 主存（localStorage 只做尽力缓存）：本地缓存为空但 IndexedDB 副本
      // 比服务端新时，不得用旧的服务端副本回灌覆盖——改为把本地最新副本上传
      let lsCached = '';
      try { lsCached = localStorage.getItem(key) || ''; } catch { /* ignore */ }
      if (!lsCached) {
        const idbLocal = await loadDataset(key);
        if (idbLocal && typeof idbLocal.json === 'string' && idbLocal.updatedAt > serverTs) {
          void doUpload(key, idbLocal.json, idbLocal.updatedAt).catch(() => false);
          continue;
        }
      }
      // 异常兑底：服务端副本为空而本地（缓存或 IndexedDB）有行时拒绝覆盖，
      // 防止一份空/异常副本经 pull 擦除各端好数据（历史事故：空 owner 副本、磁盘故障期陈旧副本）
      let serverHasRows = true;
      try { serverHasRows = localDatasetHasRows(rec.json); } catch { serverHasRows = true; }
      if (!serverHasRows) {
        let localJson: string | null = localDatasetHasRows(lsCached) ? lsCached : null;
        if (!localJson) {
          try {
            const idb = await loadDataset(key);
            if (idb && typeof idb.json === 'string' && localDatasetHasRows(idb.json)) localJson = idb.json;
          } catch { /* ignore */ }
        }
        if (localJson) {
          console.warn('[sync] 拒绝用服务端空副本覆盖本地数据', key);
          void doUpload(key, localJson, Date.now()).catch(() => false);
          continue;
        }
      }
      raw(key, rec.json);
      raw(`${key}_ts`, String(rec.updatedAt));
      saveDataset(key, rec.json);
      applied++;
    } catch { /* ignore */ }
  }

  // 权限域键内容发生变化 → 派发权限事件：其他浏览器/在线页面无需刷新即可重算菜单与门控
  let permPulled = false;
  permSnapBefore.forEach((before, key) => {
    try { if (localStorage.getItem(key) !== before) permPulled = true; } catch { /* ignore */ }
  });
  if (permPulled) {
    try { window.dispatchEvent(new Event('perm-changed')); } catch { /* ignore */ }
    try { window.dispatchEvent(new Event('dev-perms-changed')); } catch { /* ignore */ }
  }

  // 注册表本轮更新（如服务端刚完成隶属串联）→ 立即以新隶属跑一次错桶归并：
  // 会话启动 +3s 的维护跑可能早于本次拉取完成、只看到旧隶属而错过收敛窗口
  if (registryPulled && options.runRepairs !== false) {
    void repairStrandedOwnerBuckets(meta).catch(() => { /* ignore */ });
  }

  // 拉取完成后再次闭环对账：服务端拉下的镜像若与本地其他镜像状态分叉，立即对齐
  if (options.runRepairs !== false) {
    try { reconcileCooperationPairs(); } catch { /* ignore */ }
  }

  // 拉取后再执行名称/对账终态自愈：服务端旧快照刚覆盖本地，必须立即回写最新公司名与
  // 墓碑回写断言，否则「打开显示新名、点击查询后回到旧名」且供应商侧收不到对账结果
  let postFixed = 0;
  if (options.runRepairs !== false) {
    try { repairPurchaserSupplierNames(); } catch { /* ignore */ }
    try { postFixed += repairCounterpartyNames().length; } catch { /* ignore */ }
    try { if (healReconTerminalLinks()) postFixed++; } catch { /* ignore */ }
  }
  // 删除墓碑剪枝：mergeRegisteredUsers 只增不减，本地陈旧副本里的已删账号行
  // 必须凭服务端墓碑剪掉，否则负责人下拉等成员候选仍能看到它，下次上传还会复活它
  if (registryPulled || options.runRepairs !== false) {
    try { postFixed += await pruneTombstonedUsers(meta); } catch { /* ignore */ }
  }
  if (postFixed > 0) applied++;

  // 第二步：本地有但服务端没有的数据集 → 自动上传（首次迁移，仅限当前账号）
  if (options.uploadMissing !== false) {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !isSyncKey(key) || key.endsWith('_ts')) continue;
        if (!isSyncKeyForCurrentAccount(key)) continue;
        if (options.keyFilter && !options.keyFilter(key)) continue;
        if (meta[key]) continue; // 服务端已有，跳过
        const json = localStorage.getItem(key);
        if (!json || json === '[]' || json === '""') continue;
        // 携带本地数据的真实写入时间戳，避免旧数据以“最新”时间戳覆盖服务端
        let localTs = 0;
        try { localTs = Number(localStorage.getItem(`${key}_ts`) || 0) || 0; } catch { /* ignore */ }
        await doUpload(key, json, localTs || Date.now());
      }
    } catch { /* 首次迁移失败不影响启动 */ }
  }

  // 第二步补充：主存已迁移到 IndexedDB 的大表（localStorage 里可能已无缓存）也要补上传，
  // 否则升级前存在本机、又不再编辑的清单永远同步不到其他电脑
  if (options.uploadMissing !== false) {
    try {
      const idbKeys = await listDatasetKeys();
      for (const key of idbKeys) {
        if (!key || !isSyncKey(key) || key.endsWith('_ts')) continue;
        if (!isSyncKeyForCurrentAccount(key)) continue;
        if (options.keyFilter && !options.keyFilter(key)) continue;
        if (meta[key]) continue; // 服务端已有，跳过
        const idb = await loadDataset(key);
        if (!idb || !idb.json || idb.json === '[]' || idb.json === '""') continue;
        await doUpload(key, idb.json, idb.updatedAt || Date.now());
      }
    } catch { /* ignore */ }
  }

  if (applied > 0) {
    // 通知已挂载页面重新读取本地存储，实现多浏览器在线时自动刷新
    try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
  }
  return applied;
}

let bootstrapPullInFlight: Promise<number> | null = null;
const routePullInFlight = new Map<string, Promise<number>>();
const keySetPullInFlight = new Map<string, Promise<number>>();

/** 启动必需数据：账号、权限、菜单、通知和少量计费状态。 */
export function pullBootstrapDatasets(): Promise<number> {
  if (bootstrapPullInFlight) return bootstrapPullInFlight;
  const identity = { username: getSessionUsername(), owner: getSessionOwner() };
  const task = pullAllDatasets({
    keyFilter: key => isBootstrapSyncKey(key, identity),
    maintenance: false,
    runRepairs: false,
    uploadMissing: false,
  }).finally(() => {
    if (bootstrapPullInFlight === task) bootstrapPullInFlight = null;
  });
  bootstrapPullInFlight = task;
  return task;
}

/** 当前页面需要的数据：在页面已经显示后后台执行。 */
export function pullDatasetsForPath(path: string): Promise<number> {
  const scopePath = String(path || '/').split('?')[0].split('#')[0];
  const existing = routePullInFlight.get(scopePath);
  if (existing) return existing;
  const identity = { username: getSessionUsername(), owner: getSessionOwner() };
  const task = pullAllDatasets({
    keyFilter: key => isKeyInPathScope(key, scopePath, identity),
    // 每会话延时跑一次存量迁移/错桶归并（内部有幂等开关），否则错桶修复永远不会被触发
    maintenance: true,
    runRepairs: false,
    uploadMissing: false,
  }).finally(() => {
    if (routePullInFlight.get(scopePath) === task) routePullInFlight.delete(scopePath);
  });
  routePullInFlight.set(scopePath, task);
  return task;
}

/** 精确拉取少量键，供 WebSocket 待办/权限通知使用，避免每来一个消息就全站同步。 */
export function pullDatasetsForKeys(keys: string[], options: { force?: boolean } = {}): Promise<number> {
  const wanted = new Set(keys.filter(Boolean));
  if (wanted.size === 0) return Promise.resolve(0);
  const signature = `${options.force ? 'force' : 'normal'}\u0001${Array.from(wanted).sort().join('\u0000')}`;
  const existing = keySetPullInFlight.get(signature);
  if (existing) return existing;
  const task = pullAllDatasets({
    keyFilter: key => wanted.has(key),
    maintenance: false,
    runRepairs: false,
    uploadMissing: false,
    force: options.force === true,
  }).finally(() => {
    if (keySetPullInFlight.get(signature) === task) keySetPullInFlight.delete(signature);
  });
  keySetPullInFlight.set(signature, task);
  return task;
}

/** 服务端副本是否比本地新（meta 时间戳比对）：供页面做「失效回源」判定。
 * 借鉴成熟 ERP（Odoo 服务端唯一真源 + 缓存失效、ERPNext 保存后重取）模式：
 * 仅当服务端版本确实更新时才强制拉取，避免用服务端旧副本覆盖本地尚未上传的写入。 */
export async function serverDatasetNewerThanLocal(key: string): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/sync/meta`, { headers: authHeaders() }, 5000);
    if (!res.ok) return false;
    const meta = (await res.json()) || {};
    const serverTs = Number(meta[key]) || 0;
    if (!serverTs) return false;
    let localTs = 0;
    try { localTs = Number(localStorage.getItem(`${key}_ts`) || 0) || 0; } catch { /* ignore */ }
    return serverTs > localTs;
  } catch {
    return false;
  }
}

/**
 * 权限增量拉取（轻量）：只拉权限域数据集，落地后派发权限事件。
 * 服务端在权限类数据集写入成功后经 WebSocket 广播 dataset_updated，
 * 在线端（其他浏览器里的主账号/子账号）收到后调用本函数，
 * 即可在 1 秒级把角色、独立权限、个人覆写、分组权限、开发者白名单全部刷新到本地。
 */
export function pullPermDatasets(): Promise<number> {
  return runPullExclusive(() => pullPermDatasetsCore());
}

async function pullPermDatasetsCore(): Promise<number> {
  if (!(await serverAvailable())) return 0;
  // 增量拉取只看与本账号权限相关的键：
  // dev_ 下还有大量开发者后台数据（客户名单/跟进/日志等），全拉一遍代价过大，
  // 且当前用户的菜单只取决于 dev_customer_perms_<自己> / dev_customer_deny_<自己>。
  let me = '';
  try { me = localStorage.getItem('username') || ''; } catch { /* ignore */ }
  const isMyPermKey = (key: string): boolean => {
    if (!isPermSyncKey(key)) return false;
    if (key.startsWith('dev_customer_perms_') || key.startsWith('dev_customer_deny_')) {
      return !!me && key.endsWith(`_${me}`);
    }
    if (key.startsWith('dev_')) return false;
    return true;
  };
  let meta: Record<string, number> = {};
  try {
    const res = await fetchWithTimeout(`${API_BASE}/sync/meta`, { headers: authHeaders() }, 5000);
    if (res.status === 401) { handleSyncAuthRequired(); return 0; }
    if (!res.ok) return 0;
    meta = (await res.json()) || {};
  } catch {
    return 0;
  }
  let applied = 0;
  // 先剪掉命中删除墓碑的陈旧行，再跑增量合并（否则 mergeRegisteredUsers 只增不减，
  // 已删账号永远留在本地下拉里）；传入 meta 避免账本未创建时每轮打 404
  try { applied += await pruneTombstonedUsers(meta); } catch { /* ignore */ }
  for (const key of Object.keys(meta)) {
    if (!isMyPermKey(key)) continue;
    if (!isSyncKey(key) || !isSyncKeyForCurrentAccount(key)) continue;
    try {
      const serverTs = Number(meta[key]) || 0;
      const rec = await fetchServerDataset(key);
      if (!rec || !rec.json) continue;
      if (key === 'registeredUsers') {
        // 内部按 _permTs 采纳较新权限，并自行派发 perm-changed
        if (mergeRegisteredUsers(rec.json)) applied++;
        continue;
      }
      // 本地时间戳不旧于服务端则跳过（避免无意义的覆盖读写）
      const localTs = await localTimestamp(key);
      if (serverTs <= localTs) continue;
      const raw = getOriginalSetItem();
      raw(key, rec.json);
      raw(`${key}_ts`, String(rec.updatedAt || serverTs));
      saveDataset(key, rec.json);
      knownTs.set(key, serverTs);
      applied++;
    } catch { /* ignore */ }
  }
  if (applied > 0) {
    // 菜单/按钮门控一律走 resolvePerm 实时解析，派发事件即可让已挂载布局立刻重算
    try { window.dispatchEvent(new Event('perm-changed')); } catch { /* ignore */ }
    try { window.dispatchEvent(new Event('dev-perms-changed')); } catch { /* ignore */ }
  }
  return applied;
}
