/**
 * 总账科目汇总服务端计算服务
 *
 * 口径契约：与客户端 GeneralLedgerPage 历史实现逐条对齐，唯一区别是真值源从本地镜像
 * 换为服务端存储（dataset_store + 记录级真表），杜绝各端本地缓存差异造成汇总分叉：
 * - 会计账薄余额表：general_ledger_entries_ 按期间累积结转（期初/本期借/本期贷/期末），
 *   所选期间无数据时回退最近有数据期间的期末余额作期初（与客户端回退机制同构）。
 * - 简易账薄本期金额：按 ledger_summary_sources_ 配置逐科目取数（十二种数据源），
 *   上游金额与客户端公式逐一对应（银行余额/库存×成本价/未收未付余额/平台资金/日常记账主分类匹配/
 *   应收应付快照/应付工资/手动按月输入）；上期金额取 ledger_period_amount_ 结转快照。
 * - 应收账款取 customer_pay_summary 真表（与客户端镜像同源且更新鲜）；
 *   应付账款由 purchaser_bills_ + supplier_payments_ 现算（服务端无该派生快照），
 *   主体归组键 = 账号 > 公司编号 > 名称（与客户端身份键口径近似，不含改名链折叠）。
 */
import { store } from '../database/store';
import { listBusinessRecords } from '../database/business-record-store';
import { listCustomerPaySummary } from '../database/customer-store';

const readDataset = async (key: string, fallback: any): Promise<any> => {
  try {
    const row = await store.getDataset(key);
    if (!row) return fallback;
    return JSON.parse(row.dataset_json || 'null') ?? fallback;
  } catch { return fallback; }
};

const num = (v: any): number => Number(v) || 0;
const trim = (v: any): string => String(v || '').trim();

/** 默认数据源预设（与客户端 GeneralLedgerPage DEFAULT_SOURCES 同构） */
const DEFAULT_SOURCES: Record<string, string> = {
  '1001': 'manual', '1002': 'bank', '1012': 'platform', '1122': 'ar', '1123': 'receivable',
  '1401': 'raw', '1405': 'inventory', '2201': 'ap', '2202': 'payable', '2211': 'salary',
  '6001': 'daily', '6051': 'daily', '6301': 'daily', '6401': 'daily', '6402': 'daily',
  '6601': 'daily', '6602': 'daily', '6603': 'daily', '6711': 'daily',
};

/** 日常记账分类取主分类（"主分类-子分类" 或仅主分类） */
const dailyMainOf = (cat: any): string => {
  const s = String(cat || '');
  const i = s.indexOf('-');
  return i > 0 ? s.slice(0, i) : s;
};

export interface LedgerSubjectRow {
  subjectCode: string;
  subjectName: string;
  category: string;
  direction: string;
  openingBalance: number;
  periodDebit: number;
  periodCredit: number;
  closingBalance: number;
}

export interface LedgerSummaryPayload {
  period: string;
  accounting: { rows: LedgerSubjectRow[]; categoryTotals: Record<string, number> };
  simple: { amounts: Record<string, number>; openings: Record<string, number> };
}

/** 应付账款现算：采购账单（非作废）− 付款台账，主体归组键 账号>编号>名称 */
async function computeApYuan(owner: string): Promise<number> {
  const bills: any[] = await readDataset(`purchaser_bills_${owner}`, []);
  const pays: any[] = await readDataset(`supplier_payments_${owner}`, []);
  const groupOf = (p: { username?: any; no?: any; name?: any }): string => {
    const u = trim(p?.username); if (u) return `u:${u}`;
    const n = trim(p?.no); if (n) return `n:${n}`;
    const nm = trim(p?.name); return nm ? `m:${nm}` : '';
  };
  const purchase = new Map<string, number>();
  (Array.isArray(bills) ? bills : []).forEach(b => {
    if (b?.voided) return;
    const g = groupOf({ username: b?.supplierUsername, no: b?.supplierNo, name: b?.supplier });
    if (!g) return;
    purchase.set(g, (purchase.get(g) || 0) + Math.round(num(b?.totalAmount) * 100));
  });
  const paid = new Map<string, number>();
  (Array.isArray(pays) ? pays : []).forEach(p => {
    const g = groupOf({ username: p?.supplierUsername, no: p?.supplierNo, name: p?.supplierName });
    if (!g) return;
    const cents = p?.amountCents != null ? num(p.amountCents) : Math.round(num(p?.amount) * 100);
    paid.set(g, (paid.get(g) || 0) + cents);
  });
  let total = 0;
  purchase.forEach((cents, g) => { total += cents - (paid.get(g) || 0); });
  // 仅付款无账单的主体同样计入负欠款口径（与客户端快照条目并集同构）
  paid.forEach((cents, g) => { if (!purchase.has(g)) total -= cents; });
  return total / 100;
}

