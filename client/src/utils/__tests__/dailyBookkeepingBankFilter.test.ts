import {
  buildDailyBookkeepingBankFilterTarget,
  matchesDailyBookkeepingBankFilter,
} from '../dailyBookkeepingBankFilter';

const ICBC_A = {
  key: 'bank-a',
  name: '瑞安市路风鞋业有限公司',
  bankName: '中国工商银行',
  branchName: '瑞安支行',
};
const ICBC_B = {
  key: 'bank-b',
  name: '瑞安市路风鞋业有限公司',
  bankName: '中国工商银行',
  branchName: '温州支行',
};
const OTHER_BANK = {
  key: 'bank-c',
  name: '瑞安市路风鞋业有限公司',
  bankName: '浙江泰隆商业银行',
};

describe('日常记账收款/付款银行筛选', () => {
  it('带账户唯一键的记录只按唯一键命中，不会因同名或同银行被误搜出', () => {
    expect(matchesDailyBookkeepingBankFilter({
      selectedValue: 'bank-a',
      accountKey: 'bank-a',
      accountName: ICBC_A.name,
      recordBank: ICBC_A.bankName,
      target: buildDailyBookkeepingBankFilterTarget(ICBC_A),
    })).toBe(true);
    expect(matchesDailyBookkeepingBankFilter({
      selectedValue: 'bank-a',
      accountKey: 'bank-b',
      accountName: ICBC_B.name,
      recordBank: ICBC_B.bankName,
      target: buildDailyBookkeepingBankFilterTarget(ICBC_A),
    })).toBe(false);
    expect(matchesDailyBookkeepingBankFilter({
      selectedValue: 'bank-a',
      accountKey: 'bank-c',
      accountName: OTHER_BANK.name,
      recordBank: OTHER_BANK.bankName,
      target: buildDailyBookkeepingBankFilterTarget(ICBC_A),
    })).toBe(false);
  });

  it('历史记录无唯一键时必须同时匹配户名和开户行', () => {
    expect(matchesDailyBookkeepingBankFilter({
      selectedValue: 'bank-a',
      accountName: ICBC_A.name,
      recordBank: ICBC_A.bankName,
      target: buildDailyBookkeepingBankFilterTarget(ICBC_A),
    })).toBe(true);
    expect(matchesDailyBookkeepingBankFilter({
      selectedValue: 'bank-a',
      accountName: ICBC_A.name,
      recordBank: '浙江泰隆商业银行',
      target: buildDailyBookkeepingBankFilterTarget(ICBC_A),
    })).toBe(false);
    expect(matchesDailyBookkeepingBankFilter({
      selectedValue: 'bank-a',
      accountName: '其他公司',
      recordBank: ICBC_A.bankName,
      target: buildDailyBookkeepingBankFilterTarget(ICBC_A),
    })).toBe(false);
  });

  it('未选择银行条件时全部通过', () => {
    expect(matchesDailyBookkeepingBankFilter({ selectedValue: '' })).toBe(true);
  });
});
