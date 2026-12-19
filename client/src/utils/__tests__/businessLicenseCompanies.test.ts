import {
  extractBusinessLicenseCompanyNames,
  loadFreshBusinessLicenseCompanyNames,
} from '../businessLicenseCompanies';

describe('开票记录公司名称候选项', () => {
  it('从营业执照原始 JSON 提取公司名并去空、去重', () => {
    const raw = JSON.stringify([
      { companyName: ' 瑞安市甲鞋业有限公司 ' },
      { companyName: '' },
      { companyName: '瑞安市甲鞋业有限公司' },
      { companyName: '瑞安市乙贸易有限公司' },
      null,
    ]);
    expect(extractBusinessLicenseCompanyNames(raw)).toEqual([
      '瑞安市甲鞋业有限公司',
      '瑞安市乙贸易有限公司',
    ]);
  });

  it('异常或空数据返回空数组，不影响开票弹窗打开', () => {
    expect(extractBusinessLicenseCompanyNames(null)).toEqual([]);
    expect(extractBusinessLicenseCompanyNames('')).toEqual([]);
    expect(extractBusinessLicenseCompanyNames('{bad json')).toEqual([]);
    expect(extractBusinessLicenseCompanyNames({ companyName: 'not-array' })).toEqual([]);
  });

  it('从 IndexedDB 等新鲜数据集读取公司名，而不是依赖 localStorage 快照', async () => {
    const reader = jest.fn(async (key: string) => {
      expect(key).toBe('business_license_tenantA');
      return JSON.stringify([{ companyName: '瑞安市甲鞋业有限公司' }]);
    });
    expect(await loadFreshBusinessLicenseCompanyNames('tenantA', reader))
      .toEqual(['瑞安市甲鞋业有限公司']);
  });

  it('读者异常返回 null 供调用方保留旧候选项，归属账号为空则不读数据', async () => {
    const reader = jest.fn(async () => { throw new Error('IndexedDB unavailable'); });
    expect(await loadFreshBusinessLicenseCompanyNames('tenantA', reader)).toBeNull();
    const emptyReader = jest.fn(async () => null);
    expect(await loadFreshBusinessLicenseCompanyNames('', emptyReader)).toEqual([]);
    expect(emptyReader).not.toHaveBeenCalled();
  });
});
