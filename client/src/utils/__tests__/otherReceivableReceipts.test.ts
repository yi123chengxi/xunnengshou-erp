import {
  appendReceivableReceipt,
  nextReceivableReceiveLabel,
  receivableReceiptsOf,
  receivableReceivedTotal,
} from '../otherReceivableReceipts';

const base = {
  key: 'recv-1',
  amount: 1000,
  receivedAmount: 0,
  receivedDate: '',
  bankAccount: '',
};

describe('other receivable receipts', () => {
  it('旧版汇总金额会自动显示为一条历史收款明细', () => {
    const legacy = {
      ...base,
      receivedAmount: 320,
      receivedDate: '2026-11-01',
      bankAccount: '建设银行',
    };
    const receipts = receivableReceiptsOf(legacy);
    expect(receipts).toHaveLength(1);
    expect(receipts[0].amount).toBe(320);
    expect(receipts[0].date).toBe('2026-11-01');
    expect(receipts[0].bankAccount).toBe('建设银行');
    expect(receipts[0].legacy).toBe(true);
  });

  it('支持多次部分收款并正确累计已收金额', () => {
    const first = appendReceivableReceipt(base, {
      key: 'r1', date: '2026-11-20', amount: 300, bankAccount: '工商银行', image: 'a',
    });
    const second = appendReceivableReceipt(first, {
      key: 'r2', date: '2026-11-25', amount: 200, bankAccount: '建设银行', image: 'b',
    });

    expect(receivableReceivedTotal(first)).toBe(300);
    expect(nextReceivableReceiveLabel(first)).toBe('新增收款');
    expect(receivableReceivedTotal(second)).toBe(500);
    expect(second.receivedDate).toBe('2026-11-25');
    expect(second.receipts.map(item => item.image)).toEqual(['a', 'b']);
  });

  it('旧版已有收款继续新增收款时，会保留历史汇总并追加新明细', () => {
    const legacy = { ...base, receivedAmount: 400, receivedDate: '2026-10-01' };
    const next = appendReceivableReceipt(legacy, {
      key: 'r3', date: '2026-11-28', amount: 100, bankAccount: '农业银行',
    });

    expect(receivableReceivedTotal(next)).toBe(500);
    const receipts = receivableReceiptsOf(next);
    expect(receipts).toHaveLength(2);
    expect(receipts[0].amount).toBe(400);
    expect(receipts[0].legacy).toBe(true);
    expect(receipts[1].amount).toBe(100);
    expect(receipts[1].bankAccount).toBe('农业银行');
  });

  it('首次收款仍显示“收款”', () => {
    expect(nextReceivableReceiveLabel(base)).toBe('收款');
  });
});
