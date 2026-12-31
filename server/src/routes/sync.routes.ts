/**
 * 数据同步路由（双驱动版：DB_DRIVER=sqlite|mysql）
 * 所有业务数据经统一数据访问层 store（SQLite 文件库 或 独立 MySQL 服务器）
 * 不同浏览器登录同一账号 → 读写同一个数据库 → 天然数据同步
 */
import express, { Router, Request, Response } from 'express';
import { store, STORE_DRIVER } from '../database/store';
import { notifyPrintClients } from '../ws/print-ws';
import {
  applyUsageDeltaForWrite, getCompanyUsageBytes, getAllUsageBytesByCompany, recomputeUsage, getDatasetJson,
  resolveCompanyRoot,
} from '../services/storageUsage';
import {
  attachSyncUser, currentSyncUser, requireSyncAuth, isKeyAllowed, filterMetaForUser, keyOwnerOf,
  sanitizeRegisteredUsersJson, projectRegisteredUsersForReader, hashRegisteredUsersJson, hashPassword, mergeRegisteredUsersJson,
  filterRegisteredUsersCreations, guardRegisteredUsersWrite, sanitizeNewRegisteredUserRows, tenantFamilySuffix, isEmptyOwnerFamilyKey, mergeRowsUnionJson, SyncUser,
  filterResurrectedUsersJson, applyDeletedUsersLedger, DELETED_USERS_LEDGER_KEY, foreignRemovableIds, isPublicKey,
} from '../middleware/syncGuard';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import { isPrintNotificationEnabledForType } from '../services/printNotificationPreferences';
import { isReimbursementNotificationKey, notifyReimbursementChanges } from '../services/printReimbursementNotifications';
import { requireDev, requireExactSelfOrDev, requireTenantManagerOrDev, validatePasswordPolicy, verifyStoredPassword, auditAuth } from './auth.routes';
import { bumpTokenVersion, bumpChangedRegisteredUsers } from '../services/authVersions';
import { refreshTenantIdentities } from '../services/tenantIdentity';
import { businessDateDash } from '../utils/businessDate';
import { companyIndex, rootOfAccount, hasHandshake, hasCooperationRelation } from './cooperation.routes';
import {
  ensureBusinessRecordsMigrated,
  parseLegacyBusinessDatasetKey,
  readBusinessRecordsForLegacyKey,
  businessRecordVersion,
} from '../services/business-records';
import {
  canonicalGenericTarget,
  isCrossTenantGenericRecordKey,
  isGenericRecordKey,
  readGenericRecordsAsLegacy,
  replaceGenericRecordsFromLegacy,
} from '../services/generic-sync';
import {
  datasetRevocationViolation,
  isRevocationActor,
  isRevocationGuardedKey,
} from '../services/revokeGuard';

const router = Router();
router.use(express.json({ limit: '20mb' })); // P2 任务16：普通 API 请求体 20m，与全局解析器及 Nginx client_max_body_size 一致（原 60mb 已废）
// 解析令牌（有则挂 req.user，无也放行；是否允许访问由各键的公开/归属规则决定）
router.use(attachSyncUser);

/** 统一的键访问拒绝响应：未登录 401，已登录但越权 403 */
const denyLogAt = new Map<string, number>();
function denyKey(res: Response, user: SyncUser | null, key: string, action: string): void {
  // 拒绝日志（同一用户+键 10 分钟一条）：便于排查“某类数据突然不同步”是否被鉴权拦下
  const tag = `${user ? user.username : 'anon'}|${key}|${action}`;
  const now = Date.now();
  if (now - (denyLogAt.get(tag) || 0) > 10 * 60_000) {
    denyLogAt.set(tag, now);
    console.warn(`[sync] 拒绝${action} key=${key} user=${user ? user.username : '(匿名)'}`);
  }
  if (!user) {
    res.status(401).json({ code: 401, message: '未登录或登录已过期，请重新登录' });
    return;
  }
  res.status(403).json({ code: 403, message: `无权${action}该数据(${key})` });
}

