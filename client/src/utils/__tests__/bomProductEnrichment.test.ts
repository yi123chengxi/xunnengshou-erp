import {
  enrichBomRowFromProduct,
  findProductForBomRow,
  formatExpandedBomItem,
  moveOrderedItem,
  resolveExpandedBomProductFields,
} from '../bomProductEnrichment';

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

  it('展开行六个商品资料字段优先使用商品列表最新值回填', () => {
    const result = resolveExpandedBomProductFields({
      key: 'p-raw',
      code: 'RAW-OLD',
      styleCode: '旧款式',
      shortName: '新记录',
      color: '旧颜色',
      spec: '旧规格',
      unit: '旧单位',
    }, [{
      key: 'p-raw',
      styleCode: 'W1758',
      shortName: '60支纯棉面料',
      productCode: 'RAW809285',
      color: '黑色',
      spec: '35',
      unit: '米',
    }]);
    expect(result.map(field => [field.key, field.value])).toEqual([
      ['styleCode', 'W1758'],
      ['shortName', '60支纯棉面料'],
      ['productCode', 'RAW809285'],
      ['color', '黑色'],
      ['spec', '35'],
      ['unit', '米'],
    ]);
  });

  it('展开行字段按配置隐藏并保持自定义顺序', () => {
    const result = resolveExpandedBomProductFields(
      { key: 'p-raw', code: 'RAW809285' },
      [{ key: 'p-raw', productCode: 'RAW809285', styleCode: 'W1758', shortName: '面料', color: '白色', spec: '36', unit: '米' }],
      {
        order: ['unit', 'productCode', 'styleCode', 'shortName', 'color', 'spec'],
        hidden: new Set(['spec', 'shortName']),
      },
    );
    expect(result.map(field => field.key)).toEqual(['unit', 'productCode', 'styleCode', 'color']);
    expect(result.map(field => field.label)).toEqual(['单位', '商品编码', '款式编码', '颜色']);
  });

  it('商品列表找不到对应商品时展开行回退 BOM 快照，且不显示新记录占位', () => {
    const result = resolveExpandedBomProductFields({
      key: 'missing',
      code: 'RAW777',
      styleCode: '历史款式',
      shortName: '新记录',
      color: '红色',
      spec: '38',
      unit: '双',
    }, []);
    expect(result).toEqual([
      { key: 'styleCode', label: '款式编码', value: '历史款式' },
      { key: 'shortName', label: '商品简称', value: '' },
      { key: 'productCode', label: '商品编码', value: 'RAW777' },
      { key: 'color', label: '颜色', value: '红色' },
      { key: 'spec', label: '规格', value: '38' },
      { key: 'unit', label: '单位', value: '双' },
    ]);
  });

  it('导入自动生成的 产品-商品编码 不能当成 BOM 商品简称', () => {
    const result = resolveExpandedBomProductFields(
      { key: 'p-import', code: 'BN019-黄色-37', shortName: '产品-BN019-黄色-37' },
      [{ key: 'p-import', productCode: 'BN019-黄色-37', name: '产品-BN019-黄色-37', shortName: '' }],
    );
    expect(result.find(field => field.key === 'shortName')?.value).toBe('');
  });
});
