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
 * 关键约定：下拉里只展示「账号后4位（尾号）」，因此短数字查询必须只按尾号匹配。
 * 早期实现把完整账号也拼进 searchText，导致输入 1911 会命中账号中间段含 1911、
 * 但尾号是 8985 的账户——用户看到的结果与搜索词完全对不上。
 * 现在完整账号单独放 fullNo，仅当查询是 6 位以上纯数字（用户在搜整段账号）时才参与匹配。
 */
export const bankAccountSearchText = (account: any): string => {
  const name = String(account?.name || account?.shortName || '');
  const no = String(account?.bankAccountNo || '').replace(/\s+/g, '');
  return `${name} ${bankAccountTail(no)} ${account?.bankName || ''} ${account?.branchName || ''} ${account?.accountType || ''}`.toLowerCase();
};

/** 完整账号（去空格小写），供长数字查询精确匹配用 */
export const bankAccountFullNo = (account: any): string =>
  String(account?.bankAccountNo || '').replace(/\s+/g, '').toLowerCase();

export const filterBankAccountOption = (input: string, option: any): boolean => {
  const q = String(input ?? '').trim().toLowerCase();
  if (!q) return true;
  if (String(option?.searchText || '').includes(q)) return true;
  // 6 位以上纯数字才视为在搜完整账号；4 位数字一律按尾号（已由 searchText 处理）
  const digits = q.replace(/\s+/g, '');
  if (/^\d{6,}$/.test(digits)) return String(option?.fullNo || '').includes(digits);
  return false;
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
      value: valueOf(account, index),
      searchText: bankAccountSearchText(account),
      fullNo: bankAccountFullNo(account),
      label: <BankAccountOptionLabel account={account} tint={tint} />,
    };
  });
}
