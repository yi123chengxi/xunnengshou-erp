import { calculateAverageUnitPrice } from '../invoiceRecordCalc';

describe('invoiceRecordCalc', () => {
  it('按金额除以数量计算平均单价并保留两位小数', () => {
    expect(calculateAverageUnitPrice(1000, 4)).toBe(250);
    expect(calculateAverageUnitPrice(100, 3)).toBe(33.33);
    expect(calculateAverageUnitPrice(841704.88, 23098)).toBe(36.44);
  });

  it('数量为空、0 或负数时返回 0', () => {
    expect(calculateAverageUnitPrice(100, 0)).toBe(0);
    expect(calculateAverageUnitPrice(100, null)).toBe(0);
    expect(calculateAverageUnitPrice(100, -2)).toBe(0);
  });
});
