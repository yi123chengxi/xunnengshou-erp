import { findDuplicateOutboundBills } from '../billDuplicateCheck';

describe('账单出库单号重复检查', () => {
  const purchaserBills = [
    {
      key: 'b1', outboundNo: 'CK-001',
      supplierCode: 'SUP-A', supplierUsername: 'sup-a', supplierNo: 'CO-A', supplier: '甲公司',
    },
    {
      key: 'b2', outboundNo: 'CK-001',
      supplierCode: 'SUP-B', supplierUsername: 'sup-b', supplierNo: 'CO-B', supplier: '乙公司',
    },
    { key: 'b3', outboundNo: 'CK-002', supplierName: '旧格式', supplier: '甲公司' },
  ];

  it('采购商平台按供应商编码精确匹配同单号，不同供应商同号不算重复', () => {
    const hits = findDuplicateOutboundBills(purchaserBills, 'CK-001', 'supplier', {
      code: 'SUP-A', username: 'sup-a', no: 'CO-A', name: '甲公司',
    });
    expect(hits.map(x => x.key)).toEqual(['b1']);
  });

  it('供应商改名后仍能按编码识别为同一供应商的重复单号', () => {
    const hits = findDuplicateOutboundBills(purchaserBills, 'CK-001', 'supplier', {
      code: 'SUP-A', username: 'sup-a', no: 'CO-A', name: '甲公司（改名）',
    });
    expect(hits.map(x => x.key)).toEqual(['b1']);
  });

  it('供应商平台按客户编码识别重复，并把只有同名但不同编码的客户区分开', () => {
    const rows = [
      { key: 's1', outboundNo: 'CK-100', customerCode: 'CUST-A', customerName: '同名客户' },
      { key: 's2', outboundNo: 'CK-100', customerCode: 'CUST-B', customerName: '同名客户' },
    ];
    expect(findDuplicateOutboundBills(rows, 'CK-100', 'customer', {
      code: 'CUST-A', name: '同名客户',
    }).map(x => x.key)).toEqual(['s1']);
  });

  it('历史账单没有编码时回退名称匹配', () => {
    const hits = findDuplicateOutboundBills(purchaserBills, 'CK-002', 'supplier', {
      code: 'SUP-NEW', name: '甲公司',
    });
    expect(hits.map(x => x.key)).toEqual(['b3']);
  });
});
