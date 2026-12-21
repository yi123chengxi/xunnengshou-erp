import { v4 as uuidv4 } from 'uuid';
import { getGenericRecord } from '../database/generic-record-store';
import { store } from '../database/store';
import { genericRecordSnapshot, ensureGenericRecordsMigrated, syncGenericRecords } from './generic-sync';
import {
  getAnyPrintNotification,
  getPrintNotification,
  markPrintNotification,
  storePrintNotification,
} from './printNotificationInbox';
import { notifyPrintClients } from '../ws/print-ws';

const roundMoney = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;
const textOf = (value: unknown): string => String(value ?? '').trim();

const RECHARGE_URGENT_LIMIT_MS = 5 * 60 * 1000;
const RECHARGE_NORMAL_LIMIT_MS = 10 * 60 * 1000;
const RECHARGE_URGENT_AFTER_MS = 60 * 1000;
const isUrgentRechargePlatform = (platform: unknown): boolean => {
  const value = textOf(platform).toLowerCase();
  return !!value && (value.includes('拼多多') || value.includes('抖音'));
};

const rechargeCreatedAtMs = (row: any, recKey: string): number => {
  const explicit = Number(row?.createdAtMs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const stored = textOf(row?.createdAt);
  if (stored) {
    const numeric = Number(stored);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(stored);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const matched = /^rech-(\d{13})$/.exec(recKey);
  return matched ? Number(matched[1]) || 0 : 0;
};

const RECEIPT_KEY = (owner: string) => `recharge_record_${owner}`;
const BANK_KEY = (owner: string) => `pageData_finance_bank-account_${owner}`;
const DAILY_KEY = (owner: string) => `daily_bookkeeping_${owner}`;
const LEDGER_KEY = (owner: string) => `general_ledger_entries_${owner}`;
const SUBJECT_KEY = (owner: string) => `general_ledger_subjects_${owner}`;
const AUTO_SUBJECT_KEY = (owner: string) => `ledger_auto_subjects_${owner}`;
const SHOP_KEY = (owner: string) => `shop_info_${owner}`;

const rechargeLocks = new Map<string, Promise<void>>();

async function withRechargeLock<T>(owner: string, recKey: string, task: () => Promise<T>): Promise<T> {
  const lockKey = `${owner}\u0000${recKey}`;
  const previous = rechargeLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  rechargeLocks.set(lockKey, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (rechargeLocks.get(lockKey) === tail) rechargeLocks.delete(lockKey);
  }
}

async function loadGenericRow(key: string, owner: string, recKey: string): Promise<{ row: any; record: any } | null> {
  const target = await ensureGenericRecordsMigrated(key, owner);
  const row = await getGenericRecord(target.key, target.owner, recKey);
  if (!row || row.deleted) return null;
  try {
    return { row, record: JSON.parse(row.record_json) };
  } catch {
    return null;
  }
}

async function upsertGenericRow(
  key: string,
  owner: string,
  recKey: string,
  record: any,
  rowVersion: number,
  position = 0,
): Promise<void> {
  await syncGenericRecords({
    key,
    operationId: `pc-${uuidv4()}`,
    upserts: [{ ...record, key: recKey }],
    positions: { [recKey]: position },
    rowVersions: { [recKey]: Number(rowVersion) || 0 },
    baseVersion: Date.now(),
  });
}

async function listGenericRows(key: string, owner: string): Promise<any[]> {
  const target = await ensureGenericRecordsMigrated(key, owner);
  const rows = await genericRecordSnapshot(target.key, { limit: 20000, offset: 0 });
  return rows.list;
}

async function readLedgerMode(owner: string): Promise<'simple' | 'accounting'> {
  try {
    const row = await store.getDataset(`ledger_mode_${owner}`);
    let raw = String(row?.dataset_json || '').trim();
    try { raw = JSON.parse(raw); } catch { /* plain string */ }
    return raw === 'accounting' ? 'accounting' : 'simple';
  } catch {
    return 'simple';
  }
}

const FALLBACK_SUBJECTS = [
  { value: '销售费用', label: '6601 销售费用' },
  { value: '管理费用', label: '6602 管理费用' },
  { value: '财务费用', label: '6603 财务费用' },
  { value: '银行存款', label: '1002 银行存款' },
  { value: '库存现金', label: '1001 库存现金' },
  { value: '其他货币资金', label: '1012 其他货币资金' },
];

const SUBJECT_CODES: Record<string, { code: string; category: string }> = {
  '库存现金': { code: '1001', category: 'asset' },
  '银行存款': { code: '1002', category: 'asset' },
  '其他货币资金': { code: '1012', category: 'asset' },
  '销售费用': { code: '6601', category: 'expense' },
  '管理费用': { code: '6602', category: 'expense' },
  '财务费用': { code: '6603', category: 'expense' },
};

async function loadSubjectOptions(owner: string): Promise<Array<{ value: string; label: string }>> {
  let rows: any[] = [];
  try {
    const subjectRow = await store.getDataset(SUBJECT_KEY(owner));
    const parsed = subjectRow?.dataset_json ? JSON.parse(subjectRow.dataset_json) : [];
    rows = Array.isArray(parsed) ? parsed : [];
  } catch {
    rows = [];
  }
  if (!rows.length) return FALLBACK_SUBJECTS;
  const options = rows
    .filter(row => row && (row.name || row.code))
    .map(row => ({
      value: textOf(row.name || row.code),
      label: `${textOf(row.code)} ${textOf(row.name || row.code)}`.trim(),
    }));
  const seen = new Set(options.map(item => item.value));
  for (const fallback of FALLBACK_SUBJECTS) {
    if (!seen.has(fallback.value)) options.push(fallback);
  }
  return options;
}

async function loadSubjectMeta(owner: string, value: string): Promise<{ code: string; category: string }> {
  let rows: any[] = [];
  try {
    const subjectRow = await store.getDataset(SUBJECT_KEY(owner));
    const parsed = subjectRow?.dataset_json ? JSON.parse(subjectRow.dataset_json) : [];
    rows = Array.isArray(parsed) ? parsed : [];
  } catch {
    rows = [];
  }
  const hit = rows.find(row => textOf(row?.name) === value || textOf(row?.code) === value);
  if (hit) {
    return {
      code: textOf(hit.code),
      category: textOf(hit.category) || SUBJECT_CODES[value]?.category || 'asset',
    };
  }
  return SUBJECT_CODES[value] || { code: '', category: 'asset' };
}

async function ensureAutoSubjects(owner: string, names: string[]): Promise<void> {
  const wanted = Array.from(new Set(names.map(textOf).filter(Boolean)));
  if (!wanted.length) return;
  try {
    const row = await store.getDataset(SUBJECT_KEY(owner));
    let subjects: any[] = [];
    try {
      const parsed = row?.dataset_json ? JSON.parse(row.dataset_json) : [];
      if (Array.isArray(parsed)) subjects = parsed;
    } catch {
      return;
    }
    // 科目表尚未初始化时由账簿页面一次性写入完整默认科目，服务端不写半套科目。
    if (!subjects.length) return;
    const existingNames = new Set(subjects.map(item => textOf(item?.name)).filter(Boolean));
    const existingCodes = new Set(subjects.map(item => textOf(item?.code)).filter(Boolean));
    let changed = false;
    for (const name of wanted) {
      if (existingNames.has(name)) continue;
      const meta = SUBJECT_CODES[name] || { code: '', category: 'asset' };
      const maxCode = subjects
        .filter(item => textOf(item?.category) === meta.category)
        .reduce((max, item) => Math.max(max, Number(item?.code) || 0), 0);
      let code = meta.code;
      if (!code || existingCodes.has(code)) code = String(maxCode + 1);
      const direction = meta.category === 'liability' || meta.category === 'equity' || meta.category === 'revenue'
        ? 'credit'
        : 'debit';
      subjects.push({
        key: `LS-AUTO-${Date.now()}-${uuidv4().slice(0, 6)}`,
        code,
        name,
        category: meta.category,
        direction,
        parentId: '',
        auto: true,
      });
      existingNames.add(name);
      existingCodes.add(code);
      changed = true;
    }
    if (changed) {
      await store.forceUpsertDataset(SUBJECT_KEY(owner), JSON.stringify(subjects), owner, Date.now());
    }
    try {
      const autoRow = await store.getDataset(AUTO_SUBJECT_KEY(owner));
      let autoNames: string[] = [];
      try {
        const parsed = autoRow?.dataset_json ? JSON.parse(autoRow.dataset_json) : [];
        if (Array.isArray(parsed)) autoNames = parsed.map(textOf).filter(Boolean);
      } catch { /* ignore */ }
      const missing = wanted.filter(name => !autoNames.includes(name));
      if (missing.length) {
        await store.forceUpsertDataset(
          AUTO_SUBJECT_KEY(owner),
          JSON.stringify([...autoNames, ...missing]),
          owner,
          Date.now(),
        );
      }
    } catch { /* 自动科目保护名单失败不影响已写入科目 */ }
  } catch { /* 科目补充失败时仍保留原有兜底编码 */ }
}

const maskAccountNo = (value: unknown): string => {
  const raw = textOf(value).replace(/\s+/g, '');
  if (raw.length <= 8) return raw;
  return `${raw.slice(0, 4)} **** **** ${raw.slice(-4)}`;
};

async function isFinanceActor(owner: string, financePerson: unknown, actor: string): Promise<boolean> {
  const expected = textOf(financePerson);
  if (!expected || !actor) return false;
  if (expected === actor) return true;
  const users = await loadRegisteredUsers();
  const user = users.find((item: any) => textOf(item?.username) === actor);
  return user ? registeredUserAliases(user).includes(expected) : false;
}

async function loadRegisteredUsers(): Promise<any[]> {
  try {
    const registry = await store.getDataset('registeredUsers');
    const users = registry?.dataset_json ? JSON.parse(registry.dataset_json) : [];
    return Array.isArray(users) ? users : [];
  } catch {
    return [];
  }
}

function registeredUserAliases(user: any): string[] {
  return [user?.username, user?.displayName, user?.contactPerson, user?.companyName]
    .map(textOf)
    .filter(Boolean);
}

async function resolveRegisteredUsername(value: unknown): Promise<string> {
  const raw = textOf(value);
  if (!raw) return '';
  const users = await loadRegisteredUsers();
  const user = users.find((item: any) => registeredUserAliases(item).includes(raw));
  return textOf(user?.username) || raw;
}

async function displayNameForUser(username: string): Promise<string> {
  const users = await loadRegisteredUsers();
  const user = users.find((item: any) => textOf(item?.username) === username);
  return textOf(user?.displayName || user?.contactPerson) || username;
}

async function canHandleRecharge(owner: string, actor: string, recharge: any): Promise<boolean> {
  if (actor === owner) return true;
  return isFinanceActor(owner, recharge?.financePerson, actor);
}

const rechargeBackfillScopes = new Set<string>();

/**
 * 兼容升级前已存在、但尚未进入提醒收件箱的待支付充值单。
 * 每个账号范围在当前服务进程内只扫描一次，不拖慢后续 20 秒轮询。
 */
export async function backfillPendingRechargeNotifications(
  owner: string,
  actor: string,
  businessUrl: string,
): Promise<void> {
  const scope = `${owner}\u0000${actor === owner ? '__owner__' : actor}`;
  if (rechargeBackfillScopes.has(scope)) return;
  try {
    const rows = await listGenericRows(RECEIPT_KEY(owner), owner);
    const pendingRows = rows.filter(row => textOf(row?.status) === 'pending');
    if (!pendingRows.length) {
      rechargeBackfillScopes.add(scope);
      return;
    }
    const users = await loadRegisteredUsers();
    const actorUser = users.find((user: any) => textOf(user?.username) === actor);
    const actorAliases = actorUser ? registeredUserAliases(actorUser) : [actor];
    for (const row of pendingRows) {
      if (actor !== owner) {
        const financePerson = textOf(row.financePerson);
        if (!financePerson || !actorAliases.includes(financePerson)) continue;
      }
      const recKey = textOf(row.key || row.id);
      if (!recKey) continue;
      const id = `recharge:${recKey}`;
      const existingNotice = await getAnyPrintNotification(owner, id);
      if (existingNotice && existingNotice.status !== 'pending') continue;

      const financePerson = textOf(row.financePerson);
      const financeUser = users.find((user: any) => registeredUserAliases(user).includes(financePerson));
      const recipient = textOf(financeUser?.username) || financePerson || owner;
      const applicant = textOf(row.applicant);
      const applicantUser = users.find((user: any) => registeredUserAliases(user).includes(applicant));
      const applicantName = textOf(applicantUser?.displayName || applicantUser?.contactPerson) || applicant;
      const amount = Number(row.amount) || 0;
      const shopName = textOf(row.shopName);
      const platform = textOf(row.platform);
      const urgent = isUrgentRechargePlatform(platform);
      const createdAtMs = rechargeCreatedAtMs(row, recKey) || Date.now();
      const deadlineAt = createdAtMs + (urgent ? RECHARGE_URGENT_LIMIT_MS : RECHARGE_NORMAL_LIMIT_MS);
      if (deadlineAt <= Date.now()) {
        if (existingNotice) {
          try { await markPrintNotification(owner, owner, id, 'dismissed'); } catch { /* ignore */ }
        }
        continue;
      }
      await storePrintNotification(owner, recipient, {
        id,
        title: `【充值审批】${shopName}`,
        body: `${shopName} 申请充值 ¥${amount.toFixed(2)}，请及时处理`,
        createdAt: createdAtMs,
        data: {
          type: 'recharge',
          recordKey: recKey,
          shopName,
          amount,
          applicant: applicantName,
          platform,
          deadlineAt,
          escalateAt: urgent ? createdAtMs + RECHARGE_URGENT_AFTER_MS : 0,
          url: businessUrl,
        },
      });
    }
    rechargeBackfillScopes.add(scope);
  } catch (error: any) {
    console.warn('[print] 待支付充值提醒补录失败:', error?.message || error);
  }
}

async function applyBankDebit(
  owner: string,
  accountKey: string,
  rechargeKey: string,
  amount: number,
  operator: string,
  time: string,
  shopName: string,
): Promise<{ account: any; created: boolean }> {
  const key = BANK_KEY(owner);
  const target = await ensureGenericRecordsMigrated(key, owner);
  const sourceKey = `recharge-payment:${rechargeKey}`;
  const absoluteAmount = Math.abs(Number(amount) || 0);
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await getGenericRecord(target.key, target.owner, accountKey);
    if (!row || row.deleted) throw Object.assign(new Error('付款银行账户不存在'), { status: 404 });
    const account = JSON.parse(row.record_json);
    const transactions = Array.isArray(account.transactions) ? account.transactions.map((item: any) => ({ ...item })) : [];
    const existing = transactions.find((item: any) => item?.sourceKey === sourceKey);
    if (existing && !existing.voided) return { account, created: false };
    const balance = roundMoney(Number(account.balance || 0) - absoluteAmount);
    if (existing) {
      // 充值撤回后再次确认支付：复用原流水键，避免同一来源出现两条流水。
      Object.assign(existing, {
        time,
        type: 'out',
        amount: absoluteAmount,
        balanceAfter: balance,
        person: operator,
        remark: `充值支出 — ${shopName} ¥${absoluteAmount.toFixed(2)}`.trim(),
        voided: false,
        voidedAt: '',
        createdAt: existing.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    } else {
      transactions.unshift({
        key: `txn-src-${sourceKey.replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 150)}`,
        time,
        type: 'out',
        amount: absoluteAmount,
        balanceAfter: balance,
        counterparty: '',
        orderNo: '',
        orderId: '',
        voucherNo: '',
        sourceKey,
        person: operator,
        remark: `充值支出 — ${shopName} ¥${absoluteAmount.toFixed(2)}`.trim(),
        voided: false,
        createdAt: new Date().toISOString(),
      });
    }
    const next = {
      ...account,
      transactions,
      balance,
      updatedAtTs: Date.now(),
    };
    try {
      await upsertGenericRow(key, owner, accountKey, next, Number(row.updated_at) || 0, Number(row.sort_order) || 0);
      return { account: next, created: true };
    } catch (error: any) {
      if (attempt >= 4) throw error;
    }
  }
  throw Object.assign(new Error('银行流水写入失败'), { status: 500 });
}

async function voidBankDebit(owner: string, accountKey: string, rechargeKey: string): Promise<boolean> {
  const key = BANK_KEY(owner);
  const target = await ensureGenericRecordsMigrated(key, owner);
  const sourceKey = `recharge-payment:${rechargeKey}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await getGenericRecord(target.key, target.owner, accountKey);
    if (!row || row.deleted) return false;
    const account = JSON.parse(row.record_json);
    const transactions = Array.isArray(account.transactions) ? account.transactions.map((item: any) => ({ ...item })) : [];
    const txn = transactions.find((item: any) => item?.sourceKey === sourceKey && !item.voided);
    if (!txn) return true;
    txn.voided = true;
    txn.voidedAt = new Date().toISOString();
    const balance = roundMoney(Number(account.balance || 0) + Math.abs(Number(txn.amount) || 0));
    try {
      await upsertGenericRow(
        key,
        owner,
        accountKey,
        { ...account, transactions, balance, updatedAtTs: Date.now() },
        Number(row.updated_at) || 0,
        Number(row.sort_order) || 0,
      );
      return true;
    } catch {
      if (attempt >= 3) return false;
    }
  }
  return false;
}

async function writeDailyBookkeeping(owner: string, recharge: any, bank: any, operator: string): Promise<boolean> {
  const key = DAILY_KEY(owner);
  const recKey = `bk-rech-${recharge.key}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const target = await ensureGenericRecordsMigrated(key, owner);
      const currentRow = await getGenericRecord(target.key, target.owner, recKey);
      const existing = currentRow && !currentRow.deleted ? JSON.parse(currentRow.record_json) : null;
      const snapshot = await genericRecordSnapshot(target.key, { limit: 500, offset: 0 });
      const today = new Date().toISOString().slice(0, 10);
      const prefix = `PZ-${today.replace(/-/g, '')}`;
      const usedVoucherNos = new Set(
        snapshot.list
          .map((row: any) => String(row?.voucherNo || ''))
          .filter(Boolean),
      );
      let voucherSeq = 1;
      let nextVoucherNo = `${prefix}-${String(voucherSeq).padStart(3, '0')}`;
      while (usedVoucherNos.has(nextVoucherNo)) {
        voucherSeq += 1;
        nextVoucherNo = `${prefix}-${String(voucherSeq).padStart(3, '0')}`;
      }
      const record = {
        ...(existing || {}),
        key: recKey,
        voucherNo: existing?.voucherNo || nextVoucherNo,
        bookDate: today,
        bookType: '支出',
        category: '销售费用-广告推广费',
        amount: Math.abs(Number(recharge.amount) || 0),
        counterparty: recharge.shopName || '',
        remark: `充值-${recharge.shopName || ''}（确认支付）`,
        person: operator,
        payAccount: bank?.name || bank?.shortName || '',
        payAccountKey: String(bank?.key || bank?.id || ''),
        payBank: bank ? `${bank.bankName || ''}${bank.branchName ? `(${bank.branchName})` : ''}` : '',
        bankTxnSourceKey: `recharge-payment:${recharge.key}`,
        image: '',
        isPersonalAdvance: false,
        isReturn: false,
        advanceRecvAccount: '',
        linkedReimbursementKey: '',
        linkedRechargeKey: recharge.key,
        isVoided: false,
        createdAt: existing?.createdAt || new Date().toISOString(),
      };
      await upsertGenericRow(key, owner, recKey, record, Number(currentRow?.updated_at) || 0, Number(currentRow?.sort_order) || 0);
      return true;
    } catch {
      if (attempt >= 2) return false;
      await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
    }
  }
  return false;
}

async function writeAccountingEntries(
  owner: string,
  recharge: any,
  debitSubject: string,
  creditSubject: string,
  operator: string,
): Promise<boolean> {
  const mode = await readLedgerMode(owner);
  if (mode !== 'accounting') return true;
  const key = LEDGER_KEY(owner);
  const sourceKey = `recharge-${recharge.key}`;
  const amount = Math.abs(Number(recharge.amount) || 0);
  if (amount <= 0 || !debitSubject || !creditSubject) return false;
  await ensureAutoSubjects(owner, [debitSubject, creditSubject]);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ensureGenericRecordsMigrated(key, owner);
      const snapshot = await genericRecordSnapshot(key, { limit: 20000, offset: 0 });
      const rows: any[] = snapshot.list;
      const existingSourceRows = rows.filter((row: any) => row?.autoSourceKey === sourceKey);
      const oldDebit = existingSourceRows.find((row: any) => String(row?.key || '').endsWith('-dr'));
      const oldCredit = existingSourceRows.find((row: any) => String(row?.key || '').endsWith('-cr'));
      const cleaned = rows.filter((row: any) => row?.autoSourceKey !== sourceKey);
      const date = new Date().toISOString().slice(0, 10);
      const prefix = `PZ-${date.replace(/-/g, '')}`;
      const usedVoucherNos = new Set(
        cleaned
          .map((row: any) => String(row?.voucherNo || ''))
          .filter(Boolean),
      );
      let voucherSeq = 1;
      let nextVoucherNo = `${prefix}-${String(voucherSeq).padStart(3, '0')}`;
      while (usedVoucherNos.has(nextVoucherNo)) {
        voucherSeq += 1;
        nextVoucherNo = `${prefix}-${String(voucherSeq).padStart(3, '0')}`;
      }
      const voucherNo = oldDebit?.voucherNo || oldCredit?.voucherNo || nextVoucherNo;
      const base = {
        date,
        voucherNo,
        description: `${recharge.shopName || ''}+推广广告费`,
        debitAmount: 0,
        creditAmount: 0,
        auto: true,
        autoSourceKey: sourceKey,
        bookkeeper: operator,
        auditor: '',
        cashier: operator,
      };
      const debit = await loadSubjectMeta(owner, debitSubject);
      const credit = await loadSubjectMeta(owner, creditSubject);
      const debitKey = `auto-${sourceKey}-dr`;
      const creditKey = `auto-${sourceKey}-cr`;
      const upserts = [
        { ...base, key: debitKey, subjectCode: debit.code, subjectName: debitSubject, category: debit.category, debitAmount: amount },
        { ...base, key: creditKey, subjectCode: credit.code, subjectName: creditSubject, category: credit.category, creditAmount: amount },
      ];
      const targetKeys = new Set([debitKey, creditKey]);
      const strayKeys = existingSourceRows
        .map((row: any) => String(row?.key || ''))
        .filter(recKey => recKey && !targetKeys.has(recKey));
      const rowVersions: Record<string, number> = {};
      const positions: Record<string, number> = {};
      for (const row of upserts) {
        const version = snapshot.recordVersions[row.key];
        if (version !== undefined) rowVersions[row.key] = Number(version) || 0;
        positions[row.key] = snapshot.sortOrders[row.key] ?? (row.key === debitKey ? 0 : 1);
      }
      await syncGenericRecords({
        key,
        operationId: `pc-ledger-${uuidv4()}`,
        upserts,
        deletes: strayKeys,
        positions,
        rowVersions,
        baseVersion: Date.now(),
      });
      return true;
    } catch {
      if (attempt >= 2) return false;
      await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
    }
  }
  return false;
}

