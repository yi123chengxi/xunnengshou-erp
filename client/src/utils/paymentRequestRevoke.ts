/**
 * 付款申请撤销/恢复。
 *
 * 状态流转：
 * - 待支付 approved --撤销付款--> 已撤销 revoked（终态，不再进入待支付）
 * - 已撤销 revoked --管理员显式恢复--> 待支付 approved
 * - 旧版本“撤销已支付货款后自动退回待支付”的遗留行：仍带撤销痕迹的 approved 记录迁移为 revoked
 */
import { mutateGenericRecordsAtomic } from './genericRecordApi';

export interface PaymentRequestRevokeResult {
  ok: boolean;
  msg?: string;
  already?: boolean;
  requestKey?: string;
}

const text = (value: unknown): string => String(value ?? '').trim();
const requestListKey = (owner: string): string => `payment_requests_${owner}`;

/**
 * 撤销链路是否已被显式恢复收口。
 * 恢复只清空 revokedAt/revokedBy/revokeReason，lastRevokedAt 与 revocationHistory 要长期留审计，
 * 因此「有撤销痕迹」不等于「该收口成已撤销」；凡恢复时间不早于最后一次撤销的行都必须放过，
 * 否则管理员刚点完恢复，下一次水合就会把它收回已撤销。
 */
export function isRevocationSettled(row: any): boolean {
  const history = Array.isArray(row?.restorationHistory) ? row.restorationHistory : [];
  const lastRestored = text(row?.restoredAt) || text(history[history.length - 1]?.restoredAt);
  if (!lastRestored) return false;
  const restoredTs = Date.parse(lastRestored);
  // 时间戳读不出时按“不动用户的显式恢复”处理：收口猜错的代价是把正常待支付改回已撤销
  if (Number.isNaN(restoredTs)) return true;
  const lastRevoked = text(row?.lastRevokedAt) || text(row?.revokedAt);
  const revokedTs = Date.parse(lastRevoked);
  return Number.isNaN(revokedTs) || restoredTs >= revokedTs;
}

/** 待支付页面撤销付款：不涉及银行/记账，只把申请转为终态“已撤销”并记录原因。 */
export async function revokePendingPaymentRequest(params: {
  owner: string;
  requestKey: string;
  reason: string;
  operator?: string;
}): Promise<PaymentRequestRevokeResult> {
  const owner = text(params.owner);
  const requestKey = text(params.requestKey);
  const reason = text(params.reason);
  const operator = text(params.operator) || text(localStorage.getItem('username')) || '管理员';
  if (!owner || !requestKey) return { ok: false, msg: '缺少付款申请标识' };
  if (!reason) return { ok: false, msg: '请填写撤销原因' };
  const now = new Date().toISOString();
  const result = await mutateGenericRecordsAtomic<{ applied: boolean; already: boolean; reason?: string }>(
    requestListKey(owner),
    rows => {
      const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === requestKey);
      if (idx < 0) return { rows, changed: false, result: { applied: false, already: false, reason: '未找到该付款申请' } };
      const old = rows[idx];
      if (text(old.recordType) === 'receipt') {
        return { rows, changed: false, result: { applied: false, already: false, reason: '该记录是收款确认单，不是付款申请' } };
      }
      if (text(old.status) === 'revoked') {
        return { rows, changed: false, result: { applied: true, already: true } };
      }
      if (text(old.status) !== 'approved') {
        return { rows, changed: false, result: { applied: false, already: false, reason: `申请当前状态为“${text(old.status) || '未知'}”，不能撤销付款` } };
      }
      rows[idx] = {
        ...old,
        status: 'revoked',
        revokedAt: now,
        revokedBy: operator,
        revokeReason: reason,
        lastRevokedAt: now,
        lastRevokedBy: operator,
        lastRevocationReason: reason,
        updatedAt: now,
        revocationHistory: [
          ...(Array.isArray(old.revocationHistory) ? old.revocationHistory : []),
          { action: 'revoke-pending-payment', requestKey, revokedAt: now, revokedBy: operator, reason },
        ],
      };
      return { rows, changed: true, result: { applied: true, already: false } };
    },
  );
  if (!result.ok) return { ok: false, msg: result.reason || '撤销付款失败，请重试' };
  const detail = result.result;
  if (!detail?.applied) return { ok: false, msg: detail?.reason || '撤销付款失败，请刷新后重试' };
  return { ok: true, already: detail.already, requestKey };
}

