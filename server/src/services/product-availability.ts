import {
  allBusinessRecordList,
  businessRecordVersion,
} from './business-records';

const ORDER_OCCUPY_EXCLUDE = new Set(['待付款', '已发货', '已完成', '已取消']);
const availabilityCache = new Map<string, OwnerAvailabilityIndex>();
const availabilityInflight = new Map<string, Promise<OwnerAvailabilityIndex>>();
const MAX_CACHED_OWNERS = 4;

export interface ProductAvailabilityInput {
  productKey?: string;
  productCode?: string;
}

export interface ProductAvailabilityRow {
  inputIndex: number;
  inputCode: string;
  status: 'matched' | 'not_found' | 'ambiguous';
  productKey?: string;
  productCode?: string;
  styleCode?: string;
  shortName?: string;
  productName?: string;
  color?: string;
  spec?: string;
  unit?: string;
  productType?: string;
  moldCode?: string;
  suggestedPrice?: number;
  actualStock?: number;
  orderReserved?: number;
  availableStock?: number;
  candidateCount?: number;
}

export interface ProductAvailabilityOverviewRow extends ProductAvailabilityRow {
  productKey: string;
  productCode: string;
}

export interface ReservationDetailRow {
  orderId: string;
  customerName: string;
  orderStatus: string;
  quantity: number;
  createTime: string;
}

interface ParsedOccupyingOrder {
  id: string;
  customerName: string;
  orderStatus: string;
  createTime: string;
  items: Map<string, number>;
}

export interface OwnerAvailabilityIndex {
  productsVersion: number;
  ordersVersion: number;
  products: any[];
  byKey: Map<string, any>;
  byCode: Map<string, any[]>;
  occupyingOrders: ParsedOccupyingOrder[];
  occupiedByCode: Map<string, number>;
}

const textOf = (value: unknown): string => String(value ?? '').trim();

