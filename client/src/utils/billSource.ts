/** 供应商账单“账单来源”口径。 */
export const BILL_SOURCE_BY_PURCHASER = '按采方入账';
/** 采购账单“账单来源”口径。 */
export const BILL_SOURCE_BY_SUPPLIER = '按供方入账';

/**
 * 账单展示/筛选/导出的统一来源。
 * 历史数据中按采方入账的账单可能没有 billSource（或仍保存原来源），
 * 只要对账结果已经是“按采方入账”，来源统一显示为“按采方入账”。
 */
export function resolveBillSource(record: any): string {
  if (String(record?.reconResult ?? '').trim() === BILL_SOURCE_BY_PURCHASER) {
    return BILL_SOURCE_BY_PURCHASER;
  }
  if (String(record?.reconcileResult ?? '').trim() === BILL_SOURCE_BY_SUPPLIER) {
    return BILL_SOURCE_BY_SUPPLIER;
  }
  return String(record?.billSource ?? '').trim();
}
