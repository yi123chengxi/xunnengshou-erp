/**
 * 「已添加员工」集合存储（hr_ 前缀自动纳入 serverSync 跨端同步）
 * 契约：
 *  - 员工档案/工资计算不再直接映射账号表全部子账号，而是只展示/参与「已添加」的账号；
 *  - 已添加集合存 hr_added_employees_<owner>（username 数组），可包含主账号（管理员）；
 *  - 首次读取（键缺失）时以当前账号表中的全部子账号做 backfill 并持久化，
 *    满足「现有员工档案数据默认已添加」的兼容要求；此后新增账号需手动添加才可见。
 */
import { getDataOwner } from './resignationStore';

const getAddedKey = () => `hr_added_employees_${getDataOwner()}`;
const getAccountsKey = () => `accounts_${getDataOwner()}`;

const listAccounts = (): any[] => {
  try {
    const raw = localStorage.getItem(getAccountsKey());
    if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) return arr; }
  } catch { /* ignore */ }
  return [];
};

// 读取已添加员工 username 列表；键缺失时用当前子账号 backfill 并持久化
export const loadAddedEmployees = (): string[] => {
  const key = getAddedKey();
  const raw = localStorage.getItem(key);
  if (raw != null) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.filter((x: any) => typeof x === 'string');
    } catch { /* ignore */ }
  }
  // backfill：现有员工档案（账号表全部子账号）默认视为已添加。
  // 注意：账号列表尚未同步到本机时不能把空数组写回键。否则新设备首开
  // EmployeePage 会先把 [] 上传，再等 accounts 到达，造成全公司工资名单被清空。
  const backfill = listAccounts()
    .filter((a: any) => a.accountType === '子账号' && a.username)
    .map((a: any) => a.username as string);
  if (backfill.length > 0) {
    try { localStorage.setItem(key, JSON.stringify(backfill)); } catch { /* ignore */ }
  }
  return backfill;
};

export const loadAddedSet = (): Set<string> => new Set(loadAddedEmployees());

export const isEmployeeAdded = (username: string): boolean => loadAddedSet().has(username);

// 追加添加员工（并集去重），返回最新列表
export const addEmployees = (usernames: string[]): string[] => {
  const set = loadAddedSet();
  usernames.forEach(u => { if (u) set.add(u); });
  const next = Array.from(set);
  try { localStorage.setItem(getAddedKey(), JSON.stringify(next)); } catch { /* ignore */ }
  return next;
};
