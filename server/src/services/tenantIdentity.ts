/**
 * 租户身份基础层。
 *
 * 迁移期同时保留两份旧账号来源：
 * - registered_users：历史数据库账号与凭据；
 * - registeredUsers：网页端全局账号数据集，包含公司资料与 parentAccount 关系。
 *
 * 本服务把它们收敛为稳定的 erp_tenants / erp_users / erp_memberships：
 * - tenants 表示公司；
 * - users 表示登录账号；
 * - memberships 表示账号属于哪个公司以及是否主账号。
 *
 * 本阶段不迁移业务数据键，也不删除旧账号来源。新接口可开始使用 tenantId，
 * 旧接口继续按原逻辑运行，从而保证老客户端兼容和可回滚。
 */
import crypto from 'crypto';
import { store } from '../database/store';
import type { TenantIdentity } from '../database/store';

interface RegistryProfile {
  username: string;
  role: string;
  status: string;
  companyNo: string;
  taxId: string;
  companyName: string;
  parentAccount: string;
  isSubAccount: boolean;
}

export interface TenantIdentityRefreshResult {
  tenants: number;
  users: number;
  memberships: number;
  missingParents: number;
}

let refreshInflight: Promise<TenantIdentityRefreshResult> | null = null;
let refreshTimer: NodeJS.Timeout | null = null;
const identityCache = new Map<string, { value: TenantIdentity | null; expiresAt: number }>();

const text = (value: unknown): string => String(value == null ? '' : value).trim();
const clipped = (value: unknown, max: number): string => text(value).slice(0, max);
const newId = (prefix: string): string => `${prefix}_${crypto.randomUUID()}`;
const normalizeTaxId = (value: unknown): string =>
  text(value).toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 64);

function normalizeStatus(profile: RegistryProfile): string {
  const raw = text(profile.status).toLowerCase();
  if (['disabled', '禁用', '离职', 'inactive', 'revoked'].includes(raw)) return 'disabled';
  if (['pending', '待审核'].includes(raw)) return 'pending';
  return 'active';
}

function mergeProfile(target: RegistryProfile, source: Partial<RegistryProfile>): void {
  if (text(source.role)) target.role = text(source.role);
  if (text(source.status)) target.status = text(source.status);
  if (!target.companyNo && text(source.companyNo)) target.companyNo = text(source.companyNo);
  if (!target.taxId && text(source.taxId)) target.taxId = normalizeTaxId(source.taxId);
  if (!target.companyName && text(source.companyName)) target.companyName = text(source.companyName);
  if (text(source.parentAccount)) target.parentAccount = text(source.parentAccount);
  if (source.isSubAccount === true) target.isSubAccount = true;
}

async function loadProfiles(): Promise<{
  profiles: Map<string, RegistryProfile>;
  missingParents: number;
}> {
  const profiles = new Map<string, RegistryProfile>();

  // 数据集包含公司资料与子账号关系，因此先读；数据库账号只补齐缺失资料。
  try {
    const row = await store.getDataset('registeredUsers');
    const parsed = row ? JSON.parse(row.dataset_json || '[]') : [];
    if (Array.isArray(parsed)) {
      for (const raw of parsed) {
        const username = text(raw?.username);
        if (!username) continue;
        profiles.set(username, {
          username,
          role: text(raw?.role),
          status: text(raw?.accountStatus || raw?.status),
          companyNo: text(raw?.companyNo || raw?.companyShortName),
          taxId: normalizeTaxId(raw?.taxpayerCode || raw?.creditCode || raw?.unifiedSocialCreditCode),
          companyName: text(raw?.companyName || raw?.company_name),
          parentAccount: text(raw?.parentAccount),
          isSubAccount: raw?.isSubAccount === true,
        });
      }
    }
  } catch (err: any) {
    console.warn('[tenantIdentity] registeredUsers 读取失败，仅使用数据库账号回填:', err?.message || err);
  }

  try {
    const dbUsers = await store.getAllUsers();
    for (const raw of dbUsers || []) {
      const username = text(raw?.username);
      if (!username) continue;
      const existing = profiles.get(username);
      if (!existing) {
        profiles.set(username, {
          username,
          role: text(raw?.role),
          status: text(raw?.status),
          companyNo: '',
          taxId: '',
          companyName: text(raw?.company_name),
          parentAccount: '',
          isSubAccount: false,
        });
        continue;
      }
      mergeProfile(existing, {
        role: raw?.role,
        status: raw?.status,
        companyName: raw?.company_name,
      });
    }
  } catch (err: any) {
    console.warn('[tenantIdentity] registered_users 读取失败:', err?.message || err);
  }

  const missingParents = Array.from(profiles.values())
    .filter(profile => profile.parentAccount && !profiles.has(profile.parentAccount))
    .length;

  // 父账号缺失时仍保留其用户名作为租户根，避免先入子账号、后补主账号时发生租户迁移。
  const queue = Array.from(profiles.values());
  for (let i = 0; i < queue.length; i += 1) {
    const parent = text(queue[i].parentAccount);
    if (!parent || profiles.has(parent)) continue;
    const placeholder: RegistryProfile = {
      username: parent,
      role: '',
      status: 'active',
      companyNo: '',
      taxId: '',
      companyName: '',
      parentAccount: '',
      isSubAccount: false,
    };
    profiles.set(parent, placeholder);
    queue.push(placeholder);
  }

  return { profiles, missingParents };
}

