import { Router, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { store } from '../database/store';
import { getJwtSecret } from '../utils/jwtSecret';
import { resolveCompanyRoot } from '../services/storageUsage';
import { hashPassword as hashRegisteredPassword, sanitizeDatasetRole } from '../middleware/syncGuard';
import { getTokenVersion, getTokenVersionSync } from '../services/authVersions';
import { getTenantIdentity, refreshTenantIdentities } from '../services/tenantIdentity';
import type { TenantIdentity } from '../database/store';
import { validateTenantUsername } from '../utils/tenantUsername';
import { applyUsageDeltaForWrite } from '../services/storageUsage';
import { readSessionToken, setSessionCookie, clearSessionCookie } from '../utils/sessionCookie';

dotenv.config();

const JWT_SECRET = getJwtSecret();
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

// ============ Mock 用户（演示账号已取消：与客户端 Auth.tsx 的 mockUsers 空数组保持一致，
// 登录仅走 registered_users 表与 registeredUsers 数据集；admin 等演示身份不再可登录） ============
const MOCK_USERS: { username: string; password: string; role: string; name: string; company_name: string }[] = [];

// ============ JWT 中间件 ============
export interface JWTPayload {
  username: string;
  role: string;
  /** 数据归属账号：子账号为主账号，主账号为自己（/api/sync 的租户校验用） */
  owner?: string;
  /** 正式身份模型中的稳定用户 ID。旧 Token 无此字段，迁移期继续兼容。 */
  sub?: string;
  /** 正式租户 ID；新接口以此作为数据隔离边界。 */
  tid?: string;
  /** 当前用户在该租户中的成员关系 ID。 */
  mid?: string;
  /** P2 任务14：令牌版本号，与账号当前 tokenVersion 不符即失效（改密/停用/强制下线后旧令牌作废） */
  tv?: number;
  iat?: number;
  exp?: number;
}

export function verifyJWT(req: Request, res: Response, next: NextFunction) {
  const token = readSessionToken(req);
  if (!token) {
    res.status(401).json({ code: 401, message: '未提供认证令牌' });
    return;
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET) as JWTPayload;
    // P2 任务14：令牌版本校验——账号改密/停用/改角色/强制下线后版本自增，旧令牌 tv 落后即失效
    if (getTokenVersionSync(payload.username) !== Number((payload as any).tv ?? 0)) {
      res.status(401).json({ code: 401, message: '登录状态已失效，请重新登录' });
      return;
    }
    (req as any).user = payload;
    next();
  } catch {
    res.status(401).json({ code: 401, message: '认证令牌无效或已过期' });
  }
}

/** 仅开发者后台角色可访问：角色非 dev 一律 403（须挂在 verifyJWT/requireSyncAuth 之后） */
export function requireDev(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user as JWTPayload | undefined;
  if (!user) { res.status(401).json({ code: 401, message: '未认证' }); return; }
  if (user.role !== 'dev') { res.status(403).json({ code: 403, message: '仅开发者后台可操作' }); return; }
  next();
}

/** 本人或开发者可访问：target 取路由参数 username 或 body.username，
 *  必须等于令牌本人 username 或其归属 owner（子账号操作主账号名下资源）；dev 放行任意目标 */
export function requireSelfOrDev(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user as JWTPayload | undefined;
  if (!user) { res.status(401).json({ code: 401, message: '未认证' }); return; }
  if (user.role === 'dev') { next(); return; }
  const target = String(req.params?.username || req.body?.username || '').trim();
  if (!target) { res.status(400).json({ code: 400, message: '缺少目标账号' }); return; }
  if (target !== user.username && target !== (user.owner || user.username)) {
    res.status(403).json({ code: 403, message: '无权操作他人账号' });
    return;
  }
  next();
}

/** 严格本人或开发者（P0 任务3）：target 必须严格等于令牌本人 username（不含 owner），dev 放行任意目标。
 *  用于改密/读取本人凭据等最敏感操作——杜绝子账号经 requireSelfOrDev 的 owner 命中重置主账号密码。 */
