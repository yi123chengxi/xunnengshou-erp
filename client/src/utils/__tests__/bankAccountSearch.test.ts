/**
 * 银行账户下拉的检索口径与唯一键口径（其他应收/应付款等全站银行下拉共用）。
 *
 * 检索口径（用户明确要求）：只在 账户名称 + 账户简称 + 银行账号 三个字段内搜索，
 * 开户银行 / 支行 / 账户类型只用于展示，不参与匹配。
 * 唯一键口径：同一户名常有多个账户（户名完全相同、账号不同），下拉 value 必须唯一，
 * 否则 antd 按 value 反查选项会把选中项回显成另一个同名账户。
 */
import {
  buildBankAccountOptions,
  bankAccountSearchText,
  bankAccountFullNo,
  bankAccountTail,
  filterBankAccountOption,
  bankAccountUniqueValue,
  findBankAccountByKey,
  resolveBankAccountValue,
  bankAccountSelectionOf,
} from '../bankAccountDisplay';

const tail8985 = {
  key: 'bank-A',
  name: '瑞安市莱库鞋业有限公司',
  shortName: '莱库',
  bankAccountNo: '6228480191123458985',
  bankName: '浙江网商银行',
  accountType: '一般账户',
};
const tail1911 = {
  key: 'bank-B',
  name: '瑞安市将登鞋业有限公司',
  shortName: '将登',
  bankAccountNo: '1203280109100001911',
  bankName: '中国工商银行',
  branchName: '瑞安支行',
  accountType: '基本账户',
};
const accounts = [tail8985, tail1911];
const options = buildBankAccountOptions(accounts, bankAccountUniqueValue);

const hits = (input: string) =>
  options.filter(o => filterBankAccountOption(input, o)).map(o => o.value);

describe('银行账户下拉检索', () => {
  it('账户名称可检索', () => {
    expect(hits('莱库鞋业')).toEqual(['bank-A']);
  });

  it('账户简称可检索', () => {
    expect(hits('将登')).toEqual(['bank-B']);
  });

  it('银行账号可检索：尾号、中间段、完整账号都命中', () => {
    expect(hits('8985')).toEqual(['bank-A']);
    expect(hits('4801911234')).toEqual(['bank-A']);
    expect(hits('6228480191123458985')).toEqual(['bank-A']);
    expect(hits('0109100001911')).toEqual(['bank-B']);
    // 账号中间段同时落在两个账户上时，两个都列出（由用户按尾号辨别）
    expect(hits('1911')).toEqual(['bank-A', 'bank-B']);
  });

  it('开户银行 / 支行 / 账户类型不参与检索', () => {
    expect(hits('网商')).toEqual([]);
    expect(hits('工商银行')).toEqual([]);
    expect(hits('瑞安支行')).toEqual([]);
    expect(hits('基本账户')).toEqual([]);
  });

  it('空输入不过滤；检索文本含完整账号，尾号取自账号后 4 位', () => {
    expect(hits('')).toHaveLength(2);
    expect(bankAccountSearchText(tail8985)).toContain('6228480191123458985');
    expect(bankAccountFullNo(tail8985)).toBe('6228480191123458985');
    expect(bankAccountTail(tail8985.bankAccountNo)).toBe('8985');
  });

  it('账号里的空格不影响检索', () => {
    const spaced = { key: 'bank-C', name: '甲公司', bankAccountNo: '6228 4801 9112 3458 985' };
    const opt = buildBankAccountOptions([spaced], bankAccountUniqueValue)[0];
    expect(filterBankAccountOption('6228480191123458985', opt)).toBe(true);
    expect(filterBankAccountOption('3458', opt)).toBe(true);
  });
});

describe('银行账户下拉唯一键', () => {
  // 实测场景：同一公司名下既有温州银行结算卡，又有支付宝账户，户名完全相同
  const sameName = '瑞安市初途贸易有限公司';
  const wenzhou = {
    key: 'ba-wz',
    name: sameName,
    bankAccountNo: '22404000058409',
    bankName: '温州银行',
    accountType: '一般账户',
  };
  const alipay = {
    key: 'ba-ali',
    name: sameName,
    bankAccountNo: 'yichengxi@nuolaide.com',
    bankName: '支付宝',
    accountType: '支付宝',
  };
  const both = [wenzhou, alipay];
  const bothOptions = buildBankAccountOptions(both, bankAccountUniqueValue);

  it('同名账户的下拉值互不相同', () => {
    const values = bothOptions.map(o => o.value);
    expect(values).toEqual(['ba-wz', 'ba-ali']);
    expect(new Set(values).size).toBe(2);
  });

  it('缺 key/id 时回退列表下标，仍保证唯一', () => {
    const list = [{ name: sameName, bankAccountNo: '1' }, { name: sameName, bankAccountNo: '2' }];
    expect(buildBankAccountOptions(list, bankAccountUniqueValue).map(o => o.value))
      .toEqual(['bank-account-0', 'bank-account-1']);
  });

  it('按唯一键定位账户对象', () => {
    expect(findBankAccountByKey(both, 'ba-ali')).toBe(alipay);
    expect(findBankAccountByKey(both, '')).toBeNull();
    expect(findBankAccountByKey(both, 'ba-none')).toBeNull();
  });

  it('旧数据存的是账户名称时仍可回显（取第一条同名）', () => {
    expect(resolveBankAccountValue(both, sameName)).toBe('ba-wz');
    expect(resolveBankAccountValue(both, 'ba-ali')).toBe('ba-ali');
    expect(resolveBankAccountValue(both, '不存在的账户')).toBe('');
    expect(resolveBankAccountValue(both, '')).toBe('');
  });

  it('落库拆分：唯一键解出正确户名，账户被删后唯一键值清空名称', () => {
    expect(bankAccountSelectionOf(both, 'ba-ali')).toEqual({ key: 'ba-ali', name: sameName });
    expect(bankAccountSelectionOf(both, sameName)).toEqual({ key: 'ba-wz', name: sameName });
    expect(bankAccountSelectionOf(both, 'bank-account-7')).toEqual({ key: '', name: '' });
    expect(bankAccountSelectionOf(both, '')).toEqual({ key: '', name: '' });
  });
});
