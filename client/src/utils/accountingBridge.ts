// 会计账薄桥接工具：账薄模式互斥开关 + 业务单据自动生成会计分录 + 银行账户明细写入
// 模式：'simple' 简易账薄版本（修改前行为）；'accounting' 会计账薄版本（启用借/贷科目与自动分录联动）
import { mutateGenericRecordsAtomic } from './genericRecordApi';

export type LedgerMode = 'simple' | 'accounting';

export const getLedgerMode = (owner: string): LedgerMode => {
  try {
    const v = localStorage.getItem(`ledger_mode_${owner}`);
    return v === 'accounting' ? 'accounting' : 'simple';
  } catch { return 'simple'; }
};

export const setLedgerMode = (owner: string, mode: LedgerMode): void => {
  try { localStorage.setItem(`ledger_mode_${owner}`, mode); } catch { /* ignore */ }
};

export const isAccountingMode = (owner: string): boolean => getLedgerMode(owner) === 'accounting';

// ==================== 会计分录自动写入 ====================

interface AutoEntryOpts {
  sourceKey: string;        // 业务来源幂等键（同键重写时先删旧分录）
  reversesAutoSourceKey?: string; // 冲红分录：标记被冲销的原业务来源键；原业务重做时自动清掉旧冲红
  debitSubject: string;     // 借方科目名称
  creditSubject: string;    // 贷方科目名称
  amount: number;
  summary: string;          // 摘要
  date?: string;            // YYYY-MM-DD，默认当天
  bookkeeper?: string;      // 记账人
  auditor?: string;         // 审核人
  cashier?: string;         // 出纳
}

const loadJson = (key: string): any[] => {
  try { const raw = localStorage.getItem(key); const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; }
};
const saveJson = (key: string, val: any[]): void => {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ }
};

// 预置科目兜底（科目表未初始化时按名称解析）
const FALLBACK_SUBJECTS: Record<string, { code: string; category: string }> = {
  '库存现金': { code: '1001', category: 'asset' },
  '银行存款': { code: '1002', category: 'asset' },
  '其他货币资金': { code: '1012', category: 'asset' },
  '应收票据': { code: '1121', category: 'asset' },
  '应收账款': { code: '1122', category: 'asset' },
  '预付账款': { code: '1123', category: 'asset' },
  '原材料': { code: '1401', category: 'asset' },
  '库存商品': { code: '1405', category: 'asset' },
  '应付账款': { code: '2201', category: 'liability' },
  '预收账款': { code: '2202', category: 'liability' },
  '应付职工薪酬': { code: '2211', category: 'liability' },
  '应交税费': { code: '2221', category: 'liability' },
  '实收资本': { code: '4001', category: 'equity' },
  '本年利润': { code: '4103', category: 'equity' },
  '主营业务收入': { code: '6001', category: 'revenue' },
  '其他业务收入': { code: '6051', category: 'revenue' },
  '主营业务成本': { code: '6401', category: 'expense' },
  '销售费用': { code: '6601', category: 'expense' },
  '管理费用': { code: '6602', category: 'expense' },
  '财务费用': { code: '6603', category: 'expense' },
};

// ==================== 自动记账科目：自动创建 + 禁止改删 ====================