export function requireExactSelfOrDev(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user as JWTPayload | undefined;
  if (!user) { res.status(401).json({ code: 401, message: '未认证' }); return; }
  if (user.role === 'dev') { next(); return; }
  const target = String(req.params?.username || req.body?.username || '').trim();
  if (!target) { res.status(400).json({ code: 400, message: '缺少目标账号' }); return; }
  if (target !== user.username) { res.status(403).json({ code: 403, message: '无权操作他人账号' }); return; }
  next();
}

/** 本租户主账号或开发者（P0 任务3）：dev 放行；目标为本人放行；调用者为主账号（username===owner）放行
 *  （目标是否确属本租户由处理内用 companyIndex 校验）；子账号访问非本人一律 403。
 *  用于「主账号管理本租户子账号」场景（如管理员重置子账号密码/停用），子账号绝不可经此触达主账号或兄弟账号。 */
export function requireTenantManagerOrDev(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user as JWTPayload | undefined;
  if (!user) { res.status(401).json({ code: 401, message: '未认证' }); return; }
  if (user.role === 'dev') { next(); return; }
  const target = String(req.params?.username || req.body?.username || '').trim();
  if (!target) { res.status(400).json({ code: 400, message: '缺少目标账号' }); return; }
  if (target === user.username) { next(); return; }
  const isMainAccount = !user.owner || user.username === user.owner;
  if (isMainAccount) { next(); return; }
  res.status(403).json({ code: 403, message: '子账号无权操作他人账号' });
}

/** 服务端密码策略：≥8 位且 ≤128 位、同时含字母与数字、不得等于或包含用户名。改密/建号统一口径。 */
export function validatePasswordPolicy(password: string, username: string): { ok: boolean; message: string } {
  const p = String(password || '');
  if (p.length < 8) return { ok: false, message: '密码至少 8 位' };
  if (p.length > 128) return { ok: false, message: '密码过长（最多 128 位）' };
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return { ok: false, message: '密码须同时包含字母和数字' };
  const un = String(username || '').trim().toLowerCase();
  if (un && (p.toLowerCase() === un || p.toLowerCase().includes(un))) return { ok: false, message: '密码不得包含用户名' };
  return { ok: true, message: '' };
}

/** 校验 registered_users 表中的存量密码（兼容 bcrypt 哈希与历史明文）：本人改密时验证旧密码用。 */
export async function verifyStoredPassword(username: string, candidate: string): Promise<boolean> {
  try {
    const u = await store.getUser(username) as { password?: string } | undefined;
    if (!u) return false;
    const stored = String(u.password || '');
    if (!stored) return false;
    if (/^\$2[aby]\$/.test(stored)) return await bcrypt.compare(String(candidate || ''), stored);
    return stored === String(candidate || '');
  } catch { return false; }
}

/** 鉴权敏感操作审计日志（结构化，落 pm2/server 日志）：改密/停用/删除/角色变更等留痕。 */
export function auditAuth(action: string, actor: string, target: string, detail = ''): void {
  console.warn(`[audit][auth] action=${action} actor=${actor} target=${target}${detail ? ' detail=' + detail : ''} ts=${new Date().toISOString()}`);
}

// ============ 签发 JWT ============
function signToken(
  username: string,
  role: string,
  owner?: string,
  tv = 0,
  identity: TenantIdentity | null = null,
): string {
  return jwt.sign({
    username,
    role,
    owner: identity?.rootUsername || owner || username,
    tv,
    ...(identity ? { sub: identity.userId, tid: identity.tenantId, mid: identity.membershipId } : {}),
  }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN } as jwt.SignOptions);
}

/** 解析数据归属账号：子账号沿 parentAccount 链追溯到真正的主账号。
 *  走 storageUsage 的 60s 缓存用户索引：/auth/me 与登录每次调用不再重复
 *  parse 数百 KB 的 registeredUsers JSON（刷新关键路径上的服务端 CPU 热点） */
async function resolveOwner(username: string): Promise<string> {
  try {
    return (await resolveCompanyRoot(username)) || username;
  } catch {
    return username;
  }
}

/** 供短信登录等其他入口签发令牌（角色/归属由调用方与数据集解析得出） */
export async function issueToken(username: string, role?: string): Promise<string> {
  let finalRole = String(role || '');
  if (!finalRole) {
    try {
      const dbUser = await store.getUser(username) as any;
      finalRole = String(dbUser?.role || 'supplier');
    } catch { finalRole = 'supplier'; }
  }
  const [owner, tv, identity] = await Promise.all([
    resolveOwner(username),
    getTokenVersion(username),
    getTenantIdentity(username).catch(() => null),
  ]);
  return signToken(username, finalRole, owner, tv, identity);
}