/** 显式恢复：仅已撤销的付款申请可以回到待支付，原撤销痕迹保留用于审计。 */
export async function restoreRevokedPaymentRequest(params: {
  owner: string;
  requestKey: string;
  operator?: string;
  reason?: string;
}): Promise<PaymentRequestRevokeResult> {
  const owner = text(params.owner);
  const requestKey = text(params.requestKey);
  const operator = text(params.operator) || text(localStorage.getItem('username')) || '管理员';
  const reason = text(params.reason) || '手动恢复为待支付';
  if (!owner || !requestKey) return { ok: false, msg: '缺少付款申请标识' };
  const now = new Date().toISOString();
  const result = await mutateGenericRecordsAtomic<{ applied: boolean; already: boolean; reason?: string }>(
    requestListKey(owner),
    rows => {
      const idx = rows.findIndex((row: any) => text(row?.key || row?.id) === requestKey);
      if (idx < 0) return { rows, changed: false, result: { applied: false, already: false, reason: '未找到该付款申请' } };
      const old = rows[idx];
      if (text(old.recordType) === 'receipt') {
        return { rows, changed: false, result: { applied: false, already: false, reason: '该记录是收款确认单，不能恢复为待支付' } };
      }
      if (text(old.status) === 'approved') {
        return { rows, changed: false, result: { applied: true, already: true } };
      }
      if (text(old.status) !== 'revoked') {
        return { rows, changed: false, result: { applied: false, already: false, reason: `申请当前状态为“${text(old.status) || '未知'}”，不能恢复` } };
      }
      rows[idx] = {
        ...old,
        status: 'approved',
        revokedAt: '',
        revokedBy: '',
        revokeReason: '',
        restoredAt: now,
        restoredBy: operator,
        updatedAt: now,
        restorationHistory: [
          ...(Array.isArray(old.restorationHistory) ? old.restorationHistory : []),
          { action: 'restore-pending-payment', requestKey, restoredAt: now, restoredBy: operator, reason },
        ],
      };
      return { rows, changed: true, result: { applied: true, already: false } };
    },
  );
  if (!result.ok) return { ok: false, msg: result.reason || '恢复付款申请失败，请重试' };
  const detail = result.result;
  if (!detail?.applied) return { ok: false, msg: detail?.reason || '恢复付款申请失败，请刷新后重试' };
  return { ok: true, already: detail.already, requestKey };
}

/**
 * 兼容旧版本：撤销已支付货款时曾把申请改回 approved。
 * 这些行带有 lastRevokedAt/revocationHistory 且没有重新支付，统一收敛为 revoked。
 */
export async function migrateLegacyRevivedPaymentRequests(owner: string): Promise<number> {
  const root = text(owner);
  if (!root) return 0;
  try {
    const result = await mutateGenericRecordsAtomic<number>(requestListKey(root), rows => {
      let migrated = 0;
      const next = rows.map((row: any) => {
        if (!row || text(row.recordType) === 'receipt' || text(row.status) !== 'approved') return row;
        if (isRevocationSettled(row)) return row;
        const hasRevokeTrace = !!text(row.lastRevokedAt) || (
          Array.isArray(row.revocationHistory)
          && row.revocationHistory.some((entry: any) => entry && (entry.paymentKey || entry.action === 'revoke-payment'))
        );
        if (!hasRevokeTrace) return row;
        migrated += 1;
        const revokedAt = text(row.revokedAt || row.lastRevokedAt) || new Date().toISOString();
        const revokedBy = text(row.revokedBy || row.lastRevokedBy);
        const reason = text(row.revokeReason || row.lastRevocationReason) || '撤销已支付货款';
        return {
          ...row,
          status: 'revoked',
          revokedAt,
          revokedBy,
          revokeReason: reason,
          updatedAt: new Date().toISOString(),
        };
      });
      return { rows: next, changed: migrated > 0, result: migrated };
    });
    return result.ok ? Number(result.result) || 0 : 0;
  } catch {
    return 0;
  }
}
