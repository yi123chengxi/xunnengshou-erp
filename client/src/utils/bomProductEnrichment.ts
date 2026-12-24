/**
 * 采购申请单/物料清单行用最新商品档案补齐展示字段。
 * 采购申请单里的 items 是生成时快照，不能假设其中的款式编码、简称始终是最新的。
 */
import { cleanProductShortName, productStoredShortName } from './productShortName';

function norm(value: unknown): string {
  return String(value ?? '').trim().toUpperCase();
}

export function findProductForBomRow(products: any[], row: any): any | null {
  if (!Array.isArray(products) || !row) return null;
  const keys = [row.code, row.productCode, row.key].map(norm).filter(Boolean);
  if (!keys.length) return null;
  return products.find((product: any) => {
    const candidates = [product?.productCode, product?.key, product?.code].map(norm).filter(Boolean);
    return candidates.some((value: string) => keys.includes(value));
  }) || null;
}

export function enrichBomRowFromProduct<T extends Record<string, any>>(row: T, products: any[]): T {
  const product = findProductForBomRow(products, row);
  if (!product) return row;
  const productCode = String(product.productCode || row.productCode || row.code || '').trim();
  const styleCode = String(product.styleCode || row.styleCode || '').trim();
  const productShortName = productStoredShortName(product);
  const snapshotShortName = cleanProductShortName(row.shortName, productCode);
  const shortName = productShortName || (snapshotShortName === '新记录' ? '' : snapshotShortName);
  return {
    ...row,
    code: row.code || productCode,
    productCode: row.productCode || productCode,
    styleCode,
    shortName,
    unit: product.unit || row.unit || '',
    supplierName: row.supplierName || product.supplierName || '',
  };
}

export function moveOrderedItem<T>(list: T[], index: number, direction: 'up' | 'down'): T[] {
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || target < 0 || index >= list.length || target >= list.length) return list.slice();
  const next = list.slice();
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/** 新品研发展开 BOM：主名称=款式编码优先，否则有效商品简称；第二段始终为商品编码。 */
export function formatExpandedBomItem(item: any, products: any[], category: string): { primary: string; code: string } {
  if (category === '工序') {
    return { primary: String(item?.name || '—'), code: String(item?.code || '') };
  }
  const enriched = enrichBomRowFromProduct(item || {}, products);
  const code = String(enriched.productCode || enriched.code || '').trim();
  const styleCode = String(enriched.styleCode || '').trim();
  const rawShort = cleanProductShortName(
    enriched.shortName,
    enriched.productCode || enriched.code,
  );
  const shortName = rawShort && rawShort !== '新记录' ? rawShort : '';
  return {
    primary: styleCode || shortName || code || '—',
    code: code || String(item?.code || ''),
  };
}

/** 新款研发 BOM 展开行可配置的商品资料字段。 */
export const EXPANDED_BOM_PRODUCT_FIELDS = [
  { key: 'styleCode', label: '款式编码' },
  { key: 'shortName', label: '商品简称' },
  { key: 'productCode', label: '商品编码' },
  { key: 'color', label: '颜色' },
  { key: 'spec', label: '规格' },
  { key: 'unit', label: '单位' },
] as const;

export type ExpandedBomProductFieldKey = typeof EXPANDED_BOM_PRODUCT_FIELDS[number]['key'];

const clean = (value: unknown): string => String(value ?? '').trim();

/**
 * 配置展开行的商品资料显示字段。
 * 显示值优先取商品列表中的最新资料，商品列表中该字段为空时才回退 BOM 快照。
 * 这样展开行与商品列表口径一致，也不会因 BOM 快照里缺失/过期的简称而显示错误。
 */
export function resolveExpandedBomProductFields(
  item: any,
  products: any[],
  options?: { order?: string[]; hidden?: Iterable<string> | Set<string> },
): { key: ExpandedBomProductFieldKey; label: string; value: string }[] {
  const product = findProductForBomRow(products, item);
  const snapshot = item || {};
  const productCode = clean(product?.productCode || product?.code) || clean(snapshot.productCode || snapshot.code);
  const snapshotShortName = cleanProductShortName(snapshot.shortName, productCode);
  const productShortName = productStoredShortName(product);
  const values: Record<ExpandedBomProductFieldKey, string> = {
    styleCode: clean(product?.styleCode) || clean(snapshot.styleCode),
    shortName: productShortName || (snapshotShortName === '新记录' ? '' : snapshotShortName),
    productCode: clean(product?.productCode || product?.code) || clean(snapshot.productCode || snapshot.code),
    color: clean(product?.color) || clean(snapshot.color),
    spec: clean(product?.spec) || clean(snapshot.spec),
    unit: clean(product?.unit) || clean(snapshot.unit),
  };
  const validKeys = new Set<string>(EXPANDED_BOM_PRODUCT_FIELDS.map(field => field.key));
  const configuredOrder = (options?.order || []).filter(key => validKeys.has(key));
  const order = configuredOrder.length
    ? [
      ...configuredOrder,
      ...EXPANDED_BOM_PRODUCT_FIELDS.map(field => field.key).filter(key => !configuredOrder.includes(key)),
    ]
    : EXPANDED_BOM_PRODUCT_FIELDS.map(field => field.key);
  const hidden = new Set<string>(Array.from(options?.hidden || []));
  return order
    .filter(key => !hidden.has(key))
    .map(key => {
      const field = EXPANDED_BOM_PRODUCT_FIELDS.find(option => option.key === key);
      return {
        key: key as ExpandedBomProductFieldKey,
        label: field?.label || key,
        value: values[key as ExpandedBomProductFieldKey] || '',
      };
    });
}
