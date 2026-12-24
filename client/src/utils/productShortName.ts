const text = (value: unknown): string => String(value ?? '').trim();

/**
 * 判断一个值是否是旧导入逻辑自动生成的占位名称。
 * 旧逻辑会把空名称写为 `产品-<商品编码>`，部分快速新增还曾把 name 写成商品编码。
 */
export function isGeneratedProductName(value: unknown, productCode?: unknown): boolean {
  const name = text(value);
  const code = text(productCode);
  if (!name || !code) return false;
  return name === code || name === `产品-${code}`;
}

/** 清理历史账单/商品快照里被误写进去的自动占位简称。 */
export function cleanProductShortName(value: unknown, productCode?: unknown): string {
  const name = text(value);
  return isGeneratedProductName(name, productCode) ? '' : name;
}

/** 商品简称只读取主数据 shortName，禁止回退到自动生成的 name/编码。 */
export function productStoredShortName(product: any): string {
  return cleanProductShortName(product?.shortName, product?.productCode || product?.code);
}
