// 店铺管理「负责人设置」共享契约（查看/编辑权限分离 + 组长联动 + 编辑门控）：
// - 负责人名单存 shopmgr_managers_<owner>（{ username, view, edit } 数组；历史 string[] 兼容为 view/edit 均 true）；
// - 主账号（管理员）始终豁免；名单为空时所有人可见可编辑全部（向后兼容）；
// - 查看权限：可看全部店铺数据；组长（分组统计分组设置）额外可见本组组员的店铺；其余成员仅见自己负责的店铺；
// - 编辑权限：可编辑/删除他人店铺数据；仅查看权限者只能操作自己负责/创建的数据；
// 生效页面：店铺列表、月末盘点、月利润表、提现/充值。
import { safeSetItem } from './storageQuota';
import { getCurrentUserDisplayName } from './billLog';

export interface ShopManagerPerm { username: string; view: boolean; edit: boolean; }

interface OpsGroupDef { id: string; name: string; leader: string; members: string[]; }

const managersKey = (owner: string) => `shopmgr_managers_${owner}`;

export const getCurrentUsername = (): string => localStorage.getItem('username') || '';

export const isShopScopeAdmin = (): boolean => localStorage.getItem('isSubAccount') !== 'true';

const loadPersonSource = (owner: string): any[] => {
  const out: any[] = [];
  try {
    const accounts = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]');
    if (Array.isArray(accounts)) out.push(...accounts);
  } catch { /* ignore */ }
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    if (Array.isArray(users)) {
      users.forEach((u: any) => {
        if (!out.some(a => String(a.username || '') === String(u.username || ''))) out.push(u);
      });
    }
  } catch { /* ignore */ }
  return out;
};

const personAliasesOf = (user: any): string[] => Array.from(new Set([
  user?.username, user?.displayName, user?.contactPerson, user?.person, user?.name, user?.companyName,
].map(v => String(v || '').trim()).filter(Boolean)));

/** 店铺负责人统一保存 username；历史数据中的姓名会反查为账号。 */
export const resolveShopPersonUsername = (owner: string, person?: string): string => {
  const value = String(person || '').trim();
  if (!value) return '';
  const user = loadPersonSource(owner).find(u => personAliasesOf(u).includes(value));
  return String(user?.username || value);
};

/** 负责人字段显示姓名；找不到成员时兼容显示历史姓名。 */
export const resolveShopPersonDisplayName = (owner: string, person?: string): string => {
  const value = String(person || '').trim();
  if (!value) return '';
  const user = loadPersonSource(owner).find(u =>
    String(u?.username || '') === value || personAliasesOf(u).includes(value)
  );
  return String(
    user?.displayName || user?.contactPerson || user?.person || user?.name ||
    user?.companyName || user?.username || value
  );
};

/**
 * 统计前把店铺负责人统一规范为账号。
 * 只规范化内存副本，不写回原始店铺数据；历史姓名与账号混存时也能按同一账号聚合。
 */
export const normalizeShopPersonsToUsernames = <T extends { person?: string }>(
  owner: string,
  shops: T[],
): T[] => shops.map(shop => ({
  ...shop,
  person: resolveShopPersonUsername(owner, shop.person),
}));

// 读取负责人权限（历史 string[] 名单兼容为 view/edit 均 true）
export const loadShopManagerPerms = (owner: string): ShopManagerPerm[] => {
  try {
    const data = JSON.parse(localStorage.getItem(managersKey(owner)) || '[]');
    if (!Array.isArray(data)) return [];
    return data
      .map((d: any) => typeof d === 'string'
        ? { username: d, view: true, edit: true }
        : { username: String((d && d.username) || ''), view: !!(d && d.view), edit: !!(d && d.edit) })
      .filter(p => p.username);
  } catch { return []; }
};

export const saveShopManagerPerms = (owner: string, perms: ShopManagerPerm[]) => {
  const key = managersKey(owner);
  const json = JSON.stringify(perms);
  safeSetItem(key, json);
  safeSetItem(`${key}_ts`, String(Date.now()));
};

export const getShopManagerPerm = (owner: string, username: string): ShopManagerPerm | null =>
  loadShopManagerPerms(owner).find(p => p.username === username) || null;

// 查看权限：主账号 / 未设置负责人 / 勾选查看
export const canViewAllShops = (owner: string): boolean => {
  if (isShopScopeAdmin()) return true;
  const perms = loadShopManagerPerms(owner);
  if (perms.length === 0) return true;
  const p = perms.find(x => x.username === getCurrentUsername());
  return !!p && p.view;
};

// 编辑权限：主账号 / 未设置负责人 / 勾选编辑
export const canEditAllShops = (owner: string): boolean => {
  if (isShopScopeAdmin()) return true;
  const perms = loadShopManagerPerms(owner);
  if (perms.length === 0) return true;
  const p = perms.find(x => x.username === getCurrentUsername());
  return !!p && p.edit;
};