/** 应收账款：customer_pay_summary 真表（purchaseTotal−receivedTotal，分→元） */
async function computeArYuan(owner: string): Promise<number> {
  const rows = await listCustomerPaySummary(owner);
  let total = 0;
  for (const r of rows) {
    try {
      const e = JSON.parse(r.record_json);
      if (e && typeof e === 'object') total += num(e.purchaseTotal) - num(e.receivedTotal);
    } catch { /* ignore */ }
  }
  return total / 100;
}

export async function computeLedgerSummary(owner: string, period: string): Promise<LedgerSummaryPayload> {
  const subjects: any[] = await readDataset(`general_ledger_subjects_${owner}`, []);
  const entries: any[] = await readDataset(`general_ledger_entries_${owner}`, []);
  const subs = (Array.isArray(subjects) ? subjects : []).filter((s: any) => s && s.code);
  const subsNorm = subs.map((s: any) => ({
    code: String(s.code),
    name: String(s.name || ''),
    category: String(s.category || ''),
    direction: s.direction === 'debit' || s.direction === 'credit'
      ? s.direction
      : (s.category === 'asset' || s.category === 'expense' ? 'debit' : 'credit'),
  }));
  const ents = (Array.isArray(entries) ? entries : []).filter((e: any) => e && e.date);

  // ============ 会计账薄：余额表（期间累积结转） ============
  const periodSet = new Set<string>();
  ents.forEach(e => periodSet.add(String(e.date).substring(0, 7)));
  const allPeriods = Array.from(periodSet).sort();
  const balanceMap = new Map<string, Map<string, { openD: number; openC: number; pD: number; pC: number }>>();
  subsNorm.forEach(sub => {
    const pm = new Map<string, { openD: number; openC: number; pD: number; pC: number }>();
    allPeriods.forEach(p => pm.set(p, { openD: 0, openC: 0, pD: 0, pC: 0 }));
    balanceMap.set(sub.code, pm);
  });
  for (let i = 0; i < allPeriods.length; i++) {
    const period_i = allPeriods[i];
    if (i > 0) {
      const prev = allPeriods[i - 1];
      subsNorm.forEach(sub => {
        const pv = balanceMap.get(sub.code)?.get(prev);
        const cu = balanceMap.get(sub.code)?.get(period_i);
        if (pv && cu) { cu.openD = pv.openD + pv.pD; cu.openC = pv.openC + pv.pC; }
      });
    }
    ents.forEach(e => {
      const ep = String(e.date).substring(0, 7);
      if (ep === period_i && balanceMap.has(String(e.subjectCode))) {
        const m = balanceMap.get(String(e.subjectCode))?.get(period_i);
        if (m) { m.pD += num(e.debitAmount); m.pC += num(e.creditAmount); }
      }
    });
  }

  const hasData = balanceMap.size > 0 && Array.from(balanceMap.values()).some(pm => pm.has(period));
  let accountingRows: LedgerSubjectRow[];
  if (!hasData) {
    const prevPeriods = allPeriods.filter(p => p < period);
    if (prevPeriods.length > 0) {
      const lastKnown = prevPeriods[prevPeriods.length - 1];
      accountingRows = subsNorm.map(sub => {
        const d = balanceMap.get(sub.code)?.get(lastKnown);
        const openD = d ? d.openD + d.pD : 0;
        const openC = d ? d.openC + d.pC : 0;
        const openingBalance = sub.direction === 'debit' ? openD - openC : openC - openD;
        return { subjectCode: sub.code, subjectName: sub.name, category: sub.category, direction: sub.direction, openingBalance, periodDebit: 0, periodCredit: 0, closingBalance: openingBalance };
      }).sort((a, b) => a.subjectCode.localeCompare(b.subjectCode));
    } else {
      accountingRows = subsNorm.map(sub => ({ subjectCode: sub.code, subjectName: sub.name, category: sub.category, direction: sub.direction, openingBalance: 0, periodDebit: 0, periodCredit: 0, closingBalance: 0 }))
        .sort((a, b) => a.subjectCode.localeCompare(b.subjectCode));
    }
  } else {
    accountingRows = subsNorm.map(sub => {
      const d = balanceMap.get(sub.code)?.get(period);
      const openD = d?.openD || 0, openC = d?.openC || 0, pD = d?.pD || 0, pC = d?.pC || 0;
      const openingBalance = sub.direction === 'debit' ? openD - openC : openC - openD;
      const closingBalance = sub.direction === 'debit' ? (openD + pD) - (openC + pC) : (openC + pC) - (openD + pD);
      return { subjectCode: sub.code, subjectName: sub.name, category: sub.category, direction: sub.direction, openingBalance, periodDebit: pD, periodCredit: pC, closingBalance };
    }).sort((a, b) => a.subjectCode.localeCompare(b.subjectCode));
  }
  const categoryTotals: Record<string, number> = {};
  accountingRows.forEach(r => { categoryTotals[r.category] = (categoryTotals[r.category] || 0) + r.closingBalance; });

  // ============ 简易账薄：按数据源配置取本期金额 ============
  const savedSources: Record<string, any> = await readDataset(`ledger_summary_sources_${owner}`, {});
  const sourcesCfg: Record<string, { source: string; manualMonths?: Record<string, number> }> = { ...DEFAULT_SOURCES } as any;
  Object.entries(savedSources || {}).forEach(([code, cfg]: [string, any]) => {
    if (cfg && typeof cfg === 'object' && cfg.source) sourcesCfg[code] = { source: String(cfg.source), manualMonths: cfg.manualMonths || {} };
  });
  const periodSnaps: Record<string, Record<string, number>> = await readDataset(`ledger_period_amounts_${owner}`, {});
  const prevMonth = (() => {
    const [y, m] = period.split('-').map(Number);
    const d = new Date(y, (m || 1) - 2, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  })();
  const openings: Record<string, number> = {};
  Object.entries(periodSnaps?.[prevMonth] || {}).forEach(([code, v]) => { openings[code] = num(v); });

  // 共享数据源一次计算缓存
  const cache: Record<string, number> = {};
  const calc = async (src: string): Promise<number> => {
    if (cache[src] !== undefined) return cache[src];
    let v = 0;
    switch (src) {
      case 'bank': {
        const bas: any[] = await readDataset(`pageData_finance_bank-account_${owner}`, []);
        v = (Array.isArray(bas) ? bas : []).reduce((s, b) => s + num(b?.balance), 0);
        break;
      }
      case 'inventory': case 'raw': case 'semi': {
        const want = src === 'inventory' ? '成品' : src === 'raw' ? '原材料' : '半成品';
        try {
          const rows = await listBusinessRecords('products', owner, { limit: 20000 });
          const list: any[] = (rows as any[]).map((r: any) => {
            if (r && typeof r.record_json === 'string') { try { return JSON.parse(r.record_json); } catch { return null; } }
            return r;
          }).filter(Boolean);
          v = list.filter(p => p.productType === want).reduce((s, p) => s + num(p.actualStock) * num(p.costPrice), 0);
        } catch { v = 0; }
        break;
      }
      case 'receivable': {
        const rs: any[] = await readDataset(`other_receivables_${owner}`, []);
        v = (Array.isArray(rs) ? rs : []).reduce((s, r) => s + (num(r?.amount) - num(r?.receivedAmount)), 0);
        break;
      }
      case 'payable': {
        const ps: any[] = await readDataset(`other_payables_${owner}`, []);
        v = (Array.isArray(ps) ? ps : []).reduce((s, r) => s + (num(r?.amount) - num(r?.paidAmount)), 0);
        break;
      }
      case 'platform': {
        const cs: any[] = await readDataset(`month_end_check_${owner}`, []);
        v = (Array.isArray(cs) ? cs : []).filter(r => r.calcMonth === period)
          .reduce((s, r) => s + num(r.currentBalance) + num(r.pendingAmount) + num(r.adFunds) + num(r.deposit), 0);
        break;
      }
      case 'ar': v = await computeArYuan(owner); break;
      case 'ap': v = await computeApYuan(owner); break;
      case 'salary': {
        const ss: any[] = await readDataset(`hr_salary_${owner}`, []);
        v = (Array.isArray(ss) ? ss : []).filter(r => r.month === period).reduce((s, r) => s + num(r.netPay), 0);
        break;
      }
      default: v = 0;
    }
    cache[src] = v;
    return v;
  };

  const dailyCache: Record<string, number> = {};
  const amounts: Record<string, number> = {};
  const dailyAll: any[] = await readDataset(`daily_bookkeeping_${owner}`, []);
  for (const sub of subsNorm) {
    const cfg = sourcesCfg[sub.code];
    if (!cfg || !cfg.source) { amounts[sub.code] = 0; continue; }
    if (cfg.source === 'manual') { amounts[sub.code] = num(cfg.manualMonths?.[period]); continue; }
    if (cfg.source === 'daily') {
      const wantType = sub.category === 'revenue' ? '收入' : sub.category === 'expense' ? '支出' : '';
      if (!wantType) { amounts[sub.code] = 0; continue; }
      const ck = `daily|${wantType}|${sub.name}`;
      if (dailyCache[ck] === undefined) {
        dailyCache[ck] = (Array.isArray(dailyAll) ? dailyAll : [])
          .filter(b => !b.isVoided && b.bookType === wantType && String(b.bookDate || '').slice(0, 7) === period && dailyMainOf(b.category) === sub.name)
          .reduce((s, b) => s + num(b.amount), 0);
      }
      amounts[sub.code] = dailyCache[ck];
      continue;
    }
    amounts[sub.code] = await calc(cfg.source);
  }

  return { period, accounting: { rows: accountingRows, categoryTotals }, simple: { amounts, openings } };
}
