import {
  hasBillItemData,
  isReturnBill,
  normalizeEditableBillQuantity,
  normalizeReturnQuantity,
} from '../billReturnEdit';

describe('billReturnEdit 退货账单编辑口径', () => {
  it('按单据类型、账单来源、退货单号或 RT- 前缀识别退货单', () => {
    expect(isReturnBill({ docType: 'return' })).toBe(true);
    expect(isReturnBill({ billSource: '退货登记' })).toBe(true);
    expect(isReturnBill({ returnNo: 'RT-20261215-001' })).toBe(true);
    expect(isReturnBill({ outboundNo: 'RT-20261215-001' })).toBe(true);
    expect(isReturnBill({ id: 'RT-20261215-001' })).toBe(true);
    expect(isReturnBill({ key: 'bill-RT-20261215-001' })).toBe(true);
  });

  it('普通账单与空记录不会被误判为退货单', () => {
    expect(isReturnBill({ outboundNo: 'CK-20261215-001', billSource: '手工新增' })).toBe(false);
    expect(isReturnBill({ outboundNo: 'RTX-001' })).toBe(false);
    expect(isReturnBill(null)).toBe(false);
    expect(isReturnBill(undefined)).toBe(false);
  });

  it('退货数量输入负数保持负数，输入正数按新建退货规则转为负数', () => {
    expect(normalizeReturnQuantity(-5000)).toBe(-5000);
    expect(normalizeReturnQuantity('-5000')).toBe(-5000);
    expect(normalizeReturnQuantity(5000)).toBe(-5000);
    expect(normalizeReturnQuantity(-0.5)).toBe(-0.5);
  });

  it('退货数量为空、非法或为 0 时归零', () => {
    expect(normalizeReturnQuantity(0)).toBe(0);
    expect(normalizeReturnQuantity(-0)).toBe(0);
    expect(normalizeReturnQuantity('')).toBe(0);
    expect(normalizeReturnQuantity(null)).toBe(0);
    expect(normalizeReturnQuantity(undefined)).toBe(0);
    expect(normalizeReturnQuantity('abc')).toBe(0);
  });

  it('普通账单的数量转换不受退货负数规则影响', () => {
    expect(normalizeEditableBillQuantity(25, false)).toBe(25);
    expect(normalizeEditableBillQuantity('25', false)).toBe(25);
    expect(normalizeEditableBillQuantity(null, false)).toBe(0);
    expect(normalizeEditableBillQuantity(25, true)).toBe(-25);
    expect(normalizeEditableBillQuantity(-25, true)).toBe(-25);
  });

  it('负数量退货明细属于有效行，不会被过滤掉', () => {
    expect(hasBillItemData({ quantity: -5000, unitPrice: 0 })).toBe(true);
    expect(hasBillItemData({ quantity: 0, unitPrice: 0, styleCode: '', productCode: '' })).toBe(false);
    expect(hasBillItemData({ productCode: 'RAW809285' })).toBe(true);
  });
});
