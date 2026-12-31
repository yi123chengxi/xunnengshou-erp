/**
 * /api/sync 访问控制：
 * - 解析/校验 JWT（可选与强制两种挂载方式）
 * - 数据集键的公开/共享/私有归属判定（与客户端 serverSync.ts 的 keyOwner 语义保持一致）
 * - registeredUsers 数据集与 registered_users 表的密码哈希化、读取脱敏
 *
 * 背景：原先 /api/sync/* 完全无鉴权，任何人可匿名读写全部租户数据；且 registeredUsers 以明文密码
 * 全量同步到每个浏览器。此处把「匿名可访问」收敛到市场/注册账号元数据等公开键。
 */
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { getJwtSecret } from '../utils/jwtSecret';
import { getTokenVersionSync } from '../services/authVersions';
import { validateTenantUsername } from '../utils/tenantUsername';
import { readSessionToken } from '../utils/sessionCookie';

export interface SyncUser {
  username: string;
  role: string;
  /** 数据归属账号：子账号为主账号，主账号为自己 */
  owner: string;
  /** 正式身份模型字段；旧 Token 可能没有这些声明，迁移期保持可选。 */
  userId?: string;
  tenantId?: string;
  membershipId?: string;
}

export interface SyncJWTPayload extends SyncUser {
  sub?: string;
  tid?: string;
  mid?: string;
  tv?: number;
  iat?: number;
  exp?: number;
}

// ============ 令牌解析 ============

/** 解析 Authorization: Bearer <token>；无效/过期返回 null，不抛错 */
export function readSyncUser(req: Request): SyncUser | null {
  const token = readSessionToken(req);
  if (!token) return null;
  try {
    const payload = jwt.verify(token, getJwtSecret()) as SyncJWTPayload;
    const username = String(payload.username || '');
    if (!username) return null;
    // P2 任务14：令牌版本校验（与 verifyJWT 同口径）——账号改密/停用/强制下线后版本自增，旧令牌即失效
    if (getTokenVersionSync(username) !== Number(payload.tv ?? 0)) return null;
    return {
      username,
      role: String(payload.role || ''),
      owner: String(payload.owner || username),
      userId: String(payload.sub || '') || undefined,
      tenantId: String(payload.tid || '') || undefined,
      membershipId: String(payload.mid || '') || undefined,
    };
  } catch {
    return null;
  }
}

/** 可选鉴权：有合法令牌就挂到 req.user，没有也放行（由具体键决定是否公开） */
export function attachSyncUser(req: Request, _res: Response, next: NextFunction): void {
  const user = readSyncUser(req);
  if (user) (req as any).user = user;
  next();
}

/** 强制鉴权：无合法令牌直接 401 */
export function requireSyncAuth(req: Request, res: Response, next: NextFunction): void {
  const user = readSyncUser(req);
  if (!user) {
    res.status(401).json({ code: 401, message: '未登录或登录已过期，请重新登录' });
    return;
  }
  (req as any).user = user;
  next();
}

export function currentSyncUser(req: Request): SyncUser | null {
  return ((req as any).user as SyncUser) || null;
}

// ============ 键分类 ============

/** 匿名可读写的键（访客分享页、公开市场数据）。账号注册表已迁到 /api/auth/register，不再匿名读写。 */
const PUBLIC_EXACT = new Set([
  'market_publish_orders', 'market_ratings', 'market_trade_orders',
  'market_visitor_cart_shares', 'market_mold_listings',
]);
const PUBLIC_PREFIXES = ['market_'];

export function isPublicKey(key: string): boolean {
  if (PUBLIC_EXACT.has(key)) return true;
  return PUBLIC_PREFIXES.some(p => key.startsWith(p));
}

/** 跨租户共享键：客户端 keyOwner() 对这些键返回 null（全局数据/双方协作数据） */
const SHARED_EXACT = new Set([
  'registeredUsers', 'subscription_orders', 'storage_orders', 'purchaser_pushed_orders',
  'cooperation_applications', 'cooperation_invites', 'recon_records', 'recon_feedback', 'company_renames',
  // 供应商/客户编码全局登记簿：编码全系统唯一，各端生成时均需看到全网已占用编码
  'entity_codes',
]);
const SHARED_PREFIXES = [
  'market_', 'recon_db_', 'dev_', 'cooperation_', 'brandauth_',
  // 双方协作链路会写入对方账号下的数据（供应商推送账单、收款/付款申请、发票、绑定关系等）
  'purchaser_bills_', 'payment_requests_', 'payment_request_managers_',
  'invoice_record_', 'invoice_apply_requests_', 'purchaser_suppliers_', 'boundPurchasers_',
  'published_credit_', 'credit_adjustments_', 'price_strategy_',
  'roles_', 'role_permsettings_', 'preset_role_overrides_',
  // 预设取消账号管理勾选的一次性迁移哨兵（值仅 '1'）：跨端同步保证全租户只迁移一次，
  // 避免未迁移端后开账号管理时把管理员重新勾选的 allow 回改
  'preset_acct_deny_rev_',
  // 账号个人三态权限覆写（user_perm_overrides_<账号>）：与 registeredUsers.permOverrides 同源，
  // 主账号管理子账号权限、子账号自己登录都需跨端读到；泄露面不大于已是公共键的注册表
  'user_perm_overrides_',
  // 跨租户协作 / 开发者后台需要跨账号读取的业务键（后缀是对方账号，不能按末段判归属）
  'bound_purchasers_', 'independent_purchasers_',
  // 采购商支付成功后写入供应商「新增收款」待登记收件箱（键后缀是供应商账号）
  'supplier_receipt_inbox_',
  'month_end_return_', 'month_end_ship_', 'recharge_record_',
];

/** 严格私有：只允许本租户读写（跨租户不会访问这些键）
 *  注意：user_notice_ 的键格式为 user_notice_<账号>_<id>，末段不是账号，且开发者后台会代写他人通知，未纳入严格私有。 */
