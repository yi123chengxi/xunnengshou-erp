/**
 * 银行账户下拉检索匹配口径（其他应收/应付款等全站银行下拉共用）：
 * 下拉只展示「尾号后4位」，因此短数字查询必须只按尾号命中，
 * 不允许命中账号中间段（历史缺陷：搜 1911 返回尾号 8985 的账户）。
 */
import {
  buildBankAccountOptions,
  bankAccountSearchText,
  bankAccountFullNo,
  filterBankAccountOption,
} from '../bankAccountDisplay';

const tail8985 = {
  key: 'bank-A',
  name: '瑞安市莱库鞋业有限公司',
  bankAccountNo: '6228480191123458985',
  bankName: '浙江网商银行',
  accountType: '一般账户',
};
const tail1911 = {
  key: 'bank-B',
  name: '瑞安市将登鞋业有限公司',
  bankAccountNo: '1203280109100001911',
  bankName: '中国工商银行',
  branchName: '瑞安支行',
  accountType: '基本账户',
};
const accounts = [tail8985, tail1911];
const options = buildBankAccountOptions(accounts, a => String(a.key || ''));

const hits = (input: string) =>
  options.filter(o => filterBankAccountOption(input, o)).map(o => o.value);

describe('银行账户下拉检索', () => {
  it('短数字只按尾号命中，不命中账号中间段', () => {
    expect(hits('1911')).toEqual(['bank-B']);
  });

  it('尾号 8985 可被搜到', () => {
    expect(hits('8985')).toEqual(['bank-A']);
  });

  it('户名 / 开户银行 / 支行 / 账户类型仍可检索', () => {
    expect(hits('莱库')).toEqual(['bank-A']);
    expect(hits('网商')).toEqual(['bank-A']);
    expect(hits('瑞安支行')).toEqual(['bank-B']);
    expect(hits('基本账户')).toEqual(['bank-B']);
  });

  it('6 位以上纯数字按完整账号匹配', () => {
    expect(hits('4801911234')).toEqual(['bank-A']);
    expect(hits('0109100001911')).toEqual(['bank-B']);
  });

  it('空输入不过滤；检索文本不再包含完整账号', () => {
    expect(hits('')).toHaveLength(2);
    expect(bankAccountSearchText(tail8985)).not.toContain('6228480191123458985');
    expect(bankAccountSearchText(tail8985)).toContain('8985');
    expect(bankAccountFullNo(tail8985)).toBe('6228480191123458985');
  });
});