// 只增不删的全局列表键：任何情况下不允许整体替换导致记录缩水（无删除 UI，缩水必为客户端本地缺数据误上传）
const APPEND_ONLY_KEYS = ['market_trade_orders', 'purchaser_pushed_orders'];
// 墓碑语义键：即便 baseTs 与服务端版本一致也执行记录级并集合并。
// 这类键的删除/完成靠 delisted 墓碑表达，整体替换会让未同步墓碑的旧端（如另一端浏览器）
// 把已完成/已删除的对账记录重新写回，导致「刷新后又出现」「对账结果不回写」。
// company_renames（全局改名登记簿）同口径：读侧已按握手凭证过滤（各端只看到自己+合作方的行），
// 若整键替换上传会用残缺副本抹掉他人改名行，故恒并集（按行 key 去重）保留服务端全量。
// entity_codes（供应商/客户编码全局登记簿）同口径：编码必须全系统唯一，
// 任何一端拿着残缺副本整键上传都会抹掉他人刚登记的编码，导致后续发号撞号，故恒并集（按行 key=code 去重）。
const MERGE_ALWAYS_KEYS = ['recon_records', 'company_renames', 'entity_codes'];
// 墓碑语义键前缀：分平台对账独立库（recon_db_supplier_<账号> / recon_db_purchaser_<账号>）；
// 客户删除墓碑（customer_del_tomb_<账号>）为 append-only：未同步墓碑的陈旧端整键上传
// 不得抹掉其他端刚登记的删除记录，否则已删客户会在派生兜底链路重新复活
// 客户归档登记册（customer_archive_<账号>）同口径：恢复/再归档跨端恒并集收敛
const MERGE_ALWAYS_PREFIXES = ['recon_db_', 'customer_del_tomb_', 'customer_archive_'];
const isMergeAlwaysKey = (key: string): boolean => MERGE_ALWAYS_KEYS.includes(key) || MERGE_ALWAYS_PREFIXES.some(p => key.startsWith(p));
// 永不缩水键前缀（租户核心账单/订单数据，丢失即信任事故）：PUT 一律改为「incoming 并集 + 仅按显式 removedIds 删除」，
// 绝不整键替换。未申报 removedIds 的缩水（跨端镜像空基覆盖/派生重建丢行等意外）在服务端被并集保留，物理杜绝误擦除；
// 合法删除由客户端删除操作随 body 申报 removedIds 生效（订单：仅撤回缺货拆分合并子单时申报）。
// 合作镜像键（purchaser_suppliers_ / boundPurchasers_）同样纳入：双方协作链路都会代写「对方账号下的键」，
// 而这类非本账号键不参与本端启动拉取（isKeyForCurrentAccount 过滤），代写端持有的可能是一份陈旧快照；
// 又因共享键对任何登录用户都下发 meta，陈旧副本会拿到「与服务端一致的 baseTs」→ 走整键替换分支 →
// 对方刚新增的供应商/采购商卡片被陈旧副本擦掉、刚建立的合作被改回旧状态。表现为列表数量与状态来回跳动。
const NEVER_SHRINK_PREFIXES = [
  'basic_data_product_recycle_bin_',
  'purchaser_bills_', 'pageData_customer_bill-detail_', 'pageData_sales_order-manage_',
  'purchaser_suppliers_', 'boundPurchasers_', 'accounts_', 'reimbursement_',
  'pageData_finance_bank-account_',
  // 营业执照由主账号和多个子账号共同维护；整份 JSON 上传只允许并集和显式删除，
  // 防止一个陈旧页面覆盖掉其他账号刚新增的营业执照。
  'business_license_', 'sales_stats_',
  // 店铺列表允许多人维护；陈旧整表上传不能抹掉其他电脑刚新增/编辑的店铺。
  'shop_info_', 'shop_phone_list_', 'broadband_accounts_', 'month_end_check_', 'month_end_ship_', 'month_end_return_',
  'shop_profit_', 'withdrawal_record_', 'recharge_record_', 'invoice_record_',
  // 总账/简易账及其他财务页：旧空快照不能删行，合法删除必须显式申报 removedIds。
  'general_ledger_',
  'ledger_summary_sources_', 'ledger_auto_subjects_', 'ledger_period_amounts_',
  'other_payables_', 'other_receivables_', 'daily_bookkeeping_', 'receiving_accounts_',
  'daily_book_categories_', 'daily_book_main_categories_', 'bank_reconciliation_',
  'payment_requests_', 'customerReceipts_', 'supplier_payments_',
  // 其他业务表格/独立页面统一启用防缩水。
  'inventory_check_', 'inventory_outbound_', 'purchase_receiving_', 'stock_change_log_',
  'sales_outbound_', 'warehouses_', 'hr_', 'newstyle_', 'brandauth_', 'ws_',
  'custom_', 'price_strategy_', 'published_credit_', 'supplier_analytics_', 'purchaser_analytics_',
  'pageData_',
];
// reimbursement_ 前缀同时覆盖报销单 / 报销付款批次 / 报销负责人三个键。
// 报销页只在挂载时从本地快照读一次，而 knownTs 每 60 秒被 /meta 轮询对齐到服务端最新版本——
// 于是「打开后一直挂着的旧标签/另一台电脑」再点一次删除/审核/新增，就会带着这份陈旧列表走
// 「客户端基于最新版本修改」的整键替换分支，把别人刚新增的报销单整份擦掉（表现为新增后过一会自动消失）。
// 纳入永不缩水后，未申报的缩水一律并集保留；报销页的删除操作改为随 body 申报 removedIds。
// accounts_<主账号> 为账号列表：多个浏览器共同维护同一份名单，任何一端拿着陈旧名单整键上传
// 都会把另一端刚建的账号擦掉（表现为「新增的子账号在别的浏览器没有」）。
// 行内有 key/id，可按 removedIds 精确删除；未申报的缩水一律并集保留。
// pageData_finance_bank-account_ 为银行账户列表：弱网下端内内容拉取失败但 /sync/meta 已把
// knownTs 对齐到服务端最新版本时，陈旧副本会带「baseTs=服务端版本」走整键替换分支，
// 把另一端刚新增的账户整份擦掉（表现为「新增账号过会自动删除」）；纳入永不缩水后
// 陈旧 PUT 一律并集，合法删除由客户端删除操作随 body 申报 removedIds。
const isNeverShrinkKey = (key: string): boolean => {
  if (key.startsWith('month_end_check_task_status_')) return false;
  return NEVER_SHRINK_PREFIXES.some(p => key.startsWith(p));
};
const VERSIONED_ROW_PREFIXES = [
  'shop_info_', 'month_end_check_', 'month_end_ship_', 'month_end_return_',
  'shop_profit_',
];
const isVersionedRowKey = (key: string): boolean => {
  if (key.startsWith('month_end_check_task_status_')) return false;
  return VERSIONED_ROW_PREFIXES.some(p => key.startsWith(p));
};
// 跨租户删除申报守卫的键家族（仅订单桶）：pageData_* 不按严格私有封收（采购商推单与撤回
// 必须写进供应商账号下的键），所以「带 removedIds 的整桶排空」也对外开放；而客户端的
// 租户成员判定依赖本机一份可能陈旧的 registeredUsers，脏隶属会把别家公司订单并进本桶
// 并排空对方桶（已发生的真实事故）。订单行的来源可证（pushRef=<订单键>@<采购商账号>），
// 故对他桶只承认本人推单产生的删除；bill-detail 等无法从行内证明归属的家族暂不纳入，
// 由客户端侧的服务端权威成员判定 + 跨公司脏链守卫拦截。
const CROSS_TENANT_DRAIN_GUARDED = ['pageData_sales_order-manage_'];
// 跨端删除收敛账本：删除事实持久化到服务端，杜绝未删除端并集回传复活已删行（详见 services/deleteLedger）
import { applyNeverShrinkLedgerToSaved, ledgerIdsOf, filterLedgerRowsJson } from '../services/deleteLedger';
import {
  isBankReconciliationKey,
  mergeBankReconciliationJson,
} from '../services/bankReconciliationMerge';
import { validateTenantUsername } from '../utils/tenantUsername';
// 带「已处理」墓碑语义的跨租户键（采购商已付款待登记收件箱）：采购商追加行、供应商打 handled 墓碑，
// 供应商端已处理的行不得被采购商端的陈旧副本（离线期间缓存的 handled=false）复活。
const STICKY_HANDLED_PREFIXES = ['supplier_receipt_inbox_'];
const isStickyHandledKey = (key: string): boolean => STICKY_HANDLED_PREFIXES.some(p => key.startsWith(p));
// 已迁服务端权威真表的旧同步键（合作三键 → /api/cooperation/*，客户四键 → /api/customer/*）：
// 当前客户端已退出对它们的写入（serverSync EXCLUDE_PREFIXES），服务端同步封写堵住绕过真表
// 握手门禁的后门（否则任意登录者仍可经 /api/sync 直写他人合作镜像/客户档案）；
// 读保留（真表一次性迁移与旧只读镜像消费端仍在用）。返回 saved+ignored 使旧客户端不进重试死循环。
const FROZEN_SYNC_WRITE_PREFIXES = [
  'purchaser_suppliers_', 'boundPurchasers_', 'cooperation_applications', 'customers_', 'customer_archive_',
  'credit_adjustments_', 'customer_pay_summary_',
  // 仓库导入数据源已迁移记录级真表；旧客户端整键写返回 ignored，避免覆盖新真表源数据。
  'ws_orderLabel_',
  // 商品、订单、账单已迁移 /api/bizdata/* 记录级真表，旧整 JSON 写入永久封禁。
  // 采购账单（采购商平台-供应商-采购账单）同样迁 /api/bizdata/purchases/*：供应商跨租户追加
  // 改走带 supplierUsername 凭证的行级写入，不再整桶回推。
  // 订单前缀必须是页面真实键 pageData_sales_order-manage_（曾误写为 sales-order-manage_，
  // 导致整桶写未被冻结、记录级通道又写进没人读的旁桶）。
  'pageData_basic-data_product-list_', 'pageData_sales_order-manage_', 'pageData_customer_bill-detail_',
  'purchaser_bills_',
];
// 跨租户写握手门禁：这些财务协作键的合法跨租户写必伴随合作关系（供应商推账单给采购商、
// 对账回写、开票申请/回写、付款推送收件箱），随机登录者向他人桶注入账单/明细/开票行被拦。
// 注：payment_requests_ 不纳入——品牌授权申请（BrandApplyPage 公开链接）会跨租户写品牌方的
// 收款确认单且无合作握手，门禁会断该流程（其安全由品牌授权 shareCode 令牌保障）。
const CROSS_TENANT_WRITE_GATED = [
  'purchaser_bills_', 'invoice_record_', 'invoice_apply_requests_',
  'pageData_customer_bill-detail_', 'supplier_receipt_inbox_',
  'pageData_production_processing-order_',
];
// 纯 owner-only 写：供应商只发布自己的信用额度（published_credit_<自己>），采购商仅跨租户只读，
// 故任何跨租户写入一律拒绝（防篡改他人已发布额度）。
// P0 任务5：user_perm_overrides_<账号> 纳入——主账号可写本租户子账号的三态权限覆写（callerRoot===targetRoot 放行），
// 但任意登录者向其他公司账号的权限覆写键注入一律 403（isKeyAllowed 对主账号放行后由此异步门禁按 rootOf 精确收口）。
const OWNER_ONLY_WRITE_PREFIXES = ['published_credit_', 'user_perm_overrides_'];

// ============ meta 版本表缓存（可用性关键路径） ============
// dataset_store 单表承载全部业务 JSON（含图片 dataURL），SELECT dataset_key, updated_at 需要回表遍历整表，
// 数据量上来后单次可达 60~100 秒。而每个在线客户端每 60 秒轮询一次 /meta，几条慢查询就占满 MySQL 连接池（10 条），
// 连登录（主键查询 + bcrypt）都要排队近百秒 —— 表现为「偶尔提示密码错误 / 登录后被踢回登录页 / 刷新十几秒」。
// 处理：进程内合并 + 陈旧返回（stale-while-revalidate），请求永不等待慢查询；写入后按 key 就地增量更新。
const META_TTL_MS = 60_000;
let metaCacheAt = 0;
let metaCacheData: Record<string, number> | null = null;
let metaInflight: Promise<Record<string, number>> | null = null;
/** 最近一次整表刷新耗时（毫秒）：经 /meta 响应头 X-Meta-Refresh-Ms 暴露，用于判断是否仍需索引 */
let metaLastRefreshMs = 0;

function refreshMetaCache(): Promise<Record<string, number>> {
  if (metaInflight) return metaInflight;
  const startedAt = Date.now();
  const p = (async () => {
    const rows = await store.getAllMeta();
    const meta: Record<string, number> = {};
    for (const r of rows) meta[r.dataset_key] = r.updated_at;
    metaCacheData = meta;
    metaCacheAt = Date.now();
    const cost = metaCacheAt - startedAt;
    metaLastRefreshMs = cost;
    // 慢查询自证：>3 秒说明仍在回表全扫；此时应评估加覆盖索引（必须先停服或低峰期做，
    // 在线 ALTER 等 MDL 会把该表上的所有查询全部堵在元数据锁后面，拖垮整个连接池）
    if (cost > 3000) console.warn(`[sync] meta 版本表刷新耗时 ${cost}ms（${rows.length} 键），疑似缺少覆盖索引`);
    return meta;
  })();
  metaInflight = p;
  // 单飞：无论成功失败都释放，失败时由调用方兜底
  void p.catch(() => { /* 调用方处理 */ }).finally(() => { if (metaInflight === p) metaInflight = null; });
  return p;
}

async function getMetaCached(): Promise<Record<string, number>> {
  if (metaCacheData && Date.now() - metaCacheAt < META_TTL_MS) return metaCacheData;
  if (metaInflight) return metaCacheData || await metaInflight;
  if (metaCacheData) { void refreshMetaCache().catch(() => { /* 保留旧值 */ }); return metaCacheData; }
  return await refreshMetaCache();
}

/** 写入/删除后就地更新键版本：本进程立即可见，无需等整表刷新 */
export function touchMetaCache(key: string, ts: number | null): void {
  if (!metaCacheData) return;
  if (ts === null) delete metaCacheData[key]; else metaCacheData[key] = ts;
}

/**
 * 旧整表 PUT 兼容桥：先把数组翻译成记录级增改/显式删除，再写旧 JSON 镜像。
 * 新客户端直接走 /api/records；旧客户端仍可工作，但不再拥有“整表覆盖”能力。
 */