/** 自动记账使用过的科目名称名单（存储键 ledger_auto_subjects_<owner>）：命中名单的科目缺失时自动创建，且禁止修改/删除 */
export const loadAutoSubjectNames = (owner: string): string[] => {
  try { const v = JSON.parse(localStorage.getItem(`ledger_auto_subjects_${owner}`) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};
const saveAutoSubjectNames = (owner: string, names: string[]): void => {
  try { localStorage.setItem(`ledger_auto_subjects_${owner}`, JSON.stringify(names)); } catch { /* ignore */ }
};

/** 自动记账科目缺失时在科目表中创建：编码/类别优先取预置兑底，否则同类别最大编码+1 */
const ensureAutoSubject = (owner: string, name: string): void => {
  if (!name) return;
  const subjectKey = `general_ledger_subjects_${owner}`;
  const subjects = loadJson(subjectKey);
  const names = loadAutoSubjectNames(owner);
  if (!names.includes(name)) { names.push(name); saveAutoSubjectNames(owner, names); }
  if (subjects.some((s: any) => s.name === name)) return;
  const fb = FALLBACK_SUBJECTS[name];
  const category = fb?.category || 'asset';
  const maxCode = subjects.filter((s: any) => s.category === category).reduce((m: number, s: any) => Math.max(m, Number(s.code) || 0), 0);
  let code = fb?.code || '';
  if (!code || subjects.some((s: any) => s.code === code)) code = String(maxCode + 1);
  const direction = category === 'liability' || category === 'equity' || category === 'revenue' ? 'credit' : 'debit';
  subjects.push({
    key: `LS-AUTO-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    code, name, category, direction, parentId: '', auto: true,
  });
  saveJson(subjectKey, subjects);
};

export const resolveSubject = (owner: string, name: string): { code: string; name: string; category: string } => {
  const subjects = loadJson(`general_ledger_subjects_${owner}`);
  const hit = subjects.find((s: any) => s.name === name || s.code === name);
  if (hit) return { code: hit.code, name: hit.name, category: hit.category };
  const fb = FALLBACK_SUBJECTS[name];
  return { code: fb?.code || '', name, category: fb?.category || 'asset' };
};

// 科目下拉选项（供各弹窗借/贷 Select 使用）
export const loadSubjectOptions = (owner: string): { value: string; label: string }[] => {
  const subjects = loadJson(`general_ledger_subjects_${owner}`);
  if (subjects.length > 0) return subjects.map((s: any) => ({ value: s.name, label: `${s.code} ${s.name}` }));
  return Object.keys(FALLBACK_SUBJECTS).map(n => ({ value: n, label: `${FALLBACK_SUBJECTS[n].code} ${n}` }));
};

// 科目下拉快速检索：label 形如 "1002 银行存款"，同时匹配科目编号与名称
export const subjectFilterOption = (input: string, opt?: { label?: unknown }): boolean =>
  String((opt as { label?: unknown } | undefined)?.label ?? '').toLowerCase().includes(String(input || '').trim().toLowerCase());

const nextVoucherNo = (entries: any[], date: string): string => {
  const prefix = `PZ-${date.replace(/-/g, '')}`;
  const used = new Set(entries.map((e: any) => e.voucherNo).filter((v: string) => v && v.startsWith(prefix)));
  let n = used.size + 1;
  let no = `${prefix}-${String(n).padStart(3, '0')}`;
  while (used.has(no)) { n += 1; no = `${prefix}-${String(n).padStart(3, '0')}`; }
  return no;
};

/**
 * 写入一对自动会计分录（借方一条 + 贷方一条，共享凭证号）。
 * 同一 sourceKey 重复触发时先删除旧分录再写入（幂等）。
 * 返回凭证号；金额非法时返回空串不写入。
 */
export const writeAutoEntries = (owner: string, opts: AutoEntryOpts): string => {
  const amt = Math.abs(Number(opts.amount) || 0);
  if (amt <= 0 || !opts.debitSubject || !opts.creditSubject) return '';
  // 自动记账用到的科目：缺失时自动在科目表创建，并纳入禁止改删名单
  ensureAutoSubject(owner, opts.debitSubject);
  ensureAutoSubject(owner, opts.creditSubject);
  const entryKey = `general_ledger_entries_${owner}`;
  const entries = loadJson(entryKey);
  // 幂等：先移除同来源旧分录；重做原业务时同时清掉它之前的冲红分录，避免重复确认后净额被旧冲红抵消
  const cleaned = entries.filter((e: any) =>
    e.autoSourceKey !== opts.sourceKey
    && !(opts.reversesAutoSourceKey && e.reversesAutoSourceKey === opts.reversesAutoSourceKey)
    && !(e.reversesAutoSourceKey && e.reversesAutoSourceKey === opts.sourceKey));
  const date = opts.date || new Date().toISOString().slice(0, 10);
  const voucherNo = nextVoucherNo(cleaned, date);
  const d = resolveSubject(owner, opts.debitSubject);
  const c = resolveSubject(owner, opts.creditSubject);
  const base = {
    date, voucherNo, description: opts.summary,
    debitAmount: 0, creditAmount: 0,
    auto: true, autoSourceKey: opts.sourceKey,
    ...(opts.reversesAutoSourceKey ? { reversesAutoSourceKey: opts.reversesAutoSourceKey } : {}),
    bookkeeper: opts.bookkeeper || '',
    auditor: opts.auditor || '',
    cashier: opts.cashier || '',
  };
  cleaned.unshift(
    { ...base, key: `auto-${opts.sourceKey}-dr`, subjectCode: d.code, subjectName: d.name, category: d.category, debitAmount: amt },
    { ...base, key: `auto-${opts.sourceKey}-cr`, subjectCode: c.code, subjectName: c.name, category: c.category, creditAmount: amt },
  );
  saveJson(entryKey, cleaned);
  return voucherNo;
};

/** 删除指定来源的自动分录（业务状态回退时调用），返回是否删除了分录 */
export const removeAutoEntries = (owner: string, sourceKey: string): boolean => {
  const entryKey = `general_ledger_entries_${owner}`;
  const entries = loadJson(entryKey);
  const kept = entries.filter((e: any) => e.autoSourceKey !== sourceKey);
  if (kept.length === entries.length) return false;
  saveJson(entryKey, kept);
  return true;
};

// ==================== 银行账户明细写入 ====================

/**
 * 定位银行账户：唯一键 key 优先，户名兜底。
 * 同一公司名下常有多个银行账户（户名完全相同、账号不同），只按户名 find-first 会命中列表第一条，
 * 导致明细写入/删除落到错误账户，因此调用方有 key 时必须传 key。
 */
const findBankIndex = (bas: any[], accountName: string, accountKey?: string): number => {
  const key = String(accountKey || '').trim();
  if (key) {
    const i = bas.findIndex((b: any) => String(b.key || b.id || '') === key);
    if (i >= 0) return i;
  }
  const name = String(accountName || '').trim();
  if (!name) return -1;
  return bas.findIndex((b: any) => (b.name || b.shortName || '') === name);
};

/** 银行账户是否存在（key 优先，其次户名）：用于区分“本就不该有流水”与“流水回滚失败” */
export const hasBankAccount = (owner: string, accountName: string, accountKey?: string): boolean =>
  findBankIndex(loadJson(`pageData_finance_bank-account_${owner}`), accountName, accountKey) >= 0;

export interface BankTransactionEntry {
  accountName: string;
  accountKey?: string;
  accountNo?: string;
  type: 'in' | 'out';
  amount: number;
  remark: string;
  person?: string;
  time?: string;
  sourceKey?: string;
  voucherNo?: string;
  orderNo?: string;
  orderId?: string;
  counterparty?: string;
}

export interface BankTransactionWriteResult {
  ok: boolean;
  changed: boolean;
  duplicate?: boolean;
  reason?: string;
}

export interface BankTransactionVoidSelector {
  sourceKey?: string;
  sourceKeys?: string[];
  orderNo?: string;
  voucherNo?: string;
  accountName?: string;
  accountKey?: string;
  type?: 'in' | 'out';
  amount?: number;
  remark?: string;
}

const roundMoney = (value: number): number => Math.round((Number(value) || 0) * 100) / 100;
const bankTxnKey = (entry: BankTransactionEntry): string => {
  const source = String(entry.sourceKey || '').trim();
  if (source) return `txn-src-${source.replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 150)}`;
  return `txn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
};

/**
 * 统一银行流水入口：服务端最新快照 + 行版本提交 + 冲突重读重放。
 * 同一 sourceKey 幂等；同一批次的多个账户修改在一次记录事务中提交。
 */
export const applyBankTransactions = async (
  owner: string,
  entries: BankTransactionEntry[],
  options: { replaceSourceKeys?: string[]; replaceLegacy?: BankTransactionVoidSelector[] } = {},
): Promise<BankTransactionWriteResult> => {
  const wanted = (Array.isArray(entries) ? entries : [])
    .map(entry => ({ ...entry, amount: Math.abs(Number(entry.amount) || 0) }))
    .filter(entry => entry.amount > 0 && (entry.accountKey || entry.accountName || entry.accountNo));
  const replaceSourceKeys = (options.replaceSourceKeys || [])
    .map(value => String(value || '').trim())
    .filter(Boolean);
  const replaceLegacy = Array.isArray(options.replaceLegacy) ? options.replaceLegacy : [];
  if (!owner || (wanted.length === 0 && replaceSourceKeys.length === 0 && replaceLegacy.length === 0)) {
    return { ok: false, changed: false, reason: '缺少银行账户或金额' };
  }

  const mutation = await mutateGenericRecordsAtomic(
    `pageData_finance_bank-account_${owner}`,
    rows => {
      let changed = false;
      let duplicate = false;
      const nextRows = rows;
      const replaceSet = new Set(replaceSourceKeys);
      if (replaceSet.size > 0) {
        nextRows.forEach(account => {
          const txns: any[] = Array.isArray(account.transactions) ? account.transactions : [];
          txns.forEach(txn => {
            if (txn?.voided || !replaceSet.has(String(txn?.sourceKey || ''))) return;
            txn.voided = true;
            txn.voidedAt = new Date().toISOString();
            const signed = txn.type === 'in' ? Math.abs(Number(txn.amount) || 0) : -Math.abs(Number(txn.amount) || 0);
            account.balance = roundMoney((Number(account.balance) || 0) - signed);
            account.updatedAtTs = Date.now();
            changed = true;
          });
        });
      }
      if (replaceLegacy.length > 0) {
        nextRows.forEach(account => {
          const accountKey = String(account?.key || account?.id || '');
          const accountNames = [account?.name, account?.shortName].map(value => String(value || '').trim());
          const txns: any[] = Array.isArray(account.transactions) ? account.transactions : [];
          txns.forEach(txn => {
            if (txn?.voided) return;
            const matched = replaceLegacy.some(selector => {
              if (selector.accountKey && accountKey !== String(selector.accountKey)) return false;
              if (selector.accountName && !accountNames.includes(String(selector.accountName).trim())) return false;
              if (selector.orderNo && String(txn?.orderNo || '') !== String(selector.orderNo)) return false;
              if (selector.voucherNo && String(txn?.voucherNo || '') !== String(selector.voucherNo)) return false;
              if (selector.type && txn?.type !== selector.type) return false;
              if (selector.amount !== undefined && Math.abs(Number(txn?.amount) || 0) !== Math.abs(Number(selector.amount) || 0)) return false;
              if (selector.remark && String(txn?.remark || '') !== String(selector.remark)) return false;
              return true;
            });
            if (!matched) return;
            txn.voided = true;
            txn.voidedAt = new Date().toISOString();
            const signed = txn.type === 'in' ? Math.abs(Number(txn.amount) || 0) : -Math.abs(Number(txn.amount) || 0);
            account.balance = roundMoney((Number(account.balance) || 0) - signed);
            account.updatedAtTs = Date.now();
            changed = true;
          });
        });
      }
      for (const entry of wanted) {
        const key = String(entry.accountKey || '').trim();
        const name = String(entry.accountName || '').trim();
        const accountNo = String(entry.accountNo || '').replace(/\s+/g, '');
        let index = key
          ? nextRows.findIndex(account => String(account?.key || account?.id || '') === key)
          : -1;
        if (index < 0 && accountNo) {
          index = nextRows.findIndex(account => String(account?.bankAccountNo || '').replace(/\s+/g, '') === accountNo);
        }
        if (index < 0 && name) {
          const matches = nextRows
            .map((account, i) => ({ account, i }))
            .filter(({ account }) => [account?.name, account?.shortName].some(v => String(v || '').trim() === name));
          if (matches.length > 1) {
            throw Object.assign(
              new Error(`账户“${name}”存在多个同名账户，请按账户唯一键入账`),
              { nonRetryable: true },
            );
          }
          index = matches[0]?.i ?? -1;
        }
        if (index < 0) {
          throw Object.assign(
            new Error(`银行账户不存在：${name || key || accountNo}`),
            { nonRetryable: true },
          );
        }

        const account = nextRows[index];
        const txns: any[] = Array.isArray(account.transactions) ? account.transactions : [];
        const sourceKey = String(entry.sourceKey || '').trim();
        let existing = sourceKey
          ? txns.find(txn => String(txn?.sourceKey || '') === sourceKey)
          : undefined;
        if (!existing && sourceKey) {
          existing = txns.find(txn => {
            if (txn?.voided || txn?.type !== entry.type) return false;
            if (Math.abs(Number(txn?.amount) || 0) !== entry.amount) return false;
            if (entry.voucherNo && txn?.voucherNo) return String(txn.voucherNo) === String(entry.voucherNo);
            return String(txn?.remark || '') === String(entry.remark || '');
          });
          if (existing) {
            existing.sourceKey = sourceKey;
            existing.updatedAt = new Date().toISOString();
            changed = true;
          }
        }
        const signed = entry.type === 'in' ? entry.amount : -entry.amount;
        const nextTime = entry.time || `${new Date().toISOString().slice(0, 10)} ${new Date().toTimeString().slice(0, 8)}`;

        if (existing) {
          duplicate = true;
          const oldSigned = existing.voided ? 0 : (existing.type === 'in' ? 1 : -1) * (Math.abs(Number(existing.amount) || 0));
          const delta = roundMoney(signed - oldSigned);
          if (delta !== 0 || existing.voided) {
            const balance = roundMoney((Number(account.balance) || 0) + delta);
            Object.assign(existing, {
              type: entry.type,
              amount: entry.amount,
              balanceAfter: balance,
              remark: entry.remark,
              person: entry.person || '',
              time: nextTime,
              voided: false,
              voidedAt: '',
              updatedAt: new Date().toISOString(),
            });
            account.balance = balance;
            changed = true;
          }
          continue;
        }

        const balance = roundMoney((Number(account.balance) || 0) + signed);
        txns.push({
          key: bankTxnKey(entry),
          time: nextTime,
          type: entry.type,
          amount: entry.amount,
          balanceAfter: balance,
          counterparty: entry.counterparty || '',
          orderNo: entry.orderNo || '',
          orderId: entry.orderId || '',
          voucherNo: entry.voucherNo || '',
          sourceKey,
          person: entry.person || '',
          remark: entry.remark,
          voided: false,
          createdAt: new Date().toISOString(),
        });
        account.transactions = txns;
        account.balance = balance;
        account.updatedAtTs = Date.now();
        changed = true;
      }
      return { rows: nextRows, changed, result: { duplicate } };
    },
  );
  return {
    ok: mutation.ok,
    changed: mutation.changed,
    duplicate: mutation.result?.duplicate,
    reason: mutation.reason,
  };
};

/** 向银行账户追加一条收支明细并更新余额。 */
export const pushBankTransaction = async (
  owner: string,
  accountName: string,
  type: 'in' | 'out',
  amount: number,
  remark: string,
  person?: string,
  time?: string,
  accountKey?: string,
  sourceKey?: string,
): Promise<boolean> => {
  const result = await applyBankTransactions(owner, [{
    accountName,
    accountKey,
    type,
    amount,
    remark,
    person,
    time,
    sourceKey,
  }]);
  return result.ok;
};

/** 本地日期时间串（YYYY-MM-DD HH:mm:ss）：流水时间参与月度对账归属，不能用 UTC 日期 */
const localDateTime = (now: Date): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
};

export interface BankBalanceCorrectionResult {
  ok: boolean;
  changed: boolean;
  delta: number;
  balance: number;
  transactions: any[];
  reason?: string;
}

/**
 * 构造一条余额纠正流水：调增记收入、调减记支出，balanceAfter 即目标余额。
 * 原子通道与本地兜底通道共用这一份口径，否则两条路径产出的流水结构会分叉。
 * 差额为 0 时返回 null（不需要明细）。
 */
export const buildBalanceCorrectionTxn = (
  currentBalance: number,
  targetBalance: number,
  opts: { sourceKey: string; person?: string; remark?: string } = { sourceKey: '' },
): any | null => {
  const current = roundMoney(Number(currentBalance) || 0);
  const target = roundMoney(Number(targetBalance) || 0);
  const delta = roundMoney(target - current);
  if (!opts.sourceKey || delta === 0) return null;
  const label = String(opts.remark || '纠正余额').trim() || '纠正余额';
  const now = new Date();
  return {
    key: `txn-src-${opts.sourceKey.replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 150)}`,
    time: localDateTime(now),
    type: delta > 0 ? 'in' : 'out',
    amount: Math.abs(delta),
    balanceAfter: target,
    counterparty: '',
    orderNo: '',
    orderId: '',
    voucherNo: '',
    sourceKey: opts.sourceKey,
    person: opts.person || '',
    remark: `${label}（¥${current.toFixed(2)} 调整为 ¥${target.toFixed(2)}）`,
    isBalanceCorrection: true,
    voided: false,
    createdAt: now.toISOString(),
  };
};

/**
 * 余额纠正：把账户余额直接改成目标值，并自动补记一笔差额明细（备注「纠正余额」）。
 *
 * 银行账户的 balance 是账户对象上的存储字段（由各写入点同步加减维护，不由流水求和派生），
 * 手工改余额只动字段不动流水，明细累计与余额就会脱节——表现为「明细正常但金额不对」。
 * 因此余额修改一律落一条可见流水：调增记收入、调减记支出，balanceAfter 即目标余额。
 * 走统一原子通道（服务端最新快照 + 行版本提交 + 冲突重放），与其他端并发写入互不覆盖；
 * sourceKey 由调用方生成，重试或重复提交只会保留一条明细。
 */
export const correctBankBalance = async (
  owner: string,
  accountKey: string,
  targetBalance: number,
  opts: { accountName?: string; person?: string; remark?: string; sourceKey?: string } = {},
): Promise<BankBalanceCorrectionResult> => {
  const empty: BankBalanceCorrectionResult = { ok: false, changed: false, delta: 0, balance: 0, transactions: [] };
  if (!owner || !accountKey) return { ...empty, reason: '缺少银行账户标识' };
  const target = roundMoney(Number(targetBalance) || 0);
  const label = String(opts.remark || '纠正余额').trim() || '纠正余额';
  const sourceKey = String(opts.sourceKey || `balance-fix:${accountKey}:${Date.now()}`);
  const mutation = await mutateGenericRecordsAtomic(
    `pageData_finance_bank-account_${owner}`,
    rows => {
      let index = rows.findIndex(row => String(row?.key || row?.id || '') === accountKey);
      if (index < 0) {
        // 账户唯一键取不到时按户名兜底，但同名多账户不猜测（与写入流水同口径）
        const name = String(opts.accountName || '').trim();
        if (name) {
          const matches = rows
            .map((row, i) => ({ row, i }))
            .filter(({ row }) => [row?.name, row?.shortName].some(value => String(value || '').trim() === name));
          if (matches.length === 1) index = matches[0].i;
        }
      }
      if (index < 0) {
        throw Object.assign(
          new Error(`银行账户不存在：${accountKey}`),
          { nonRetryable: true },
        );
      }
      const account = rows[index];
      const txns: any[] = Array.isArray(account.transactions) ? account.transactions : [];
      const current = roundMoney(Number(account.balance) || 0);
      if (txns.some(txn => String(txn?.sourceKey || '') === sourceKey)) {
        // 本次纠正已记过明细（冲突重放/重复提交）：只把余额对齐目标值，不再追加
        const changed = current !== target;
        if (changed) {
          account.balance = target;
          account.updatedAtTs = Date.now();
        }
        return { rows, changed, result: { delta: roundMoney(target - current), balance: target, transactions: txns } };
      }
      const delta = roundMoney(target - current);
      if (delta === 0) return { rows, changed: false, result: { delta: 0, balance: current, transactions: txns } };
      const txn = buildBalanceCorrectionTxn(current, target, { sourceKey, person: opts.person, remark: label });
      if (!txn) return { rows, changed: false, result: { delta: 0, balance: current, transactions: txns } };
      txns.push(txn);
      account.transactions = txns;
      account.balance = target;
      account.updatedAtTs = Date.now();
      return { rows, changed: true, result: { delta, balance: target, transactions: txns } };
    },
  );
  if (!mutation.ok) return { ...empty, reason: mutation.reason };
  const txnRows = mutation.result?.transactions;
  return {
    ok: true,
    changed: !!mutation.changed,
    delta: Number(mutation.result?.delta) || 0,
    balance: Number(mutation.result?.balance) || 0,
    transactions: Array.isArray(txnRows) ? txnRows : [],
  };
};

export interface BankBalanceAuditRow {
  accountKey: string;
  accountName: string;
  bankName: string;
  /** 账户上存的账面余额 */
  balance: number;
  /** 按明细重算出的应有余额；null 表示明细不足以推算（无流水或流水全无「交易后余额」） */
  expected: number | null;
  /** balance - expected，正数表示账面比明细多 */
  diff: number;
  txnCount: number;
  voidedCount: number;
  /** 明细链断点数：某笔「交易后余额」与「上一笔 + 本笔金额」对不上 */
  chainBreaks: number;
  lastTxnTime: string;
  status: 'ok' | 'diff' | 'unknown';
  reason?: string;
}

/** 流水带符号金额：收入为正、支出为负（兼容 in/out 与 收入/支出 两种历史写法） */
const txnSigned = (txn: any): number => {
  const amount = Math.abs(Number(txn?.amount) || 0);
  const type = String(txn?.type || '');
  return (type === 'in' || type === '收入' || type === 'income') ? amount : -amount;
};

const hasBalanceAfter = (txn: any): boolean =>
  txn?.balanceAfter !== undefined && txn?.balanceAfter !== null && txn?.balanceAfter !== ''
  && !Number.isNaN(Number(txn.balanceAfter));

/**
 * 余额体检：逐账户比对「账面余额」与「按明细重算的余额」，列出差异。
 *
 * 重算以**明细自己给出的「交易后余额」读数**逐笔递推（每笔的 balanceAfter 都是写入当时在账面余额
 * 上加减得出的，见 applyBankTransactions），最后一笔读数即为应有余额，其后没写读数的行再按金额累计。
 * 数组顺序即写入顺序（补录一笔日期更早的流水会落在末尾，按时间排会误判断点）；作废物（voided）不计，
 * 作废时余额已同步回滚。
 * 不能只从首笔读数一路累加金额：账面与明细一旦已经漂移，后续写入的读数是基于漂移后的账面产生的，
 * 纯累加会把这段历史差异重复计入，导致“纠正一次仍报差异”、永远收敛不了。因此遇到读数就以读数为准，
 * 同时把「上一笔读数 + 本笔金额」与本笔读数对不上计入 chainBreaks（一旦断点就重新以该笔读数为基准，
 * 避开一个断点级联成一串）；「纠正余额」行本身就是重新对表，不计断点。
 */
export const auditBankBalances = (accounts: any[]): BankBalanceAuditRow[] => {
  const isCorrectionTxn = (txn: any): boolean => !!txn?.isBalanceCorrection || String(txn?.remark || '').includes('纠正余额');
  const rows: BankBalanceAuditRow[] = [];
  (Array.isArray(accounts) ? accounts : []).forEach(account => {
    const txns: any[] = Array.isArray(account?.transactions) ? account.transactions : [];
    const active = txns.filter(txn => !txn?.voided);
    const balance = roundMoney(Number(account?.balance) || 0);
    const base: Omit<BankBalanceAuditRow, 'expected' | 'diff' | 'status' | 'reason'> = {
      accountKey: String(account?.key || account?.id || ''),
      accountName: String(account?.name || account?.shortName || ''),
      bankName: String(account?.bankName || ''),
      balance,
      txnCount: active.length,
      voidedCount: txns.length - active.length,
      chainBreaks: 0,
      lastTxnTime: String(active.length ? (active[active.length - 1]?.time || active[active.length - 1]?.date || '') : ''),
    };
    if (active.length === 0) {
      rows.push({ ...base, expected: null, diff: 0, status: 'unknown', reason: '该账户没有未作废明细，账面余额即期初值' });
      return;
    }
    const anchorIndex = active.findIndex(hasBalanceAfter);
    if (anchorIndex < 0) {
      rows.push({ ...base, expected: null, diff: 0, status: 'unknown', reason: '明细缺少「交易后余额」，无法按明细重算' });
      return;
    }
    let run = roundMoney(Number(active[anchorIndex].balanceAfter) || 0);
    let chainBreaks = 0;
    for (let i = anchorIndex + 1; i < active.length; i += 1) {
      const next = roundMoney(run + txnSigned(active[i]));
      if (!hasBalanceAfter(active[i])) { run = next; continue; }
      const reading = roundMoney(Number(active[i].balanceAfter) || 0);
      // 读数与累计对不上：明细链有断点（该笔当时的账面就是读数，而非累计值），以读数为准继续
      if (reading !== next && !isCorrectionTxn(active[i])) chainBreaks += 1;
      run = reading;
    }
    const diff = roundMoney(balance - run);
    rows.push({
      ...base,
      expected: run,
      diff,
      chainBreaks,
      status: diff === 0 ? 'ok' : 'diff',
      reason: chainBreaks > 0 ? `有 ${chainBreaks} 笔明细的「交易后余额」与上一笔累计不符` : undefined,
    });
  });
  return rows;
};

/** 按业务来源或兼容字段批量作废流水；只打作废标记并回滚余额。 */
export const voidBankTransactions = async (
  owner: string,
  selector: BankTransactionVoidSelector,
): Promise<{ ok: boolean; voided: number; reason?: string }> => {
  if (!owner) return { ok: false, voided: 0, reason: '缺少账号归属' };
  const sourceKeys = new Set(
    [selector.sourceKey, ...(selector.sourceKeys || [])]
      .map(value => String(value || '').trim())
      .filter(Boolean),
  );
  const amount = selector.amount === undefined ? null : Math.abs(Number(selector.amount) || 0);
  const mutation = await mutateGenericRecordsAtomic(
    `pageData_finance_bank-account_${owner}`,
    rows => {
      let voided = 0;
      rows.forEach(account => {
        if (selector.accountKey) {
          if (String(account?.key || account?.id || '') !== String(selector.accountKey)) return;
        } else if (selector.accountName) {
          if (![account?.name, account?.shortName].some(v => String(v || '').trim() === String(selector.accountName).trim())) return;
        }
        const txns: any[] = Array.isArray(account.transactions) ? account.transactions : [];
        txns.forEach(txn => {
          if (txn?.voided) return;
          if (sourceKeys.size > 0 && !sourceKeys.has(String(txn?.sourceKey || ''))) return;
          if (sourceKeys.size === 0) {
            if (selector.orderNo && String(txn?.orderNo || '') !== String(selector.orderNo)) return;
            if (selector.voucherNo && String(txn?.voucherNo || '') !== String(selector.voucherNo)) return;
            if (selector.type && txn?.type !== selector.type) return;
            if (amount !== null && Math.abs(Number(txn?.amount) || 0) !== amount) return;
            if (selector.remark && String(txn?.remark || '') !== selector.remark) return;
            if (!selector.orderNo && !selector.voucherNo && amount === null && !selector.remark) return;
          }
          txn.voided = true;
          txn.voidedAt = new Date().toISOString();
          const signed = txn.type === 'in' ? Math.abs(Number(txn.amount) || 0) : -Math.abs(Number(txn.amount) || 0);
          account.balance = roundMoney((Number(account.balance) || 0) - signed);
          account.updatedAtTs = Date.now();
          voided++;
        });
      });
      return { rows, changed: voided > 0, result: { voided } };
    },
  );
  return {
    ok: mutation.ok,
    voided: Number(mutation.result?.voided) || 0,
    reason: mutation.reason,
  };
};

/** 兼容旧调用：按账户/方向/金额/备注定位最近一条并作废。 */
export const voidBankTransaction = async (
  owner: string,
  accountName: string,
  type: 'in' | 'out',
  amount: number,
  remark: string,
  accountKey?: string,
  sourceKey?: string,
): Promise<boolean> => {
  const result = await voidBankTransactions(owner, {
    sourceKey,
    accountName,
    accountKey,
    type: sourceKey ? undefined : type,
    amount: sourceKey ? undefined : amount,
    remark: sourceKey ? undefined : remark,
  });
  return result.ok && result.voided > 0;
};

/**
 * 历史日常记账补记：只处理有账户、已启用、非本人垫付的有效记录。
 * 优先按来源键、凭证号、完整备注、唯一“日期+方向+金额”匹配并认领旧流水；
 * 匹配到多条时跳过，避免把历史流水错误绑定或重复添加。
 */
export const repairDailyBankTransactions = async (
  owner: string,
  records: any[],
): Promise<{ ok: boolean; added: number; adopted: number; ambiguous: number; reason?: string }> => {
  if (!owner || !Array.isArray(records) || records.length === 0) {
    return { ok: true, added: 0, adopted: 0, ambiguous: 0 };
  }
  const mutation = await mutateGenericRecordsAtomic(
    `pageData_finance_bank-account_${owner}`,
    rows => {
      let added = 0;
      let adopted = 0;
      let ambiguous = 0;
      let changed = false;
      for (const rec of records) {
        if (!rec || rec.isVoided || rec.isPersonalAdvance) continue;
        const amount = Math.abs(Number(rec.amount) || 0);
        const date = String(rec.bookDate || '').slice(0, 10);
        if (amount <= 0 || !date) continue;
        const directions: Array<{ type: 'in' | 'out'; name: string; key: string }> = [];
        if (rec.recvAccount || rec.recvAccountKey) {
          directions.push({ type: 'in', name: String(rec.recvAccount || ''), key: String(rec.recvAccountKey || '') });
        }
        if (rec.payAccount || rec.payAccountKey) {
          directions.push({ type: 'out', name: String(rec.payAccount || ''), key: String(rec.payAccountKey || '') });
        }
        for (const direction of directions) {
          const accounts = rows
            .map((account, index) => ({ account, index }))
            .filter(({ account }) => direction.key
              ? String(account?.key || account?.id || '') === direction.key
              : [account?.name, account?.shortName].some(value => String(value || '').trim() === direction.name.trim()));
          if (accounts.length !== 1) {
            if (accounts.length > 1) ambiguous++;
            continue;
          }
          const { account } = accounts[0];
          const txns: any[] = Array.isArray(account.transactions) ? account.transactions : [];
          const sourceKey = String(rec.bankTxnSourceKey || `daily:${rec.key}:${direction.type}`);
          let existing = txns.find(txn => !txn?.voided && String(txn?.sourceKey || '') === sourceKey);
          if (!existing && rec.voucherNo) {
            existing = txns.find(txn => !txn?.voided && String(txn?.voucherNo || '') === String(rec.voucherNo));
          }
          if (!existing) {
            const sameDayAmount = txns.filter(txn =>
              !txn?.voided
              && txn?.type === direction.type
              && Math.abs(Number(txn?.amount) || 0) === amount
              && String(txn?.time || '').slice(0, 10) === date,
            );
            if (sameDayAmount.length === 1) existing = sameDayAmount[0];
            else if (sameDayAmount.length > 1) {
              ambiguous++;
              continue;
            }
          }
          if (existing) {
            if (String(existing.sourceKey || '') !== sourceKey) {
              existing.sourceKey = sourceKey;
              existing.updatedAt = new Date().toISOString();
              account.updatedAtTs = Date.now();
              adopted++;
              changed = true;
            }
            continue;
          }
          const balance = roundMoney((Number(account.balance) || 0) + (direction.type === 'in' ? amount : -amount));
          const remark = rec.reversalOf
            ? `冲红-${rec.reversalOf}（凭证${rec.voucherNo || rec.key}）`
            : `日常记账-${rec.category || ''}${rec.counterparty ? `-${rec.counterparty}` : ''}（凭证${rec.voucherNo || rec.key}）`;
          txns.push({
            key: `txn-src-${sourceKey.replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 150)}`,
            time: `${date} 00:00:00`,
            type: direction.type,
            amount,
            balanceAfter: balance,
            counterparty: rec.counterparty || '',
            voucherNo: rec.voucherNo || '',
            sourceKey,
            person: rec.person || '',
            remark,
            voided: false,
            createdAt: new Date().toISOString(),
          });
          account.transactions = txns;
          account.balance = balance;
          account.updatedAtTs = Date.now();
          added++;
          changed = true;
        }
      }
      return { rows, changed, result: { added, adopted, ambiguous } };
    },
  );
  return {
    ok: mutation.ok,
    added: Number(mutation.result?.added) || 0,
    adopted: Number(mutation.result?.adopted) || 0,
    ambiguous: Number(mutation.result?.ambiguous) || 0,
    reason: mutation.reason,
  };
};
