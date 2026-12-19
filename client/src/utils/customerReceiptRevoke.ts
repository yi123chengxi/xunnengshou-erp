/**
 * 已收货款撤销（管理员专用）。
 *
 * 一次操作联动回退：
 * 1) 银行入账流水作废并扣回账户余额；
 * 2) 日常记账原收入凭证标记作废；
 * 3) 会计账簿原自动分录生成反向冲红分录；
 * 4) 客户收款台账原记录标记 voided，汇总与明细自动剔除；
 * 5) 关联的客户收款确认恢复为“待确认”，可重新确认到账。
 *
 * 所有步骤幂等：途中失败可再次点击撤销补齐；原记录只留作废痕迹，不物理删除。
 * 订单分期收款、品牌保证金等带其他业务联动的收款不在此自动回退，避免破坏订单/保证金状态。
 */
import dayjs from 'dayjs';
import { hydrateGenericRecord, mutateGenericRecordsAtomic } from './genericRecordApi';
import { voidBankTransactions, writeAutoEntries } from './accountingBridge';
import { refreshCustomerReceived } from './paySummary';

export interface RevokeCustomerReceiptParams {
  owner: string;
  receiptKey: string;
  reason?: string;
  operator?: string;
}

export interface RevokeCustomerReceiptResult {
  ok: boolean;
  msg?: string;
  alreadyRevoked?: boolean;
  requestKey?: string;
  actions?: {
    bankVoided: boolean;
    bookVoided: boolean;
    ledgerReversed: boolean;
    receiptMarked: boolean;
    requestReset: boolean;
  };
}

