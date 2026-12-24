import {
  buildBasicBankAccountMap,
  buildBusinessLicenseCopyText,
  findCompanyBasicBankAccount,
  maskBusinessLicenseBankAccount,
} from '../businessLicenseBank';

describe('营业执照银行信息引用', () => {
  const accounts = [
    { key: '1', name: '甲公司', bankName: '中国工商银行', bankAccountNo: '1111222233334444', accountType: '一般账户' },
    { key: '2', name: '甲公司', bankName: '中国建设银行', bankAccountNo: '5555666677778888', accountType: '基本账户' },
    { key: '3', name: '乙公司', bankName: '中国银行', bankAccountNo: '9999000011112222', accountType: '基本账户' },
  ];

  it('只匹配账户名称与公司名称一致且账户类型为基本账户的记录', () => {
    const result = findCompanyBasicBankAccount(accounts, '甲公司');
    expect(result?.bankName).toBe('中国建设银行');
    expect(result?.bankAccountNo).toBe('5555666677778888');
    expect(findCompanyBasicBankAccount(accounts, '甲公司 ')).toMatchObject({ key: '2' });
    expect(findCompanyBasicBankAccount(accounts, '不存在公司')).toBeNull();
  });

  it('同公司多个基本账户时按列表顺序取第一条', () => {
    const map = buildBasicBankAccountMap([
      { name: '甲公司', bankName: '第一家', accountType: '基本账户' },
      { name: '甲公司', bankName: '第二家', accountType: '基本账户' },
    ]);
    expect(map.get('甲公司')?.bankName).toBe('第一家');
  });

  it('按指定顺序生成营业执照复制文本', () => {
    const content = buildBusinessLicenseCopyText({
      companyName: '甲公司',
      taxpayerCode: '91330381TEST',
      legalPerson: '张三',
      registeredAddress: '浙江省温州市',
    }, findCompanyBasicBankAccount(accounts, '甲公司'));
    expect(content).toBe([
      '公司名称：甲公司',
      '纳税人识别码：91330381TEST',
      '开户银行：中国建设银行',
      '银行账号：5555666677778888',
      '法人代表：张三',
      '注册地址：浙江省温州市',
    ].join('\n'));
  });

  it('银行账号默认保留前4后4，非管理员复制时也使用脱敏账号', () => {
    const account = findCompanyBasicBankAccount(accounts, '甲公司');
    expect(maskBusinessLicenseBankAccount('5555 6666 7777 8888')).toBe('5555 **** 8888');
    expect(buildBusinessLicenseCopyText({
      companyName: '甲公司',
      taxpayerCode: '91330381TEST',
      legalPerson: '张三',
      registeredAddress: '浙江省温州市',
    }, account, { maskBankAccount: true })).toContain('银行账号：5555 **** 8888');
  });
});