// ============ 凭据三源校验（mock → registered_users → registeredUsers 数据集）============
/** 所有凭据入口（网页登录 / 短信登录 / 微信小程序绑定）共用；校验顺序不可调整。
 *  数据集停用态会明确拒绝；status 中的中文审核态不等同于账号停用。 */
export interface CredentialUser { username: string; role: string; name: string; company_name: string }

interface DatasetCredentialUser {
  username?: string;
  password?: string;
  passwordHash?: string;
  role?: string;
  status?: string;
  accountStatus?: string;
  contactPerson?: string;
  companyName?: string;
  displayName?: string;
}

async function findDatasetCredentialUser(username: string): Promise<DatasetCredentialUser | null> {
  const rec = await store.getDataset('registeredUsers');
  if (!rec) return null;
  const users = JSON.parse(rec.dataset_json || '[]');
  if (!Array.isArray(users)) return null;
  return users.find((u: any) => u && u.username === username) || null;
}

/**
 * 手机号登录只在服务端解析账号，不再把全量账号表下发给匿名浏览器。
 * 同号多账号仍拒绝登录，提示与旧前端口径保持一致。
 */
async function resolveLoginIdentifier(input: string): Promise<
  { ok: true; username: string } | { ok: false; status: number; message: string }
> {
  const raw = String(input || '').trim();
  if (!/^1[3-9]\d{9}$/.test(raw)) return { ok: true, username: raw };
  const rec = await store.getDataset('registeredUsers');
  const users = rec ? JSON.parse(rec.dataset_json || '[]') : [];
  const hits = Array.isArray(users)
    ? users.filter((u: any) => u && String(u.phone || '').trim() === raw)
    : [];
  if (hits.length > 1) {
    const tenants = hits.filter((h: any) => !h.isSubAccount).length;
    const subs = hits.length - tenants;
    return {
      ok: false,
      status: 409,
      message: `无法使用手机号登录：该号码同时绑定 ${hits.length} 个账号（租户主账号 ${tenants} 个、子账号 ${subs} 个），号码不唯一，请使用对应的用户名登录。`,
    };
  }
  return { ok: true, username: hits.length === 1 ? String(hits[0].username || raw) : raw };
}

/** 数据集停用态在历史上存在 accountStatus/status 两种字段，任一处明确停用都必须拒绝登录。 */
function isDisabledDatasetUser(user: DatasetCredentialUser | null): boolean {
  if (!user) return false;
  const states = [user.accountStatus, user.status]
    .map(v => String(v == null ? '' : v).trim().toLowerCase())
    .filter(Boolean);
  return states.some(v => v === 'disabled' || v === '禁用' || v === '离职');
}

async function datasetPasswordMatches(user: DatasetCredentialUser | null, password: string): Promise<boolean> {
  if (!user) return false;
  const storedHash = typeof user.passwordHash === 'string' ? user.passwordHash : '';
  const storedPlain = typeof user.password === 'string' ? user.password : '';
  if (storedHash && /^\$2[aby]\$/.test(storedHash)) return bcrypt.compare(password, storedHash);
  if (storedHash) return storedHash === password;
  if (storedPlain) return storedPlain === password;
  return false;
}

/** 登录与绑定入口统一使用的停用态判断：数据库任一处停用或数据集明确停用均拒绝。 */
export async function isCredentialAccountDisabled(username: string): Promise<boolean> {
  try {
    const dbUser = await store.getUser(username) as { status?: string } | undefined;
    if (dbUser && String(dbUser.status || '') !== 'active') return true;
  } catch { /* 继续检查数据集；数据库整体故障由请求链路的错误处理兜底 */ }
  try {
    return isDisabledDatasetUser(await findDatasetCredentialUser(username));
  } catch {
    return false;
  }
}

