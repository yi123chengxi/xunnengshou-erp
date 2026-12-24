import {
  hasDuplicateOutboundNoForSameSupplier,
  matchPurchaserInitiatedRecon,
  matchSupplierInitiatedRecon,
} from '../reconciliationBillMatch';

describe('reconciliationBillMatch 同号重复时只允许手动关联', () => {
  const bill1 = { key: 'pur-1', outboundNo: '69-6511995', supplier: '测试供应商', supplierUsername: 'sup-a' };
  const bill2 = { key: 'pur-2', outboundNo: '69-6511995', supplier: '测试供应商', supplierUsername: 'sup-a' };

  it('同供应商同出库单号有两张账单时识别为重复', () => {
    expect(hasDuplicateOutboundNoForSameSupplier([bill1, bill2], bill1)).toBe(true);
    expect(hasDuplicateOutboundNoForSameSupplier([
      bill1,
      { ...bill2, supplierUsername: 'sup-b', supplier: '另一供应商' },
    ], bill1)).toBe(false);
  });

  it('同供应商同单号存在多条账单时，供应商发起的记录禁止按出库单号自动命中', () => {
    const records = [{ source: 'bill', initiator: 'supplier', docNo: '69-6511995', supplierName: '测试供应商' }];
    expect(matchSupplierInitiatedRecon(records, bill1, [bill1, bill2])).toBe(false);
    expect(matchSupplierInitiatedRecon(records, bill2, [bill1, bill2])).toBe(false);
  });

  it('只有携带精确账单凭证时才能命中对应账单', () => {
    const records = [{ source: 'bill', initiator: 'supplier', docNo: '69-6511995', matchedBillKey: 'pur-2', supplierName: '测试供应商' }];
    expect(matchSupplierInitiatedRecon(records, bill1, [bill1, bill2])).toBe(false);
    expect(matchSupplierInitiatedRecon(records, bill2, [bill1, bill2])).toBe(true);
  });

  it('采购商发起的记录遵循同一规则', () => {
    const records = [{
      source: 'bill',
      initiator: 'purchaser',
      docNo: '69-6511995',
      supplierName: '测试供应商',
    }];
    expect(matchPurchaserInitiatedRecon(records, bill1, [bill1, bill2])).toBe(false);
    expect(matchPurchaserInitiatedRecon([{ ...records[0], orderNo: 'pur-1' }], bill1, [bill1, bill2])).toBe(true);
  });

  it('同单号不重复时仍允许按唯一出库单号自动匹配', () => {
    const records = [{ source: 'bill', initiator: 'supplier', docNo: '69-6511995', supplierName: '测试供应商' }];
    expect(matchSupplierInitiatedRecon(records, bill1, [bill1])).toBe(true);
  });
});
