import { renameSupplierReferences, repairSupplierReferenceSnapshots } from '../supplierReferenceRepair';

const OWNER = 'buyer-rename';
const code = 'SUP-55FJAZX8';
const oldName = '莹莹鸟旧名';
const newName = '莹莹鸟新名';

describe('供应商改名后的稳定编码关联修复', () => {
  beforeEach(() => {
    localStorage.clear();
    (global as any).fetch = async () => { throw new Error('offline-test'); };
  });

  it('按编码更新账单与付款展示名，只回填可确认归属的历史无编码行', async () => {
    localStorage.setItem(`purchaser_bills_${OWNER}`, JSON.stringify([
      { key: 'b1', supplier: oldName, supplierCode: code, totalAmount: 100 },
      { key: 'b2', supplier: oldName, supplierCode: 'SUP-OTHER001', totalAmount: 200 },
      { key: 'b3', supplier: oldName, supplierUsername: 'yingyingniao', totalAmount: 300 },
      { key: 'b4', supplier: oldName, totalAmount: 400 },
    ]));
    localStorage.setItem(`supplier_payments_${OWNER}`, JSON.stringify([
      { key: 'p1', supplierName: oldName, supplierCode: code, amount: 50 },
      { key: 'p2', supplierName: oldName, supplierCode: 'SUP-OTHER001', amount: 60 },
    ]));
    localStorage.setItem(`payment_requests_${OWNER}`, JSON.stringify([
      { key: 'r1', supplierName: oldName, supplierUsername: 'yingyingniao', amount: 70 },
      { key: 'r2', supplierName: oldName, supplierUsername: 'another-supplier', amount: 80 },
    ]));
    localStorage.setItem(`supplier_pay_summary_${OWNER}`, JSON.stringify({
      [oldName]: { purchaseTotal: 100000, paidTotal: 5000, paidCount: 1, updatedAt: '' },
    }));

    const result = await renameSupplierReferences(OWNER, {
      code,
      username: 'yingyingniao',
      oldName,
      newName,
      oldNameUnique: true,
    });

    const bills = JSON.parse(localStorage.getItem(`purchaser_bills_${OWNER}`) || '[]');
    expect(bills.find((x: any) => x.key === 'b1')).toMatchObject({ supplier: newName, supplierCode: code });
    expect(bills.find((x: any) => x.key === 'b2')).toMatchObject({ supplier: oldName, supplierCode: 'SUP-OTHER001' });
    expect(bills.find((x: any) => x.key === 'b3')).toMatchObject({ supplier: newName, supplierCode: code });
    expect(bills.find((x: any) => x.key === 'b4')).toMatchObject({ supplier: newName, supplierCode: code });

    const payments = JSON.parse(localStorage.getItem(`supplier_payments_${OWNER}`) || '[]');
    expect(payments.find((x: any) => x.key === 'p1')).toMatchObject({ supplierName: newName, supplierCode: code });
    expect(payments.find((x: any) => x.key === 'p2')).toMatchObject({ supplierName: oldName, supplierCode: 'SUP-OTHER001' });

    const requests = JSON.parse(localStorage.getItem(`payment_requests_${OWNER}`) || '[]');
    expect(requests.find((x: any) => x.key === 'r1')).toMatchObject({ supplierName: newName, supplierCode: code });
    expect(requests.find((x: any) => x.key === 'r2')).toMatchObject({ supplierName: oldName });
    expect(requests.find((x: any) => x.key === 'r2').supplierCode).toBeUndefined();

    const summary = JSON.parse(localStorage.getItem(`supplier_pay_summary_${OWNER}`) || '{}');
    expect(summary[oldName]).toBeUndefined();
    expect(result).toMatchObject({ billsUpdated: 3, paymentsUpdated: 1, paymentRequestsUpdated: 1, summaryKeysMigrated: 1 });
  });

  it('同名另一家供应商存在时不按旧名称兜底，避免串账', async () => {
    localStorage.setItem(`purchaser_bills_${OWNER}`, JSON.stringify([
      { key: 'b1', supplier: oldName, totalAmount: 100 },
      { key: 'b2', supplier: oldName, supplierCode: code, totalAmount: 200 },
    ]));
    const result = await renameSupplierReferences(OWNER, {
      code, oldName, newName, oldNameUnique: false,
    });
    const bills = JSON.parse(localStorage.getItem(`purchaser_bills_${OWNER}`) || '[]');
    expect(bills.find((x: any) => x.key === 'b1').supplier).toBe(oldName);
    expect(bills.find((x: any) => x.key === 'b1').supplierCode).toBeUndefined();
    expect(bills.find((x: any) => x.key === 'b2')).toMatchObject({ supplier: newName, supplierCode: code });
    expect(result.billsUpdated).toBe(1);
  });

  it('历史账单已有编码但名称未更新时，按编码回填当前名称；歧义无编码行不改', async () => {
    localStorage.setItem(`purchaser_suppliers_${OWNER}`, JSON.stringify([
      { id: 's1', supplierName: newName, supplierCode: code, supplierUsername: 'yingyingniao', cooperationStatus: 'approved' },
      { id: 's2', supplierName: '同名公司', supplierCode: 'SUP-AMBIGUOUS1', cooperationStatus: 'approved' },
      { id: 's3', supplierName: '同名公司', supplierCode: 'SUP-AMBIGUOUS2', cooperationStatus: 'approved' },
    ]));
    localStorage.setItem(`purchaser_bills_${OWNER}`, JSON.stringify([
      { key: 'b1', supplier: oldName, supplierCode: code, totalAmount: 100 },
      { key: 'b2', supplier: oldName, supplierUsername: 'yingyingniao', totalAmount: 200 },
      { key: 'b3', supplier: '同名公司', totalAmount: 300 },
    ]));
    const result = await repairSupplierReferenceSnapshots(OWNER);
    const bills = JSON.parse(localStorage.getItem(`purchaser_bills_${OWNER}`) || '[]');
    expect(bills.find((x: any) => x.key === 'b1')).toMatchObject({ supplier: newName, supplierCode: code });
    expect(bills.find((x: any) => x.key === 'b2')).toMatchObject({ supplier: newName, supplierCode: code });
    expect(bills.find((x: any) => x.key === 'b3').supplierCode).toBeUndefined();
    expect(result.billsUpdated).toBe(2);
    expect(result.names).toContain(newName);
  });
});
