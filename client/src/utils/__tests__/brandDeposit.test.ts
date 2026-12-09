import {
  brandDepositRule,
  brandDepositMeetsRequirement,
  parseBrandDeposit,
  requiredBrandDeposit,
} from '../brandAuth';

describe('自有品牌台账保证金门槛', () => {
  const brands = [
    { brandName: 'LYKU', deposit: '1000' },
    { brandName: ' lyku ', deposit: '1200' },
    { brandName: '无需保证金品牌', deposit: '0' },
  ];

  it('按品牌匹配门槛，同名多条取最高值，忽略大小写和空格', () => {
    expect(requiredBrandDeposit('LyKu', brands)).toBe(1200);
    expect(requiredBrandDeposit('无该品牌', brands)).toBe(0);
  });

  it('台账保证金为 0 或未配置时不限制', () => {
    expect(brandDepositMeetsRequirement(0, 0)).toBe(true);
    expect(brandDepositMeetsRequirement(100, 0)).toBe(true);
    expect(brandDepositMeetsRequirement(100, undefined)).toBe(true);
  });

  it('区分“台账明确填 0”与“旧数据未配置保证金”', () => {
    expect(brandDepositRule('无需保证金品牌', brands)).toEqual({ matched: true, required: 0 });
    expect(brandDepositRule('旧品牌未配置', brands)).toEqual({ matched: false, required: 0 });
  });

  it('确认金额等于或大于台账金额可以生成，小于则不能生成', () => {
    expect(brandDepositMeetsRequirement(1200, 1200)).toBe(true);
    expect(brandDepositMeetsRequirement(1500, 1200)).toBe(true);
    expect(brandDepositMeetsRequirement(1199.99, 1200)).toBe(false);
  });

  it('金额字符串支持千分位、货币符号和空格', () => {
    expect(parseBrandDeposit(' ¥1,200.50 ')).toBe(1200.5);
    expect(parseBrandDeposit('')).toBe(0);
  });
});