const STRICT_PRIVATE_PREFIXES = [
  'customers_', 'accounts_', 'withdrawal_record_', 'month_end_check_',
  // 客户删除墓碑（键后缀为供应商账号）：记录被删采购商凭证，仅本租户读写
  'customer_del_tomb_',
  // 客户归档登记册（键后缀为供应商账号）：删除改归档的显式意图登记，仅本租户读写
  'customer_archive_',
  // 提现任务状态（键末段为主账号）：发起后需同步到同租户负责人电脑弹出提醒
  'withdrawal_task_status_',
  'recharge_finance_manager_',
  'shop_info_', 'shop_phone_list_', 'broadband_accounts_', 'shop_profit_', 'shopmgr_',
  'business_license_', 'accounting_companies_', 'sales_stats_', 'sales_task_status_',
  'platform_labor_pricing_',
  'inventory_check_', 'stock_change_log_', 'sales_outbound_',
  'customerReceipts_', 'supplier_payments_', 'warehouses_', 'hr_', 'newstyle_', 'custom_',
  'notification_settings_',
  'basic_data_product_recycle_bin_',
  // 图片空间索引（图片空间页面走 /api/images；此处防止经 /api/sync 直读他人图片清单）
  'image_assets_',
  // 报销/日常记账-本人垫付收款账户库（键后缀为登录账号）：账户名称/账号属敏感信息，仅本人可读写
  'receiving_accounts_',
  // 财务/账务/业务配置（本租户独有，不允许跨租户读写）
  'reimbursement_', 'daily_bookkeeping_', 'daily_book_categories_', 'daily_book_main_categories_',
  'general_ledger_subjects_', 'general_ledger_entries_', 'general_ledger_closed_periods_',
  'ledger_summary_sources_', 'ledger_auto_subjects_', 'ledger_mode_', 'ledger_period_amounts_',
  // 银行账户操作记录（查看账号/密码、复制、编辑等审计日志）：仅本租户可读写。
  'bank_access_log_',
  'other_payables_', 'other_receivables_', 'customer_statements_', 'autoReconSettings_',
  'invoice_apply_settings_', 'bank_reconciliation_', 'installment_posted_',
  'batchAddTemplates_', 'orderQtyTemplates_', 'billQtyTemplates_', 'addColorSpecTemplates_',
  'order_tags_', 'tax_rate_templates_', 'productionFeeQty_', 'production_schedule_lines_',
  'sb_deferred_', 'account_groups_', 'customBanks_', 'picking_reject_reasons_', 'prBomManualQty_',
  // 产品 BOM（规格层 + 成品公共/颜色层 bom_scope_*）与列/字段配置（键末段为账号，不得跨租户读取）
  'bom_', 'mainTablePageSize_', 'bomPrintCols_', 'billDetailColConfig_', 'prBomFieldConfig_',
  'billAddColConfig_', 'pickListFields_',
  // 表格列显隐 / 列排序合并标记
  'visible_columns_', 'vc_merged_', 'product_visible_columns_', 'detail_bom_name_fields_',
  // 基础数据页面的个人布局（子账号后缀只有本人可读写，避免同租户其他人或其他租户覆盖）
  'colWidths_basic-data_', 'colWidths_mold_', 'colWidths_materialList_',
  'moldFieldOrder_', 'moldFieldVis_',
  // 供应商/采购商平台绩效积分（键为 <platform>_analytics_<账号>_<后缀>）
  'supplier_analytics_', 'purchaser_analytics_',
  // BOM/款式设计图片的云端 URL 绑定表（prodImgUrl_<账号>）
  'prodImgUrl_',
  // 仓库统计（备货/急采/配货/工价/分组/奖惩/负责人/导入数据源，键末段为账号）：与客户端 SYNC_PREFIXES 成对补入
  'ws_',
  // 打印模板：新键末尾固定为当前租户主账号，只允许本租户读写。
  'print_template_',
];

/** 键的归属账号；共享键返回 null（与客户端 keyOwner 一致：取最后一个下划线后的账号名） */
export function keyOwnerOf(key: string): string | null {
  if (SHARED_EXACT.has(key)) return null;
  if (SHARED_PREFIXES.some(p => key.startsWith(p))) return null;
  // 供应商/采购商绩效键为 <platform>_analytics_<账号>_<后缀>，账号在第三段（末段是业务后缀）
  if (key.startsWith('supplier_analytics_') || key.startsWith('purchaser_analytics_')) {
    return key.split('_')[2] || '';
  }
  // 站内通知键 user_notice_<账号>_<ts>_<rand>：通知 id 自身含下划线而账号名不含（项目约定），
  // 账号段取前缀后第一段；读写归属在 isKeyAllowed 内另行收窄（本人/同租户/开发者）
  if (key.startsWith('user_notice_')) {
    const rest = key.slice('user_notice_'.length);
    const fi = rest.indexOf('_');
    return fi > 0 ? rest.slice(0, fi) : rest;
  }
  const idx = key.lastIndexOf('_');
  if (idx < 0) return key;
  const suffix = key.slice(idx + 1);
  if (!key.startsWith('print_template_')) return suffix;
  try { return decodeURIComponent(suffix); } catch { return suffix; }
}

function isStrictPrivateKey(key: string): boolean {
  return STRICT_PRIVATE_PREFIXES.some(p => key.startsWith(p));
}

export type SyncAction = 'read' | 'write' | 'delete';

/**
 * 判定当前用户能否对该键执行动作：
 * - 公开键：匿名即可（market_* 访客下单/加购）
 * - registeredUsers：必须登录；读取时按租户/合作关系脱敏
 * - 共享键：需要登录
 * - 严格私有键：需要登录且归属账号必须是自己/自己所在的父账号
 * - 其余租户协作键：需要登录（对方账号下的账单/对账/品牌授权等链路按既有业务语义放行）
 */
