import { enrichBomRowFromProduct, findProductForBomRow, formatExpandedBomItem, moveOrderedItem } from '../bomProductEnrichment';

describe('物料清单行按最新商品档案补齐', () => {
  const products = [
    { key: 'p-raw', productCode: 'RAW809285', styleCode: '款式A-809285', shortName: '60支纯棉面料', unit: '米', supplierName: '供应商甲' },
  ];

  it('RAW 商品编码能匹配并补齐款式编码、简称和单位', () => {
    const result = enrichBomRowFromProduct({
      key: 'p-raw', code: 'RAW809285', productCode: 'RAW809285',
      styleCode: '', shortName: '新记录', unit: '',
    }, products);
    expect(findProductForBomRow(products, result)).toBe(products[0]);
    expect(result).toMatchObject({
      styleCode: '款式A-809285',
      shortName: '60支纯棉面料',
      unit: '米',
      supplierName: '供应商甲',
    });
  });

  it('档案未维护款式编码时保留采购申请单历史快照', () => {
    const result = enrichBomRowFromProduct(
      { code: 'RAW809285', styleCode: '历史款式', shortName: '历史简称', unit: '' },
      [{ productCode: 'RAW809285', styleCode: '', unit: '米' }],
    );
    expect(result.styleCode).toBe('历史款式');
    expect(result.shortName).toBe('历史简称');
    expect(result.unit).toBe('米');
  });

  it('打印字段上移、下移保持其余顺序稳定', () => {
    const fields = ['款式编码', '商品简称', '商品编码', '单位'];
    expect(moveOrderedItem(fields, 2, 'up')).toEqual(['款式编码', '商品编码', '商品简称', '单位']);
    expect(moveOrderedItem(fields, 1, 'down')).toEqual(['款式编码', '商品编码', '商品简称', '单位']);
    expect(moveOrderedItem(fields, 0, 'up')).toEqual(fields);
    expect(moveOrderedItem(fields, 3, 'down')).toEqual(fields);
  });

  it('新品研发展开行：款式编码优先，否则商品简称，第二段为商品编码', () => {
    expect(formatExpandedBomItem(
      { key: 'p-raw', code: 'RAW809285', shortName: '新记录' },
      products,
      '原材料',
    )).toEqual({ primary: '款式A-809285', code: 'RAW809285' });
    expect(formatExpandedBomItem(
      { key: 'raw-2', code: 'RAW999', shortName: '新记录' },
      [{ key: 'raw-2', productCode: 'RAW999', styleCode: '', shortName: '进口牛皮' }],
      '原材料',
    )).toEqual({ primary: '进口牛皮', code: 'RAW999' });
  });
});
