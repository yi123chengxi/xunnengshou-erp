/**
 * 业务明细商品字段回填工具。
 *
 * 订单、出库单、对账明细只保存商品编码时，展示层经常用编码前缀猜款式，
 * 容易把 ZGSX-28721-卡黑-35 错显示成款式 ZGSX。这里统一按商品主数据回填，
 * 商品名称没有时保持空字符串，绝不拿商品编码冒充名称。
 */
import { cleanProductShortName } from './productShortName';

export interface ResolvedProductItemMeta {
  productCode: string;
  styleCode: string;
  productName: string;
  color: string;
  spec: string;
  unit: string;
  productType: string;
}

export type ProductMasterIndex = Map<string, any> & { __styleCodes?: string[] };

const textOf = (value: unknown): string => String(value ?? '').trim();

const firstText = (...values: unknown[]): string => {
  for (const value of values) {
    const text = textOf(value);
    if (text) return text;
  }
  return '';
};

export const buildProductMasterIndex = (products: any[]): ProductMasterIndex => {
  const index = new Map<string, any>() as ProductMasterIndex;
  const styles = new Set<string>();
  (Array.isArray(products) ? products : []).forEach((product) => {
    const code = textOf(product?.productCode || product?.code);
    if (code) index.set(code, product);
    const styleCode = textOf(product?.styleCode);
    if (styleCode) styles.add(styleCode);
  });
  index.__styleCodes = Array.from(styles).sort((a, b) => b.length - a.length);
  return index;
};

export const resolveProductItemMeta = (
  item: any,
  productIndex?: Map<string, any>,
  options: { allowStylePrefixFallback?: boolean } = {},
): ResolvedProductItemMeta => {
  const productCode = firstText(item?.productCode, item?.code, item?.itemNo);
  const product = productCode ? productIndex?.get(productCode) : undefined;

  // 商品列表里只有带颜色/规格的变体时，基础商品编码（如 ZGSX-28721）本身通常就是款式编码。
  const styleCodes = (productIndex as ProductMasterIndex | undefined)?.__styleCodes || [];
  const inferredStyle = productCode
    ? styleCodes.find((sc: string) => productCode === sc || productCode.startsWith(`${sc}-`)) || ''
    : '';
  const codeParts = productCode.split('-').filter(Boolean);
  const fallbackStyle = options.allowStylePrefixFallback === false
    ? ''
    : (codeParts.length === 2 ? productCode : firstText(codeParts[0]));
  const explicitStyle = firstText(item?.styleCode, item?.style);
  const chosenFallback = explicitStyle && explicitStyle.length >= fallbackStyle.length
    ? explicitStyle
    : fallbackStyle;
  const styleCode = firstText(product?.styleCode, inferredStyle, chosenFallback, explicitStyle);

  // 商品列表的“商品名称”兼容商品简称（批量新增只写 shortName，name 通常为空）。
  const masterName = cleanProductShortName(
    firstText(product?.shortName, product?.name, product?.productName),
    productCode,
  );
  const storedName = cleanProductShortName(
    firstText(item?.shortName, item?.productName, item?.itemName, item?.name),
    productCode,
  );
  const rawName = masterName || storedName;
  const productName = rawName && rawName !== productCode && rawName !== item?.itemNo ? rawName : '';

  return {
    productCode,
    styleCode,
    productName,
    color: firstText(product?.color, item?.color),
    spec: firstText(product?.spec, item?.spec),
    unit: firstText(product?.unit, item?.unit),
    productType: firstText(product?.productType, item?.productType),
  };
};