async function syncGenericLegacyWrite(
  key: string,
  json: string,
  removedIds: any[],
  requestedVersion: number,
): Promise<void> {
  if (!isGenericRecordKey(key)) return;
  let rows: any;
  try {
    rows = JSON.parse(json);
  } catch {
    throw Object.assign(new Error('记录数组 JSON 无法解析'), { status: 400 });
  }
  if (!Array.isArray(rows)) {
    throw Object.assign(new Error('该类数据必须提交数组'), { status: 400 });
  }
  await replaceGenericRecordsFromLegacy(key, rows, removedIds, requestedVersion);
}

/** 启动预热：后台先把版本表读进缓存，避免部署后第一个用户等整表扫描 */
export function warmMetaCache(): void {
  void refreshMetaCache().catch(() => { /* 首次失败由后续请求重试 */ });
}

// ============ 权限类数据集变更实时通知 ============
// 权限数据写入成功后，经聊天 WebSocket 通知该租户所有在线端（主账号 + 全部子账号）
// 立即增量拉取，使「另一个浏览器给子账号改权限」无需刷新/等轮询即可生效。
const PERM_NOTIFY_EXACT = ['registeredUsers'];
const PERM_NOTIFY_PREFIXES = ['dev_', 'roles_', 'role_permsettings_', 'preset_role_overrides_', 'accounts_', 'account_groups_', 'user_perm_overrides_'];

function permNotifyTargets(key: string, user: SyncUser | null): string[] {
  if (!user) return [];
  if (!(PERM_NOTIFY_EXACT.includes(key) || PERM_NOTIFY_PREFIXES.some(p => key.startsWith(p)))) return [];
  const targets = new Set<string>();
  if (user.owner) targets.add(user.owner);
  if (user.username) targets.add(user.username);
  // 开发者后台改客户权限：键内后缀是被改的客户账号，直接通知该客户
  const m = key.match(/^dev_customer_(?:perms|deny)_(.+)$/);
  if (m && m[1]) targets.add(m[1]);
  // 主账号给子账号改个人覆写：键内后缀是子账号名，必须直接通知该子账号，
  // 否则子账号端只能等 30/60 秒轮询（旧版“改完不生效”的最后一个尾巴）
  const mu = key.match(/^user_perm_overrides_(.+)$/);
  if (mu && mu[1]) targets.add(mu[1]);
  return [...targets];
}

/** 写入成功后通知在线端拉取（静默失败：不影响写库结果，仍有 60 秒轮询兜底） */
function notifyPermDatasetChanged(key: string, user: SyncUser | null): void {
  const targets = permNotifyTargets(key, user);
  if (targets.length === 0) return;
  try { notifyDatasetUpdated(targets, key); } catch { /* ignore */ }
}

/**
 * 通用业务数据集写入通知。
 *
 * /api/sync/dataset 覆盖商品旧兼容镜像以外的大量页面数组/配置。此前只给白名单中的
 * 权限和待办键发通知，其他页面写入虽已成功落库，但同租户其他浏览器要等 60 秒轮询。
 * 这里通知当前主账号及键后缀指向的租户；客户端再按当前路由范围过滤，不会让无关页面重载。
 */
function notifySyncDatasetChanged(
  key: string,
  user: SyncUser | null,
  targetSuffix?: string,
): void {
  if (!key || !user) return;
  const targets = new Set<string>();
  if (user.owner) targets.add(user.owner);
  if (user.username) targets.add(user.username);
  if (targetSuffix) targets.add(targetSuffix);
  if (targetSuffix && targetSuffix !== user.owner && targetSuffix !== user.username) {
    void resolveCompanyRoot(targetSuffix)
      .then(root => {
        if (root) {
          targets.add(root);
          notifyDatasetUpdated(Array.from(targets), key);
        }
      })
      .catch(() => {
        try { notifyDatasetUpdated(Array.from(targets), key); } catch { /* ignore */ }
      });
    return;
  }
  try { notifyDatasetUpdated(Array.from(targets), key); } catch { /* ignore */ }
}

// 合作镜像键的状态单调保护：双方都携带显式 statusTs（状态变更时刻）且服务端记录的事件更新时，
// 不允许陈旧副本把状态字段写回旧值；其余字段仍以 incoming 为准。任一侧缺少 statusTs 时不改写原语义，
// 避免把「未打时间戳的合法状态变更」误判为陈旧而永久卡死。
const COOPERATION_MIRROR_PREFIXES = ['purchaser_suppliers_', 'boundPurchasers_'];
const isCooperationMirrorKey = (key: string): boolean => COOPERATION_MIRROR_PREFIXES.some(p => key.startsWith(p));
const STATUS_EVENT_FIELDS = ['cooperationStatus', 'status', 'terminateAt', 'terminateBy', 'statusTs'];
const explicitStatusTs = (r: any): number => (r && typeof r === 'object' && r.statusTs !== undefined && r.statusTs !== null && Number(r.statusTs) > 0) ? Number(r.statusTs) : 0;
function protectStaleStatus(existing: any, incoming: any): any {
  const et = explicitStatusTs(existing);
  const it = explicitStatusTs(incoming);
  if (!et || !it || et <= it) return incoming;
  const out: any = { ...incoming };
  STATUS_EVENT_FIELDS.forEach((f) => {
    if (existing[f] !== undefined) out[f] = existing[f];
    else delete out[f];
  });
  return out;
}

// 账号列表键（accounts_<主账号>）的分组字段陈旧保护。
// 【为什么会回滚】group 是「账号管理-编辑账号」写入的权限载体（resolvePerm 的分组三态层直接读
// accounts_ 行的 group），但同一个键还会被多条通道整键上传：登录时更新 lastLogin（Auth.tsx）、
// 账号页挂载时的分组权限自愈重算（AccountManage.tsx）。刚登录的那台设备此刻还没做过本轮拉取，
// 手里是一份陈旧快照；而 accounts_ 属永不缩水键，服务端走「行级并集 + incoming 整行覆盖」
// （它不在 VERSIONED_ROW_PREFIXES 里，没有行版本守卫），于是别人刚改好的分组被陈旧行原样盖回，
// 表现为「上午改到人事组，过一会又回到运营组」，且该账号实际生效的分组权限层一起回滚。
// 【保护口径】客户端在分组真正发生变化时给该行打 _groupTs，服务端据此只回保分组三字段，
// 其余字段（姓名/手机号/备注/最近登录等）仍以 incoming 为准，不影响正常多端维护。
// 与 protectStaleStatus 有意不同：incoming 缺戳按「陈旧」处理——分组只有账号管理一个写入口，
// 升级后的客户端必然打戳，缺戳只可能来自升级前的旧构建或从未同步的浏览器，正是本函数要挡的对象；
// 而存量行自己从未打过戳时不改写原语义，避免把历史合法编辑永久卡死。
const ACCOUNT_LIST_PREFIX = 'accounts_';
const isAccountListKey = (key: string): boolean => key.startsWith(ACCOUNT_LIST_PREFIX);
const GROUP_EVENT_FIELDS = ['group', 'groupPermissions', '_groupTs'];
const explicitGroupTs = (r: any): number => (r && typeof r === 'object' && Number(r._groupTs) > 0) ? Number(r._groupTs) : 0;
function protectStaleGroup(existing: any, incoming: any): any {
  const et = explicitGroupTs(existing);
  if (!et) return incoming;
  const it = explicitGroupTs(incoming);
  if (it >= et) return incoming;
  const out: any = { ...incoming };
  GROUP_EVENT_FIELDS.forEach((f) => {
    if (existing[f] !== undefined) out[f] = existing[f];
    else delete out[f];
  });
  return out;
}

// ============ 收/付申请待处理推送（系统级 Web Push，浏览器关闭仍可提醒） ============
const payReqPushThrottle = new Map<string, number>();

/** 待处理记录口径：收款确认(pending_confirm) / 付款审核(pending_review) / 待支付(approved) */
function actionablePayRequests(list: any): any[] {
  if (!Array.isArray(list)) return [];
  return list.filter((r: any) =>
    (r && r.recordType === 'receipt' && r.status === 'pending_confirm') ||
    (r && r.recordType !== 'receipt' && (r.status === 'pending_review' || r.status === 'approved'))
  );
}

