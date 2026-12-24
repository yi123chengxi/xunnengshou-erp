export interface BusinessLicenseCopyRecord {
  companyName?: string;
  taxpayerCode?: string;
  legalPerson?: string;
  registeredAddress?: string;
}

export interface BusinessLicenseBankAccount {
  name?: string;
  bankName?: string;
  bankAccountNo?: string;
  accountType?: string;
}

const text = (value: unknown): string => String(value ?? '').trim();

/** 银行账号脱敏：保留前4位和后4位，中间以 **** 代替。 */
export function maskBusinessLicenseBankAccount(value: unknown): string {
  const raw = String(value ?? '').replace(/\s/g, '');
  if (!raw) return '';
  if (raw.length <= 6) return `${raw.slice(0, 2)}****`;
  return `${raw.slice(0, 4)} **** ${raw.slice(-4)}`;
}

/**
 * 营业执照引用的银行账户：
 * 账户名称必须与公司名称一致，且账户类型必须为「基本账户」。
 * 同公司存在多个基本账户时按银行账户列表顺序取第一条。
 */
export function buildBasicBankAccountMap(accounts: BusinessLicenseBankAccount[]): Map<string, BusinessLicenseBankAccount> {
  const map = new Map<string, BusinessLicenseBankAccount>();
  (Array.isArray(accounts) ? accounts : []).forEach(account => {
    const companyName = text(account?.name);
    if (!companyName || text(account?.accountType) !== '基本账户' || map.has(companyName)) return;
    map.set(companyName, account);
  });
  return map;
}

export function findCompanyBasicBankAccount(
  accounts: BusinessLicenseBankAccount[],
  companyName: unknown,
): BusinessLicenseBankAccount | null {
  const name = text(companyName);
  if (!name) return null;
  return buildBasicBankAccountMap(accounts).get(name) || null;
}

export function buildBusinessLicenseCopyText(
  record: BusinessLicenseCopyRecord,
  account?: BusinessLicenseBankAccount | null,
  options: { maskBankAccount?: boolean } = {},
): string {
  const rawAccountNo = text(account?.bankAccountNo);
  const bankAccountNo = options.maskBankAccount
    ? maskBusinessLicenseBankAccount(rawAccountNo)
    : rawAccountNo;
  return [
    `公司名称：${text(record?.companyName)}`,
    `纳税人识别码：${text(record?.taxpayerCode)}`,
    `开户银行：${text(account?.bankName)}`,
    `银行账号：${bankAccountNo}`,
    `法人代表：${text(record?.legalPerson)}`,
    `注册地址：${text(record?.registeredAddress)}`,
  ].join('\n');
}
