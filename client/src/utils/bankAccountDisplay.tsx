import React from 'react';
import { Tag } from 'antd';

const COMMON_BANK_ORDER = [
  '中国工商银行', '中国建设银行', '中国农业银行', '中国银行', '交通银行',
  '招商银行', '浦发银行', '民生银行', '兴业银行', '光大银行',
  '中信银行', '华夏银行', '平安银行', '广发银行', '邮储银行',
  '宁波银行', '北京银行', '上海银行',
];

const BANK_ROW_TINTS = [
  '#f2f7fd', '#fff6ec', '#effaf1', '#fdf2f3', '#f6f3fd',
  '#fffbe6', '#eefafb', '#fdf2f9', '#f6faee', '#f1f5fa',
];

export const bankAccountTail = (bankAccountNo: unknown): string =>
  String(bankAccountNo || '').replace(/\s+/g, '').slice(-4);

export const bankAccountTypeColor = (accountType: string): string => {
  if (accountType === '基本账户') return '#722ed1';
  if (accountType === '一般账户') return '#52c41a';
  if (accountType === '个人账户') return '#faad14';
  if (accountType === '支付宝') return '#1677ff';
  if (accountType === '微信') return '#52c41a';
  return '';
};

/** 与银行账户列表同一套银行顺序和浅色池。 */
export const buildBankAccountTintMap = (accounts: any[]): Record<string, string> => {
  const names = Array.from(new Set(
    (Array.isArray(accounts) ? accounts : [])
      .map(account => String(account?.bankName || '').trim())
      .filter(Boolean),
  ));
  const orderOf = (name: string) => {
    const index = COMMON_BANK_ORDER.indexOf(name);
    return index < 0 ? 999 : index;
  };
  names.sort((a, b) => {
    const order = orderOf(a) - orderOf(b);
    return order !== 0 ? order : a.localeCompare(b, 'zh-CN');
  });
  return Object.fromEntries(names.map((name, index) => [name, BANK_ROW_TINTS[index % BANK_ROW_TINTS.length]]));
};

/**
 * 银行账户下拉的检索文本与匹配规则（全站共用）。
 *
 * 检索口径（用户明确要求）：只在 账户名称(name) + 账户简称(shortName) + 银行账号(bankAccountNo)
 * 三个字段内子串匹配；开户银行、支行、账户类型不参与检索（它们只用于展示）。
 * 完整账号直接入 searchText，所以4位尾号、中间段、整段账号都能搜到。
 */
export const bankAccountSearchText = (account: any): string => {
  const name = String(account?.name || '');
  const shortName = String(account?.shortName || '');
  const no = String(account?.bankAccountNo || '').replace(/\s+/g, '');
  return `${name} ${shortName} ${no}`.toLowerCase();
};

/** 完整账号（去空格小写），供需要精确比对账号的消费端使用 */
export const bankAccountFullNo = (account: any): string =>
  String(account?.bankAccountNo || '').replace(/\s+/g, '').toLowerCase();

export const filterBankAccountOption = (input: string, option: any): boolean => {
  const q = String(input ?? '').trim().toLowerCase();
  if (!q) return true;
  return String(option?.searchText || '').includes(q);
};

/**
 * 下拉选项的唯一值：账户 key/id 优先，缺失时回退列表下标。
 * 绝对不能用「账户名称」当 value：同一公司名下常有多个账户（户名完全相同、账号不同），
 * value 重复后 antd 按 value 反查选项回显，选中项会跳到另一个账户（实测选尾号8409 温州银行
 * 回显成同名的支付宝账户）。
 */
export const bankAccountUniqueValue = (account: any, index: number): string =>
  String(account?.key ?? account?.id ?? `bank-account-${index}`);

/** 按下拉唯一键定位账户对象（找不到返回 null） */
export const findBankAccountByKey = (accounts: any[], key: unknown): any | null => {
  const v = String(key ?? '').trim();
  if (!v) return null;
  const list = Array.isArray(accounts) ? accounts : [];
  const i = list.findIndex((account, index) => bankAccountUniqueValue(account, index) === v);
  return i >= 0 ? list[i] : null;
};

