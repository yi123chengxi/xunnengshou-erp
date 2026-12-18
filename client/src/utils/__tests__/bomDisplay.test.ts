import { formatBomAmount, formatBomQty, joinBomLabels } from '../bomDisplay';

describe('bomDisplay 物料明细显示口径', () => {
  it('整数数量保持原样，不把 1 显示成 1.000000', () => {
    expect(formatBomQty(1)).toBe('1');
    expect(formatBomQty('3')).toBe('3');
    expect(formatBomQty(12)).toBe('12');
  });

  it('非整数数量默认显示小数点后 6 位', () => {
    expect(formatBomQty(0.008696552173913044)).toBe('0.008697');
    expect(formatBomQty(0.03333333333333333)).toBe('0.033333');
    expect(formatBomQty(0.5)).toBe('0.500000');
  });

  it('数量缺失或为 0 时与乘数口径一致按 1 显示', () => {
    expect(formatBomQty(undefined)).toBe('1');
    expect(formatBomQty('')).toBe('1');
    expect(formatBomQty(0)).toBe('1');
    expect(formatBomQty('abc')).toBe('1');
  });

  it('物料明细名称为款式编码 + 商品编码', () => {
    expect(joinBomLabels(['1758', '1758-白灰-34'])).toBe('1758 / 1758-白灰-34');
  });

  it('部分字段缺失时只拼已有的一项，保持配置顺序', () => {
    expect(joinBomLabels(['', 'RAW756512'])).toBe('RAW756512');
    expect(joinBomLabels(['1758', undefined])).toBe('1758');
    expect(joinBomLabels(['1758', '白灰', '1758-白灰-34'])).toBe('1758 / 白灰 / 1758-白灰-34');
  });

  it('款式编码与商品编码相同时不重复显示', () => {
    expect(joinBomLabels(['58232', '58232'])).toBe('58232');
  });

  it('全部缺失时回退到调用方名称，仍为空则显示占位', () => {
    expect(joinBomLabels(['', ''], '小眼片')).toBe('小眼片');
    expect(joinBomLabels([null, undefined], '  ')).toBe('—');
    expect(joinBomLabels([])).toBe('—');
  });

  it('汇总金额固定两位小数且非数值归零', () => {
    expect(formatBomAmount(3.456)).toBe('3.46');
    expect(formatBomAmount(0)).toBe('0.00');
    expect(formatBomAmount(undefined)).toBe('0.00');
  });
});