export async function verifyCredentials(
  username: string,
  password: string,
): Promise<{ ok: true; user: CredentialUser } | { ok: false; status: number; message: string }> {
  const resolved = await resolveLoginIdentifier(username);
  if (!resolved.ok) return resolved;
  username = resolved.username;
  // 1. mock 用户（演示账号已取消，数组恒空，保留分支以维持三源顺序契约）
  const mockUser = MOCK_USERS.find(u => u.username === username && u.password === password);
  if (mockUser) {
    return { ok: true, user: { username: mockUser.username, role: mockUser.role, name: mockUser.name, company_name: mockUser.company_name } };
  }

  // 2. registered_users 表
  const dbUser = await store.getUser(username) as {
    username: string; password: string; role: string;
    company_name: string; contact_person: string; status: string;
  } | undefined;
  if (dbUser) {
    if (dbUser.status !== 'active') return { ok: false, status: 403, message: '该账号已被禁用' };
    let passwordValid = false;
    if (dbUser.password.startsWith('$2a$') || dbUser.password.startsWith('$2b$')) {
      passwordValid = await bcrypt.compare(password, dbUser.password);
    } else {
      passwordValid = dbUser.password === password;
    }
    if (!passwordValid) return { ok: false, status: 401, message: '用户名或密码错误' };
    // 账号表与数据集双源迁移尚未完成。只要数据集副本明确标为停用，就拒绝登录，
    // 防止管理员在一处停用后，账号仍从另一处状态继续使用。
    try {
      const datasetUser = await findDatasetCredentialUser(username);
      if (isDisabledDatasetUser(datasetUser)) {
        auditAuth('login_blocked_disabled', username, username, 'dataset_status_disabled');
        return { ok: false, status: 403, message: '该账号已被禁用' };
      }
    } catch { /* 数据集暂不可读不阻断现有的数据库账号登录 */ }
    return {
      ok: true,
      user: {
        username: dbUser.username,
        role: dbUser.role,
        name: dbUser.contact_person || dbUser.company_name || dbUser.username,
        company_name: dbUser.company_name,
      },
    };
  }

  // 3. Web 端注册账号（全局同步数据集 registeredUsers）：兼容 bcrypt 哈希与历史明文两种存储
  try {
    const hit = await findDatasetCredentialUser(username);
    if (hit) {
      const ok = await datasetPasswordMatches(hit, password);
      if (!ok) return { ok: false, status: 401, message: '用户名或密码错误' };
      if (isDisabledDatasetUser(hit)) {
        auditAuth('login_blocked_disabled', username, username, 'dataset_status_disabled');
        return { ok: false, status: 403, message: '该账号已被禁用' };
      }
      // P0 任务1：数据集来源的角色一律经服务端归一，dev/admin/未知角色永不产出（即使存在历史脏行也无法登录为开发者）
      let role = sanitizeDatasetRole(hit.role);
      if (role === 'supplier,purchaser' || role === 'purchaser,supplier') role = 'both';
      return {
        ok: true,
        user: {
          username: String(hit.username),
          role,
          name: hit.contactPerson || hit.companyName || hit.displayName || String(hit.username),
          company_name: hit.companyName || '',
        },
      };
    }
  } catch (e: any) {
    console.error('[auth] registeredUsers 数据集读取失败:', e.message);
  }
  return { ok: false, status: 401, message: '用户名或密码错误' };
}

// ============ 开发者后台登录 ============
// 背景：开发者后台登录此前是纯前端校验，不签发 JWT——开发者后台浏览器对 /api/sync 而言是匿名会话，
// /sync/meta 只下发公开键，dev_feedback_*（共享键，需登录）永远拉不到，
// 表现为「子账号提交的意见反馈在开发者后台看不到」。此处提供服务端校验 + 令牌签发，
// 使开发者后台具备与业务登录同级的同步读写能力（dev_ 共享键登录即可读写）。

/** 主开发者凭据：仅从环境变量读取。密码绝不再硬编码默认值——历史默认密码曾随仓库泄露，
 *  任何持仓库者都能据此登录开发者后台。未配置 DEV_ADMIN_PASS 时主开发者登录 fail-closed（一律拒绝），
 *  开发者子账号（dev_sub_accounts）通道不受影响。用户名非机密，保留默认便于只配密码即可启用。 */
