import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { store } from '../database/store';
import { filterLedgerRows } from '../services/deleteLedger';
import {
  readBusinessRecordsForLegacyKey,
  replaceBusinessRecordsFromLegacyRows,
} from '../services/business-records';
import {
  isGenericRecordKey,
  readGenericRecordsAsLegacy,
  replaceGenericRecordsFromLegacy,
} from '../services/generic-sync';
import { touchMetaCache } from './sync.routes';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import { listMolds } from '../database/mold-store';
import { buildSnapshot } from './cooperation.routes';
import { listBoundPurchasers, listCoopAppsFor } from '../database/cooperation-store';
// 新款进度权威真表：小程序读写必须与 Web /api/newstyle/* 同源，否则小程序新增在网页端看不到
import { listNewStyleRows, upsertNewStyleRow, NewStyleDataset } from '../database/newstyle-store';
import { verifyJWT, verifyCredentials, issueToken, isCredentialAccountDisabled, JWTPayload } from './auth.routes';
import { sanitizeDatasetRole } from '../middleware/syncGuard';
import { getJwtSecret } from '../utils/jwtSecret';
import { resolveCompanyRoot } from '../services/storageUsage';
import { getTokenVersion, bumpTokenVersion } from '../services/authVersions';
import { getTenantIdentity } from '../services/tenantIdentity';
import { notifyReimbursementChanges } from '../services/printReimbursementNotifications';
import { businessDateDash, businessDateTime, businessDateTimeSec, businessDateCompact } from '../utils/businessDate';
import { makeConvId, getHistory as chatHistory, saveMessage as chatSaveMessage, markConvRead as chatMarkRead, getConversations as chatConvs, getUnreadCount as chatUnread } from '../ws/chat-store';
import { isUserOnline, pushSavedToRecipient } from '../ws/chat-ws';
import { checkChatContent, blockReason } from '../utils/chatFilter';
import { canViewMenus, SUPPLIER_MENU_KEYS as WX_MENU_KEYS, PURCHASER_MENU_KEYS as WX_PURCHASER_MENU_KEYS } from '../services/wxPerms';
import { loadPendingStats, loadSalesMetrics, loadBankMetrics } from '../services/wxDashboard';
import { supplierPaySummary, customerCreditSummary, buildServerPartyIndex } from '../services/analytics';
import { matchSupplierPayStats } from '../services/supplierPayMatch';
import { listDecoratedListings, mergeQuote } from '../services/market-listings';
import { mergeBomLayers, normalizeBom, productBomDatasetKeys } from '../services/bomLayers';
import {
  listReconciliationRecordsForRole,
  reconcileRecordTargetKey,
} from '../services/reconciliation-records';
import {
  applyReconciliationWorkflowAction,
  isReconciliationHistoryRecord,
} from '../services/reconciliation-workflow';

dotenv.config();

/**
 * 微信小程序后端接口
 * - 登录链路：wx.login code → code2session 换 openid → 查绑定表（settings: wx_openid_bindings）
 *   已绑定直接签发与网页同口径的 JWT；未绑定返回 10 分钟有效的 bindToken 走账号密码绑定。
 * - 审批读写：直接对 dataset_store 做「读-改-写」行级更新（只改目标行字段），
 *   Web 端下次 pull 按「服务端行优先」的行级并集收敛，与现有 sync 架构兼容。
 * - 审核权限与网页同口径：主账号（owner）豁免；子账号须命中负责人名单
 *   （reimbursement_managers_<owner>.review / payment_request_managers_<owner>.review）。
 */

const JWT_SECRET = getJwtSecret();
const WX_APPID = process.env.WX_APPID || '';
const WX_SECRET = process.env.WX_SECRET || '';
// 网页扫码登录（微信开放平台网站应用）：与小程序同属一个开放平台账号时 UnionID 互通
const WX_WEB_APPID = process.env.WX_WEB_APPID || '';
const WX_WEB_SECRET = process.env.WX_WEB_SECRET || '';
const WX_WEB_CALLBACK = process.env.WX_WEB_CALLBACK || 'https://www.xns114.com/api/wx/web/qr/callback';
const BIND_KEY = 'wx_openid_bindings';

const router = Router();

// ============ 工具 ============
/**
 * 读数组型数据集。三条通道按优先级判定，必须与网页端读取口径一致，否则小程序写进去的数据网页端看不到：
 *  1) 记录级业务表（products/orders/bills/purchases）—— 网页端走 /api/bizdata
 *  2) 通用记录表（inventory_check_ / stock_change_log_ 等）—— 网页端走 /api/records
 *  3) 旧 dataset_store 整表 JSON —— 网页端走 /api/sync/dataset
 * 历史缺陷：原先只判 1) 与 3)，导致 inventory_check_ / stock_change_log_ 落进 3)，
 * 而网页端是从 2) 读的，于是「小程序盘点成功、网页端既看不到盘点单也看不到库存变化」。
 */
async function readRows(key: string): Promise<any[]> {
  try {
    const recordRows = await readBusinessRecordsForLegacyKey(key);
    if (recordRows !== null) return recordRows;
    if (isGenericRecordKey(key)) {
      const generic = await readGenericRecordsAsLegacy(key);
      if (generic) {
        const parsedGeneric = JSON.parse(generic.json || '[]');
        return Array.isArray(parsedGeneric) ? parsedGeneric : [];
      }
    }
    const row = await store.getDataset(key);
    if (!row) return [];
    const parsed = JSON.parse(row.dataset_json || '[]');
    const rows = Array.isArray(parsed) ? parsed : [];
    // 永不缩水键跨端删除收敛：按服务端删除账本过滤已删行（主账号删除后小程序不再看到幽灵行）
    return await filterLedgerRows(key, rows);
  } catch {
    return [];
  }
}

/**
 * 新款进度读取：优先读权威真表 newstyle_records（与 Web /api/newstyle/list 同源），
 * 真表为空时回退旧同步键 newstyle_<ds>_<owner>（兼容尚未迁移的历史数据）。
 * 历史缺陷：小程序原先只读旧键，Web 已改读真表，导致「小程序新增、网页端看不到」。
 */
async function readNewStyleRows(owner: string, dataset: NewStyleDataset): Promise<any[]> {
  try {
    const rows = await listNewStyleRows(owner, dataset);
    if (rows.length) {
      return rows
        .map(r => { try { return JSON.parse(r.record_json); } catch { return null; } })
        .filter((x: any) => x && typeof x === 'object');
    }
  } catch { /* 真表查询失败回退旧键 */ }
  return readRows(`newstyle_${dataset}_${owner}`);
}