export async function getPrintNotificationDetail(
  owner: string,
  actor: string,
  id: string,
): Promise<{ notification: any; form: any } | null> {
  const notification = await getPrintNotification(owner, actor, id);
  if (!notification) return null;
  const type = textOf(notification.data?.type);
  const recKey = textOf(notification.data?.recordKey);
  if (type !== 'recharge') {
    let receipt: any = null;
    let shop: any = null;
    let reimbursement: any = null;
    if (recKey && (type === 'recharge-paid' || type === 'recharge-rejected')) {
      receipt = (await loadGenericRow(RECEIPT_KEY(owner), owner, recKey))?.record || null;
    }
    if (recKey && (type === 'withdraw-task' || type === 'inventory-task' || type === 'sales-task')) {
      shop = (await loadGenericRow(SHOP_KEY(owner), owner, recKey))?.record || null;
    }
    if (recKey && (type === 'reimbursement-review' || type === 'reimbursement-pay')) {
      reimbursement = (await loadGenericRow(`reimbursement_${owner}`, owner, recKey))?.record || null;
    }
    const summary: Array<{ label: string; value: string }> = [];
    const add = (label: string, value: unknown) => {
      const text = textOf(value);
      if (text) summary.push({ label, value: text });
    };
    if (receipt) {
      add('店铺名称', receipt.shopName);
      add('店铺编号', receipt.shopCode);
      add('所属平台', receipt.platform);
      add('充值金额', `¥${(Number(receipt.amount) || 0).toFixed(2)}`);
      add('申请状态', receipt.status === 'paid' ? '已支付' : receipt.status === 'rejected' ? '已驳回' : receipt.status === 'pending' ? '待支付' : receipt.status);
      add('申请人', notification.data?.applicant || receipt.applicant);
      add('申请时间', receipt.createdAt);
      add('支付时间', receipt.paidAt);
      add('付款账户', receipt.accountName);
      add('开户银行', receipt.bankName);
      add('驳回原因', receipt.rejectReason);
      add('财务负责人', receipt.financePerson);
    } else if (reimbursement) {
      const reimStatus = textOf(reimbursement.status);
      add('报销编号', reimbursement.reimbursementNo || recKey);
      add('报销标题', reimbursement.title || reimbursement.category);
      add('费用分类', reimbursement.category);
      add('报销金额', `¥${(Number(reimbursement.amount) || 0).toFixed(2)}`);
      add('申请人', reimbursement.applicantName || reimbursement.applicant || notification.data?.applicant);
      add('申请日期', reimbursement.applyDate);
      add('当前状态', reimStatus === 'pending_review' ? '待审核'
        : reimStatus === 'approved' || reimStatus === 'pending_payment' ? '待支付'
          : reimStatus === 'paid' ? '已支付'
            : reimStatus === 'rejected' ? '已拒绝'
              : reimStatus === 'cancelled' ? '已取消' : reimStatus);
      add('审核人', reimbursement.financeReviewer);
      add('审核意见', reimbursement.financeComment);
    } else if (shop) {
      add('店铺名称', shop.shopName || notification.data?.shopName);
      add('店铺编号', shop.accountId || shop.shopCode);
      add('所属平台', shop.platform);
      add('负责人', shop.person);
      add('任务类型', type === 'withdraw-task' ? '提现任务' : type === 'inventory-task' ? '盘点任务' : '销售额统计任务');
      add('提醒内容', notification.body);
    } else {
      add('店铺名称', notification.data?.shopName);
      add('金额', notification.data?.amount ? `¥${(Number(notification.data.amount) || 0).toFixed(2)}` : '');
      add('申请人', notification.data?.applicant || notification.data?.applicantName);
      add('提醒内容', notification.body);
    }
    return {
      notification,
      form: {
        kind: type || 'notice',
        actionable: false,
        title: notification.title,
        body: notification.body,
        url: textOf(notification.data?.url),
        summary,
        image: receipt?.qrcode
          || reimbursement?.receivingAccountImage
          || (Array.isArray(reimbursement?.receipts) ? reimbursement.receipts[0] : '')
          || '',
        recordKey: recKey,
        status: receipt?.status || '',
      },
    };
  }
  const current = recKey ? await loadGenericRow(RECEIPT_KEY(owner), owner, recKey) : null;
  if (!current) {
    return {
      notification,
      form: { kind: 'recharge', actionable: false, missing: true, message: '充值申请不存在或已删除' },
    };
  }
  const record = current.record;
  if (!(await canHandleRecharge(owner, actor, record))) {
    throw Object.assign(new Error('只有指定财务负责人或主账号可以查看并处理该充值表单'), { status: 403 });
  }
  const banks = await listGenericRows(BANK_KEY(owner), owner);
  const subjects = await loadSubjectOptions(owner);
  const ledgerMode = await readLedgerMode(owner);
  return {
    notification,
    form: {
      kind: 'recharge',
      actionable: record.status === 'pending',
      recordKey: recKey,
      fields: {
        shopName: record.shopName || '',
        shopCode: record.shopCode || '',
        platform: record.platform || '',
        amount: Number(record.amount) || 0,
        applicant: notification.data?.applicant || notification.data?.applicantName || record.applicant || '',
        createdAt: record.createdAt || '',
        financePerson: record.financePerson || '',
        status: record.status || '',
      },
      image: record.qrcode || '',
      banks: banks
        .filter((bank: any) => bank && bank.status !== 'disabled' && bank.status !== '冻结')
        .map((bank: any) => ({
          key: String(bank.key || bank.id || ''),
          name: bank.name || bank.shortName || '',
          bankName: bank.bankName || '',
          branchName: bank.branchName || '',
          accountNoMasked: maskAccountNo(bank.bankAccountNo),
          balance: Number(bank.balance) || 0,
        }))
        .filter((bank: any) => !!bank.key),
      ledgerMode,
      accounting: ledgerMode === 'accounting',
      subjects,
      defaultDebitSubject: '销售费用',
      defaultCreditSubject: '银行存款',
    },
  };
}

