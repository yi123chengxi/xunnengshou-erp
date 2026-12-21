export interface DailyBookkeepingBankFilterTarget {
  names: string[];
  banks: string[];
}

const lower = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const unique = (values: string[]): string[] => Array.from(new Set(values.filter(Boolean)));

/** 银行账户 → 日常记账历史记录可回退匹配的户名/开户行文本。 */
export const buildDailyBookkeepingBankFilterTarget = (bank: any): DailyBookkeepingBankFilterTarget => {
  const bankName = lower(bank?.bankName);
  const branch = lower(bank?.branchName);
  return {
    names: unique([lower(bank?.name), lower(bank?.shortName)]),
    banks: unique([
      bankName,
      bankName && branch ? `${bankName}(${branch})` : '',
      bankName && branch ? `${bankName} ${branch}` : '',
      branch,
    ]),
  };
};

/**
 * 日常记账收款/付款银行筛选命中判定。
 *
 * - 新记录带账户唯一键时只认唯一键，禁止再按户名或开户行回退；
 *   否则同名户或同一家银行的不同账户都会被错误搜出来。
 * - 历史记录没有唯一键时，才按“户名 + 开户行”共同匹配。
 */
export const matchesDailyBookkeepingBankFilter = (params: {
  selectedValue: string;
  accountKey?: string;
  accountName?: string;
  recordBank?: string;
  target?: DailyBookkeepingBankFilterTarget;
}): boolean => {
  const selectedValue = String(params.selectedValue || '').trim();
  if (!selectedValue) return true;

  const accountKey = String(params.accountKey || '').trim();
  if (accountKey) return accountKey === selectedValue;

  const name = lower(params.accountName);
  const bank = lower(params.recordBank);
  const target = params.target;
  if (!target) return `${name} ${bank}`.includes(selectedValue.toLowerCase());
  if (!name || !target.names.includes(name)) return false;
  if (bank && target.banks.length > 0 && !target.banks.includes(bank)) return false;
  return true;
};
