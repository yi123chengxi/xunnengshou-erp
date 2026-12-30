import type { BroadbandAccountRecord } from './broadbandAccountList';

export const BROADBAND_RECHARGE_SOURCE = 'broadband' as const;
export const BROADBAND_RECHARGE_CATEGORY = '管理费用-宽带费';
export const BROADBAND_RECHARGE_DEBIT_SUBJECT = '管理费用';
export const BROADBAND_RECHARGE_CREDIT_SUBJECT = '银行存款';

const text = (value: unknown): string => String(value ?? '').trim();

export interface BroadbandRechargeRequest {
  key: string;
  requestNo: string;
  amount: number;
  category?: string;
  description?: string;
  recvType?: 'bank' | 'qrcode';
  recvAccountName?: string;
  debitSubject?: string;
  creditSubject?: string;
  source?: string;
  status?: string;
  recordType?: 'payment' | 'receipt';
  applicant?: string;
  applicantName?: string;
  applyDate?: string;
  reviewer?: string;
  reviewedAt?: string;
  payer?: string;
  paidAt?: string;
  payAccount?: string;
  payScreenshot?: string;
  broadbandRecordKey?: string;
  broadbandAccount?: string;
  broadbandName?: string;
  broadbandRemark?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface BuiltBroadbandRechargeRequest extends BroadbandRechargeRequest {
  category: string;
  description: string;
  recvType: 'bank';
  recvAccountName: string;
  debitSubject: string;
  creditSubject: string;
  source: typeof BROADBAND_RECHARGE_SOURCE;
  status: 'pending_review';
  applicant: string;
  applicantName: string;
  applyDate: string;
  broadbandRecordKey: string;
  broadbandAccount: string;
  broadbandName: string;
  broadbandRemark: string;
  createdAt: string;
  updatedAt: string;
}

export interface BroadbandRechargeDraftInput {
  broadband: BroadbandAccountRecord;
  amount: number;
  remark?: string;
  key: string;
  requestNo: string;
  applicant: string;
  applicantName: string;
  applyDate: string;
  nowIso: string;
}

/** 金额只保存到分，非正数或非法值返回 0，供表单校验。 */
export const normalizeBroadbandRechargeAmount = (value: unknown): number => {
  const n = typeof value === 'number'
    ? value
    : Number(text(value).replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
};

/** 与收/付申请页保持同一编号规则。 */
export const generatePaymentRequestNo = (
  rows: Array<{ requestNo?: unknown }>,
  now = new Date(),
): string => {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const prefix = `FK${y}${m}${d}`;
  const seqs = (Array.isArray(rows) ? rows : [])
    .map(row => text(row?.requestNo))
    .filter(value => value.startsWith(prefix))
    .map(value => parseInt(value.slice(-3), 10) || 0);
  const next = (seqs.length ? Math.max(...seqs) : 0) + 1;
  return `${prefix}${String(next).padStart(3, '0')}`;
};

/**
 * 生成标准付款审核记录。审核、支付、银行出账、简易账薄/会计分录仍由
 * 收/付申请页统一处理，宽带页不另写一套资金流程。
 */
export const buildBroadbandRechargeRequest = (
  input: BroadbandRechargeDraftInput,
): BuiltBroadbandRechargeRequest => {
  const account = text(input.broadband.account);
  const name = text(input.broadband.name);
  const remark = text(input.remark);
  const target = `${account}${name ? `（${name}）` : ''}`;
  return {
    key: text(input.key),
    requestNo: text(input.requestNo),
    amount: normalizeBroadbandRechargeAmount(input.amount),
    category: BROADBAND_RECHARGE_CATEGORY,
    description: `宽带充值-${target}${remark ? `；${remark}` : ''}`,
    recvType: 'bank',
    recvAccountName: name || '宽带运营商',
    debitSubject: BROADBAND_RECHARGE_DEBIT_SUBJECT,
    creditSubject: BROADBAND_RECHARGE_CREDIT_SUBJECT,
    source: BROADBAND_RECHARGE_SOURCE,
    status: 'pending_review',
    applicant: text(input.applicant),
    applicantName: text(input.applicantName) || text(input.applicant),
    applyDate: text(input.applyDate),
    broadbandRecordKey: text(input.broadband.key),
    broadbandAccount: account,
    broadbandName: name,
    broadbandRemark: remark,
    createdAt: text(input.nowIso),
    updatedAt: text(input.nowIso),
  };
};

/** 只有使用人为空时才允许删除宽带账号。 */
export const isBroadbandAccountDeletable = (record: BroadbandAccountRecord): boolean =>
  !(Array.isArray(record.users) ? record.users : []).some(user => !!text(user));

export const isPaidBroadbandRecharge = (request: BroadbandRechargeRequest): boolean =>
  text(request.source) === BROADBAND_RECHARGE_SOURCE
  && text(request.status) === 'paid'
  && text(request.recordType) !== 'receipt';

const rechargeTimeOf = (request: BroadbandRechargeRequest): number => {
  const candidates = [request.updatedAt, request.paidAt, request.createdAt];
  for (const candidate of candidates) {
    const ts = Date.parse(text(candidate));
    if (Number.isFinite(ts)) return ts;
  }
  return 0;
};

/** 按宽带记录键分组，只包含真实支付成功的充值申请；撤销/恢复待支付后会自动移出。 */
export const groupBroadbandRechargeDetails = (
  requests: BroadbandRechargeRequest[],
): Map<string, BroadbandRechargeRequest[]> => {
  const grouped = new Map<string, BroadbandRechargeRequest[]>();
  (Array.isArray(requests) ? requests : []).forEach((request, index) => {
    if (!request || !isPaidBroadbandRecharge(request)) return;
    const recordKey = text(request.broadbandRecordKey);
    if (!recordKey) return;
    const list = grouped.get(recordKey) || [];
    list.push({ ...request, _sortIndex: index } as BroadbandRechargeRequest & { _sortIndex: number });
    grouped.set(recordKey, list);
  });
  grouped.forEach((list, key) => {
    list.sort((a, b) => {
      const diff = rechargeTimeOf(b) - rechargeTimeOf(a);
      if (diff !== 0) return diff;
      const ai = Number((a as BroadbandRechargeRequest & { _sortIndex?: number })._sortIndex) || 0;
      const bi = Number((b as BroadbandRechargeRequest & { _sortIndex?: number })._sortIndex) || 0;
      return ai - bi;
    });
    grouped.set(key, list.map(item => {
      const clean = { ...item } as BroadbandRechargeRequest & { _sortIndex?: number };
      delete clean._sortIndex;
      return clean;
    }));
  });
  return grouped;
};

export const broadbandRechargeDetailsFor = (
  requests: BroadbandRechargeRequest[],
  broadbandRecordKey: string,
): BroadbandRechargeRequest[] =>
  groupBroadbandRechargeDetails(requests).get(text(broadbandRecordKey)) || [];

export const summarizeBroadbandRecharge = (
  details: BroadbandRechargeRequest[],
): { count: number; amount: number } => {
  const list = Array.isArray(details) ? details : [];
  return {
    count: list.length,
    amount: Math.round(list.reduce((sum, item) => sum + (Number(item.amount) || 0), 0) * 100) / 100,
  };
};
