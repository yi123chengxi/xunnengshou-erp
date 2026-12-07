/** 商品简称只读取主数据 shortName，禁止回退到自动生成的 name/编码。 */
export function productStoredShortName(product: any): string {
  return String(product?.shortName ?? '').trim();
}