export function isKeyAllowed(key: string, user: SyncUser | null, action: SyncAction): boolean {
  if (!key) return false;
  // 删除墓碑例外：登录客户端只读（用于剪枝本地陈旧注册表行），写仍仅限服务端；须先于 sys_ 全禁判断
  if (key === DELETED_USERS_LEDGER_KEY) return action === 'read' && !!user;
  // 服务端自用键（如新设备验证的 IP 信任期 sys_trusted_ips_<账号>、设备凭证 sys_trusted_devices_<账号>）：对客户端全禁读写，
  // 否则账号本人可经 /api/sync 自封可信 IP，短信二次验证形同虚设
  if (key.startsWith('sys_')) return false;
  // 站内通知（user_notice_<账号>_*）：键中段是账号而末段是通知 id，通用末段归属判定会把它
  // 当成「无主键」对任意登录者放行读写删；收窄为本人/同租户可读、开发者后台可代写
  if (key.startsWith('user_notice_')) {
    if (!user) return false;
    if (user.role === 'dev') return true;
    const acct = keyOwnerOf(key);
    return !!acct && (acct === user.username || acct === user.owner);
  }
  // P0 任务5：dev_ 开发者域——写仅开发者；普通用户仅可读「本人」的客户权限/拒绝键。
  // 杜绝任意登录者写 dev_sub_accounts 再经开发者登录接口提权为 dev，或读走 dev 子账号凭据/他人客户权限。
  if (key.startsWith('dev_')) {
    if (!user) return false;
    if (user.role === 'dev') return true;
    if (action !== 'read') return false; // 普通用户绝不可写任何 dev_ 键
    return [user.username, user.owner].some(s => !!s && (key === `dev_customer_perms_${s}` || key === `dev_customer_deny_${s}`));
  }
  // P0 任务5：角色/权限预设键（roles_/role_permsettings_/preset_role_overrides_，后缀恒为归属主账号）：
  // 仅本租户可读写、其他租户一律拒绝；dev 放行。后缀即主账号，同步比对 user.owner/username 即可判租户。
  if (key.startsWith('roles_') || key.startsWith('role_permsettings_') || key.startsWith('preset_role_overrides_')) {
    if (!user) return false;
    if (user.role === 'dev') return true;
    const suffix = key.slice(key.lastIndexOf('_') + 1);
    return suffix === user.owner || suffix === user.username;
  }
  // P0 任务5：账号个人三态权限覆写 user_perm_overrides_<账号>（后缀可为子账号）：
  // 本人可读写；主账号放行（目标是否属本租户由 sync.routes 的 owner-only 异步门禁按 rootOf 精确校验）；
  // 子账号访问非本人一律拒绝。dev 放行。
  if (key.startsWith('user_perm_overrides_')) {
    if (!user) return false;
    if (user.role === 'dev') return true;
    const suffix = key.slice('user_perm_overrides_'.length);
    if (suffix === user.username) return true;
    return user.username === user.owner; // 主账号：交异步门禁校验目标属本租户
  }
  // 账号注册表不再是公开键：匿名注册走 /api/auth/register，旧匿名 PUT 一律 401。
  // 整表删除只允许开发者；普通登录用户不能借共享键语义删除全站账号。
  if (key === 'registeredUsers' && action === 'delete') return user?.role === 'dev';
  // 公开键：匿名可读写（market_* 访客下单等），
  // 但整表删除属破坏性操作：仅开发者后台允许（账号删除走 PUT 的 removedIds 墓碑机制，不依赖 DELETE 整表）
  if (isPublicKey(key)) {
    if (action === 'delete') return user?.role === 'dev';
    return true;
  }
  if (!user) return false;
  if (action === 'read') {
    const owner = keyOwnerOf(key);
    if (owner === null) return true; // 共享键
    if (owner === user.owner || owner === user.username) return true;
    return !isStrictPrivateKey(key);
  }
  if (action === 'write') {
    const owner = keyOwnerOf(key);
    if (owner === null || owner === user.owner || owner === user.username) return true;
    return !isStrictPrivateKey(key);
  }
  // delete：破坏性操作，必须登录；仅严格私有键额外校验归属（其余协作/复合键按既有业务语义放行）
  const owner = keyOwnerOf(key);
  if (owner === null) return true;
  if (owner === user.owner || owner === user.username) return true;
  return !isStrictPrivateKey(key);
}

/** 元信息过滤：匿名只给公开键；登录用户给公开 + 共享 + 自己可读的键 */
export function filterMetaForUser(meta: Record<string, number>, user: SyncUser | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(meta)) {
    // 合作邀约令牌键内嵌随机 token：不进入元信息列表，避免任意登录用户枚举全部邀请，
    // 只能凭 URL 里的 token 直读对应数据集（isKeyAllowed 仍按共享键放行）
    if (key.startsWith('cooperation_token_')) continue;
    if (user ? isKeyAllowed(key, user, 'read') : isPublicKey(key)) out[key] = meta[key];
  }
  return out;
}

// ============ 密码哈希 / 脱敏 ============

const BCRYPT_ROUNDS = 10;
const hashCache = new Map<string, string>(); // sha256(明文) → bcrypt 哈希（同一明文复用，避免每次上传重复计算）

function isBcryptHash(value: string): boolean {
  return /^\$2[aby]\$\d{2}\$/.test(value);
}

function cacheKeyOf(plain: string): string {
  return crypto.createHash('sha256').update(plain).digest('hex');
}

export async function hashPassword(plain: string): Promise<string> {
  const key = cacheKeyOf(plain);
  const hit = hashCache.get(key);
  if (hit) return hit;
  const hash = await bcrypt.hash(plain, BCRYPT_ROUNDS);
  if (hashCache.size > 500) hashCache.clear();
  hashCache.set(key, hash);
  return hash;
}

/** 读取脱敏：去掉 password / passwordHash，客户端不再拿到任何密码凭据 */
export function sanitizeRegisteredUsersJson(json: string): string {
  try {
    const list = JSON.parse(json);
    if (!Array.isArray(list)) return json;
    const cleaned = list.map((u: any) => {
      if (!u || typeof u !== 'object') return u;
      const clone: any = { ...u };
      delete clone.password;
      delete clone.passwordHash;
      return clone;
    });
    return JSON.stringify(cleaned);
  } catch {
    return json;
  }
}

/**
 * 对其他租户可见的最小企业目录字段。
 *
 * 跨租户选择合作方只需要稳定的公司标识；联系人、手机号、邮箱、地址、税号、银行账户、
 * 角色明细和权限配置都不属于公开目录。存在有效合作关系的租户由路由层放入 fullRoots，
 * 仍可拿到双方协作所需的完整（已去密码）资料。
 */
const REGISTERED_DIRECTORY_FIELDS = [
  'username', 'companyName', 'companyShortName', 'companyNo', 'companyId', 'role',
] as const;

/**
 * registeredUsers 登录态读投影。
 * - 本人/本企业/已确认合作方/dev：保留除密码凭据外的业务字段
 * - 其他租户：仅保留最小企业目录字段
 * 匿名读取在 isKeyAllowed 层已经拒绝，本函数仍按 fail-closed 返回空数组。
 */