const text = (v: any): string => String(v ?? '').trim();
const money = (v: any): number => Math.round((Number(v) || 0) * 100) / 100;
const parseTime = (v: any): number => {
  const raw = text(v);
  if (!raw) return 0;
  const normalized = raw.replace(/\//g, '-').replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
};
const sameLocalTime = (a: any, b: any): boolean => {
  const norm = (v: any) => text(v).replace(/\//g, '-').replace(/\s+/g, ' ');
  return !!norm(a) && norm(a) === norm(b);
};
const withinMinutes = (a: any, b: any, minutes: number): boolean => {
  const ta = parseTime(a);
  const tb = parseTime(b);
  return !!ta && !!tb && Math.abs(ta - tb) <= minutes * 60_000;
};
const readLocalRows = (key: string): any[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

export async function revokeCustomerReceipt(
  params: RevokeCustomerReceiptParams,
): Promise<RevokeCustomerReceiptResult> {
  const owner = text(params.owner);
  const receiptKey = text(params.receiptKey);
  const reason = text(params.reason) || '管理员撤销收款';
  const operator = text(params.operator) || text(localStorage.getItem('username')) || '管理员';
  if (!owner || !receiptKey) return { ok: false, msg: '缺少收款记录标识' };
  if (localStorage.getItem('isSubAccount') === 'true') {
    return { ok: false, msg: '请联系管理员撤销' };
  }

  const receiptsKey = `customerReceipts_${owner}`;
  let receiptSnap;
  try {
    receiptSnap = await hydrateGenericRecord(receiptsKey, true);
  } catch (err: any) {
    return { ok: false, msg: `收款台账读取失败：${err?.message || '网络异常'}` };
  }
  const receipts = Array.isArray(receiptSnap.list) ? receiptSnap.list : [];
  const receipt = receipts.find((row: any) => text(row?.key || row?.id) === receiptKey);
  if (!receipt) return { ok: false, msg: '未找到该收款记录，可能已被处理' };
  const amount = money(receipt.amount ?? (Number(receipt.amountCents) || 0) / 100);
  const customerName = text(receipt.customerName || receipt.customer);
  const customerId = text(receipt.customerId);
  if (amount <= 0 || !customerName) return { ok: false, msg: '收款记录信息不完整，无法撤销' };
  if (text(receipt.source) === 'order-installment' || receipt.orderId || text(receipt.key).startsWith('cr-')) {
    return { ok: false, msg: '该笔是订单分期收款，需连同订单分期状态一起回退，不能在收款明细直接自动撤销' };
  }

  // 收款台账可能由“收/付申请确认”写入，也可能来自订单分期。后者带订单联动，不在此自动回滚。
  const requestListKey = `payment_requests_${owner}`;
  let requestRows: any[] = [];
  try {
    const reqSnap = await hydrateGenericRecord(requestListKey, true);
    if (Array.isArray(reqSnap.list)) requestRows = reqSnap.list;
  } catch (err: any) {
    // 老版本手工收款不一定有申请单；只有记录里显式带申请键时才因读不到申请单而中止
    if (text(receipt.paymentRequestKey || receipt.requestKey || receipt.linkedPaymentRequestKey)) {
      return { ok: false, msg: `收款确认单读取失败：${err?.message || '网络异常'}` };
    }
  }

  let requestKey = text(receipt.paymentRequestKey || receipt.requestKey || receipt.linkedPaymentRequestKey);
  let requestRecord = requestKey
    ? requestRows.find((row: any) => text(row?.key || row?.id) === requestKey) || null
    : null;
  if (!requestRecord) {
    // 兼容旧台账没有回写申请键：仅在金额、客户、时间都唯一匹配到“已确认收款单”时自动关联
    const candidates = requestRows.filter((row: any) => {
      if (text(row?.recordType) !== 'receipt' || text(row?.status) !== 'confirmed') return false;
      if (Math.abs(money(row?.amount) - amount) > 0.01) return false;
      const rowCustomer = text(row?.payerName || row?.recvAccountName);
      const customerHit = (customerId && text(row?.customerId) === customerId) || rowCustomer === customerName;
      if (!customerHit) return false;
      return withinMinutes(row?.confirmedAt || row?.updatedAt || row?.createdAt, receipt.date || receipt.createdAt, 15);
    });
    if (candidates.length > 1 && !receipt.voided) {
      return { ok: false, msg: '找到多条可能对应的收款确认单，无法自动判断，请人工核对后再处理' };
    }
    if (candidates.length === 1) {
      requestRecord = candidates[0];
      requestKey = text(requestRecord.key || requestRecord.id);
    }
  }

  if (requestRecord && (
    requestRecord.brandAppKey
    || requestRecord.brandAuthKey
    || requestRecord.orderId
    || text(requestRecord.source) === 'order-bank-transfer'
  )) {
    return { ok: false, msg: '该笔收款关联订单或品牌保证金，请在对应订单/品牌业务中处理，不能在收款明细直接自动撤销' };
  }
  if (requestRecord && text(requestRecord.status) !== 'confirmed' && !receipt.voided) {
    return { ok: false, msg: `收款确认单当前状态为“${text(requestRecord.status)}”，不能按已确认收款撤销` };
  }

  const explicitBankSourceKey = text(
    receipt.bankTxnSourceKey
    || receipt.bankTxnSource
    || requestRecord?.bankTxnSourceKey
    || (requestKey ? `receipt-confirm:${requestKey}` : ''),
  );
  const autoSourceKey = text(
    receipt.autoEntrySourceKey
    || requestRecord?.autoEntrySourceKey
    || (requestKey ? `receipt-confirm-${requestKey}` : ''),
  );
  const dailyBookKey = text(
    receipt.dailyBookKey
    || receipt.linkedBookKey
    || requestRecord?.linkedBookKey
    || (requestKey ? `bk-receipt-${requestKey}` : ''),
  );
  const bankAccountKey = text(receipt.bankAccountKey || receipt.recvBankKey || requestRecord?.recvBankKey);
  const bankAccountName = text(receipt.account || receipt.recvAccount);

  // 读取银行账户，定位这笔收款对应的入账流水
  const bankKey = `pageData_finance_bank-account_${owner}`;
  let bankSnap;
  try {
    bankSnap = await hydrateGenericRecord(bankKey, true);
  } catch (err: any) {
    return { ok: false, msg: `银行账户读取失败：${err?.message || '网络异常'}` };
  }
  const bankRows = Array.isArray(bankSnap.list) ? bankSnap.list : [];
  const allTxns: Array<{ account: any; txn: any }> = [];
  bankRows.forEach((account: any) => {
    (Array.isArray(account?.transactions) ? account.transactions : []).forEach((txn: any) => {
      allTxns.push({ account, txn });
    });
  });
  const exactCandidates = allTxns.filter(({ txn }) => {
    const source = text(txn?.sourceKey);
    return !!source && !!explicitBankSourceKey && source === explicitBankSourceKey;
  });
  const exactActive = exactCandidates.filter(({ txn }) => !txn?.voided);
  const exactVoided = exactCandidates.filter(({ txn }) => txn?.voided);
  let linkedBank: { account: any; txn: any } | null = exactActive[0] || exactVoided[0] || null;

  if (!linkedBank) {
    const candidates = allTxns.filter(({ account, txn }) => {
      if (!txn || txn.voided || txn.type !== 'in') return false;
      if (Math.abs(money(txn.amount) - amount) > 0.01) return false;
      const accKey = text(account?.key || account?.id);
      if (bankAccountKey && accKey !== bankAccountKey) return false;
      if (!bankAccountKey && bankAccountName && ![account?.name, account?.shortName].some(v => text(v) === bankAccountName)) return false;
      const remark = text(txn.remark);
      return remark.includes(customerName)
        && (!text(requestRecord?.requestNo) || remark.includes(text(requestRecord?.requestNo)))
        && (sameLocalTime(txn.time, receipt.date) || withinMinutes(txn.createdAt, receipt.createdAt || requestRecord?.confirmedAt, 15));
    });
    if (candidates.length > 1) {
      return { ok: false, msg: '找到多条相同收款流水，无法自动判断，请人工核对后再处理' };
    }
    linkedBank = candidates[0] || null;
  }
  if (!receipt.voided && !linkedBank) {
    return { ok: false, msg: '未找到对应的银行入账流水，无法安全撤销' };
  }
  const bankSourceKey = text(linkedBank?.txn?.sourceKey) || explicitBankSourceKey;

  // 读取日常记账（简易账薄模式），优先按显式键定位，老数据按金额/客户/账户/时间唯一匹配
  const booksKey = `daily_bookkeeping_${owner}`;
  let books: any[] = readLocalRows(booksKey);
  try {
    const snap = await hydrateGenericRecord(booksKey, false);
    if (Array.isArray(snap.list)) books = snap.list;
  } catch { /* 保留本地镜像 */ }
  let book: any = null;
  if (dailyBookKey) {
    book = books.find((row: any) => text(row?.key || row?.id) === dailyBookKey) || null;
  }
  if (!book) {
    const candidates = books.filter((row: any) => {
      if (!row || row.isVoided) return false;
      if (text(row.bookType) !== '收入') return false;
      if (Math.abs(money(row.amount) - amount) > 0.01) return false;
      if (text(row.counterparty) !== customerName) return false;
      if (bankSourceKey && text(row.bankTxnSourceKey) && text(row.bankTxnSourceKey) !== bankSourceKey) return false;
      if (bankAccountKey && text(row.recvAccountKey) && text(row.recvAccountKey) !== bankAccountKey) return false;
      return withinMinutes(row.createdAt, receipt.createdAt || receipt.date || requestRecord?.confirmedAt, 15)
        || sameLocalTime(dayjs(row.bookDate).format('YYYY-MM-DD'), String(receipt.date || receipt.receiptDate || '').slice(0, 10));
    });
    if (candidates.length > 1 && !receipt.voided) {
      return { ok: false, msg: '找到多条相同收款记账凭证，无法自动判断，请人工核对后再处理' };
    }
    if (candidates.length === 1) book = candidates[0];
  }

  const actions = {
    bankVoided: false,
    bookVoided: false,
    ledgerReversed: false,
    receiptMarked: false,
    requestReset: false,
  };

  // 1. 银行入账流水作废并扣回账户余额
  if (linkedBank && !linkedBank.txn.voided) {
    const selector = linkedBank.txn.sourceKey
      ? { sourceKey: text(linkedBank.txn.sourceKey) }
      : {
        accountKey: text(linkedBank.account?.key || linkedBank.account?.id),
        type: 'in' as const,
        amount,
        remark: text(linkedBank.txn.remark),
      };
    const bankRes = await voidBankTransactions(owner, selector);
    if (!bankRes.ok) return { ok: false, msg: bankRes.reason || '银行流水作废失败，本次撤销未完成' };
    actions.bankVoided = bankRes.voided > 0;
  } else {
    actions.bankVoided = !!linkedBank?.txn?.voided || !!receipt.voided;
  }

  // 2. 日常记账原收入凭证标记作废
  if (book && !book.isVoided) {
    const now = new Date().toISOString();
    const result = await mutateGenericRecordsAtomic(booksKey, rows => {
      const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === text(book.key || book.id));
      if (idx < 0) return { rows, changed: false, result: null };
      if (rows[idx].isVoided) return { rows, changed: false, result: null };
      rows[idx] = {
        ...rows[idx],
        isVoided: true,
        voidedAt: now,
        voidedBy: operator,
        voidReason: reason,
        revokedCustomerReceiptKey: receiptKey,
      };
      return { rows, changed: true, result: null };
    });
    if (!result.ok) return { ok: false, msg: result.reason || '日常记账作废失败，请重试' };
    actions.bookVoided = true;
  } else {
    actions.bookVoided = !book || !!book.isVoided;
  }

  // 3. 会计账簿：原分录保留，追加借贷方向相反的红字冲销分录
  if (autoSourceKey) {
    const glKey = `general_ledger_entries_${owner}`;
    let glRows: any[] = readLocalRows(glKey);
    try {
      const snap = await hydrateGenericRecord(glKey, false);
      if (Array.isArray(snap.list)) glRows = snap.list;
    } catch { /* 保留本地镜像 */ }
    const original = glRows.filter((row: any) => text(row?.autoSourceKey) === autoSourceKey && !row?.reversesAutoSourceKey);
    const debit = original.find((row: any) => Number(row?.debitAmount) > 0);
    const credit = original.find((row: any) => Number(row?.creditAmount) > 0);
    if (debit && credit) {
      const voucher = writeAutoEntries(owner, {
        sourceKey: `revoke-customer-receipt-${receiptKey}`,
        reversesAutoSourceKey: autoSourceKey,
        debitSubject: text(credit.subjectName || credit.subjectCode),
        creditSubject: text(debit.subjectName || debit.subjectCode),
        amount,
        summary: `撤销收款冲红-${customerName}${text(requestRecord?.requestNo) ? `（${text(requestRecord?.requestNo)}）` : ''}`,
        date: dayjs().format('YYYY-MM-DD'),
        bookkeeper: operator,
        auditor: text(requestRecord?.reviewer) || operator,
        cashier: operator,
      });
      actions.ledgerReversed = !!voucher;
    } else {
      actions.ledgerReversed = true;
    }
  } else {
    actions.ledgerReversed = true;
  }

  // 4. 收款台账标记作废（保留原行和操作痕迹）
  const now = new Date().toISOString();
  const receiptResult = await mutateGenericRecordsAtomic(receiptsKey, rows => {
    const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === receiptKey);
    if (idx < 0) throw Object.assign(new Error('收款台账记录不存在'), { nonRetryable: true });
    const old = rows[idx];
    const next = {
      ...old,
      voided: true,
      voidedAt: text(old.voidedAt) || now,
      voidedBy: text(old.voidedBy) || operator,
      voidReason: text(old.voidReason) || reason,
      paymentRequestKey: text(old.paymentRequestKey) || requestKey,
      bankTxnSourceKey: text(old.bankTxnSourceKey) || bankSourceKey,
      dailyBookKey: text(old.dailyBookKey) || text(book?.key || book?.id) || dailyBookKey,
      autoEntrySourceKey: text(old.autoEntrySourceKey) || autoSourceKey,
      updatedAt: now,
    };
    const changed = JSON.stringify(next) !== JSON.stringify(old);
    if (changed) rows[idx] = next;
    return { rows, changed, result: null };
  });
  if (!receiptResult.ok) return { ok: false, msg: receiptResult.reason || '收款台账作废失败，请重试' };
  actions.receiptMarked = true;
  try {
    const idMap: Record<string, string> = {};
    if (customerId) idMap[customerId] = customerName;
    refreshCustomerReceived(owner, [customerName], idMap);
  } catch { /* 服务端统计稍后刷新 */ }

  // 5. 关联的客户收款确认恢复为“待确认”，可重新确认到账
  if (requestRecord && text(requestRecord.status) === 'confirmed') {
    const revokeLog = {
      receiptKey,
      amount,
      revokedAt: now,
      revokedBy: operator,
      reason,
    };
    const reqResult = await mutateGenericRecordsAtomic(requestListKey, rows => {
      const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === requestKey);
      if (idx < 0) return { rows, changed: false, result: null };
      if (text(rows[idx].status) !== 'confirmed') return { rows, changed: false, result: null };
      rows[idx] = {
        ...rows[idx],
        status: 'pending_confirm',
        confirmedAt: '',
        confirmedBy: '',
        receiptLedgerKey: '',
        bankTxnSourceKey: '',
        autoEntrySourceKey: '',
        linkedBookKey: '',
        updatedAt: now,
        lastRevokedAt: now,
        lastRevokedBy: operator,
        lastRevocationReason: reason,
        revocationHistory: [...(Array.isArray(rows[idx].revocationHistory) ? rows[idx].revocationHistory : []), revokeLog],
      };
      return { rows, changed: true, result: null };
    });
    if (!reqResult.ok) return { ok: false, msg: reqResult.reason || '收款确认状态回退失败，请重试撤销' };
    actions.requestReset = true;
  } else {
    actions.requestReset = true;
  }

  return {
    ok: true,
    alreadyRevoked: !!receipt.voided,
    requestKey,
    actions,
  };
}
