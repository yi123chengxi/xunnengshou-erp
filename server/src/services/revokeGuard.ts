/**
 * 管理员撤销链路的写入守卫（全项目共用判据）。
 *
 * 撤销/作废会联动回退资金账目，属主账号管理员专属动作。判据取「作废形态跃迁」而不是
 * 「携带作废标记」：客户端 upserts 本就是与基线的差异集，已作废行改其它字段属正常编辑，
 * 按存在性一律拒绝会误伤子账号的日常同步。
 *
 * 数据集有两个写入入口，两者必须走同一判据，否则换一条通道即可静默解掉管理员留下的作废痕迹：
 * - POST /api/records/sync（记录级差异集）→ revocationViolation()
 * - PUT  /api/sync/dataset（旧版兼容的整表 JSON）→ datasetRevocationViolation()
 *
 * 前端 PaymentRequestPage / customerReceiptRevoke 里的 isAdmin 预判只是可读性提示，
 * 真正的授权判定一律以此文件为准（localStorage 可被用户改写，不能作为判据来源）。
 */
import { explicitRecordKey } from './generic-sync';

export const REVOKE_GUARD_PREFIXES = [
  'supplier_payments_',
  'customerReceipts_',
  'general_ledger_entries_',
  'daily_bookkeeping_',
  'pageData_finance_bank-account_',
];
// 由收/付申请确认产生的银行流水才受管理员撤销管辖；子账号自建流水仍可自查作废
const REVOKE_BANK_SOURCE_PREFIXES = ['payment-request:', 'receipt-confirm:'];
// 记账凭证的作废只在它本身由撤销流程产生时受管辖（子账号作废自己录入的凭证是既有功能）
const isRevokeProducedBookRow = (row: any): boolean =>
  !!String(row?.revokedCustomerReceiptKey ?? '').trim() || !!String(row?.revokedSupplierPaymentKey ?? '').trim();

/** 撤销类动作的合法发起人：主账号或开发者 */
export function isRevocationActor(user: any): boolean {
  return !!user && (user.role === 'dev' || !user.owner || user.username === user.owner);
}

/** 该数据键的写入是否受撤销守卫管辖 */
export function isRevocationGuardedKey(key: string): boolean {
  return REVOKE_GUARD_PREFIXES.some((p) => String(key || '').startsWith(p));
}

/** 取一行上受管辖的作废标记（台账行本身 / 冲红分录 / 账户内受管辖流水），用于与旧行比对得出跃迁方向 */
export function revokeMarksOf(key: string, row: any): string[] {
  if (!row || typeof row !== 'object') return [];
  const out: string[] = [];
  if (key.startsWith('supplier_payments_') || key.startsWith('customerReceipts_')) {
    if (row.voided === true) out.push('ledger-voided');
    return out;
  }
  if (key.startsWith('general_ledger_entries_')) {
    const reversal = String(row.reversesAutoSourceKey ?? '').trim();
    if (reversal) out.push(`reversal:${reversal}`);
    return out;
  }
  if (key.startsWith('daily_bookkeeping_')) {
    if (row.isVoided === true && isRevokeProducedBookRow(row)) out.push('book-voided');
    return out;
  }
  if (key.startsWith('pageData_finance_bank-account_') && Array.isArray(row.transactions)) {
    row.transactions.forEach((txn: any, i: number) => {
      const source = String(txn?.sourceKey ?? '');
      const managed = REVOKE_BANK_SOURCE_PREFIXES.some((p) => source.startsWith(p));
      if (txn && txn.voided === true && managed) out.push(`txn:${source || String(txn?.id ?? i)}`);
    });
  }
  return out.sort();
}

/**
 * 基线索引：入库主键由 explicitRecordKey 推导（长键会退化成 auto-<sha>），客户端申报删除时
 * 可能带 rec_key 也可能带行内 id，因此三把键形都要挂上，否则按另一种形态即可绕过回查。
 */
export function indexRowsForRevocation(rows: any[]): Map<string, any> {
  const out = new Map<string, any>();
  (Array.isArray(rows) ? rows : []).forEach((row: any) => {
    [explicitRecordKey(row), String(row?.key ?? '').trim(), String(row?.id ?? '').trim()]
      .forEach((id) => { if (id) out.set(id, row); });
  });
  return out;
}

