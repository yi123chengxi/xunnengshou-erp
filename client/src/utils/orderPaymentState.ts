export interface OrderPaymentLike {
  orderStatus?: string;
  payMethod?: string;
  orderTag?: string;
  orderTags?: string;
  productAmount?: number | string;
  freight?: number | string;
  paidAmount?: number | string;
  payTime?: string;
  payConfirmed?: boolean;
  orderLog?: string;
  [key: string]: any;
}

/** 余额支付订单收满后，状态必须由收款事实推进到“已付款”。 */
export function normalizeOrderPaymentState<T extends OrderPaymentLike>(record: T): T {
  const tags = `${String(record.orderTag || '')},${String(record.orderTags || '')}`;
  const isBalancePay = String(record.payMethod || '') === '余额支付' || tags.includes('余额支付');
  const status = String(record.orderStatus || '');
  const total = (Number(record.productAmount) || 0) + (Number(record.freight) || 0);
  const paid = Number(record.paidAmount) || 0;
  const hasReceipt = Boolean(record.payTime || record.payConfirmed)
    || String(record.orderLog || '').includes('确认收款');

  if (isBalancePay && (status === '待付款' || status === '部分付款')
    && total > 0 && paid + 0.01 >= total && hasReceipt) {
    return {
      ...record,
      orderStatus: '已付款',
      payTime: record.payTime || new Date().toLocaleString('zh-CN'),
    };
  }
  return record;
}
