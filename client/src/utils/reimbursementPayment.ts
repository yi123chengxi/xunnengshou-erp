/**
 * 报销支付对账：银行流水已经成功、但报销单状态因网络/本地空间问题未落库时，
 * 按来源键与金额做严格匹配，把报销单补成已支付。
 */

export const reimbursementPaymentSourceKey = (recordKey: string): string =>
  `reimbursement-payment:${String(recordKey || '').trim()}`;

export interface BankTransactionLike {
  sourceKey?: string;
  type?: string;
  amount?: number;
  time?: string;
  person?: string;
  remark?: string;
  createdAt?: string;
  voided?: boolean;
}

export interface BankAccountLike {
  key?: string;
  id?: string;
  name?: string;
  shortName?: string;
  bankName?: string;
  branchName?: string;
  transactions?: BankTransactionLike[];
}

export interface ReimbursableRecordLike {
  key: string;
  amount?: number;
  status?: string;
  payScreenshots?: string[];
  [key: string]: any;
}

export interface BankPaymentMatch {
  account: BankAccountLike;
  transaction: BankTransactionLike;
}

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

export function findReimbursementBankPayment(
  record: ReimbursableRecordLike,
  accounts: BankAccountLike[],
): BankPaymentMatch | null {
  const sourceKey = reimbursementPaymentSourceKey(record.key);
  const expected = money(record.amount);
  const matches: BankPaymentMatch[] = [];
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const transactions = Array.isArray(account?.transactions) ? account.transactions : [];
    const transaction = transactions.find(txn =>
      !txn?.voided
      && txn?.type === 'out'
      && String(txn?.sourceKey || '') === sourceKey
      && money(txn?.amount) === expected,
    );
    if (transaction) matches.push({ account, transaction });
  }
  // 多条一样有效的流水说明历史数据有歧义，不能猜一条直接改支付状态。
  return matches.length === 1 ? matches[0] : null;
}

export interface ReconcilePaidResult<T extends ReimbursableRecordLike> {
  records: T[];
  upserts: T[];
  repaired: number;
}

/**
 * 只为仍处于 approved/pending_payment 的单据补状态。
 * 已支付单、已作废流水、金额不一致或非支出流水一律不动。
 */
export function reconcilePaidReimbursementsFromBank<T extends ReimbursableRecordLike>(
  records: T[],
  accounts: BankAccountLike[],
  nowIso = new Date().toISOString(),
): ReconcilePaidResult<T> {
  const upserts: T[] = [];
  const next = (Array.isArray(records) ? records : []).map(record => {
    if (!record || !['approved', 'pending_payment'].includes(String(record.status || ''))) return record;
    const match = findReimbursementBankPayment(record, accounts);
    if (!match) return record;
    const accountName = String(match.account.name || match.account.shortName || '').trim();
    const bankName = `${match.account.bankName || ''}${match.account.branchName ? `(${match.account.branchName})` : ''}`;
    const paid: T = {
      ...record,
      status: 'paid',
      payDate: String(match.transaction.time || match.transaction.createdAt || nowIso).slice(0, 10),
      payBankAccount: accountName,
      payBankName: bankName,
      payBankKey: String(match.account.key || match.account.id || ''),
      payOperator: String(match.transaction.person || ''),
      payRemark: String(match.transaction.remark || ''),
      updatedAt: nowIso,
    };
    upserts.push(paid);
    return paid;
  });
  return { records: next, upserts, repaired: upserts.length };
}
