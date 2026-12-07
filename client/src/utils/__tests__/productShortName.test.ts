import { productStoredShortName } from '../productShortName';

describe('商品简称主数据取值', () => {
  it('只读取 shortName，不用自动生成的 name 或商品编码回退', () => {
    expect(productStoredShortName({
      productCode: 'ZGSX-28100',
      shortName: '',
      name: '产品-ZGSX-28100',
    })).toBe('');
    expect(productStoredShortName({
      productCode: 'ZGSX-28100',
      name: '产品-ZGSX-28100',
    })).toBe('');
  });

  it('有简称时原样返回', () => {
    expect(productStoredShortName({ shortName: ' 白色-38 ', name: '自动名称' })).toBe('白色-38');
  });
});
