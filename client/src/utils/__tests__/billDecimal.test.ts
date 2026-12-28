import {
  calculateBillLineAmount,
  formatBillDecimal,
  formatBillDecimalGrouped,
  formatBillDecimalInput,
  normalizeBillUnitPrice,
  parseBillDecimalInput,
  roundBillDecimal,
  sumBillAmounts,
} from '../billDecimal';

describe('账单单价/金额四位小数规则', () => {
  it('默认显示两位小数，存在第3/4位有效小数时保留', () => {
    expect(formatBillDecimal(0)).toBe('0.00');
    expect(formatBillDecimal(12)).toBe('12.00');
    expect(formatBillDecimal(12.3)).toBe('12.30');
    expect(formatBillDecimal(12.345)).toBe('12.345');
    expect(formatBillDecimal(12.3456)).toBe('12.3456');
    expect(formatBillDecimal(-12.345)).toBe('-12.345');
    expect(formatBillDecimalGrouped(12345.6789)).toBe('12,345.6789');
    expect(formatBillDecimalGrouped(12345)).toBe('12,345.00');
  });

  it('超过四位小数按四位四舍五入，金额按单价×数量保留四位', () => {
    expect(roundBillDecimal(12.34567)).toBe(12.3457);
    expect(normalizeBillUnitPrice(-1)).toBe(0);
    expect(normalizeBillUnitPrice(12.34567)).toBe(12.3457);
    expect(calculateBillLineAmount(3, 12.3456)).toBe(37.0368);
    expect(formatBillDecimal(calculateBillLineAmount(2.5, 12.3456))).toBe('30.864');
    expect(formatBillDecimal(sumBillAmounts([12.345, 1.2345]))).toBe('13.5795');
  });

  it('单价归一含非负钳制与非法值回退（调用点无需再写 Math.max）', () => {
    expect(normalizeBillUnitPrice(-1)).toBe(0);
    expect(normalizeBillUnitPrice(-0.00004)).toBe(0);
    expect(normalizeBillUnitPrice('abc')).toBe(0);
    expect(normalizeBillUnitPrice(null)).toBe(0);
    expect(normalizeBillUnitPrice(undefined)).toBe(0);
    expect(normalizeBillUnitPrice('12.34567')).toBe(12.3457);
    expect(calculateBillLineAmount('2', 'x')).toBe(0);
    expect(calculateBillLineAmount(-1, 5)).toBe(-5);
  });

  it('输入过程保留小数点中间态并限制最多四位小数，失焦后按规则回显', () => {
    expect(formatBillDecimalInput('12.', { userTyping: true, input: '12.' })).toBe('12.');
    expect(formatBillDecimalInput('12.34567', { userTyping: true, input: '12.34567' })).toBe('12.3456');
    expect(formatBillDecimalInput(12.345, { userTyping: false, input: '12.345' })).toBe('12.345');
    expect(parseBillDecimalInput('￥12.34567')).toBe('12.3456');
    expect(parseBillDecimalInput('12.')).toBe('12.');
    expect(parseBillDecimalInput('abc')).toBe('');
  });
});
