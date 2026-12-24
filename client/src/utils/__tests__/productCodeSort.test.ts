import { compareProductCodeAsc, sortByProductCodeAsc } from '../productCodeSort';

describe('productCodeSort', () => {
  it('按商品编码自然升序排列，数字段不会被当成字符串比较', () => {
    const rows = [
      { key: 'a', productCode: '6910-白色-10' },
      { key: 'b', productCode: 'RAW-2' },
      { key: 'c', productCode: '6910-白色-2' },
      { key: 'd', productCode: '6911-黑色-1' },
    ];
    expect(sortByProductCodeAsc(rows).map(row => row.productCode)).toEqual([
      '6910-白色-2',
      '6910-白色-10',
      '6911-黑色-1',
      'RAW-2',
    ]);
  });

  it('空商品编码排在最后，不改变输入数组', () => {
    const rows = [
      { key: 'empty', productCode: '' },
      { key: 'b', productCode: 'B-1' },
      { key: 'a', productCode: 'A-1' },
    ];
    const sorted = sortByProductCodeAsc(rows);
    expect(sorted.map(row => row.key)).toEqual(['a', 'b', 'empty']);
    expect(rows.map(row => row.key)).toEqual(['empty', 'b', 'a']);
    expect(compareProductCodeAsc({ productCode: 'A-2' }, { productCode: 'A-10' })).toBeLessThan(0);
  });
});
