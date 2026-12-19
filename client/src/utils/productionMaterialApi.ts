import request from './request';

export interface ProductionMaterialSummary {
  orderKey: string;
  orderTitle: string;
  planQty: number;
  semiProducts: any[];
  rawMaterials: any[];
  processes: any[];
  warnings: string[];
}

export async function fetchProductionMaterialSummary(
  orderKey: string,
  options: { signal?: AbortSignal } = {},
): Promise<ProductionMaterialSummary> {
  const response = await request.get('/analytics/production-material-summary', {
    params: { orderKey },
    timeout: 45000,
    signal: options.signal,
  });
  if (response.data?.code !== 200 || !response.data?.data) {
    throw new Error(response.data?.message || '物料清单生成失败');
  }
  return response.data.data as ProductionMaterialSummary;
}
