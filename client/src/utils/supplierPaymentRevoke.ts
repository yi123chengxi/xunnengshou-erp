/**
 * 已付货款撤销（管理员专用）。
 *
 * 一次操作联动回退：
 * 1) 银行出账流水作废并恢复账户余额；
 * 2) 原付款申请从“已支付”转为终态“已撤销”，移出待支付队列；如需重付须在已撤销页签显式恢复；
 * 3) 日常记账原凭证标记作废；
 * 4) 会计账簿原自动分录生成反向冲红分录；
 * 5) 供应商付款台账原记录标记 voided，汇总自动剔除；
 * 6) 撤回供应商尚未登记的收款提醒，已登记则阻止自动撤销。
 *
 * 所有步骤均幂等：网络中断后可再次点击撤销，补齐未完成的联动。
 */
import dayjs from 'dayjs';
import { hydrateGenericRecord, mutateGenericRecordsAtomic } from './genericRecordApi';
import { voidBankTransactions, writeAutoEntries } from './accountingBridge';
import { refreshSupplierPaid } from './paySummary';
import {
  loadSupplierReceiptInbox,
  markReceiptInboxHandled,
  resolveSupplierAccount,
  type SupplierReceiptInboxRow,
} from './supplierReceiptInbox';

export interface RevokeSupplierPaymentParams {
  owner: string;
  paymentKey: string;
  reason?: string;
  operator?: string;
}

