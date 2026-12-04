/**
 * 总账科目汇总服务端取数客户端（/api/ledger/subject-summary）
 *
 * 口径契约：科目汇总（会计账薄余额表 + 简易账薄数据源本期金额）一律服务端计算，
 * 本模块只负责拉取结果；页面不得再用本地缓存数据自行计算（用户定调）。
 * 30 秒内存缓存：切月份/刷新键可强制绕过。
 */
import { API_BASE } from './apiBase';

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

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  return headers;
}

const cache = new Map<string, { ts: number; data: LedgerSummaryPayload }>();

/** 拉取服务端计算好的科目汇总；force=true 绕过 30s 缓存（刷新键/切月份用） */
export async function fetchLedgerSubjectSummary(period: string, force = false): Promise<LedgerSummaryPayload | null> {
  if (!/^\d{4}-\d{2}$/.test(period)) return null;
  const hit = cache.get(period);
  if (!force && hit && Date.now() - hit.ts < 30000) return hit.data;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(`${API_BASE}/ledger/subject-summary?period=${encodeURIComponent(period)}`, {
      headers: authHeaders(), cache: 'no-store', signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return hit ? hit.data : null;
    const body = await res.json();
    if (body?.code !== 200 || !body?.data) return hit ? hit.data : null;
    const data = body.data as LedgerSummaryPayload;
    cache.set(period, { ts: Date.now(), data });
    return data;
  } catch {
    // 弱网/超时：保留上一次服务端结果，绝不回退本地自算
    return hit ? hit.data : null;
  }
}

/** 分录/科目变更后失效缓存，保证下次取数为服务端重算结果 */
export function invalidateLedgerSummaryCache(): void {
  cache.clear();
}