async function readMap(key: string): Promise<Record<string, any>> {
  try {
    const row = await store.getDataset(key);
    if (!row) return {};
    const parsed = JSON.parse(row.dataset_json || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 写数组型数据集，通道判定与 readRows 严格对称。
 * 通用记录键必须走 replaceGenericRecordsFromLegacy（只写差异行 + 显式删除），
 * 直接 forceUpsertDataset 会写进网页端不再读取的旧 JSON 镜像，等于写丢。
 * removedIds 传空数组：小程序是「读-改-写」整表，绝不能把本地少行解释成删除。
 */
async function writeRows(key: string, rows: any[], owner: string): Promise<void> {
  if (await replaceBusinessRecordsFromLegacyRows(key, rows)) return;
  if (isGenericRecordKey(key)) {
    await replaceGenericRecordsFromLegacy(key, rows, [], Date.now());
    return;
  }
  await store.forceUpsertDataset(key, JSON.stringify(rows), owner, Date.now());
}

/**
 * 小程序写入后通知同租户在线网页端立即拉取。
 * 网页端靠 /sync/meta 版本与 WebSocket dataset_updated 决定是否重拉；
 * 小程序侧此前两者都没做，网页端要等 60 秒轮询甚至一直看不到。
 */
function notifyWebReload(keys: string[], owner: string, ts = Date.now()): void {
  keys.forEach(key => {
    try { touchMetaCache(key, ts); } catch { /* 缓存未预热时忽略 */ }
    try { notifyDatasetUpdated([owner], key); } catch { /* 通知失败有轮询兜底 */ }
  });
}

/** 展示名口径与网页 getDisplayName 同源：registeredUsers 的 contactPerson/companyName/displayName 回退 */
async function displayNameOf(username: string): Promise<string> {
  try {
    const users = await readRows('registeredUsers');
    const hit = users.find((u: any) => u && u.username === username);
    if (hit) return String(hit.contactPerson || hit.companyName || hit.displayName || username);
  } catch { /* ignore */ }
  return username;
}

/** 角色解析：registered_users 表优先，回退 registeredUsers 数据集（与登录三源同序） */
async function roleOf(username: string): Promise<string> {
  try {
    const dbUser = await store.getUser(username) as any;
    if (dbUser && dbUser.role) return String(dbUser.role);
  } catch { /* ignore */ }
  try {
    const users = await readRows('registeredUsers');
    const hit = users.find((u: any) => u && u.username === username);
    if (hit && hit.role) {
      let role = sanitizeDatasetRole(hit.role);
      if (role === 'supplier,purchaser' || role === 'purchaser,supplier') role = 'both';
      return role;
    }
  } catch { /* ignore */ }
  return 'supplier';
}

async function ownerOf(username: string): Promise<string> {
  try {
    return (await resolveCompanyRoot(username)) || username;
  } catch {
    return username;
  }
}

/** 账号是否具备采购商身份（role 取值：supplier / purchaser / factory / both / 逗号串） */
function hasPurchaserRole(role: string): boolean {
  return String(role || '').split(',').map(t => t.trim().toLowerCase())
    .some(t => t === 'purchaser' || t === 'both');
}

/**
 * 采购商菜单点门禁（fail-closed）：
 * 1) 非采购商身份（供应商/加工厂）一律 false —— 平台菜单隔离，不能因「菜单点默认放行」而越界；
 * 2) 采购商身份按网页版 resolvePerm(scope='purchaser') 复算（账号覆写 / 开发者层 / 分组三态 / 角色三态）。
 * 身份以 roleOf 实时重解析为准，不信任 JWT 里的快照角色（令牌可能早于角色变更签发）。
 */
async function purchaserMenuPerms(username: string): Promise<Record<string, boolean>> {
  const role = await roleOf(username);
  if (!hasPurchaserRole(role)) {
    const denied: Record<string, boolean> = {};
    WX_PURCHASER_MENU_KEYS.forEach(k => { denied[k] = false; });
    return denied;
  }
  return canViewMenus(username, WX_PURCHASER_MENU_KEYS);
}

/** 采购商数据接口统一门禁：身份 + 菜单点双校验，任一不通过回 403 并返回 false（调用方须 return） */
async function requirePurchaserMenu(req: Request, res: Response, menuKey: string): Promise<boolean> {
  const user = (req as any).user as JWTPayload;
  const perms = await purchaserMenuPerms(user.username);
  if (!perms[menuKey]) {
    res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' });
    return false;
  }
  return true;
}

/** 供应商平台业务接口统一菜单点门禁：与 Web PERM_V2 可见性一致，无权限直接 403（调用方须 return）。
 *  传数组时任一菜单点可见即放行（与小程序 childAllowed 同口径）。 */
async function requireWxMenu(req: Request, res: Response, menuKeys: string | string[]): Promise<boolean> {
  const user = (req as any).user as JWTPayload;
  const keys = Array.isArray(menuKeys) ? menuKeys : [menuKeys];
  if (!keys.length) {
    res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' });
    return false;
  }
  const perms = await canViewMenus(user.username, keys);
  if (!keys.some(k => perms[k] === true)) {
    res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' });
    return false;
  }
  return true;
}

async function readBindings(): Promise<Record<string, string>> {
  try {
    const raw = await store.getSetting(BIND_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 绑定表 v2：{ v:2, map: { ident: username[] }, alias: { openid: unionid } }；兼容旧形 { openid: username }。
 *  ident 优先取 unionid（小程序与网页扫码同一微信身份互通）；一个微信可绑多个公司账号 */
interface BindStore { map: Record<string, string[]>; alias: Record<string, string> }
async function readBindStore(): Promise<BindStore> {
  try {
    const raw = await store.getSetting(BIND_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && parsed.v === 2 && parsed.map && typeof parsed.map === 'object') {
      return { map: parsed.map, alias: parsed.alias && typeof parsed.alias === 'object' ? parsed.alias : {} };
    }
    const map: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      if (typeof v === 'string' && v) map[k] = [v];
      else if (Array.isArray(v)) map[k] = v.map(String).filter(Boolean);
    }
    return { map, alias: {} };
  } catch {
    return { map: {}, alias: {} };
  }
}
async function writeBindStore(bs: BindStore): Promise<void> {
  await store.setSetting(BIND_KEY, JSON.stringify({ v: 2, map: bs.map, alias: bs.alias }));
}
/** 标识归一：unionid 后知时把旧 openid 键下的绑定自动并入 unionid 键（换端扫码不失绑定） */
function resolveIdent(bs: BindStore, openid: string, unionid?: string): { ident: string; changed: boolean } {
  if (!unionid) return { ident: bs.alias[openid] || openid, changed: false };
  const prev = bs.alias[openid];
  if (prev === unionid) return { ident: unionid, changed: false };
  const merge = (src: string) => {
    const arr = bs.map[src];
    if (!arr || !arr.length) return;
    bs.map[unionid] = Array.from(new Set([...(bs.map[unionid] || []), ...arr]));
    delete bs.map[src];
  };
  merge(openid);
  if (prev && prev !== unionid) merge(prev);
  bs.alias[openid] = unionid;
  return { ident: unionid, changed: true };
}
const usersOfIdent = (bs: BindStore, ident: string): string[] => (Array.isArray(bs.map[ident]) ? bs.map[ident] : []);

/** 账号列表展示（选择公司页）：账号名 + 公司名（子账号沿 parentAccount 链继承公司名） */
async function accountBriefs(usernames: string[]): Promise<{ username: string; name: string; company: string }[]> {
  const users = await readRows('registeredUsers');
  const find = (un: string) => users.find((u: any) => u && u.username === un);
  const companyOf = (un: string): string => {
    const visited = new Set<string>(); let cur = un;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const h = find(cur);
      if (!h) break;
      if (h.companyName) return String(h.companyName);
      if (!h.isSubAccount || !h.parentAccount) break;
      cur = String(h.parentAccount);
    }
    return '';
  };
  return usernames.map(un => {
    const h = find(un);
    return { username: un, name: String(h?.displayName || h?.contactPerson || h?.name || un), company: companyOf(un) };
  });
}

/** 微信登录令牌：与网页 signToken 同构 {username, role, owner, tv} + wxIdent（绑定管理查看/解绑用） */
async function issueWxToken(username: string, role: string, owner: string, wxIdent: string): Promise<string> {
  // P2 任务14：微信令牌也必须携带当前令牌版本，否则账号一旦吐销过（版本>0）微信登录会被误拒
  const [tv, identity] = await Promise.all([
    getTokenVersion(username),
    getTenantIdentity(username).catch(() => null),
  ]);
  return jwt.sign({
    username,
    role,
    owner: identity?.rootUsername || owner,
    wxIdent,
    tv,
    ...(identity ? { sub: identity.userId, tid: identity.tenantId, mid: identity.membershipId } : {}),
  }, JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' } as jwt.SignOptions);
}

/** 选择公司票据（内存 5 分钟）：多绑定扫码登录后选定账号再凭票发令牌 */
const selectTickets = new Map<string, { usernames: string[]; ident: string; exp: number }>();
function issueSelectTicket(ident: string, usernames: string[]): string {
  const ticket = `tk${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
  selectTickets.set(ticket, { usernames, ident, exp: Date.now() + 5 * 60000 });
  if (selectTickets.size > 300) for (const [k, v] of selectTickets) if (v.exp < Date.now()) selectTickets.delete(k);
  return ticket;
}
async function consumeSelectTicket(ticket: string, username: string) {
  const key = String(ticket || '');
  const t = selectTickets.get(key);
  selectTickets.delete(key);
  if (!t || t.exp < Date.now() || !t.usernames.includes(String(username || ''))) return null;
  const un = String(username);
  if (await isCredentialAccountDisabled(un)) return { disabled: true as const };
  const [role, owner, name] = await Promise.all([roleOf(un), ownerOf(un), displayNameOf(un)]);
  return { token: await issueWxToken(un, role, owner, t.ident), user: { username: un, role, owner, name } };
}

/** 网页扫码 state 表（内存 5 分钟）：callback 写结果、网页轮询取走后即删；
 *  purpose=bind 时 callback 只暂存微信身份不写库，写库须由已鉴权的 /bind/self 凭 state 消费 */
const qrStates = new Map<string, { status: 'waiting' | 'done'; result?: any; exp: number; purpose?: 'login' | 'bind' }>();
function newQrState(purpose: 'login' | 'bind'): string {
  const state = `st${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
  qrStates.set(state, { status: 'waiting', exp: Date.now() + 5 * 60000, purpose });
  if (qrStates.size > 300) for (const [k, v] of qrStates) if (v.exp < Date.now()) qrStates.delete(k);
  return state;
}
/** 授权 URL 必须带 login_type=jssdk&self_redirect=true，参数口径取自微信官方 wxLogin.js（其 self_redirect 缺省即 "false"）：
 *  不带时 qrconnect 页会把回跳做到「顶层窗口」，直接 iframe 内嵌的站点会被回跳页整页替换，
 *  弹窗与轮询随之销毁，表现为扫码确认后停在「已检测到微信」而绑定不生效。 */
function webQrUrl(state: string): string {
  return `https://open.weixin.qq.com/connect/qrconnect?appid=${encodeURIComponent(WX_WEB_APPID)}&redirect_uri=${encodeURIComponent(WX_WEB_CALLBACK)}&response_type=code&scope=snsapi_login&state=${state}&login_type=jssdk&self_redirect=true&ts=${Date.now()}#wechat_redirect`;
}
function webConfigured(): boolean { return !!WX_WEB_APPID && !!WX_WEB_SECRET; }
async function webCode2Token(code: string): Promise<{ openid?: string; unionid?: string; errcode?: number; errmsg?: string }> {
  const url = `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${encodeURIComponent(WX_WEB_APPID)}&secret=${encodeURIComponent(WX_WEB_SECRET)}&code=${encodeURIComponent(code)}&grant_type=authorization_code`;
  const res = await fetch(url);
  return (await res.json()) as any;
}

/** 拿到微信身份后的统一分流（小程序 code2session 与网页扫码 callback 同口径）：
 *  0 绑定→bindToken 走账号密码绑定；1 绑定→直接发令牌；多绑定→ticket+账号列表待选公司 */
async function loginOutcome(openid: string, unionid?: string) {
  const bs = await readBindStore();
  const { ident, changed } = resolveIdent(bs, openid, unionid);
  if (changed) await writeBindStore(bs);
  const users = usersOfIdent(bs, ident);
  const disabled = await Promise.all(users.map(un => isCredentialAccountDisabled(String(un))));
  const activeUsers = users.filter((_un, i) => !disabled[i]);
  if (users.length > 0 && activeUsers.length === 0) {
    return { bound: false, disabled: true };
  }
  if (activeUsers.length === 1) {
    const un = activeUsers[0];
    const [role, owner, name] = await Promise.all([roleOf(un), ownerOf(un), displayNameOf(un)]);
    return { bound: true, token: await issueWxToken(un, role, owner, ident), user: { username: un, role, owner, name } };
  }
  if (activeUsers.length > 1) {
    return { bound: false, needSelect: true, ticket: issueSelectTicket(ident, activeUsers), list: await accountBriefs(activeUsers) };
  }
  const bindToken = jwt.sign({ ident, openid: ident, typ: 'wx-bind' }, JWT_SECRET, { expiresIn: '10m' } as jwt.SignOptions);
  return { bound: false, bindToken };
}

interface Code2SessionResult { openid?: string; unionid?: string; errcode?: number; errmsg?: string }
async function code2session(code: string): Promise<Code2SessionResult> {
  const url = `https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(WX_APPID)}&secret=${encodeURIComponent(WX_SECRET)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
  const res = await fetch(url);
  return (await res.json()) as Code2SessionResult;
}

function wxConfigured(): boolean {
  return !!WX_APPID && !!WX_SECRET;
}

const REIMB_STATUS_TEXT: Record<string, string> = {
  pending_review: '待审核', approved: '已通过', rejected: '已拒绝', pending_payment: '待支付', paid: '已支付',
};
const PAY_STATUS_TEXT: Record<string, string> = {
  pending_review: '付款审核', approved: '待支付', rejected: '已拒绝', paid: '已支付',
  pending_confirm: '待确认', confirmed: '已确认', revoked: '已撤销',
};

function localYmd(d = new Date()): string {
  // P2 任务15：统一按 Asia/Shanghai 取业务日期（原用服务器本地 getFullYear/getMonth/getDate，随部署时区漂移）
  return businessDateDash(d);
}
function localYmdHm(d = new Date()): string {
  return businessDateTime(d);
}

/** 审核准入：主账号豁免；子账号须命中负责人名单（名单按 username 或展示名匹配） */
async function canAudit(owner: string, username: string, type: 'reimbursement' | 'payment'): Promise<boolean> {
  if (username === owner) return true;
  const key = type === 'reimbursement' ? `reimbursement_managers_${owner}` : `payment_request_managers_${owner}`;
  const mgrs = await readMap(key);
  const list: any[] = Array.isArray(mgrs.review) ? mgrs.review : [];
  if (list.some(m => String(m) === username)) return true;
  const name = await displayNameOf(username);
  return list.some(m => String(m) === name);
}

/** 本租户成员 username 集合（负责人名单有效性过滤：残留的已删除/非本租户账号不算「已设置」，与 Web allUserOptions 同源） */
async function tenantUsernames(owner: string): Promise<Set<string>> {
  const users = await readRows('registeredUsers');
  const resolveOwner = (u: any): string => {
    if (!u.isSubAccount || !u.parentAccount) return String(u.username);
    const visited = new Set<string>();
    let cur = String(u.parentAccount);
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const parent = users.find((x: any) => x && x.username === cur);
      if (!parent || !parent.isSubAccount) return cur;
      cur = String(parent.parentAccount || '');
    }
    return cur || String(u.username);
  };
  const set = new Set<string>([owner]);
  users.forEach((u: any) => { if (u && u.username && (resolveOwner(u) === owner || u.username === owner)) set.add(String(u.username)); });
  return set;
}

/** 负责人名单读取 + 有效性过滤（名单残留无效账号时不算已设置，否则全体子账号会被空态拦住） */
async function validManagersOf(owner: string, key: string, field: string): Promise<string[]> {
  try {
    const raw = await readMap(key);
    const list = Array.isArray(raw[field]) ? raw[field].map(String) : [];
    if (!list.length) return [];
    const members = await tenantUsernames(owner);
    return list.filter(un => members.has(un));
  } catch { return []; }
}

/** 审批页负责人判定（与 Web isTabManager 同源）：管理员豁免 → 未设置或名单全失效全员放行 → 命中名单 */
async function isApprovalManager(owner: string, username: string, type: 'reimbursement' | 'payment', tab: string): Promise<boolean> {
  if (username === owner) return true;
  const key = type === 'reimbursement' ? `reimbursement_managers_${owner}` : `payment_request_managers_${owner}`;
  const valid = await validManagersOf(owner, key, tab);
  if (!valid.length) return true;
  return valid.includes(username);
}

/** 仓库统计负责人名单：ws_managers_<owner> = { viewManagers, editManagers }；旧数组格式双灌两侧（与 Web 兼容分支同源） */
async function wsManagersOf(owner: string): Promise<{ view: string[]; edit: string[] }> {
  try {
    const row = await store.getDataset(`ws_managers_${owner}`);
    const raw = row ? JSON.parse(row.dataset_json || 'null') : null;
    if (Array.isArray(raw)) return { view: raw.map(String), edit: raw.map(String) };
    if (raw && typeof raw === 'object') {
      return {
        view: Array.isArray(raw.viewManagers) ? raw.viewManagers.map(String) : [],
        edit: Array.isArray(raw.editManagers) ? raw.editManagers.map(String) : [],
      };
    }
  } catch { /* ignore */ }
  return { view: [], edit: [] };
}

/** 仓库统计查看权限（与 Web canViewAll 同源）：管理员或明确勾选查看/编辑；未设置人员仅见本人数据 */
async function wsCanViewAll(owner: string, username: string): Promise<boolean> {
  if (username === owner) return true;
  const { view, edit } = await wsManagersOf(owner);
  return view.includes(username) || edit.includes(username);
}

/** 仓库统计编辑权限（与 Web canEditAll 同源）：管理员 / 编辑负责人（查看负责人不隐含编辑权） */
async function wsCanEditAll(owner: string, username: string): Promise<boolean> {
  if (username === owner) return true;
  const { edit } = await wsManagersOf(owner);
  return edit.includes(username);
}

/** 店铺管理可见范围（与 Web shopScope.scopeShops 同源）：管理员 / 未设置 / 勾选查看 → 全部店铺；否则仅本人 + 本组组员的店铺 */
async function scopeShopsFor<T extends { person?: string }>(owner: string, username: string, shops: T[]): Promise<T[]> {
  if (username === owner) return shops;
  let perms: { username: string; view: boolean }[] = [];
  try {
    const row = await store.getDataset(`shopmgr_managers_${owner}`);
    const raw = row ? JSON.parse(row.dataset_json || '[]') : [];
    if (Array.isArray(raw)) {
      perms = raw
        .map((d: any) => typeof d === 'string' ? { username: d, view: true } : { username: String((d && d.username) || ''), view: !!(d && d.view) })
        .filter(p => p.username);
    }
  } catch { /* ignore */ }
  if (!perms.length) return shops;
  const me = perms.find(p => p.username === username);
  if (me && me.view) return shops;
  const myName = await displayNameOf(username);
  const allowed = new Set<string>([myName]);
  // 组长额外含本组组员的店铺（多平台 ops_groups 键合并按 id 去重，与 Web loadOpsGroups 同源）
  const groupKeys = ['dev_ops_groups', `supplier_analytics_${owner}_ops_groups`, `purchaser_analytics_${owner}_ops_groups`, `factory_analytics_${owner}_ops_groups`];
  const seen = new Set<string>();
  const lists = await Promise.all(groupKeys.map(k => readRows(k)));
  lists.forEach(arr => arr.forEach((g: any) => {
    if (!g || !g.id || seen.has(g.id)) return;
    seen.add(g.id);
    if (g.leader === myName && Array.isArray(g.members)) g.members.forEach((m0: any) => allowed.add(String(m0)));
  }));
  return shops.filter(s => allowed.has(String((s && s.person) || '')));
}

// ============ 登录 / 绑定 ============

/** POST /api/wx/login {code} —— 微信 code 换 openid：单绑定发令牌、多绑定返回 ticket+账号列表、未绑定返回 bindToken */
router.post('/login', async (req: Request, res: Response) => {
  try {
    if (!wxConfigured()) {
      res.status(501).json({ code: 501, message: '服务端未配置微信小程序（WX_APPID/WX_SECRET）' });
      return;
    }
    const code = String(req.body.code || '');
    if (!code) { res.status(400).json({ code: 400, message: '缺少微信登录 code' }); return; }
    const sess = await code2session(code);
    if (!sess.openid) {
      res.status(401).json({ code: 401, message: `微信登录失败(${sess.errcode || ''} ${sess.errmsg || ''})` });
      return;
    }
    const outcome = await loginOutcome(sess.openid, sess.unionid);
    if ((outcome as any).disabled) {
      res.status(403).json({ code: 403, message: '该账号已被禁用，请联系管理员' });
      return;
    }
    res.json({ code: 200, data: outcome });
  } catch (err: any) {
    console.error('[wx] login error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** 选择公司共用处理：凭 ticket+username 发令牌（小程序 /login/select 与网页 /web/qr/select 同口径） */
const selectHandler = async (req: Request, res: Response) => {
  try {
    const out = await consumeSelectTicket(req.body.ticket, req.body.username);
    if (!out) { res.status(400).json({ code: 400, message: '选择凭证无效或已过期，请重新扫码登录' }); return; }
    if ('disabled' in out) { res.status(403).json({ code: 403, message: '该账号已被禁用，请联系管理员' }); return; }
    res.json({ code: 200, data: { bound: true, ...out } });
  } catch (err: any) {
    console.error('[wx] select error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
};

/** POST /api/wx/login/select {ticket, username} —— 小程序多绑定扫码后选定公司发令牌 */
router.post('/login/select', selectHandler);

/** POST /api/wx/bind {bindToken, username, password} —— 首次使用/追加绑定：ERP 账号密码校验后把账号追加进该微信的绑定数组 */
router.post('/bind', async (req: Request, res: Response) => {
  try {
    const { bindToken, username, password } = req.body;
    let ident = '';
    try {
      const payload = jwt.verify(String(bindToken || ''), JWT_SECRET) as { openid?: string; ident?: string; typ?: string };
      if (payload.typ !== 'wx-bind' || !(payload.ident || payload.openid)) throw new Error('bad bind token');
      ident = String(payload.ident || payload.openid);
    } catch {
      res.status(401).json({ code: 401, message: '绑定凭证无效或已过期，请重新进入' });
      return;
    }
    const result = await verifyCredentials(String(username || ''), String(password || ''));
    if (!result.ok) {
      res.status(result.status).json({ code: result.status, message: result.message });
      return;
    }
    const bs = await readBindStore();
    const arr = usersOfIdent(bs, ident);
    if (!arr.includes(result.user.username)) arr.push(result.user.username);
    bs.map[ident] = arr;
    await writeBindStore(bs);
    // P2 任务14：微信绑定改变账号登录面，绑定后递增令牌版本（吊销此前所有会话），再签发带新版本的本端令牌
    await bumpTokenVersion(result.user.username);
    const [role, owner] = await Promise.all([roleOf(result.user.username), ownerOf(result.user.username)]);
    const token = await issueWxToken(result.user.username, role, owner, ident);
    res.json({ code: 200, data: { bound: true, token, user: { ...result.user, role, owner } } });
  } catch (err: any) {
    console.error('[wx] bind error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/web/qr —— 生成网页扫码 state 与开放平台授权 URL（scope=snsapi_login）；未配置凭据返回 501 供前端灰态 */
router.get('/web/qr', async (req: Request, res: Response) => {
  if (!webConfigured()) {
    res.status(501).json({ code: 501, message: '网页微信扫码登录未开通（WX_WEB_APPID/WX_WEB_SECRET）' });
    return;
  }
  const state = newQrState('login');
  res.json({ code: 200, data: { state, url: webQrUrl(state) } });
});

/** GET /api/wx/web/qr/callback —— 开放平台回跳：code 换 web openid+unionid，结果写入 state 表；
 *  回跳发生在登录页 iframe 内，故返回极简 HTML 以 postMessage 通知父窗口刷新轮询 */
router.get('/web/qr/callback', async (req: Request, res: Response) => {
  const state = String(req.query.state || '');
  const code = String(req.query.code || '');
  // 回跳页有两种落点：iframe 内（self_redirect 生效，靠 postMessage 通知父窗口）或被直接打开成整页，
  // 故字号与留白按 300x400 小窗排版，两种落点都能看清
  const html = (msg: string) => {
    res.type('html').send(`<html><head><meta charset="utf-8"/></head><body style="font-family:sans-serif;text-align:center;padding-top:24px;font-size:13px;color:#555;word-break:break-all">${msg}<script>try{window.parent&&window.parent.postMessage({type:'wx-qr-done',state:${JSON.stringify(state)}},'*')}catch(e){}</script></body></html>`);
  };
  const entry = qrStates.get(state);
  if (!entry || entry.exp < Date.now()) { html('二维码已过期，请刷新页面重新扫码'); return; }
  if (!code) { html('授权失败，请重试'); return; }
  try {
    const tk = await webCode2Token(code);
    if (!tk.openid) { html(`微信授权失败(${tk.errcode || ''} ${tk.errmsg || ''})`); return; }
    if (entry.purpose === 'bind') {
      // 绑定用途：ident 与登录同口径经 resolveIdent 归并后仅暂存 state，不回写绑定表，
      // 避免匿名回跳链路直接改数据；ident 也不下发前端
      const bs = await readBindStore();
      const { ident, changed } = resolveIdent(bs, tk.openid, tk.unionid);
      if (changed) await writeBindStore(bs);
      entry.status = 'done';
      entry.result = { purpose: 'bind', ident };
      entry.exp = Date.now() + 60000;
      html('已检测到微信，请返回页面确认绑定');
      return;
    }
    const outcome = await loginOutcome(tk.openid, tk.unionid);
    entry.status = 'done';
    entry.result = outcome;
    entry.exp = Date.now() + 60000;
    html((outcome as any).disabled ? '该账号已被禁用，请联系管理员' : '扫码成功，请在页面继续');
  } catch (err: any) {
    console.error('[wx] web qr callback error:', err.message);
    html('登录失败，请重试');
  }
});

/** GET /api/wx/web/qr/poll?state= —— 网页轮询扫码结果：waiting / done(+loginOutcome 结果) / expired */
router.get('/web/qr/poll', async (req: Request, res: Response) => {
  const state = String(req.query.state || '');
  const entry = qrStates.get(state);
  if (!entry || entry.exp < Date.now()) {
    qrStates.delete(state);
    res.json({ code: 200, data: { status: 'expired' } });
    return;
  }
  if (entry.status === 'waiting') { res.json({ code: 200, data: { status: 'waiting' } }); return; }
  const result = entry.result;
  // bind 用途的 state 须保留到 /bind/self 消费，轮询只报「已扫码」不下发 ident
  if (entry.purpose === 'bind') { res.json({ code: 200, data: { status: 'done', purpose: 'bind' } }); return; }
  qrStates.delete(state);
  res.json({ code: 200, data: { status: 'done', ...result } });
});

/** POST /api/wx/web/qr/select {ticket, username} —— 网页扫码多绑定选定公司发令牌 */
router.post('/web/qr/select', selectHandler);

/** GET /api/wx/web/qr/bind —— 已登录会话发起「绑定微信」二维码：state 标 bind 用途，callback 不写库 */
router.get('/web/qr/bind', verifyJWT, async (req: Request, res: Response) => {
  if (!webConfigured()) {
    res.status(501).json({ code: 501, message: '网页微信扫码未开通（WX_WEB_APPID/WX_WEB_SECRET）' });
    return;
  }
  const state = newQrState('bind');
  res.json({ code: 200, data: { state, url: webQrUrl(state) } });
});

/** ident 隐去中段：仅保留前 6 后 4，供界面辨认「是哪个微信」而不外泄完整标识 */
function maskIdent(ident: string): string {
  const s = String(ident || '');
  if (s.length <= 12) return `${s.slice(0, 4)}…`;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/** 当前账号在绑定表中的归属桶（一个账号可能被多个微信绑过） */
async function bucketsOfUser(username: string): Promise<[string, string[]][]> {
  const bs = await readBindStore();
  return Object.entries(bs.map).filter(([, arr]) => Array.isArray(arr) && arr.includes(username));
}

/** GET /api/wx/bind/self —— 当前 ERP 账号是否已绑微信（账号密码会话即可查，不要求 wxIdent） */
router.get('/bind/self', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const hit = await bucketsOfUser(user.username);
    res.json({ code: 200, data: { bound: hit.length > 0, wechats: hit.map(([ident]) => maskIdent(ident)) } });
  } catch (err: any) {
    console.error('[wx] bind/self query error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/bind/remove-by-user {username} —— 账号管理解除指定账号的微信绑定（追加式绑定的移除，
 *  同一微信若还绑有其他账号不受影响；空桶直接删除避免残留空数组） */
router.post('/bind/remove-by-user', verifyJWT, async (req: Request, res: Response) => {
  try {
    const caller = (req as any).user as JWTPayload;
    const target = String(req.body?.username || '').trim();
    if (!target) { res.status(400).json({ code: 400, message: '缺少账号用户名' }); return; }
    // 租户隔离：仅允许解除与调用者同租户账号的绑定（主账号 owner 即自身），防跨租户改他人绑定表
    const [callerOwner, targetOwner] = await Promise.all([ownerOf(caller.username), ownerOf(target)]);
    if (!callerOwner || callerOwner !== targetOwner) {
      res.status(403).json({ code: 403, message: '无权解除非本租户账号的微信绑定' });
      return;
    }
    const bs = await readBindStore();
    let removed = 0;
    for (const ident of Object.keys(bs.map)) {
      const arr = bs.map[ident];
      if (!Array.isArray(arr) || !arr.includes(target)) continue;
      const next = arr.filter(u => u !== target);
      removed += arr.length - next.length;
      if (next.length) bs.map[ident] = next; else delete bs.map[ident];
    }
    if (removed > 0) await writeBindStore(bs);
    res.json({ code: 0, data: { removed } });
  } catch (err: any) {
    console.error('[wx] bind remove-by-user error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/bind/self {state} —— 凭 bind state 把当前账号追加进该微信的绑定数组。
 *  ident 只在服务端 state 内流转、不出前端，避免伪造 ident 把他人微信绑到自己账号 */
router.post('/bind/self', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const state = String(req.body.state || '');
    const entry = qrStates.get(state);
    if (!entry || entry.purpose !== 'bind' || entry.status !== 'done' || entry.exp < Date.now()) {
      res.status(400).json({ code: 400, message: '扫码凭证无效或已过期，请重新扫码' });
      return;
    }
    const ident = String(entry.result?.ident || '');
    if (!ident) { res.status(400).json({ code: 400, message: '未获取到微信身份，请重新扫码' }); return; }
    qrStates.delete(state);
    const bs = await readBindStore();
    const arr = Array.isArray(bs.map[ident]) ? bs.map[ident] : [];
    if (!arr.includes(user.username)) arr.push(user.username);
    bs.map[ident] = arr;
    await writeBindStore(bs);
    res.json({ code: 200, data: { bound: true, wechat: maskIdent(ident), accounts: arr.length } });
  } catch (err: any) {
    console.error('[wx] bind/self error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/unbind/self —— 把当前账号从所有微信绑定中摘出（仅删本账号，不动同微信下的其它公司账号） */
router.post('/unbind/self', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const bs = await readBindStore();
    let removed = 0;
    for (const [ident, arr] of Object.entries(bs.map)) {
      if (!Array.isArray(arr) || !arr.includes(user.username)) continue;
      const next = arr.filter(u => u !== user.username);
      if (next.length) bs.map[ident] = next; else delete bs.map[ident];
      removed += 1;
    }
    if (removed) await writeBindStore(bs);
    res.json({ code: 200, data: { bound: false, removed } });
  } catch (err: any) {
    console.error('[wx] unbind/self error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/bindings —— 当前微信已绑公司账号列表（令牌须带 wxIdent，即微信登录会话） */
router.get('/bindings', verifyJWT, async (req: Request, res: Response) => {
  try {
    const ident = String((req as any).user.wxIdent || '');
    if (!ident) { res.status(400).json({ code: 400, message: '当前会话非微信登录，无法查看绑定列表' }); return; }
    const bs = await readBindStore();
    const users = usersOfIdent(bs, ident);
    res.json({ code: 200, data: { list: await accountBriefs(users), current: (req as any).user.username } });
  } catch (err: any) {
    console.error('[wx] bindings error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/unbind {username} —— 当前微信解绑指定公司账号（解绑后该微信登录不再列出该公司） */
router.post('/unbind', verifyJWT, async (req: Request, res: Response) => {
  try {
    const ident = String((req as any).user.wxIdent || '');
    if (!ident) { res.status(400).json({ code: 400, message: '当前会话非微信登录，无法解绑' }); return; }
    const target = String(req.body.username || '');
    const bs = await readBindStore();
    const arr = usersOfIdent(bs, ident);
    if (!target || !arr.includes(target)) { res.status(400).json({ code: 400, message: '该微信未绑定指定账号' }); return; }
    const next = arr.filter(u => u !== target);
    if (next.length) bs.map[ident] = next; else delete bs.map[ident];
    await writeBindStore(bs);
    res.json({ code: 200, data: { unbound: target, list: await accountBriefs(next) } });
  } catch (err: any) {
    console.error('[wx] unbind error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/me —— 令牌自检 + 归属重算（与 /auth/me 同口径，不回显令牌声明） */
router.get('/me', verifyJWT, async (req: Request, res: Response) => {
  const user = (req as any).user as JWTPayload;
  const owner = await ownerOf(user.username);
  const name = await displayNameOf(user.username);
  res.json({ code: 200, data: { username: user.username, role: user.role, owner, name } });
});

/** 子账号从主账号记录继承的公司级字段（与 Web utils/profileInfo 同一清单） */
const PROFILE_INHERIT_FIELDS = [
  'companyShortName', 'companyNo', 'orderPrefix', 'legalPerson', 'taxpayerCode',
  'province', 'city', 'district', 'addressDetail', 'businessAddress',
  'email', 'registerDate', 'status', 'trialEndDate', 'authorizedUntil',
];

/** GET /api/wx/profile —— 企业信息：与网页版右上角「企业信息」弹窗基本信息同口径；子账号公司级字段继承主账号 */
router.get('/profile', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const users = await readRows('registeredUsers');
    const me: any = users.find((u: any) => u && u.username === user.username) || {};
    const parent: any = owner && owner !== user.username ? (users.find((u: any) => u && u.username === owner) || {}) : {};
    const merged: any = { ...me };
    PROFILE_INHERIT_FIELDS.forEach((f) => { if (!merged[f] && parent[f]) merged[f] = parent[f]; });
    // 公司名称与认证主体始终跟随主账号（与 Web 合并规则一致）
    if (parent.companyName) merged.companyName = parent.companyName;
    const s = (v: any) => String(v ?? '').trim();
    const address = [merged.province, merged.city, merged.district, merged.addressDetail].map(s).filter(Boolean).join(' ') || s(merged.businessAddress);
    res.json({ code: 200, data: { profile: {
      username: user.username,
      role: String(user.role || ''),
      name: await displayNameOf(user.username),
      companyName: s(merged.companyName),
      legalPerson: s(merged.legalPerson),
      companyNo: s(merged.companyNo) || s(merged.companyShortName),
      orderPrefix: s(merged.orderPrefix),
      taxpayerCode: s(merged.taxpayerCode),
      contactPerson: s(me.contactPerson),
      phone: s(me.phone),
      address,
      email: s(merged.email),
      registerDate: s(merged.registerDate),
      status: s(merged.status),
      trialEndDate: s(merged.trialEndDate),
      authorizedUntil: s(merged.authorizedUntil),
    } } });
  } catch (err: any) {
    console.error('[wx] profile error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 工作台 ============

/** GET /api/wx/summary —— 今日统计 + 待办角标 */
router.get('/summary', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    // 与 /dashboard 同口径：无菜单权限的统计不读取、不下发真实数值，防止首页角标绕过菜单门禁
    const perms = await canViewMenus(user.username, [
      'sales/order-manage', 'finance/reimbursement', 'finance/payment-request',
    ]);
    const [reimbs, pays, orders] = await Promise.all([
      perms['finance/reimbursement'] ? readRows(`reimbursement_${owner}`) : Promise.resolve([]),
      perms['finance/payment-request'] ? readRows(`payment_requests_${owner}`) : Promise.resolve([]),
      perms['sales/order-manage'] ? readRows(`pageData_sales_order-manage_${owner}`) : Promise.resolve([]),
    ]);
    const ymd = localYmd();
    const ym = ymd.slice(0, 7);
    const monthOrders = orders.filter((r: any) => String(r.createTime || r.payTime || '').slice(0, 7) === ym);
    const todayOrders = orders.filter((r: any) => String(r.createTime || r.payTime || '').slice(0, 10) === ymd);
    res.json({
      code: 200,
      data: {
        today: {
          orderCount: todayOrders.length,
          salesAmount: todayOrders.reduce((s: number, r: any) => s + (Number(r.salesAmount) || 0), 0),
        },
        month: {
          salesAmount: monthOrders.reduce((s: number, r: any) => s + (Number(r.salesAmount) || 0), 0),
          orderCount: monthOrders.length,
        },
        todos: {
          reimbPending: reimbs.filter((r: any) => r.status === 'pending_review').length,
          payPending: pays.filter((r: any) => r.recordType !== 'receipt' && r.status === 'pending_review').length,
          recvPending: pays.filter((r: any) => r.recordType === 'receipt' && r.status === 'pending_confirm').length,
        },
      },
    });
  } catch (err: any) {
    console.error('[wx] summary error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * GET /api/wx/dashboard —— 工作台经营看板（指标 + 待生产数据统计）
 * - 指标口径与网页版同源：待生产/今日生产取「生产管理-待生产数据统计」口径层（services/wxDashboard），
 *   今日销售取「销售管理-订单管理」今日新增且已付款完成（已发货/已完成也算），
 *   今日收支取「财务管理-银行账户」交易流水当日 in/out 合计
 * - 权限：按网页版 PERM_V2 菜单点在服务端复算，无权限的指标直接不下发数值（手机端显示 —），
 *   无「待生产数据统计」权限时整块统计不计算也不下发（不依赖前端隐藏，防抓包绕过）
 */
router.get('/dashboard', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const perms = await canViewMenus(user.username, [
      'production/production-pending-stats', 'production/production-order',
      'sales/order-manage', 'finance/bank-account',
    ]);
    const canStats = !!perms['production/production-pending-stats'] || !!perms['production/production-order'];
    const canSales = !!perms['sales/order-manage'];
    const canBank = !!perms['finance/bank-account'];
    const [stats, sales, bank] = await Promise.all([
      canStats ? loadPendingStats(owner) : Promise.resolve(null),
      canSales ? loadSalesMetrics(owner) : Promise.resolve(null),
      canBank ? loadBankMetrics(owner) : Promise.resolve(null),
    ]);
    const t = stats?.totals || null;
    const risk = stats?.risk || null;
    const eff = stats?.efficiency || null;
    res.json({
      code: 200,
      data: {
        perm: {
          productionStats: !!perms['production/production-pending-stats'],
          productionOrder: !!perms['production/production-order'],
          salesOrder: canSales, bankAccount: canBank,
        },
        metrics: {
          // 生产：待生产数量=所有生产订单（未完工部分）待生产合计；今日生产数量=今日完工订单数量合计
          pendingQty: t ? t.poolQty : null,
          pendingCount: t ? t.poolCount : null,
          allOrderCount: t ? t.allCount : null,
          planQtyAll: t ? t.planQtyAll : null,
          todayDoneQty: stats ? stats.doneTodayQty : null,
          todayDoneCount: stats ? stats.doneTodayCount : null,
          // 销售：今日新增且已付款完成（含已发货）
          todaySalesCount: sales ? sales.today.count : null,
          todaySalesQty: sales ? sales.today.qty : null,
          todaySalesAmount: sales ? sales.today.amount : null,
          monthSalesCount: sales ? sales.month.count : null,
          monthSalesAmount: sales ? sales.month.amount : null,
          // 资金：银行账户流水
          todayIncome: bank ? bank.todayIncome : null,
          todayExpense: bank ? bank.todayExpense : null,
          monthIncome: bank ? bank.monthIncome : null,
          monthExpense: bank ? bank.monthExpense : null,
          balanceTotal: bank ? bank.balanceTotal : null,
          accountCount: bank ? bank.accountCount : null,
          // 建议补充的风险/效率指标（同样受生产统计权限约束）
          overdueCount: risk ? risk.overdueCount : null,
          overdueRate: risk ? risk.overdueRate : null,
          unscheduledQty: t ? t.unscheduledQty : null,
          done30Qty: eff ? eff.done30Qty : null,
        },
        pendingStats: stats,
        updatedAt: localYmdHm(),
      },
    });
  } catch (err: any) {
    console.error('[wx] dashboard error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 审批中心 ============

function toApprovalItem(type: 'reimbursement' | 'payment', r: any) {
  if (type === 'reimbursement') {
    return {
      type, key: r.key, no: r.reimbursementNo || r.key, title: r.title || r.category || '',
      applicant: r.applicant || '', applicantName: r.applicantName || r.applicant || '',
      amount: Number(r.amount) || 0, status: r.status || '', statusText: REIMB_STATUS_TEXT[r.status] || r.status || '',
      time: r.applyDate || '', recordType: '', receiptCount: Array.isArray(r.receipts) ? r.receipts.length : 0,
    };
  }
  const isReceipt = r.recordType === 'receipt';
  return {
    type, key: r.key, no: r.requestNo || r.receiptNo || r.key, title: r.description || r.category || '',
    applicant: r.applicant || '', applicantName: r.applicantName || r.applicant || '',
    amount: Number(r.amount) || 0, status: r.status || '',
    statusText: PAY_STATUS_TEXT[r.status] || r.status || '',
    time: r.applyDate || '', recordType: r.recordType || 'payment',
    receiptCount: 0, isReceipt,
  };
}

function isPendingItem(type: 'reimbursement' | 'payment', r: any): boolean {
  if (type === 'reimbursement') return r.status === 'pending_review';
  return r.recordType === 'receipt' ? r.status === 'pending_confirm' : r.status === 'pending_review';
}

/** GET /api/wx/approvals?type=reimbursement|payment&tab=pending|processed|mine */
router.get('/approvals', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const type = req.query.type === 'payment' ? 'payment' : 'reimbursement';
    const tab = String(req.query.tab || 'pending');
    // 菜单点闸：与 Web PERM_V2 菜单可见性一致（finance/reimbursement、finance/payment-request）
    const menuKey = type === 'reimbursement' ? 'finance/reimbursement' : 'finance/payment-request';
    const menuPerms = await canViewMenus(user.username, [menuKey]);
    if (!menuPerms[menuKey]) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const rows = await readRows(type === 'reimbursement' ? `reimbursement_${owner}` : `payment_requests_${owner}`);
    let list = rows.map((r: any) => toApprovalItem(type, r));
    if (tab === 'pending') list = list.filter((it: any) => isPendingItem(type, rows.find((r: any) => r.key === it.key)));
    else if (tab === 'processed') list = list.filter((it: any) => !isPendingItem(type, rows.find((r: any) => r.key === it.key)));
    else if (tab === 'mine') list = list.filter((it: any) => it.applicant === user.username);
    // 负责人闸（与 Web 页签空态同源）：非负责人看不到对应页签记录；我发起不受限
    if (tab !== 'mine') {
      if (type === 'reimbursement') {
        const [mgrReview, mgrPayment] = await Promise.all([
          isApprovalManager(owner, user.username, 'reimbursement', 'review'),
          isApprovalManager(owner, user.username, 'reimbursement', 'payment'),
        ]);
        list = list.filter((it: any) => {
          if (it.status === 'pending_review') return mgrReview;
          if (it.status === 'pending_payment') return mgrPayment;
          return mgrReview || mgrPayment;
        });
      } else {
        const [mgrReceipt, mgrReview, mgrPay] = await Promise.all([
          isApprovalManager(owner, user.username, 'payment', 'receipt'),
          isApprovalManager(owner, user.username, 'payment', 'review'),
          isApprovalManager(owner, user.username, 'payment', 'pay'),
        ]);
        list = list.filter((it: any) => {
          if ((it as any).recordType === 'receipt') return mgrReceipt;
          if (it.status === 'pending_review' || it.status === 'rejected') return mgrReview;
          return mgrPay;
        });
      }
    }
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] approvals error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/approvals/:type/:key —— 详情（含票据图与审核准入标记） */
router.get('/approvals/:type/:key', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const type = req.params.type === 'payment' ? 'payment' : 'reimbursement';
    if (!(await requireWxMenu(req, res, type === 'reimbursement' ? 'finance/reimbursement' : 'finance/payment-request'))) return;
    const rows = await readRows(type === 'reimbursement' ? `reimbursement_${owner}` : `payment_requests_${owner}`);
    const rec = rows.find((r: any) => String(r.key) === req.params.key);
    if (!rec) { res.status(404).json({ code: 404, message: '记录不存在或已删除' }); return; }
    const pending = isPendingItem(type, rec);
    res.json({
      code: 200,
      data: {
        record: rec,
        item: toApprovalItem(type, rec),
        pending,
        canAudit: pending ? await canAudit(owner, user.username, type) : false,
      },
    });
  } catch (err: any) {
    console.error('[wx] approval detail error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/approvals/:type/:key/audit {approved, comment?, mainCategory?} */
router.post('/approvals/:type/:key/audit', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const type = req.params.type === 'payment' ? 'payment' : 'reimbursement';
    if (!(await requireWxMenu(req, res, type === 'reimbursement' ? 'finance/reimbursement' : 'finance/payment-request'))) return;
    const approved = req.body.approved === true;
    const comment = String(req.body.comment || '').trim();
    if (!approved && !comment) {
      res.status(400).json({ code: 400, message: '拒绝时必须填写原因' });
      return;
    }
    const dsKey = type === 'reimbursement' ? `reimbursement_${owner}` : `payment_requests_${owner}`;
    const rows = await readRows(dsKey);
    const beforeAuditJson = type === 'reimbursement' ? JSON.stringify(rows) : '';
    const rec = rows.find((r: any) => String(r.key) === req.params.key);
    if (!rec) { res.status(404).json({ code: 404, message: '记录不存在或已删除' }); return; }
    if (!isPendingItem(type, rec)) {
      res.status(409).json({ code: 409, message: '该记录已不在待审核状态' });
      return;
    }
    if (type === 'reimbursement' && rec.source === 'daily_book') {
      res.status(409).json({ code: 409, message: '来源日常记账的报销单请在日常记账中修改' });
      return;
    }
    if (!(await canAudit(owner, user.username, type))) {
      res.status(403).json({ code: 403, message: '无审核权限：仅主账号或设置的负责人可审核' });
      return;
    }
    const name = await displayNameOf(user.username);
    if (type === 'reimbursement') {
      // 与网页 ReimbursementPage 审核写入口径一致
      rec.status = approved ? 'approved' : 'rejected';
      rec.financeReviewer = name;
      rec.financeReviewDate = localYmdHm();
      rec.financeComment = comment;
      if (approved && req.body.mainCategory) rec.mainCategory = String(req.body.mainCategory);
    } else {
      // 与网页 PaymentRequestPage 审核写入口径一致
      rec.status = approved ? 'approved' : 'rejected';
      rec.reviewer = name;
      rec.reviewedAt = new Date().toLocaleString('zh-CN');
      rec.updatedAt = new Date().toISOString();
      if (!approved) rec.rejectReason = comment;
    }
    await writeRows(dsKey, rows, owner);
    if (type === 'reimbursement') {
      await notifyReimbursementChanges(dsKey, beforeAuditJson, JSON.stringify(rows), user.username, owner);
    }
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] audit error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 报销收款账户（与网页 receiving_accounts_<登录账号> 同口径） ============

/** GET /api/wx/receiving-accounts 当前登录账号的收款账户库（支付宝/银行账户/收款码） */
router.get('/receiving-accounts', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    if (!(await requireWxMenu(req, res, ['finance/reimbursement', 'finance/payment-request']))) return;
    const rows = await readRows(`receiving_accounts_${user.username}`);
    const list = rows.filter((r: any) => r && r.key).map((r: any) => ({
      key: String(r.key || ''),
      type: String(r.type || '支付宝'),
      name: String(r.name || ''),
      account: String(r.account || ''),
      bankName: String(r.bankName || ''),
      image: String(r.image || ''),
      imageId: String(r.imageId || ''),
    }));
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] receiving-accounts list error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/receiving-accounts 新增收款账户（写入当前账号独立账户库，并通知网页端立即同步） */
router.post('/receiving-accounts', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, ['finance/reimbursement', 'finance/payment-request']))) return;
    const type = String(req.body.type || '支付宝').trim();
    const name = String(req.body.name || '').trim();
    const account = String(req.body.account || '').trim();
    const bankName = String(req.body.bankName || '').trim();
    const image = String(req.body.image || '').trim();
    const imageId = String(req.body.imageId || '').trim();
    if (!['支付宝', '银行账户', '收款码'].includes(type)) {
      res.status(400).json({ code: 400, message: '账户类型只能是支付宝/银行账户/收款码' });
      return;
    }
    if (!name || !account) {
      res.status(400).json({ code: 400, message: '账户名称和账号为必填' });
      return;
    }
    if (type === '收款码' && !image) {
      res.status(400).json({ code: 400, message: '收款码账户必须上传收款码图片' });
      return;
    }
    if (image && !/^(data:image\/|\/uploads\/images\/|\/api\/images\/|https?:\/\/)/i.test(image)) {
      res.status(400).json({ code: 400, message: '收款码图片地址格式不正确' });
      return;
    }
    const key = `receiving_accounts_${user.username}`;
    const rows = await readRows(key);
    const rec: any = {
      key: `ra-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type, name, account,
      ...(type === '银行账户' ? { bankName } : {}),
      ...(type === '收款码' && image ? { image } : {}),
      ...(type === '收款码' && imageId ? { imageId: imageId.slice(0, 191) } : {}),
    };
    await writeRows(key, [rec, ...rows], owner);
    notifyWebReload([key], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] receiving-accounts create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** PATCH|PUT /api/wx/receiving-accounts/:key —— 旧 Base64 收款码迁移后回写图片 URL/ID
 *  微信小程序 wx.request 的 method 枚举不含 PATCH，故同一处理器另挂 PUT 供小程序调用 */
const updateReceivingAccountImageHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, ['finance/reimbursement', 'finance/payment-request']))) return;
    const key = `receiving_accounts_${user.username}`;
    const rows = await readRows(key);
    const idx = rows.findIndex((r: any) => String(r?.key || '') === String(req.params.key || ''));
    if (idx < 0) {
      res.status(404).json({ code: 404, message: '收款账户不存在' });
      return;
    }
    if (String(rows[idx].type || '') !== '收款码') {
      res.status(400).json({ code: 400, message: '只有收款码账户可以更新收款码图片' });
      return;
    }
    const image = String(req.body?.image || '').trim();
    const imageId = String(req.body?.imageId || '').trim().slice(0, 191);
    if (!image || !/^(data:image\/|\/uploads\/images\/|\/api\/images\/|https?:\/\/)/i.test(image)) {
      res.status(400).json({ code: 400, message: '收款码图片地址格式不正确' });
      return;
    }
    const nextRows = rows.map((r: any, i: number) => i === idx
      ? { ...r, image, ...(imageId ? { imageId } : {}) }
      : r);
    await writeRows(key, nextRows, owner);
    notifyWebReload([key], owner);
    res.json({ code: 200, data: { saved: true, record: nextRows[idx] } });
  } catch (err: any) {
    console.error('[wx] receiving-accounts patch error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
};
router.patch('/receiving-accounts/:key', verifyJWT, updateReceivingAccountImageHandler);
router.put('/receiving-accounts/:key', verifyJWT, updateReceivingAccountImageHandler);

/** POST /api/wx/reimbursements {title, category, amount, description?, receipts?, receivingAccount?} */
router.post('/reimbursements', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'finance/reimbursement'))) return;
    const title = String(req.body.title || '').trim();
    const category = String(req.body.category || '').trim();
    const amount = Number(req.body.amount);
    // 收款账户：key 用于网页端按账户库解析；快照字段保证跨浏览器/账户库被删时仍能展示（与 Web handleApplySave 同口径）
    const receivingAccount = String(req.body.receivingAccount || '').trim();
    const accountRows = receivingAccount ? await readRows(`receiving_accounts_${user.username}`) : [];
    const selectedAccount = receivingAccount
      ? accountRows.find((acc: any) => String(acc?.key || '') === receivingAccount)
      : null;
    const requestedImage = String(req.body.receivingAccountImage || '').trim();
    const rawReceivingAccountImage = requestedImage || String(selectedAccount?.image || '').trim();
    const receivingAccountImage = rawReceivingAccountImage.length <= 12 * 1024 * 1024 ? rawReceivingAccountImage : '';
    const receivingAccountImageId = (
      String(req.body.receivingAccountImageId || '').trim()
      || String(selectedAccount?.imageId || '').trim()
    ).slice(0, 191);
    const receivingAccountSnapshot = {
      receivingAccountName: String(req.body.receivingAccountName || selectedAccount?.name || '').trim(),
      receivingAccountNo: String(req.body.receivingAccountNo || selectedAccount?.account || '').trim(),
      receivingAccountType: String(req.body.receivingAccountType || selectedAccount?.type || '').trim(),
      receivingAccountBank: String(req.body.receivingAccountBank || selectedAccount?.bankName || '').trim(),
      receivingAccountImage,
      receivingAccountImageId,
    };
    if (!title || !category || !(amount > 0)) {
      res.status(400).json({ code: 400, message: '标题/费用分类/金额(>0)为必填' });
      return;
    }
    const dsKey = `reimbursement_${owner}`;
    const rows = await readRows(dsKey);
    const ymd = localYmd().replace(/-/g, '');
    const seq = rows.filter((r: any) => String(r.reimbursementNo || '').startsWith(`BX${ymd}`)).length + 1;
    const name = await displayNameOf(user.username);
    const rec: any = {
      key: `rb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      reimbursementNo: `BX${ymd}${String(seq).padStart(3, '0')}`,
      title, category, amount,
      description: String(req.body.description || ''),
      receipts: Array.isArray(req.body.receipts) ? req.body.receipts.slice(0, 9) : [],
      applicant: user.username, applicantName: name,
      applyDate: localYmd(), status: 'pending_review',
      ...(receivingAccount ? {
        receivingAccount,
        ...Object.fromEntries(Object.entries(receivingAccountSnapshot).filter(([, v]) => !!v)),
      } : {}),
      createTime: new Date().toISOString(), source: 'wechat',
    };
    const nextRows = [rec, ...rows];
    await writeRows(dsKey, nextRows, owner);
    await notifyReimbursementChanges(dsKey, JSON.stringify(rows), JSON.stringify(nextRows), user.username, owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] reimburse create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * GET /api/wx/reimbursements/:key/receiving-image
 * 历史报销单未保存收款码图片快照时，按申请人 + 收款账户编号补查一次图片。
 * 仅允许当前租户访问，且必须先命中本租户报销单 key。
 */
router.get('/reimbursements/:key/receiving-image', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'finance/reimbursement'))) return;
    const rows = await readRows(`reimbursement_${owner}`);
    const record = rows.find((r: any) => String(r?.key || '') === String(req.params.key || ''));
    if (!record) {
      res.status(404).json({ code: 404, message: '报销单不存在或无权查看' });
      return;
    }
    let image = String(record.receivingAccountImage || '').trim();
    let imageId = String(record.receivingAccountImageId || '').trim();
    let account: any = null;
    if ((!image || !imageId) && record.receivingAccount && record.applicant) {
      const applicantOwner = await ownerOf(String(record.applicant));
      if (applicantOwner === owner) {
        const applicantAccounts = await readRows(`receiving_accounts_${record.applicant}`);
        account = applicantAccounts.find((acc: any) =>
          String(acc?.key || '') === String(record.receivingAccount || '')
          && String(acc?.type || '') === '收款码') || null;
      }
    }
    if (!image && account?.image) image = String(account.image).trim();
    if (!imageId && account?.imageId) imageId = String(account.imageId).trim();
    res.json({
      code: 200,
      data: {
        image,
        imageId,
        type: String(record.receivingAccountType || account?.type || '').trim(),
        name: String(record.receivingAccountName || account?.name || '').trim(),
        account: String(record.receivingAccountNo || account?.account || '').trim(),
        bankName: String(record.receivingAccountBank || account?.bankName || '').trim(),
      },
    });
  } catch (err: any) {
    console.error('[wx] reimbursement receiving image error:', err.message);
    res.status(500).json({ code: 500, message: '收款码图片查询失败' });
  }
});

// ============ 日常记账（手机填单，与 Web DailyBookkeepingPage 同口径） ============

const BOOK_INCOME_MAINS = ['主营业务收入', '其他业务收入', '营业外收入'];
const BOOK_EXPENSE_MAINS = ['销售费用', '管理费用', '财务费用'];

/** POST /api/wx/bookkeeping {bookDate, bookType, mainCategory, subCategory?, amount, account?, remark?} */
router.post('/bookkeeping', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'finance/daily-bookkeeping'))) return;
    const bookType = req.body.bookType === '收入' ? '收入' : req.body.bookType === '支出' ? '支出' : '';
    const bookDate = String(req.body.bookDate || '');
    const mainCategory = String(req.body.mainCategory || '').trim();
    const subCategory = String(req.body.subCategory || '').trim();
    const amountRaw = Number(req.body.amount);
    const account = String(req.body.account || '').trim();
    // 银行账户唯一键：与网页端 recvAccountKey/payAccountKey 同口径，供网页端账户筛选精确命中
    const accountKey = String(req.body.accountKey || '').trim();
    const remark = String(req.body.remark || '').trim();
    if (!bookType || !/^\d{4}-\d{2}-\d{2}$/.test(bookDate) || !mainCategory || !(amountRaw > 0)) {
      res.status(400).json({ code: 400, message: '记账日期/收支类型/主分类/金额(>0)为必填' });
      return;
    }
    if (bookType === '收入' ? !BOOK_INCOME_MAINS.includes(mainCategory) : !BOOK_EXPENSE_MAINS.includes(mainCategory)) {
      res.status(400).json({ code: 400, message: '主分类与收支类型不匹配' });
      return;
    }
    // 已期末结转月份禁止新增（与 Web 端 closedMonths 守卫同口径）
    const closed = await readMap(`ledger_period_amounts_${owner}`);
    if (closed[bookDate.slice(0, 7)] !== undefined) {
      res.status(409).json({ code: 409, message: `${bookDate.slice(0, 7)} 已期末结转，禁止新增记账` });
      return;
    }
    const dsKey = `daily_bookkeeping_${owner}`;
    const rows = await readRows(dsKey);
    // 凭证号与 Web generateVoucherNo 同格式：PZ-YYYYMMDD-当日序号三位
    const prefix = `PZ-${bookDate.replace(/-/g, '')}`;
    const seq = rows.filter((r: any) => String(r.voucherNo || '').startsWith(prefix)).length + 1;
    // 收入侧子分类含「退货」记负数金额 + isReturn（与 Web 退货模式落库同口径）
    const isReturn = bookType === '收入' && subCategory.includes('退货');
    // 账户开户银行：按 accountKey 回查银行账户表补齐（网页端落库带 recvBank/payBank，缺了网页端账户筛选会漏命中）
    let bankName = '';
    let accountName = account;
    if (accountKey) {
      const bankRows = await readRows(`pageData_finance_bank-account_${owner}`);
      const hit = bankRows.find((b: any) => String(b?.key || b?.id || '') === accountKey);
      if (hit) {
        bankName = String(hit.bankName || '').trim();
        // 账户名以银行账户表为准，避免小程序传来的名称与账户表不一致导致网页端筛不到
        accountName = String(hit.name || hit.shortName || account).trim();
      }
    }
    const rec: any = {
      key: `bk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      voucherNo: `${prefix}-${String(seq).padStart(3, '0')}`,
      bookDate, bookType,
      category: subCategory ? `${mainCategory}-${subCategory}` : mainCategory,
      amount: isReturn ? -Math.abs(amountRaw) : amountRaw,
      ...(isReturn ? { isReturn: true } : {}),
      person: await displayNameOf(user.username),
      payAccount: bookType === '支出' ? accountName : '',
      recvAccount: bookType === '收入' ? accountName : '',
      payAccountKey: bookType === '支出' ? accountKey : '',
      recvAccountKey: bookType === '收入' ? accountKey : '',
      payBank: bookType === '支出' ? bankName : '',
      recvBank: bookType === '收入' ? bankName : '',
      department: '',
      remark,
      createdAt: new Date().toISOString(),
      source: 'wechat',
    };
    await writeRows(dsKey, [rec, ...rows], owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] bookkeeping create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 查询（库存 / 订单） ============

/** GET /api/wx/inventory?q= —— 商品列表模糊查询（款号/简称/编码） */
router.get('/inventory', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, ['basic-data/product-list', 'inventory/inventory-check']))) return;
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await readRows(`pageData_basic-data_product-list_${owner}`);
    const hit = q
      ? rows.filter((r: any) => `${r.productCode || ''}${r.shortName || ''}${r.styleCode || ''}`.toLowerCase().includes(q))
      : rows;
    const list = hit.slice(0, 50).map((r: any) => ({
      key: r.key, productCode: r.productCode || '', shortName: r.shortName || '',
      styleCode: r.styleCode || '', unit: r.unit || '', productType: r.productType || '',
      productStatus: r.productStatus || '', stock: Number(r.actualStock ?? r.stock) || 0,
    }));
    res.json({ code: 200, data: { list, total: hit.length } });
  } catch (err: any) {
    console.error('[wx] inventory error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/check-products?q= —— 库存盘点选品：下发本租户商品列表（含款式/商品编码/实际库存），
 *  供小程序「新增盘点」弹窗按款式编码或商品编码勾选。带 q 时按编码/简称/款号模糊过滤，
 *  无 q 时下发全部成品（排除 SEMI- 半成品脏数据，与 Web 盘点选品同口径）。 */
router.get('/check-products', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, ['basic-data/product-list', 'inventory/inventory-check']))) return;
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await readRows(`pageData_basic-data_product-list_${owner}`);
    // 只保留成品（与 Web 盘点弹窗默认成品页签同口径）；无款号/无编码的脏行不参与盘点
    const finished = rows.filter((r: any) => r && r.productCode &&
      !(String(r.productCode).startsWith('SEMI-')) && (String(r.productType || '') === '成品' || !r.productType));
    const hit = q
      ? finished.filter((r: any) => `${r.productCode || ''}${r.shortName || ''}${r.name || ''}${r.styleCode || ''}`.toLowerCase().includes(q))
      : finished;
    // 按款式编码聚合：每个款式给出其下全部商品编码，供「按款式选择自动带出所有编码」用
    const styleMap = new Map<string, any[]>();
    hit.forEach((r: any) => {
      const sc = String(r.styleCode || '').trim();
      if (!sc) return;
      if (!styleMap.has(sc)) styleMap.set(sc, []);
      styleMap.get(sc)!.push(r);
    });
    const styles = Array.from(styleMap.entries())
      .map(([styleCode, items]) => ({ styleCode, count: items.length, name: String(items[0]?.shortName || '') }))
      .sort((a, b) => a.styleCode.localeCompare(b.styleCode));
    // 上限 1000 条：盘点选品为全量成品清单，超过时前端搜索仍需带 q 缩小范围；
    // 款式聚合基于全量 hit，不受截断影响（保证按款式选择能带出该款式全部编码）
    const list = hit.slice(0, 1000).map((r: any) => ({
      key: String(r.key || ''),
      productCode: String(r.productCode || ''),
      shortName: String(r.shortName || ''),
      styleCode: String(r.styleCode || ''),
      unit: String(r.unit || ''),
      spec: String(r.spec || ''),
      stock: Number(r.actualStock ?? r.stock) || 0,
    }));
    res.json({ code: 200, data: { list, styles, total: hit.length } });
  } catch (err: any) {
    console.error('[wx] check-products error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/inventory-check —— 库存盘点确认生效
 *  契约（与 Web「库存盘点」handleConfirmAdd 同源，但只提交修改过的商品编码）：
 *  - items 只包含盘点数量与系统库存不一致的行；未修改的编码后端直接忽略，不 generation 盘点明细
 *  - 生效时：盘点数量覆盖商品列表 actualStock + 写库存变化日志 stock_change_log + 存盘点单 inventory_check
 *  - 三个键均在 serverSync 白名单，Web 端下次同步按「服务端行优先」收敛，双方看到同一份库存真值 */
router.post('/inventory-check', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'inventory/inventory-check'))) return;
    const operator = await displayNameOf(user.username);
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const remark = String(req.body?.remark || '').trim();
    if (!rawItems.length) {
      res.status(400).json({ code: 400, message: '没有需要盘点的商品（数量未修改）' });
      return;
    }

    const prodKey = `pageData_basic-data_product-list_${owner}`;
    const logKey = `stock_change_log_${owner}`;
    const checkKey = `inventory_check_${owner}`;
    const [products, logs, checks] = await Promise.all([readRows(prodKey), readRows(logKey), readRows(checkKey)]);
    const now = businessDateTimeSec();

    // 盘点单号：PD-YYMMDD-序号（与 Web generateDocNo('PD') 同前缀）
    const stamp = businessDateCompact(new Date()).slice(2);
    let seq = 0;
    checks.forEach((s: any) => {
      const no = String(s?.docNo || '');
      if (no.startsWith(`PD-${stamp}`)) {
        const tail = no.slice(`PD-${stamp}`.length).replace(/\D/g, '');
        if (tail) seq = Math.max(seq, parseInt(tail, 10));
      }
    });
    const docNo = `PD-${stamp}${String(seq + 1).padStart(3, '0')}`;

    const recItems: any[] = [];
    const newLogs: any[] = [];
    for (const it of rawItems) {
      const code = String(it?.productCode || '').trim();
      if (!code) continue;
      const checkQty = Number(it?.checkQty);
      if (!Number.isFinite(checkQty) || checkQty < 0) continue;
      const idx = products.findIndex((p: any) => String(p?.productCode || '') === code);
      if (idx < 0) continue; // 商品不在本租户列表，跳过（防越权写他人编码）
      const before = Number(products[idx].actualStock ?? products[idx].stock) || 0;
      // 只提交修改过的编码：数量相同直接跳过，不生成明细、不写日志、不覆盖库存
      if (checkQty === before) continue;
      const diff = checkQty - before;
      products[idx] = { ...products[idx], actualStock: checkQty };
      recItems.push({
        productCode: code,
        productName: String(it?.productName || products[idx].shortName || code),
        unit: String(it?.unit || products[idx].unit || ''),
        spec: String(it?.spec || products[idx].spec || ''),
        systemStock: before,
        checkQty,
        diff,
        remark: String(it?.remark || ''),
      });
      newLogs.unshift({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        productCode: code,
        productName: String(products[idx].shortName || code),
        type: '盘点',
        changeQty: diff,
        beforeStock: before,
        afterStock: checkQty,
        relatedDocNo: docNo,
        operator,
        createTime: now,
        remark: `库存盘点 ${docNo}`,
      });
    }

    if (!recItems.length) {
      res.status(400).json({ code: 400, message: '提交的盘点数量与系统库存一致，无生效项' });
      return;
    }

    const rec = {
      key: docNo,
      docNo,
      items: recItems,
      operator,
      createTime: now,
      status: '已生效',
      confirmTime: now,
      remark,
      source: '小程序',
    };
    await Promise.all([
      writeRows(prodKey, products, owner),
      writeRows(logKey, [...newLogs, ...logs], owner),
      writeRows(checkKey, [rec, ...checks], owner),
    ]);
    // 盘点单/库存日志走通用记录表、商品走业务记录表：两条通道都要通知网页端重拉，
    // 否则网页端要等 60 秒轮询（此前是完全收不到）
    notifyWebReload([prodKey, logKey, checkKey], owner);
    res.json({ code: 200, data: { saved: true, docNo, count: recItems.length } });
  } catch (err: any) {
    console.error('[wx] inventory-check error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/inventory-checks —— 盘点单列表（读同步白名单键 inventory_check_<owner>，与 Web 库存盘点同源，服务端权威） */
router.get('/inventory-checks', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'inventory/inventory-check'))) return;
    const rows = await readRows(`inventory_check_${owner}`);
    const list = rows.map((r: any) => ({
      key: String(r.key || r.docNo || ''),
      docNo: String(r.docNo || ''),
      operator: String(r.operator || ''),
      createTime: String(r.createTime || ''),
      confirmTime: String(r.confirmTime || ''),
      status: String(r.status || ''),
      remark: String(r.remark || ''),
      source: String(r.source || ''),
      items: Array.isArray(r.items) ? r.items.map((it: any) => ({
        productCode: String(it?.productCode || ''),
        productName: String(it?.productName || ''),
        systemStock: Number(it?.systemStock) || 0,
        checkQty: Number(it?.checkQty) || 0,
        diff: Number(it?.diff) || 0,
      })) : [],
    }));
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] inventory-checks error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/product-cost/:key —— 商品成本明细（与 Web ModuleChildPage「物料明细」同口径）
 *  规格层 bom_<货品key>_<owner> 与成品公共/颜色层 bom_scope_* 经 serverSync 白名单同步上云，服务端可直接读；
 *  半成品有效价递归口径照抄 Web getSemiEffectivePrice：子BOM成本>0 则用子BOM成本，否则回落 stored price，visited 防环 */
