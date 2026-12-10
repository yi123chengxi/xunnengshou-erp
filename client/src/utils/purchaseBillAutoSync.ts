/** 供应商账单明细：余额支付订单发货后是否自动同步到采购商采购账单。 */
export const autoOrderBillSyncKey = (owner: string): string =>
  `auto_order_bill_sync_${owner}`;

/** 存量环境默认开启，只有明确保存为 '0' 才视为关闭。 */
export const readAutoOrderBillSync = (owner: string): boolean => {
  try {
    return localStorage.getItem(autoOrderBillSyncKey(owner)) !== '0';
  } catch {
    return true;
  }
};

export const shouldAutoSyncOrderToPurchaseBill = (
  switchEnabled: boolean,
  orderSource: unknown,
  payMethod: unknown,
): boolean =>
  switchEnabled
  && String(orderSource || '').trim() === '采购商推送'
  && String(payMethod || '').trim() === '余额支付';
