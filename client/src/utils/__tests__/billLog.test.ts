import {
  appendBillLogEntry,
  diffBillRecords,
  ensureBillCreationLog,
  readBillLog,
  SUPPLIER_BILL_FIELD_MAP,
} from '../billLog';

describe('billLog 账单全过程日志', () => {
  it('编辑摘要包含每行的数量、单价及修改前后值', () => {
    const oldRec = {
      items: [{ productCode: 'RAW-001', quantity: 10, price: 100 }],
      totalCount: 10,
      totalAmount: 1000,
    };
    const newRec = {
      items: [{ productCode: 'RAW-001', quantity: 8, price: 90 }],
      totalCount: 8,
      totalAmount: 720,
    };
    const detail = diffBillRecords(oldRec, newRec, SUPPLIER_BILL_FIELD_MAP);
    expect(detail).toContain('修改货品明细 RAW-001：数量 10 → 8，单价 ¥100.00 → ¥90.00');
    expect(detail).toContain('商品总数：10 → 8');
    expect(detail).toContain('商品总额：1000 → 720');
  });

  it('历史账单补创建日志时使用原创建时间，已有日志时不重复追加', () => {
    const record = {
      creator: '张三',
      createdAt: '2026-12-17 16:23:53',
      billSource: '订单',
    };
    const once = ensureBillCreationLog(record, '系统生成账单', '系统', '订单发货自动生成');
    const logs = readBillLog(once);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: '系统生成账单',
      operator: '系统',
      time: '2026-12-17 16:23:53',
      detail: '订单发货自动生成',
    });
    expect(ensureBillCreationLog(once, '创建账单')).toBe(once);
  });

  it('损坏的历史日志不会导致保存失败', () => {
    const log = appendBillLogEntry('{bad-json', '编辑账单', '李四', '数量 10 → 8');
    const logs = readBillLog({ billLog: log });
    expect(logs).toHaveLength(1);
    expect(logs[0].action).toBe('编辑账单');
    expect(logs[0].operator).toBe('李四');
    expect(logs[0].detail).toBe('数量 10 → 8');
  });
});
