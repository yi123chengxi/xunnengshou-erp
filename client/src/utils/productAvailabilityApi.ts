import request from './request';

export interface ProductAvailabilityItem {
  inputIndex?: number;
  inputCode?: string;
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

export interface ProductAvailabilityResponse {
  rows: ProductAvailabilityItem[];
  productsVersion: number;
  ordersVersion: number;
}

export interface ProductAvailabilityOverviewRow extends ProductAvailabilityItem {
  productKey: string;
  productCode: string;
}

export interface ProductAvailabilityOverviewResponse {
  rows: ProductAvailabilityOverviewRow[];
  productsVersion: number;
  ordersVersion: number;
}

export interface ReservedOrderDetail {
  orderId: string;
  customerName: string;
  orderStatus: string;
  quantity: number;
  createTime: string;
}

export interface ProductReservationDetailResponse {
  productCode: string;
  total: number;
  rows: ReservedOrderDetail[];
  productsVersion: number;
  ordersVersion: number;
}

/** 商品解析与库存判断统一使用同一套文本口径。 */
export function normalizeProductAvailabilityCode(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 服务端按订单明细解析商品主数据与实时可用库存。
 * 只发送本单涉及的编码，不再下载整张商品表。
 */
export async function resolveProductsAvailability(
  items: Array<{ productKey?: string; productCode?: string }>,
  options: { owner?: string; excludeOrderIds?: string[] } = {},
): Promise<ProductAvailabilityResponse> {
  const response = await request.post('/bizdata/products/availability', {
    owner: options.owner || undefined,
    mode: 'resolve',
    items: items.map(item => ({
      productKey: item.productKey || undefined,
      productCode: item.productCode || '',
    })),
    excludeOrderIds: options.excludeOrderIds || [],
  }, { timeout: 45000 });
  if (response.data?.code !== 200 || !response.data?.data) {
    throw new Error(response.data?.message || '商品与库存解析失败');
  }
  return response.data.data as ProductAvailabilityResponse;
}

/** 商品列表页使用：服务端一次返回全部商品的订单占用数与可用库存。 */
export async function fetchProductAvailabilityOverview(
  owner: string,
): Promise<ProductAvailabilityOverviewResponse> {
  const response = await request.post('/bizdata/products/availability', {
    owner,
    mode: 'overview',
  }, { timeout: 60000 });
  if (response.data?.code !== 200 || !response.data?.data) {
    throw new Error(response.data?.message || '商品库存汇总失败');
  }
  return response.data.data as ProductAvailabilityOverviewResponse;
}

/** 订单占用弹窗使用：服务端返回占用该商品的订单明细，保证与汇总同源。 */
export async function fetchProductReservationDetail(
  owner: string,
  productCode: string,
): Promise<ProductReservationDetailResponse> {
  const response = await request.post('/bizdata/products/availability', {
    owner,
    mode: 'reservations',
    productCode,
  }, { timeout: 45000 });
  if (response.data?.code !== 200 || !response.data?.data) {
    throw new Error(response.data?.message || '订单占用明细加载失败');
  }
  return response.data.data as ProductReservationDetailResponse;
}
