import {
  emptyProductPrintPickFilters,
  filterProductPrintPicker,
} from '../productPrintPicker';

const products = [
  {
    productCode: 'F-001',
    styleCode: 'STYLE-A',
    shortName: '成品黑色',
    productType: '成品',
    supplierName: '甲供应商',
    color: '黑色',
    spec: '35',
  },
  {
    productCode: 'S-001',
    styleCode: 'SEMI-A',
    shortName: '半成品',
    productType: '半成品',
  },
  {
    productCode: 'R-001',
    styleCode: 'RAW-A',
    shortName: '原材料白色',
    productType: '原材料',
    supplier: '乙供应商',
    color: '白色',
    spec: 'A4',
  },
];

describe('productPrintPicker 商品选择页签和字段查询', () => {
  it('默认成品页签包含成品、半成品和历史无类型商品，不显示原材料', () => {
    const rows = filterProductPrintPicker(products, 'finished', emptyProductPrintPickFilters());
    expect(rows.map(row => row.productCode)).toEqual(['F-001', 'S-001']);
  });

  it('原材料页签只显示原材料', () => {
    const rows = filterProductPrintPicker(products, 'raw', emptyProductPrintPickFilters());
    expect(rows.map(row => row.productCode)).toEqual(['R-001']);
  });

  it('编码、款式、名称、供应商、颜色、规格分别独立过滤', () => {
    const filters = {
      ...emptyProductPrintPickFilters(),
      code: 'r-',
      style: 'raw',
      name: '白色',
      supplier: '乙供',
      color: '白',
      spec: 'a4',
    };
    expect(filterProductPrintPicker(products, 'raw', filters).map(row => row.productCode)).toEqual(['R-001']);
    expect(filterProductPrintPicker(products, 'raw', { ...filters, supplier: '甲供' })).toEqual([]);
  });
});

export {};
