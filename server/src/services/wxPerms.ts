/**
 * 小程序侧权限解析（网页版 utils/perm.ts PERM_V2 菜单点链路的服务端移植）
 * - 权限数据本身存在客户端 localStorage，但相关键（registeredUsers / roles_ / role_permsettings_ /
 *   preset_role_overrides_ / user_perm_overrides_ / dev_customer_*）都在 syncGuard 白名单里随端同步入库，
 *   因此服务端可以按同一条解析链复算，无需小程序上传任何权限信息（防伪造）。
 * - 只解析「菜单点」（形如 production/production-pending-stats）；功能点/字段点手机端用不到，不移植。
 * - 解析优先级（与网页版严格一致，不得调整顺序）：
 *   用户显式覆写 → 开发者客户层（显式禁止 / 白名单 + 版本哨兵兼容） → 主账号 bypass →
 *   分组三态 → 角色三态（deny 优先） → legacy 角色/独立权限白名单 → 新增菜单默认放行哨兵
 */
import { store } from '../database/store';
import { resolveCompanyRoot } from './storageUsage';

async function readRows(key: string): Promise<any[]> {
  try {
    const row = await store.getDataset(key);
    const parsed = row ? JSON.parse(row.dataset_json || '[]') : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
async function readJson(key: string): Promise<any> {
  try {
    const row = await store.getDataset(key);
    return row ? JSON.parse(row.dataset_json || 'null') : null;
  } catch {
    return null;
  }
}

/**
 * 供应商平台菜单点（与网页版 config/permRegistry.ts PERM_MENUS.supplier 全量菜单点同口径）
 * 原仅覆盖看板相关 12 键，导致小程序补全子菜单映射后 perms[k] 为 undefined 会被 fail-closed 全隐藏；
 * 现按小程序 CHILD_MENU_KEYS 所需补齐，Web 端加菜单时须同步此表（架构收口阶段改为自动生成）。
 */
export const SUPPLIER_MENU_KEYS = [
  // 电商常用
  'ecommerce/progress', 'ecommerce/shop-management', 'ecommerce/opportunity',
  'ecommerce/warehouse-stats', 'ecommerce/manage',
  // 基础数据
  'basic-data/product-list', 'basic-data/mold',
  // 客户管理
  'customer/customer-info', 'customer/bill-detail', 'customer/reconciliation',
  // 销售管理
  'sales/order-manage', 'sales/print-picking',
  // 生产管理
  'production/production-pending-stats', 'production/production-order',
  'production/processing-order', 'production/purchase-requisition',
  'production/workflow-templates', 'production/production-schedule',
  // 库存管理
  'inventory/prod-in-stats', 'inventory/purchase-receiving',
  'inventory/inventory-check', 'inventory/inventory-outbound',
  // 财务管理（含日常记账，与 Web 财务菜单点一起管）
  'finance/boss-dashboard', 'finance/bank-account', 'finance/daily-bookkeeping',
  'finance/reimbursement', 'finance/payment-request',
  'finance/general-ledger', 'finance/simple-ledger',
  // 人事管理
  'hr-manage/attendance', 'hr-manage/salary', 'hr-manage/employee',
  'hr-manage/shift', 'hr-manage/leave', 'hr-manage/resigned',
];
/**
 * 采购商平台「供应商」分组菜单点（网页版 PERM_MENUS.purchaser 的 suppliers 分组）。
 * 加工厂列表（purchaser/suppliers/factory-list）小程序未实现，不下发。
 */
export const PURCHASER_MENU_KEYS = [
  'purchaser/suppliers/list',
  'purchaser/suppliers/cooperation',
  'purchaser/suppliers/bill',
  'purchaser/suppliers/reconciliation',
];
const isMenuPoint = (key: string): boolean => SUPPLIER_MENU_KEYS.includes(key);
/** 菜单点所属平台：采购商键以 purchaser/ 为前缀，其余按供应商平台处理 */
const scopeOf = (key: string): 'supplier' | 'purchaser' => (key.startsWith('purchaser/') ? 'purchaser' : 'supplier');

/**
 * 开发者白名单层的版本哨兵兼容（网页版 utils/devPerms.ts isPermAllowed 的服务端移植）。
 * 白名单保存于某菜单上线之前（数组里没有该哨兵标记）时，该菜单点默认放行，
 * 否则会被历史勾选快照误杀。原先只移植了本看板涉及的 3 个分组，
 * 现补全为与网页版一致的 V2~V19 全量（对既有供应商键行为不变，仅新增采购商键的兼容）。
 */
const PERM_V2 = '__v2';
const SENTINEL_DEFAULT_GROUPS: { sentinel: string; keys: string[] }[] = [
  { sentinel: '__v3', keys: ['finance/daily-bookkeeping', 'purchaser/finance/daily-bookkeeping', 'factory/finance/daily-bookkeeping'] },
  { sentinel: '__v4', keys: ['finance/reimbursement', 'purchaser/finance/reimbursement', 'factory/finance/reimbursement'] },
  { sentinel: '__v5', keys: ['hr-manage/attendance', 'hr-manage/salary', 'hr-manage/employee', 'hr-manage/shift', 'hr-manage/leave', 'finance/payment-request', 'purchaser/finance/payment-request'] },
  { sentinel: '__v6', keys: ['finance/other-currency', 'finance/general-ledger', 'purchaser/finance/other-currency', 'purchaser/finance/general-ledger', 'factory/finance/other-currency', 'factory/finance/general-ledger'] },
  { sentinel: '__v7', keys: ['finance/simple-ledger', 'purchaser/finance/simple-ledger', 'factory/finance/simple-ledger'] },
  { sentinel: '__v8', keys: [
    'finance/bank-account', 'finance/daily-bookkeeping', 'finance/reimbursement',
    'finance/payment-request', 'finance/reconciliation', 'finance/shop-management',
    'finance/other-currency', 'finance/general-ledger', 'finance/simple-ledger', 'customer/reconciliation',
    'purchaser/finance/bank-account', 'purchaser/finance/daily-bookkeeping', 'purchaser/finance/reimbursement',
    'purchaser/finance/payment-request', 'purchaser/finance/reconciliation', 'purchaser/finance/shop-management',
    'purchaser/finance/other-currency', 'purchaser/finance/general-ledger', 'purchaser/finance/simple-ledger', 'purchaser/suppliers/reconciliation',
    'factory/finance/bank-account', 'factory/finance/daily-bookkeeping', 'factory/finance/reimbursement',
    'factory/finance/other-currency', 'factory/finance/general-ledger', 'factory/finance/simple-ledger',
  ] },
  { sentinel: '__v9', keys: ['newstyle/progress', 'purchaser/newstyle/progress'] },
  { sentinel: '__v10', keys: ['brandauth/manage', 'brandauth/authorized', 'brandauth/own', 'purchaser/brandauth/manage', 'purchaser/brandauth/mycerts'] },
  { sentinel: '__v11', keys: ['ecommerce/warehouse-stats'] },
  { sentinel: '__v12', keys: ['purchaser/ecommerce/warehouse-stats'] },
  { sentinel: '__v13', keys: [
    'production/processing-order', 'production/purchase-requisition', 'production/workflow-templates',
    'settings/expense-fee', 'basic-data/mold',
    'jst/api-order', 'jst/api-inventory', 'jst/api-product', 'jst/api-logistics',
    'jst/api-outbound', 'jst/api-shop', 'jst/api-logistics-company',
    'jst/data-shop-product', 'jst/data-order', 'jst/data-inventory', 'jst/data-outbound',
  ] },
  { sentinel: '__v14', keys: [
    'ecommerce/progress', 'ecommerce/shop-management', 'ecommerce/opportunity',
    'ecommerce/warehouse-stats', 'ecommerce/manage',
    'purchaser/ecommerce/progress', 'purchaser/ecommerce/shop-management',
    'purchaser/ecommerce/warehouse-stats', 'purchaser/ecommerce/manage',
  ] },
  { sentinel: '__v15', keys: ['finance/invoice-apply'] },
  { sentinel: '__v16', keys: ['hr-manage/resigned'] },
  { sentinel: '__v17', keys: ['finance/boss-dashboard', 'purchaser/finance/boss-dashboard'] },
  { sentinel: '__v18', keys: ['basic-data/image-space'] },
  { sentinel: '__v19', keys: ['production/production-pending-stats'] },
  // __v20 是网页版权限面板的补勾迁移标记，不参与放行判定；
  // 日常记账的历史兼容已由上方 __v3/__v8 覆盖，服务端无需重复登记
];
/** 电商常用/对账菜单键迁移（旧键 → 新键）：白名单含旧键时新键也放行 */
const KEY_MIGRATION: Record<string, string> = {
  'newstyle/progress': 'ecommerce/progress',
  'brandauth/manage': 'ecommerce/manage',
  'finance/shop-management': 'ecommerce/shop-management',
  'purchaser/newstyle/progress': 'purchaser/ecommerce/progress',
  'purchaser/brandauth/manage': 'purchaser/ecommerce/manage',
  'purchaser/finance/shop-management': 'purchaser/ecommerce/shop-management',
  'finance/reconciliation': 'customer/reconciliation',
  'purchaser/finance/reconciliation': 'purchaser/suppliers/reconciliation',
};
const REVERSE_MIGRATION: Record<string, string> = {};
Object.entries(KEY_MIGRATION).forEach(([oldK, newK]) => { REVERSE_MIGRATION[newK] = oldK; });

/** 开发者白名单是否放行该菜单点（wl 为已剔除 PERM_V* 标记的清单） */
const devWhitelistAllowed = (wl: string[], key: string): boolean => {
  // 商机市场为平台级撮合入口，不受客户菜单权限白名单限制（与网页版一致）
  if (key.startsWith('market/') || key.includes('/market/') || key === 'ecommerce/opportunity') return true;
  if (wl.includes(key)) return true;
  // 旧版数据（无 __v2 标记）中缺失的采购商/加工厂键视为默认放行
  if (!wl.includes(PERM_V2) && (key.startsWith('purchaser/') || key.startsWith('factory/'))) return true;
  if (SENTINEL_DEFAULT_GROUPS.some(g => g.keys.includes(key) && !wl.includes(g.sentinel))) return true;
  const old = REVERSE_MIGRATION[key];
  if (old && wl.includes(old)) return true;
  return false;
};

/**
 * 角色层兜底默认放行清单（网页版 perm.ts 第 3.2 步之后直接判 PERM_V18_DEFAULT_KEYS ∪ PERM_V19_DEFAULT_KEYS，
 * 不看哨兵）——注意与上面的哨兵分组不是同一集合，不得合用
 */
const ROLE_LAYER_DEFAULT_KEYS = ['basic-data/image-space', 'production/production-pending-stats'];

/** 预设角色（网页版 config/permissions.ts presetRoles）：name 为角色名（用户挂的是名字），
 *  permissions 用模块通配展开，等价于该角色 children 全量权限点 */
const PRESET_ROLES: { key: string; name: string; permissions: string[] }[] = [
  { key: 'role-all', name: '全部权限', permissions: ['*'] },
  { key: 'role-production', name: '生产管理', permissions: ['basic-data/*', 'production/*', 'inventory/*'] },
  { key: 'role-sales', name: '销售管理', permissions: ['customer/*', 'sales/*', 'dashboard/*'] },
  { key: 'role-finance', name: '财务管理', permissions: ['finance/*', 'dashboard/*'] },
  { key: 'role-purchase', name: '采购与库存', permissions: ['inventory/*', 'basic-data/*', 'production/*'] },
];

const matchAny = (list: string[], key: string): boolean =>
  list.some(p => p === '*' || p === key || (p.endsWith('/*') && key.startsWith(p.slice(0, -1))));

export interface PermSubject {
  username: string;
  /** 归属主账号（数据键后缀） */
  owner: string;
  isSub: boolean;
  /** 角色三态/自定义角色存储键基座：子账号取父账号 */
  base: string;
  roles: string[];
  customPermissions: string[];
  group: string;
}

/** 解析账号身份：子账号判定与角色基座与网页版 getRolesStorageKey 同口径 */
export async function loadPermSubject(username: string): Promise<PermSubject> {
  const [users, owner] = await Promise.all([readRows('registeredUsers'), resolveCompanyRoot(username).catch(() => username)]);
  const row: any = users.find((u: any) => u && u.username === username) || {};
  const isSub = row.isSubAccount === true || (!!owner && username !== owner);
  const base = isSub ? String(row.parentAccount || owner || username) : username;
  let group = '';
  try {
    const accs = await readJson(`accounts_${base}`);
    if (Array.isArray(accs)) group = String(accs.find((a: any) => a && a.username === username)?.group || '');
  } catch { /* ignore */ }
  return {
    username,
    owner: owner || username,
    isSub,
    base,
    roles: Array.isArray(row.roles) ? row.roles.map(String) : [],
    customPermissions: Array.isArray(row.customPermissions) ? row.customPermissions.map(String) : [],
    group,
  };
}

/** 菜单点可见性判定（按 key 前缀自动区分平台，与网页版 resolvePerm(scope) 等价：
 *  purchaser/* 走 scope='purchaser'，其余走 scope='supplier'） */
export async function canViewMenu(subject: PermSubject, key: string): Promise<boolean> {
  const { username, base, isSub } = subject;
  // 1) 账号个人三态覆写（独立小键权威，回退注册表镜像字段）
  let ov: any = await readJson(`user_perm_overrides_${username}`);
  if (!ov || typeof ov !== 'object' || Array.isArray(ov)) {
    const users = await readRows('registeredUsers');
    ov = users.find((u: any) => u && u.username === username)?.permOverrides || {};
  }
  if (ov[key] === 'allow') return true;
  if (ov[key] === 'deny') return false;

  // 2) 开发者客户层：显式禁止 → 拒绝；白名单存在且未列入 → 拒绝（旧快照缺新菜单键时按哨兵放行）
  const devDeny = await readJson(`dev_customer_deny_${username}`);
  if (Array.isArray(devDeny) && devDeny.includes(key)) return false;
  const devWlRaw = await readJson(`dev_customer_perms_${username}`);
  if (Array.isArray(devWlRaw)) {
    const wl = devWlRaw.filter(k => typeof k === 'string' && !k.startsWith('PERM_V'));
    if (!devWhitelistAllowed(wl, key)) return false;
  }

  // 3) 主账号不受角色层限制
  if (!isSub) return true;

  const [settingsAll, customRoles, presetOverrides] = await Promise.all([
    readJson(`role_permsettings_${base}`), readJson(`roles_${base}`), readJson(`preset_role_overrides_${base}`),
  ]);
  const settings: Record<string, Record<string, string>> = settingsAll && typeof settingsAll === 'object' ? settingsAll : {};
  // 3.0) 分组三态（账号管理-分组权限配置）
  if (subject.group) {
    const gst = settings[`__group__${subject.group}`]?.[key];
    if (gst === 'deny') return false;
    if (gst === 'allow') return true;
  }
  // 3.1) 角色三态：任一 deny 即拒，否则任一 allow 即放行（预设覆盖表先套用）
  const overrideOf: Record<string, string[]> = {};
  (Array.isArray(presetOverrides) ? presetOverrides : []).forEach((o: any) => {
    if (o && o.key && Array.isArray(o.permissions)) overrideOf[o.key] = o.permissions.map(String);
  });
  const presets = PRESET_ROLES.map(p => (overrideOf[p.key] ? { ...p, permissions: overrideOf[p.key] } : p));
  const allRoles = [
    ...presets,
    ...(Array.isArray(customRoles) ? customRoles : []),
  ];
  const permsOf = (name: string): string[] => {
    const role: any = allRoles.find((r: any) => r && r.name === name);
    return role && Array.isArray(role.permissions) ? role.permissions.map(String) : [];
  };
  // 同组全拒推导：历史角色快照早于新菜单点上线时不会包含新键；
  // 若该角色对同组所有其他已登记菜单点均显式 deny，则新增键同样视为 deny（避免「关了整组权限却仍可见」）
  const groupPrefix = key.slice(0, key.indexOf('/') + 1);
  const siblingKeys = isMenuPoint(key)
    ? SUPPLIER_MENU_KEYS.filter(k => k !== key && k.startsWith(groupPrefix))
    : [];
  let roleAllow = false;
  for (const name of subject.roles) {
    const role: any = allRoles.find((r: any) => r && r.name === name);
    if (!role) continue;
    const roleSetting: Record<string, string> = settings[role.key] || {};
    const st = roleSetting[key];
    if (st === 'deny') return false;
    if (st === 'allow') roleAllow = true;
    if (!st && siblingKeys.length > 0 && siblingKeys.every(k => roleSetting[k] === 'deny')) return false;
  }
  if (roleAllow) return true;
  // 3.2) legacy 白名单：角色 permissions ∪ 独立分配权限；菜单点未列入即不可见。
  //      网页版 resolvePerm 只对「供应商菜单点 + supplier 作用域」套用此层，
  //      采购商菜单点（scope='purchaser'）在角色三态之后直接默认放行——此处必须同口径，
  //      否则采购商子账号会被供应商角色白名单误杀。
  if (scopeOf(key) === 'purchaser') return true;
  const merged: string[] = [];
  subject.roles.forEach(n => merged.push(...permsOf(n)));
  merged.push(...subject.customPermissions);
  if (matchAny(merged, key)) return true;
  // 3.3) 旧角色快照早于该菜单上线时默认放行（与网页版一致：此层不看哨兵，只看键是否在新增菜单默认清单里）
  return isMenuPoint(key) && ROLE_LAYER_DEFAULT_KEYS.includes(key);
}

/** 批量判定（看板一次请求内复用同一身份，避免重复读注册表） */
export async function canViewMenus(username: string, keys: string[]): Promise<Record<string, boolean>> {
  const subject = await loadPermSubject(username);
  const out: Record<string, boolean> = {};
  for (const k of keys) out[k] = await canViewMenu(subject, k);
  return out;
}