export function projectRegisteredUsersForReader(
  json: string,
  user: SyncUser | null,
  fullRoots: Iterable<string> = [],
): string {
  if (!user) return '[]';
  try {
    const list = JSON.parse(json);
    if (!Array.isArray(list)) return '[]';
    const byName = new Map<string, any>();
    list.forEach((row: any) => {
      if (row && row.username) byName.set(String(row.username), row);
    });
    const allowedRoots = new Set<string>();
    allowedRoots.add(String(user.username || ''));
    allowedRoots.add(String(user.owner || ''));
    for (const root of fullRoots) {
      const value = String(root || '').trim();
      if (value) allowedRoots.add(value);
    }
    const projected = list.map((row: any) => {
      if (!row || typeof row !== 'object') return row;
      const name = String(row.username || '');
      const root = name ? registryRootOf(byName, name) : '';
      const full = user.role === 'dev' || !!root && allowedRoots.has(root);
      if (full) {
        const clone: any = { ...row };
        delete clone.password;
        delete clone.passwordHash;
        return clone;
      }
      const safe: Record<string, any> = {};
      for (const field of REGISTERED_DIRECTORY_FIELDS) {
        if (row[field] !== undefined) safe[field] = row[field];
      }
      return safe;
    });
    return JSON.stringify(projected);
  } catch {
    return '[]';
  }
}

/**
 * registeredUsers 写入合并：行级并集 + 权限字段版本保护。
 *
 * 注册表行内没有 key/id，通用并集合并（mergeArrayDatasets）用不上，历史上走整键替换，
 * 于是一份陈旧副本（尤其是长期没拉到最新数据的子账号端、或干脆把写入拦下来的子账号会话）
 * 要么覆盖主账号刚改的权限，要么把别人刚建的账号整行擦掉。两条都表现为
 * 「另一个浏览器看不到新账号 / 权限改了不生效」。
 *
 * 规则：
 * 1) incoming 新增的行（服务端无同 username）一律采纳 —— 子账号在自己会话里建的子账号
 *    必须能落到服务端，否则新账号在其它浏览器登录时报「用户名或密码错误」。
 * 2) 同 username 按 _permTs 判定权限字段：incoming 不更新时沿用服务端的角色/独立权限/
 *    个人覆写/状态/所属分组，其余字段（手机号、备注、企业信息、lastLogin 等）仍以 incoming 为准。
 * 3) 密码凭据以服务端存量为准（读取下发已脱敏，客户端不带 passwordHash）；
 *    incoming 显式携带新明文密码时才丢掉继承的旧哈希，交给哈希阶段重算。
 * 4) 缩水保护：incoming 缺失的行默认保留，只有随 body 显式申报 removedIds 的 username
 *    才真正删除（且仅认可存量中确实存在的账号、限量），防陈旧副本整表擦除他人账号。
 */
// group/groupPermissions 一并纳入版本保护：账号管理编辑分组时会同步刷新注册表行的分组并推进
// _permTs，未推进版本的陈旧副本（长期没拉到最新数据的子账号端尤其常见）不得把分组镜像盖回旧值。
// 注：分组权限的展示与解析权威源仍是 accounts_<主账号> 行（见 client/utils/perm.ts readAccountGroup），
// 注册表这一份是跨端传播的镜像，两边同向只会减少漂移，不会改变生效口径。
const REGISTERED_USER_PERM_FIELDS = ['roles', 'customPermissions', 'permOverrides', 'displayName', 'status', 'accountStatus', 'group', 'groupPermissions', '_permTs'] as const;
const MAX_REGISTERED_USER_REMOVALS = 200;

export function mergeRegisteredUsersJson(existingJson: string, incomingJson: string, removedNames?: any): string {
  try {
    const existing = JSON.parse(existingJson);
    const incoming = JSON.parse(incomingJson);
    if (!Array.isArray(existing) || !Array.isArray(incoming)) return incomingJson;

    const existByName = new Map<string, any>();
    existing.forEach((u: any) => { if (u && u.username) existByName.set(String(u.username), u); });

    // 身份字段保护所需的两个集合：全量用户名（并集口径）与「被他人当作父账号」集合。
    // 身份（isSubAccount/parentAccount）决定租户数据归属与 resolvePerm 的解析分支：
    // 一旦被任意陈旧副本把主账号改写成子账号，主账号登录即走子账号角色层（roles 空）→
    // 供应商菜单全部被拒，表现为「主账号突然所有权限都没了」（真实事故：yichengxi60 被
    // 改写成 sub、parent 指向注册表里根本不存在的历史幽灵账号 'admin'）。
    const allNames = new Set<string>(existByName.keys());
    incoming.forEach((u: any) => { if (u && u.username) allNames.add(String(u.username)); });
    const referencedAsParent = new Set<string>();
    existing.forEach((u: any) => { if (u && u.parentAccount) referencedAsParent.add(String(u.parentAccount)); });

    // 显式删除只认可存量中确实存在的 username（交集 + 上限），防伪造超量删除
    const rmSet = new Set<string>();
    (Array.isArray(removedNames) ? removedNames : [])
      .slice(0, MAX_REGISTERED_USER_REMOVALS)
      .map((x: any) => String(x))
      .forEach((n: string) => { if (existByName.has(n)) rmSet.add(n); });

    const seen = new Set<string>();
    const out: any[] = [];
    for (const u of incoming) {
      if (!u || typeof u !== 'object') { out.push(u); continue; }
      const name = u.username ? String(u.username) : '';
      if (!name) { out.push(u); continue; }
      if (rmSet.has(name)) continue; // 显式删除：不再写入
      seen.add(name);
      const old = existByName.get(name);
      if (!old) { out.push(u); continue; } // 新增账号：采纳

      // 服务端为底：继承客户端看不到的 passwordHash 等字段，再由 incoming 覆盖
      const row: any = { ...old, ...u };
      const oldTs = Number(old._permTs) || 0;
      const newTs = Number(u._permTs) || 0;
      if (newTs <= oldTs) {
        REGISTERED_USER_PERM_FIELDS.forEach((f) => { if (old[f] !== undefined) row[f] = old[f]; });
      }
      // 身份字段守卫（见上方集合注释）：
      //  a) 主→子：一律拒绝（存量主账号不可能合法地变成子账号）；
      //  b) 子→主：仅作为污染修复通道放行——存量行父账号悬空（指向不存在的账号）
      //     且被其他行当作父账号引用时，才允许 incoming 把它恢复为主账号；
      //  c) 子→子改父：仅允许污染修复方向（旧父悬空/缺失）；旧父健在时的改父一律拒绝——
      //     把自建子账号改挂到他人主账号可让错桶迁移把攻击者控制的桶并入受害公司（并桶注入）。
      const oldIsSub = old.isSubAccount === true;
      const incIsSub = u.isSubAccount === true;
      const oldParent = old.parentAccount ? String(old.parentAccount) : '';
      const incParent = u.parentAccount ? String(u.parentAccount) : '';
      if (oldIsSub !== incIsSub || (oldIsSub && incParent !== oldParent)) {
        const oldDangling = oldIsSub && (!oldParent || !allNames.has(oldParent));
        const keepOldIdentity = () => { row.isSubAccount = old.isSubAccount; row.parentAccount = old.parentAccount; };
        if (!oldIsSub && incIsSub) keepOldIdentity();
        else if (oldIsSub && !incIsSub) { if (!(oldDangling && referencedAsParent.has(name))) keepOldIdentity(); }
        else if (!incParent || !allNames.has(incParent) || incParent === name || !oldDangling) keepOldIdentity();
      }
      // 客户端显式改密（明文）：丢掉继承的旧哈希，交给 hashRegisteredUsersJson 重算
      if (typeof u.password === 'string' && u.password && u.passwordHash === undefined) {
        delete row.passwordHash;
      }
      out.push(row);
    }

    // 服务端有、本次未携带且未申报删除的账号：保留（陈旧副本不得整表擦除）
    existing.forEach((old: any) => {
      if (!old || !old.username) return;
      const name = String(old.username);
      if (seen.has(name) || rmSet.has(name)) return;
      out.push(old);
    });

    return JSON.stringify(out);
  } catch { return incomingJson; }
}