const DEV_ADMIN_USER = String(process.env.DEV_ADMIN_USER || 'yichengxi1@qq.com');
const DEV_ADMIN_PASS = String(process.env.DEV_ADMIN_PASS || '');
// P1 任务12：开发者登录总闸——默认关闭，仅当服务端显式配置 ENABLE_DEV_LOGIN=1 时才开放（主开发者与子账号通道同受此闸约束）。
const DEV_LOGIN_ENABLED = String(process.env.ENABLE_DEV_LOGIN || '').trim() === '1';
if (!DEV_LOGIN_ENABLED) {
  console.warn('[security] 未配置 ENABLE_DEV_LOGIN=1：开发者后台登录已整体关闭(fail-closed)。如需使用请在 server/.env 设 ENABLE_DEV_LOGIN=1 并配置 DEV_ADMIN_PASS 后重启。');
} else if (!DEV_ADMIN_PASS) {
  console.warn('[security] 已开 ENABLE_DEV_LOGIN 但未配置 DEV_ADMIN_PASS：主开发者账号登录仍 fail-closed（仅开发者子账号可登）。');
}

/** 定长安全比较：避免凭据校验的计时侧信道 */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

// ============ 路由 ============
const router = Router();

// 单实例部署下串行化注册写入，避免两个并发请求同时读到旧账号表、互相覆盖。
let registrationTail: Promise<void> = Promise.resolve();
async function withRegistrationLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = registrationTail;
  let release!: () => void;
  registrationTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try { return await fn(); } finally { release(); }
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * POST /api/auth/register
 * 公开注册专用入口。客户端不再匿名读取/整表上传 registeredUsers。
 * 仅接受注册所需字段；角色、状态、账号类型、权限、租户关系全部由服务端生成。
 */
