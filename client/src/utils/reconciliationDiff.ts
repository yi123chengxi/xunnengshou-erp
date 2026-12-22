import { buildReconStyleCompare } from './reconciliationStyle';

export interface ReconDiffItemLike {
  itemNo?: string;
  styleCode?: string;
  ourStyleCode?: string;
  theirStyleCode?: string;
  itemName?: string;
  ourQty?: number;
  theirQty?: number;
  ourPrice?: number;
  theirPrice?: number;
  ourSubTotal?: number;
  theirSubTotal?: number;
  match?: boolean;
}

export type ReconDiffIssue =
  | { kind: 'itemNo'; itemNo: string; ourQty: number; theirQty: number; ourPrice: number; theirPrice: number }
  | { kind: 'qty'; itemNo: string; ourQty: number; theirQty: number }
  | { kind: 'price'; itemNo: string; ourPrice: number; theirPrice: number }
  | { kind: 'styleCode'; itemNo: string; ourStyle: string; theirStyle: string }
  | { kind: 'styleQty'; styleCode: string; ourQty: number; theirQty: number };

export interface ReconDiffAnalysis {
  amountEqual: boolean;
  amountDiff: number;
  itemNoEqual: boolean;
  qtyEqual: boolean;
  priceEqual: boolean;
  styleCodeEqual: boolean;
  styleQtyEqual: boolean;
  detailsEqual: boolean;
  /** 金额、数量、货号一致，仅行级明细（典型为单价）不一致时可人工确认完整对账 */
  canConfirmComplete: boolean;
  issues: ReconDiffIssue[];
  summary: string;
}

