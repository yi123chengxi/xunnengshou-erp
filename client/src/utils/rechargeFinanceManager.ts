import { flushDatasetUploadAsync } from './serverSync';
import { saveDataset } from './dataStore';
import { safeSetItem } from './storageQuota';

export const RECHARGE_FINANCE_MANAGER_PREFIX = 'recharge_finance_manager_';

export const rechargeFinanceManagerKey = (owner: string): string =>
  `${RECHARGE_FINANCE_MANAGER_PREFIX}${owner}`;

export interface RechargeFinanceManagerOption {
  value: string;
  label: string;
}

interface FinanceManagerCandidate extends RechargeFinanceManagerOption {
  aliases: string[];
  disabled: boolean;
}

const textOf = (value: unknown): string => String(value ?? '').trim();

const readJsonArray = (key: string): any[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const isUnderOwner = (user: any, owner: string, users: any[]): boolean => {
  if (textOf(user?.username) === owner) return true;
  let current = textOf(user?.parentAccount);
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    if (current === owner) return true;
    seen.add(current);
    const parent = users.find(item => textOf(item?.username) === current);
    current = textOf(parent?.parentAccount);
  }
  return false;
};

const loadCandidates = (owner: string): FinanceManagerCandidate[] => {
  const accounts = readJsonArray(`accounts_${owner}`);
  const registered = readJsonArray('registeredUsers');
  const rawUsers: any[] = [];

  // 主账号排第一；accounts_<owner> 是本租户账号列表，优先用于显示名匹配，避免跨租户同名误判。
  const ownerRow = registered.find((user: any) => textOf(user?.username) === owner);
  if (ownerRow) rawUsers.push(ownerRow);
  rawUsers.push(...accounts);
  registered.forEach((user: any) => {
    if (isUnderOwner(user, owner, registered)) rawUsers.push(user);
  });

  const seen = new Set<string>();
  const out: FinanceManagerCandidate[] = [];
  rawUsers.forEach((user: any) => {
    const username = textOf(user?.username || user?.account || user?.value);
    if (!username || seen.has(username)) return;
    seen.add(username);
    const aliases = Array.from(new Set([
      username,
      user?.displayName,
      user?.contactPerson,
      user?.person,
      user?.name,
      user?.companyName,
    ].map(textOf).filter(Boolean)));
    const status = textOf(user?.status).toLowerCase();
    const displayName = textOf(user?.displayName || user?.contactPerson || user?.person || user?.name) || username;
    out.push({
      value: username,
      // 同名账号较多，下拉统一显示“姓名（账号）”，同时支持按姓名或账号搜索
      label: displayName === username ? username : `${displayName}（${username}）`,
      aliases,
      disabled: status === 'disabled' || status === '停用' || user?.enabled === false,
    });
  });
  return out;
};

/** 兼容历史值里的 JSON 字符串、对象、用户名或显示姓名，统一还原为用户名。 */
export const normalizeRechargeFinanceManager = (owner: string, raw: unknown): string => {
  let value = textOf(raw);
  if (!value) return '';
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === 'string') value = parsed.trim();
    else if (parsed && typeof parsed === 'object') value = textOf(parsed.username || parsed.value || parsed.account);
  } catch {
    // 不是 JSON 时保持原字符串
  }
  if (!value) return '';
  const candidates = loadCandidates(owner);
  const exact = candidates.find(item => item.value === value);
  if (exact) return exact.value;
  const byAlias = candidates.find(item => item.aliases.includes(value));
  return byAlias ? byAlias.value : value;
};

export const listRechargeFinanceManagerOptions = (owner: string): RechargeFinanceManagerOption[] =>
  loadCandidates(owner)
    .filter(item => !item.disabled)
    .map(({ value, label }) => ({ value, label }));

export const isRechargeFinanceManagerAvailable = (owner: string, username: string): boolean => {
  const normalized = normalizeRechargeFinanceManager(owner, username);
  return !!normalized && listRechargeFinanceManagerOptions(owner).some(item => item.value === normalized);
};

export const loadRechargeFinanceManager = (owner: string): string => {
  try {
    return normalizeRechargeFinanceManager(owner, localStorage.getItem(rechargeFinanceManagerKey(owner)));
  } catch {
    return '';
  }
};

/** 保存财务负责人并立即开始上传；返回 Promise 用于提示是否已完成服务端同步。 */
export const saveRechargeFinanceManager = async (owner: string, username: string): Promise<boolean> => {
  const normalized = normalizeRechargeFinanceManager(owner, username);
  if (!owner || !normalized) return false;
  const key = rechargeFinanceManagerKey(owner);
  const json = JSON.stringify(normalized);
  safeSetItem(key, json);
  safeSetItem(`${key}_ts`, String(Date.now()));
  saveDataset(key, json);
  try {
    return await flushDatasetUploadAsync(key, json);
  } catch {
    return false;
  }
};
