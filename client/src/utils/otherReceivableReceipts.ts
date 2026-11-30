export interface ReceivableReceipt {
  key: string;
  date: string;
  amount: number;
  bankAccount: string;
  remark?: string;
  image?: string;
  createdAt?: string;
  legacy?: boolean;
}

export interface ReceivableWithReceipts {
  key: string;
  amount: number;
  receivedAmount?: number;
  receivedDate?: string;
  bankAccount?: string;
  receipts?: ReceivableReceipt[];
}

const roundMoney = (value: number): number => Math.round((Number(value) || 0) * 100) / 100;

/** 返回该应收款的逐笔收款。旧版只有汇总金额，没有明细，此处补一条“历史收款”供查看。 */
export const receivableReceiptsOf = <T extends ReceivableWithReceipts>(record: T): ReceivableReceipt[] => {
  const receipts = (Array.isArray(record.receipts) ? record.receipts : [])
    .filter(item => item && Number(item.amount) > 0)
    .map(item => ({
      ...item,
      amount: roundMoney(item.amount),
      bankAccount: String(item.bankAccount || ''),
      date: String(item.date || ''),
    }));
  const recorded = roundMoney(receipts.reduce((sum, item) => sum + item.amount, 0));
  const legacyAmount = roundMoney((Number(record.receivedAmount) || 0) - recorded);
  if (legacyAmount <= 0) return receipts;
  return [{
    key: `legacy-${record.key}`,
    date: String(record.receivedDate || ''),
    amount: legacyAmount,
    bankAccount: String(record.bankAccount || ''),
    remark: '历史已收金额',
    legacy: true,
  }, ...receipts];
};

export const receivableReceivedTotal = (record: ReceivableWithReceipts): number =>
  roundMoney(receivableReceiptsOf(record).reduce((sum, item) => sum + item.amount, 0));

export const nextReceivableReceiveLabel = (record: ReceivableWithReceipts): '收款' | '新增收款' =>
  receivableReceivedTotal(record) > 0 ? '新增收款' : '收款';

export const appendReceivableReceipt = <T extends ReceivableWithReceipts>(
  record: T,
  receipt: ReceivableReceipt,
): T & { receipts: ReceivableReceipt[] } => {
  const receipts = [...receivableReceiptsOf(record), {
    ...receipt,
    amount: roundMoney(receipt.amount),
  }];
  return {
    ...record,
    receipts,
    receivedAmount: roundMoney(receipts.reduce((sum, item) => sum + item.amount, 0)),
    receivedDate: receipt.date,
    bankAccount: receipt.bankAccount || record.bankAccount || '',
  };
};
