import { productStoredShortName } from './productShortName';

export type ProductPrintPickTab = 'finished' | 'raw';

export interface ProductPrintPickFilters {
  code: string;
  style: string;
  name: string;
  supplier: string;
  color: string;
  spec: string;
}

export const emptyProductPrintPickFilters = (): ProductPrintPickFilters => ({
  code: '',
  style: '',
  name: '',
  supplier: '',
  color: '',
  spec: '',
});

const textOf = (value: any): string => String(value || '').trim();
const includes = (value: any, keyword: string): boolean =>
  !keyword || textOf(value).toLowerCase().includes(keyword);

export function isRawPrintProduct(product: any): boolean {
  return textOf(product?.productType) === '原材料';
}

export function filterProductPrintPicker(
  products: any[],
  tab: ProductPrintPickTab,
  filters: ProductPrintPickFilters,
): any[] {
  const normalized = {
    code: textOf(filters.code).toLowerCase(),
    style: textOf(filters.style).toLowerCase(),
    name: textOf(filters.name).toLowerCase(),
    supplier: textOf(filters.supplier).toLowerCase(),
    color: textOf(filters.color).toLowerCase(),
    spec: textOf(filters.spec).toLowerCase(),
  };
  return (Array.isArray(products) ? products : []).filter((product: any) => {
    const raw = isRawPrintProduct(product);
    // 半成品及历史无 productType 的数据归入“成品”，避免因页签拆分而无法选到。
    if (tab === 'raw' ? !raw : raw) return false;
    if (!includes(product?.productCode, normalized.code)) return false;
    if (!includes(product?.styleCode, normalized.style)) return false;
    if (!includes(productStoredShortName(product), normalized.name)) return false;
    if (!includes(product?.supplierName || product?.supplier, normalized.supplier)) return false;
    if (!includes(product?.color, normalized.color)) return false;
    if (!includes(product?.spec, normalized.spec)) return false;
    return true;
  });
}

