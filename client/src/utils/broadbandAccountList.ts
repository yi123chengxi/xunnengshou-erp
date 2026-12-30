import { normalizeBroadbandAccount } from './broadbandAccount';

export const BROADBAND_ACCOUNT_LIST_PREFIX = 'broadband_accounts_';

export interface BroadbandAccountRecord {
  key: string;
  account: string;
  name: string;
  /** 使用人：保存子账号 username，避免姓名修改后关联失效。 */
  users: string[];
  monthlyRent: string;
  remark: string;
  createdAt: string;
  updatedAt?: number;
}

export interface BroadbandSubaccountOption {
  username: string;
  name: string;
}

const textOf = (value: unknown): string => String(value ?? '').trim();

export const broadbandAccountListKey = (owner: string): string =>
  `${BROADBAND_ACCOUNT_LIST_PREFIX}${owner}`;

export const parseBroadbandAccountList = (raw: string | null): BroadbandAccountRecord[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(item => item && typeof item === 'object')
      .map((item: any, index: number) => {
        const account = textOf(item.account ?? item.broadbandAccount);
        const usersRaw = Array.isArray(item.users)
          ? item.users
          : Array.isArray(item.user)
            ? item.user
            : textOf(item.users ?? item.user)
              .split(/[，,、]/)
              .filter(Boolean);
        return {
          key: textOf(item.key || item.id) || `broadband-${normalizeBroadbandAccount(account) || index}`,
          account,
          name: textOf(item.name ?? item.broadbandName ?? item.accountName),
          users: Array.from(new Set(usersRaw.map(textOf).filter(Boolean))),
          monthlyRent: textOf(item.monthlyRent ?? item.rent),
          remark: textOf(item.remark),
          createdAt: textOf(item.createdAt),
          ...(Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0
            ? { updatedAt: Number(item.updatedAt) }
            : {}),
        } as BroadbandAccountRecord;
      });
  } catch {
    return [];
  }
};

export const readBroadbandAccountList = (owner: string): BroadbandAccountRecord[] => {
  try {
    return parseBroadbandAccountList(localStorage.getItem(broadbandAccountListKey(owner)));
  } catch {
    return [];
  }
};

/** 当前租户可选作宽带使用人的子账号：姓名 + 登录账号。 */
export const readBroadbandSubaccountOptions = (owner: string): BroadbandSubaccountOption[] => {
  let accounts: any[] = [];
  let registered: any[] = [];
  try { accounts = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]'); } catch { accounts = []; }
  try { registered = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { registered = []; }
  if (!Array.isArray(accounts)) accounts = [];
  if (!Array.isArray(registered)) registered = [];

  const registryName = new Map<string, string>();
  registered.forEach((u: any) => {
    const username = textOf(u?.username);
    const name = textOf(u?.displayName || u?.contactPerson || u?.person || u?.name);
    if (username && name) registryName.set(username, name);
  });

  const out: BroadbandSubaccountOption[] = [];
  const seen = new Set<string>();
  accounts.forEach((a: any) => {
    const username = textOf(a?.username);
    if (!username || seen.has(username)) return;
    if (a?.status === 'disabled' || a?.accountType === '主账号') return;
    seen.add(username);
    out.push({
      username,
      name: textOf(a?.displayName || a?.person || a?.contactPerson || a?.name) || registryName.get(username) || username,
    });
  });
  // 账号管理数据集暂时未同步时，用注册表中的本租户子账号兜底，但不混入其他租户主账号。
  if (out.length === 0) {
    registered.forEach((u: any) => {
      const username = textOf(u?.username);
      if (!username || username === owner || seen.has(username)) return;
      if (textOf(u?.parentAccount) !== owner || u?.isSubAccount !== true) return;
      seen.add(username);
      out.push({ username, name: textOf(u?.displayName || u?.contactPerson || u?.name) || username });
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.username.localeCompare(b.username));
};

const normPerson = (value: unknown): string =>
  textOf(value).toLowerCase().replace(/\s+/g, '');

/**
 * 以账号 username 为稳定关联键，为每个使用人生成“账号 + 姓名”的别名集合。
 * 店铺负责人历史数据可能存姓名也可能存账号，两者均能匹配。
 */
export const buildBroadbandUserAliases = (
  options: BroadbandSubaccountOption[],
): Map<string, Set<string>> => {
  const map = new Map<string, Set<string>>();
  options.forEach(opt => {
    const aliases = new Set<string>();
    [opt.username, opt.name].forEach(v => {
      const n = normPerson(v);
      if (n) aliases.add(n);
    });
    if (aliases.size > 0) map.set(opt.username, aliases);
  });
  return map;
};

/** 店铺列表 → 负责人命中的宽带账号；一个负责人可对应多条宽带记录。 */
export const broadbandAccountsForShopPerson = (
  shopPerson: unknown,
  records: BroadbandAccountRecord[],
  aliases: Map<string, Set<string>>,
): BroadbandAccountRecord[] => {
  const person = normPerson(shopPerson);
  if (!person) return [];
  return (records || []).filter(record =>
    record.users.some(username => {
      const set = aliases.get(username);
      return set ? set.has(person) : normPerson(username) === person;
    }),
  );
};

export const normalizeBroadbandRent = (value: unknown): string => {
  const raw = textOf(value);
  if (!raw) return '';
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? String(Math.round(n * 100) / 100) : '';
};