function resolveRoot(username: string, profiles: Map<string, RegistryProfile>): { root: string; broken: boolean } {
  let current = text(username);
  const seen = new Set<string>();
  let broken = false;
  for (let depth = 0; depth < 16; depth += 1) {
    if (!current || seen.has(current)) break;
    seen.add(current);
    const profile = profiles.get(current);
    if (!profile || !profile.isSubAccount || !profile.parentAccount) return { root: current, broken };
    const parent = text(profile.parentAccount);
    if (!profiles.has(parent)) {
      broken = true;
      return { root: parent || current, broken };
    }
    current = parent;
  }
  return { root: current || text(username), broken: true };
}

async function buildTenantIdentities(): Promise<{
  identities: TenantIdentity[];
  missingParents: number;
}> {
  await store.ensureTenantIdentitySchema();
  const [loaded, existing] = await Promise.all([
    loadProfiles(),
    store.listTenantIdentities(),
  ]);
  const profiles = loaded.profiles;
  const now = Date.now();

  const existingByUsername = new Map<string, TenantIdentity>();
  const existingTenantByRoot = new Map<string, TenantIdentity>();
  for (const identity of existing) {
    if (!existingByUsername.has(identity.username)) existingByUsername.set(identity.username, identity);
    if (!existingTenantByRoot.has(identity.rootUsername)) existingTenantByRoot.set(identity.rootUsername, identity);
  }

  const roots = new Map<string, string>();
  let brokenChains = 0;
  for (const profile of profiles.values()) {
    const resolved = resolveRoot(profile.username, profiles);
    roots.set(profile.username, resolved.root);
    if (resolved.broken) brokenChains += 1;
  }

  const tenantIdByRoot = new Map<string, string>();
  for (const root of new Set(roots.values())) {
    const old = existingTenantByRoot.get(root);
    tenantIdByRoot.set(root, old?.tenantId || newId('tnt'));
  }

  const identities: TenantIdentity[] = [];
  for (const profile of profiles.values()) {
    const rootUsername = roots.get(profile.username) || profile.username;
    const tenantId = tenantIdByRoot.get(rootUsername) || newId('tnt');
    const oldUser = existingByUsername.get(profile.username);
    const oldTenant = existingTenantByRoot.get(rootUsername);
    const rootProfile = profiles.get(rootUsername);
    identities.push({
      tenantId,
      tenantName: clipped(rootProfile?.companyName || oldTenant?.tenantName, 255),
      companyNo: clipped(rootProfile?.companyNo || oldTenant?.companyNo, 64),
      taxId: clipped(rootProfile?.taxId || oldTenant?.taxId, 64),
      rootUsername: clipped(rootUsername, 191),
      userId: oldUser?.userId || newId('usr'),
      membershipId: oldUser?.tenantId === tenantId ? oldUser.membershipId : newId('mem'),
      username: clipped(profile.username, 191),
      role: clipped(profile.role || oldUser?.role, 64),
      isOwner: profile.username === rootUsername,
      status: normalizeStatus(profile),
      updatedAt: now,
    });
  }

  return { identities, missingParents: loaded.missingParents + brokenChains };
}

/**
 * 全量回填/刷新。ID 一旦生成便按 username、rootUsername 复用，重复运行不会改变。
 * 这是迁移基础层，不会删除旧账号、旧数据集或任何业务数据。
 */
export async function refreshTenantIdentities(): Promise<TenantIdentityRefreshResult> {
  if (refreshInflight) return refreshInflight;
  const task = (async () => {
    const built = await buildTenantIdentities();
    await store.upsertTenantIdentities(built.identities);
    identityCache.clear();
    return {
      tenants: new Set(built.identities.map(identity => identity.tenantId)).size,
      users: new Set(built.identities.map(identity => identity.userId)).size,
      memberships: built.identities.length,
      missingParents: built.missingParents,
    };
  })();
  refreshInflight = task;
  try {
    return await task;
  } finally {
    if (refreshInflight === task) refreshInflight = null;
  }
}

/** 获取账号当前有效租户身份；迁移表尚未回填时自动触发一次刷新。 */
export async function getTenantIdentity(username: string): Promise<TenantIdentity | null> {
  const key = text(username);
  if (!key) return null;
  const cached = identityCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  await store.ensureTenantIdentitySchema();
  let row = await store.getTenantIdentity(key);
  if (!row) {
    await refreshTenantIdentities().catch(() => undefined);
    row = await store.getTenantIdentity(key);
  }
  const value = row || null;
  identityCache.set(key, { value, expiresAt: Date.now() + 60_000 });
  return value;
}

/** 启动后台同步：先立即回填，之后定期跟随账号、子账号关系变化。 */
export function startTenantIdentityRefresh(): void {
  if (refreshTimer) return;
  void refreshTenantIdentities()
    .then((result) => {
      console.log(
        `[tenantIdentity] 租户身份已同步：tenants=${result.tenants} users=${result.users} memberships=${result.memberships}` +
        (result.missingParents ? ` missingParents=${result.missingParents}` : ''),
      );
    })
    .catch((err: any) => {
      console.warn('[tenantIdentity] 租户身份同步失败:', err?.message || err);
    });
  refreshTimer = setInterval(() => {
    void refreshTenantIdentities().catch((err: any) => {
      console.warn('[tenantIdentity] 周期同步失败:', err?.message || err);
    });
  }, 5 * 60_000);
  refreshTimer.unref?.();
}

