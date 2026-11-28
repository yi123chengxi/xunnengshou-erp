/**
 * JWT 令牌版本（tokenVersion）吊销机制（P2 任务14）
 *
 * 目标：改密 / 改角色 / 改状态 / 微信绑定 / 强制下线后，令该账号此前签发的所有 JWT 立即失效，
 * 而不必等 7 天自然过期（此前改密后旧令牌仍可用满有效期，令牌一旦被窃无法吊销）。
 *
 * 存储：服务端内部数据集 sys_auth_versions（sys_ 前缀 → isKeyAllowed 对客户端全禁读写），
 * 形如 { [username]: number }，只记录发生过版本变更的账号，体量很小。
 *
 * 热路径：内存维护一份同步可读的 Map，鉴权中间件（verifyJWT / readSyncUser 均为同步）零异步开销比对；
 * 写侧 bump 先落库再更新内存，另有 60s 定时从库刷新，多实例间最长 60s 收敛。
 *
 * 兼容：默认版本 0；旧令牌无 tv 声明按 0 处理，未 bump 过的账号校验恒通过——部署本改动不会
 * 造成全体掉线，只有发生版本自增（改密/停用/强制下线等）的账号，其此前签发的旧令牌才失效。
 */
import { store } from '../database/store';

const VERSIONS_KEY = 'sys_auth_versions';
const REFRESH_INTERVAL_MS = 60_000;

let versionMap = new Map<string, number>();
let loaded = false;
let loading: Promise<void> | null = null;

async function loadFromStore(): Promise<void> {
  try {
    const row = await store.getDataset(VERSIONS_KEY);
    const obj = row ? JSON.parse(row.dataset_json || '{}') : {};
    const next = new Map<string, number>();
    if (obj && typeof obj === 'object') {
      for (const k of Object.keys(obj)) {
        const n = Number((obj as any)[k]);
        if (Number.isFinite(n)) next.set(k, n);
      }
    }
    versionMap = next;
  } catch (e: any) {
    // 读失败不阻断鉴权：保留现有内存快照（可能为空→版本按 0，启动瞬间 fail-open），下次定时刷新再试
    console.error('[authVersions] 版本表加载失败:', e?.message || e);
  } finally {
    loaded = true;
  }
}

function ensureLoaded(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (!loading) loading = loadFromStore().finally(() => { loading = null; });
  return loading;
}

/** 应用启动时调用：首次加载 + 定时刷新（多实例间最长 60s 收敛） */
export function initAuthVersions(): void {
  void loadFromStore();
  setInterval(() => { void loadFromStore(); }, REFRESH_INTERVAL_MS).unref?.();
}

/** 同步读取当前版本（鉴权热路径用）：未加载/未知账号返回 0 */
export function getTokenVersionSync(username: string): number {
  const un = String(username || '');
  if (!un) return 0;
  return versionMap.get(un) ?? 0;
}

/** 异步读取权威版本（签发令牌时用，确保新令牌带上当前版本）：必要时先加载 */
export async function getTokenVersion(username: string): Promise<number> {
  const un = String(username || '');
  if (!un) return 0;
  await ensureLoaded();
  return versionMap.get(un) ?? 0;
}

/** 版本自增：令该账号此前签发的所有令牌失效。先落库再更新内存，返回新版本号。 */
export async function bumpTokenVersion(username: string): Promise<number> {
  const un = String(username || '');
  if (!un) return 0;
  await ensureLoaded();
  const next = (versionMap.get(un) ?? 0) + 1;
  try {
    const row = await store.getDataset(VERSIONS_KEY);
    const obj = row ? JSON.parse(row.dataset_json || '{}') : {};
    const persist: Record<string, number> = (obj && typeof obj === 'object') ? obj : {};
    persist[un] = next;
    await store.forceUpsertDataset(VERSIONS_KEY, JSON.stringify(persist), 'system', Date.now());
    versionMap.set(un, next);
  } catch (e: any) {
    // 落库失败仍更新内存（本实例立即吊销）；多实例场景下次刷新可能回退，属降级不阻断
    versionMap.set(un, next);
    console.error('[authVersions] 版本落库失败(内存已生效):', e?.message || e);
  }
  return next;
}

/** 供测试/诊断：直接置入内存版本（不落库） */
export function _setVersionSync(username: string, version: number): void {
  versionMap.set(String(username || ''), Number(version) || 0);
}

const CRED_FIELDS = ['password', 'passwordHash', 'status', 'role'];

/**
 * 比对 registeredUsers 数据集写入前后的凭据类字段（password/passwordHash/status/role），
 * 对发生变化的账号自增令牌版本——覆盖网页端「改密/停用/改角色」经数据集合并落库的路径
 * （PUT /users 走 registered_users 表，另有单独 bump；两条路径都要收口）。
 */
export async function bumpChangedRegisteredUsers(existingJson: string | null, newJson: string | null): Promise<string[]> {
  const parse = (s: string | null): Record<string, any> => {
    const out: Record<string, any> = {};
    try {
      const arr = JSON.parse(s || '[]');
      if (Array.isArray(arr)) for (const u of arr) if (u && u.username) out[String(u.username)] = u;
    } catch { /* ignore */ }
    return out;
  };
  const before = parse(existingJson);
  const after = parse(newJson);
  const bumped: string[] = [];
  for (const un of Object.keys(after)) {
    const b = before[un];
    if (!b) continue; // 新建账号无旧令牌，无需吊销
    const a = after[un];
    const changed = CRED_FIELDS.some(f => String(b[f] ?? '') !== String(a[f] ?? ''));
    if (changed) { await bumpTokenVersion(un); bumped.push(un); }
  }
  return bumped;
}
