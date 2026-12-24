/**
 * 对账记录与采购账单的匹配规则：
 * - 账单 key / orderNo / matchedBillKey 等精确凭证优先；
 * - 同一供应商主体下若存在多张相同出库单号账单，禁止用出库单号自动回退匹配，只能手动关联。
 */

const text = (value: unknown): string => String(value ?? '').trim();
const norm = (value: unknown): string => text(value).toLowerCase();

const sameSupplierParty = (a: any, b: any): boolean => {
  const userA = text(a?.supplierUsername);
  const userB = text(b?.supplierUsername);
  if (userA && userB) return userA === userB;

  const noA = text(a?.supplierNo);
  const noB = text(b?.supplierNo);
  if (noA && noB) return noA === noB;

  const codeA = text(a?.supplierCode);
  const codeB = text(b?.supplierCode);
  if (codeA && codeB) return codeA === codeB;

  const nameA = norm(a?.supplierName || a?.supplier);
  const nameB = norm(b?.supplierName || b?.supplier);
  return !!nameA && nameA === nameB;
};

export const hasDuplicateOutboundNoForSameSupplier = (allBills: any[], bill: any): boolean => {
  const no = text(bill?.outboundNo);
  if (!no || !Array.isArray(allBills)) return false;
  let count = 0;
  for (const row of allBills) {
    if (!row || text(row.outboundNo) !== no) continue;
    if (!sameSupplierParty(row, bill)) continue;
    count += 1;
    if (count > 1) return true;
  }
  return false;
};

const supplierPartyCompatible = (record: any, bill: any): boolean => {
  const recordName = text(record?.supplierName);
  const billName = text(bill?.supplier);
  if (!recordName || !billName) return true;
  if (norm(recordName) === norm(billName)) return true;
  return !!record?.supplierUsername && record.supplierUsername === bill?.supplierUsername;
};

const explicitBillCredential = (record: any, bill: any): boolean => (
  (!!record?.orderNo && record.orderNo === bill?.key)
  || (!!record?.matchedBillKey && record.matchedBillKey === bill?.key)
);

const docNoFallbackAllowed = (list: any[], bill: any, allBills: any[]): boolean => {
  if (hasDuplicateOutboundNoForSameSupplier(allBills, bill)) return false;
  const no = text(bill?.outboundNo);
  return !!no && list.filter((record: any) => (
    !!record?.docNo && text(record.docNo) === no
  )).length === 1;
};

export const matchSupplierInitiatedRecon = (
  list: any[],
  bill: any,
  allBills: any[] = [],
): boolean => {
  const base = (record: any) => (
    (record?.initiator || (record?.source === 'bill' ? 'supplier' : '')) === 'supplier'
    && supplierPartyCompatible(record, bill)
  );
  if (list.some((record: any) => base(record) && explicitBillCredential(record, bill))) return true;
  if (!docNoFallbackAllowed(list.filter(base), bill, allBills)) return false;
  return true;
};

export const matchPurchaserInitiatedRecon = (
  list: any[],
  bill: any,
  allBills: any[] = [],
): boolean => {
  const base = (record: any) => (
    record?.source === 'bill'
    && record?.initiator === 'purchaser'
    && supplierPartyCompatible(record, bill)
  );
  if (list.some((record: any) => base(record) && explicitBillCredential(record, bill))) return true;
  if (!docNoFallbackAllowed(list.filter(base), bill, allBills)) return false;
  return true;
};

export const aliveReconOfBill = (list: any[], bill: any, allBills: any[] = []): any[] => (
  Array.isArray(list) ? list : []
).filter(record => (
  record
  && !record.delisted
  && (
    matchSupplierInitiatedRecon([record], bill, allBills)
    || matchPurchaserInitiatedRecon([record], bill, allBills)
  )
));
