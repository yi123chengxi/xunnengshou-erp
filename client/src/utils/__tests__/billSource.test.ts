import { BILL_SOURCE_BY_PURCHASER, BILL_SOURCE_BY_SUPPLIER, resolveBillSource } from '../billSource';

describe('账单来源展示口径', () => {
  it('对账结果为按采方入账时，历史空来源或原来源统一显示按采方入账', () => {
    expect(resolveBillSource({ reconResult: BILL_SOURCE_BY_PURCHASER, billSource: '' })).toBe(BILL_SOURCE_BY_PURCHASER);
    expect(resolveBillSource({ reconResult: BILL_SOURCE_BY_PURCHASER, billSource: '手工新增' })).toBe(BILL_SOURCE_BY_PURCHASER);
    expect(resolveBillSource({ reconResult: BILL_SOURCE_BY_PURCHASER, billSource: '订单' })).toBe(BILL_SOURCE_BY_PURCHASER);
  });

  it('其他对账状态保持原账单来源', () => {
    expect(resolveBillSource({ reconResult: '对账完成', billSource: '订单' })).toBe('订单');
    expect(resolveBillSource({ reconResult: '待对账', billSource: '手工新增' })).toBe('手工新增');
    expect(resolveBillSource({ reconResult: '按采方入账', billSource: '退货登记' })).toBe(BILL_SOURCE_BY_PURCHASER);
    expect(resolveBillSource({})).toBe('');
  });

  it('采购账单对账结果为按供方入账时，历史空来源或原来源统一显示按供方入账', () => {
    expect(resolveBillSource({ reconcileResult: BILL_SOURCE_BY_SUPPLIER, billSource: '' })).toBe(BILL_SOURCE_BY_SUPPLIER);
    expect(resolveBillSource({ reconcileResult: BILL_SOURCE_BY_SUPPLIER, billSource: '手工新增' })).toBe(BILL_SOURCE_BY_SUPPLIER);
    expect(resolveBillSource({ reconcileResult: BILL_SOURCE_BY_SUPPLIER, billSource: '订单发货' })).toBe(BILL_SOURCE_BY_SUPPLIER);
    expect(resolveBillSource({ reconcileResult: '对账完成', billSource: '手工新增' })).toBe('手工新增');
  });
});