router.post('/register', async (req: Request, res: Response) => {
  const username = cleanText(req.body?.username, 32);
  const password = String(req.body?.password || '');
  const usernameCheck = validateTenantUsername(username);
  if (!usernameCheck.ok) {
    res.status(400).json({ code: 400, codeText: 'INVALID_USERNAME', message: usernameCheck.message });
    return;
  }
  const passwordCheck = validatePasswordPolicy(password, username);
  if (!passwordCheck.ok) {
    res.status(400).json({ code: 400, codeText: 'INVALID_PASSWORD', message: passwordCheck.message });
    return;
  }

  const companyName = cleanText(req.body?.companyName, 120);
  const contactPerson = cleanText(req.body?.contactPerson, 60);
  const phone = cleanText(req.body?.phone, 20);
  const email = cleanText(req.body?.email, 254).toLowerCase();
  const companyNoRaw = cleanText(req.body?.companyNo, 16).toUpperCase();
  const orderPrefix = cleanText(req.body?.orderPrefix, 12).toUpperCase();
  if (!companyName || !contactPerson) {
    res.status(400).json({ code: 400, codeText: 'INVALID_PROFILE', message: '公司名称和联系人不能为空' });
    return;
  }
  if (!/^1[3-9]\d{9}$/.test(phone)) {
    res.status(400).json({ code: 400, codeText: 'INVALID_PHONE', message: '请输入正确的手机号' });
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ code: 400, codeText: 'INVALID_EMAIL', message: '邮箱格式不正确' });
    return;
  }
  if (!/^[A-Z0-9]{6,16}$/.test(companyNoRaw)) {
    res.status(400).json({ code: 400, codeText: 'INVALID_COMPANY_NO', message: '公司编号格式不正确，请刷新页面后重试' });
    return;
  }
  if (!/^[A-Z0-9]{3,12}$/.test(orderPrefix)) {
    res.status(400).json({ code: 400, codeText: 'INVALID_ORDER_PREFIX', message: '订单号前缀格式不正确，请刷新页面后重试' });
    return;
  }
  const rawRole = req.body?.role;
  const role = sanitizeDatasetRole(Array.isArray(rawRole) ? rawRole.join(',') : rawRole);
  if (!role) {
    res.status(400).json({ code: 400, codeText: 'INVALID_ROLE', message: '请选择正确的注册角色' });
    return;
  }

  try {
    const created = await withRegistrationLock(async () => {
      const row = await store.getDataset('registeredUsers');
      const existingJson = row?.dataset_json || '[]';
      let users: any[] = [];
      try {
        const parsed = JSON.parse(existingJson);
        if (Array.isArray(parsed)) users = parsed;
      } catch {
        throw Object.assign(new Error('账号注册表暂时不可用，请稍后重试'), { status: 503 });
      }
      if (users.some((u: any) => u && String(u.username || '').toLowerCase() === username.toLowerCase())) {
        throw Object.assign(new Error('该账号已存在，请使用其他账号'), { status: 409, codeText: 'USERNAME_TAKEN' });
      }
      if (users.some((u: any) => u && String(u.companyNo || '').toUpperCase() === companyNoRaw)) {
        throw Object.assign(new Error('公司编号已被占用，请刷新后重试'), { status: 409, codeText: 'COMPANY_NO_TAKEN' });
      }
      if (users.some((u: any) => u && String(u.orderPrefix || '').toUpperCase() === orderPrefix)) {
        throw Object.assign(new Error('订单号前缀已被占用，请刷新后重试'), { status: 409, codeText: 'ORDER_PREFIX_TAKEN' });
      }
      if (users.some((u: any) => u && String(u.phone || '').trim() === phone)) {
        throw Object.assign(new Error('该手机号已绑定其他账号，请使用用户名登录或更换手机号'), { status: 409, codeText: 'PHONE_TAKEN' });
      }

      const trialEnd = new Date();
      trialEnd.setDate(trialEnd.getDate() + 30);
      const trialEndDate = trialEnd.toISOString().slice(0, 10);
      const processTypes = Array.isArray(req.body?.processTypes)
        ? req.body.processTypes.map((x: any) => cleanText(x, 40)).filter(Boolean).slice(0, 30)
        : [];
      const newUser: Record<string, any> = {
        username,
        passwordHash: await hashRegisteredPassword(password),
        role,
        companyName,
        companyNo: companyNoRaw,
        companyShortName: companyNoRaw,
        companyId: `${companyNoRaw}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
        orderPrefix,
        contactPerson,
        phone,
        email,
        province: cleanText(req.body?.province, 40),
        city: cleanText(req.body?.city, 40),
        district: cleanText(req.body?.district, 40),
        addressDetail: cleanText(req.body?.addressDetail, 200),
        registerDate: todayDate(),
        status: '已审核',
        trialEndDate,
        authorizedUntil: trialEndDate,
        _createTs: Date.now(),
      };
      if (processTypes.length) newUser.processTypes = processTypes;

      const next = [...users, newUser];
      const nextJson = JSON.stringify(next);
      const ts = Date.now();
      await store.forceUpsertDataset('registeredUsers', nextJson, '', ts);
      try { await applyUsageDeltaForWrite('registeredUsers', existingJson, nextJson); } catch { /* 用量统计失败不影响注册 */ }
      try { await refreshTenantIdentities(); } catch { /* 身份索引可稍后重试自愈 */ }
      return { username, companyName, companyNo: companyNoRaw, orderPrefix };
    });
    res.status(201).json({ code: 0, message: '注册成功', data: created });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    if (status >= 500) console.error('[auth] register error:', err?.message || err);
    res.status(status).json({
      code: status,
      ...(err?.codeText ? { codeText: err.codeText } : {}),
      message: status >= 500 ? '注册服务暂时不可用，请稍后重试' : String(err?.message || '注册失败'),
    });
  }
});

/**
 * POST /api/auth/dev-login
 * 开发者后台登录：主开发者凭据（环境变量）或开发者子账号（dev_sub_accounts 数据集），
 * 校验通过签发 JWT（username=dev 或子账号名，role='dev'，owner=归属主开发者）
 */
router.post('/dev-login', async (req: Request, res: Response) => {
  try {
    const { username, password } = req.body || {};
    const u = String(username || '').trim();
    const p = String(password || '');
    if (!u || !p) { res.status(400).json({ code: 400, message: '账号和密码不能为空' }); return; }
    // P1 任务12：开发者登录默认关闭，未显式开启 ENABLE_DEV_LOGIN=1 时整个端点 fail-closed
    if (!DEV_LOGIN_ENABLED) {
      res.status(403).json({ code: 403, message: '开发者登录未启用（需服务端配置 ENABLE_DEV_LOGIN=1）' });
      return;
    }
    // 主开发者：必须已配置 DEV_ADMIN_PASS 且账号密码均匹配；未配置时 fail-closed 不放行（防空密码绕过）
    if (DEV_ADMIN_PASS && safeEqual(u, DEV_ADMIN_USER) && safeEqual(p, DEV_ADMIN_PASS)) {
      const token = signToken('dev', 'dev', 'dev');
      setSessionCookie(req, res, token);
      res.json({ code: 200, data: { token, user: { username: 'dev', displayName: '主开发者', isSub: false, parentDev: 'dev' } }, message: '登录成功' });
      return;
    }
    // 开发者子账号：dev_sub_accounts 为 dev_ 前缀共享数据集（开发者后台「账号管理」写入并经同步落库）
    let subs: any[] = [];
    try {
      const row = await store.getDataset('dev_sub_accounts');
      const parsed = row ? JSON.parse(row.dataset_json || '[]') : [];
      subs = Array.isArray(parsed) ? parsed : [];
    } catch { subs = []; }
    const sub = subs.find((s: any) => s && s.username === u);
    if (sub && sub.status === 'normal' && safeEqual(p, String(sub.password || ''))) {
      const parentDev = String(sub.parentDev || 'dev');
      const token = signToken(sub.username, 'dev', parentDev);
      setSessionCookie(req, res, token);
      res.json({ code: 200, data: { token, user: { username: sub.username, displayName: sub.displayName || sub.username, isSub: true, parentDev } }, message: '登录成功' });
      return;
    }
    if (sub) { res.status(403).json({ code: 403, message: '该子账号已被禁用，请联系主开发者' }); return; }
    res.status(401).json({ code: 401, message: '开发者账号或密码错误' });
  } catch (err: any) {
    console.error('[auth] dev-login error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * POST /api/auth/login
 * 验证用户名密码，签发 JWT
 */
router.post('/login', async (req: Request, res: Response) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      res.status(400).json({ code: 400, message: '用户名和密码不能为空' });
      return;
    }
    const result = await verifyCredentials(String(username), String(password));
    if (!result.ok) {
      res.status(result.status).json({ code: result.status, message: result.message });
      return;
    }
    const u = result.user;
    const [owner, tv, identity] = await Promise.all([
      resolveOwner(u.username),
      getTokenVersion(u.username),
      getTenantIdentity(u.username).catch(() => null),
    ]);
    const token = signToken(u.username, u.role, owner, tv, identity);
    setSessionCookie(req, res, token);
    res.json({
      code: 200,
      data: {
        token,
        user: {
          ...u,
          owner,
          ...(identity ? {
            tenantId: identity.tenantId,
            userId: identity.userId,
            membershipId: identity.membershipId,
            isOwner: identity.isOwner,
            companyNo: identity.companyNo,
            companyName: identity.tenantName,
          } : {}),
        },
      },
      message: '登录成功',
    });
    return;
  } catch (err: any) {
    console.error('[auth] login error:', err.message);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * GET /api/auth/me
 * 返回当前用户信息（需 JWT）
 * owner 一律由服务端沿 registeredUsers 的 parentAccount 链重算（不回显令牌声明）：
 * 历史令牌可能在子账号绑定父账号之前签发（owner=自己），若回显会把子账号
 * 钉死成主账号整整一个有效期，订单/报销写进个人桶而主账号看不到。
 */
router.get('/me', verifyJWT, async (req: Request, res: Response) => {
  const user = (req as any).user as JWTPayload;
  const [fallbackOwner, identity] = await Promise.all([
    resolveOwner(user.username),
    getTenantIdentity(user.username).catch(() => null),
  ]);
  res.json({
    code: 0,
    data: {
      username: user.username,
      role: user.role,
      owner: identity?.rootUsername || fallbackOwner,
      ...(identity ? {
        userId: identity.userId,
        tenantId: identity.tenantId,
        membershipId: identity.membershipId,
        isOwner: identity.isOwner,
        companyNo: identity.companyNo,
        companyName: identity.tenantName,
      } : {}),
    },
  });
});

/** POST /api/auth/logout：清除网页 HttpOnly 会话 Cookie；Bearer 客户端仍需自行丢弃本地令牌。 */
router.post('/logout', (req: Request, res: Response) => {
  clearSessionCookie(req, res);
  res.json({ code: 0, message: '已退出登录' });
});

export default router;
