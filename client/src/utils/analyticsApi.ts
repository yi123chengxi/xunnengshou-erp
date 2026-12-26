import request from './request';

export type AnalyticsScope =
  | 'supplier-pay'
  | 'supplier-pay-list'
  | 'supplier-pay-detail'
  | 'customer-credit'
  | 'accounting-report'
  | 'shop-operations'
  | 'warehouse-report'
  | 'order-profit'
  | 'purchaser-bills'
  | 'salary-report'
  | 'purchaser-dashboard'
  | 'supplier-dashboard'
  | 'boss';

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
  | 'purchaserPushedOrders'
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

export async function fetchAnalyticsSummary<T>(
  scope: AnalyticsScope,
  params: Record<string, string | number | undefined> = {},
): Promise<T> {
  const response = await request.get('/analytics/summary', { params: { scope, ...params }, timeout: 45000 });
  if (response.data?.code !== 200 || !response.data?.data) {
    throw new Error(response.data?.message || '统计数据加载失败');
  }
  return response.data.data as T;
}

export async function fetchAnalyticsSources<T extends Partial<Record<AnalyticsSourceName, any>>>(
  names: AnalyticsSourceName[],
  options: { warehouseScoped?: boolean } = {},
): Promise<T> {
  const response = await request.get('/analytics/sources', {
    params: {
      names: names.join(','),
      ...(options.warehouseScoped ? { warehouseScoped: '1' } : {}),
    },
    timeout: 45000,
  });
  if (response.data?.code !== 200 || !response.data?.data?.sources) {
    throw new Error(response.data?.message || '统计数据源加载失败');
  }
  return response.data.data.sources as T;
}
