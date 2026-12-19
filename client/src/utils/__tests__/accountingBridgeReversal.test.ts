import { writeAutoEntries } from '../accountingBridge';

describe('会计分录冲红与重做幂等', () => {
  const owner = 'ledger-owner';
  const entries = () => JSON.parse(localStorage.getItem(`general_ledger_entries_${owner}`) || '[]');

  beforeEach(() => localStorage.clear());

  it('原业务撤销生成反向冲红，重新确认同一业务时自动清掉旧冲红避免净额归零', () => {
    writeAutoEntries(owner, {
      sourceKey: 'receipt-confirm-req1',
      debitSubject: '银行存款',
      creditSubject: '应收账款',
      amount: 100,
      summary: '收到货款',
      date: '2026-12-19',
    });
    expect(entries()).toHaveLength(2);

    writeAutoEntries(owner, {
      sourceKey: 'revoke-customer-receipt-rc1',
      reversesAutoSourceKey: 'receipt-confirm-req1',
      debitSubject: '应收账款',
      creditSubject: '银行存款',
      amount: 100,
      summary: '撤销收款冲红',
      date: '2026-12-19',
    });
    expect(entries()).toHaveLength(4);
    expect(entries().filter((e: any) => e.reversesAutoSourceKey === 'receipt-confirm-req1')).toHaveLength(2);

    // 重新确认到账，重写原来源分录：旧冲红必须一起清掉，否则正负相加净额会变成 0
    writeAutoEntries(owner, {
      sourceKey: 'receipt-confirm-req1',
      debitSubject: '银行存款',
      creditSubject: '应收账款',
      amount: 100,
      summary: '重新确认到账',
      date: '2026-12-19',
    });
    const rows = entries();
    expect(rows).toHaveLength(2);
    expect(rows.every((e: any) => e.autoSourceKey === 'receipt-confirm-req1')).toBe(true);
    expect(rows.reduce((sum: number, e: any) => sum + (Number(e.debitAmount) || 0), 0)).toBe(100);
  });
});
