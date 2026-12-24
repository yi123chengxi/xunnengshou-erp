import { resolveItemColorSpec } from '../billItemsExport';

describe('账单导出/回填商品简称', () => {
  it('忽略历史账单和商品档案中的自动占位名称', () => {
    const code = 'BN019-黄色-37';
    const master = new Map<string, any>([[code, {
      productCode: code,
      shortName: '',
      name: `产品-${code}`,
    }]]);
    expect(resolveItemColorSpec({
      productCode: code,
      shortName: `产品-${code}`,
      productName: `产品-${code}`,
    }, master).productName).toBe('');
  });

  it('真实商品简称仍正常返回', () => {
    const code = 'BN019-黄色-37';
    expect(resolveItemColorSpec({ productCode: code, shortName: '黄色皮料' }).productName)
      .toBe('黄色皮料');
  });
});
