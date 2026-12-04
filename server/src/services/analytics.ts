import { store } from '../database/store';
import { listCustomerCreditAdj, listCustomerPaySummary, listCustomerProfiles } from '../database/customer-store';
import { readBusinessRecordsForLegacyKey } from './business-records';
import { isGenericRecordKey, readGenericRecordsAsLegacy } from './generic-sync';

export const ANALYTICS_SOURCE_PREFIXES = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales-order-manage_',
  customerBills: 'pageData_customer_bill-detail_',
  supplierPayments: 'supplier_payments_',
  receipts: 'customerReceipts_',
  bankAccounts: 'pageData_finance_bank-account_',
  salaries: 'hr_salary_',
  dailyBookkeeping: 'daily_bookkeeping_',
  reimbursements: 'reimbursement_',
  salesOutbound: 'sales_outbound_',
  purchaserBills: 'purchaser_bills_',
  purchaserSuppliers: 'purchaser_suppliers_',
  productionOrders: 'pageData_production_production-order_',
  processingOrders: 'pageData_production_processing-order_',
  purchaseRequisitions: 'pageData_production_purchase-requisition_',
  schedules: 'pageData_production_production-schedule_',
  prodInbound: 'pageData_inventory_prod-in-stats_',
  warehouses: 'warehouses_',
  inventoryOutbound: 'inventory_outbound_',
  stockChangeLogs: 'stock_change_log_',
  warehouseStockStats: 'ws_stock_',
  warehouseUrgentStats: 'ws_urgent_',
  warehousePickStats: 'ws_pick_',
  warehouseNotes: 'ws_note_',
  warehouseOrderLabels: 'ws_orderLabel_',
  newstyleProgress: 'newstyle_progress_',
  newstylePhotos: 'newstyle_photo_',
  newstyleArrivals: 'newstyle_arrival_',
  newstyleListings: 'newstyle_listing_',
  salesStats: 'sales_stats_',
  productionScheduleLines: 'production_schedule_lines_',
  deferredProduction: 'sb_deferred_',
  productionLineCapacity: 'production_line_capacity_',
  productionTemplates: 'pageData_production_custom-order-templates_',
} as const;

export type AnalyticsSourceName = keyof typeof ANALYTICS_SOURCE_PREFIXES;

const ALL_SOURCE_NAMES = Object.keys(ANALYTICS_SOURCE_PREFIXES) as AnalyticsSourceName[];
const OBJECT_SOURCE_NAMES = new Set<AnalyticsSourceName>([
  'productionLineCapacity', 'productionTemplates',
]);
const SOURCE_CACHE_TTL_MS = 5_000;
const sourceCache = new Map<string, { expiresAt: number; value: Record<string, any> }>();