/** 注册表内解析归属主账号（沿 parentAccount 上溯，环/断链就地返回） */
function registryRootOf(rows: Map<string, any>, username: string): string {
  let cur = username;
  const seen = new Set<string>();
  for (let i = 0; i < 10 && !seen.has(cur); i++) {
    seen.add(cur);
    const h = rows.get(cur);
    if (!h || h.isSubAccount !== true || !h.parentAccount) return cur;
    const next = String(h.parentAccount);
    if (!rows.has(next)) return cur;
    cur = next;
  }
  return cur;
}

/**
 * registeredUsers 写入收口（P0 安全加固）：
 * - 匿名：仅允许「新建行」（username 不在服务端存量），存量账号的任何修改（改密/_permTs/权限字段/状态）一律丢弃，
 *   删除申报也不接受——阻断匿名经 PUT /dataset 重置任意账号密码/覆写角色权限；注册新号仍匿名可用（业务需要）。
 * - 登录：仅本租户行（行 username=调用者本人/本行根账号=调用者 owner）可改；跨租户存量行丢弃（服务端版本保留）；
 *   删除申报同样裁剪到本租户。
 * 新建行准入（用户名长度/公司编号去重）仍由 filterRegisteredUsersCreations 承担，本函数只管「存量行修改权」。
 */
export function guardRegisteredUsersWrite(
  incomingJson: string,
  existingJson: string | null,
  user: SyncUser | null,
  removedNames: string[]
): { cleanJson: string; cleanRemoved: string[]; dropped: number } {
  const fallback = { cleanJson: incomingJson, cleanRemoved: user ? removedNames : [], dropped: 0 };
  try {
    const incoming = JSON.parse(incomingJson);
    if (!Array.isArray(incoming)) return fallback;
    const existing = new Map<string, any>();
    if (existingJson) {
      try {
        const old = JSON.parse(existingJson);
        if (Array.isArray(old)) old.forEach((u: any) => { if (u && u.username) existing.set(String(u.username), u); });
      } catch { /* ignore */ }
    }
    const inTenant = (name: string): boolean => {
      if (!user) return false;
      if (user.role === 'dev') return true; // 开发者后台可跨租户维护（客户领取/资料编辑）
      if (name === user.username) return true; // 本人行始终可改（个人资料/改密）
      // 仅主账号可改本租户其他行（用于子账号管理）；子账号只能改自己，
      // 杜绝子账号经 PUT registeredUsers 改主账号/兄弟账号的密码·权限·续期字段实现租户内接管
      const isMainAccount = !user.owner || user.username === user.owner;
      return isMainAccount && registryRootOf(existing, name) === (user.owner || user.username);
    };
    let dropped = 0;
    const clean = incoming.filter((u: any) => {
      if (!u || typeof u !== 'object' || !u.username) return true;
      const name = String(u.username);
      if (!existing.has(name)) return true; // 新建：匿名注册/租户内建号均放行，交后续准入校验
      const ok = inTenant(name);
      if (!ok) dropped++;
      return ok;
    });
    const cleanRemoved = user ? removedNames.filter(n => inTenant(String(n))) : [];
    return { cleanJson: JSON.stringify(clean), cleanRemoved, dropped };
  } catch { return fallback; }
}

/**
 * 注册表新建行准入校验（服务端权威去重 + 用户名规则 + 公司编号唯一）：
 * 1) 服务端无同 username 的新行：用户名必须为 8-20 位字母数字且不能包含下划线；
 * 2) 服务端已有同 username 且本次携带不同 _createTs 的创建标记：视为重复创建（含跨租户撞名），
 *    拒绝该行参与合并——否则后创建一方会覆盖先创建一方的密码与资料，表现为「新子账号登不上」；
 * 3) 新行的 companyNo 已被别的账号占用（存量或本批已采纳行）：拒绝创建。公司编号是跨公司
 *    合作关系的 key，两家共用一个编号会让商品/账单/额度全部串号；公司名称允许重复（两家不同公司
 *    恰好同名是合法场景），编号绝不允许。子账号不携 companyNo，不受此校验影响。
 * 同一创建事件的重传（_createTs 相同）与改密/编辑（无新 _createTs）不受影响。
 */