/** 数据集写入后比对新增待处理记录，向负责人推送系统通知 */
export async function notifyNewPayRequests(key: string, oldJson: string, newJson: string): Promise<void> {
  try {
    const oldKeys = new Set(actionablePayRequests(JSON.parse(oldJson)).map((r: any) => String(r.key)));
    const fresh = actionablePayRequests(JSON.parse(newJson)).filter((r: any) => !oldKeys.has(String(r.key)));
    if (fresh.length === 0) return;
    const owner = key.replace(/^payment_requests_/, '');
    let managers: any = {};
    try {
      const mrow = await store.getDataset(`payment_request_managers_${owner}`);
      if (mrow) managers = JSON.parse(mrow.dataset_json || '{}');
    } catch { /* ignore */ }
    for (const rec of fresh.slice(0, 3)) {
      const rk = String(rec.key);
      const nowTs = Date.now();
      if (nowTs - (payReqPushThrottle.get(rk) || 0) < 60_000) continue;
      payReqPushThrottle.set(rk, nowTs);
      const cat = rec.recordType === 'receipt' ? 'receipt' : rec.status === 'pending_review' ? 'review' : 'pay';
      const title = cat === 'receipt' ? '收款确认提醒' : cat === 'review' ? '付款审核提醒' : '待支付提醒';
      const who = String(rec.payerName || rec.supplierName || rec.applicantName || rec.description || '');
      const body = `${rec.requestNo || ''} ${who} ¥${Number(rec.amount || 0).toFixed(2)} 待处理`;
      const notification = {
        id: `payreq-${rk}-${cat}-${nowTs}`,
        title,
        body,
        createdAt: nowTs,
        data: {
          type: `payment-request-${cat}`,
          recordKey: rk,
          url: `/finance/payment-request?payreq=${encodeURIComponent(rk)}&tab=${cat}`,
        },
      };
      let targets: string[] = Array.isArray(managers[cat]) ? managers[cat].filter((x: any) => !!x) : [];
      if (targets.length === 0) targets = [owner];
      for (const u of targets) {
        try {
          // 弹窗设置开关：按接收人单独判断，关闭后不弹窗也不回退给主账号
          if (!(await isPrintNotificationEnabledForType(u, owner, 'pay-request'))) continue;
        } catch { /* ignore */ }
        let sent = notifyPrintClients(u, notification);
        if (
          sent === 0
          && owner
          && owner !== u
          && await isPrintNotificationEnabledForType(owner, owner, 'pay-request')
        ) {
          sent = notifyPrintClients(owner, notification);
        }
      }
    }
  } catch { /* ignore */ }
}

// ============ 数据集 CRUD ============

