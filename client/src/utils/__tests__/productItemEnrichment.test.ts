import { buildProductMasterIndex, resolveProductItemMeta } from '../productItemEnrichment';

describe('productItemEnrichment.resolveProductItemMeta', () => {
  it('优先按商品主数据回填真实款式编码和商品名称', () => {
    const index = buildProductMasterIndex([
      {
        productCode: 'ZGSX-28721-卡黑-35',
        styleCode: 'ZGSX-28721',
        name: '',
        shortName: '半拖',
        color: '卡黑',
        spec: '35',
        unit: '件',
      },
    ]);
    const meta = resolveProductItemMeta({
      productCode: 'ZGSX-28721-卡黑-35',
      styleCode: 'ZGSX',
      productName: 'ZGSX-28721-卡黑-35',
    }, index);
    expect(meta.styleCode).toBe('ZGSX-28721');
    expect(meta.productName).toBe('半拖');
    expect(meta.color).toBe('卡黑');
    expect(meta.spec).toBe('35');
  });

  it('商品名称缺失时留空，不拿商品编码当名称', () => {
    const meta = resolveProductItemMeta({
      productCode: 'UNKNOWN-01',
      itemName: 'UNKNOWN-01',
      productName: 'UNKNOWN-01',
    });
    expect(meta.productName).toBe('');
  });

  it('导入占位名称和历史假简称不会被当作商品简称回填', () => {
    const index = buildProductMasterIndex([{
      productCode: 'BN019-黄色-37',
      name: '产品-BN019-黄色-37',
      shortName: '',
    }]);
    expect(resolveProductItemMeta({
      productCode: 'BN019-黄色-37',
      shortName: '产品-BN019-黄色-37',
      productName: '产品-BN019-黄色-37',
    }, index).productName).toBe('');
  });

  it('基础商品编码没有独立商品记录时，可从款式候选推断完整款式编码', () => {
    const index = buildProductMasterIndex([
      { productCode: 'ZGSX-28721-卡黑-35', styleCode: 'ZGSX-28721', shortName: '半拖' },
    ]);
    expect(resolveProductItemMeta({ productCode: 'ZGSX-28721', styleCode: 'ZGSX' }, index).styleCode)
      .toBe('ZGSX-28721');
    expect(resolveProductItemMeta({ productCode: 'DZGSX-28721' }).styleCode)
      .toBe('DZGSX-28721');
  });
});
