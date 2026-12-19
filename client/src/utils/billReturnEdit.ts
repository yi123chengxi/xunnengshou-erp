/**
 * 退货账单编辑口径（供应商账单明细 / 采购商采购账单共用）。
 *
 * 退货登记新建时，界面录入正数，落库时由 returnRegister.ts 统一转为负数数量；
 * 编辑既有退货单时沿用同一业务口径：数量始终为负数，单价保持非负，金额按数量×单价重算。
 * 普通账单仍沿用原有非负数量输入，不受影响。
 */

export interface ReturnBillLike {
  docType?: unknown;
  billSource?: unknown;
  returnNo?: unknown;
  outboundNo?: unknown;
  id?: unknown;
  key?: unknown;
}

const RETURN_DOC_PREFIX = /^(?:bill-)?RT-/i;

/** 判断账单是否为退货登记生成的退货单（兼容只落库了其中部分标识的存量记录） */
export const isReturnBill = (record?: ReturnBillLike | null): boolean => {
  if (!record) return false;
  if (String(record.docType ?? '').trim().toLowerCase() === 'return') return true;
  if (String(record.billSource ?? '').trim() === '退货登记') return true;
  if (String(record.returnNo ?? '').trim()) return true;
  return [record.outboundNo, record.id, record.key]
    .some(value => RETURN_DOC_PREFIX.test(String(value ?? '').trim()));
};

/** 退货数量归一：无论界面录入正数还是负数，落库/展示均保持非零负数；0 仍为 0 */
export const normalizeReturnQuantity = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  return -Math.abs(n);
};

/** 按账单类型归一可编辑数量：退货单转负数，普通账单保持原数值转换 */
export const normalizeEditableBillQuantity = (value: unknown, returnBill: boolean): number => {
  if (returnBill) return normalizeReturnQuantity(value);
  return Number(value) || 0;
};

/** 明细行是否有内容：数量/单价只要非零即保留，避免负数的退货行被有效行过滤误删 */
export const hasBillItemData = (item?: {
  styleCode?: unknown;
  productCode?: unknown;
  quantity?: unknown;
  unitPrice?: unknown;
} | null): boolean => {
  if (!item) return false;
  return String(item.styleCode ?? '').trim() !== ''
    || String(item.productCode ?? '').trim() !== ''
    || (Number(item.quantity) || 0) !== 0
    || (Number(item.unitPrice) || 0) !== 0;
};
