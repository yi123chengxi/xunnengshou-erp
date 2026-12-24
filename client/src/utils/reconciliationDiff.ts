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
  | { kind: 'styleQty'; styleCode: string; ourQty: number; theirQty: number }
  | { kind: 'stylePrice'; styleCode: string; ourPrice: number; theirPrice: number };

export interface ReconStyleDiffResult {
  styleCode: string;
  ourQty: number;
  theirQty: number;
  ourPrice: number;
  theirPrice: number;
  qtyEqual: boolean;
  priceEqual: boolean;
}

export interface ReconDiffAnalysis {
  amountEqual: boolean;
  amountDiff: number;
  itemNoEqual: boolean;
  qtyEqual: boolean;
  priceEqual: boolean;
  styleCodeEqual: boolean;
  styleQtyEqual: boolean;
  stylePriceEqual: boolean;
  styleResults: ReconStyleDiffResult[];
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
  styleCompare?: Array<{
    styleCode?: string;
    ourQty?: number;
    theirQty?: number;
    ourPrice?: number;
    theirPrice?: number;
  }>;
}): ReconDiffAnalysis => {
  const details = Array.isArray(input.details) ? input.details : [];
  const ourAmount = Number(input.ourAmount) || 0;
  const theirAmount = Number(input.theirAmount) || 0;
  const amountEqual = moneyEqual(ourAmount, theirAmount);
  const amountDiff = round2(Math.abs(ourAmount - theirAmount));
  const issues: ReconDiffIssue[] = [];
  let lineItemNoEqual = true;
  let lineQtyEqualAll = true;
  let linePriceEqualAll = true;
  let styleCodeEqualAll = true;
  const priceIssueStyles = new Set<string>();

  const styleRows = Array.isArray(input.styleCompare) && input.styleCompare.length > 0
    ? input.styleCompare
    : buildReconStyleCompare(
      details.map(d => ({ styleCode: d.styleCode || '', qty: Number(d.ourQty) || 0, price: Number(d.ourPrice) || 0 })),
      details.map(d => ({ styleCode: d.styleCode || '', qty: Number(d.theirQty) || 0, price: Number(d.theirPrice) || 0 })),
    );
  const styleResults: ReconStyleDiffResult[] = styleRows.map(s => {
    const styleCode = String(s.styleCode || '未知款式');
    const ourQty = Number(s.ourQty) || 0;
    const theirQty = Number(s.theirQty) || 0;
    const hasPrice = s.ourPrice !== undefined || s.theirPrice !== undefined;
    const ourPrice = Number(s.ourPrice) || 0;
    const theirPrice = Number(s.theirPrice) || 0;
    return {
      styleCode,
      ourQty,
      theirQty,
      ourPrice,
      theirPrice,
      qtyEqual: qtyEqual(ourQty, theirQty),
      priceEqual: !hasPrice || moneyEqual(ourPrice, theirPrice),
    };
  });
  const styleQtyEqual = styleResults.every(s => s.qtyEqual);
  const stylePriceEqual = styleResults.every(s => s.priceEqual);
  // 业务口径：货号是否一致按款式编码汇总数量判断，不再按每条商品编码逐一判断。
  const itemNoEqual = styleQtyEqual;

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
    // 单边商品行不再判为“货号不一致”，但仍是行级明细差异，需保留在明细校验内。
    if (ourHas !== theirHas) {
      lineItemNoEqual = false;
      lineQtyEqualAll = false;
      return;
    }
    if (!qtyEqual(ourQty, theirQty)) {
      lineQtyEqualAll = false;
    }
    if (!moneyEqual(ourPrice, theirPrice)) {
      linePriceEqualAll = false;
      if (ourStyle) priceIssueStyles.add(ourStyle);
      issues.push({ kind: 'price', itemNo, ourPrice, theirPrice });
    }
    if (ourStyle && theirStyle && ourStyle !== theirStyle) {
      styleCodeEqualAll = false;
      issues.push({ kind: 'styleCode', itemNo, ourStyle, theirStyle });
    }
  });

  styleResults.forEach(s => {
    if (!s.qtyEqual) {
      issues.push({ kind: 'styleQty', styleCode: s.styleCode, ourQty: s.ourQty, theirQty: s.theirQty });
    }
    if (!s.priceEqual && !priceIssueStyles.has(s.styleCode)) {
      issues.push({ kind: 'stylePrice', styleCode: s.styleCode, ourPrice: s.ourPrice, theirPrice: s.theirPrice });
    }
  });

  const priceEqualAll = linePriceEqualAll && stylePriceEqual;
  const detailsEqual = itemNoEqual && styleQtyEqual && lineItemNoEqual && lineQtyEqualAll
    && priceEqualAll && styleCodeEqualAll;
  const canConfirmComplete = amountEqual && itemNoEqual && styleCodeEqualAll
    && styleQtyEqual && !detailsEqual && details.length > 0;

  let summary = '';
  if (!amountEqual) {
    const parts: string[] = [];
    if (!itemNoEqual) parts.push('货号不一致（款式编码汇总数量不一致）');
    if (!priceEqualAll) parts.push('单价不一致');
    if (!styleCodeEqualAll) parts.push('款式编码不一致');
    const base = `金额不一致（差额 ${moneyText(amountDiff)}）`;
    summary = parts.length > 0
      ? `${base}，${parts.join('、')}`
      : (details.length > 0 ? `${base}，需人工核查明细` : `${base}，需人工核查`);
  } else if (detailsEqual) {
    summary = '';
  } else if (itemNoEqual && styleQtyEqual && styleCodeEqualAll) {
    summary = '明细不一致';
  } else {
    const parts: string[] = [];
    if (!itemNoEqual) parts.push('货号不一致（款式编码汇总数量不一致）');
    if (!priceEqualAll) parts.push('单价不一致');
    if (!styleCodeEqualAll) parts.push('款式编码不一致');
    summary = parts.length > 0 ? parts.join('、') : '明细不一致';
  }

  return {
    amountEqual,
    amountDiff,
    itemNoEqual,
    qtyEqual: styleQtyEqual,
    priceEqual: priceEqualAll,
    styleCodeEqual: styleCodeEqualAll,
    styleQtyEqual,
    stylePriceEqual,
    styleResults,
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
    case 'stylePrice':
      return `款式 ${issue.styleCode}：汇总单价不一致（${our} ${moneyText(issue.ourPrice)}，${their} ${moneyText(issue.theirPrice)}）`;
    default:
      return '';
  }
};