/**
 * 记录里存的银行值 → 下拉唯一键（编辑回显用）。
 * 新数据存唯一键；历史数据存的是账户名称，同名单账户可唯一定位，
 * 多个同名时取第一条（尽力回显，与改造前行为一致）。
 */
export const resolveBankAccountValue = (accounts: any[], stored: unknown): string => {
  const v = String(stored ?? '').trim();
  if (!v) return '';
  const list = Array.isArray(accounts) ? accounts : [];
  if (list.some((account, index) => bankAccountUniqueValue(account, index) === v)) return v;
  const lower = v.toLowerCase();
  const index = list.findIndex((account: any) => [
    String(account?.name || '').trim().toLowerCase(),
    String(account?.shortName || '').trim().toLowerCase(),
  ].filter(Boolean).includes(lower));
  return index >= 0 ? bankAccountUniqueValue(list[index], index) : '';
};

/**
 * 下拉值 → 落库用的 { key, name }。
 * key 写银行明细与日常记账的账户键（同户名多账户时必须按 key 入账），
 * name 仍是账户名称，保持表格列与历史消费端口径不变。
 * 账户已删除时：旧名称值原样保留（旧行为可回显），唯一键值则清空名称。
 */
export const bankAccountSelectionOf = (accounts: any[], stored: unknown): { key: string; name: string } => {
  const key = resolveBankAccountValue(accounts, stored);
  const account = findBankAccountByKey(accounts, key);
  if (account) return { key, name: String(account.name || account.shortName || '') };
  const raw = String(stored ?? '').trim();
  return { key: '', name: /^bank-account-\d|^ba-\d/.test(raw) ? '' : raw };
};

export const BankAccountOptionLabel: React.FC<{
  account: any;
  tint: string;
  compact?: boolean;
}> = ({ account, tint, compact = false }) => {
  const name = String(account?.name || account?.shortName || '未命名账户');
  const tail = bankAccountTail(account?.bankAccountNo);
  const bankName = String(account?.bankName || '—');
  const accountType = String(account?.accountType || '—');
  const typeColor = bankAccountTypeColor(accountType);
  return (
    <span style={{
      display: 'flex', alignItems: 'center', gap: compact ? 4 : 6,
      width: '100%', minWidth: 0, padding: compact ? '1px 4px' : '4px 7px',
      borderRadius: 4, background: tint || 'transparent', whiteSpace: 'nowrap',
    }}>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: 600 }}>{name}</span>
      <span style={{ flex: 'none', color: '#8c8c8c', fontFamily: 'monospace' }}>尾号{tail || '—'}</span>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{bankName}</span>
      <Tag style={{
        marginRight: 0,
        flex: 'none',
        ...(typeColor ? { background: typeColor, color: '#fff', border: 'none', fontWeight: 500 } : {}),
      }}>
        {accountType}
      </Tag>
    </span>
  );
};

export function buildBankAccountOptions(
  accounts: any[],
  valueOf: (account: any, index: number) => string,
): any[] {
  const tints = buildBankAccountTintMap(accounts);
  return (Array.isArray(accounts) ? accounts : []).map((account, index) => {
    const tint = tints[String(account?.bankName || '').trim()] || '';
    return {
      // rc-select 的下拉项 React key 取 option.key ?? option.value（见 rc-select/utils/valueUtil getKey）。
      // 部分消费端 value 用的是账户名称，同户名多账户会撞 key，React 会重复或遗漏渲染节点，
      // 表现为过滤后弹层内容不更新，所以这里统一显式给一个唯一 key。
      key: bankAccountUniqueValue(account, index),
      value: valueOf(account, index),
      searchText: bankAccountSearchText(account),
      fullNo: bankAccountFullNo(account),
      label: <BankAccountOptionLabel account={account} tint={tint} />,
    };
  });
}