// 分组设置（业绩分析-分组统计）：合并多平台存储键
export const loadOpsGroups = (owner: string): OpsGroupDef[] => {
  const keys = ['dev_ops_groups', `supplier_analytics_${owner}_ops_groups`, `purchaser_analytics_${owner}_ops_groups`, `factory_analytics_${owner}_ops_groups`];
  const out: OpsGroupDef[] = [];
  const seen = new Set<string>();
  keys.forEach(k => {
    try {
      const arr = JSON.parse(localStorage.getItem(k) || '[]');
      if (Array.isArray(arr)) arr.forEach((g: any) => {
        if (g && g.id && !seen.has(g.id)) {
          seen.add(g.id);
          out.push({ id: g.id, name: g.name || '', leader: g.leader || '', members: Array.isArray(g.members) ? g.members : [] });
        }
      });
    } catch { /* ignore */ }
  });
  return out;
};

// 组长可查看的组员名单
export const getLeaderMemberNames = (owner: string, displayName: string): string[] =>
  loadOpsGroups(owner).filter(g => g.leader === displayName).reduce((a, g) => a.concat(g.members), [] as string[]);

// 当前用户可见店铺（查看权限→全部；否则自己 + 本组组员）
export const scopeShops = <T extends { person?: string }>(owner: string, shops: T[]): T[] => {
  if (canViewAllShops(owner)) return shops;
  const me = getCurrentUsername();
  const allowed = new Set<string>([me]);
  getLeaderMemberNames(owner, getCurrentUserDisplayName())
    .forEach(n => allowed.add(resolveShopPersonUsername(owner, n)));
  return shops.filter(s => allowed.has(resolveShopPersonUsername(owner, s.person)));
};

// 按可见店铺集合过滤店铺维度业务记录（shopId 优先匹配，缺失时按 shopName 匹配）
export const scopeShopRecords = <T extends { shopId?: string; shopName?: string }>(owner: string, shops: { key: string; shopName: string; person?: string }[], recs: T[]): T[] => {
  if (canViewAllShops(owner)) return recs;
  const visible = scopeShops(owner, shops);
  const ids = new Set(visible.map(s => s.key));
  const names = new Set(visible.map(s => s.shopName));
  return recs.filter(r => {
    if (r.shopId) return ids.has(r.shopId);
    return r.shopName ? names.has(r.shopName) : false;
  });
};

// ===================== 负责人身份别名匹配 =====================
// 陷阱：ShopListPage 负责人选择存的是 acc.displayName || acc.person || acc.username（显示名），
// 而登录会话 localStorage.username 是账号名——直接 shop.person === username 比较永假，
// 提现任务等「仅负责人弹窗」的判定全部失效。凡是要把 shop.person 与当前用户比对的场景，
// 都必须用本别名集合匹配（accounts_<owner> 与 registeredUsers 均已入同步白名单，负责人电脑可解析）。

/** 当前登录用户的全部身份别名（username + 各来源显示名） */
export const getCurrentUserAliases = (owner: string): string[] => {
  const username = getCurrentUsername();
  if (!username) return [];
  const aliases = new Set<string>([username]);
  try {
    const accounts = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]');
    const acc = accounts.find((a: any) => a.username === username);
    if (acc) [acc.displayName, acc.person, acc.contactPerson].forEach((v: any) => v && aliases.add(String(v)));
  } catch { /* ignore */ }
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const user = users.find((u: any) => u.username === username);
    if (user) [user.displayName, user.contactPerson, user.companyName].forEach((v: any) => v && aliases.add(String(v)));
  } catch { /* ignore */ }
  return Array.from(aliases);
};

/** shop.person 是否指向当前登录用户（兼容存显示名与存 username 两种历史口径） */
export const isShopPersonMe = (owner: string, person?: string): boolean =>
  !!person && getCurrentUserAliases(owner).includes(person);

/** 把 shop.person（显示名或账号名）反查为 username，供 Web Push 按账号定向推送 */
export const resolvePersonToUsername = (owner: string, person: string): string => {
  return resolveShopPersonUsername(owner, person);
};

// 编辑门控：编辑权限→全部；否则仅本人负责/创建的记录
export const canEditShopData = (owner: string, person?: string, creator?: string): boolean => {
  if (canEditAllShops(owner)) return true;
  const username = getCurrentUsername();
  const displayName = getCurrentUserDisplayName();
  return isShopPersonMe(owner, person) || (!!creator && (creator === username || creator === displayName));
};

// 删除门控：仅店铺负责人本人可删除该店铺（主账号始终豁免）；
// 编辑权限不再附带删除权——负责人名单里的 edit 勾选者/未设置名单时的普通账号均不可删他人店铺
export const canDeleteShop = (owner: string, person?: string): boolean => {
  if (isShopScopeAdmin()) return true;
  return isShopPersonMe(owner, person);
};