router.get('/product-cost/:key', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, ['basic-data/product-list', 'inventory/inventory-check']))) return;
    const key = String(req.params.key || '');
    if (!key) { res.status(400).json({ code: 400, message: '缺少商品 key' }); return; }
    // 名称/单位回查产品列表（与 Web buildBomItemName 同口径：item 自带字段优先）
    const products = await readRows(`pageData_basic-data_product-list_${owner}`);
    const prodOf = new Map(products.map((p: any) => [String(p.key), p]));
    const loadStoredBom = async (datasetKey: string) => {
      if (!datasetKey) return normalizeBom(null);
      return normalizeBom(await readMap(datasetKey));
    };
    const loadBom = async (k: string) => {
      const product = prodOf.get(String(k));
      const keys = productBomDatasetKeys(product || { key: k }, owner);
      if (!product || !keys.scoped) return loadStoredBom(keys.specKey);
      const [common, color, spec] = await Promise.all([
        loadStoredBom(keys.commonKey),
        loadStoredBom(keys.colorKey),
        loadStoredBom(keys.specKey),
      ]);
      return mergeBomLayers(common, color, spec);
    };
    const effPrice = async (item: any, visited: Set<string>): Promise<number> => {
      if (!item || !item.key || visited.has(item.key)) return 0;
      visited.add(item.key);
      const stored = Number(item.price) || 0;
      // 半成品/原材料的有效成本只看其自身的直接 BOM，不把成品货号公共层套进去
      const subProduct = prodOf.get(String(item.key));
      const subKeys = productBomDatasetKeys(subProduct || { key: item.key }, owner);
      const sub = await loadStoredBom(subKeys.specKey);
      const semis = Array.isArray(sub.semiProducts) ? sub.semiProducts : [];
      const raws = Array.isArray(sub.rawMaterials) ? sub.rawMaterials : [];
      const procs = Array.isArray(sub.processes) ? sub.processes : [];
      let s = 0;
      for (const i of semis) {
        if (visited.has(i.key)) continue;
        s += (await effPrice(i, new Set(visited))) * (Number(i.qty) || 1);
      }
      const line = (arr: any[]) => arr.reduce((a: number, i: any) => a + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
      const bomCost = s + line(raws) + line(procs);
      return bomCost > 0 ? bomCost : stored;
    };
    const nameOf = (i: any): string => String(i.name || i.shortName || i.productCode || prodOf.get(String(i.key))?.shortName || prodOf.get(String(i.key))?.productCode || i.key || '—');
    const bom = await loadBom(key);
    const semis = Array.isArray(bom.semiProducts) ? bom.semiProducts : [];
    const raws = Array.isArray(bom.rawMaterials) ? bom.rawMaterials : [];
    const procs = Array.isArray(bom.processes) ? bom.processes : [];
    const semi = [] as any[];
    let semiTotal = 0;
    for (const i of semis) {
      const p = await effPrice(i, new Set());
      const qty = Number(i.qty) || 1;
      semiTotal += p * qty;
      semi.push({ name: nameOf(i), unit: i.unit || '', price: p, qty, amount: p * qty });
    }
    const line = (arr: any[]) => arr.map((i: any) => {
      const p = Number(i.price) || 0;
      const qty = Number(i.qty) || 1;
      return { name: nameOf(i), unit: i.unit || '', price: p, qty, amount: p * qty };
    });
    const raw = line(raws);
    const proc = line(procs);
    // 生产费用：仅成品页口径（Web 按 pageConfig.productTypeFilter==='成品'），服务端以商品 productType 判定
    const me = products.find((p: any) => String(p.key) === key);
    let fees: any[] = [];
    if (String(me?.productType || '') === '成品') {
      const stored = await readRows(`pageData_settings_production-fee_${owner}`);
      fees = stored.filter((f: any) => f.status !== 'disabled').map((f: any) => ({
        name: String(f.name || f.feeName || '生产费用'), price: Number(f.unitCost ?? f.amount) || 0, qty: 1, amount: Number(f.unitCost ?? f.amount) || 0, unit: '',
      }));
    }
    const feeTotal = fees.reduce((a, f) => a + f.amount, 0);
    const totalCost = semiTotal + raw.reduce((a, i) => a + i.amount, 0) + proc.reduce((a, i) => a + i.amount, 0) + feeTotal;
    res.json({ code: 200, data: { semi, raw, proc, fees, totalCost, hasBom: semis.length + raws.length + procs.length + fees.length > 0 } });
  } catch (err: any) {
    console.error('[wx] product-cost error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/orders?q= —— 订单列表模糊查询（单号/客户/货品明细），含货品明细与收件信息
 *  订单状态口径：orderStatus（中文）优先，历史手工单仅存 status('pending') 时映射「待处理」 */
router.get('/orders', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    // 菜单点闸：订单查询/打单拣货与 Web「销售管理→订单管理」菜单同权限
    const orderMenu = await canViewMenus(user.username, ['sales/order-manage']);
    if (!orderMenu['sales/order-manage']) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await readRows(`pageData_sales_order-manage_${owner}`);
    const hit = q
      ? rows.filter((r: any) => `${r.orderNo || ''}${r.id || ''}${r.customerName || ''}${r.productDetail || ''}`.toLowerCase().includes(q))
      : rows;
    /** 订单状态文案：网页版「订单状态」列并非直出 orderStatus，而是按 auditStatus 派生流转文案
     *  （ModuleChildPage tag 渲染分支），这里逐条对齐判定顺序：已发货 > 异常 > 驳回 > 审核流转 > 原始值，
     *  否则同一单小程序显示「已付款」而网页显示「已审核待发货」 */
    const statusTextOf = (r: any): string => {
      const os = String(r.orderStatus || '').trim();
      const audit = String(r.auditStatus || '').trim();
      // 已发货优先：Web 里发货后单据不可再操作，不再按审核态改写
      if (os === '已发货') return '已发货';
      if (audit === '异常') return '异常';
      if (audit.includes('驳回')) return '驳回';
      if (audit === '待财务审核') return '已审核待财审';
      if (audit === '已审核') return '已审核待发货';
      if (audit === '生产排期') {
        // 生产已完成但货款未收清时 Web 显「生产完成待收款」，收清后自动转入打单拣货
        const done = r.productionCompleted === true || r.productionCompleted === 'true';
        return done ? '生产完成待收款' : '已审核待生产';
      }
      if (audit === '已合并') return '已合并';
      if (audit === '已取消') return '已取消';
      if (os) return os;
      const s = String(r.status || '').trim();
      if (s === 'pending') return '待处理';
      if (s === 'processing') return '进行中';
      if (s === 'completed') return '已完成';
      if (s === 'cancelled') return '已取消';
      return s;
    };
    // 订单状态快速筛选：按派生状态文案等值过滤（与列表下发口径一致），空串=全部
    const status = String(req.query.status || '').trim();
    const scoped = status ? hit.filter((r: any) => statusTextOf(r) === status) : hit;
    // 单页上限 20 条（用户指定）：total 仍为筛选后全量数
    const list = scoped.slice(0, 20).map((r: any) => {
      // 货品明细唯一读取源 orderItems（JSON 字符串），解析口径与 Web 端一致（unitPrice 兼容映射 price）
      let items: any[] = [];
      try {
        const raw = typeof r.orderItems === 'string' ? JSON.parse(r.orderItems) : (Array.isArray(r.orderItems) ? r.orderItems : []);
        items = (Array.isArray(raw) ? raw : []).map((it: any) => ({
          productCode: it.productCode || it.styleCode || '', shortName: it.shortName || '',
          styleCode: it.styleCode || '', color: it.color || '', spec: it.spec || '',
          quantity: Number(it.quantity) || 0, price: Number(it.price ?? it.unitPrice) || 0,
          amount: Number(it.amount) || 0, image: it.image || '',
        }));
      } catch { items = []; }
      // 订单日志：与 Web 端 getOrderLogs 同源，读订单记录 orderLog（JSON 字符串数组 time/action/operator/detail）
      let logs: any[] = [];
      try {
        const rawLog = typeof r.orderLog === 'string' ? JSON.parse(r.orderLog) : (Array.isArray(r.orderLog) ? r.orderLog : []);
        logs = (Array.isArray(rawLog) ? rawLog : []).map((l: any) => ({
          time: String(l.time || ''), action: String(l.action || ''),
          operator: String(l.operator || ''), detail: String(l.detail || ''),
        }));
      } catch { logs = []; }
      const receiverAddress = String(r.receiverAddress || '').trim()
        || [r.province, r.city, r.district, r.addressDetail].filter(Boolean).map((s: any) => String(s).trim()).join(' ');
      return {
        key: r.key, orderNo: r.orderNo || r.id || '', customerName: r.customerName || '',
        createTime: r.createTime || r.date || '', orderStatus: statusTextOf(r),
        receiverName: r.receiverName || r.person || '', receiverPhone: r.receiverPhone || '',
        receiverAddress, productAmount: Number(r.productAmount) || Number(r.amount) || 0,
        totalQty: items.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0),
        items, logs,
      };
    });
    res.json({ code: 200, data: { list, total: scoped.length } });
  } catch (err: any) {
    console.error('[wx] orders error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/bank-accounts?q= —— 银行账户列表（与 Web 财务管理→银行账户同源同字段，只读）
 *  密码类字段（uShieldPwd/withdrawPwd）一律不下发到手机端 */
router.get('/bank-accounts', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const bankMenu = await canViewMenus(user.username, ['finance/bank-account']);
    if (!bankMenu['finance/bank-account']) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await readRows(`pageData_finance_bank-account_${owner}`);
    const textOf = (r: any): string => [
      r.name, r.shortName, r.bankName, r.branchName, r.bankAccountNo, r.accountType, r.status, r.person,
    ].map(v => String(v || '')).join(' ').toLowerCase();
    const hit = q ? rows.filter((r: any) => textOf(r).includes(q)) : rows;
    // 按余额升序：欠款（负余额）排最前，欠得越多（越负）越靠前，正余额（存款）排后面。
    // 余额相同再按账户名排序，保证顺序稳定。
    const sorted = hit.slice().sort((a: any, b: any) =>
      ((Number(a.balance) || 0) - (Number(b.balance) || 0)) ||
      String(a.name || '').localeCompare(String(b.name || ''))
    );
    const list = sorted.slice(0, 100).map((r: any) => {
      // 交易流水只读下发（与 Web normalizeBankTxns 口径一致：type 归一 in/out，余额空回 null），精简字段控制体积
      let txns: any[] = [];
      try {
        const raw = Array.isArray(r.transactions) ? r.transactions : [];
        txns = raw.map((t: any) => ({
          time: t.time || t.date || '',
          type: (t.type === 'in' || t.type === '收入' || t.type === 'income') ? 'in' : 'out',
          amount: Number(t.amount) || 0,
          balanceAfter: (t.balanceAfter === undefined || t.balanceAfter === null || t.balanceAfter === '') ? null : Number(t.balanceAfter),
          counterparty: t.counterparty || '',
          person: t.person || '',
          remark: t.remark || '',
        }));
      } catch { txns = []; }
      return {
        key: r.key || r.id || '', name: r.name || '', shortName: r.shortName || '',
        bankName: r.bankName || '', branchName: r.branchName || '', bankAccountNo: r.bankAccountNo || '',
        accountType: r.accountType || '', balance: Number(r.balance) || 0,
        status: r.status || '', openDate: day10(r.openDate), person: r.person || '',
        txnCount: txns.length, transactions: txns,
      };
    });
    const totalBalance = hit.reduce((s: number, r: any) => s + (Number(r.balance) || 0), 0);
    res.json({ code: 200, data: { list, total: hit.length, totalBalance } });
  } catch (err: any) {
    console.error('[wx] bank-accounts error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 商机市场（只读） ============

/** 公司名实时解析（与 Web 端 resolveCompany 同口径：快照字段失真时回退 registeredUsers） */
async function companyMap(): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  try {
    const users = await readRows('registeredUsers');
    users.forEach((u: any) => { if (u && u.username && u.companyName) map[u.username] = u.companyName; });
  } catch { /* ignore */ }
  return map;
}

/** 发布方账号：模具租售行存 publisher，成品/发包行存 publisherUsername */
const pubOf = (r: any): string => String(r.publisherUsername || r.publisher || '');
/** 模具类型归一：Web 存 rent/sell，历史数据可能直接存中文 */
const moldModeOf = (r: any): string => {
  const m = String(r.mode || '');
  if (m === 'rent') return '出租';
  if (m === 'sell') return '出售';
  return m;
};
/** 模具价格归一：出租取日租金、出售取售价（与 Web MoldMarketTab 同一取值口径） */
const moldPriceOf = (r: any): number => {
  const v = r.mode === 'sell' ? r.sellPrice : r.mode === 'rent' ? r.rentPrice : pick(r.price, r.targetPrice);
  return Number(v) || 0;
};
/** 图片引用键归一：Web 历史行里混存 localStorage 引用键，服务端无法解析，只保留可直接加载的地址 */
const keepImage = (u: any): string => (
  typeof u === 'string' && /^(https?:\/\/|data:|\/uploads\/|\/api\/)/i.test(u) ? u : ''
);
/** 报价方名称脱敏（与 Web maskName 同口径：对所有查看者统一掩码中间字符） */
const maskName = (s: any): string => {
  const t = String(s || '');
  if (!t) return '';
  if (t.length <= 2) return `${t.slice(0, 1)}*`;
  return `${t[0]}${'*'.repeat(Math.max(1, t.length - 2))}${t[t.length - 1]}`;
};
const firstImage = (r: any): string => {
  if (Array.isArray(r.images)) {
    const hit = r.images.map(keepImage).filter(Boolean)[0];
    if (hit) return hit;
  }
  const own = keepImage(r.image);
  if (own) return own;
  // 主图可能是发布方本机的 blob/引用键（服务端解不出）：回退到随记录同步过来的 SKU 变体图，
  // 与详情接口 images 的取值链保持一致，避免出现「详情有图、列表无图」
  if (Array.isArray(r.variantImages)) {
    const hit = r.variantImages.map((v: any) => keepImage(v && (v.src || v.image))).filter(Boolean)[0];
    if (hit) return hit;
  }
  return '';
};

/** GET /api/wx/market?type=finished|semi|mold —— 商机市场三列表（成品/发包/模具租售） */
router.get('/market', verifyJWT, async (req: Request, res: Response) => {
  try {
    const type = String(req.query.type || 'finished');
    const q = String(req.query.q || '').trim().toLowerCase();
    const companies = await companyMap();
    const coOf = (r: any) => r.publisherCompany || companies[pubOf(r)] || pubOf(r) || '';
    // 卡片「联系」可见性与详情接口 canContact 同口径：由服务端按主体身份键（ownerOf）判定，
    // 客户端只认下发标志——子账号 username 与发布记录里的 owner 可能不同名，前端自比会误判
    const me = await ownerOf(((req as any).user as JWTPayload)?.username || '');
    if (type === 'mold') {
      const rows = await readRows('market_mold_listings');
      // 模具搜索口径与 Web MoldMarketTab 同：标题/模具编号/名称/规格
      const hit = q
        ? rows.filter((r: any) => `${r.title || r.name || r.moldName || ''} ${r.moldCode || ''} ${r.moldName || ''} ${r.spec || ''}`.toLowerCase().includes(q))
        : rows;
      const list = hit.slice(0, 50).map((r: any) => ({
        id: r.key || r.id, title: r.title || r.name || r.moldName || '模具租售',
        price: moldPriceOf(r), publisherCompany: coOf(r), publisherUsername: pubOf(r),
        canContact: !!pubOf(r) && pubOf(r) !== me,
        publishTime: r.publishTime || r.createTime || r.createdAt || '', status: r.status || '',
        image: firstImage(r),
        mode: moldModeOf(r), moldCode: r.moldCode || '', spec: r.spec || '',
      }));
      res.json({ code: 200, data: { list } });
      return;
    }
    // 商机市场已迁独立库：经服务层读取存活记录（成品含实时库存 join + 按查看方库存可见性剥离）
    const viewer = ((req as any).user as JWTPayload)?.username || '';
    const all = await listDecoratedListings(viewer);
    const rows = all.filter((r: any) => (type === 'finished' ? r.type === 'finished' : r.type !== 'finished') && r.status !== '已中标');
    // 成品/发包搜索口径与 Web MarketPage 同：单号/款号/简称/发布公司
    const hit = q
      ? rows.filter((r: any) => `${r.id || r.key || ''} ${r.styleCode || ''} ${r.shortName || ''} ${coOf(r)}`.toLowerCase().includes(q))
      : rows;
    const list = hit.slice(0, 50).map((r: any) => ({
      id: r.id || r.key, styleCode: r.styleCode || '', shortName: r.shortName || '',
      quantity: Number(r.quantity) || 0, targetPrice: Number(r.targetPrice) || 0,
      publisherCompany: coOf(r), publisherUsername: pubOf(r),
      canContact: !!pubOf(r) && pubOf(r) !== me,
      publishTime: r.publishTime || '', status: r.status || '',
      quoteCount: Array.isArray(r.quotes) ? r.quotes.length : 0,
      image: firstImage(r),
    }));
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] market error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/market/:type/:id —— 产品详情（字段与 Web MarketPage 详情弹窗 / MoldMarketTab 详情同口径）
 *  脱敏口径与 Web 一致：报价记录只对发布方自己下发（其他账号 Web 做逐列脱敏，手机端不展示脱敏占位）；
 *  跨账号一律不下发对方联系方式，联系走 /wx/chat/* 站内会话 */
router.get('/market/:type/:id', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const type = String(req.params.type || 'finished');
    const id = String(req.params.id || '');
    const me = await ownerOf(user.username);
    const companies = await companyMap();
    const coOf = (u: string, snap?: any) => String(snap || companies[u] || u || '');
    if (type === 'mold') {
      const rows = await readRows('market_mold_listings');
      const r = rows.find((x: any) => String(x.key || x.id || '') === id);
      if (!r) { res.status(404).json({ code: 404, message: '该模具信息已下架或不存在' }); return; }
      const pub = pubOf(r);
      const specs = (Array.isArray(r.specs) ? r.specs : [])
        .filter((s: any) => s && s.specName)
        .map((s: any) => ({ spec: String(s.specName), qty: Number(s.quantity) || 0 }));
      res.json({ code: 200, data: { detail: {
        id, type, title: r.title || r.moldName || '模具租售',
        moldCode: r.moldCode || '', moldName: r.moldName || '', spec: r.spec || '',
        mode: moldModeOf(r), price: moldPriceOf(r), rent: r.mode === 'rent',
        status: r.status || '', dealt: r.dealt === true,
        publishTime: day10(r.publishTime || r.createTime || r.createdAt),
        images: (Array.isArray(r.images) ? r.images.map(keepImage) : [keepImage(r.image)]).filter(Boolean),
        specs, totalQty: Number(r.totalQuantity) || specs.reduce((s: number, x: any) => s + x.qty, 0),
        remark: r.remark || '',
        publisherUsername: pub, publisherCompany: coOf(pub, r.publisherCompany),
        canContact: !!pub && pub !== me,
      } } });
      return;
    }
    // 商机市场已迁独立库：详情同样经服务层取（库存按查看方白名单剥离，canViewInventory 标记下发）
    const allRows = await listDecoratedListings(user.username);
    const r = allRows.find((x: any) => String(x.id || x.key || '') === id
      && (type === 'finished' ? x.type === 'finished' : x.type !== 'finished'));
    if (!r || r.delisted === true) { res.status(404).json({ code: 404, message: '该商品已下架或不存在' }); return; }
    const pub = pubOf(r);
    const isMine = !!pub && pub === me;
    // 库存可见性：发布方本人恒可见；其余须命中供应商的库存同步设置白名单（服务端已剥离未授权库存）
    const canViewInventory = r.canViewInventory !== false || isMine;
    const variants = (Array.isArray(r.variants) ? r.variants : []).map((v: any) => ({
      color: v.color || '', spec: v.spec || '', productCode: v.productCode || '',
      unitPrice: Number(v.suggestedPrice) || 0, stock: canViewInventory ? (Number(v.actualStock) || 0) : -1, status: v.productStatus || '',
    }));
    const variantImages = (Array.isArray(r.variantImages) ? r.variantImages : [])
      .map((e: any) => ({ color: e.color || '', src: keepImage(e.src || e.image) }))
      .filter((e: any) => e.src);
    const quotes = (Array.isArray(r.quotes) ? r.quotes : []).map((q: any) => ({
      company: coOf(String(q.bidderUsername || ''), q.bidderCompany),
      unitPrice: Number(q.unitPrice) || 0, totalPrice: Number(q.totalPrice) || 0,
      quantity: Number(q.quantity) || 0, deliveryDays: Number(q.deliveryDays) || 0,
      contactPerson: q.contactPerson || '', contactPhone: q.contactPhone || '',
      time: day10(q.quoteTime), status: q.status || '',
    }));
    const images = (Array.isArray(r.images) ? r.images.map(keepImage) : [keepImage(r.image)])
      .concat(variantImages.map((e: any) => e.src)).filter(Boolean);
    res.json({ code: 200, data: { detail: {
      id, type: r.type || type, shortName: r.shortName || '', styleCode: r.styleCode || '',
      productCode: r.productCode || '', unit: r.unit || '件',
      quantity: canViewInventory ? (Number(r.quantity) || 0) : -1, targetPrice: Number(r.targetPrice) || 0,
      status: r.status || '', deadline: day10(r.deadline), auto: r.auto === true,
      processTypes: Array.isArray(r.processTypes) ? r.processTypes : [],
      deposit: Number(r.deposit) || 0, depositStatus: r.depositStatus || '',
      remark: r.remark || '', publishTime: day10(r.publishTime),
      shoeUpper: r.shoeUpper || '', shoeSole: r.shoeSole || '',
      images: Array.from(new Set(images)),
      variants, quoteCount: quotes.length,
      // 报价记录仅发包市场有意义；公司名/联系人对所有查看者统一脱敏（同 Web maskName），
      // 联系方式一律不下发（联系走站内会话）；价格仅发布方本人看全量，其余掩码为 -1
      quotes: type === 'semi' ? quotes.map((q: any) => (isMine ? q : ({
        ...q, company: maskName(q.company), contactPerson: maskName(q.contactPerson), contactPhone: '', unitPrice: -1, totalPrice: -1,
      }))) : [],
      isMine,
      canViewInventory,
      totalStock: canViewInventory ? (variants.reduce((s: number, v: any) => s + Math.max(0, v.stock), 0) || Number(r.quantity) || 0) : -1,
      publisherUsername: pub, publisherCompany: coOf(pub, r.publisherCompany),
      canContact: !!pub && pub !== me,
    } } });
  } catch (err: any) {
    console.error('[wx] market detail error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/market/:id/quote —— 加工厂对发包单提交报价（与 Web 同口径：同单允许多厂报价，同厂重复报价覆盖自身那条）
 *  写入独立库 market_listings 目标行的 quotes[]（单行读改写，不再整键覆盖）；待报价首报后流转为报价中 */
router.post('/market/:id/quote', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const me = await ownerOf(user.username);
    const id = String(req.params.id || '');
    const unitPrice = Number(req.body?.unitPrice);
    if (!id || !(unitPrice > 0)) { res.status(400).json({ code: 400, message: '请填写有效的报价单价' }); return; }
    const companies = await companyMap();
    const rows = await listDecoratedListings(user.username);
    const r = rows.find((x: any) => String(x.id || x.key || '') === id && x.type !== 'finished');
    if (!r || r.delisted === true) { res.status(404).json({ code: 404, message: '该发包单已下架或不存在' }); return; }
    if (r.status === '已中标' || r.status === '已关闭') { res.status(400).json({ code: 400, message: `该发包单${r.status}，不可报价` }); return; }
    const mine: any = {
      key: `q_${me}_${Date.now()}`,
      bidderUsername: me, bidderCompany: companies[me] || me,
      factoryUsername: me, factoryCompany: companies[me] || me,
      unitPrice, totalPrice: Number(req.body?.totalPrice) || unitPrice * (Number(r.quantity) || 1),
      quantity: Number(r.quantity) || 0, deliveryDays: Number(req.body?.deliveryDays) || 0,
      contactPerson: String(req.body?.contactPerson || ''), contactPhone: String(req.body?.contactPhone || ''),
      remark: String(req.body?.remark || ''), quoteTime: new Date().toISOString(), status: '待确认',
    };
    const result = await mergeQuote(String(r.key || ''), mine);
    if (!result.ok) { res.status(400).json({ code: 400, message: result.message || '报价失败' }); return; }
    res.json({ code: 200, data: { saved: true, quoteCount: result.quoteCount } });
  } catch (err: any) {
    console.error('[wx] market quote error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 仓库统计手机录入（与 Web WarehouseStatsPage 同口径） ============

/** 仓库统计记录统一按创建时间倒序（与 Web WarehouseStatsPage 的 sortByCreatedDesc 同口径） */
const wsNormalizeCreatedKey = (value: unknown): string => {
  const m = String(value || '').trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (!m) return '';
  const p = (n?: string) => String(Number(n || 0)).padStart(2, '0');
  return `${m[1]}-${p(m[2])}-${p(m[3])} ${p(m[4])}:${p(m[5])}:${p(m[6])}`;
};
/** 只取真正的创建时间字段，不用 lastEditTime（编辑时间≠创建时间） */
const wsCreatedTimeKeyOf = (r: any): string => {
  if (!r) return '';
  const candidates = [r.createdTime, r.createTime, r.createdAt, r.createDate, r.date, r.qcDate, r.month];
  for (const c of candidates) {
    const s = wsNormalizeCreatedKey(c);
    if (s) return s;
  }
  return '';
};
/** 从 key 内嵌毫秒时间戳（如 WS-1767000000000-abcd）还原先后，用于同日精确排序 */
const wsKeyTimestampOf = (r: any): number => {
  const m = String(r?.key || r?.id || '').match(/-(\d{10,13})(?:-|$)/);
  return m ? Number(m[1]) : 0;
};
const wsSortByCreatedDesc = <T,>(rows: T[]): T[] => {
  if (!Array.isArray(rows) || rows.length < 2) return rows || [];
  return rows.slice().sort((a: any, b: any) => {
    const ta = wsCreatedTimeKeyOf(a);
    const tb = wsCreatedTimeKeyOf(b);
    if (ta !== tb) return ta > tb ? -1 : 1;
    const ka = wsKeyTimestampOf(a);
    const kb = wsKeyTimestampOf(b);
    if (ka !== kb) return kb - ka;
    return 0;
  });
};

/** POST /api/wx/ws/:kind —— kind=stock|pick|urgent|note；工资派生与 Web 保存同公式（数量×材质工价） */
router.post('/ws/:kind', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const kind = String(req.params.kind || '');
    if (!(await requireWxMenu(req, res, 'ecommerce/warehouse-stats'))) return;
    const name = await displayNameOf(user.username);
    const ymd = localYmd();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dateOf = (v: any): string => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : ymd);
    if (kind === 'note') {
      const type = req.body.type === 'punishment' ? 'punishment' : 'reward';
      const note = String(req.body.note || '').trim();
      const person = String(req.body.person || '').trim();
      const amount = Number(req.body.amount);
      if (!note || !person || !(amount > 0)) {
        res.status(400).json({ code: 400, message: '备注内容/人员/金额(>0)为必填' });
        return;
      }
      const date = dateOf(req.body.date);
      const dsKey = `ws_note_${owner}`;
      const rows = await readRows(dsKey);
      const rec: any = { key: `NT-${suffix}`, note, person, amount, date, month: date.slice(0, 7), type, createdTime: businessDateTimeSec() };
      await writeRows(dsKey, [rec, ...rows], owner);
      notifyWebReload([dsKey], owner);
      res.json({ code: 200, data: { saved: true, record: rec } });
      return;
    }
    if (kind === 'pick') {
      const orderNo = String(req.body.orderNo || '').trim();
      const qty = Number(req.body.quantity);
      if (!orderNo || !(qty > 0)) {
        res.status(400).json({ code: 400, message: '内部单号/数量(>0)为必填' });
        return;
      }
      const dsKey = `ws_pick_${owner}`;
      const rows = await readRows(dsKey);
      // 配货统一工价：与 Web 同口径取工价表第一条
      const rates = await readRows(`ws_pickWage_${owner}`);
      const unifiedRate = Number(rates[0]?.rate) || 0;
      const month = /^\d{4}-\d{2}$/.test(String(req.body.month || '')) ? String(req.body.month) : ymd.slice(0, 7);
      const rec: any = {
        key: `PK-${suffix}`, orderNo, quantity: qty,
        priceRate: unifiedRate, wage: qty * unifiedRate, material: '', image: '',
        createdAt: ymd, createdTime: businessDateTimeSec(), creator: name,
        picker: String(req.body.picker || '').trim() || name,
        month,
      };
      await writeRows(dsKey, [rec, ...rows], owner);
      notifyWebReload([dsKey], owner);
      res.json({ code: 200, data: { saved: true, record: rec } });
      return;
    }
    if (kind === 'stock' || kind === 'urgent') {
      const orderNo = String(req.body.orderNo || '').trim();
      const qty = Number(req.body.quantity);
      if (!orderNo || !(qty > 0)) {
        res.status(400).json({ code: 400, message: '内部单号/数量(>0)为必填' });
        return;
      }
      const dsKey = kind === 'stock' ? `ws_stock_${owner}` : `ws_urgent_${owner}`;
      const rows = await readRows(dsKey);
      // 急采内部单号查重（与 Web 新增守卫同口径）
      if (kind === 'urgent' && rows.some((r: any) => String(r.orderNo || '') === orderNo)) {
        res.status(409).json({ code: 409, message: `内部单号 ${orderNo} 已存在，不能重复新增` });
        return;
      }
      const date = dateOf(req.body.date);
      const material = String(req.body.material || '').trim();
      const rates = await readRows(kind === 'stock' ? `ws_wage_${owner}` : `ws_urgentWage_${owner}`);
      const rateRow = rates.find((r: any) => String(r.material || '') === material);
      const rate = Number(rateRow?.rate) || 0;
      const packRate = Number(rateRow?.packRate) || 0;
      const teamRate = Number(rateRow?.teamRate) || 0;
      // 人员默认：质检员默认当前用户，打包员/外贸组长取首条分组（与 Web 新建默认同口径）
      const groups = await readRows(`ws_group_${owner}`);
      const g0 = groups[0] || {};
      const inspector = String(req.body.inspector || '').trim() || name;
      const packer = String(req.body.packer || '').trim() || String(g0.packer || '');
      const foreignTeam = String(req.body.foreignTeam || '').trim() || String(g0.foreignTeam || '');
      const grp = groups.find((g: any) => g && g.inspector === inspector) || {};
      const rec: any = {
        key: `${kind === 'stock' ? 'WS' : 'UG'}-${suffix}`,
        orderNo, quantity: qty, material,
        productCode: String(req.body.productCode || '').trim(),
        priceRate: rate, packWage: qty * packRate, commission: qty * teamRate,
        packer, foreignTeam,
        remark: String(req.body.remark || '').trim(),
        image: String(req.body.image || '').trim(),
        creator: name, lastEditor: name, lastEditTime: new Date().toISOString(), createdTime: businessDateTimeSec(),
        date, month: date.slice(0, 7),
      };
      if (kind === 'stock') {
        rec.qcWage = qty * rate;
        rec.qcInspector = inspector;
        rec.person = String(req.body.person || '').trim() || name;
      } else {
        rec.wage = qty * rate;
        rec.qcDate = date;
        rec.inspector = inspector;
        rec.inspectorId = String(req.body.inspectorId || '').trim() || String(grp.inspectorId || '');
        rec.isDuplicate = false;
      }
      await writeRows(dsKey, [rec, ...rows], owner);
      notifyWebReload([dsKey], owner);
      res.json({ code: 200, data: { saved: true, record: rec } });
      return;
    }
    res.status(404).json({ code: 404, message: '未知录入类型' });
  } catch (err: any) {
    console.error('[wx] ws create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

const WS_KINDS = ['stock', 'pick', 'urgent', 'note'];

/** GET /api/wx/ws/:kind/:key —— 手机详情：回传该记录的原始字段（工资类为已派生值，与 Web 同结构） */
router.get('/ws/:kind/:key', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'ecommerce/warehouse-stats'))) return;
    const name = await displayNameOf(user.username);
    const kind = String(req.params.kind || '');
    if (!WS_KINDS.includes(kind)) {
      res.status(404).json({ code: 404, message: '未知记录类型' });
      return;
    }
    const rows = await readRows(`ws_${kind}_${owner}`);
    const rec = rows.find((r: any) => String(r.key || '') === String(req.params.key || ''));
    if (!rec) {
      res.status(404).json({ code: 404, message: '记录不存在' });
      return;
    }
    // 查看闸（与 Web 非负责人仅见本人记录同源）；奖惩为配置类页签不受负责人过滤
    if (kind !== 'note' && !(await wsCanViewAll(owner, user.username)) && String(rec.creator || '') !== name) {
      res.status(403).json({ code: 403, message: '无权限查看该记录（非负责人仅见本人记录）' });
      return;
    }
    res.json({ code: 200, data: { record: rec } });
  } catch (err: any) {
    console.error('[wx] ws detail error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** PUT /api/wx/ws/:kind/:key —— 手机编辑：只改可录入字段，工资/月份按 Web 保存同公式重新派生 */
router.put('/ws/:kind/:key', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'ecommerce/warehouse-stats'))) return;
    const kind = String(req.params.kind || '');
    if (!WS_KINDS.includes(kind)) {
      res.status(404).json({ code: 404, message: '未知记录类型' });
      return;
    }
    const name = await displayNameOf(user.username);
    const dsKey = `ws_${kind}_${owner}`;
    const rows = await readRows(dsKey);
    const idx = rows.findIndex((r: any) => String(r.key || '') === String(req.params.key || ''));
    if (idx < 0) {
      res.status(404).json({ code: 404, message: '记录不存在' });
      return;
    }
    const rec: any = { ...rows[idx] };
    // 编辑闸（与 Web canModify 同源）：创建人本人或编辑负责人（管理员豁免）；奖惩为配置类页签不闸
    if (kind !== 'note') {
      if (!(await wsCanViewAll(owner, user.username)) && String(rec.creator || '') !== name) {
        res.status(403).json({ code: 403, message: '无权限查看该记录（非负责人仅见本人记录）' });
        return;
      }
      const canModify = (await wsCanEditAll(owner, user.username)) || String(rec.creator || '') === name;
      if (!canModify) {
        res.status(403).json({ code: 403, message: '无权限编辑该记录（仅创建人或编辑负责人可改）' });
        return;
      }
    }
    const str = (k: string) => String(req.body[k] || '').trim();
    const has = (k: string) => req.body[k] !== undefined;
    if (kind === 'note') {
      if (has('person')) rec.person = str('person');
      if (has('note')) rec.note = str('note');
      if (has('amount')) rec.amount = Number(req.body.amount) || 0;
      if (has('type')) rec.type = req.body.type === 'punishment' ? 'punishment' : 'reward';
      if (has('date') && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date))) {
        rec.date = String(req.body.date);
        rec.month = rec.date.slice(0, 7);
      }
      if (!rec.person || !rec.note || !(Number(rec.amount) > 0)) {
        res.status(400).json({ code: 400, message: '人员/备注内容/金额(>0)为必填' });
        return;
      }
    } else if (kind === 'pick') {
      if (has('orderNo')) rec.orderNo = str('orderNo');
      if (has('quantity')) rec.quantity = Number(req.body.quantity) || 0;
      if (has('picker')) rec.picker = str('picker');
      if (has('month') && /^\d{4}-\d{2}$/.test(String(req.body.month))) rec.month = String(req.body.month);
      if (!rec.orderNo || !(Number(rec.quantity) > 0)) {
        res.status(400).json({ code: 400, message: '内部单号/数量(>0)为必填' });
        return;
      }
      // 配货统一工价：与 Web 保存同口径取工价表第一条重算计件工资
      const rates = await readRows(`ws_pickWage_${owner}`);
      const unifiedRate = Number(rates[0]?.rate) || 0;
      rec.priceRate = unifiedRate;
      rec.wage = (Number(rec.quantity) || 0) * unifiedRate;
    } else {
      // 备货/急采：质检员字段名不同（stock=qcInspector，urgent=inspector），工价一律按材质重查
      if (has('orderNo')) rec.orderNo = str('orderNo');
      if (has('quantity')) rec.quantity = Number(req.body.quantity) || 0;
      if (has('material')) rec.material = str('material');
      if (has('productCode')) rec.productCode = str('productCode');
      if (has('remark')) rec.remark = str('remark');
      if (has('image')) rec.image = str('image');
      if (has('packer')) rec.packer = str('packer');
      if (has('foreignTeam')) rec.foreignTeam = str('foreignTeam');
      if (has('inspector')) {
        if (kind === 'stock') rec.qcInspector = str('inspector');
        else rec.inspector = str('inspector');
      }
      if (has('date') && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date))) {
        rec.date = String(req.body.date);
        rec.month = rec.date.slice(0, 7);
        if (kind === 'urgent') rec.qcDate = rec.date;
      }
      if (!rec.orderNo || !(Number(rec.quantity) > 0)) {
        res.status(400).json({ code: 400, message: '内部单号/数量(>0)为必填' });
        return;
      }
      if (kind === 'urgent' && rows.some((r: any) => String(r.key || '') !== String(rec.key || '') && String(r.orderNo || '') === String(rec.orderNo))) {
        res.status(409).json({ code: 409, message: `内部单号 ${rec.orderNo} 已存在，不能重复` });
        return;
      }
      const rates = await readRows(kind === 'stock' ? `ws_wage_${owner}` : `ws_urgentWage_${owner}`);
      const rateRow: any = rates.find((r: any) => String(r.material || '') === String(rec.material || '')) || {};
      const qty = Number(rec.quantity) || 0;
      rec.priceRate = Number(rateRow.rate) || 0;
      if (kind === 'stock') rec.qcWage = qty * rec.priceRate;
      else rec.wage = qty * rec.priceRate;
      rec.packWage = qty * (Number(rateRow.packRate) || 0);
      rec.commission = qty * (Number(rateRow.teamRate) || 0);
      if (kind === 'urgent') {
        const groups = await readRows(`ws_group_${owner}`);
        const grp: any = groups.find((g: any) => g && g.inspector === rec.inspector) || {};
        rec.inspectorId = String(grp.inspectorId || rec.inspectorId || '');
      }
    }
    rec.lastEditor = name;
    rec.lastEditTime = new Date().toISOString();
    const next = [...rows];
    next[idx] = rec;
    await writeRows(dsKey, next, owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] ws update error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/newstyle —— 新款进度主表单手机录入（与 Web 新增新款弹窗同字段同派生口径） */
router.post('/newstyle', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'ecommerce/progress'))) return;
    const name = await displayNameOf(user.username);
    const styleCode = String(req.body.styleCode || '').trim();
    if (!styleCode) {
      res.status(400).json({ code: 400, message: '货号为必填' });
      return;
    }
    const dsKey = `newstyle_progress_${owner}`;
    // 真表优先读取，保证旧键双写时也含真表全量
    const rows = await readNewStyleRows(owner, 'progress');
    // 派生字段与 Web handleSave 新增分支同口径：状态类默认值 + 创建日今天 + 创建人当前用户
    const rec: any = {
      key: `ns-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      styleCode,
      image: String(req.body.image || ''),
      costPrice: Number(req.body.costPrice) || 0,
      craft: String(req.body.craft || '').trim(),
      color: String(req.body.color || '').trim(),
      sizeRange: String(req.body.sizeRange || '').trim(),
      factory: String(req.body.factory || '').trim(),
      brand: String(req.body.brand || '').trim(),
      photoThenList: String(req.body.photoThenList || '').trim(),
      photoPlace: '', jstImported: false,
      createdAt: localYmd(),
      photoRecvDate: '', photoRecvStatus: '未收到', photoPlanDate: '',
      arrivalStatus: '未到货', arrivalDate: '', returnDate: '',
      platforms: [], listPlanDate: '', listDoneDate: '',
      remark: String(req.body.remark || '').trim(),
      creator: name,
    };
    // 权威真表 newstyle_records：与 Web /api/newstyle/save 同源，网页端 /api/newstyle/list 才能看到本次新增。
    // 同时双写旧键 dsKey：兼容尚未更新的小程序客户端仍从旧键读取的路径，避免升级期丢数据。
    await upsertNewStyleRow(owner, 'progress', rec.key, JSON.stringify(rec), Date.now());
    await writeRows(dsKey, [rec, ...rows], owner);
    // 通知键与网页端 subscribeRemoteDataset 订阅的 newstyle_progress_<owner> 对齐，网页端收到即重拉真表
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] newstyle create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/ws-materials/:kind —— 材质下拉候选：工价表材质 ∪ 已有记录材质去重（与 Web 材质下拉同源） */
router.get('/ws-materials/:kind', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'ecommerce/warehouse-stats'))) return;
    const kind = String(req.params.kind || '');
    const wageKey = kind === 'urgent' ? `ws_urgentWage_${owner}` : `ws_wage_${owner}`;
    const recKey = kind === 'urgent' ? `ws_urgent_${owner}` : `ws_stock_${owner}`;
    const [wages, recs] = await Promise.all([readRows(wageKey), readRows(recKey)]);
    const materials = Array.from(new Set([
      ...wages.map((r: any) => String(r.material || '').trim()),
      ...recs.map((r: any) => String(r.material || '').trim()),
    ].filter(Boolean)));
    res.json({ code: 200, data: { materials } });
  } catch (err: any) {
    console.error('[wx] ws-materials error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/schedule-board?date= —— 生产排期看板：生产线×三班网格（与 Web ScheduleBoard 同键同口径） */
router.get('/schedule-board', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const schedMenu = await canViewMenus(user.username, ['production/production-schedule']);
    if (!schedMenu['production/production-schedule']) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : localYmd();
    // 生产线集合与 Web 同键；未配置时回退默认三条线（与 ScheduleBoard 初始化同口径）
    let lines = (await readRows(`production_schedule_lines_${owner}`)).map(String).filter(Boolean);
    if (!lines.length) lines = ['生产线1', '生产线2', '生产线3'];
    const shifts = [
      { key: 'morning', label: '上午', range: '08:00-12:00' },
      { key: 'afternoon', label: '下午', range: '13:00-17:00' },
      { key: 'evening', label: '晚上', range: '18:00-22:00' },
    ];
    const rows = await readRows(`pageData_production_production-schedule_${owner}`);
    const day = rows.filter((r: any) => String(r.startDate || '').slice(0, 10) === date);
    // 订单/加工/商品数据先读：排期格内「款式编码×数量」需按 productionOrderId 回查订单计划明细做款式前缀聚合
    const [poRows, procRows, products] = await Promise.all([
      readRows(`pageData_production_production-order_${owner}`),
      readRows(`pageData_production_processing-order_${owner}`),
      readRows(`pageData_basic-data_product-list_${owner}`),
    ]);
    const prefixOf = (code: any): string => {
      const s = String(code || '');
      const m = s.match(/^[^-]+(?:-[^-]+)*?(?=\s*-\s*[\u4e00-\u9fff])/);
      if (m) return m[0];
      const n = s.match(/^\d+/);
      return n ? n[0] : s;
    };
    // 款式前缀按生产单聚合（与订单卡 styleQty 同源正则）：排期格内改显示「款式编码×数量」替代生产单号
    const stylePrefixByPo = new Map<string, string>();
    poRows.forEach((r: any) => {
      const planItems: any[] = Array.isArray(r.planItems) ? r.planItems : [];
      const src = planItems.length ? planItems.map((it: any) => it.productCode || it.styleCode || '') : [r.styleCode || r.productCode || ''];
      const prefixes = Array.from(new Set(src.map(prefixOf).filter(Boolean)));
      if (prefixes.length) stylePrefixByPo.set(String(r.id || ''), prefixes.join('、'));
    });
    const cells: Record<string, { total: number; items: { no: string; qty: number }[] }> = {};
    lines.forEach(l => shifts.forEach(s => {
      const its = day.filter((r: any) => r.line === l && r.shift === s.key);
      cells[`${l}|${s.key}`] = {
        total: its.reduce((sum: number, r: any) => sum + (Number(r.planQty) || 0), 0),
        items: its.map((r: any) => ({ no: stylePrefixByPo.get(String(r.productionOrderId || '')) || String(r.productionOrderId || r.id || ''), qty: Number(r.planQty) || 0 })),
      };
    }));
    // 待产订单卡片（与 Web ScheduleBoard 左侧待排产面板同源）：PO 前缀 + 非完成/取消；
    // 模具编号按 productCode 回查商品主数据，半成品加工按 poId 聚合，款式编码 X 数量与 production 分支同聚合口径
    const scheduledByPo = new Map<string, number>();
    rows.forEach((r: any) => {
      const k = String(r.productionOrderId || '');
      if (k) scheduledByPo.set(k, (scheduledByPo.get(k) || 0) + (Number(r.planQty) || 0));
    });
    const stText: Record<string, string> = { pending: '待排产', processing: '生产中', completed: '已完成', cancelled: '已取消', warning: '异常' };
    const prodByCode = new Map(products.map((p: any) => [String(p.productCode || ''), p]));
    const orders = poRows
      .filter((r: any) => /^PO-/.test(String(r.id || '')) && !['completed', 'cancelled'].includes(String(r.status || '')))
      .map((r: any) => {
        const plan = Number(r.planQuantity ?? r.quantity ?? r.productionQty) || 0;
        const pending = Math.max(0, plan - (scheduledByPo.get(String(r.id)) || 0));
        const planItems: any[] = Array.isArray(r.planItems) ? r.planItems : [];
        const first: any = planItems[0] || {};
        const prod: any = prodByCode.get(String(first.productCode || r.productCode || '')) || {};
        const moldCode = String(prod.moldCode || first.moldCode || '');
        const qtyByStyle = new Map<string, number>();
        if (planItems.length) {
          planItems.forEach((it: any) => {
            const code = prefixOf(it.productCode || it.styleCode || '');
            if (!code) return;
            qtyByStyle.set(code, (qtyByStyle.get(code) || 0) + (Number(it.productionQty ?? it.quantity) || 0));
          });
        } else {
          const code = prefixOf(r.styleCode || r.productCode || '');
          if (code) qtyByStyle.set(code, plan);
        }
        const styleQty = Array.from(qtyByStyle.entries()).map(([c, q]) => `${c} X ${q}`).join('、');
        const semis = procRows.filter((p: any) => String(p.poId || '') === String(r.id));
        const semiDone = semis.filter((p: any) => String(p.status || '') === 'completed').length;
        const semiText = semis.length ? `${semiDone}/${semis.length} 完成` : '未生成加工单';
        // 排期记录与派生状态：有排期记录即「已排产」，修复「排过仍显示待排产」
        const mySched = rows.filter((r0: any) => String(r0.productionOrderId || '') === String(r.id));
        return {
          id: String(r.id), moldCode, styleQty,
          image: String(first.image || prod.image || ''),
          productName: String(first.productName || prod.shortName || r.productName || ''),
          planQty: plan, pending, semiText,
          scheduledQty: scheduledByPo.get(String(r.id)) || 0,
          statusText: mySched.length ? '已排产' : '待排产',
          schedules: mySched.map((r0: any) => ({
            key: String(r0.key || ''), id: String(r0.id || ''), line: String(r0.line || ''),
            shift: String(r0.shift || ''), startDate: day10(r0.startDate), planQty: Number(r0.planQty) || 0,
          })),
          fields: [
            ['生产单号', String(r.id)],
            ['状态', stText[String(r.status || '')] || pick(r.status, '—')],
            ['客户', pick(r.customerName, '—')],
            ['计划数量', String(plan)],
            ['待排', String(pending)],
            ['模具编号', moldCode || '—'],
            ['款式编码', styleQty || '—'],
            ['计划完工', day10(pick(r.planEnd, r.endDate, '')) || '—'],
            ['负责人', pick(r.person, '—')],
            ['半成品加工', semiText],
          ] as [string, string][],
        };
      })
      .filter((o: any) => !['completed', 'cancelled'].includes(o.statusText === '已排产' ? '' : ''));
    // 注：不再按 pending>0 过滤——待排产区由小程序客户端筛 pending>0，下方全量列表含已排产订单供搜索/改排期
    res.json({
      code: 200,
      data: {
        date, lines, shifts, cells, orders,
        dayTotal: day.reduce((s: number, r: any) => s + (Number(r.planQty) || 0), 0),
      },
    });
  } catch (err: any) {
    console.error('[wx] schedule-board error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/schedule —— 手机排期登记：与 Web ScheduleBoard 拖拽落库同源码同键（PS-YYYYMMDD-NN 编号 + shift 字段 + 待排量钳制） */
router.post('/schedule', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const schedMenu = await canViewMenus(user.username, ['production/production-schedule']);
    if (!schedMenu['production/production-schedule']) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const poId = String(req.body.productionOrderId || '');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? String(req.body.date) : localYmd();
    const line = String(req.body.line || '').trim();
    const shift = String(req.body.shift || '').trim();
    const qty = Number(req.body.qty);
    if (!poId || !line || !['morning', 'afternoon', 'evening'].includes(shift) || !(qty > 0)) {
      res.status(400).json({ code: 400, message: '订单/生产线/班次/数量(>0)为必填' });
      return;
    }
    const scKey = `pageData_production_production-schedule_${owner}`;
    const [omRows, scRows] = await Promise.all([
      readRows(`pageData_production_production-order_${owner}`),
      readRows(scKey),
    ]);
    const order = omRows.find((o: any) => String(o.id || '') === poId);
    if (!order) { res.status(404).json({ code: 404, message: '生产订单不存在' }); return; }
    const plan = Number(order.planQuantity ?? order.quantity ?? order.productionQty) || 0;
    const scheduled = scRows.filter((r: any) => String(r.productionOrderId || '') === poId)
      .reduce((s: number, r: any) => s + (Number(r.planQty) || 0), 0);
    const pending = Math.max(0, plan - scheduled);
    if (qty > pending) { res.status(400).json({ code: 400, message: `超出剩余可排数量（${pending}）` }); return; }
    // 编号与 Web genScheduleNo 同源：PS-YYYYMMDD-NN 顺序补位
    const prefix = `PS-${date.replace(/-/g, '')}`;
    const used = new Set(scRows.map((r: any) => String(r.id || '')).filter((v: string) => v.startsWith(prefix)));
    let n = used.size + 1;
    let no = `${prefix}-${String(n).padStart(2, '0')}`;
    while (used.has(no)) { n += 1; no = `${prefix}-${String(n).padStart(2, '0')}`; }
    const rec: any = {
      key: `sc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      id: no, productionOrderId: poId, salesOrderId: order.salesOrderId || '',
      productName: order.productName || '', customerName: order.customerName || '',
      planQty: qty, line, shift, startDate: date, endDate: date,
      person: order.person || '', status: 'pending', createTime: new Date().toLocaleString('zh-CN'),
    };
    await writeRows(scKey, [rec, ...scRows], owner);
    notifyWebReload([scKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] schedule create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** PUT /api/wx/schedule/:key —— 手机修改排期：与新增同闸同钳制（可排量 = 计划 − 同单其他排期记录合计） */
router.put('/schedule/:key', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const schedMenu = await canViewMenus(user.username, ['production/production-schedule']);
    if (!schedMenu['production/production-schedule']) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const scKey = `pageData_production_production-schedule_${owner}`;
    const rows = await readRows(scKey);
    const idx = rows.findIndex((r: any) => String(r.key || '') === String(req.params.key || ''));
    if (idx < 0) { res.status(404).json({ code: 404, message: '排期记录不存在' }); return; }
    const rec: any = { ...rows[idx] };
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? String(req.body.date) : day10(pick(rec.startDate, ''));
    const line = String(req.body.line || rec.line || '').trim();
    const shift = ['morning', 'afternoon', 'evening'].includes(String(req.body.shift || '')) ? String(req.body.shift) : String(rec.shift || '');
    const qty = Number(req.body.qty);
    if (!line || !shift || !date) { res.status(400).json({ code: 400, message: '日期/生产线/班次不合法' }); return; }
    const [omRows] = await Promise.all([readRows(`pageData_production_production-order_${owner}`)]);
    const order = omRows.find((o: any) => String(o.id || '') === String(rec.productionOrderId || ''));
    const plan = order ? (Number(order.planQuantity ?? order.quantity ?? order.productionQty) || 0) : 0;
    const others = rows.filter((r: any, i: number) => i !== idx && String(r.productionOrderId || '') === String(rec.productionOrderId || ''))
      .reduce((s: number, r: any) => s + (Number(r.planQty) || 0), 0);
    const cap = Math.max(0, plan - others);
    if (!(qty > 0) || qty > cap) { res.status(400).json({ code: 400, message: `排期数量需在 1~${cap} 之间` }); return; }
    rec.startDate = date; rec.endDate = date; rec.line = line; rec.shift = shift; rec.planQty = qty;
    const next = rows.map((r: any, i: number) => (i === idx ? rec : r));
    await writeRows(scKey, next, owner);
    notifyWebReload([scKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] schedule update error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/recon-records —— 对账管理真值：供应商平台分平台库 recon_db_supplier_<owner> 存活记录（墓碑不入列） */
router.get('/recon-records', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'customer/reconciliation'))) return;
    const data = await listReconciliationRecordsForRole(owner, 'supplier');
    data.list = data.list.filter((record: any) => !isReconciliationHistoryRecord(record));
    const list = data.list.map((r: any) => ({
      key: String(r.key || ''), docNo: String(r.docNo || ''),
      customerName: String(r.customerName || (String(r.initiator || '') === 'supplier' ? (r.counterparty || '') : '') || ''),
      supplierName: String(r.supplierName || (String(r.initiator || '') === 'purchaser' ? (r.counterparty || '') : '') || ''),
      ourAmount: Number(r.ourAmount) || 0, theirAmount: Number(r.theirAmount) || 0,
      initiator: String(r.initiator || ''), createdAt: String(r.createdAt || r.initiatedAt || ''),
      reconResult: String(r.reconResult || ''),
    }));
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] recon-records error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 采购商「供应商」模块（小程序只读，与 Web 采购商平台同源） ============
// 四个子菜单各自的数据源：
// - 供应商列表：服务端权威真表 supplier_directory（已替代 purchaser_suppliers_<owner>，见 cooperation-store）
// - 合作申请：服务端权威真表 cooperation_apps（已替代全局键 cooperation_applications）
// - 采购账单：服务端权威真表 purchase_bill_records（已替代 purchaser_bills_<owner> 整 JSON 数据集）
// - 对账管理：分平台对账库 recon_db_purchaser_<owner>（本方=采购商，故 ourAmount 为采方金额）
// 全部按 ownerOf(user.username) 做租户隔离；均为只读，不引入任何写路径，避免小程序误写权威真表。

/** GET /api/wx/purchaser-suppliers?q= —— 采购商供应商列表（与 Web PurchaserSupplierList 同口径）
 *  数据源直接复用网页端 /cooperation/snapshot 的 buildSnapshot(owner).suppliers，与网页端严格同源：
 *  0) 关系视图主导 + 旧真表按账号/编号去重补充，并过滤 hiddenForBuyer/_relationHidden 软隐藏行
 *     —— 旧真表里被软隐藏的终止残留行（如已终止/终止中的历史合作）网页端不显示，小程序此前
 *     直读真表会把它们一并下发，这正是「两端列表信息不一致 / 多出几家」的根因；
 *  在此基础上再复用网页端加载时的三项自愈，确保口径进一步收敛：
 *  1) 状态白名单：只放行 approved/pending/terminating/terminated，空状态行直接排除；
 *  2) 剪掉自引用行（supplierUsername === owner）与三无行（账号/编号/名称全空）；
 *  3) 同源去重：按供应商编码 > 账号 > 公司编号 > 名称分组，保留凭证全/状态新的主条目并吸收空字段。
 *  采购金额/已付货款/应付欠款取 supplierPaySummary（与 Web /analytics/summary?scope=supplier-pay 同源，
 *  即「应付欠款 = 采购金额 − 已付货款」）算好，服务端直接挂到每行下发；小程序不再自行匹配，
 *  也不再依赖单独统计接口（那条新路由在未部署环境为 404，曾导致欠款恒为 0）。
 *  详情所需字段：purchaseAmount、paidAmount、dueAmount、paymentRecords（已付货款明细，裁剪字段）。
 */
router.get('/purchaser-suppliers', verifyJWT, async (req: Request, res: Response) => {
  try {
    if (!(await requirePurchaserMenu(req, res, 'purchaser/suppliers/list'))) return;
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const q = String(req.query.q || '').trim().toLowerCase();

    // 统计口径与 Web supplier-pay 完全一致；失败不拖垮列表（欠款退化为 0）
    let payRows: any[] = [];
    let partyIndex: Awaited<ReturnType<typeof buildServerPartyIndex>> | null = null;
    try {
      const [stats, index] = await Promise.all([
        supplierPaySummary(owner),
        buildServerPartyIndex(),
      ]);
      partyIndex = index;
      payRows = Array.isArray(stats?.summary) ? stats.summary : [];
    } catch (e: any) {
      console.error('[wx] purchaser-suppliers pay stats error:', e.message);
    }
    /** 与 Web resolvePayStats 同款多键匹配：供应商编码 / 主体身份 / ID / 账号 / 编号 / 名称。 */
    const payOf = (s: any): any => {
      const identity = partyIndex ? partyIndex.identity({
        username: s.supplierUsername,
        no: s.supplierNo,
        name: s.supplierName,
      }) : '';
      return matchSupplierPayStats(s, payRows, identity);
    };
    /** 付款明细裁剪下发：只保留小程序明细弹窗所需字段，避免整行数据外泄/体积过大 */
    const payDetailsOf = (pay: any): any[] => {
      const rows = Array.isArray(pay?.paymentRecords) ? pay.paymentRecords : [];
      return rows.map((r: any) => ({
        key: String(r.key || ''),
        payDate: String(r.payDate || ''),
        amount: Number(r.amount) || 0,
        bankAccount: String(r.bankAccount || ''),
        bankName: String(r.bankName || ''),
        bankAccountNo: String(r.bankAccountNo || ''),
        operator: String(r.operator || ''),
        screenshot: String(r.screenshot || ''),
      }));
    };

    // 与网页端 /cooperation/snapshot 的 suppliers 完全同源：关系视图主导 + 旧真表按账号/编号去重补充
    // + hiddenForBuyer/_relationHidden 软隐藏过滤。切数据源前直接读 supplier_directory 真表，
    // 会把已被软隐藏的终止残留行（网页端看不到）一并下发，表现为两端列表信息不一致。
    const snapshot = await buildSnapshot(owner);
    const parsed = (Array.isArray(snapshot?.suppliers) ? snapshot.suppliers : [])
      .filter((x: any) => x && typeof x === 'object');

    // 1) 状态白名单 + 自引用/三无剪枝（与 Web supplierList 同口径）
    const STATUS_SET = new Set(['approved', 'pending', 'terminating', 'terminated']);
    const valid = parsed.filter((s: any) => {
      if (!STATUS_SET.has(String(s.cooperationStatus || ''))) return false;
      const uname = String(s.supplierUsername || '').trim();
      if (uname && uname === owner) return false;
      if (!uname && !String(s.supplierNo || '').trim() && !String(s.supplierName || '').trim()) return false;
      return true;
    });

    // 2) 同源去重：供应商编码 > 账号 > 公司编号 > 名称分组，主条目取凭证全/状态新/时间新者
    const keyOf = (s: any): string => {
      // 供应商编码是稳定唯一身份（与 Web dedupePurchaserSuppliers 同口径）：
      // 未合作同名供应商没有账号/公司编号，只能靠编码区分，不能按同名合并成一行。
      const code = String(s.supplierCode || '').trim().toUpperCase();
      if (code) return 'code:' + code;
      const uname = String(s.supplierUsername || '').trim();
      if (uname) return 'u:' + uname;
      const no = String(s.supplierNo || '').trim();
      if (no) return 'n:' + no.toUpperCase();
      return 'c:' + String(s.supplierName || '').trim();
    };
    const tsOf = (s: any): number => Number(s.statusTs || 0) || Date.parse(String(s.addedDate || '').replace(/-/g, '/')) || 0;
    const weightOf = (s: any): number =>
      (String(s.supplierUsername || '').trim() ? 4 : 0) +
      (String(s.supplierNo || '').trim() ? 2 : 0) +
      (['approved', 'terminating'].includes(String(s.cooperationStatus || '')) ? 8 : 0);
    const groups = new Map<string, any[]>();
    valid.forEach((s: any) => {
      const k = keyOf(s);
      const g = groups.get(k);
      if (g) g.push(s); else groups.set(k, [s]);
    });
    const merged: any[] = [];
    groups.forEach((g: any[]) => {
      if (g.length === 1) { merged.push(g[0]); return; }
      const primary = g.slice().sort((a, b) => (weightOf(b) - weightOf(a)) || (tsOf(b) - tsOf(a)))[0];
      const out: any = { ...primary };
      g.forEach((o: any) => {
        if (o === primary) return;
        Object.keys(o).forEach(k => {
          const v = (o as any)[k];
          if (v !== undefined && v !== '' && (out[k] === undefined || out[k] === '')) out[k] = v;
        });
        if (o.addedDate && (!out.addedDate || String(o.addedDate) < String(out.addedDate))) out.addedDate = o.addedDate;
      });
      merged.push(out);
    });

    const hit = (s: any): boolean => !q || [s.supplierName, s.shortName, s.contactPerson, s.contactPhone, s.supplierUsername]
      .some(v => String(v || '').toLowerCase().includes(q));

    // 不下发 cooperationToken：那是跨租户身份凭证，小程序只读列表用不到，避免经接口外泄
    const list = merged.filter(hit).map((s: any) => {
      const pay = payOf(s); // 与 Web supplier-pay 同源统计行（采购/已付/欠款/明细）
      return {
        id: String(s.id || ''),
        supplierName: String(s.supplierName || ''),
        shortName: String(s.shortName || ''),
        contactPerson: String(s.contactPerson || ''),
        contactPhone: String(s.contactPhone || ''),
        email: String(s.email || ''),
        cooperationStatus: String(s.cooperationStatus || ''),
        addedDate: String(s.addedDate || ''),
        cooperationDate: String(s.cooperationDate || ''),
        terminateApplyDate: String(s.terminateApplyDate || ''),
        supplierInitiated: !!s.supplierInitiated,
        supplierUsername: String(s.supplierUsername || ''),
        supplierNo: String(s.supplierNo || ''),
        supplierCode: String(s.supplierCode || ''),
        // 采购金额/已付货款/应付欠款：服务端按 supplier-pay 同源统计算好，小程序直接用，不再自行计算
        purchaseAmount: Number(pay?.purchaseAmount) || 0,
        paidAmount: Number(pay?.paidAmount) || 0,
        dueAmount: Number(pay?.dueAmount) || 0,
        // 已付货款明细（付款台账）：点击「明细」展示，同源 paymentRecords 裁剪字段
        paymentRecords: payDetailsOf(pay),
        // 申请付款所需的供应商收款账户（与 Web PurchaserSupplierList 同字段口径）
        accountName: String(s.accountName || ''),
        bankName: String(s.bankName || ''),
        branchName: String(s.branchName || ''),
        bankAccountNo: String(s.bankAccountNo || ''),
        remark: String(s.remark || ''),
      };
    });
    res.json({ code: 200, data: { list, total: list.length } });
  } catch (err: any) {
    console.error('[wx] purchaser-suppliers error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/purchaser-supplier-pay —— 供应商付款统计（与 Web supplier-pay 同源，供列表显示应付欠款） */
router.get('/purchaser-supplier-pay', verifyJWT, async (req: Request, res: Response) => {
  try {
    if (!(await requirePurchaserMenu(req, res, 'purchaser/suppliers/list'))) return;
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const data = await supplierPaySummary(owner);
    const strs = (v: any): string[] => Array.isArray(v) ? v.map((x: any) => String(x || '')).filter(Boolean) : [];
    const summary = (Array.isArray(data?.summary) ? data.summary : []).map((r: any) => ({
      identity: String(r.identity || ''),
      supplierId: String(r.supplierId || ''),
      supplierIds: strs(r.supplierIds),
      supplierUsername: String(r.supplierUsername || ''),
      supplierUsernames: strs(r.supplierUsernames),
      supplierNo: String(r.supplierNo || ''),
      supplierNos: strs(r.supplierNos),
      supplierName: String(r.supplierName || ''),
      supplierNames: strs(r.supplierNames),
      dueAmount: Number(r.dueAmount) || 0,
    }));
    res.json({ code: 200, data: { summary, totals: data?.totals || null } });
  } catch (err: any) {
    console.error('[wx] purchaser-supplier-pay error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/payment-requests —— 供应商货款申请付款（与 Web handleApplyPaySubmit 同口径写入 payment_requests_<owner>） */
router.post('/payment-requests', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'finance/payment-request'))) return;
    const supplierName = String(req.body.supplierName || '').trim();
    const amount = Number(req.body.amount);
    const accountName = String(req.body.accountName || '').trim();
    const bankAccountNo = String(req.body.bankAccountNo || '').trim();
    if (!supplierName || !(amount > 0)) {
      res.status(400).json({ code: 400, message: '供应商与付款金额(>0)为必填' });
      return;
    }
    if (!accountName || !bankAccountNo) {
      res.status(400).json({ code: 400, message: '供应商银行账户信息不完整，请先在网页端补充' });
      return;
    }
    const dsKey = `payment_requests_${owner}`;
    const rows = await readRows(dsKey);
    const prefix = `FK${localYmd().replace(/-/g, '')}`;
    const seq = rows.filter((r: any) => String(r.requestNo || '').startsWith(prefix)).length + 1;
    const now = new Date().toISOString();
    const rec: any = {
      key: `payreq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      requestNo: `${prefix}${String(seq).padStart(3, '0')}`,
      amount,
      category: '应付账款-采购支出',
      description: `供应商货款-${supplierName}`,
      recvType: 'bank',
      recvAccountName: accountName,
      recvBankName: String(req.body.bankName || '').trim(),
      recvBranchName: String(req.body.branchName || '').trim(),
      recvBankAccount: bankAccountNo,
      source: 'supplier',
      supplierName,
      supplierUsername: String(req.body.supplierUsername || '').trim(),
      debitSubject: '应付账款',
      creditSubject: '银行存款',
      status: 'pending_review',
      applicant: user.username,
      applicantName: await displayNameOf(user.username),
      applyDate: localYmd(),
      createdAt: now,
      updatedAt: now,
    };
    await writeRows(dsKey, [rec, ...rows], owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] payment-request create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/cooperation-apps?q= —— 采购商视角的合作申请（cooperation_apps 真表）
 *  过滤口径与 Web PurchaserCooperationManage 一致：只看 purchaserUsername 为本租户的申请，且排除已作废（superseded）。 */
router.get('/cooperation-apps', verifyJWT, async (req: Request, res: Response) => {
  try {
    if (!(await requirePurchaserMenu(req, res, 'purchaser/suppliers/cooperation'))) return;
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await listCoopAppsFor(owner);
    const parsed = rows.map(r => { try { return JSON.parse(r.record_json || '{}'); } catch { return null; } }).filter((x: any) => x && typeof x === 'object');
    const mine = parsed.filter((a: any) => {
      if (a.superseded) return false;
      // 采购商视角：申请人须是本租户（主账号或当前登录的子账号）
      return String(a.purchaserUsername || '') === owner || String(a.purchaserUsername || '') === user.username;
    });
    const hit = (a: any): boolean => !q || [a.targetSupplierName, a.purchaserCompanyName, a.remark, a.applicationId]
      .some(v => String(v || '').toLowerCase().includes(q));
    const list = mine.filter(hit).map((a: any) => ({
      applicationId: String(a.applicationId || ''),
      targetSupplierName: String(a.targetSupplierName || ''),
      targetSupplierNo: String(a.targetSupplierNo || ''),
      purchaserCompanyName: String(a.purchaserCompanyName || ''),
      applyDate: String(a.applyDate || ''),
      status: String(a.status || ''),
      type: String(a.type || 'cooperation'),
      supplierInitiated: !!a.supplierInitiated,
      canDirectApprove: !!a.canDirectApprove,
      remark: String(a.remark || ''),
    }));
    res.json({ code: 200, data: { list, total: list.length } });
  } catch (err: any) {
    console.error('[wx] cooperation-apps error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/purchase-bills?q= —— 采购账单（purchase_bill_records 记录级真表，readRows 自动换轨）
 *  明细行按每单最多 50 条截断，避免大账单把小程序响应撑爆；totalQty/totalAmount 用账单自带汇总而非明细求和。 */
router.get('/purchase-bills', verifyJWT, async (req: Request, res: Response) => {
  try {
    if (!(await requirePurchaserMenu(req, res, 'purchaser/suppliers/bill'))) return;
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = await readRows(`purchaser_bills_${owner}`);
    const hit = (b: any): boolean => !q || [b.outboundNo, b.supplier, b.prefix, b.auxDocNo, b.returnNo]
      .some(v => String(v || '').toLowerCase().includes(q));
    const list = rows.filter((b: any) => b && hit(b)).map((b: any) => {
      const items = Array.isArray(b.items) ? b.items : [];
      return {
        key: String(b.key || ''),
        outboundNo: String(b.outboundNo || ''),
        prefix: String(b.prefix || ''),
        supplier: String(b.supplier || ''),
        date: String(b.date || ''),
        totalQty: Number(b.totalQty) || 0,
        totalAmount: Number(b.totalAmount) || 0,
        reconcileResult: String(b.reconcileResult || ''),
        diffNote: String(b.diffNote || ''),
        billSource: String(b.billSource || ''),
        docType: String(b.docType || 'outbound'),
        returnNo: String(b.returnNo || ''),
        itemCount: items.length,
        items: items.slice(0, 50).map((it: any) => ({
          styleCode: String(it.styleCode || ''),
          productCode: String(it.productCode || ''),
          color: String(it.color || ''),
          spec: String(it.spec || ''),
          quantity: Number(it.quantity) || 0,
          unitPrice: Number(it.unitPrice) || 0,
          amount: Number(it.amount) || 0,
        })),
      };
    });
    res.json({ code: 200, data: { list, total: list.length } });
  } catch (err: any) {
    console.error('[wx] purchase-bills error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/purchaser-recon —— 采购商侧对账记录（recon_db_purchaser_<owner> 存活记录，墓碑不入列）
 *  本方为采购商，故 ourAmount=采方金额、theirAmount=供方金额（与 Web ReconciliationManage 同库同语义）。 */
router.get('/purchaser-recon', verifyJWT, async (req: Request, res: Response) => {
  try {
    if (!(await requirePurchaserMenu(req, res, 'purchaser/suppliers/reconciliation'))) return;
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const data = await listReconciliationRecordsForRole(owner, 'purchaser');
    data.list = data.list.filter((record: any) => !isReconciliationHistoryRecord(record));
    const list = data.list.map((r: any) => ({
      key: String(r.key || ''), docNo: String(r.docNo || ''),
      // 采购商视角的「对方」恒为供应商
      supplierName: String(r.supplierName || r.counterparty || ''),
      customerName: String(r.customerName || ''),
      ourAmount: Number(r.ourAmount) || 0, theirAmount: Number(r.theirAmount) || 0,
      initiator: String(r.initiator || ''), createdAt: String(r.createdAt || r.initiatedAt || ''),
      reconResult: String(r.reconResult || ''),
      diffDesc: String(r.diffDesc || ''),
    }));
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] purchaser-recon error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/recon/:key/confirm —— 小程序供方确认对账。
 *  与 Web 共用服务器事务动作：一次更新供方账单、采方账单和已完成对账历史。 */
router.post('/recon/:key/confirm', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'customer/reconciliation'))) return;
    const operator = await displayNameOf(user.username);
    const result = await applyReconciliationWorkflowAction({
      key: String(req.params.key || ''),
      actor: user.username,
      actorRoot: owner,
      action: 'confirmSupplier',
      operatorName: operator,
    });
    if (!result.ok) {
      res.status(result.status).json({ code: result.status, message: result.message, data: { current: result.current || null } });
      return;
    }
    try {
      notifyDatasetUpdated(result.targets, reconcileRecordTargetKey(String(result.record?.key || req.params.key || '')));
      notifyWebReload([`pageData_customer_bill-detail_${result.supplierRoot}`], result.supplierRoot);
      notifyWebReload([`purchaser_bills_${result.purchaserRoot}`], result.purchaserRoot);
    } catch { /* 下一次同步/聚焦兜底 */ }
    res.json({ code: 200, data: { saved: true, record: result.record, workflowStatus: result.workflowStatus } });
    return;

  } catch (err: any) {
    console.error('[wx] recon confirm error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 班次设置（与 Web ShiftPage 同库同口径：hr_shifts_<owner>） ============

/** 网页端 ShiftPage 的 DEFAULT_SHIFT：无任何数据时下发的标准班（不落库，用户保存后才写） */
const DEFAULT_SHIFT_SETTING: any = {
  key: 'default', name: '标准班', shiftType: 'fixed',
  startTime: '08:00', endTime: '17:30', lateThreshold: 10, isCrossDay: false,
  breakStart: '12:00', breakEnd: '13:30', isDefault: true,
  assignedGroups: [], assignedUsers: [], restDays: [], holidays: [],
  clockInLocation: '', clockInAddress: '', punchRadius: 300, requirePhoto: false,
  overtimeEnabled: false, standardHours: 8, overtimeThreshold: 0,
  workdayOvertimeRate: 0, restDayOvertimeRate: 0, holidayOvertimeRate: 0, requiredHours: 8,
};

/** 班次字段规范化：与 Web ShiftPage loadShifts/handleSave 逐字段同口径，缺字段补默认值 */
function normalizeShiftSetting(s: any): any {
  const shiftType = ['fixed', 'scheduled', 'free'].includes(String(s?.shiftType || '')) ? String(s.shiftType) : 'fixed';
  return {
    key: String(s?.key || ''),
    name: String(s?.name || '').trim() || '未命名班次',
    shiftType,
    parentId: String(s?.parentId || ''),
    startTime: String(s?.startTime || (shiftType === 'free' ? '00:00' : '')),
    endTime: String(s?.endTime || (shiftType === 'free' ? '23:59' : '')),
    lateThreshold: Number(s?.lateThreshold) || 10,
    isCrossDay: !!s?.isCrossDay,
    breakStart: String(s?.breakStart || ''),
    breakEnd: String(s?.breakEnd || ''),
    isDefault: !!s?.isDefault,
    assignedGroups: Array.isArray(s?.assignedGroups) ? s.assignedGroups.map((x: any) => String(x)) : [],
    assignedUsers: Array.isArray(s?.assignedUsers) ? s.assignedUsers.map((x: any) => String(x)) : [],
    restDays: Array.isArray(s?.restDays) ? s.restDays.map((x: any) => Number(x)) : [],
    holidays: Array.isArray(s?.holidays) ? s.holidays.map((x: any) => String(x)) : [],
    clockInLocation: String(s?.clockInLocation || ''),
    clockInAddress: String(s?.clockInAddress || ''),
    punchLat: s?.punchLat != null && s?.punchLat !== '' ? Number(s.punchLat) : undefined,
    punchLng: s?.punchLng != null && s?.punchLng !== '' ? Number(s.punchLng) : undefined,
    punchRadius: Number(s?.punchRadius) || 300,
    requirePhoto: !!s?.requirePhoto,
    overtimeEnabled: !!s?.overtimeEnabled,
    standardHours: Number(s?.standardHours) || 8,
    overtimeThreshold: Number(s?.overtimeThreshold) || 0,
    workdayOvertimeRate: Number(s?.workdayOvertimeRate) || 0,
    restDayOvertimeRate: Number(s?.restDayOvertimeRate) || 0,
    holidayOvertimeRate: Number(s?.holidayOvertimeRate) || 0,
    requiredHours: s?.requiredHours != null && s?.requiredHours !== '' ? Number(s.requiredHours) : 8,
  };
}

/**
 * GET /api/wx/shifts —— 班次设置列表（与 Web ShiftPage 同库 hr_shifts_<owner>）。
 * 一并下发可分配分组/人员（网页端「打卡人员」选择项），使手机端新增/编辑班次时可同源选择。
 * 空库时下发网页端同款默认班次（不落库），保证首次打开即有可编辑的标准班。
 */
router.get('/shifts', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/shift'))) return;
    const raw = await readRows(`hr_shifts_${owner}`);
    const list = raw.length ? raw.map(normalizeShiftSetting) : [{ ...DEFAULT_SHIFT_SETTING }];
    const groupRows = await readRows(`account_groups_${owner}`);
    const groups = groupRows.map((g: any) => typeof g === 'string' ? { name: g } : { name: String(g?.name || '') })
      .filter((g: any) => g.name);
    const accountRows = await readRows(`accounts_${owner}`);
    const employees = accountRows.map((a: any) => ({
      username: String(a?.username || ''),
      displayName: String(a?.displayName || a?.person || a?.username || ''),
      group: String(a?.group || ''),
    })).filter((e: any) => e.username);
    res.json({ code: 200, data: { list, groups, employees } });
  } catch (err: any) {
    console.error('[wx] shifts get error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * POST /api/wx/shifts —— 整表保存班次（与 Web ShiftPage 的 localStorage 整表写盘同源）。
 * 小程序改动后经 notifyWebReload 通知同租户网页端立即拉取，避免网页端要等轮询才看到新班次。
 */
router.post('/shifts', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/shift'))) return;
    if (!Array.isArray(req.body?.list)) {
      res.status(400).json({ code: 400, message: '班次列表格式不合法' });
      return;
    }
    const list = req.body.list.map(normalizeShiftSetting);
    const dsKey = `hr_shifts_${owner}`;
    await writeRows(dsKey, list, owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, list } });
  } catch (err: any) {
    console.error('[wx] shifts post error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 上下班打卡（与 Web AttendancePage 同库同口径：hr_attendance_<owner>） ============

const hmMin = (t: string): number => {
  const [h, m] = String(t || '0:0').split(':');
  return parseInt(h, 10) * 60 + parseInt(m, 10);
};
/** 工时与 Web calcWorkHours 同公式：(out-in)/60 保留一位小数 */
function workHoursOf(inT: string | null, outT: string | null): number {
  if (!inT || !outT) return 0;
  return Math.max(0, Math.round((hmMin(outT) - hmMin(inT)) / 60 * 10) / 10);
}
/** 状态与 Web calcStatus 同口径：默认班次 startTime/endTime + lateThreshold */
function attendanceStatusOf(inT: string | null, outT: string | null, shift: any): string {
  if (!inT && !outT) return 'absent';
  const threshold = Number(shift?.lateThreshold) || 0;
  if (inT && hmMin(inT) > hmMin(String(shift?.startTime || '08:00')) + threshold) return 'late';
  if (outT && hmMin(outT) < hmMin(String(shift?.endTime || '17:30')) - threshold) return 'early';
  return 'normal';
}
/** 下发给小程序的精简形状（in/out 语义不变） */
function toMiniAttendance(rec: any) {
  if (!rec) return null;
  return {
    key: rec.key, username: rec.employeeUsername, name: rec.employeeName,
    date: rec.date, in: rec.clockIn || '', out: rec.clockOut || '',
    photoIn: rec.photoIn || '', photoOut: rec.photoOut || '',
  };
}
/** 两点间球面距离（米），wgs84 经纬度；与小程序 getLocation 同坐标系 */
function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number) => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
/** 取默认班次（与 Web defaultShift 同口径：isDefault 优先，否则首个） */
function pickDefaultShift(shifts: any[]): any {
  return (Array.isArray(shifts) ? shifts : []).find((s: any) => s && s.isDefault)
    || (Array.isArray(shifts) ? shifts[0] : null) || null;
}

/** GET /api/wx/attendance —— 本人今日打卡记录 */
router.get('/attendance', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/attendance'))) return;
    const ymd = localYmd();
    const rows = await readRows(`hr_attendance_${owner}`);
    const rec = rows.find((r: any) => r.employeeUsername === user.username && r.date === ymd) || null;
    const shifts = await readRows(`hr_shifts_${owner}`);
    const shift = pickDefaultShift(shifts);
    const shiftCfg = shift ? {
      name: shift.name || '标准班',
      startTime: shift.startTime || '', endTime: shift.endTime || '',
      punchLat: typeof shift.punchLat === 'number' ? shift.punchLat : null,
      punchLng: typeof shift.punchLng === 'number' ? shift.punchLng : null,
      punchRadius: Number(shift.punchRadius) || 300,
      requirePhoto: !!shift.requirePhoto,
      clockInLocation: shift.clockInLocation || '', clockInAddress: shift.clockInAddress || '',
    } : null;
    res.json({ code: 200, data: { record: toMiniAttendance(rec), date: ymd, shift: shiftCfg } });
  } catch (err: any) {
    console.error('[wx] attendance get error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/attendance {type:'in'|'out'} —— 上班取首次、下班取最新；落库字段与 Web 逐字段同名，source='wechat' */
router.post('/attendance', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/attendance'))) return;
    const type = req.body.type === 'out' ? 'out' : 'in';
    const shifts = await readRows(`hr_shifts_${owner}`);
    const shift = pickDefaultShift(shifts);
    // 打卡范围校验：班次配置了中心点坐标时，必须提供定位且在半径内（企业微信式）
    if (shift && typeof shift.punchLat === 'number' && typeof shift.punchLng === 'number') {
      const lat = req.body.lat != null && req.body.lat !== '' ? Number(req.body.lat) : NaN;
      const lng = req.body.lng != null && req.body.lng !== '' ? Number(req.body.lng) : NaN;
      if (!isFinite(lat) || !isFinite(lng)) {
        return res.status(400).json({ code: 400, message: '需要获取定位后才能打卡，请开启定位权限' });
      }
      const radius = Number(shift.punchRadius) || 300;
      const dist = haversineMeters(lat, lng, shift.punchLat, shift.punchLng);
      if (dist > radius) {
        return res.status(400).json({ code: 400, message: `不在打卡范围内（距打卡点约 ${Math.round(dist)} 米，允许 ${radius} 米）` });
      }
    }
    // 拍照校验：班次要求拍照时必须携带 photo
    if (shift && shift.requirePhoto && !req.body.photo) {
      return res.status(400).json({ code: 400, message: '本次打卡需要拍照，请拍照后重试' });
    }
    const dsKey = `hr_attendance_${owner}`;
    const rows = await readRows(dsKey);
    const ymd = localYmd();
    const now = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    const hm = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
    let rec = rows.find((r: any) => r.employeeUsername === user.username && r.date === ymd);
    if (!rec) {
      rec = {
        key: `${user.username}-${ymd}`, date: ymd,
        employeeUsername: user.username, employeeName: await displayNameOf(user.username),
        clockIn: null, clockOut: null, workHours: 0, status: 'normal',
        source: 'wechat', remark: '',
      };
      rows.unshift(rec);
    }
    if (type === 'in') { if (!rec.clockIn) rec.clockIn = hm; if (req.body.photo) rec.photoIn = req.body.photo; }
    else { rec.clockOut = hm; if (req.body.photo) rec.photoOut = req.body.photo; }
    // 记录本次打卡坐标（如提供），便于事后核查
    if (req.body.lat != null && req.body.lat !== '' && req.body.lng != null && req.body.lng !== '') {
      rec.punchLat = Number(req.body.lat); rec.punchLng = Number(req.body.lng);
    }
    // 班次已在上方取得（与 Web defaultShift 同口径），微信打卡同样参与迟到/早退判定与工时计算
    rec.workHours = workHoursOf(rec.clockIn, rec.clockOut);
    rec.status = attendanceStatusOf(rec.clockIn, rec.clockOut, shift);
    rec.source = 'wechat';
    await writeRows(dsKey, rows, owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: toMiniAttendance(rec) } });
  } catch (err: any) {
    console.error('[wx] attendance post error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 请假管理（与 Web LeavePage 同口径：hr_leaves_<owner>） ============

/** GET /api/wx/leaves?tab=mine|pending|all */
router.get('/leaves', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/leave'))) return;
    const tab = String(req.query.tab || 'mine');
    let rows = await readRows(`hr_leaves_${owner}`);
    if (tab === 'mine') rows = rows.filter((r: any) => r.employeeUsername === user.username);
    else if (tab === 'pending') rows = rows.filter((r: any) => r.status === 'pending');
    res.json({ code: 200, data: { list: rows.slice(0, 100) } });
  } catch (err: any) {
    console.error('[wx] leaves get error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/leaves {type, startDate, endDate, reason?} —— 本人请假申请 */
router.post('/leaves', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/leave'))) return;
    const type = String(req.body.type || '').trim();
    const startDate = String(req.body.startDate || '');
    const endDate = String(req.body.endDate || '');
    if (!type || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      res.status(400).json({ code: 400, message: '请假类型/开始日期/结束日期为必填' });
      return;
    }
    const days = Number(req.body.days) || Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / 86400000) + 1;
    if (!(days > 0)) {
      res.status(400).json({ code: 400, message: '结束日期不能早于开始日期' });
      return;
    }
    const dsKey = `hr_leaves_${owner}`;
    const rows = await readRows(dsKey);
    const rec: any = {
      key: `leave_${Date.now()}`,
      employeeUsername: user.username,
      employeeName: await displayNameOf(user.username),
      type, startDate, endDate, days,
      reason: String(req.body.reason || ''),
      status: 'pending', approvedBy: '', approvedAt: '',
      createdAt: new Date().toISOString(),
    };
    await writeRows(dsKey, [rec, ...rows], owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] leave create error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/leaves/:key/audit {approved, rejectReason?} —— 审批写入字段与 Web 逐字段同名；拒绝必须带原因 */
router.post('/leaves/:key/audit', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, 'hr-manage/leave'))) return;
    const approved = req.body.approved === true;
    const rejectReason = String(req.body.rejectReason || '').trim();
    if (!approved && !rejectReason) {
      res.status(400).json({ code: 400, message: '拒绝时必须填写拒绝原因' });
      return;
    }
    const dsKey = `hr_leaves_${owner}`;
    const rows = await readRows(dsKey);
    const rec = rows.find((r: any) => String(r.key) === req.params.key);
    if (!rec) { res.status(404).json({ code: 404, message: '请假单不存在或已删除' }); return; }
    if (rec.status !== 'pending') { res.status(409).json({ code: 409, message: '该请假单已审批' }); return; }
    rec.status = approved ? 'approved' : 'rejected';
    rec.approvedBy = user.username;
    rec.approvedAt = new Date().toISOString();
    // 与 Web LeavePage 同一字段名 rejectReason：拒绝写原因，通过则清空旧值避免脏数据
    rec.rejectReason = approved ? '' : rejectReason;
    await writeRows(dsKey, rows, owner);
    notifyWebReload([dsKey], owner);
    res.json({ code: 200, data: { saved: true, record: rec } });
  } catch (err: any) {
    console.error('[wx] leave audit error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 通用列表（只读，与 Web 各页同源同字段口径） ============

interface ListItem { key: string; title: string; sub: string[]; tag?: string; tone?: string; amount?: number; row?: string[]; fields?: [string, string][]; subSizes?: number[]; subRight?: string }

/** 取第一个非空值作为展示文本 */
function pick(...vals: any[]): string {
  for (const v of vals) if (v !== undefined && v !== null && String(v).trim() !== '') return String(v);
  return '';
}

/** 状态标签默认配色：完成类绿、待办/逾期类橙、否定类红、其余蓝 */
function toneOf(tag?: string): string {
  const t = String(tag || '');
  if (!t) return 'gray';
  if (/拒绝|取消|离职|失败|逾期/.test(t)) return 'red';
  if (/待|未/.test(t)) return 'orange';
  if (/已|通过|在职|正常|完善/.test(t)) return 'green';
  return 'blue';
}

/** 关键字过滤 + 截断（标题/副行/标签参与匹配） */
function finishList(items: ListItem[], q: string, limit = 100): { list: ListItem[]; total: number } {
  const kw = q.trim().toLowerCase();
  const hit = kw
    ? items.filter(it => `${it.title} ${(it.sub || []).join(' ')} ${it.tag || ''}`.toLowerCase().includes(kw))
    : items;
  return { list: hit.slice(0, limit), total: hit.length };
}

const day10 = (v: any): string => pick(v).slice(0, 10);

/** /wx/lists 页 → Web 菜单点映射（与小程序 CHILD_MENU_KEYS 同口径，未登记页一律 403 防绕过） */
const LIST_MENU_KEYS: Record<string, string | string[]> = {
  bookkeeping: 'finance/daily-bookkeeping',
  production: 'production/production-order',
  purchase: 'production/purchase-requisition',
  picking: ['sales/order-manage', 'sales/print-picking'],
  'processing-order': 'production/processing-order',
  'workflow-templates': 'production/workflow-templates',
  'production-schedule': 'production/production-schedule',
  progress: 'ecommerce/progress',
  newstylePhoto: 'ecommerce/progress',
  newstyleArrival: 'ecommerce/progress',
  newstyleListing: 'ecommerce/progress',
  shops: 'ecommerce/shop-management',
  warehouseStats: 'ecommerce/warehouse-stats',
  warehouseStock: 'ecommerce/warehouse-stats',
  warehousePick: 'ecommerce/warehouse-stats',
  warehouseUrgent: 'ecommerce/warehouse-stats',
  warehouseNote: 'ecommerce/warehouse-stats',
  warehouseSalary: 'ecommerce/warehouse-stats',
  brands: 'ecommerce/manage',
  staff: 'hr-manage/employee',
  customers: 'customer/customer-info',
  'bill-detail': 'customer/bill-detail',
  reconciliation: 'customer/reconciliation',
  molds: 'basic-data/mold',
};

/** GET /api/wx/menus —— 菜单点可见性（Web PERM_V2 菜单点链路服务端复算，供小程序菜单栏过滤）
 *  供应商平台键与采购商平台键一并下发；采购商键对非采购商身份恒为 false（见 purchaserMenuPerms）。 */
router.get('/menus', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const [supplierPerms, purchaserPerms] = await Promise.all([
      canViewMenus(user.username, WX_MENU_KEYS),
      purchaserMenuPerms(user.username),
    ]);
    res.json({ code: 200, data: { perms: { ...supplierPerms, ...purchaserPerms } } });
  } catch (err: any) {
    console.error('[wx] menus error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 打单拣货（订单派生视图 + 立即发货 / 缺货拆分，与 Web ModuleChildPage 同口径） ============

const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

/** 原始货品明细（保留全部字段，仅按需覆盖 quantity）；解析口径与 Web parseOrderItems 一致 */
function rawItems(order: any): any[] {
  try {
    const raw = typeof order?.orderItems === 'string' ? JSON.parse(order.orderItems || '[]')
      : (Array.isArray(order?.orderItems) ? order.orderItems : []);
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
const itemQty = (it: any): number => Number(it?.quantity) || 0;
const itemPrice = (it: any): number => Number(it?.price ?? it?.unitPrice) || 0;
const itemCode = (it: any): string => String(it?.productCode || it?.styleCode || '');
const itemsDetailStr = (its: any[]): string => its.map((it: any) => `${it.shortName || it.productName || it.productCode || ''}${it.color ? '-' + it.color : ''}${it.spec ? '-' + it.spec : ''}×${itemQty(it)}`).join('，');
const itemsTotalQty = (its: any[]): number => its.reduce((s: number, it: any) => s + itemQty(it), 0);

/** 款式编码前缀：剥掉「-颜色-规格」尾段（6851-黑色-38 → 6851），口径与 Web ScheduleBoard / OrdersEmbed 一致 */
function stylePrefixOf(raw: any): string {
  const s = String(raw || '');
  const m = s.match(/^[^-]+(?:-[^-]+)*?(?=\s*-\s*[\u4e00-\u9fff])/);
  if (m) return m[0];
  const numOnly = s.match(/^\d+/);
  return numOnly ? numOnly[0] : s;
}

/** 款式编码×汇总数量：按款式前缀（无款式则退商品编码前缀）合并求和，多款式以空格分隔 */
function styleQtyOf(items: any[]): string {
  const map = new Map<string, number>();
  items.forEach((it: any) => {
    const code = stylePrefixOf(it.styleCode || it.productCode) || '—';
    map.set(code, round2((map.get(code) || 0) + itemQty(it)));
  });
  return Array.from(map.entries()).map(([c, q]) => `${c}×${q}`).join('  ');
}

/** GET /api/wx/picking?q= —— 打单拣货列表：与 Web「销售管理→打单拣货」同口径（已审核+已付款订单派生 + 遗留单只读）
 *  下发卡片三行所需字段：订单编号 / 出库单号 / 款式编码×汇总数量 / 收款人 + 收款人城市，并带货品明细供发货弹层使用 */
router.get('/picking', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const orderMenu = await canViewMenus(user.username, ['sales/order-manage']);
    if (!orderMenu['sales/order-manage']) { res.status(403).json({ code: 403, message: '无该菜单权限（与网页版菜单权限一致）' }); return; }
    const q = String(req.query.q || '').trim().toLowerCase();
    const [orderRows, legacyRows] = await Promise.all([
      readRows(`pageData_sales_order-manage_${owner}`),
      readRows(`pageData_sales_print-picking_legacy_${owner}`),
    ]);
    const pickRows = [
      ...orderRows.filter((r: any) => r.auditStatus === '已审核' && String(r.orderStatus || '').trim() === '已付款'),
      ...legacyRows.map((r: any) => ({ ...r, _legacy: true })),
    ];
    const timeOf = (r: any): string => pick(r.pickTime, r.createTime, r.createdAt);
    pickRows.sort((a: any, b: any) => timeOf(b).localeCompare(timeOf(a)));
    let list = pickRows.map((r: any) => {
      const items = rawItems(r);
      return {
        key: String(r.key || r.id || ''), id: pick(r.id, r.orderNo, r.key) || '—',
        outboundNo: pick(r.outboundNo, '') || '', styleQty: styleQtyOf(items),
        receiverName: pick(r.receiverName, r.person, ''), receiverCity: pick(r.city, ''),
        receiverPhone: pick(r.receiverPhone, r.phone, ''),
        receiverAddress: String(r.receiverAddress || '').trim()
          || [r.province, r.city, r.district, r.addressDetail || r.receiverDetail].filter(Boolean).map((s: any) => String(s).trim()).join(' '),
        customerName: pick(r.customerName, ''), orderStatus: r._legacy ? '遗留单' : pick(r.orderStatus, ''),
        printStatus: pick(r.printStatus, ''), legacy: !!r._legacy,
        shipImages: Array.isArray(r.shipImages) ? r.shipImages : [],
        totalQty: itemsTotalQty(items), productAmount: round2(Number(r.productAmount) || 0),
        items: items.map((it: any) => ({
          productCode: itemCode(it), shortName: String(it.shortName || it.productName || ''),
          styleCode: String(it.styleCode || ''), color: String(it.color || ''), spec: String(it.spec || ''),
          unit: String(it.unit || ''), quantity: itemQty(it), price: itemPrice(it),
        })),
      };
    });
    if (q) list = list.filter((it: any) => `${it.id} ${it.outboundNo} ${it.styleQty} ${it.receiverName} ${it.customerName}`.toLowerCase().includes(q));
    // 单页上限 20 条（用户指定）：total 仍为全量命中数供计数行展示
    res.json({ code: 200, data: { list: list.slice(0, 20), total: list.length } });
  } catch (err: any) {
    console.error('[wx] picking list error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/picking/:id/ship —— 立即发货（可改数量）：body.quantities 与订单货品明细顺序对齐，逐项钳制 0..原数量
 *  发货部分：生成销售出库单 + 扣减实际库存（出库日志留痕）+ 订单转「已完成」；
 *  若任一项发货数量 < 订单数量，对缺少部分即时缺货拆分：原单瘦身保留发货部分，拆出子单进入生产，
 *  子单订单号 = 原单号-序号、出库单号 = 原出库单号-序号（首次拆分即 -1），拆分金额分摊照抄 Web calcSplit */
router.post('/picking/:id/ship', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    if (!(await requireWxMenu(req, res, ['sales/order-manage', 'sales/print-picking']))) return;
    const id = String(req.params.id || '');
    const operator = await displayNameOf(user.username);
    const now = new Date().toLocaleString('zh-CN');
    const omKey = `pageData_sales_order-manage_${owner}`;
    const soKey = `sales_outbound_${owner}`;
    const prodKey = `pageData_basic-data_product-list_${owner}`;
    const stockLogKey = `stock_change_log_${owner}`;
    const [omList, soList, prodList, stockLogs, users, pushedOrders, tradeOrders] = await Promise.all([
      readRows(omKey), readRows(soKey), readRows(prodKey), readRows(stockLogKey),
      readRows('registeredUsers'), readRows('purchaser_pushed_orders'), readRows('market_trade_orders'),
    ]);
    const base = omList.find((o: any) => String(o.id) === id || String(o.key) === id);
    if (!base) { res.status(404).json({ code: 404, message: '订单不存在或已移出打单拣货' }); return; }
    const os = String(base.orderStatus || '').trim();
    if (os === '已发货' || os === '已完成' || os === '已取消') {
      res.status(400).json({ code: 400, message: `订单已${os}，不可重复发货` }); return;
    }
    const items = rawItems(base);
    if (!items.length) { res.status(400).json({ code: 400, message: '该订单无结构化货品明细，无法发货' }); return; }
    // 发货数量：与 items 顺序对齐，钳制 0..原数量（修改后不能大于订单数量）
    const reqQ = Array.isArray(req.body?.quantities) ? req.body.quantities : [];
    // 发货凭证图片：小程序侧已压缩并上传到图片空间，这里只存返回的 URL（限 9 张）
    const shipImages = (Array.isArray(req.body?.images) ? req.body.images : [])
      .filter((u: any) => typeof u === 'string' && u).slice(0, 9);
    // 快递信息：小程序发货弹窗填写，与 Web 同字段名（shipExpressName/shipExpressNo）写入订单与发货日志
    const expressName = String(req.body?.expressName || '').trim();
    const expressNo = String(req.body?.expressNo || '').trim();
    const shipQtys = items.map((it: any, i: number) => {
      const v = Number(reqQ[i]);
      const q = Number.isFinite(v) ? v : itemQty(it);
      return Math.max(0, Math.min(round2(q), itemQty(it)));
    });
    if (!shipQtys.some(q => q > 0)) { res.status(400).json({ code: 400, message: '发货数量需大于 0' }); return; }
    const needSplit = items.some((it: any, i: number) => round2(itemQty(it) - shipQtys[i]) > 0);

    // 金额分摊（照抄 Web calcSplit：按商品金额逐行分摊、运费按比例、已付守恒）
    const freight = round2(Number(base.freight) || 0);
    const productAmt = round2(items.reduce((s: number, it: any) => s + itemPrice(it) * itemQty(it), 0));
    const oldTotalRaw = round2(Number(base.productAmount) || 0);
    const oldTotal = oldTotalRaw > 0 ? oldTotalRaw : round2(productAmt + freight);
    const paid = round2(Number(base.paidAmount) || 0);
    const shipAmt = round2(items.reduce((s: number, it: any, i: number) => s + itemPrice(it) * shipQtys[i], 0));
    const restAmt = round2(productAmt - shipAmt);
    const freightOrig = productAmt > 0 ? round2(freight * shipAmt / productAmt) : 0;
    const freightChild = round2(freight - freightOrig);
    const origTotal = round2(shipAmt + freightOrig);
    const childTotal = round2(oldTotal - origTotal);
    const linePaidShip = items.map((it: any, i: number) => {
      const qty = itemQty(it);
      const lineAmt = itemPrice(it) * qty;
      const linePaid = productAmt > 0 ? Math.round(paid * 100 * lineAmt / productAmt) / 100 : 0;
      return qty > 0 ? Math.round(linePaid * 100 * shipQtys[i] / qty) / 100 : 0;
    });
    let origPaid = round2(linePaidShip.reduce((s: number, x: number) => s + x, 0));
    let childPaid = round2(paid - origPaid);
    if (paid >= oldTotal - 0.01) { origPaid = origTotal; childPaid = childTotal; }

    // 出库单号：沿用订单审核时生成的 outboundNo（无则用订单号），与既有出库单冲突才重生成
    const genOutboundNo = (existing: string[]): string => {
      const u = users.find((x: any) => x && x.username === owner);
      // 与 Web 同口径：直接使用主账号的公司前缀（例如 106），不能补成 1060。
      const prefix = String(u?.orderPrefix || '').trim() || '0000';
      const d = new Date();
      const head = `${prefix}-${businessDateCompact(d).slice(2)}`;
      let seq = 0;
      existing.forEach(s0 => { const s = String(s0 || ''); if (s.startsWith(head)) { const tail = s.slice(head.length); if (/^\d+$/.test(tail)) seq = Math.max(seq, parseInt(tail, 10)); } });
      return `${head}${seq + 1}`;
    };
    const docBase = String(base.outboundNo || base.id || '');
    const docNo = soList.some((s: any) => s.docNo === docBase) ? genOutboundNo(soList.map((s: any) => s.docNo)) : docBase;

    // 发货明细 + 扣减实际库存（出库日志留痕，允许扣成负数与 Web 强制发货同口径）
    const origItems = items.map((it: any, i: number) => ({ ...it, quantity: shipQtys[i] })).filter((it: any) => itemQty(it) > 0);
    const outItems = origItems.map((it: any) => {
      const prod = prodList.find((p: any) => p.productCode === itemCode(it));
      const before = Number(prod?.actualStock) || 0;
      const qty = itemQty(it);
      const after = round2(before - qty);
      const code = itemCode(it);
      if (code && qty > 0) {
        if (prod) { prod.actualStock = after; }
        stockLogs.unshift({
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, productCode: code,
          productName: String(prod?.shortName || it.shortName || code), type: '出库',
          changeQty: -qty, beforeStock: before, afterStock: after, relatedDocNo: docNo,
          operator, createTime: now, remark: `销售出库 ${id}`,
        });
      }
      const productName = String(prod?.shortName || it.shortName || it.productName || '');
      return {
        code, qty, name: productName,
        styleCode: String(prod?.styleCode || it.styleCode || ''),
        color: String(prod?.color || it.color || ''),
        spec: String(prod?.spec || it.spec || ''),
        unit: String(prod?.unit || it.unit || ''), productName,
        quantity: qty, beforeStock: before, afterStock: after,
      };
    });
    const outbound = {
      key: `so-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, docNo, orderId: id,
      customerName: base.customerName || '', shopName: base.shopName || base.shop || '',
      receiverName: base.receiverName || '', receiverAddress: base.receiverAddress || '',
      productDetail: itemsDetailStr(origItems), totalQty: itemsTotalQty(origItems),
      items: outItems, operator, createTime: now, status: '已发货', remark: '', images: shipImages,
    };
    const nextSo = [outbound, ...soList];

    const addTag = (t: any): string => { const s = String(t || ''); return s.includes('缺货拆分') ? s : (s ? s + ',' : '') + '缺货拆分'; };
    const addTags = (ts: any): any => Array.isArray(ts) ? (ts.includes('缺货拆分') ? ts : ['缺货拆分', ...ts]) : ts;
    const parseLogs = (v: any): any[] => { try { const l = typeof v === 'string' ? JSON.parse(v || '[]') : (Array.isArray(v) ? v : []); return Array.isArray(l) ? l : []; } catch { return []; } };

    // 原单瘦身（保留发货部分）+ 发货完成 + 日志
    const baseLogs = parseLogs(base.orderLog);
    baseLogs.push({ time: now, action: '订单发货', operator, detail: `打单拣货发货：生成出库单 ${docNo}，订单状态变更为已完成${expressName || expressNo ? `；快递: ${expressName || '—'} 单号 ${expressNo || '—'}` : ''}` });
    baseLogs.push({ time: now, action: '交易完成', operator, detail: '供应商已发货，订单交易自动完成' });
    const slim: any = {
      orderStatus: '已完成', auditStatus: '', shipTime: now, completeTime: now, outboundNo: docNo,
      shipImages, shipExpressName: expressName, shipExpressNo: expressNo, orderLog: JSON.stringify(baseLogs),
    };

    // 缺货拆分：拆出子单进入生产（订单号/出库单号 = 原单号-序号）
    let child: any = null;
    let childId = '';
    let nextPushed = pushedOrders;
    let nextTrades = tradeOrders;
    if (needSplit) {
      const idSet = new Set<string>(omList.map((o: any) => String(o.id || '')));
      pushedOrders.forEach((p: any) => idSet.add(String(p.id || '')));
      tradeOrders.forEach((p: any) => idSet.add(String(p.id || '')));
      let seq = (Array.isArray(base.splitChildren) ? base.splitChildren.length : 0) + 1;
      childId = `${base.id}-${seq}`;
      while (idSet.has(childId)) { seq += 1; childId = `${base.id}-${seq}`; }
      const childOutboundNo = `${docBase}-${seq}`;
      const childItems = items.map((it: any, i: number) => ({ ...it, quantity: round2(itemQty(it) - shipQtys[i]) })).filter((it: any) => itemQty(it) > 0);
      baseLogs.push({ time: now, action: '缺货拆分', operator, detail: `拆出子单 ${childId}：本次发货货品额 ¥${shipAmt.toFixed(2)}、留后 ¥${restAmt.toFixed(2)}；运费 ${freightOrig.toFixed(2)}/${freightChild.toFixed(2)}；已付 ${origPaid.toFixed(2)}/${childPaid.toFixed(2)}` });
      // 原单仅保留发货部分（金额/明细/标签同步瘦身）
      Object.assign(slim, {
        orderItems: JSON.stringify(origItems), productDetail: itemsDetailStr(origItems), palletCount: itemsTotalQty(origItems),
        productAmount: origTotal, totalAmount: origTotal, freight: freightOrig, paidAmount: origPaid,
        splitChildren: [...(Array.isArray(base.splitChildren) ? base.splitChildren : []), childId],
        orderTag: addTag(base.orderTag), orderTags: addTags(base.orderTags), orderLog: JSON.stringify(baseLogs),
      });
      child = {
        ...base, key: `so-split-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, id: childId,
        orderItems: JSON.stringify(childItems), productDetail: itemsDetailStr(childItems), palletCount: itemsTotalQty(childItems),
        productAmount: childTotal, totalAmount: childTotal, freight: freightChild, paidAmount: childPaid,
        orderStatus: childPaid >= childTotal - 0.01 ? '已付款' : '待付款',
        auditStatus: '已审核', splitFromId: base.id, splitSeq: seq, splitChildren: undefined,
        orderTag: addTag(base.orderTag), orderTags: addTags(base.orderTags),
        createTime: now, creator: operator, printStatus: '', outboundNo: childOutboundNo, shipTime: '',
        orderLog: JSON.stringify([...parseLogs(base.orderLog), { time: now, action: '拆分生成', operator, detail: `缺货拆分自 ${base.id}：留后货品额 ¥${restAmt.toFixed(2)}、运费 ¥${freightChild.toFixed(2)}、已付分摊 ¥${childPaid.toFixed(2)}` }]),
      };
      // 采购商推送单镜像同步拆分（两键同构：原镜像瘦身 + 子镜像生成），仅对来源为采购商推送的订单
      if (base.orderSource === '采购商推送') {
        const mirrorLog = (po: any, action: string, detail: string): string => {
          const logs = parseLogs(po?.orderLog);
          if (!logs.some((l: any) => l.action === action && l.detail === detail)) logs.push({ time: now, action, operator, detail });
          return JSON.stringify(logs);
        };
        let orderKey = ''; let purchaserUsername = '';
        if (base.pushRef) { const parts = String(base.pushRef).split('@'); orderKey = parts[0] || ''; purchaserUsername = parts[1] || ''; }
        if (!purchaserUsername) { const po = pushedOrders.find((x: any) => String(x.id) === id); if (po) { orderKey = po.key || ''; purchaserUsername = po.purchaserUsername || ''; } }
        if (purchaserUsername) {
          const hit = pushedOrders.find((p: any) => (orderKey && p.key === orderKey) || String(p.id) === id);
          const seq2 = child.splitSeq;
          const childKey = hit ? `${hit.key}-${seq2}` : `${id}-${seq2}`;
          const childPushed = hit ? {
            ...hit, key: childKey, id: childId, orderItems: child.orderItems, productDetail: child.productDetail,
            palletCount: child.palletCount, productAmount: childTotal, totalAmount: childTotal, freight: freightChild, paidAmount: childPaid,
            splitFromId: id, splitSeq: seq2, pushRef: `${childKey}@${purchaserUsername}`,
            orderLog: mirrorLog(hit, '供应商缺货拆分', `供应商拆分订单：子单 ${childId} 总额 ¥${childTotal.toFixed(2)}、已付 ¥${childPaid.toFixed(2)}`),
          } : null;
          nextPushed = pushedOrders.map((p: any) => (p === hit ? {
            ...p, orderItems: slim.orderItems, productDetail: slim.productDetail, palletCount: slim.palletCount,
            productAmount: origTotal, totalAmount: origTotal, freight: freightOrig, paidAmount: origPaid,
            status: '已完成', shipTime: now, completeTime: now,
            orderLog: mirrorLog(p, '供应商发货', '供应商平台发货完成，订单状态变更为已完成'),
          } : p)).concat(childPushed ? [childPushed] : []);
          const thit = tradeOrders.find((t: any) => String(t.id) === id);
          const childTrade = thit ? {
            ...thit, key: `mt-split-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, id: childId,
            orderItems: child.orderItems, productDetail: child.productDetail, palletCount: child.palletCount,
            productAmount: childTotal, freight: freightChild, paidAmount: childPaid, totalAmount: childTotal,
            splitFromId: id, splitSeq: seq2,
            orderLog: mirrorLog(thit, '供应商缺货拆分', `供应商拆分订单：子单 ${childId} 总额 ¥${childTotal.toFixed(2)}、已付 ¥${childPaid.toFixed(2)}`),
          } : null;
          nextTrades = tradeOrders.map((t: any) => (t === thit ? {
            ...t, orderItems: slim.orderItems, productDetail: slim.productDetail, palletCount: slim.palletCount,
            productAmount: origTotal, freight: freightOrig, paidAmount: origPaid, totalAmount: origTotal, status: '已完成',
            orderLog: mirrorLog(t, '供应商发货', '供应商平台发货完成，订单状态变更为已完成'),
          } : t)).concat(childTrade ? [childTrade] : []);
        }
      }
    }

    // 整单发货（未拆分）也需把采购商推送镜像置为已完成，与 Web handleShipNow 同口径
    if (!needSplit && base.orderSource === '采购商推送') {
      const mirrorLog = (po: any, action: string, detail: string): string => {
        const logs = parseLogs(po?.orderLog);
        if (!logs.some((l: any) => l.action === action && l.detail === detail)) logs.push({ time: now, action, operator, detail });
        return JSON.stringify(logs);
      };
      let orderKey = ''; let purchaserUsername = '';
      if (base.pushRef) { const parts = String(base.pushRef).split('@'); orderKey = parts[0] || ''; purchaserUsername = parts[1] || ''; }
      if (!purchaserUsername) { const po = pushedOrders.find((x: any) => String(x.id) === id); if (po) { orderKey = po.key || ''; purchaserUsername = po.purchaserUsername || ''; } }
      if (purchaserUsername) {
        const hit = pushedOrders.find((p: any) => (orderKey && p.key === orderKey) || String(p.id) === id);
        if (hit) nextPushed = pushedOrders.map((p: any) => (p === hit ? { ...p, status: '已完成', shipTime: now, completeTime: now, orderLog: mirrorLog(p, '供应商发货', '供应商平台发货完成，订单状态变更为已完成') } : p));
        const thit = tradeOrders.find((t: any) => String(t.id) === id);
        if (thit) nextTrades = tradeOrders.map((t: any) => (t === thit ? { ...t, status: '已完成', shipTime: now, completeTime: now, orderLog: mirrorLog(t, '供应商发货', '供应商平台发货完成，订单状态变更为已完成') } : t));
      }
    }

    // 落库：订单（原单瘦身 + 子单）、出库单、商品库存、库存日志、镜像键
    const nextOm = omList.map((o: any) => ((String(o.id) === id || String(o.key) === id) ? { ...o, ...slim } : o)).concat(child ? [child] : []);
    await writeRows(omKey, nextOm, owner);
    await writeRows(soKey, nextSo, owner);
    await writeRows(prodKey, prodList, owner);
    await writeRows(stockLogKey, stockLogs, owner);
    if (base.orderSource === '采购商推送') {
      if (nextPushed !== pushedOrders) await writeRows('purchaser_pushed_orders', nextPushed, owner);
      if (nextTrades !== tradeOrders) await writeRows('market_trade_orders', nextTrades, owner);
    }
    // 全局镜像键（无 owner 后缀）也要通知：网页端靠 meta 版本判断是否重拉，漏了会等 60 秒轮询
    notifyWebReload([omKey, soKey, prodKey, stockLogKey, 'purchaser_pushed_orders', 'market_trade_orders'], owner);
    res.json({ code: 200, data: { shipped: true, docNo, splitChildId: childId || '', needSplit } });
  } catch (err: any) {
    console.error('[wx] picking ship error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/lists/:page?q= —— 空白子菜单补齐：日常记账/生产订单/采购订单/新款进度/店铺/仓库统计/品牌/员工/客户 */
router.get('/lists/:page', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const owner = await ownerOf(user.username);
    const page = String(req.params.page || '');
    const q = String(req.query.q || '');
    // 菜单点闸：与 Web PERM_V2 菜单可见性一致，未登记页或无权限均直接 403（小程序侧展示无权限空态）
    if (!(await requireWxMenu(req, res, LIST_MENU_KEYS[page] || []))) return;
    // 快速筛选（今日/昨日/本月）：备货/配货/急采按记录日期过滤并下发汇总行
    const range = String(req.query.range || '');
    let sums: string[] | null = null;
    const inRange = (dateStr: string): boolean => {
      if (range === 'today') return dateStr === localYmd();
      if (range === 'yesterday') return dateStr === localYmd(new Date(Date.now() - 86400000));
      if (range === 'month') return dateStr.slice(0, 7) === localYmd().slice(0, 7);
      return true;
    };
    const money = (v: number): string => (v > 0 ? `¥${v.toFixed(2)}` : '—');
    let items: ListItem[] = [];
    // 仓库统计负责人权限（与 Web WarehouseStatsPage 同源）：非负责人仅见本人创建的记录；奖惩为配置类页签不过滤；工资汇总按人过滤
    let wsViewAll = true;
    let wsMyName = '';
    if (page === 'warehouseStats' || page === 'warehouseStock' || page === 'warehousePick' || page === 'warehouseUrgent' || page === 'warehouseSalary') {
      wsViewAll = await wsCanViewAll(owner, user.username);
      wsMyName = await displayNameOf(user.username);
    }
    // 金额展示统一 ¥ 千分位两位小数（客户卡/账单明细/对账同源）
    const yuan = (v: number) => `¥${(Math.round((Number(v) || 0) * 100) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    // 客户列表应收欠款总额（全量客户求和，不随筛选变化）
    let customersDebtTotal: number | null = null;
    if (page === 'bookkeeping') {
      const rows = await readRows(`daily_bookkeeping_${owner}`);
      // 按记账日期降序（最近的排最上面）；同日按创建时间降序（最近录入的排前面）。
      // 历史数据无 createdAt 时靠稳定排序保留原顺序（写入恒为 [rec, ...rows]，新记录本就在前）。
      const sorted = rows.slice().sort((a: any, b: any) =>
        String(b.bookDate || '').localeCompare(String(a.bookDate || '')) ||
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
      items = sorted.map((r: any) => ({
        key: r.key, title: pick(r.category, r.mainCategory, r.bookType) || '记账',
        tag: r.bookType, tone: r.bookType === '收入' ? 'green' : 'orange',
        amount: Number(r.amount) || 0,
        sub: [day10(r.bookDate), r.voucherNo, r.person,
          r.payAccount && `付:${r.payAccount}`, r.recvAccount && `收:${r.recvAccount}`, r.remark].filter(Boolean) as string[],
      }));
    } else if (page === 'production') {
      const [rows, scRows] = await Promise.all([
        readRows(`pageData_production_production-order_${owner}`),
        readRows(`pageData_production_production-schedule_${owner}`),
      ]);
      // 状态英文枚举转中文（与 Web 生产订单状态口径对应）
      const prodStatusText: Record<string, string> = { pending: '待排产', processing: '生产中', completed: '已完成', cancelled: '已取消', warning: '异常' };
      // 排期记录按生产单分组（按日期排序）：派生排产状态、卡片副行排期明细（日期+班次+生产线）与详情字段同源
      const SHIFT_TEXT: Record<string, string> = { morning: '上午', afternoon: '下午', evening: '晚上' };
      const schedByPo = new Map<string, any[]>();
      scRows.forEach((s: any) => {
        const k = String(s.productionOrderId || '');
        if (!k) return;
        const arr = schedByPo.get(k) || [];
        arr.push(s);
        schedByPo.set(k, arr);
      });
      const dayOfSched = (s: any) => day10(pick(s.startDate, s.date, ''));
      // 款式编码：与 client ScheduleBoard/OrdersEmbed 同源正则——剥掉商品编码的「-颜色-规格」尾段只留款式前缀
      const stylePrefixOf = (code: any): string => {
        const s = String(code || '');
        const m = s.match(/^[^-]+(?:-[^-]+)*?(?=\s*-\s*[\u4e00-\u9fff])/);
        if (m) return m[0];
        const n = s.match(/^\d+/);
        return n ? n[0] : s;
      };
      // 不显示已完成/已取消：小程序生产订单页只展示待生产池（与 Web 展示层过滤口径一致）
      items = rows
        .filter((r: any) => { const st = String(r.status || ''); return st !== 'completed' && st !== 'cancelled'; })
        .map((r: any) => {
          const qty = Number(r.planQuantity ?? r.quantity ?? r.productionQty) || 0;
          const statusText = prodStatusText[String(r.status || '')] || pick(r.status, '—');
          const date = day10(pick(r.createTime, r.date, r.createDate));
          const planItems: any[] = Array.isArray(r.planItems) ? r.planItems : [];
          const styleSrc = planItems.length ? planItems.map((it: any) => it.productCode || it.styleCode || '') : [pick(r.styleCode, r.productCode, '')];
          const styles = Array.from(new Set(styleSrc.map(stylePrefixOf).filter(Boolean)));
          // 款式前缀×总数量（018-2 X 6：X 前后空格更醒目、不带单位）：明细逐条数量按前缀累加；无明细时单一款式挂整单计划数量
          const qtyByStyle = new Map<string, number>();
          if (planItems.length) {
            planItems.forEach((it: any) => {
              const code = stylePrefixOf(it.productCode || it.styleCode || '');
              if (!code) return;
              qtyByStyle.set(code, (qtyByStyle.get(code) || 0) + (Number(it.productionQty ?? it.quantity) || 0));
            });
          } else if (styles.length) {
            qtyByStyle.set(styles[0], qty);
          }
          const styleQtyStr = qtyByStyle.size
            ? Array.from(qtyByStyle.entries()).map(([c, q]) => `${c} X ${q}`).join('、')
            : styles.join('、');
          const mySched = (schedByPo.get(String(r.id || '')) || [])
            .slice().sort((a: any, b: any) => dayOfSched(a).localeCompare(dayOfSched(b)));
          const schedDates = mySched.map(dayOfSched).filter(Boolean);
          const schedDate = schedDates[0] || day10(pick(r.planStart, ''));
          // 副行排期明细：逐条「日期 班次 生产线」，多条顿号分隔；无排期记录回退计划开始日期
          const schedDetailStr = mySched
            .map((s: any) => [dayOfSched(s), SHIFT_TEXT[String(s.shift || '')] || String(s.shift || ''), String(s.line || '').trim()].filter(Boolean).join(' '))
            .join('、');
          const scheduled = mySched.length > 0;
          return {
            key: r.key || r.id, title: pick(r.id, r.orderNo, r.key) || '生产订单',
            // 右侧 tag 显示排产状态：有排期记录即「已排产」（修复排过仍显示待排产）
            tag: scheduled ? '已排产' : statusText,
            // 已排产绿底白字（行内样式覆盖 tag 类浅底色）
            tagStyle: scheduled ? { color: '#fff', background: '#52c41a', borderColor: '#52c41a' } : undefined,
            // 卡片副信息两行：首行款式编码 X 总数量（如 018-2 X 6），创建日期同行靠右（ListView 按 subRight 渲染）；次行排产日期+班次+生产线
            sub: [styleQtyStr, (schedDetailStr || schedDate) ? `排产 ${schedDetailStr || schedDate}` : ''].filter(Boolean) as string[],
            subRight: date,
            // 排产行字号缩小 50%（24→12）并改绿色字体（subColors 逐行下发）
            subSizes: [14.4, 12],
            subColors: ['', '#52c41a'],
            // 详情弹层字段（点击卡片展示）：含排产日期与计划明细
            fields: [
              ['生产单号', pick(r.id, r.orderNo, r.key) || '—'],
              ['状态', statusText],
              ['排产状态', scheduled ? '已排产' : '待排产'],
              ['款式编码', styles.join('、') || '—'],
              ['计划数量', qty ? String(qty) : '—'],
              ['已完成数量', String(Number(r.completedQuantity ?? r.doneQty) || 0)],
              ['排产明细', schedDetailStr || schedDate || '—'],
              ['计划明细', planItems.length ? planItems.map((it: any) => `${it.productCode || it.productName || '—'} ×${Number(it.productionQty ?? it.quantity) || 0}`).join('\n') : '—'],
              ['订单标签', pick(r.orderTag, '—')],
              ['创建日期', date || '—'],
            ] as [string, string][],
          };
        });
    } else if (page === 'purchase') {
      const rows = await readRows(`pageData_production_purchase-requisition_${owner}`);
      items = rows.map((r: any) => ({
        key: r.key || r.id, title: pick(r.id, r.docNo, r.key) || '采购申请单',
        tag: r.status,
        sub: [r.supplier, Array.isArray(r.items) && r.items.length ? `${r.items.length} 项物料` : '',
          day10(pick(r.createTime, r.date, r.createDate)), r.person].filter(Boolean) as string[],
      }));
    } else if (page === 'picking') {
      // 打单拣货：与 Web「销售管理→打单拣货」同口径——订单派生视图，仅取已审核+已付款，
      // 另并上无关联订单的遗留拣货单（只读）；列取 remap 后的 id/outboundNo/palletCount/pickTime
      const [orderRows, legacyRows] = await Promise.all([
        readRows(`pageData_sales_order-manage_${owner}`),
        readRows(`pageData_sales_print-picking_legacy_${owner}`),
      ]);
      const pickRows = [
        ...orderRows.filter((r: any) => r.auditStatus === '已审核' && String(r.orderStatus || '').trim() === '已付款'),
        ...legacyRows.map((r: any) => ({ ...r, _legacy: true })),
      ];
      const timeOf = (r: any): string => pick(r.pickTime, r.createTime, r.createdAt);
      pickRows.sort((a: any, b: any) => timeOf(b).localeCompare(timeOf(a)));
      items = pickRows.map((r: any) => ({
        key: r.key || r.id, title: pick(r.id, r.orderNo, r.key) || '拣货单',
        tag: r._legacy ? '遗留单' : pick(r.printStatus, '待打单'),
        tone: r._legacy ? 'gray' : undefined,
        row: [pick(r.id, r.orderNo, r.key) || '—', pick(r.outboundNo, '—'),
          String(Number(r.palletCount ?? r.quantity) || 0), day10(timeOf(r)) || '—'],
        sub: [pick(r.customerName), r.orderTag && `标签：${r.orderTag}`,
          pick(r.receiverName) && `收货人：${pick(r.receiverName, '')} ${pick(r.province, '')}${pick(r.city, '')}${pick(r.district, '')}${pick(r.receiverDetail, '')}`.trim(),
          pick(r.productDetail) && `货品：${pick(r.productDetail)}`,
          [pick(r.printer) && `打单人:${pick(r.printer)}`, pick(r.person) && `拣货人:${pick(r.person)}`].filter(Boolean).join(' '),
          pick(r.location) && `库位：${pick(r.location)}`, pick(r.rejectReason) && `驳回：${pick(r.rejectReason)}`,
        ].filter(Boolean) as string[],
      }));
    } else if (page === 'processing-order') {
      // 加工订单（Web 生产管理→加工订单同键）
      const rows = await readRows(`pageData_production_processing-order_${owner}`);
      items = rows.map((r: any) => ({
        key: r.key || r.id, title: pick(r.id, r.key) || '加工单',
        tag: r.status,
        row: [pick(r.id, r.key), pick(r.poId, '—'), pick(r.styleCode, r.productCode, '—'),
          String(r.totalQty ?? ''), pick(r.status, '—')],
        sub: [r.poId && `来源生产单号 ${r.poId}`, pick(r.styleCode, r.productCode), r.shortName,
          r.totalQty !== undefined && r.totalQty !== null && `需求总数量 ${r.totalQty}`,
          r.factoryName, day10(r.createTime), r.operator].filter(Boolean) as string[],
      }));
    } else if (page === 'workflow-templates') {
      // 生产流程模板（与 CustomOrderPage 共用键）
      const rows = await readRows(`pageData_production_custom-order-templates_${owner}`);
      items = rows.map((r: any) => ({
        key: r.key || r.id, title: pick(r.name, r.id) || '流程模板',
        tag: r.industry,
        row: [pick(r.name, r.id), pick(r.industry, '—'), String(Array.isArray(r.nodes) ? r.nodes.length : 0),
          r.isDefault ? '默认' : '—'],
        sub: [r.industry, Array.isArray(r.nodes) && r.nodes.length ? `${r.nodes.length} 个流程节点` : '',
          r.isDefault && '系统预设'].filter(Boolean) as string[],
      }));
    } else if (page === 'production-schedule') {
      // 生产排期：卡片式全字段明细（状态枚举与 Web 筛选同口径）
      const stText: Record<string, string> = { pending: '待排产', processing: '生产中', completed: '已完工', warning: '异常' };
      const stTone: Record<string, string> = { pending: 'orange', processing: 'blue', completed: 'green', warning: 'red' };
      const shiftText: Record<string, string> = { morning: '早班', afternoon: '中班', evening: '晚班' };
      const rows = await readRows(`pageData_production_production-schedule_${owner}`);
      items = rows.map((r: any) => ({
        key: r.key || r.id, title: pick(r.id, r.key) || '生产排期',
        tag: stText[r.status] || r.status, tone: stTone[r.status] || 'blue',
        sub: [
          r.productionOrderId && `关联生产单号：${r.productionOrderId}`,
          r.salesOrderId && `关联销售单号：${r.salesOrderId}`,
          (r.productName || r.customerName) && `产品：${r.productName || '—'}　客户：${r.customerName || '—'}`,
          r.planItems && `计划明细：${r.planItems}`,
          `排产数量：${r.planQty ?? '—'}　生产线：${r.line || '—'}　班次：${shiftText[r.shift] || '—'}　负责人：${r.person || '—'}`,
          (r.startDate || r.endDate) && `计划开工：${day10(r.startDate) || '—'} → 计划完工：${day10(r.endDate) || '—'}`,
        ].filter(Boolean) as string[],
      }));
    } else if (page === 'progress') {
      // 主表单：数据完善状态取自商品属性登记表（与 Web 主表同口径）
      const [rows, listingRows] = await Promise.all([
        readNewStyleRows(owner, 'progress'), readNewStyleRows(owner, 'listing'),
      ]);
      const completeOf = (code: string): string => {
        const l = listingRows.find((x: any) => x.styleCode === code);
        return l ? (l.dataComplete === '资料已完善' ? '已完善' : '未完善') : '未登记';
      };
      items = rows.map((r: any) => {
        const code = pick(r.styleCode, r.key);
        return {
          key: r.key || r.styleCode, title: code || '新款',
          tag: pick(r.dataComplete, r.recvStatus, r.status),
          row: [code, pick(r.brand, '—'), completeOf(code), pick(r.creator, '—')],
          sub: [r.brand, r.planListDate && `预计上架 ${r.planListDate}`, r.creator,
            day10(r.createdAt)].filter(Boolean) as string[],
        };
      });
    } else if (page === 'newstylePhoto') {
      // 回传图片
      const rows = await readNewStyleRows(owner, 'photo');
      items = rows.map((r: any) => ({
        key: r.key || r.styleCode, title: pick(r.styleCode, r.key) || '回传图片',
        tag: r.recvStatus, tone: r.recvStatus === '已收到' ? 'blue' : 'gray',
        row: [pick(r.styleCode, r.key), pick(r.recvStatus, '未收到'), pick(r.planListDate, '—'), pick(r.creator, '—')],
        sub: [r.recvStatus, r.planListDate && `预计上架 ${r.planListDate}`, r.creator, day10(r.createdAt)].filter(Boolean) as string[],
      }));
    } else if (page === 'newstyleArrival') {
      // 到货款式
      const rows = await readNewStyleRows(owner, 'arrival');
      items = rows.map((r: any) => ({
        key: r.key || r.styleCode, title: pick(r.styleCode, r.key) || '到货款式',
        tag: r.arrivalStatus, tone: r.arrivalStatus === '已到货' ? 'green' : 'orange',
        row: [pick(r.styleCode, r.key), pick(r.date, '—'), pick(r.arrivalStatus, '未到货'), pick(r.creator, '—')],
        sub: [day10(r.date), r.arrivalStatus, r.overdueDate && `上架超时 ${r.overdueDate}`, r.creator].filter(Boolean) as string[],
      }));
    } else if (page === 'newstyleListing') {
      // 商品属性
      const rows = await readNewStyleRows(owner, 'listing');
      items = rows.map((r: any) => ({
        key: r.key || r.styleCode, title: pick(r.styleCode, r.key) || '商品属性',
        tag: r.dataComplete, tone: r.dataComplete === '资料已完善' ? 'green' : 'orange',
        row: [pick(r.styleCode, r.key), r.dataComplete === '资料已完善' ? '已完善' : '未完善',
          Array.isArray(r.platforms) && r.platforms.length ? r.platforms.join('/') : '—', pick(r.creator, '—')],
        sub: [r.dataComplete, Array.isArray(r.platforms) && r.platforms.length ? `上架平台 ${r.platforms.join('/')}` : '', r.creator, day10(r.date)].filter(Boolean) as string[],
      }));
    } else if (page === 'shops') {
      const scoped = await scopeShopsFor(owner, user.username, await readRows(`shop_info_${owner}`));
      items = scoped.map((r: any) => ({
        key: r.key || r.shopName, title: pick(r.shopName, r.name) || '店铺',
        tag: r.platform,
        sub: [r.brand, r.person && `负责人:${r.person}`, r.status].filter(Boolean) as string[],
      }));
    } else if (page === 'warehouseStats' || page === 'warehouseStock') {
      const all = wsSortByCreatedDesc((await readRows(`ws_stock_${owner}`)).filter((r: any) => inRange(day10(r.date)) && (wsViewAll || String(r.creator || '') === wsMyName)));
      // 已作废记录保留展示但不再计入合计（与 Web 端作废口径一致）
      const rows = all.filter((r: any) => !r.voided);
      sums = ['', String(rows.reduce((s: number, r: any) => s + (Number(r.quantity) || 0), 0)), '',
        money(rows.reduce((s: number, r: any) => s + (Number(r.qcWage) || 0), 0))];
      items = all.map((r: any) => ({
        key: r.key || r.orderNo || r.productCode, title: pick(r.productCode, r.orderNo, r.key) || '备货记录',
        tag: r.voided ? '已作废' : r.month,
        tone: r.voided ? 'gray' : undefined,
        row: [pick(r.orderNo, r.key), String(r.quantity ?? ''), pick(r.material, '—'),
          (Number(r.qcWage) || 0) ? `¥${Number(r.qcWage).toFixed(2)}` : '—'],
        sub: [day10(r.date), r.orderNo, r.quantity !== undefined && r.quantity !== null && `数量 ${r.quantity}`,
          r.material, r.person, r.packer].filter(Boolean) as string[],
      }));
    } else if (page === 'warehousePick') {
      const all = wsSortByCreatedDesc((await readRows(`ws_pick_${owner}`)).filter((r: any) => inRange(day10(r.createdAt)) && (wsViewAll || String(r.creator || '') === wsMyName)));
      const rows = all.filter((r: any) => !r.voided);
      sums = ['', String(rows.reduce((s: number, r: any) => s + (Number(r.quantity) || 0), 0)),
        money(rows.reduce((s: number, r: any) => s + (Number(r.wage) || 0), 0))];
      items = all.map((r: any) => ({
        key: r.key || r.orderNo, title: pick(r.orderNo, r.key) || '配货记录',
        tag: r.voided ? '已作废' : r.month,
        tone: r.voided ? 'gray' : undefined, amount: Number(r.wage) || 0,
        row: [pick(r.orderNo, r.key), String(r.quantity ?? ''), (Number(r.wage) || 0) ? `¥${Number(r.wage).toFixed(2)}` : '—'],
        sub: [r.quantity !== undefined && r.quantity !== null && `数量 ${r.quantity}`,
          r.priceRate && `工价 ¥${r.priceRate}`, r.picker && `配货员:${r.picker}`,
          r.creator, day10(r.createdAt)].filter(Boolean) as string[],
      }));
    } else if (page === 'warehouseUrgent') {
      const all = wsSortByCreatedDesc((await readRows(`ws_urgent_${owner}`)).filter((r: any) => inRange(day10(pick(r.date, r.qcDate))) && (wsViewAll || String(r.creator || '') === wsMyName)));
      const rows = all.filter((r: any) => !r.voided);
      sums = ['', String(rows.reduce((s: number, r: any) => s + (Number(r.quantity) || 0), 0)), '',
        money(rows.reduce((s: number, r: any) => s + (Number(r.wage) || 0), 0))];
      items = all.map((r: any) => ({
        key: r.key || r.orderNo || r.productCode, title: pick(r.productCode, r.orderNo, r.key) || '急采记录',
        tag: r.voided ? '已作废' : r.month,
        tone: r.voided ? 'gray' : undefined, amount: Number(r.wage) || 0,
        row: [pick(r.orderNo, r.key), String(r.quantity ?? ''), pick(r.material, '—'),
          (Number(r.wage) || 0) ? `¥${Number(r.wage).toFixed(2)}` : '—'],
        sub: [day10(pick(r.date, r.qcDate)), r.orderNo,
          r.quantity !== undefined && r.quantity !== null && `数量 ${r.quantity}`,
          r.inspector && `质检:${r.inspector}`, r.material,
          r.packer && `打包:${r.packer}`, r.foreignTeam && `外贸组长:${r.foreignTeam}`].filter(Boolean) as string[],
      }));
    } else if (page === 'warehouseNote') {
      const rows = wsSortByCreatedDesc(await readRows(`ws_note_${owner}`));
      items = rows.map((r: any) => ({
        key: r.key, title: pick(r.note) || '奖惩记录',
        tag: r.type === 'punishment' ? '罚款' : '奖励', tone: r.type === 'punishment' ? 'red' : 'green',
        amount: (r.type === 'punishment' ? -1 : 1) * (Number(r.amount) || 0),
        row: [pick(r.person), r.type === 'punishment' ? '罚款' : '奖励', String(r.amount ?? '')],
        sub: [r.person, day10(r.date), r.month].filter(Boolean) as string[],
      }));
    } else if (page === 'warehouseSalary') {
      // 工资汇总：与 Web SalaryTab 同口径——按人按月累加备货/急采质检、配货、打包、外贸组长六类工资 + 奖惩净额
      const m = /^\d{4}-\d{2}$/.test(String(req.query.m || '')) ? String(req.query.m) : localYmd().slice(0, 7);
      const [stockR, urgentR, pickR, noteR] = await Promise.all([
        readRows(`ws_stock_${owner}`), readRows(`ws_urgent_${owner}`),
        readRows(`ws_pick_${owner}`), readRows(`ws_note_${owner}`),
      ]);
      const qc: Record<string, { s: number; u: number }> = {};
      const pack: Record<string, { s: number; u: number }> = {};
      const pickM: Record<string, number> = {};
      const team: Record<string, number> = {};
      const noteM: Record<string, number> = {};
      stockR.forEach((r: any) => {
        if (r.month !== m || r.voided) return;
        if (r.qcInspector) { const e = qc[r.qcInspector] || (qc[r.qcInspector] = { s: 0, u: 0 }); e.s += Number(r.qcWage) || 0; }
        if (r.packer) { const e = pack[r.packer] || (pack[r.packer] = { s: 0, u: 0 }); e.s += Number(r.packWage) || 0; }
        if (r.foreignTeam) team[r.foreignTeam] = (team[r.foreignTeam] || 0) + (Number(r.commission) || 0);
      });
      urgentR.forEach((r: any) => {
        if (r.month !== m || r.voided) return;
        if (r.inspector) { const e = qc[r.inspector] || (qc[r.inspector] = { s: 0, u: 0 }); e.u += Number(r.wage) || 0; }
        if (r.packer) { const e = pack[r.packer] || (pack[r.packer] = { s: 0, u: 0 }); e.u += Number(r.packWage) || 0; }
        if (r.foreignTeam) team[r.foreignTeam] = (team[r.foreignTeam] || 0) + (Number(r.commission) || 0);
      });
      pickR.forEach((r: any) => {
        if (r.month !== m || r.voided) return;
        const k = r.picker || r.creator;
        if (k) pickM[k] = (pickM[k] || 0) + (Number(r.wage) || 0);
      });
      noteR.forEach((n: any) => {
        if (n.month !== m || !n.person) return;
        noteM[n.person] = (noteM[n.person] || 0) + ((n.type === 'punishment' ? -1 : 1) * (Number(n.amount) || 0));
      });
      const fmt = (v: number) => `¥${v.toFixed(2)}`;
      const persons = Array.from(new Set([...Object.keys(qc), ...Object.keys(pack), ...Object.keys(pickM), ...Object.keys(team), ...Object.keys(noteM)]));
      // 与 Web SalaryTab visibleRows 同源：非负责人只留本人一行（合计随可见行重算，避免表格见自己、合计全员的泄露）
      const visiblePersons = wsViewAll ? persons : persons.filter(n => n === wsMyName);
      items = visiblePersons.map(name => {
        const stockWage = qc[name]?.s || 0;
        const urgentWage = qc[name]?.u || 0;
        const pickWage = pickM[name] || 0;
        const packS = pack[name]?.s || 0;
        const packU = pack[name]?.u || 0;
        const teamWage = team[name] || 0;
        const noteNet = noteM[name] || 0;
        const total = stockWage + urgentWage + pickWage + packS + packU + teamWage + noteNet;
        return {
          key: name, title: name, tag: m, tone: 'blue', amount: total,
          sub: [stockWage && `备货质检 ${fmt(stockWage)}`, urgentWage && `急采质检 ${fmt(urgentWage)}`,
            pickWage && `配货 ${fmt(pickWage)}`, packS && `备货打包 ${fmt(packS)}`,
            packU && `急采打包 ${fmt(packU)}`, teamWage && `外贸组长 ${fmt(teamWage)}`,
            noteNet && `奖惩 ${fmt(noteNet)}`].filter(Boolean) as string[],
        };
      }).sort((a, b) => (b.amount || 0) - (a.amount || 0));
    } else if (page === 'brands') {
      const [own, auth] = await Promise.all([
        readRows(`brandauth_own_${owner}`), readRows(`brandauth_auth_brandledger_${owner}`),
      ]);
      items = [
        ...own.map((r: any) => ({
          key: r.key || r.brandName, title: pick(r.brandName) || '品牌', tag: '自有品牌', tone: 'blue',
          sub: [r.companyName, r.category].filter(Boolean) as string[],
        })),
        ...auth.map((r: any) => ({
          key: r.key || r.brandName, title: pick(r.brandName) || '品牌', tag: '授权品牌', tone: 'green',
          sub: [r.companyName, r.category].filter(Boolean) as string[],
        })),
      ];
    } else if (page === 'staff') {
      // 员工档案与 Web EmployeePage 同口径：accounts 子账号映射员工 + hr_employee_profiles 补充档案
      const [accounts, profiles] = await Promise.all([
        readRows(`accounts_${owner}`), readRows(`hr_employee_profiles_${owner}`),
      ]);
      const profOf = (u: string) => profiles.find((p: any) => p && p.username === u) || {};
      items = accounts.filter((a: any) => a && a.accountType === '子账号').map((a: any) => {
        const p = profOf(a.username);
        return {
          key: a.username, title: pick(a.displayName, a.person, a.username),
          tag: a.status === 'disabled' ? '离职' : '在职', tone: a.status === 'disabled' ? 'gray' : 'green',
          sub: [a.group, pick(p.position, p.post), pick(p.mobile, p.phone, a.phone), p.bankName].filter(Boolean) as string[],
        };
      });
    } else if (page === 'customers') {
      // 全量客户与网页端 loadAllCustomersFromStorage 完全同源：
      // 直接复用服务端 /analytics/summary?scope=customer-credit 的 customerCreditSummary —— 它已完成
      // 身份归一（账号>编号>改名链）、绑定采购商与直接客户合并去重、归档过滤、最新公司名与全部金额计算。
      // 手机端只按 customerId / 名称补联系信息并排版展示，绝不自己重算金额，避免两端出现两个数/重复客户。
      const [custRows, bpRows, credit] = await Promise.all([
        readRows(`customers_${owner}`),
        // 绑定采购商已迁服务端权威真表（bound_purchasers）；迁移未完成（表空）时回退旧同步键，保证小程序不漏读
        (async () => {
          const rows = await listBoundPurchasers(owner);
          if (rows.length) {
            return rows.map((r: any) => { try { return JSON.parse(r.record_json); } catch { return null; } }).filter(Boolean);
          }
          return readRows(`boundPurchasers_${owner}`);
        })(),
        customerCreditSummary(owner).catch(() => null),
      ]);
      const nm = (v: any) => String(v || '').trim();
      const creditRows: any[] = credit && Array.isArray(credit.rows) ? credit.rows : [];
      // 联系信息按主体 id / 名称索引，供统计行补充（统计行本身不含 contact/phone/region/level）
      const metaById = new Map<string, any>();
      const metaByName = new Map<string, any>();
      [...custRows, ...bpRows].forEach((r: any) => {
        const m = {
          level: r.level || 'B',
          contact: nm(r.contact || r.purchaserContact),
          phone: nm(r.phone || r.purchaserPhone),
          region: nm(r.region),
        };
        const ids = [String(r.id || ''), String(r.customerId || '')].filter(Boolean);
        ids.forEach(id => { if (!metaById.has(id)) metaById.set(id, m); });
        const ns = [nm(r.name || r.customerName), nm(r.purchaserName)].filter(Boolean);
        ns.forEach(n => { if (!metaByName.has(n)) metaByName.set(n, m); });
      });
      const money2 = (v: any) => Math.round((Number(v) || 0) * 100) / 100;
      const CARD_BGS = ['#e6f4ff', '#f6ffed', '#fff7e6', '#fff1f0', '#f9f0ff', '#e6fffb'];
      let debtAll = 0;
      items = creditRows.map((c: any, idx: number) => {
        const name = nm(c.customerName) || '客户';
        const meta = metaById.get(String(c.customerId || ''))
          || metaById.get(String((c.customerIds || [])[0] || ''))
          || metaByName.get(name)
          || (c.customerNames || []).map((n: string) => metaByName.get(nm(n))).find(Boolean)
          || { level: 'B', contact: '', phone: '', region: '' };
        const creditVal = money2(c.effectiveCredit);
        const purchase = money2(c.purchaseAmount);
        const received = money2(c.receivedAmount);
        const occupied = money2(c.orderOccupied);
        const remain = money2(c.remainingCredit);
        const debt = money2(c.dueAmount);
        debtAll += debt;
        return {
          key: c.identity || c.customerId || name,
          title: name,
          tag: meta.level || 'B',
          cardBg: CARD_BGS[idx % CARD_BGS.length],
          sub: [`信用额度 ${yuan(creditVal)}　剩余额度 ${yuan(remain)}`, `采购总额 ${yuan(purchase)}　应收欠款 ${yuan(debt)}`],
          subSizes: [13, 13],
          fields: [
            ['客户名称', name], ['等级', meta.level || '—'], ['客户编号', String(c.customerId || c.customerNo || '—')],
            ['联系人', meta.contact || '—'], ['电话', meta.phone || '—'], ['地区', meta.region || '—'],
            ['信用额度', yuan(creditVal)], ['剩余额度', yuan(remain)],
            ['采购总额', yuan(purchase)], ['已收货款', yuan(received)], ['订单占用', yuan(occupied)], ['应收欠款', yuan(debt)],
          ] as [string, string][],
        };
      });
      // 应收欠款总额 = 所有在册客户欠款之和（与网页端顶部统计同源）
      customersDebtTotal = Math.round(debtAll * 100) / 100;

    } else if (page === 'bill-detail' || page === 'reconciliation') {
      // 账单明细/对账管理：与 Web 账单明细同键（pageData_customer_bill-detail）；extra=客户名时按客户过滤（客户卡入口带入）
      const rows = await readRows(`pageData_customer_bill-detail_${owner}`);
      const extraCust = String(req.query.extra || '').trim();
      items = rows
        .filter((r: any) => !extraCust || String(r.customerName || '').trim() === extraCust)
        .map((r: any) => {
          const amt = Number(r.totalAmount) || 0;
          return page === 'bill-detail' ? {
            key: r.key || r.id, title: r.outboundNo || r.id || '账单',
            tag: r.reconResult || '待对账',
            sub: [String(r.customerName || ''), day10(r.outboundDate), `商品总额 ${yuan(amt)}`].filter(Boolean) as string[],
            subSizes: [13, 13, 13],
            fields: [
              ['出库单号', r.outboundNo || '—'], ['关联订单', r.id || '—'], ['客户', r.customerName || '—'],
              ['出库日期', day10(r.outboundDate) || '—'], ['总数量', String(Number(r.totalCount) || 0)],
              ['商品总额', yuan(amt)], ['货品明细', String(r.productDetail || '—')],
              ['对账结果', r.reconResult || '待对账'], ['差异说明', r.diffDesc || '—'],
            ] as [string, string][],
          } : {
            key: r.key || r.id, title: String(r.customerName || '客户'),
            tag: r.reconResult || '待对账',
            sub: [r.outboundNo || r.id, day10(r.outboundDate), yuan(amt)].filter(Boolean) as string[],
            subSizes: [13, 13, 13],
            fields: [
              ['客户', r.customerName || '—'], ['出库单号', r.outboundNo || '—'], ['关联订单', r.id || '—'],
              ['出库日期', day10(r.outboundDate) || '—'], ['商品总额', yuan(amt)],
              ['对账结果', r.reconResult || '待对账'], ['差异说明', r.diffDesc || '—'],
              ['供应商对账人', r.supplierReconPerson || '—'], ['采购商对账人', r.purchaserReconPerson || '—'],
              ['确认时间', r.confirmTime || '—'],
            ] as [string, string][],
          };
        });
    } else if (page === 'molds') {
      // 模具管理：与 Web MoldPage 同源服务端权威真表（molds 表，/api/molds 同库同记录结构）
      const moldRows = await listMolds(owner);
      items = moldRows.map((row: any) => {
        let r: any = {};
        try { r = JSON.parse(row.record_json || '{}'); } catch { r = {}; }
        const imgCount = Array.isArray(r.images) ? r.images.length : 0;
        return {
          key: r.key || row.mold_key, title: pick(r.moldName, r.moldCode) || '模具',
          tag: r.status,
          sub: [
            [r.moldCode, r.spec].filter(Boolean).join('　'),
            `数量 ${Number(r.totalQuantity) || 0}　创建人 ${pick(r.creator, '—')}`,
          ].filter(Boolean) as string[],
          subSizes: [13, 13],
          fields: [
            ['模具编号', r.moldCode || '—'], ['模具名称', r.moldName || '—'], ['规格型号', r.spec || '—'],
            ['模具数量', String(Number(r.totalQuantity) || 0)], ['状态', r.status || '—'],
            ['图片数', String(imgCount)], ['备注', r.remark || '—'],
            ['创建人', r.creator || '—'], ['创建时间', String(r.createdAt || '—')],
          ] as [string, string][],
        };
      });
    } else {
      res.status(404).json({ code: 404, message: '未知列表页' });
      return;
    }
    items = items.map(it => ({ ...it, tone: it.tone || toneOf(it.tag) }));
    // 生产订单/采购订单单页上限 20 条（用户指定），其余列表页保持 100
    const data: { list: ListItem[]; total: number; sums?: string[] } = finishList(items, q, page === 'production' || page === 'purchase' ? 20 : 100);
    if (sums) data.sums = sums;
    // 客户列表：应收欠款总额（全量客户求和）随响应下发，计数行靠右展示
    if (customersDebtTotal !== null) (data as any).debtTotal = customersDebtTotal;
    res.json({ code: 200, data });
  } catch (err: any) {
    console.error('[wx] lists error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// ============ 站内聊天（市场「联系」：与 Web ChatPage 同一份消息库，HTTP 通道 + 客户端轮询） ============

/** 会话归属账号：子账号沿用 Web 口径以主账号建会话，保证手机/网页看到的是同一个会话 */
function chatConvUser(user: JWTPayload): string {
  const owner = String(user.owner || '');
  return owner && owner !== user.username ? owner : user.username;
}

const toMiniMsg = (m: any, mineUsernames: Set<string>) => ({
  id: String(m.id || ''), from: String(m.from_user || ''), to: String(m.to_user || ''),
  content: String(m.content || ''), type: String(m.msg_type || 'text'),
  subject: String(m.conv_subject || ''), ts: Number(m.created_at) || 0,
  mine: mineUsernames.has(String(m.from_user || '')),
});

/** GET /api/wx/chat/history?to=xxx&limit=50 —— 与指定账号的会话历史（时间升序）+ 对方展示信息 */
router.get('/chat/history', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const to = String(req.query.to || '');
    if (!to) { res.status(400).json({ code: 400, message: '缺少联系对象' }); return; }
    const convUser = chatConvUser(user);
    const convId = makeConvId(convUser, to);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const rows = await chatHistory(convId, undefined, limit);
    const users = await readRows('registeredUsers');
    const hit: any = users.find((u: any) => u && u.username === to) || {};
    const mineSet = new Set([user.username, convUser]);
    res.json({ code: 200, data: {
      convId,
      other: { username: to, name: await displayNameOf(to), company: String(hit.companyName || ''), online: isUserOnline(to) },
      messages: rows.map((m: any) => toMiniMsg(m, mineSet)),
    } });
  } catch (err: any) {
    console.error('[wx] chat history error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/chat/send {to, content, msg_type, subject} —— 发送站内消息
 *  与 Web 同口径：文本过内容审核（403 不落库），落库后接收方在线则实时推送，否则等对方拉历史 */
router.post('/chat/send', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const to = String(req.body?.to || '');
    const content = String(req.body?.content || '');
    const msgType = req.body?.msg_type === 'image' ? 'image' : 'text';
    const subject = String(req.body?.subject || '');
    const convUser = chatConvUser(user);
    if (!to || !content) { res.status(400).json({ code: 400, message: '缺少联系对象或消息内容' }); return; }
    if (to === convUser) { res.status(400).json({ code: 400, message: '不能联系自己' }); return; }
    if (msgType === 'text') {
      const chk = checkChatContent(content);
      if (chk.blocked) { res.status(403).json({ code: 403, message: blockReason(chk) }); return; }
    }
    const saved = await chatSaveMessage({
      from_user: user.username, to_user: to, content, msg_type: msgType,
      conv_subject: subject, conv_from_user: convUser,
    });
    pushSavedToRecipient(saved);
    res.json({ code: 200, data: { saved: true, message: toMiniMsg(saved, new Set([user.username, convUser])) } });
  } catch (err: any) {
    console.error('[wx] chat send error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** POST /api/wx/chat/read {to} —— 标记会话已读（与 Web 同一张 chat_messages） */
router.post('/chat/read', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const to = String(req.body?.to || '');
    if (!to) { res.status(400).json({ code: 400, message: '缺少联系对象' }); return; }
    await chatMarkRead(makeConvId(chatConvUser(user), to), user.username);
    res.json({ code: 200, data: { saved: true } });
  } catch (err: any) {
    console.error('[wx] chat read error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/chat/conversations —— 会话列表（我的消息）：与 Web ChatPage 左列同一份会话，附加对方展示信息与在线状态 */
router.get('/chat/conversations', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const convs = await chatConvs(user.username);
    const users = await readRows('registeredUsers');
    const coOf = (u: string) => {
      const h: any = users.find((x: any) => x && x.username === u) || {};
      return String(h.companyName || '');
    };
    const list = [];
    for (const c of convs) {
      list.push({
        convId: String(c.convId || ''),
        other: { username: c.otherUser, name: await displayNameOf(c.otherUser), company: coOf(c.otherUser), online: isUserOnline(c.otherUser) },
        lastMessage: String(c.lastMessage || ''),
        lastMessageType: String(c.lastMessageType || 'text'),
        lastTime: Number(c.lastTime) || 0,
        subject: String(c.subject || ''),
        unread: Number(c.unreadCount) || 0,
      });
    }
    res.json({ code: 200, data: { list } });
  } catch (err: any) {
    console.error('[wx] chat conversations error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/** GET /api/wx/chat/unread —— 总未读数（「我的」Tab 气泡与消息列表角标共用同一口径） */
router.get('/chat/unread', verifyJWT, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user as JWTPayload;
    const count = await chatUnread(user.username);
    res.json({ code: 200, data: { count: Number(count) || 0 } });
  } catch (err: any) {
    console.error('[wx] chat unread error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