export function filterRegisteredUsersCreations(
  incomingJson: string,
  existingJson: string | null
): { cleanJson: string; rejected: { username: string; reason: string }[] } {
  try {
    const incoming = JSON.parse(incomingJson);
    if (!Array.isArray(incoming)) return { cleanJson: incomingJson, rejected: [] };
    const oldByName = new Map<string, any>();
    // 公司编号 → 占用账号（存量先入表，本批采纳的新行随后入表，因此批内撞号也能拦下）
    const noOwner = new Map<string, string>();
    // 法律主体识别码 → 主账号（营业执照/纳税人识别码；名称不参与唯一性判断）
    const taxOwner = new Map<string, string>();
    const taxIdOf = (row: any): string => String(
      row?.taxpayerCode || row?.creditCode || row?.unifiedSocialCreditCode || '',
    ).toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 64);
    try {
      const old = JSON.parse(existingJson || '[]');
      if (Array.isArray(old)) old.forEach((u: any) => {
        if (!u || !u.username) return;
        oldByName.set(String(u.username), u);
        const no = String(u.companyNo || '').trim();
        if (no && !noOwner.has(no)) noOwner.set(no, String(u.username));
        const taxId = taxIdOf(u);
        const isSub = u.isSubAccount === true || !!String(u.parentAccount || '').trim();
        if (taxId && !isSub && !taxOwner.has(taxId)) taxOwner.set(taxId, String(u.username));
      });
    } catch { /* ignore */ }
    const rejected: { username: string; reason: string }[] = [];
    const clean = incoming.filter((u: any) => {
      if (!u || typeof u !== 'object' || !u.username) return true;
      const name = String(u.username);
      const old = oldByName.get(name);
      if (!old) {
        const usernameCheck = validateTenantUsername(name);
        if (!usernameCheck.ok) {
          rejected.push({
            username: name,
            reason: `${usernameCheck.message}（服务端已拒绝创建）`,
          });
          return false;
        }
        const no = String(u.companyNo || '').trim();
        if (no) {
          const holder = noOwner.get(no);
          if (holder && holder !== name) {
            rejected.push({ username: name, reason: `公司编号 ${no} 已被其他公司占用，服务端已拒绝创建（请重新生成编号）` });
            return false;
          }
          noOwner.set(no, name);
        }
        const wantsSub = u.isSubAccount === true || !!String(u.parentAccount || '').trim();
        const taxId = taxIdOf(u);
        if (!wantsSub && taxId) {
          const holder = taxOwner.get(taxId);
          if (holder && holder !== name) {
            rejected.push({
              username: name,
              reason: `该营业执照/纳税人识别码已属于公司主账号 ${holder}，不能重复创建主账号，请使用子账号`,
            });
            return false;
          }
          taxOwner.set(taxId, name);
        }
        return true;
      }
      const inTs = Number(u._createTs) || 0;
      const oldTs = Number(old._createTs) || 0;
      if (inTs && inTs !== oldTs) {
        rejected.push({ username: name, reason: '用户名已存在（可能已被其他租户创建），服务端已拒绝重复创建' });
        return false;
      }
      const incomingTaxId = taxIdOf(u);
      const oldTaxId = taxIdOf(old);
      if (incomingTaxId && incomingTaxId !== oldTaxId) {
        const holder = taxOwner.get(incomingTaxId);
        if (holder && holder !== name) {
          rejected.push({
            username: name,
            reason: `该营业执照/纳税人识别码已属于公司主账号 ${holder}，不能绑定到第二个主账号`,
          });
          return false;
        }
        taxOwner.set(incomingTaxId, name);
      }
      return true;
    });
    return { cleanJson: JSON.stringify(clean), rejected };
  } catch { return { cleanJson: incomingJson, rejected: [] }; }
}

/** 业务角色白名单：registeredUsers 数据集行的 role 最终只允许这些令牌，dev/admin/root 等特权角色永不来自数据集 */
const BUSINESS_ROLE_TOKENS = new Set(['supplier', 'purchaser', 'factory', 'both']);

/**
 * 归一化「来自数据集/客户端」的角色：按逗号拆分，仅保留业务角色令牌（保序去重），
 * 剔除 dev/admin/root/superuser 及任何未知令牌；全部非法时回退最小业务角色 supplier。
 * 登录签发 JWT 与新建行准入共用此口径——杜绝匿名建 role=dev 行再登录为开发者。
 */
export function sanitizeDatasetRole(raw: any): string {
  const tokens = Array.from(new Set(
    String(raw == null ? '' : raw).split(',').map(t => t.trim().toLowerCase()).filter(Boolean)
  ));
  const kept = tokens.filter(t => BUSINESS_ROLE_TOKENS.has(t));
  if (!kept.length) return 'supplier';
  return kept.join(',');
}

/** 新建行不得自带的权限/租户内部字段：一律剥离，由服务端默认值或后续管理流程裁决 */
const FORBIDDEN_NEW_ROW_FIELDS = ['permOverrides', 'customPermissions', '_permTs', 'tenantId', 'owner', 'roles', 'accountStatus'] as const;
/** 自助注册允许的审核态白名单：其余（含客户端自赋的特权状态）回退默认「已审核」 */
const ALLOWED_NEW_ROW_STATUS = new Set(['已审核', '待审核', '正常']);

/**
 * 新建 registeredUsers 行身份清洗（P0 任务1：禁止匿名自定义 role/父账号/租户身份）：
 * 仅作用于「服务端存量中不存在的新行」；存量行的修改由 guardRegisteredUsersWrite + mergeRegisteredUsersJson 身份守卫负责。
 * 规则（fail-closed）：
 *  1) role 经 sanitizeDatasetRole 归一，永不产出 dev/admin；
 *  2) 权限/租户内部字段（permOverrides/customPermissions/_permTs/tenantId/owner/roles/accountStatus）一律剥离；
 *  3) 子账号身份：匿名一律剥离（只能建主账号）；登录用户建子账号时 parentAccount 强制等于其 JWT.owner，
 *     isSubAccount 由服务端据此重填——绝不采信客户端 parentAccount，杜绝挂到受害公司主账号下取得其数据归属；
 *     开发者后台（role=dev）可信，保留其显式身份（但仍禁止经数据集建 role=dev 行）；
 *  4) status 仅允许审核态白名单，其余回退「已审核」。
 */