const QTY_EPS = 1e-6;
const MONEY_EPS = 0.005;
const qtyEqual = (a: number, b: number): boolean => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= QTY_EPS;
const moneyEqual = (a: number, b: number): boolean => Math.abs((Number(a) || 0) - (Number(b) || 0)) < MONEY_EPS;
const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
const qtyText = (n: number): string => {
  const v = Number(n) || 0;
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000);
};
const moneyText = (n: number): string =>
  `¥${round2(Number(n) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const analyzeReconDiff = (input: {
  ourAmount: number;
  theirAmount: number;
  details?: ReconDiffItemLike[];
  styleCompare?: Array<{ styleCode?: string; ourQty?: number; theirQty?: number }>;
}): ReconDiffAnalysis => {
  const details = Array.isArray(input.details) ? input.details : [];
  const ourAmount = Number(input.ourAmount) || 0;
  const theirAmount = Number(input.theirAmount) || 0;
  const amountEqual = moneyEqual(ourAmount, theirAmount);
  const amountDiff = round2(Math.abs(ourAmount - theirAmount));
  const issues: ReconDiffIssue[] = [];
  let itemNoEqual = true;
  let qtyEqualAll = true;
  let priceEqualAll = true;
  let styleCodeEqualAll = true;

  details.forEach((d, index) => {
    const itemNo = String(d?.itemNo || '').trim() || `第${index + 1}行`;
    const ourQty = Number(d?.ourQty) || 0;
    const theirQty = Number(d?.theirQty) || 0;
    const ourPrice = Number(d?.ourPrice) || 0;
    const theirPrice = Number(d?.theirPrice) || 0;
    const ourStyle = String(d?.ourStyleCode ?? d?.styleCode ?? '').trim();
    const theirStyle = String(d?.theirStyleCode ?? d?.styleCode ?? '').trim();
    const ourHas = Math.abs(ourQty) > QTY_EPS || Math.abs(ourPrice) > MONEY_EPS;
    const theirHas = Math.abs(theirQty) > QTY_EPS || Math.abs(theirPrice) > MONEY_EPS;
    if (!ourHas && !theirHas) return;
    if (ourHas !== theirHas) {
      itemNoEqual = false;
      qtyEqualAll = false;
      issues.push({ kind: 'itemNo', itemNo, ourQty, theirQty, ourPrice, theirPrice });
      return;
    }
    if (!qtyEqual(ourQty, theirQty)) {
      qtyEqualAll = false;
      issues.push({ kind: 'qty', itemNo, ourQty, theirQty });
    }
    if (!moneyEqual(ourPrice, theirPrice)) {
      priceEqualAll = false;
      issues.push({ kind: 'price', itemNo, ourPrice, theirPrice });
    }
    if (ourStyle && theirStyle && ourStyle !== theirStyle) {
      styleCodeEqualAll = false;
      issues.push({ kind: 'styleCode', itemNo, ourStyle, theirStyle });
    }
  });

  const styleRows = Array.isArray(input.styleCompare) && input.styleCompare.length > 0
    ? input.styleCompare
    : buildReconStyleCompare(
      details.map(d => ({ styleCode: d.styleCode || '', qty: Number(d.ourQty) || 0, price: Number(d.ourPrice) || 0 })),
      details.map(d => ({ styleCode: d.styleCode || '', qty: Number(d.theirQty) || 0, price: Number(d.theirPrice) || 0 })),
    );
  const styleQtyEqual = styleRows.every(s => qtyEqual(Number(s.ourQty) || 0, Number(s.theirQty) || 0));
  if (!styleQtyEqual && qtyEqualAll && styleCodeEqualAll) {
    styleRows.forEach(s => {
      const oq = Number(s.ourQty) || 0;
      const tq = Number(s.theirQty) || 0;
      if (!qtyEqual(oq, tq)) {
        issues.push({ kind: 'styleQty', styleCode: String(s.styleCode || '未知款式'), ourQty: oq, theirQty: tq });
      }
    });
  }

  const detailsEqual = itemNoEqual && qtyEqualAll && priceEqualAll && styleCodeEqualAll && styleQtyEqual;
  const canConfirmComplete = amountEqual && itemNoEqual && qtyEqualAll && styleCodeEqualAll
    && styleQtyEqual && !priceEqualAll && details.length > 0;

  let summary = '';
  if (!amountEqual) {
    const parts: string[] = [];
    if (!itemNoEqual) parts.push('货号不一致（存在仅一方有的明细）');
    if (!qtyEqualAll && itemNoEqual) parts.push('数量不一致');
    if (!priceEqualAll) parts.push('单价不一致');
    if (!styleCodeEqualAll) parts.push('款式编码不一致');
    if (!styleQtyEqual && qtyEqualAll && styleCodeEqualAll) parts.push('款式汇总数量不一致');
    const base = `金额不一致（差额 ${moneyText(amountDiff)}）`;
    summary = parts.length > 0
      ? `${base}，${parts.join('、')}`
      : (details.length > 0 ? `${base}，数量、货号和单价均一致，需人工核查` : `${base}，需人工核查`);
  } else if (detailsEqual) {
    summary = '';
  } else if (canConfirmComplete) {
    summary = '金额一致，数量和货号一致，明细不一致';
  } else if (!itemNoEqual) {
    const parts: string[] = ['货号不一致（存在仅一方有的明细）'];
    if (!priceEqualAll) parts.push('单价不一致');
    if (!styleQtyEqual) parts.push('款式汇总数量不一致');
    summary = `金额一致，${parts.join('、')}`;
  } else if (!qtyEqualAll) {
    const tail = !priceEqualAll ? '数量和单价不一致' : '数量不一致';
    summary = `金额一致，货号一致，${tail}`;
  } else if (!priceEqualAll && styleCodeEqualAll) {
    summary = '金额一致，数量和货号一致，明细单价不一致';
  } else {
    const parts: string[] = [];
    if (!styleCodeEqualAll) parts.push('款式编码不一致');
    if (!styleQtyEqual && qtyEqualAll && styleCodeEqualAll) parts.push('款式汇总数量不一致');
    summary = `金额一致，${parts.length > 0 ? parts.join('、') : '明细不一致'}`;
  }

  return {
    amountEqual,
    amountDiff,
    itemNoEqual,
    qtyEqual: qtyEqualAll,
    priceEqual: priceEqualAll,
    styleCodeEqual: styleCodeEqualAll,
    styleQtyEqual,
    detailsEqual,
    canConfirmComplete,
    issues,
    summary,
  };
};

/** 将对账差异项格式化成当前页面视角的说明，供查看明细和确认弹窗复用。 */
export const formatReconDiffIssue = (
  issue: ReconDiffIssue,
  opts: { ourLabel?: string; theirLabel?: string } = {},
): string => {
  const our = opts.ourLabel || '本方';
  const their = opts.theirLabel || '对方';
  switch (issue.kind) {
    case 'itemNo':
      return `货号 ${issue.itemNo}：${our}${Math.abs(issue.ourQty) > QTY_EPS || Math.abs(issue.ourPrice) > MONEY_EPS ? '有' : '无'}`
        + `（数量 ${qtyText(issue.ourQty)}，单价 ${moneyText(issue.ourPrice)}），`
        + `${their}${Math.abs(issue.theirQty) > QTY_EPS || Math.abs(issue.theirPrice) > MONEY_EPS ? '有' : '无'}`
        + `（数量 ${qtyText(issue.theirQty)}，单价 ${moneyText(issue.theirPrice)}）`;
    case 'qty':
      return `货号 ${issue.itemNo}：数量不一致（${our} ${qtyText(issue.ourQty)}，${their} ${qtyText(issue.theirQty)}）`;
    case 'price':
      return `货号 ${issue.itemNo}：单价不一致（${our} ${moneyText(issue.ourPrice)}，${their} ${moneyText(issue.theirPrice)}）`;
    case 'styleCode':
      return `货号 ${issue.itemNo}：款式编码不一致（${our} ${issue.ourStyle || '空'}，${their} ${issue.theirStyle || '空'}）`;
    case 'styleQty':
      return `款式 ${issue.styleCode}：汇总数量不一致（${our} ${qtyText(issue.ourQty)}，${their} ${qtyText(issue.theirQty)}）`;
    default:
      return '';
  }
};
