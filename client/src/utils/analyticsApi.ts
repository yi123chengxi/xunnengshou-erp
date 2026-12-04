import request from './request';

export type AnalyticsScope = 'supplier-pay' | 'purchaser-dashboard' | 'supplier-dashboard' | 'boss';

export type AnalyticsSourceName =
  | 'products'
  | 'orders'
  | 'customerBills'
  | 'supplierPayments'
  | 'receipts'
  | 'bankAccounts'
  | 'salaries'
  | 'dailyBookkeeping'
  | 'reimbursements'
  | 'salesOutbound'
  | 'purchaserBills'
  | 'purchaserSuppliers'
  | 'productionOrders'
  | 'processingOrders'
  | 'purchaseRequisitions'
  | 'schedules'
  | 'prodInbound'
  | 'warehouses'
  | 'inventoryOutbound'
  | 'stockChangeLogs'
  | 'warehouseStockStats'
  | 'warehouseUrgentStats'
  | 'warehousePickStats'
  | 'warehouseNotes'
  | 'warehouseOrderLabels'
  | 'newstyleProgress'
  | 'newstylePhotos'
  | 'newstyleArrivals'
  | 'newstyleListings'
  | 'salesStats'
  | 'productionScheduleLines'
  | 'deferredProduction'
  | 'productionLineCapacity'
  | 'productionTemplates';

export async function fetchAnalyticsSummary<T>(scope: AnalyticsScope): Promise<T> {
  const response = await request.get('/analytics/summary', { params: { scope }, timeout: 45000 });
  if (response.data?.code !== 200 || !response.data?.data) {
    throw new Error(response.data?.message || '统计数据加载失败');
  }
  return response.data.data as T;
}

export async function fetchAnalyticsSources<T extends Partial<Record<AnalyticsSourceName, any>>>(
  names: AnalyticsSourceName[],
): Promise<T> {
  const response = await request.get('/analytics/sources', {
    params: { names: names.join(',') },
    timeout: 45000,
  });
  if (response.data?.code !== 200 || !response.data?.data?.sources) {
    throw new Error(response.data?.message || '统计数据源加载失败');
  }
  return response.data.data.sources as T;
}

export interface CustomerCreditSummary {
  customerName: string;
  customerId: string;
  credit: number;
  purchaseTotal: number;
  receivedPayment: number;
  orderOccupied: number;
  remainingCredit: number;
  generatedAt: string;
}

/** 服务端权威口径：有效额度 + 已收 - 采购 - 占用中余额订单。 */
export async function fetchCustomerCreditSummary(customerName: string): Promise<CustomerCreditSummary | null> {
  const name = String(customerName || '').trim();
  if (!name) return null;
  const response = await request.get('/analytics/customer-credit', {
    params: { name },
    timeout: 20000,
  });
  if (response.data?.code !== 200 || !response.data?.data) return null;
  return response.data.data as CustomerCreditSummary;
}