export function sanitizeNewRegisteredUserRows(incomingJson: string, existingJson: string | null, user: SyncUser | null): string {
  try {
    const incoming = JSON.parse(incomingJson);
    if (!Array.isArray(incoming)) return incomingJson;
    const existingNames = new Set<string>();
    try {
      const old = JSON.parse(existingJson || '[]');
      if (Array.isArray(old)) old.forEach((u: any) => { if (u && u.username) existingNames.add(String(u.username)); });
    } catch { /* ignore */ }
    const isDev = !!user && user.role === 'dev';
    const callerOwner = user && !isDev ? String(user.owner || user.username) : '';
    const out = incoming.map((u: any) => {
      if (!u || typeof u !== 'object' || !u.username) return u;
      const name = String(u.username);
      if (existingNames.has(name)) return u; // 存量行不在此清洗（交写守卫/合并守卫）
      const row: any = { ...u };
      // 1) 角色归一：剔除 dev/admin/未知，永不产出特权角色
      row.role = sanitizeDatasetRole(row.role);
      // 2) 剥离权限/租户内部字段：新建行不得自带
      FORBIDDEN_NEW_ROW_FIELDS.forEach(f => { delete row[f]; });
      // 3) 子账号身份：非 dev 时 parentAccount 一律由服务端从 JWT.owner 推导；匿名只能建主账号
      if (!isDev) {
        const wantsSub = row.isSubAccount === true || (typeof row.parentAccount === 'string' && row.parentAccount.trim() !== '');
        if (wantsSub && callerOwner) {
          row.isSubAccount = true;
          row.parentAccount = callerOwner;
        } else {
          delete row.isSubAccount;
          delete row.parentAccount;
        }
      }
      // 4) 审核态白名单：防客户端自赋特权状态
      const st = String(row.status == null ? '' : row.status).trim();
      row.status = ALLOWED_NEW_ROW_STATUS.has(st) ? st : '已审核';
      return row;
    });
    return JSON.stringify(out);
  } catch { return incomingJson; }
}

/**
// ============ 注册表删除墓碑（防已删账号复活） ============

/**
 * 行级并集合并会让「任何一份陈旧副本的上传」复活已删除账号：declareShrink 只保护
 * 发起删除那一端的本次上传，其他浏览器的本地注册表仍含该行，下次任何写入触发上传时
 * 并集又把它补回服务端——表现为「账号管理里删了，负责人下拉/登录仍能看到」。
 * 服务端用墓碑记录被删 username 与删除时刻：合并时直接丢弃命中墓碑的陈旧行；
 * 仅当 _createTs 晚于删除时刻的同名重建才放行并清除墓碑。
 */
export const DELETED_USERS_LEDGER_KEY = 'sys_deleted_users';
const LEDGER_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** 丢弃陈旧副本复活的行：username 命中墓碑且 _createTs 不晚于删除时刻 */
export function filterResurrectedUsersJson(json: string, ledger: Record<string, number>): string {
  try {
    const list = JSON.parse(json);
    if (!Array.isArray(list)) return json;
    const out = list.filter((u: any) => {
      const name = u && u.username ? String(u.username) : '';
      if (!name || !(name in ledger)) return true;
      return (Number(u._createTs) || 0) > (Number(ledger[name]) || 0);
    });
    return JSON.stringify(out);
  } catch { return json; }
}

/** 维护墓碑：记入本次申报删除 + 清除同名重建 + 剪枝过期（90 天）；无变化返回 null */
export function applyDeletedUsersLedger(
  ledger: Record<string, number>,
  incomingJson: string,
  removedNames: string[],
  now = Date.now()
): Record<string, number> | null {
  const next: Record<string, number> = { ...ledger };
  let changed = false;
  for (const name of Object.keys(next)) {
    if (now - (Number(next[name]) || 0) > LEDGER_TTL_MS) { delete next[name]; changed = true; }
  }
  let incoming: any[] = [];
  try { const p = JSON.parse(incomingJson); if (Array.isArray(p)) incoming = p; } catch { /* ignore */ }
  removedNames.forEach(n => {
    if (n && next[n] === undefined) { next[n] = now; changed = true; }
  });
  incoming.forEach((u: any) => {
    const name = u && u.username ? String(u.username) : '';
    const createTs = Number(u && u._createTs) || 0;
    if (name && createTs && next[name] !== undefined && createTs > next[name]) { delete next[name]; changed = true; }
  });
  return changed ? next : null;
}

/**
 * 写入前处理 registeredUsers：
 * - 明文 password → bcrypt passwordHash，并从记录中删除 password
 * - 明文缺省时沿用服务端已有哈希（客户端拉到的记录本就没有密码凭据）
 * - 服务端存量明文密码顺带升级为哈希
 */
export async function hashRegisteredUsersJson(json: string, existingJson?: string | null): Promise<string> {
  let incoming: any;
  try { incoming = JSON.parse(json); } catch { return json; }
  if (!Array.isArray(incoming)) return json;

  const existingByName = new Map<string, any>();
  if (existingJson) {
    try {
      const old = JSON.parse(existingJson);
      if (Array.isArray(old)) old.forEach((u: any) => { if (u && u.username) existingByName.set(String(u.username), u); });
    } catch { /* ignore */ }
  }

  const out: any[] = [];
  for (const rec of incoming) {
    if (!rec || typeof rec !== 'object') { out.push(rec); continue; }
    const clone: any = { ...rec };
    const old = existingByName.get(String(clone.username || ''));
    const plain = typeof clone.password === 'string' ? clone.password : '';
    const oldHash = old && typeof old.passwordHash === 'string' && isBcryptHash(old.passwordHash) ? old.passwordHash : '';
    const oldPlain = old && typeof old.password === 'string' && !isBcryptHash(old.password) ? old.password : '';

    let hash = typeof clone.passwordHash === 'string' && isBcryptHash(clone.passwordHash) ? clone.passwordHash : '';
    if (!hash) {
      if (plain && !isBcryptHash(plain)) hash = await hashPassword(plain);
      else if (plain) hash = plain; // 客户端误传哈希本身
      else if (oldHash) hash = oldHash;
      else if (oldPlain) hash = await hashPassword(oldPlain);
    }
    delete clone.password;
    if (hash) clone.passwordHash = hash;
    out.push(clone);
  }
  return JSON.stringify(out);
}

// ============ 错桶防线：owner 后缀键的服务端准入 ============