export async function confirmRechargeFromPrintClient(
  owner: string,
  actor: string,
  id: string,
  input: { bankAccountKey?: string; debitSubject?: string; creditSubject?: string },
): Promise<any> {
  const initialNotification = await getPrintNotification(owner, actor, id);
  if (!initialNotification) throw Object.assign(new Error('通知不存在或无权处理'), { status: 404 });
  if (textOf(initialNotification.data?.type) !== 'recharge') {
    throw Object.assign(new Error('该通知不支持确认支付'), { status: 400 });
  }
  const recKey = textOf(initialNotification.data?.recordKey);
  if (!recKey) throw Object.assign(new Error('缺少充值记录'), { status: 400 });

  return withRechargeLock(owner, recKey, async () => {
    const notification = await getPrintNotification(owner, actor, id);
    if (!notification) throw Object.assign(new Error('通知不存在或无权处理'), { status: 404 });
    const current = await loadGenericRow(RECEIPT_KEY(owner), owner, recKey);
    if (!current) throw Object.assign(new Error('充值申请不存在'), { status: 404 });
    const recharge = current.record;
    if (!(await canHandleRecharge(owner, actor, recharge))) {
      throw Object.assign(new Error('只有指定财务负责人或主账号可以确认该充值支付'), { status: 403 });
    }
    const inputBankKey = textOf(input.bankAccountKey);
    const operator = actor;
    const bookkeeper = await displayNameForUser(
      recharge.status === 'paid' && textOf(recharge.operator) ? textOf(recharge.operator) : actor,
    );
    const nowText = new Date().toLocaleString('zh-CN');
    const debitSubject = textOf(input.debitSubject) || '销售费用';
    const creditSubject = textOf(input.creditSubject) || '银行存款';
    const warnings: string[] = [];

    if (recharge.status === 'paid') {
      let bookOk = true;
      let ledgerOk = true;
      const paidBankKey = textOf(recharge.bankAccountKey) || inputBankKey;
      const paidBankRow = paidBankKey ? await loadGenericRow(BANK_KEY(owner), owner, paidBankKey) : null;
      if (paidBankRow) {
        try {
          await applyBankDebit(
            owner,
            paidBankKey,
            recKey,
            Number(recharge.amount) || 0,
            textOf(recharge.operator) || operator,
            textOf(recharge.paidAt) || nowText,
            textOf(recharge.shopName),
          );
        } catch {
          warnings.push('付款银行流水未能复核');
        }
        bookOk = await writeDailyBookkeeping(owner, recharge, paidBankRow.record, bookkeeper);
        ledgerOk = await writeAccountingEntries(owner, recharge, debitSubject, creditSubject, bookkeeper);
      } else {
        warnings.push('原付款账户已不存在，无法复核银行流水');
      }
      try {
        await markPrintNotification(owner, actor, id, 'done');
      } catch {
        warnings.push('提醒状态更新失败');
      }
      if (!bookOk || !ledgerOk) warnings.push('记账写入未全部确认，请刷新财务页面检查');
      return {
        ok: true,
        alreadyPaid: true,
        status: 'paid',
        recordKey: recKey,
        bookkeeping: bookOk,
        accounting: ledgerOk,
        warning: warnings.join('；'),
      };
    }

    if (recharge.status !== 'pending') {
      throw Object.assign(new Error(`当前状态为 ${recharge.status || '未知'}，不能确认支付`), { status: 409 });
    }
    if (!inputBankKey) throw Object.assign(new Error('请选择付款账户'), { status: 400 });
    const amount = Math.abs(Number(recharge.amount) || 0);
    if (!(amount > 0)) throw Object.assign(new Error('充值金额无效，不能确认支付'), { status: 400 });
    const bankRow = await loadGenericRow(BANK_KEY(owner), owner, inputBankKey);
    if (!bankRow) throw Object.assign(new Error('付款银行账户不存在'), { status: 404 });
    if (bankRow.record.status === 'disabled' || bankRow.record.status === '冻结') {
      throw Object.assign(new Error('该付款银行账户已停用，不能用于支付'), { status: 409 });
    }

    const originalBank = bankRow.record;
    const debit = await applyBankDebit(
      owner,
      inputBankKey,
      recKey,
      amount,
      operator,
      nowText,
      textOf(recharge.shopName),
    );
    const paid = {
      ...recharge,
      status: 'paid',
      operator,
      accountName: originalBank?.name || originalBank?.shortName || '',
      bankName: originalBank
        ? `${originalBank.bankName || ''}${originalBank.branchName ? `(${originalBank.branchName})` : ''}`
        : '',
      bankAccountNo: originalBank?.bankAccountNo || '',
      bankAccountKey: inputBankKey,
      paidAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      updatedAt: nowText,
    };
    let finalRecharge = paid;
    let finalBank = originalBank;
    let alreadyPaidByOther = false;
    try {
      await upsertGenericRow(
        RECEIPT_KEY(owner),
        owner,
        recKey,
        paid,
        Number(current.row.updated_at) || 0,
        Number(current.row.sort_order) || 0,
      );
    } catch {
      const latest = await loadGenericRow(RECEIPT_KEY(owner), owner, recKey);
      if (!latest || latest.record.status !== 'paid') {
        if (debit.created) await voidBankDebit(owner, inputBankKey, recKey);
        throw Object.assign(new Error('充值状态保存失败，银行流水已自动撤回'), { status: 409 });
      }
      alreadyPaidByOther = true;
      const latestBankKey = textOf(latest.record.bankAccountKey) || inputBankKey;
      if (debit.created && latestBankKey !== inputBankKey) {
        await voidBankDebit(owner, inputBankKey, recKey);
      }
      const latestBankRow = await loadGenericRow(BANK_KEY(owner), owner, latestBankKey);
      finalRecharge = latest.record;
      finalBank = latestBankRow?.record || originalBank;
    }

    const bookOk = await writeDailyBookkeeping(owner, finalRecharge, finalBank, bookkeeper);
    const ledgerOk = await writeAccountingEntries(owner, finalRecharge, debitSubject, creditSubject, bookkeeper);
    try {
      await markPrintNotification(owner, actor, id, 'done');
    } catch {
      warnings.push('提醒状态更新失败');
    }

    const applicant = await resolveRegisteredUsername(finalRecharge.applicant);
    if (!alreadyPaidByOther && applicant) {
      const paidNotice = {
        id: `recharge-paid:${recKey}`,
        title: `【充值已支付】${finalRecharge.shopName || ''}`,
        body: `${finalRecharge.shopName || ''} 充值 ¥${Number(finalRecharge.amount || 0).toFixed(2)} 已由财务确认支付`,
        createdAt: Date.now(),
        data: {
          type: 'recharge-paid',
          recordKey: recKey,
          eventId: textOf(finalRecharge.paidAt) || new Date().toISOString(),
          shopName: finalRecharge.shopName || '',
          amount: Number(finalRecharge.amount) || 0,
          url: notification.data?.url || '',
        },
      };
      try {
        const stored = await storePrintNotification(owner, applicant, paidNotice);
        if (stored.shouldBroadcast) notifyPrintClients(applicant, stored.notification);
      } catch {
        warnings.push('申请人已支付提醒发送失败');
      }
    }
    if (!bookOk || !ledgerOk) warnings.push('支付已完成，但记账写入未全部确认，请刷新财务页面检查');

    return {
      ok: true,
      alreadyPaid: alreadyPaidByOther || undefined,
      status: 'paid',
      recordKey: recKey,
      bookkeeping: bookOk,
      accounting: ledgerOk,
      warning: warnings.join('；'),
    };
  });
}