/** 获取所有数据集的元信息（key + 更新时间） */
router.get('/meta', async (req: Request, res: Response) => {
  try {
    const meta = await getMetaCached();
    // 刷新耗时诊断：缓存命中时为 0～几十毫秒，仍在整表扫描时为数十秒
    res.setHeader('X-Meta-Refresh-Ms', String(metaLastRefreshMs));
    // 匿名只返回公开键（避免被枚举他人账号下的数据集名称）
    res.json(filterMetaForUser(meta, currentSyncUser(req)));
  } catch (err: any) {
    console.error('[sync] /meta error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/** 获取单个数据集 */
router.get('/dataset', async (req: Request, res: Response) => {
  try {
    const key = String(req.query.key || '');
    if (!key) { res.status(400).json({ error: 'missing key' }); return; }
    const user = currentSyncUser(req);
    if (!isKeyAllowed(key, user, 'read')) { denyKey(res, user, key, '读取'); return; }
    const businessTarget = parseLegacyBusinessDatasetKey(key);
    if (businessTarget) {
      if (user && user.role !== 'dev') {
        const idx = await companyIndex();
        const actorRoot = rootOfAccount(idx, user.username) || user.owner || user.username;
        const targetRoot = rootOfAccount(idx, businessTarget.owner) || businessTarget.owner;
        if (actorRoot !== targetRoot && !(await hasCooperationRelation(actorRoot, targetRoot, idx))) {
          denyKey(res, user, key, '读取');
          return;
        }
      }
      await ensureBusinessRecordsMigrated(businessTarget.kind, businessTarget.owner);
      const rows = await readBusinessRecordsForLegacyKey(key);
      res.json({
        key,
        json: JSON.stringify(rows || []),
        updatedAt: await businessRecordVersion(businessTarget.kind, businessTarget.owner),
      });
      return;
    }
    const genericTarget = await canonicalGenericTarget(key);
    if (genericTarget) {
      if (user && user.role !== 'dev') {
        const idx = await companyIndex();
        const actorRoot = rootOfAccount(idx, user.username) || user.owner || user.username;
        const targetRoot = rootOfAccount(idx, genericTarget.owner) || genericTarget.owner;
        const cooperativeProcessingOrder = actorRoot !== targetRoot
          && isCrossTenantGenericRecordKey(genericTarget.key)
          && await hasCooperationRelation(actorRoot, targetRoot, idx);
        if (actorRoot !== targetRoot && !cooperativeProcessingOrder) {
          denyKey(res, user, key, '读取');
          return;
        }
      }
      const generic = await readGenericRecordsAsLegacy(genericTarget.key);
      if (!generic) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      res.json({
        key: genericTarget.key,
        json: generic.json,
        updatedAt: generic.updatedAt,
        ...(generic.removedIds.length > 0 ? { removedIds: generic.removedIds } : {}),
      });
      return;
    }
    const row = await store.getDataset(key);
    if (!row) { res.status(404).json({ error: 'not found' }); return; }
    // 账号数据集读取：先去除密码凭据，再按登录租户/有效合作关系做最小权限投影。
    // 匿名访问在 isKeyAllowed 已返回 401；这里仍按 fail-closed 口径生成空数组。
    let json = row.dataset_json;
    if (key === 'registeredUsers') {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      const safeJson = sanitizeRegisteredUsersJson(row.dataset_json);
      if (!user) {
        denyKey(res, null, key, '读取');
        return;
      }
      const fullRoots: string[] = [];
      if (user.role !== 'dev') {
        const idx = await companyIndex();
        const callerRoot = rootOfAccount(idx, user.username) || user.owner || user.username;
        fullRoots.push(callerRoot, user.owner || callerRoot);
        const candidateRoots = new Set<string>();
        idx.rootOf.forEach((root) => { if (root) candidateRoots.add(root); });
        for (const targetRoot of candidateRoots) {
          if (!targetRoot || fullRoots.includes(targetRoot)) continue;
          try {
            if (await hasCooperationRelation(callerRoot, targetRoot, idx)) fullRoots.push(targetRoot);
          } catch (err: any) {
            console.warn(`[sync] 合作方账号投影判定失败 user=${user.username} target=${targetRoot}:`, err?.message || err);
          }
        }
      }
      json = projectRegisteredUsersForReader(safeJson, user, fullRoots);
    }
    // 全局改名登记簿读侧过滤：伪造的他人改名行会随各端 nameSync 把历史快照批量改错名，
    // 下发仅保留「本人 / 与调用者存在握手凭证的合作方 / 开发者」的行（fail-closed，过滤失败下发空表）
    if (key === 'company_renames' && user && user.role !== 'dev') {
      try {
        const allRenames = JSON.parse(json);
        if (Array.isArray(allRenames)) {
          const idx = await companyIndex();
          const meRoot = rootOfAccount(idx, user.username);
          const allowed = new Set<string>([user.username, user.owner]);
          for (const r of allRenames) {
            const un = String((r && r.username) || '');
            if (!un || allowed.has(un)) continue;
            if (await hasHandshake(meRoot, rootOfAccount(idx, un), [], idx)) allowed.add(un);
          }
          json = JSON.stringify(allRenames.filter((r: any) => r && allowed.has(String(r.username || ''))));
        }
      } catch {
        json = '[]';
      }
    }
    let ledgerRemoved: string[] = [];
    if (isNeverShrinkKey(key)) {
      const ledIds = await ledgerIdsOf(key);
      if (ledIds.size > 0) {
        ledgerRemoved = Array.from(ledIds);
        const cleaned = filterLedgerRowsJson(ledIds, json);
        if (cleaned !== json) {
          // 读侧自愈：回写存储副本，避免幽灵行长期留存真表被小程序等直读入口看到
          try { await store.forceUpsertDataset(key, cleaned, row.owner || '', row.updated_at); touchMetaCache(key, row.updated_at); } catch { /* 自愈失败不阻断读 */ }
        }
        json = cleaned;
      }
    }
    res.json({ key: row.dataset_key, json, updatedAt: row.updated_at, ...(ledgerRemoved.length ? { removedIds: ledgerRemoved } : {}) });
  } catch (err: any) {
    console.error('[sync] /dataset GET error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/** 写入/更新数据集（乐观并发 + 记录级合并）
 * - 客户端携带 baseTs（其已知的服务端版本）：
 *   baseTs === 服务端当前版本 → 客户端是最新的 → 整体替换（尊重删除/编辑）；
 *   baseTs !== 服务端当前版本 → 客户端数据已过期 → 按 key/id 并集合并，
 *   保护该客户端“不知道”的新增记录不被旧数据覆盖删除。
 */
router.put('/dataset', async (req: Request, res: Response) => {
  try {
    const { key, updatedAt, baseTs, force } = req.body;
    let json = req.body.json;
    if (!key || typeof json !== 'string') { res.status(400).json({ error: 'missing key or json' }); return; }
    // 商机市场旧全局键已退役：存量已迁入独立库 market_listings（/api/market/*），
    // 冻结写入防止旧版客户端全量副本整键覆盖权威数据；返回 saved 使旧客户端不进入重试死循环
    if (key === 'market_publish_orders') {
      res.json({ saved: true, ignored: 'market-legacy-frozen', newTs: Number(updatedAt) || Date.now() });
      return;
    }
    const user = currentSyncUser(req);
    if (!isKeyAllowed(key, user, 'write')) { denyKey(res, user, key, '写入'); return; }
    // 已迁权威真表的旧同步键：服务端封写（读保留），写入走 /api/cooperation|customer/* 的凭证门禁
    if (FROZEN_SYNC_WRITE_PREFIXES.some(p => key.startsWith(p))) {
      res.json({ saved: true, ignored: 'migrated-to-authoritative-api', newTs: Number(updatedAt) || Date.now() });
      return;
    }
    // 错桶防线（服务端最后防线，覆盖旧版本客户端）：
    // 1) 空 owner 后缀键（会话缺失期污染键）拒写，返回 saved 使旧客户端不进入重试死循环；
    // 2) 子账号后缀键（后缀是子账号用户名）的写入重定向并入主账号桶并排空来源键，
    //    杜绝「子账号被当成主账号时订单写进个人桶、主账号永远看不到」。
    const familySuffix = tenantFamilySuffix(key);
    if (isEmptyOwnerFamilyKey(key)) {
      res.json({ saved: true, ignored: 'empty-owner', newTs: Number(req.body.updatedAt) || Date.now() });
      return;
    }
    // 跨租户写敏感财务协作键的握手门禁（置于错桶重定向之前，同时覆盖直写与重定向注入两条路径）：
    // 键后缀即真实归属账号（用户名不含下划线），与调用者归主后不同租户时，
    // owner-only 键一律拒写，协作键要求存在合作关系（未作废申请或已绑定），否则 fail-closed 拒绝。
    if (user) {
      const ownerOnly = OWNER_ONLY_WRITE_PREFIXES.some(p => key.startsWith(p));
      const gated = CROSS_TENANT_WRITE_GATED.some(p => key.startsWith(p));
      if (ownerOnly || gated) {
        const uscore = key.lastIndexOf('_');
        const realOwner = uscore >= 0 ? key.slice(uscore + 1) : '';
        if (realOwner) {
          const idx = await companyIndex();
          const callerRoot = rootOfAccount(idx, user.username);
          const targetRoot = rootOfAccount(idx, realOwner);
          if (callerRoot !== targetRoot) {
            if (ownerOnly) {
              console.warn(`[sync] 拒绝跨租户写 owner-only 键 ${key}（user=${user.username} → owner=${realOwner}）`);
              res.status(403).json({ error: 'forbidden', message: '无权写入其他租户的该数据集' });
              return;
            }
            if (!(await hasCooperationRelation(callerRoot, targetRoot, idx))) {
              console.warn(`[sync] 拒绝无合作关系的跨租户写 ${key}（user=${user.username} → owner=${realOwner}）`);
              res.status(403).json({ error: 'forbidden', message: '无权写入未建立合作关系的租户数据集' });
              return;
            }
          }
        }
      }
    }
    // 撤销守卫（整表写入入口）：与 POST /api/records/sync 共用 services/revokeGuard 的同一判据。
    // 该入口收的是整份副本，子账号只把管理员撤销产生的作废行从副本里改掉/隐去再上传，
    // 就能避开记录级守卫静默抹掉作废痕迹（force=true 更是整键替换，缺行即删行），
    // 因此两个写入入口必须同判据同拒；基线读不到时一律 fail-closed，不能当成「服务端没有行」。
    if (isRevocationGuardedKey(key) && !isRevocationActor(user)) {
      let baselineJson: string | null = null;
      let baselineAvailable = true;
      try {
        const cur = await store.getDataset(key);
        baselineJson = cur ? cur.dataset_json : null;
      } catch {
        baselineAvailable = false;
      }
      const verdict = baselineAvailable
        ? datasetRevocationViolation(
            key,
            baselineJson,
            json,
            Array.isArray(req.body.removedIds) ? req.body.removedIds : [],
            force === true,
          )
        : ({ ok: false, reason: 'baseline' } as const);
      if (!verdict.ok) {
        console.warn(`[sync] 拒绝子账号越过管理员撤销守卫写 ${key}（user=${user ? user.username : '(匿名)'}，原因=${verdict.reason}）`);
        res.status(403).json({
          error: 'revocation-guard',
          code: 403,
          message: verdict.reason === 'baseline'
            ? '数据基线读取失败，请稍后重试；撤销类操作请由管理员执行'
            : '请联系管理员撤销',
        });
        return;
      }
    }
    if (familySuffix && user) {
      const root = await resolveCompanyRoot(familySuffix).catch(() => familySuffix);
      // 跨租户删除申报裁剪（仅订单桶）：该类键不按严格私有封收（采购商推单要写进供应商桶），
      // 所以必须堵住“脏成员判定把别家公司订单整桶删除”这条路径，同家族写入不受影响
      const claimedRemovals = Array.isArray(req.body.removedIds) ? req.body.removedIds : [];
      if (claimedRemovals.length > 0 && CROSS_TENANT_DRAIN_GUARDED.some((p) => key.startsWith(p))) {
        const myRoot = String(user.owner || user.username || '');
        const sameFamily = root === myRoot || familySuffix === user.username || familySuffix === myRoot;
        if (!sameFamily) {
          const curRow = await store.getDataset(key).catch(() => undefined);
          const allowed = foreignRemovableIds(curRow ? curRow.dataset_json : null, claimedRemovals, [String(user.username || ''), myRoot]);
          if (allowed.length !== claimedRemovals.length) {
            console.warn(`[sync] 跨租户删除申报已裁剪 ${key}：${claimedRemovals.length} → ${allowed.length}（user=${user.username}）`);
            req.body.removedIds = allowed;
          }
        }
      }
      if (root && root !== familySuffix) {
        const targetKey = key.slice(0, key.length - familySuffix.length) + root;
        if (isKeyAllowed(targetKey, user, 'write')) {
          const targetRow = await store.getDataset(targetKey).catch(() => undefined);
          // 主账号桶为底、本次写入覆盖同 id 行；removedIds 申报同样作用于主桶
          const mergedRaw = mergeRowsUnionJson(targetRow ? targetRow.dataset_json : null, json, req.body.removedIds);
          const merged = await applyNeverShrinkLedgerToSaved(targetKey, targetRow ? targetRow.dataset_json : null, mergedRaw);
          const rTs = Math.max(Number(req.body.updatedAt) || Date.now(), targetRow ? targetRow.updated_at : 0);
          await syncGenericLegacyWrite(targetKey, merged, req.body.removedIds || [], rTs);
          await store.forceUpsertDataset(targetKey, merged, root, rTs);
          await applyUsageDeltaForWrite(targetKey, targetRow ? targetRow.dataset_json : null, merged);
          touchMetaCache(targetKey, rTs);
          // 排空来源错桶键：不排空则子账号端陈旧副本下次上传又会在错桶复活行
          const srcRow = await store.getDataset(key).catch(() => undefined);
          await store.forceUpsertDataset(key, '[]', root, Math.max(rTs, srcRow ? srcRow.updated_at : 0));
          await applyUsageDeltaForWrite(key, srcRow ? srcRow.dataset_json : null, '[]');
          touchMetaCache(key, rTs);
          notifySyncDatasetChanged(targetKey, user, root);
          notifySyncDatasetChanged(key, user, root);
          console.warn(`[sync] 错桶写入重定向：${key} → ${targetKey}（user=${user.username}）`);
          res.json({ saved: true, redirected: targetKey, newTs: rTs });
          return;
        }
      }
    }
    // 权限/待办类数据集落库成功后通知该租户在线端立即拉取（响应正常结束才算保存成功）
    res.on('finish', () => {
      if (res.statusCode < 400) {
        notifyPermDatasetChanged(key, user);
        notifySyncDatasetChanged(key, user, familySuffix || undefined);
        if (key === 'registeredUsers') {
          void refreshTenantIdentities().catch((err: any) => {
            console.warn('[tenantIdentity] registeredUsers 变更后同步失败:', err?.message || err);
          });
        }
      }
    });
    // 全局改名登记簿收口：company_renames 驱动各端按名称改写历史快照，伪造他人改名链可让
    // 所有按名称兜底的身份判定串号——写入仅保留 username 属于调用者本租户的行（开发者后台除外）
    if (key === 'company_renames' && user && user.role !== 'dev') {
      try {
        const mine = new Set([user.username, user.owner]);
        const parsedRenames = JSON.parse(json);
        if (Array.isArray(parsedRenames)) {
          const cleanRenames = parsedRenames.filter((r: any) => r && typeof r === 'object' && mine.has(String(r.username || '')));
          if (cleanRenames.length !== parsedRenames.length) {
            console.warn(`[sync] company_renames 越权改名行已裁剪 ${parsedRenames.length - cleanRenames.length} 条（user=${user.username}）`);
          }
          json = JSON.stringify(cleanRenames);
        }
      } catch { /* 非数组交给后续合并层处理 */ }
    }
    // 账号数据集写入前处理：新建行准入（用户名≥8位 + 全局去重含跨租户）→ 明文密码统一转 bcrypt 哈希
    let registeredRejected: { username: string; reason: string }[] = [];
    if (key === 'registeredUsers') {
      const existing = await store.getDataset(key).catch(() => null);
      const existingJson = existing ? existing.dataset_json : null;
      // P0 加固：写入收口——匿名仅可新建行；存量行的修改/删除申报必须登录且属同租户，
      // 跨权限行被裁剪后服务端版本保留（合并层对 incoming 缺失行默认保留）
      const writeGuard = guardRegisteredUsersWrite(
        json, existingJson, user,
        Array.isArray(req.body.removedIds) ? req.body.removedIds : []
      );
      if (writeGuard.dropped > 0) {
        console.warn(`[sync] registeredUsers 越权写已裁剪 ${writeGuard.dropped} 行（user=${user ? user.username : '匿名'}）`);
      }
      json = writeGuard.cleanJson;
      req.body.removedIds = writeGuard.cleanRemoved;
      // P0 任务1：新建行身份清洗——匿名/普通用户不得自定义 role=dev/admin、isSubAccount、parentAccount 及权限/租户字段，
      // 子账号 parentAccount 一律由服务端从 JWT.owner 推导（杜绝匿名注册开发者账号或挂到受害公司主账号下）
      json = sanitizeNewRegisteredUserRows(json, existingJson, user);
      // 删除墓碑：丢弃陈旧副本复活的已删账号行（username 命中墓碑且 _createTs 不晚于删除时刻）
      let deletedLedger: Record<string, number> = {};
      try {
        const ledgerRow = await store.getDataset(DELETED_USERS_LEDGER_KEY).catch(() => null);
        if (ledgerRow && ledgerRow.dataset_json) {
          const parsedLedger = JSON.parse(ledgerRow.dataset_json);
          if (parsedLedger && typeof parsedLedger === 'object' && !Array.isArray(parsedLedger)) deletedLedger = parsedLedger;
        }
      } catch { /* 墓碑不可用时不阻断写入 */ }
      json = filterResurrectedUsersJson(json, deletedLedger);
      // 服务端权威准入：被拒行不参与合并，避免后创建方覆盖先创建方的密码与资料
      const filtered = filterRegisteredUsersCreations(json, existingJson);
      registeredRejected = filtered.rejected;
      // 行级并集：新增账号采纳、权限字段按 _permTs 保护、缩水需显式申报 removedIds
      // （子账号会话也要能建号：旧逻辑把子账号写入直接拦在客户端，导致新账号只留在本机）
      const guarded = existingJson ? mergeRegisteredUsersJson(existingJson, filtered.cleanJson, req.body.removedIds) : filtered.cleanJson;
      json = await hashRegisteredUsersJson(guarded, existingJson);
      // P2 任务14：网页端账号改密/停用/改角色经数据集合并落库，比对前后凭据字段，对变化账号自增令牌版本令旧 JWT 失效
      try { await bumpChangedRegisteredUsers(existingJson, json); } catch { /* 吊销失败不阻断账号写入 */ }
      // 本次申报删除的账号（仅认存量中确实存在的 username）记入墓碑，后续陈旧副本无法再复活它；
      // 同名重建（_createTs 晚于删除时刻）会由 applyDeletedUsersLedger 自动清除墓碑
      try {
        const existingNames = new Set<string>();
        if (existingJson) {
          const oldRows = JSON.parse(existingJson);
          if (Array.isArray(oldRows)) oldRows.forEach((u: any) => { if (u && u.username) existingNames.add(String(u.username)); });
        }
        const removedNames = (Array.isArray(req.body.removedIds) ? req.body.removedIds : [])
          .map((x: any) => String(x))
          .filter((n: string) => n && existingNames.has(n));
        const nextLedger = applyDeletedUsersLedger(deletedLedger, filtered.cleanJson, removedNames);
        if (nextLedger) {
          await store.forceUpsertDataset(DELETED_USERS_LEDGER_KEY, JSON.stringify(nextLedger), '', Date.now());
        }
      } catch { /* 墓碑维护失败不阻断账号写入 */ }
    }
    // 响应携带拒绝清单：建号方据此回滚本地行并提示，避免「本地有号、服务端无号」的登不上账号
    const savedJson = (obj: Record<string, any>) => res.json(registeredRejected.length ? { ...obj, rejected: registeredRejected } : obj);
    const ts = Number(updatedAt) || Date.now();
    const owner = extractOwner(key);
    const row = await store.getDataset(key);
    const notifyReimbursementIfNeeded = async (beforeRaw: string | null | undefined, afterRaw: string) => {
      if (!isReimbursementNotificationKey(key)) return;
      try {
        await notifyReimbursementChanges(key, beforeRaw || '[]', afterRaw, String(user?.username || ''), owner);
      } catch (err: any) {
        console.warn('[sync] 报销通知发送失败:', err?.message || err);
      }
    };

    // 银行对账按“账户_月份”对象保存，不是记录数组。每台电脑可能确认不同账户，
    // 必须按键合并；不能走通用记录层，否则对象会被当成空数组导致确认结果丢失。
    if (isBankReconciliationKey(key)) {
      let merged: string;
      try {
        merged = mergeBankReconciliationJson(row?.dataset_json, json);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || '银行对账数据格式错误' });
        return;
      }
      const finalTs = Math.max(ts, row?.updated_at || 0);
      await store.forceUpsertDataset(key, merged, owner, finalTs);
      await applyUsageDeltaForWrite(key, row?.dataset_json || null, merged);
      touchMetaCache(key, finalTs);
      savedJson({ saved: true, merged: !!row, newTs: finalTs });
      return;
    }

    if (!row) {
      await syncGenericLegacyWrite(key, json, req.body.removedIds || [], ts);
      await store.forceUpsertDataset(key, json, owner, ts);
      await applyUsageDeltaForWrite(key, null, json);
      await notifyReimbursementIfNeeded(null, json);
      touchMetaCache(key, ts);
      savedJson({ saved: true, newTs: ts });
      return;
    }
    if (force) {
      const finalTs = Math.max(ts, row.updated_at);
      await syncGenericLegacyWrite(key, json, req.body.removedIds || [], finalTs);
      await store.forceUpsertDataset(key, json, owner, finalTs);
      await applyUsageDeltaForWrite(key, row.dataset_json, json);
      if (key.startsWith('payment_requests_')) void notifyNewPayRequests(key, row.dataset_json, json);
      await notifyReimbursementIfNeeded(row.dataset_json, json);
      touchMetaCache(key, finalTs);
      savedJson({ saved: true, newTs: finalTs });
      return;
    }
    if (Number(baseTs) === row.updated_at) {
      // 永不缩水键：即使客户端自认为最新，也仅允许「并集 + 显式 removedIds 删除」，禁止整键替换擦除存量行
      // （行缺 key/id 无法安合并时，退而记录级并集，仍比整键替换安全）
      if (isNeverShrinkKey(key)) {
        const coop = isCooperationMirrorKey(key);
        const guarded = mergeWithExplicitRemovals(row.dataset_json, json, req.body.removedIds, coop, isVersionedRowKey(key), isAccountListKey(key))
          || mergeArrayDatasets(row.dataset_json, json, isMergeAlwaysKey(key), coop, isStickyHandledKey(key), isVersionedRowKey(key), isAccountListKey(key));
        if (guarded) {
          const guardedFinal = await applyNeverShrinkLedgerToSaved(key, row.dataset_json, guarded);
          const gTs = Math.max(ts, row.updated_at);
          await syncGenericLegacyWrite(key, guardedFinal, req.body.removedIds || [], gTs);
          await store.forceUpsertDataset(key, guardedFinal, owner, gTs);
          await applyUsageDeltaForWrite(key, row.dataset_json, guardedFinal);
          await notifyReimbursementIfNeeded(row.dataset_json, guardedFinal);
          touchMetaCache(key, gTs);
          savedJson({ saved: true, merged: true, newTs: gTs });
          return;
        }
      }
      // 只增不删键/墓碑语义键：即使客户端自认为最新，也强制记录级并集合并，
      // 防止本地缺数据的客户端清空服务端记录或复活已墓碑的记录
      if (APPEND_ONLY_KEYS.includes(key) || isMergeAlwaysKey(key)) {
        const guarded = mergeArrayDatasets(row.dataset_json, json, isMergeAlwaysKey(key), false, isStickyHandledKey(key), isVersionedRowKey(key));
        if (guarded) {
          const gTs = Math.max(ts, row.updated_at);
          await syncGenericLegacyWrite(key, guarded, [], gTs);
          await store.forceUpsertDataset(key, guarded, owner, gTs);
          await applyUsageDeltaForWrite(key, row.dataset_json, guarded);
          if (key.startsWith('payment_requests_')) void notifyNewPayRequests(key, row.dataset_json, guarded);
          await notifyReimbursementIfNeeded(row.dataset_json, guarded);
          touchMetaCache(key, gTs);
          savedJson({ saved: true, merged: true, newTs: gTs });
          return;
        }
      }
      // 客户端基于最新版本修改 → 整体替换
      const finalTs = Math.max(ts, row.updated_at);
      await syncGenericLegacyWrite(key, json, req.body.removedIds || [], finalTs);
      await store.forceUpsertDataset(key, json, owner, finalTs);
      await applyUsageDeltaForWrite(key, row.dataset_json, json);
      if (key.startsWith('payment_requests_')) void notifyNewPayRequests(key, row.dataset_json, json);
      await notifyReimbursementIfNeeded(row.dataset_json, json);
      touchMetaCache(key, finalTs);
      savedJson({ saved: true, newTs: finalTs });
      return;
    }
    // 客户端已过期 → 并集合并，防止旧数据删除新增记录
    const coop = isCooperationMirrorKey(key);
    const merged = isNeverShrinkKey(key)
      ? (mergeWithExplicitRemovals(row.dataset_json, json, req.body.removedIds, coop, isVersionedRowKey(key), isAccountListKey(key))
        || mergeArrayDatasets(row.dataset_json, json, isMergeAlwaysKey(key), coop, isStickyHandledKey(key), isVersionedRowKey(key), isAccountListKey(key)))
      : mergeArrayDatasets(row.dataset_json, json, isMergeAlwaysKey(key), coop, isStickyHandledKey(key), isVersionedRowKey(key));
    const finalJson = await applyNeverShrinkLedgerToSaved(key, row.dataset_json, merged || json);
    const finalTs = Math.max(ts, row.updated_at);
    await syncGenericLegacyWrite(key, finalJson, req.body.removedIds || [], finalTs);
    await store.forceUpsertDataset(key, finalJson, owner, finalTs);
    await applyUsageDeltaForWrite(key, row.dataset_json, finalJson);
    if (key.startsWith('payment_requests_')) void notifyNewPayRequests(key, row.dataset_json, finalJson);
    await notifyReimbursementIfNeeded(row.dataset_json, finalJson);
    touchMetaCache(key, finalTs);
    savedJson({ saved: true, merged: !!merged, newTs: finalTs });
  } catch (err: any) {
    console.error('[sync] /dataset PUT error:', err.message);
    res.status(Number(err?.status) || 500).json({ error: err.message });
  }
});

/** 数组数据集并集合并：incoming 版本优先，existing 中 incoming 不认识的记录追加保留
 * fieldLevel=true（对账类键 recon_records / recon_db_*）：同一记录按字段并集合并，
 * 保留 existing 中 incoming 未携带的字段。对账记录由供应商/采购商双端各写不同断言字段
 * （supResult/supPerson vs purResult/purPerson），整条覆盖会互相抹除对方刚写入的结果；
 * 字段级并集让两端贡献共存，incoming 显式携带的字段（含清空为 ''）仍以 incoming 为准。 */
const rowTimestampOf = (row: any): number => {
  if (!row || typeof row !== 'object') return 0;
  const numeric = (value: any): number => {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(String(value || '').replace(/-/g, '/'));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  return Math.max(
    numeric(row.updatedAtTs),
    numeric(row.updatedAt),
    numeric(row.updated_at),
    numeric(row.updateTime),
  );
};

function mergeArrayDatasets(
  existingJson: string,
  incomingJson: string,
  fieldLevel = false,
  coopGuard = false,
  stickyHandled = false,
  rowVersionGuard = false,
  groupGuard = false,
): string | null {
  try {
    const a = JSON.parse(existingJson);
    const b = JSON.parse(incomingJson);
    if (!Array.isArray(a) || !Array.isArray(b)) return null;
    const idOf = (r: any) => (r && (r.key || r.id)) ? String(r.key || r.id) : null;
    const bIds = new Set(b.map(idOf));
    if (bIds.has(null)) return null; // 存在无 key/id 的记录，无法安全合并
    // 墓碑优先：服务端持有同 id 的 delisted 版本时，incoming 的存活版本不得复活它（成品市场等下架语义键）
    const aById = new Map<string, any>();
    a.forEach((r: any) => { const id = idOf(r); if (id) aById.set(id, r); });
    const bFixed = b.map((r: any) => {
      const id = idOf(r);
      const av = id ? aById.get(id) : null;
      if (!av) return r;
      // 字段级并集：existing 为底、incoming 覆盖其上（incoming 省略的字段保留 existing 值）
      const base = fieldLevel
        ? { ...av, ...r }
        : (coopGuard
          ? protectStaleStatus(av, r)
          : (rowVersionGuard && rowTimestampOf(av) > rowTimestampOf(r)
            ? av
            : (groupGuard ? protectStaleGroup(av, r) : r)));
      if (av.delisted === true && base.delisted !== true) return { ...base, delisted: true, delistedAt: av.delistedAt };
      // 已处理墓碑粘滞（待登记收件箱）：服务端已 handled 的行不被对方的陈旧 handled=false 快照复活
      if (stickyHandled && av.handled === true && base.handled !== true) {
        return { ...base, handled: true, handledMode: av.handledMode, handledAt: av.handledAt, handledBy: av.handledBy };
      }
      return base;
    });
    const aOnly = a.filter((r: any) => !bIds.has(idOf(r)));
    if (aOnly.length === 0) return JSON.stringify(bFixed);
    return JSON.stringify([...bFixed, ...aOnly]);
  } catch { return null; }
}

/** 永不缩水键合并：incoming 行优先保留，existing 中 incoming 未携带的行仅当其 id 在显式 removedIds 中才丢弃，
 * 否则一律追加保留（意外缩水被服务端拦截）。incoming 含无 key/id 行时无法安全合并，返回 null 回退原语义。
 * 安全加固（L3）：removedIds 仅认可「确实存在于该键存量行」的 id（交集），并设单次上限，越界/不存在部分忽略，
 * 防止伪造/超量 removedIds 删除非预期行。 */
const MAX_EXPLICIT_REMOVALS = 200;
function mergeWithExplicitRemovals(
  existingJson: string,
  incomingJson: string,
  removedIds: any,
  coopGuard = false,
  rowVersionGuard = false,
  groupGuard = false,
): string | null {
  try {
    const a = JSON.parse(existingJson);
    const b = JSON.parse(incomingJson);
    if (!Array.isArray(a) || !Array.isArray(b)) return null;
    const idOf = (r: any) => (r && (r.key || r.id)) ? String(r.key || r.id) : null;
    if (b.some((r: any) => !idOf(r))) return null;
    const aIds = new Set<string>(a.map(idOf).filter((x: any): x is string => !!x));
    let rmList = (Array.isArray(removedIds) ? removedIds : []).map((x: any) => String(x)).filter((id: string) => aIds.has(id));
    if (rmList.length > MAX_EXPLICIT_REMOVALS) rmList = rmList.slice(0, MAX_EXPLICIT_REMOVALS);
    const rm = new Set<string>(rmList);
    const bIds = new Set(b.map(idOf));
    const keepFromExisting = a.filter((r: any) => {
      const id = idOf(r);
      return !!id && !bIds.has(id) && !rm.has(id);
    });
    // 删除申报对本次 PUT 自身也要生效：客户端把已申报删除的行仍留在 json 里（陈旧内存态与删除同批
    // 写盘、上传重试竞态）时，只过滤 keepFromExisting 拦不住——该行随 incoming 原样落回，
    // 而申报已被消费，表现为「删除命令没传到服务器」（银行账户/账单明细删了刷新又出现）。
    // rmList 已限定为存量确实存在的 id，因此剔除只作用于「删除尚未生效」的行；
    // 存量已无该主键时 rm 不会命中，同号重建的新行按并集语义正常保留。
    const aById = new Map<string, any>();
    a.forEach((r: any) => { const id = idOf(r); if (id) aById.set(id, r); });
    let rows: any[] = (rm.size > 0 ? b.filter((r: any) => !rm.has(idOf(r) as string)) : b)
      .map((r: any) => {
        if (!rowVersionGuard) return r;
        const av = aById.get(idOf(r) as string);
        return av && rowTimestampOf(av) > rowTimestampOf(r) ? av : r;
      });
    if (coopGuard) {
      rows = rows.map((r: any) => {
        const id = idOf(r);
        const av = id ? aById.get(id) : null;
        return av ? protectStaleStatus(av, r) : r;
      });
    }
    if (groupGuard) {
      rows = rows.map((r: any) => {
        const id = idOf(r);
        const av = id ? aById.get(id) : null;
        return av ? protectStaleGroup(av, r) : r;
      });
    }
    return JSON.stringify([...rows, ...keepFromExisting]);
  } catch { return null; }
}

/** 删除数据集 */
router.delete('/dataset', async (req: Request, res: Response) => {
  try {
    const key = String(req.query.key || '');
    if (!key) { res.status(400).json({ error: 'missing key' }); return; }
    const delUser = currentSyncUser(req);
    if (!isKeyAllowed(key, delUser, 'delete')) { denyKey(res, delUser, key, '删除'); return; }
    // 硬闸：公开键（registeredUsers / market_* 等）整表删除仅 dev 允许，
    // 匿名或普通用户一律 403，防止匿名 DELETE 删掉全站账号表（账号删除走 PUT 墓碑机制）
    if (isPublicKey(key) && delUser?.role !== 'dev') {
      res.status(403).json({ error: 'forbidden: 公开数据集整表删除仅开发者允许' });
      return;
    }
    const oldJson = await getDatasetJson(key);
    await store.deleteDataset(key);
    await applyUsageDeltaForWrite(key, oldJson, null);
    touchMetaCache(key, null);
    notifySyncDatasetChanged(key, delUser, tenantFamilySuffix(key) || undefined);
    res.json({ deleted: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============ 存储用量（增量计数器） ============

/** 查询公司数据库用量（字节）
 *  用量是公司（主账号）级口径：一律以令牌里的 owner 为准，忽略前端传入的账号名，
 *  并把主账号名下所有子账号的用量计入同一份总数，
 *  保证同一企业的主账号与任意子账号、任意浏览器查到完全同一个数字 */
router.get('/usage', requireSyncAuth, async (req: Request, res: Response) => {
  const u = currentSyncUser(req);
  // owner 恒取令牌声明（忽略 query.owner）：用量数字本身按公司口径聚合，不接受调用者指定他人
  const owner = String(u?.owner || u?.username || '');
  if (!owner) { res.status(400).json({ error: 'missing owner' }); return; }
  res.json({ code: 0, data: { owner, bytes: await getCompanyUsageBytes(owner) } });
});

/** 全站用量映射（开发者后台用）：键为主账号，值为该公司（含名下子账号）云端用量合计，口径与 /usage 一致 */
router.get('/usage-all', requireSyncAuth, async (req: Request, res: Response) => {
  const u = currentSyncUser(req);
  if (u?.role !== 'dev') { res.status(403).json({ error: 'forbidden' }); return; }
  res.json({ code: 0, data: await getAllUsageBytesByCompany() });
});

/** 重新扫描：全量重算用量计数器——任意登录者仅限本公司；全站重算（不指定 owner）限开发者 */
router.post('/usage-recompute', requireSyncAuth, async (req: Request, res: Response) => {
  const u = currentSyncUser(req);
  const requested = String(req.query.owner || req.body?.owner || '');
  const mine = String(u?.owner || u?.username || '');
  const isDev = u?.role === 'dev';
  if (requested && requested !== mine && !isDev) { res.status(403).json({ error: 'forbidden' }); return; }
  if (!requested && !isDev) { res.status(403).json({ error: 'forbidden' }); return; }
  const result = await recomputeUsage(requested || (isDev ? undefined : mine));
  res.json({ code: 0, data: result });
});

// ============ 用户账号 CRUD ============

/** 获取所有注册用户（仅开发者后台） */
router.get('/users', requireSyncAuth, requireDev, async (_req: Request, res: Response) => {
  try {
    const users = await store.getAllUsers();
    // 读取脱敏：不返回密码凭据
    res.json((users || []).map((u: any) => {
      const clone: any = { ...u };
      delete clone.password;
      delete clone.passwordHash;
      return clone;
    }));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** 获取单个用户（严格本人或 dev） */
router.get('/users/:username', requireSyncAuth, requireExactSelfOrDev, async (req: Request, res: Response) => {
  try {
    const user = await store.getUser(req.params.username);
    if (!user) { res.status(404).json({ error: 'user not found' }); return; }
    const clone: any = { ...(user as any) };
    delete clone.password;
    delete clone.passwordHash;
    res.json(clone);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** 注册用户（仅开发者后台） */
router.post('/users', requireSyncAuth, requireDev, async (req: Request, res: Response) => {
  try {
    const { username, password, role, company_name, contact_person, phone, email, register_date, status } = req.body;
    if (!username || !password) { res.status(400).json({ error: 'username and password required' }); return; }
    const usernameCheck = validateTenantUsername(username);
    if (!usernameCheck.ok) {
      res.status(400).json({ error: usernameCheck.message });
      return;
    }
    const changes = await store.insertUser({
      username, password: await hashPassword(String(password)), role: role || 'user', company_name: company_name || '', contact_person: contact_person || '',
      phone: phone || '', email: email || '', register_date: register_date || businessDateDash(), status: status || 'active',
    });
    if (changes === 0) {
      res.status(409).json({ error: 'username already exists' });
      return;
    }
    res.json({ created: true });
    auditAuth('user_create', String((req as any).user?.username || 'dev'), String(username), 'dev-backend');
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** 更新用户（P0 任务3）：dev 任意；本人改密须严格等于自己 + 旧密码 + 密码策略；
 *  主账号可重置本租户子账号密码/停用（处理内用 companyIndex 校验目标确属本租户）；子账号绝不可触达主账号或兄弟账号。 */
router.put('/users/:username', requireSyncAuth, requireTenantManagerOrDev, async (req: Request, res: Response) => {
  try {
    const me = currentSyncUser(req);
    const target = String(req.params.username || '');
    const bodyObj = (req.body || {}) as Record<string, any>;
    const isDev = me?.role === 'dev';
    const isSelf = !!me && target === me.username;

    if (!isDev) {
      // 非 dev 只接受 password/status/oldPassword/username 字段（角色/公司名/联系人等仅 dev 可改）
      const extra = Object.keys(bodyObj).filter(k => !['password', 'status', 'oldPassword', 'username'].includes(k) && bodyObj[k] !== undefined);
      if (extra.length) { res.status(403).json({ error: 'forbidden: 非开发者仅可修改密码（主账号可另停用本租户子账号）' }); return; }
      if (bodyObj.password === undefined && bodyObj.status === undefined) { res.status(400).json({ error: '无可更新字段' }); return; }
      if (isSelf) {
        // 本人改密：必须提供并校验旧密码 + 新密码符合策略；不得改自身状态
        if (bodyObj.status !== undefined) { res.status(403).json({ error: 'forbidden: 不能修改本人状态' }); return; }
        if (bodyObj.password === undefined) { res.status(400).json({ error: '缺少新密码' }); return; }
        if (!(await verifyStoredPassword(target, String(bodyObj.oldPassword || '')))) {
          auditAuth('password_change_self_rejected_oldpwd', me?.username || '匿名', target);
          res.status(403).json({ error: '旧密码不正确' }); return;
        }
        const policy = validatePasswordPolicy(String(bodyObj.password), target);
        if (!policy.ok) { res.status(400).json({ error: policy.message }); return; }
      } else {
        // 主账号管理子账号：校验目标确属本租户（rootOfAccount(target)===owner），否则 403
        const idx = await companyIndex();
        if (rootOfAccount(idx, target) !== (me?.owner || me?.username)) {
          res.status(403).json({ error: 'forbidden: 仅可管理本租户子账号' }); return;
        }
        if (bodyObj.password !== undefined) {
          const policy = validatePasswordPolicy(String(bodyObj.password), target);
          if (!policy.ok) { res.status(400).json({ error: policy.message }); return; }
        }
      }
    }

    await store.updateUser({
      password: bodyObj.password ? await hashPassword(String(bodyObj.password)) : null,
      role: isDev ? (bodyObj.role || null) : null,
      company_name: isDev ? (bodyObj.company_name || null) : null,
      contact_person: isDev ? (bodyObj.contact_person || null) : null,
      phone: isDev ? (bodyObj.phone || null) : null,
      email: isDev ? (bodyObj.email || null) : null,
      status: (isDev || !isSelf) ? (bodyObj.status || null) : null,
    }, target);
    auditAuth(
      bodyObj.password ? (isSelf ? 'password_change_self' : (isDev ? 'password_change_dev' : 'password_reset_by_manager')) : 'status_change_by_manager',
      me?.username || '匿名', target, isDev ? 'dev' : (isSelf ? 'self+oldpwd' : 'tenant-manager')
    );
    // P2 任务14：改密/停用/改角色后自增令牌版本，吊销该账号此前签发的所有旧 JWT
    if (bodyObj.password !== undefined || bodyObj.status !== undefined || bodyObj.role !== undefined) {
      try { await bumpTokenVersion(target); } catch { /* 吊销失败不阻断更新 */ }
    }
    res.json({ updated: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** 删除用户（仅开发者后台） */
router.delete('/users/:username', requireSyncAuth, requireDev, async (req: Request, res: Response) => {
  try {
    await store.deleteUser(req.params.username);
    auditAuth('user_delete', String((req as any).user?.username || 'dev'), String(req.params.username), 'dev-backend');
    res.json({ deleted: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/sync/users/:username/force-logout （P2 任务14）
 * 强制下线：自增目标账号令牌版本，令其此前签发的所有 JWT 立即失效（下次请求即 401 需重登）。
 * 权限：dev 可对任意账号；本人可下线自己；主账号可下线本租户子账号（companyIndex 校验）；子账号不可对他人。
 */
router.post('/users/:username/force-logout', requireSyncAuth, requireTenantManagerOrDev, async (req: Request, res: Response) => {
  try {
    const me = currentSyncUser(req);
    const target = String(req.params.username || '');
    if (!target) { res.status(400).json({ error: '缺少目标账号' }); return; }
    const isDev = me?.role === 'dev';
    const isSelf = !!me && target === me.username;
    if (!isDev && !isSelf) {
      const idx = await companyIndex();
      if (rootOfAccount(idx, target) !== (me?.owner || me?.username)) {
        res.status(403).json({ error: 'forbidden: 仅可强制下线本租户账号' }); return;
      }
    }
    const ver = await bumpTokenVersion(target);
    auditAuth('force_logout', me?.username || '匿名', target, `tv=${ver}`);
    res.json({ ok: true, tokenVersion: ver });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============ 系统设置 ============
// system_settings 存放企业认证密钥/接口地址/certifyId 归属等敏感系统配置（enterprise_*、wx 绑定、巡检游标等），
// 均由服务端内部经 store 直接读写，客户端无任何调用；此前仅 requireSyncAuth 会让任意登录者明文读走
// appSecret、改 apiUrl 打内网(SSRF)、改 certifyId 归属冒名认证，绕过企业认证全部加固，故整体收紧为仅开发者后台可访问。
router.get('/settings/:key', requireSyncAuth, requireDev, async (req: Request, res: Response) => {
  try {
    const value = await store.getSetting(req.params.key);
    res.json({ value: value || '' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/settings/:key', requireSyncAuth, requireDev, async (req: Request, res: Response) => {
  try {
    await store.setSetting(req.params.key, String(req.body.value || ''));
    res.json({ saved: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============ 健康检查 ============

router.get('/health', (_req: Request, res: Response) => {
  res.json({ ok: true, db: STORE_DRIVER, timestamp: Date.now() });
});

// ============ 辅助 ============

function extractOwner(key: string): string {
  if (key.startsWith('print_template_')) return keyOwnerOf(key) || '';
  // pageData_module_child_owner → owner is the last segment
  const parts = key.split('_');
  if (parts.length >= 4 && parts[0] === 'pageData') {
    return parts[parts.length - 1];
  }
  return '';
}

export default router;