/** 按与入库一致的口径回查旧行：rec_key 优先，再退行内 key/id，避免同一行因键形不同而匹配不到 */
export function beforeRowOf(beforeRows: Map<string, any>, row: any): any {
  if (!row || typeof row !== 'object') return undefined;
  for (const cand of [
    explicitRecordKey(row),
    String(row.key ?? '').trim(),
    String(row.id ?? '').trim(),
  ]) {
    if (cand && beforeRows.has(cand)) return beforeRows.get(cand);
  }
  return undefined;
}

/**
 * 记录级写入（/api/records/sync）的越权判定：
 * 清除或改写服务端的既有作废痕迹一律越权；引入新作废标记则仅对上面受管辖的对象越权。
 */
export function revocationViolation(
  key: string,
  beforeRows: Map<string, any>,
  upserts: any[],
  deletes: any[],
): boolean {
  for (const row of upserts) {
    if (!row || typeof row !== 'object') continue;
    const before = revokeMarksOf(key, beforeRowOf(beforeRows, row));
    const after = revokeMarksOf(key, row);
    if (before.some((mark) => !after.includes(mark))) return true;
    if (after.some((mark) => !before.includes(mark))) return true;
  }
  return deletes.some((id) => {
    const raw = String(id ?? '').trim();
    if (!raw) return false;
    // deletes 携带的是入库 rec_key，用同一个口径回查（beforeRowOf 会再兜住行内 key/id 形态）
    return revokeMarksOf(key, beforeRows.get(raw) ?? beforeRowOf(beforeRows, { key: raw })).length > 0;
  });
}

export type DatasetRevocationVerdict =
  | { ok: true }
  | { ok: false; reason: 'baseline' | 'violation' };

/**
 * 整表写入（PUT /api/sync/dataset）的越权判定。与记录级的差别在于提交的是整份副本，
 * 因此按「落库后的最终形态」评估：
 * - 前后都在表里的行：受管辖标记集发生任何方向的跃迁即越权；
 * - 基线里有、本次没有的行：常规路径由并集合并 + 永不缩水账本保留，不算删除，不判越权；
 *   但 force=true 是整键替换（缺行即删行），此时带受管辖标记的缺行等同抹掉痕迹，判越权；
 * - 显式申报删除（removedIds）且基线行带受管辖标记：越权。
 */
export function datasetRevocationViolation(
  key: string,
  existingJson: string | null,
  incomingJson: string,
  removedIds: any[],
  force: boolean,
): DatasetRevocationVerdict {
  let incoming: any;
  try {
    incoming = JSON.parse(incomingJson || 'null');
  } catch {
    // 整表内容解析不了就无法判断标记是否被改写，交由合并层处理；此处只在数组形态下判定
    return { ok: true };
  }
  if (!Array.isArray(incoming)) return { ok: true };

  let beforeRows = new Map<string, any>();
  if (existingJson) {
    let existing: any;
    try {
      existing = JSON.parse(existingJson || 'null');
    } catch {
      return { ok: false, reason: 'baseline' };
    }
    // 存量行读不出形状时基线不可知，一律 fail-closed：空基线会让「解除作废」被判成无跃迁而放行
    if (!Array.isArray(existing)) return { ok: false, reason: 'baseline' };
    beforeRows = indexRowsForRevocation(existing);
  }

  const afterIds = new Set<string>();
  for (const row of incoming) {
    if (!row || typeof row !== 'object') continue;
    [explicitRecordKey(row), String(row.key ?? '').trim(), String(row.id ?? '').trim()]
      .forEach((id) => { if (id) afterIds.add(id); });
  }

  if (revocationViolation(key, beforeRows, incoming, Array.isArray(removedIds) ? removedIds : [])) {
    return { ok: false, reason: 'violation' };
  }

  if (force) {
    const seen = new Set<any>();
    for (const row of beforeRows.values()) {
      if (seen.has(row)) continue;
      seen.add(row);
      if (revokeMarksOf(key, row).length === 0) continue;
      const stillThere = [explicitRecordKey(row), String(row?.key ?? '').trim(), String(row?.id ?? '').trim()]
        .some((id) => id && afterIds.has(id));
      if (!stillThere) return { ok: false, reason: 'violation' };
    }
  }

  return { ok: true };
}