const parseRows = (raw: string | null | undefined): any[] => {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

async function readLegacyRows(key: string): Promise<any[]> {
  try {
    const business = await readBusinessRecordsForLegacyKey(key);
    if (business) return business;
  } catch {
    // 未迁移或业务表暂不可用时继续尝试通用记录和旧数据集。
  }
  if (isGenericRecordKey(key)) {
    try {
      const generic = await readGenericRecordsAsLegacy(key);
      if (generic) return parseRows(generic.json);
    } catch {
      // 回退到旧 dataset_store。
    }
  }
  const row = await store.getDataset(key);
  return parseRows(row?.dataset_json);
}

async function readSource(owner: string, name: AnalyticsSourceName): Promise<any> {
  if (name === 'purchaserSuppliers') {
    // 采购商供应商表可能仍在同步数据集；保持只读，不触发旧写回。
    const row = await store.getDataset(`${ANALYTICS_SOURCE_PREFIXES[name]}${owner}`);
    return parseRows(row?.dataset_json);
  }
  if (OBJECT_SOURCE_NAMES.has(name)) {
    const row = await store.getDataset(`${ANALYTICS_SOURCE_PREFIXES[name]}${owner}`);
    if (!row?.dataset_json) return name === 'productionLineCapacity' ? {} : null;
    try {
      return JSON.parse(row.dataset_json);
    } catch {
      return name === 'productionLineCapacity' ? {} : null;
    }
  }
  return readLegacyRows(`${ANALYTICS_SOURCE_PREFIXES[name]}${owner}`);
}

export function normalizeAnalyticsSourceNames(input: unknown): AnalyticsSourceName[] {
  const names = Array.isArray(input)
    ? input
    : String(input || '')
      .split(',')
      .map(name => name.trim())
      .filter(Boolean);
  return Array.from(new Set(names.filter((name): name is AnalyticsSourceName => ALL_SOURCE_NAMES.includes(name as AnalyticsSourceName))));
}

export async function loadAnalyticsSources(
  owner: string,
  requested: unknown,
): Promise<Record<string, any>> {
  const names = normalizeAnalyticsSourceNames(requested);
  const cacheKey = `${owner}|${names.slice().sort().join(',')}`;
  const cached = sourceCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const pairs = await Promise.all(names.map(async name => [name, await readSource(owner, name)] as const));
  const value = Object.fromEntries(pairs);
  sourceCache.set(cacheKey, { expiresAt: Date.now() + SOURCE_CACHE_TTL_MS, value });
  return value;
}

const num = (value: any): number => Number(value) || 0;
const monthOf = (value: any): string => {
  const text = String(value || '');
  const direct = text.match(/^(\d{4})[-/](\d{2})/);
  if (direct) return `${direct[1]}-${direct[2]}`;
  const date = new Date(text.replace(/\//g, '-'));
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};
const dayOf = (value: any): string => {
  const text = String(value || '');
  const direct = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (direct) return `${direct[1]}-${direct[2]}-${direct[3]}`;
  const date = new Date(text.replace(/\//g, '-'));
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const recentMonths = (count: number): string[] => {
  const now = new Date();
  const out: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    out.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`);
  }
  return out;
};
const currentMonth = (): string => recentMonths(1)[0];
const lastMonth = (): string => recentMonths(2)[0];
const currentDay = (): string => dayOf(new Date());

export async function supplierPaySummary(owner: string) {
  const sources = await loadAnalyticsSources(owner, ['purchaserBills', 'supplierPayments', 'purchaserSuppliers']);
  const names = new Set<string>();
  (sources.purchaserSuppliers || []).forEach((row: any) => {
    const name = String(row?.supplierName || row?.name || '').trim();
    if (name) names.add(name);
  });
  const bills = sources.purchaserBills || [];
  const payments = sources.supplierPayments || [];
  bills.forEach((row: any) => {
    const name = String(row?.supplier || row?.supplierName || '').trim();
    if (name) names.add(name);
  });
  payments.forEach((row: any) => {
    const name = String(row?.supplierName || row?.supplier || '').trim();
    if (name) names.add(name);
  });

  const summary = Array.from(names).map(supplierName => {
    const purchaseAmount = bills
      .filter((row: any) => !row?.voided && String(row?.supplier || row?.supplierName || '').trim() === supplierName)
      .reduce((sum: number, row: any) => sum + num(row?.totalAmount), 0);
    const paidRows = payments.filter((row: any) => String(row?.supplierName || row?.supplier || '').trim() === supplierName);
    const paidAmount = paidRows.reduce((sum: number, row: any) => sum + num(row?.amountCents ?? row?.amount) / (row?.amountCents != null ? 100 : 1), 0);
    return {
      supplierName,
      purchaseAmount,
      paidAmount,
      dueAmount: purchaseAmount - paidAmount,
      paidCount: paidRows.length,
    };
  });
  return {
    generatedAt: new Date().toISOString(),
    summary,
    totals: summary.reduce((acc, row) => ({
      purchaseAmount: acc.purchaseAmount + row.purchaseAmount,
      paidAmount: acc.paidAmount + row.paidAmount,
      dueAmount: acc.dueAmount + row.dueAmount,
    }), { purchaseAmount: 0, paidAmount: 0, dueAmount: 0 }),
  };
}

export async function purchaserDashboard(owner: string, username: string) {
  const sources = await loadAnalyticsSources(owner, ['purchaserSuppliers', 'purchaserBills', 'products']);
  const market = await readLegacyRows('market_trade_orders');
  const trades = market.filter((row: any) => row?.purchaserUsername === username || row?.purchaserUsername === owner);
  const suppliers = sources.purchaserSuppliers || [];
  const bills = sources.purchaserBills || [];
  const products = sources.products || [];
  const nowM = currentMonth();
  const months = recentMonths(6);
  const trend = Object.fromEntries(months.map(month => [month, 0])) as Record<string, number>;
  let billTotal = 0;
  let monthAmount = 0;
  let monthBillCount = 0;
  let unreconCount = 0;
  const reconDone = ['一致', '已对账', '对账完成', '按供方入账'];
  bills.forEach((bill: any) => {
    if (!bill) return;
    const amount = num(bill.totalAmount);
    billTotal += amount;
    const month = monthOf(bill.date || bill.createdAt);
    if (month in trend) trend[month] += amount;
    if (month === nowM) {
      monthAmount += amount;
      monthBillCount += 1;
    }
    if (!reconDone.includes(String(bill.reconcileResult || ''))) unreconCount += 1;
  });
  const waitPush = trades.filter((row: any) => row.status === '待推送');
  const pushed = trades.filter((row: any) => row.status === '已推送');
  return {
    generatedAt: new Date().toISOString(),
    approvedCount: suppliers.filter((row: any) => row.cooperationStatus === 'approved').length,
    pendingSupplierCount: suppliers.filter((row: any) => row.cooperationStatus === 'pending').length,
    monthAmount,
    monthBillCount,
    billTotal,
    unreconCount,
    waitPushCount: waitPush.length,
    pushedCount: pushed.length,
    tradeTotal: trades.reduce((sum: number, row: any) => sum + num(row.totalAmount), 0),
    productCount: products.length,
    months,
    trend: months.map(month => Math.round(trend[month] * 100) / 100),
    statusDist: [
      { name: '待推送', value: waitPush.length },
      { name: '已推送', value: pushed.length },
      { name: '其他状态', value: Math.max(0, trades.length - waitPush.length - pushed.length) },
    ],
    recentBills: [...bills]
      .sort((a: any, b: any) => String(b.date || b.createdAt || '').localeCompare(String(a.date || a.createdAt || '')))
      .slice(0, 6),
  };
}

export async function supplierDashboard(owner: string) {
  const sources = await loadAnalyticsSources(owner, [
    'orders', 'products', 'customerBills', 'productionOrders', 'receipts',
  ]);
  const customers = await listCustomerProfiles(owner);
  const customerPaySummary = await listCustomerPaySummary(owner);
  const orders = sources.orders || [];
  const products = sources.products || [];
  const production = sources.productionOrders || [];
  const bills = sources.customerBills || [];
  const receipts = sources.receipts || [];
  const nowM = currentMonth();
  const today = currentDay();
  const months = recentMonths(6);
  const trend = Object.fromEntries(months.map(month => [month, 0])) as Record<string, number>;
  let monthSales = 0;
  let pendingPayCount = 0;
  let pendingShipCount = 0;
  let todaySoldAmount = 0;
  const recentOrders = [...orders]
    .sort((a: any, b: any) => String(b.createTime || b.date || '').localeCompare(String(a.createTime || a.date || '')));
  orders.forEach((order: any) => {
    const status = String(order.orderStatus || '');
    if (status === '待付款') pendingPayCount += 1;
    if (status === '已付款') pendingShipCount += 1;
    if (status !== '已取消' && status !== '待付款' && (order.payTime || ['已付款', '已发货', '已完成'].includes(status))) {
      const amount = num(order.productAmount);
      const month = monthOf(order.payTime || order.createTime || order.date);
      if (month in trend) trend[month] += amount;
      if (month === nowM) monthSales += amount;
      if (dayOf(order.payTime || order.createTime) === today) todaySoldAmount += amount;
    }
  });
  const customerRows = customers.map(row => {
    try { return JSON.parse(row.record_json); } catch { return null; }
  }).filter(Boolean);
  const finished = products.filter((product: any) => product.productType === '成品' && !String(product.productCode || '').startsWith('SEMI-'));
  const activeProduction = production.filter((row: any) => row.status !== '已完成' && row.status !== 'completed' && row.status !== '已取消');
  const pendingPayOrders = orders.filter((row: any) => row.orderStatus === '待付款');
  const pendingShipOrders = orders.filter((row: any) => row.orderStatus === '已付款');
  const todayReceipts = receipts.filter((row: any) => dayOf(row.receiptDate || row.createdAt) === today);
  const todayNewOrders = orders.filter((row: any) => dayOf(row.createTime) === today);
  const todaySoldOrders = orders.filter((row: any) => dayOf(row.payTime || row.createTime) === today);
  const todayShippedOrders = orders.filter((row: any) => dayOf(row.shipTime) === today);
  const todayProdDone = production.filter((row: any) => (
    row.status === 'completed' || row.status === '已完成'
  ) && dayOf(row.updateTime || row.wf?.updatedAt) === today);
  return {
    generatedAt: new Date().toISOString(),
    monthSales,
    pendingPayCount,
    pendingShipCount,
    pendingPay: pendingPayOrders,
    pendingShip: pendingShipOrders,
    debt: customerPaySummary.reduce((sum, row) => {
      try {
        const item = JSON.parse(row.record_json);
        return sum + Math.max(0, (num(item.purchaseTotal) - num(item.receivedTotal)) / 100);
      } catch {
        return sum;
      }
    }, 0),
    stockout: finished.filter((product: any) => num(product.actualStock) <= 0),
    stockoutCount: finished.filter((product: any) => num(product.actualStock) <= 0).length,
    stockQty: finished.reduce((sum: number, product: any) => sum + num(product.actualStock), 0),
    customerCount: customerRows.length,
    boundCount: customerRows.filter((row: any) => row.type === 'purchaser').length,
    productCount: products.length,
    finishedCount: finished.length,
    productionActiveCount: activeProduction.length,
    prodActive: activeProduction,
    prodList: production,
    prodTotal: production.length,
    prodWarning: production.filter((row: any) => row.status === 'warning').length,
    monthBillCount: bills.filter((bill: any) => monthOf(bill.date || bill.createdAt) === nowM).length,
    orderTotal: orders.length,
    todaySoldAmount,
    today: today,
    todayNewOrders,
    todaySoldOrders,
    todayShippedOrders,
    todayReceipts,
    todayReceiptAmount: todayReceipts.reduce((sum: number, row: any) => sum + num(row.amount), 0),
    todayProdDone,
    months,
    trend: months.map(month => Math.round(trend[month] * 100) / 100),
    statusDist: ['待付款', '已付款', '已发货', '已完成', '已取消'].map(name => ({
      name,
      value: orders.filter((row: any) => String(row.orderStatus || '') === name).length,
    })),
    recentOrders: recentOrders.slice(0, 8),
  };
}

/**
 * 单个客户的剩余额度服务端汇总。
 *
 * 客户档案/额度调整/欠款汇总来自 /api/customer 权威真表，订单占用来自商品订单记录表。
 * 订单弹窗直接使用返回值，不再以本机 customer_pay_summary 或订单缓存自行拼接。
 */
export async function customerCreditSummary(owner: string, requestedName: string) {
  const wanted = String(requestedName || '').trim();
  if (!wanted) return null;
  const [profileRows, adjustmentRows, summaryRows, sources] = await Promise.all([
    listCustomerProfiles(owner),
    listCustomerCreditAdj(owner),
    listCustomerPaySummary(owner),
    loadAnalyticsSources(owner, ['orders']),
  ]);
  const parseRecord = (raw: string): any | null => {
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  };
  const profiles = profileRows.map(row => ({ row, record: parseRecord(row.record_json) })).filter(item => !!item.record);
  const profileHit = profiles.find(item => {
    const r: any = item.record;
    return [r.name, r.id, r.purchaserUsername, r.companyNo, r.purchaserNo]
      .map(value => String(value || '').trim())
      .filter(Boolean)
      .includes(wanted);
  });
  if (!profileHit) return null;
  const profile: any = profileHit.record;
  const aliases = new Set<string>([
    wanted,
    profile.name,
    profile.id,
    profile.purchaserUsername,
    profile.companyNo,
    profile.purchaserNo,
  ].map(value => String(value || '').trim()).filter(Boolean));
  const matchesRow = (row: any, nameFields: string[], idFields: string[] = []): boolean =>
    nameFields.some(field => aliases.has(String(row?.[field] || '').trim()))
    || idFields.some(field => aliases.has(String(row?.[field] || '').trim()));

  const baseCredit = num(profile.credit);
  const netAdjust = adjustmentRows.reduce((sum, row) => {
    const rec = parseRecord(row.record_json);
    if (!rec) return sum;
    if (String(rec.customerId || '') !== String(profile.id || '') && !aliases.has(String(rec.customerName || '').trim())) return sum;
    return sum + (rec.type === 'increase' ? num(rec.amount) : -num(rec.amount));
  }, 0);
  const credit = Math.round((baseCredit + netAdjust) * 100) / 100;

  let summary: any = null;
  for (const row of summaryRows) {
    const rec = parseRecord(row.record_json);
    if (!rec) continue;
    if (aliases.has(String(row.rec_key || '').trim()) || aliases.has(String(rec.name || rec.key || '').trim())) {
      summary = rec;
      break;
    }
  }
  const purchaseTotal = num(summary?.purchaseTotal) / 100;
  const receivedPayment = num(summary?.receivedTotal) / 100;
  const orders: any[] = sources.orders || [];
  const orderOccupied = orders.reduce((sum: number, order: any) => {
    if (!order || String(order.auditStatus || '').trim() === '已取消') return sum;
    const status = String(order.orderStatus || '').trim();
    if (!status || ['待付款', '已发货', '已完成', '已取消'].includes(status)) return sum;
    const balancePay = String(order.payMethod || '').trim() === '余额支付'
      || String(order.orderTags || '').includes('余额支付')
      || String(order.orderTag || '').includes('余额支付');
    if (!balancePay) return sum;
    if (!matchesRow(order, ['customerName'], ['customerUsername', 'customerNo'])) return sum;
    return sum + num(order.productAmount);
  }, 0);
  const remainingCredit = Math.round(
    (credit + receivedPayment - purchaseTotal - orderOccupied) * 100,
  ) / 100;
  return {
    customerName: String(profile.name || wanted),
    customerId: String(profile.id || ''),
    credit,
    purchaseTotal: Math.round(purchaseTotal * 100) / 100,
    receivedPayment: Math.round(receivedPayment * 100) / 100,
    orderOccupied: Math.round(orderOccupied * 100) / 100,
    remainingCredit,
    generatedAt: new Date().toISOString(),
  };
}

export async function bossDashboard(owner: string) {
  const sources = await loadAnalyticsSources(owner, [
    'bankAccounts', 'products', 'customerBills', 'purchaserBills', 'salaries',
    'supplierPayments', 'receipts',
  ]);
  const customerSummary = await listCustomerPaySummary(owner);
  const bankAccounts = sources.bankAccounts || [];
  const nowM = currentMonth();
  const lm = lastMonth();
  const currentMonthAccounts = bankAccounts.reduce((sum: number, bank: any) => sum + num(bank.balance), 0);
  let monthIn = 0;
  let monthOut = 0;
  bankAccounts.forEach((bank: any) => {
    (Array.isArray(bank.transactions) ? bank.transactions : []).forEach((transaction: any) => {
      if (monthOf(transaction.date || transaction.time) !== nowM) return;
      if (transaction.type === 'in' || transaction.type === '收入') monthIn += num(transaction.amount);
      if (transaction.type === 'out' || transaction.type === '支出') monthOut += num(transaction.amount);
    });
  });
  const customerRows = customerSummary.map(row => {
    try { return JSON.parse(row.record_json); } catch { return {}; }
  });
  const arTotal = customerRows.reduce((sum, row: any) => sum + (num(row.purchaseTotal) - num(row.receivedTotal)) / 100, 0);
  const paidBySupplier = new Map<string, number>();
  (sources.supplierPayments || []).forEach((row: any) => {
    const name = String(row.supplierName || row.supplier || '').trim();
    paidBySupplier.set(name, (paidBySupplier.get(name) || 0) + num(row.amountCents ?? num(row.amount) * 100) / 100);
  });
  const purchaseBySupplier = new Map<string, number>();
  (sources.purchaserBills || []).forEach((row: any) => {
    if (row.voided) return;
    const name = String(row.supplier || row.supplierName || '').trim();
    purchaseBySupplier.set(name, (purchaseBySupplier.get(name) || 0) + num(row.totalAmount));
  });
  const apRows = Array.from(new Set([...purchaseBySupplier.keys(), ...paidBySupplier.keys()]))
    .map(name => (purchaseBySupplier.get(name) || 0) - (paidBySupplier.get(name) || 0));
  const stock = { raw: { amount: 0, qty: 0, count: 0 }, semi: { amount: 0, qty: 0, count: 0 }, finished: { amount: 0, qty: 0, count: 0 } };
  (sources.products || []).forEach((product: any) => {
    const bucket = product.productType === '原材料' ? stock.raw
      : product.productType === '半成品' ? stock.semi
        : product.productType === '成品' ? stock.finished : null;
    if (!bucket) return;
    const qty = num(product.actualStock ?? product.currentStock);
    bucket.qty += qty;
    bucket.amount += qty * num(product.costPrice);
    bucket.count += 1;
  });
  const salaryRows = (sources.salaries || []).filter((row: any) => row.month === lm);
  const monthBills = [...(sources.customerBills || []), ...(sources.purchaserBills || [])]
    .filter((row: any) => !row.voided && monthOf(row.date || row.billDate) === nowM);
  return {
    generatedAt: new Date().toISOString(),
    bankBalance: currentMonthAccounts,
    bankCount: bankAccounts.length,
    arTotal,
    arCount: arRowsCount(customerRows),
    apTotal: apRows.reduce((sum, value) => sum + value, 0),
    apCount: apRows.filter(value => value > 0.005).length,
    raw: stock.raw,
    semi: stock.semi,
    finished: stock.finished,
    lastMonthSalary: salaryRows.reduce((sum: number, row: any) => sum + num(row.netPay), 0),
    lastMonthSalaryCount: salaryRows.length,
    monthSales: monthBills.reduce((sum: number, row: any) => sum + num(row.totalAmount), 0),
    monthSalesCount: monthBills.length,
    monthIn,
    monthOut,
    curMonthLabel: nowM,
    lastMonthLabel: lm,
  };
}

function arRowsCount(rows: any[]): number {
  return rows.filter(row => (num(row.purchaseTotal) - num(row.receivedTotal)) > 0.5).length;
}

export async function pageRows(owner: string, source: string) {
  const rows = await loadAnalyticsSources(owner, [source]);
  return { generatedAt: new Date().toISOString(), rows: rows[source] || [] };
}