export interface RevokeSupplierPaymentResult {
  ok: boolean;
  msg?: string;
  alreadyRevoked?: boolean;
  requestKey?: string;
  actions?: {
    bankVoided: boolean;
    bookVoided: boolean;
    ledgerReversed: boolean;
    paymentMarked: boolean;
    requestReset: boolean;
    inboxRetracted: boolean;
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

export async function revokeSupplierPayment(
  params: RevokeSupplierPaymentParams,
): Promise<RevokeSupplierPaymentResult> {
  const owner = text(params.owner);
  const paymentKey = text(params.paymentKey);
  const reason = text(params.reason) || '管理员撤销支付';
  const operator = text(params.operator) || text(localStorage.getItem('username')) || '管理员';
  if (!owner || !paymentKey) return { ok: false, msg: '缺少付款记录标识' };
  if (localStorage.getItem('isSubAccount') === 'true') {
    return { ok: false, msg: '请联系管理员撤销' };
  }

  const payKey = `supplier_payments_${owner}`;
  let paySnap;
  try {
    paySnap = await hydrateGenericRecord(payKey, true);
  } catch (err: any) {
    return { ok: false, msg: `付款台账读取失败：${err?.message || '网络异常'}` };
  }
  const payments = Array.isArray(paySnap.list) ? paySnap.list : [];
  const rec = payments.find((row: any) => text(row?.key || row?.id) === paymentKey);
  if (!rec) return { ok: false, msg: '未找到该付款记录，可能已被处理' };
  const amount = money(rec.amount ?? (Number(rec.amountCents) || 0) / 100);
  const supplierName = text(rec.supplierName || rec.supplier);
  if (amount <= 0 || !supplierName) return { ok: false, msg: '付款记录信息不完整，无法撤销' };

  // 读取日常记账，用于兼容历史台账没有显式保存付款申请 key 的情况。
  const booksKey = `daily_bookkeeping_${owner}`;
  let books: any[] = readLocalRows(booksKey);
  try {
    const snap = await hydrateGenericRecord(booksKey, false);
    if (Array.isArray(snap.list)) books = snap.list;
  } catch { /* 保留本地镜像 */ }

  let book: any = null;
  const explicitBookKey = text(rec.dailyBookKey);
  if (explicitBookKey) {
    book = books.find((row: any) => text(row?.key || row?.id) === explicitBookKey) || null;
  }
  if (!book) {
    const candidates = books.filter((row: any) => {
      if (!row || row.isVoided) return false;
      if (Math.abs(money(row.amount) - amount) > 0.01) return false;
      if (text(row.counterparty) !== supplierName) return false;
      if (rec.bankAccountKey && row.payAccountKey && text(row.payAccountKey) !== text(rec.bankAccountKey)) return false;
      return withinMinutes(row.createdAt, rec.createdAt, 10)
        || sameLocalTime(dayjs(row.bookDate).format('YYYY-MM-DD'), String(rec.payDate || rec.createdAt).slice(0, 10));
    });
    if (candidates.length === 1) book = candidates[0];
  }

  let requestKey = text(rec.paymentRequestKey || rec.linkedPaymentRequestKey || book?.linkedPaymentRequestKey);

  // 读取银行账户，定位这笔付款对应的出账流水。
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
  const explicitBankKey = text(rec.bankTxnSourceKey) || text(book?.bankTxnSourceKey)
    || (requestKey ? `payment-request:${requestKey}` : '');
  const exactCandidates = allTxns.filter(({ txn }) => {
    const source = text(txn?.sourceKey);
    return source && (
      source === explicitBankKey
      || source === `supplier-payment:${paymentKey}`
      || (requestKey && source === `payment-request:${requestKey}`)
    );
  });
  const exactActive = exactCandidates.filter(({ txn }) => !txn?.voided);
  const exactVoided = exactCandidates.filter(({ txn }) => txn?.voided);
  let linkedBank: { account: any; txn: any } | null = exactActive[0] || exactVoided[0] || null;

  if (!linkedBank) {
    const candidates = allTxns.filter(({ account, txn }) => {
      if (!txn || txn.voided || txn.type !== 'out') return false;
      if (Math.abs(money(txn.amount) - amount) > 0.01) return false;
      if (rec.bankAccountKey && text(account?.key || account?.id) !== text(rec.bankAccountKey)) return false;
      if (!rec.bankAccountKey && rec.bankAccount && ![account?.name, account?.shortName].some(v => text(v) === text(rec.bankAccount))) return false;
      const remarkHit = text(txn.remark).includes(supplierName);
      const timeHit = sameLocalTime(txn.time, rec.payDate) || withinMinutes(txn.createdAt, rec.createdAt, 10);
      return remarkHit && timeHit;
    });
    if (candidates.length > 1) {
      return { ok: false, msg: '找到多条相同付款流水，无法自动判断，请人工核对后再处理' };
    }
    linkedBank = candidates[0] || null;
  }

  if (!requestKey && linkedBank?.txn?.sourceKey) {
    const src = text(linkedBank.txn.sourceKey);
    if (src.startsWith('payment-request:')) requestKey = src.slice('payment-request:'.length);
  }
  const bankSourceKey = text(linkedBank?.txn?.sourceKey)
    || explicitBankKey
    || text(rec.bankTxnSourceKey)
    || (requestKey ? `payment-request:${requestKey}` : '');

  if (!rec.voided && !linkedBank) {
    return { ok: false, msg: '未找到对应的银行出账流水，无法安全撤销' };
  }

  // 校验付款申请状态（历史台账可无申请）。
  let requestRecord: any = null;
  if (requestKey) {
    try {
      const reqSnap = await hydrateGenericRecord(`payment_requests_${owner}`, true);
      requestRecord = (Array.isArray(reqSnap.list) ? reqSnap.list : [])
        .find((row: any) => text(row?.key || row?.id) === requestKey) || null;
    } catch (err: any) {
      return { ok: false, msg: `付款申请读取失败：${err?.message || '网络异常'}` };
    }
    if (requestRecord && !['paid', 'approved'].includes(text(requestRecord.status))) {
      return { ok: false, msg: `付款申请当前状态为“${text(requestRecord.status)}”，不能按已支付记录撤销` };
    }
  }

  // 校验供应商待登记收款：已经登记入账的不能自动撤回。
  let supplierUsername = text(rec.supplierUsername);
  if (!supplierUsername) {
    try { supplierUsername = resolveSupplierAccount(owner, supplierName); } catch { supplierUsername = ''; }
  }
  let inboxRow: SupplierReceiptInboxRow | null = null;
  if (supplierUsername) {
    try {
      const inbox = await loadSupplierReceiptInbox(supplierUsername);
      const expectedInboxKey = `pin-${owner}-${text(rec.receiptInboxPaymentKey) || requestKey}`;
      inboxRow = inbox.find(row => row.key === expectedInboxKey) || inbox.find(row => {
        if (!row || text(row.purchaserUsername) !== owner) return false;
        if (Math.abs(money(row.amount) - amount) > 0.01) return false;
        if (text(row.supplierName) !== supplierName) return false;
        return withinMinutes(row.createdAt, rec.createdAt, 10)
          || sameLocalTime(row.paidAt, rec.payDate)
          || (!!requestRecord?.requestNo && text(row.requestNo) === text(requestRecord.requestNo));
      }) || null;
      if (inboxRow?.handled === true && inboxRow.handledMode !== 'revoke') {
        return { ok: false, msg: `供应商已登记该笔收款（${inboxRow.handledMode === 'fill' ? '已收款' : '已处理'}），不能自动撤销，请先联系供应商处理` };
      }
    } catch {
      // 供应商端不可达时不阻断本方纠错；后续可再次撤销补齐提醒撤回。
    }
  }

  const actions = {
    bankVoided: false,
    bookVoided: false,
    ledgerReversed: false,
    paymentMarked: false,
    requestReset: false,
    inboxRetracted: false,
  };

  // 1. 银行流水作废并恢复账户余额。
  if (linkedBank && !linkedBank.txn.voided) {
    const selector = linkedBank.txn.sourceKey
      ? { sourceKey: text(linkedBank.txn.sourceKey) }
      : {
        accountKey: text(linkedBank.account?.key || linkedBank.account?.id),
        type: 'out' as const,
        amount,
        remark: text(linkedBank.txn.remark),
      };
    const bankRes = await voidBankTransactions(owner, selector);
    if (!bankRes.ok) return { ok: false, msg: bankRes.reason || '银行流水作废失败，本次撤销未完成' };
    actions.bankVoided = bankRes.voided > 0;
  } else {
    actions.bankVoided = !!linkedBank?.txn?.voided || !!rec.voided;
  }

  // 2. 日常记账原凭证标记作废。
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
        revokedSupplierPaymentKey: paymentKey,
      };
      return { rows, changed: true, result: null };
    });
    if (!result.ok) return { ok: false, msg: result.reason || '日常记账作废失败，请重试' };
    actions.bookVoided = true;
  } else {
    actions.bookVoided = !book || !!book.isVoided;
  }

  // 3. 会计账簿：原分录保留，追加一笔借贷方向相反的红字冲销分录。
  const autoSourceKey = text(rec.autoEntrySourceKey)
    || (requestKey ? `payreq-${requestKey}` : '');
  if (autoSourceKey) {
    const glKey = `general_ledger_entries_${owner}`;
    let glRows: any[] = readLocalRows(glKey);
    try {
      const snap = await hydrateGenericRecord(glKey, false);
      if (Array.isArray(snap.list)) glRows = snap.list;
    } catch { /* 保留本地镜像 */ }
    const original = glRows.filter((row: any) => text(row?.autoSourceKey) === autoSourceKey);
    const debit = original.find((row: any) => Number(row?.debitAmount) > 0);
    const credit = original.find((row: any) => Number(row?.creditAmount) > 0);
    if (debit && credit) {
      const reversalSource = `revoke-supplier-payment-${paymentKey}`;
      const voucher = writeAutoEntries(owner, {
        sourceKey: reversalSource,
        reversesAutoSourceKey: autoSourceKey,
        debitSubject: text(credit.subjectName || credit.subjectCode),
        creditSubject: text(debit.subjectName || debit.subjectCode),
        amount,
        summary: `撤销付款冲红-${supplierName}${text(requestRecord?.requestNo) ? `（${text(requestRecord?.requestNo)}）` : ''}`,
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

  // 4. 付款台账标记作废（保留原行和操作痕迹），再刷新本地供应商已付快照。
  const now = new Date().toISOString();
  const payResult = await mutateGenericRecordsAtomic(payKey, rows => {
    const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === paymentKey);
    if (idx < 0) throw Object.assign(new Error('付款台账记录不存在'), { nonRetryable: true });
    const old = rows[idx];
    const next = {
      ...old,
      voided: true,
      voidedAt: text(old.voidedAt) || now,
      voidedBy: text(old.voidedBy) || operator,
      voidReason: text(old.voidReason) || reason,
      paymentRequestKey: text(old.paymentRequestKey) || requestKey,
      bankTxnSourceKey: text(old.bankTxnSourceKey) || bankSourceKey,
      dailyBookKey: text(old.dailyBookKey) || text(book?.key || book?.id),
      autoEntrySourceKey: text(old.autoEntrySourceKey) || autoSourceKey,
      receiptInboxPaymentKey: text(old.receiptInboxPaymentKey) || text(inboxRow?.paymentKey) || requestKey,
      updatedAt: now,
    };
    const changed = JSON.stringify(next) !== JSON.stringify(old);
    if (changed) rows[idx] = next;
    return { rows, changed, result: null };
  });
  if (!payResult.ok) return { ok: false, msg: payResult.reason || '付款台账作废失败，请重试' };
  actions.paymentMarked = true;
  try { refreshSupplierPaid(owner, [supplierName]); } catch { /* 服务端统计稍后刷新 */ }

  // 5. 关联付款申请转为终态“已撤销”，保留审批与撤销痕迹，清空支付字段；不再自动退回待支付。
  if (requestRecord && text(requestRecord.status) === 'paid') {
    const revokeLog = {
      paymentKey,
      amount,
      revokedAt: now,
      revokedBy: operator,
      reason,
    };
    const reqResult = await mutateGenericRecordsAtomic(`payment_requests_${owner}`, rows => {
      const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === requestKey);
      if (idx < 0) return { rows, changed: false, result: null };
      if (text(rows[idx].status) !== 'paid') return { rows, changed: false, result: null };
      rows[idx] = {
        ...rows[idx],
        status: 'revoked',
        payer: '',
        payerName: '',
        paidAt: '',
        payAccount: '',
        payScreenshot: '',
        linkedBookKey: '',
        revokedAt: now,
        revokedBy: operator,
        revokeReason: reason,
        updatedAt: now,
        lastRevokedAt: now,
        lastRevokedBy: operator,
        lastRevocationReason: reason,
        revocationHistory: [
          ...(Array.isArray(rows[idx].revocationHistory) ? rows[idx].revocationHistory : []),
          { ...revokeLog, action: 'revoke-paid' },
        ],
      };
      return { rows, changed: true, result: null };
    });
    if (!reqResult.ok) return { ok: false, msg: reqResult.reason || '付款申请标记已撤销失败，请重试' };
    actions.requestReset = true;
  } else {
    actions.requestReset = true;
  }

  // 6. 撤回供应商尚未处理的待登记收款提醒。
  if (supplierUsername && inboxRow && inboxRow.handled !== true) {
    const ok = await markReceiptInboxHandled(supplierUsername, [inboxRow.key], 'revoke', operator);
    if (!ok) return { ok: false, msg: '本方账目已作废，但供应商端提醒撤回失败，请再次点击撤销补齐' };
    actions.inboxRetracted = true;
  } else {
    actions.inboxRetracted = true;
  }

  return {
    ok: true,
    alreadyRevoked: !!rec.voided,
    requestKey,
    actions,
  };
}