export function normalizeAvailabilityCode(value: unknown): string {
  return textOf(value)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

const firstCodeOf = (product: any): string => textOf(product?.productCode || product?.code);
const stockOf = (product: any): number => Number(product?.actualStock ?? product?.currentStock ?? product?.stock) || 0;
const priceOf = (product: any): number => Number(product?.suggestedPrice ?? product?.basePrice) || 0;

export function isOccupyingOrderRecord(order: any): boolean {
  if (!order || typeof order !== 'object') return false;
  if (textOf(order.auditStatus) === '已取消') return false;
  const status = textOf(order.orderStatus);
  if (!status || ORDER_OCCUPY_EXCLUDE.has(status)) return false;
  return true;
}

function orderItemsOf(order: any): any[] {
  if (!order) return [];
  if (Array.isArray(order.orderItems)) return order.orderItems;
  if (typeof order.orderItems !== 'string' || !order.orderItems.trim()) return [];
  try {
    const parsed = JSON.parse(order.orderItems);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * 纯计算入口：给定服务端记录表里的商品与订单，构造可用库存索引。
 * 抽成纯函数便于单测确认“可用库存 = 实际库存 - 其他占用中订单数量”。
 */
export function buildOwnerAvailabilityIndex(
  products: any[],
  orders: any[],
  productsVersion = 0,
  ordersVersion = 0,
): OwnerAvailabilityIndex {
  const byKey = new Map<string, any>();
  const byCode = new Map<string, any[]>();
  const normalizedProducts = Array.isArray(products) ? products : [];
  const normalizedOrders = Array.isArray(orders) ? orders : [];

  normalizedProducts.forEach((product: any) => {
    if (!product || typeof product !== 'object') return;
    const key = textOf(product.key || product.productKey || product.id);
    const code = firstCodeOf(product);
    if (key) byKey.set(key, product);
    const normalizedCode = normalizeAvailabilityCode(code);
    if (!normalizedCode) return;
    const bucket = byCode.get(normalizedCode);
    if (bucket) bucket.push(product);
    else byCode.set(normalizedCode, [product]);
  });

  const occupyingOrders: ParsedOccupyingOrder[] = [];
  const occupiedByCode = new Map<string, number>();
  normalizedOrders.forEach((order: any) => {
    if (!isOccupyingOrderRecord(order)) return;
    const itemMap = new Map<string, number>();
    orderItemsOf(order).forEach((item: any) => {
      const code = normalizeAvailabilityCode(item?.productCode || item?.code || item?.itemNo);
      if (!code) return;
      const qty = Number(item?.quantity) || 0;
      if (qty === 0) return;
      itemMap.set(code, (itemMap.get(code) || 0) + qty);
    });
    occupyingOrders.push({
      id: textOf(order.id || order.orderId),
      customerName: textOf(order.customerName || order.name),
      orderStatus: textOf(order.orderStatus),
      createTime: textOf(order.createTime),
      items: itemMap,
    });
    itemMap.forEach((qty, code) => {
      occupiedByCode.set(code, (occupiedByCode.get(code) || 0) + qty);
    });
  });

  return {
    productsVersion,
    ordersVersion,
    products: normalizedProducts,
    byKey,
    byCode,
    occupyingOrders,
    occupiedByCode,
  };
}

async function loadOwnerAvailabilityIndex(owner: string): Promise<OwnerAvailabilityIndex> {
  const [productsVersion, ordersVersion] = await Promise.all([
    businessRecordVersion('products', owner),
    businessRecordVersion('orders', owner),
  ]);
  const cached = availabilityCache.get(owner);
  if (
    cached
    && cached.productsVersion === productsVersion
    && cached.ordersVersion === ordersVersion
  ) {
    // Map 保持插入顺序，命中后重插即可实现轻量 LRU。
    availabilityCache.delete(owner);
    availabilityCache.set(owner, cached);
    return cached;
  }

  const inflightKey = `${owner}\0${productsVersion}\0${ordersVersion}`;
  const existing = availabilityInflight.get(inflightKey);
  if (existing) return existing;
  const task = (async () => {
    const [products, orders] = await Promise.all([
      allBusinessRecordList('products', owner),
      allBusinessRecordList('orders', owner),
    ]);
    const built = buildOwnerAvailabilityIndex(products, orders, productsVersion, ordersVersion);
    availabilityCache.set(owner, built);
    while (availabilityCache.size > MAX_CACHED_OWNERS) {
      const oldest = availabilityCache.keys().next().value;
      if (!oldest) break;
      availabilityCache.delete(oldest);
    }
    return built;
  })().finally(() => {
    availabilityInflight.delete(inflightKey);
  });
  availabilityInflight.set(inflightKey, task);
  return task;
}

function excludedOrderSet(ids: unknown): Set<string> {
  return new Set(
    (Array.isArray(ids) ? ids : [])
      .map(value => textOf(value))
      .filter(Boolean),
  );
}

function occupiedForCode(
  index: OwnerAvailabilityIndex,
  normalizedCode: string,
  excluded: Set<string>,
): number {
  if (excluded.size === 0) return index.occupiedByCode.get(normalizedCode) || 0;
  let total = 0;
  index.occupyingOrders.forEach(order => {
    if (order.id && excluded.has(order.id)) return;
    total += order.items.get(normalizedCode) || 0;
  });
  return total;
}

function matchedRow(
  product: any,
  inputIndex: number,
  inputCode: string,
  index: OwnerAvailabilityIndex,
  excluded: Set<string>,
): ProductAvailabilityRow {
  const code = firstCodeOf(product);
  const normalizedCode = normalizeAvailabilityCode(code);
  const actualStock = stockOf(product);
  const orderReserved = occupiedForCode(index, normalizedCode, excluded);
  return {
    inputIndex,
    inputCode,
    status: 'matched',
    productKey: textOf(product.key || product.productKey || product.id),
    productCode: code,
    styleCode: textOf(product.styleCode),
    shortName: textOf(product.shortName),
    productName: textOf(product.name || product.productName),
    color: textOf(product.color),
    spec: textOf(product.spec),
    unit: textOf(product.unit),
    productType: textOf(product.productType),
    moldCode: textOf(product.moldCode || product.moldNumber),
    suggestedPrice: priceOf(product),
    actualStock,
    orderReserved,
    availableStock: actualStock - orderReserved,
  };
}

function resolveOne(
  index: OwnerAvailabilityIndex,
  input: ProductAvailabilityInput,
  inputIndex: number,
  excluded: Set<string>,
): ProductAvailabilityRow {
  const inputCode = textOf(input?.productCode);
  const normalizedCode = normalizeAvailabilityCode(inputCode);
  const key = textOf(input?.productKey);
  if (key) {
    const byKey = index.byKey.get(key);
    // 编码被手工改过时，旧 productKey 不再可信；按当前编码重新解析，避免串到旧商品。
    if (byKey && (!normalizedCode || normalizeAvailabilityCode(firstCodeOf(byKey)) === normalizedCode)) {
      return matchedRow(byKey, inputIndex, inputCode, index, excluded);
    }
  }
  const candidates = normalizedCode ? (index.byCode.get(normalizedCode) || []) : [];
  if (candidates.length === 1) return matchedRow(candidates[0], inputIndex, inputCode, index, excluded);
  if (candidates.length > 1) {
    return {
      inputIndex,
      inputCode,
      status: 'ambiguous',
      candidateCount: candidates.length,
      productCode: inputCode,
    };
  }
  return { inputIndex, inputCode, status: 'not_found', productCode: inputCode };
}

/** 纯函数：在已构造的服务端索引上解析一组订单商品。 */
export function resolveAvailabilityFromIndex(
  index: OwnerAvailabilityIndex,
  items: ProductAvailabilityInput[],
  excludeOrderIds: unknown = [],
): ProductAvailabilityRow[] {
  const excluded = excludedOrderSet(excludeOrderIds);
  return (Array.isArray(items) ? items : []).slice(0, 500).map((item, i) => (
    resolveOne(index, item, i, excluded)
  ));
}

/** 按订单当前明细批量解析商品资料与可用库存。 */
export async function resolveProductAvailability(
  owner: string,
  items: ProductAvailabilityInput[],
  excludeOrderIds: unknown = [],
): Promise<{
  rows: ProductAvailabilityRow[];
  productsVersion: number;
  ordersVersion: number;
}> {
  const index = await loadOwnerAvailabilityIndex(owner);
  const rows = resolveAvailabilityFromIndex(index, items, excludeOrderIds);
  return {
    rows,
    productsVersion: index.productsVersion,
    ordersVersion: index.ordersVersion,
  };
}

/** 商品列表页批量汇总：每个存活商品都带服务端订单占用与可用库存。 */
export async function productAvailabilityOverview(owner: string): Promise<{
  rows: ProductAvailabilityOverviewRow[];
  productsVersion: number;
  ordersVersion: number;
}> {
  const index = await loadOwnerAvailabilityIndex(owner);
  const emptyExcluded = new Set<string>();
  const rows: ProductAvailabilityOverviewRow[] = [];
  index.products.forEach((product: any, inputIndex: number) => {
    const productKey = textOf(product.key || product.productKey || product.id);
    const productCode = firstCodeOf(product);
    if (!productKey) return;
    const actualStock = stockOf(product);
    const orderReserved = occupiedForCode(index, normalizeAvailabilityCode(productCode), emptyExcluded);
    rows.push({
      inputIndex,
      inputCode: productCode,
      status: 'matched',
      productKey,
      productCode,
      actualStock,
      orderReserved,
      availableStock: actualStock - orderReserved,
    });
  });
  return {
    rows,
    productsVersion: index.productsVersion,
    ordersVersion: index.ordersVersion,
  };
}

/** 订单占用明细：与列表中的可用库存使用同一份占用口径。 */
export async function productReservationDetail(owner: string, productCode: string): Promise<{
  productCode: string;
  total: number;
  rows: ReservationDetailRow[];
  productsVersion: number;
  ordersVersion: number;
}> {
  const index = await loadOwnerAvailabilityIndex(owner);
  const normalizedCode = normalizeAvailabilityCode(productCode);
  const rows: ReservationDetailRow[] = [];
  index.occupyingOrders.forEach(order => {
    const quantity = normalizedCode ? (order.items.get(normalizedCode) || 0) : 0;
    if (quantity <= 0) return;
    rows.push({
      orderId: order.id,
      customerName: order.customerName,
      orderStatus: order.orderStatus,
      quantity,
      createTime: order.createTime,
    });
  });
  rows.sort((a, b) => b.createTime.localeCompare(a.createTime));
  return {
    productCode,
    total: rows.reduce((sum, row) => sum + row.quantity, 0),
    rows,
    productsVersion: index.productsVersion,
    ordersVersion: index.ordersVersion,
  };
}
