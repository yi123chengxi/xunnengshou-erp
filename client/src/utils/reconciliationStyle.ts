/** 对账明细按款式编码汇总：同时保留双方数量与加权平均单价。 */
import { roundBillDecimal } from './billDecimal';
export interface ReconStyleEntry {
  styleCode: string;
  qty: number;
  price: number;
}

export interface ReconStyleCompareRow {
  styleCode: string;
  ourQty: number;
  theirQty: number;
  ourPrice: number;
  theirPrice: number;
}

interface StyleAccumulator {
  ourQty: number;
  ourAmount: number;
  theirQty: number;
  theirAmount: number;
}

export const buildReconStyleCompare = (
  ourEntries: ReconStyleEntry[],
  theirEntries: ReconStyleEntry[],
): ReconStyleCompareRow[] => {
  const grouped = new Map<string, StyleAccumulator>();
  const bucketOf = (styleCode: string): StyleAccumulator => {
    const key = String(styleCode || '').trim() || '未知款式';
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { ourQty: 0, ourAmount: 0, theirQty: 0, theirAmount: 0 };
      grouped.set(key, bucket);
    }
    return bucket;
  };

  (Array.isArray(ourEntries) ? ourEntries : []).forEach((entry) => {
    const bucket = bucketOf(entry.styleCode);
    const qty = Number(entry.qty) || 0;
    const price = Number(entry.price) || 0;
    bucket.ourQty += qty;
    bucket.ourAmount += qty * price;
  });
  (Array.isArray(theirEntries) ? theirEntries : []).forEach((entry) => {
    const bucket = bucketOf(entry.styleCode);
    const qty = Number(entry.qty) || 0;
    const price = Number(entry.price) || 0;
    bucket.theirQty += qty;
    bucket.theirAmount += qty * price;
  });

  return Array.from(grouped.entries()).map(([styleCode, bucket]) => ({
    styleCode,
    ourQty: roundBillDecimal(bucket.ourQty),
    theirQty: roundBillDecimal(bucket.theirQty),
    ourPrice: bucket.ourQty !== 0 ? roundBillDecimal(bucket.ourAmount / bucket.ourQty) : 0,
    theirPrice: bucket.theirQty !== 0 ? roundBillDecimal(bucket.theirAmount / bucket.theirQty) : 0,
  }));
};