/**
 * 租户规范键家族（后缀 = 数据归属账号）：后缀必须是已注册用户名，且数据真正归属其主账号。
 * 子账号被误判为主账号时（陈旧令牌/会话字段缺失）会把订单等写进「自己用户名」的独立桶，
 * 主账号永远拉不到那些键 —— 表现为「子账号有订单、主账号没有」。
 * 服务端在此做最后防线：子账号后缀键的写入一律重定向并入主账号桶并排空来源键，
 * 空后缀键（会话缺失期的污染键）一律拒写。
 */
const TENANT_OWNER_FAMILIES = [
  'pageData_', 'customers_', 'customerReceipts_', 'purchaser_suppliers_', 'purchaser_bills_',
  'sales_outbound_', 'reimbursement_', 'reimbursement_payments_', 'newstyle_progress_', 'newstyle_photo_',
  'newstyle_arrival_', 'newstyle_listing_', 'accounts_', 'account_groups_',
  // 店铺管理的数组型数据集：历史页面若在 owner 校正前挂载，会把子账号误当主账号写入。
  // 服务端启动迁移会把“子账号后缀桶”并回企业主账号桶，避免历史数据永久不可见。
  'shop_info_', 'shop_phone_list_', 'shop_profit_', 'business_license_', 'accounting_companies_',
  'sales_stats_', 'month_end_check_', 'month_end_ship_', 'month_end_return_',
  'withdrawal_record_', 'recharge_finance_manager_',
  'basic_data_product_recycle_bin_',
];

/** 键属于租户规范家族时返回其 owner 后缀（可能为空串=污染键），否则返回 null */
export function tenantFamilySuffix(key: string): string | null {
  for (const p of TENANT_OWNER_FAMILIES) {
    if (!key.startsWith(p)) continue;
    // pageData_ 是通用前缀（pageData_<页面slug>_<owner>，slug 自身含下划线/连字符），
    // 直接 slice 前缀会把「sales_order-manage_yichengxi60」当后缀——永远匹配不到用户名，
    // 导致订单桶的服务端重定向/启动迁移/就地修复全部静默失效（历史事故根因）。
    // 用户名不含下划线，owner 恒为最后一段；尾段为空即空 owner 污染键。
    if (p === 'pageData_') {
      const i = key.lastIndexOf('_');
      return i >= p.length - 1 ? key.slice(i + 1) : '';
    }
    return key.slice(p.length);
  }
  return null;
}

/** 空 owner 污染键：家族键的后缀为空（如 pageData_sales_order-manage_），一律拒写 */
export function isEmptyOwnerFamilyKey(key: string): boolean {
  return tenantFamilySuffix(key) === '';
}

/**
 * 跨租户删除申报白名单。
 *
 * pageData_sales_order-manage_ 不在严格私有前缀表里（采购商推单/额度链路按设计要写进
 * 供应商账号名下的键），所以任何登录账号都能对该家族发起「带 removedIds 的写入」。
 * 一份判定错误的成员清单（本机脏 registeredUsers 副本）就足以把别家公司的订单整桶
 * 搬走并排空来源桶——租户隔离不能只建在客户端的键名推导上。
 * 服务端对“他桶”删除申报只承认本人推送产生的行（行内 pushRef 形如 <订单键>@<采购商账号>）。
 * 同租户写入不走本函数，删除申报语义不变。
 */
export function foreignRemovableIds(existingJson: string | null | undefined, removedIds: any, writerNames: string[]): string[] {
  const names = new Set(writerNames.map((n) => String(n || '')).filter(Boolean));
  const claim = (Array.isArray(removedIds) ? removedIds : []).map((x: any) => String(x)).filter(Boolean);
  if (claim.length === 0 || names.size === 0) return [];
  let rows: any[] = [];
  try { const p = existingJson ? JSON.parse(existingJson) : []; if (Array.isArray(p)) rows = p; } catch { rows = []; }
  const refById = new Map<string, string>();
  rows.forEach((r: any) => {
    if (!r) return;
    const ref = String(r.pushRef || '');
    if (r.key) refById.set(String(r.key), ref);
    if (r.id) refById.set(String(r.id), ref);
  });
  return claim.filter((id) => {
    const ref = refById.get(id);
    if (ref === undefined) return false; // 存量里没有该行：他桶的删除申报一律不认
    const at = ref.lastIndexOf('@');
    return at > 0 && names.has(ref.slice(at + 1));
  });
}

/**
 * 行级并集合并（按 key||id 去重，incoming 覆盖同 id 行），并剔除 removedIds 申报删除的行。
 * 供「子账号错桶写入重定向到主账号桶」与「启动期错桶迁移」共用：
 * 调用方通过交换 existing/incoming 参数决定同 id 行谁优先。
 */
export function mergeRowsUnionJson(existingJson: string | null, incomingJson: string, removedIds?: string[]): string {
  const idOf = (r: any): string => (r && (r.key || r.id)) ? String(r.key || r.id) : '';
  const rm = new Set((Array.isArray(removedIds) ? removedIds : []).map((x: any) => String(x)));
  let existing: any[] = [];
  try { const p = existingJson ? JSON.parse(existingJson) : []; if (Array.isArray(p)) existing = p; } catch { existing = []; }
  let incoming: any[] = [];
  try { const p = JSON.parse(incomingJson); if (Array.isArray(p)) incoming = p; else return incomingJson; } catch { return incomingJson; }
  const byId = new Map<string, any>();
  const plain: any[] = [];
  existing.forEach((r) => { const id = idOf(r); if (!id) { plain.push(r); return; } if (!rm.has(id)) byId.set(id, r); });
  incoming.forEach((r) => { const id = idOf(r); if (!id) { plain.push(r); return; } if (!rm.has(id)) byId.set(id, r); });
  return JSON.stringify([...byId.values(), ...plain]);
}

/** registered_users 表：把存量明文密码升级为 bcrypt */
export async function upgradePlaintextUserTable(store: {
  getAllUsers: () => Promise<any[]>;
  updateUser: (patch: any, username: string) => Promise<any>;
}): Promise<number> {
  let upgraded = 0;
  try {
    const users = await store.getAllUsers();
    for (const u of users || []) {
      const pwd = String(u?.password || '');
      if (!pwd || isBcryptHash(pwd)) continue;
      const hash = await hashPassword(pwd);
      await store.updateUser({ password: hash }, String(u.username));
      upgraded++;
    }
  } catch (err: any) {
    console.error('[security] registered_users 明文密码升级失败:', err?.message || err);
  }
  return upgraded;
}
