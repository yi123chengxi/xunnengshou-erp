/**
 * 采购申请单/物料清单行用最新商品档案补齐展示字段。
 * 采购申请单里的 items 是生成时快照，不能假设其中的款式编码、简称始终是最新的。
 */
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
  const productShortName = String(product.shortName || product.name || product.productName || '').trim();
  const snapshotShortName = String(row.shortName || '').trim();
  const shortName = productShortName || (snapshotShortName === '新记录' ? '' : snapshotShortName);
  return {
    ...row,
    code: row.code || productCode,
    productCode: row.productCode || productCode,
    styleCode,
    shortName: shortName || snapshotShortName,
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
  const rawShort = String(enriched.shortName || '').trim();
  const shortName = rawShort && rawShort !== '新记录' ? rawShort : '';
  return {
    primary: styleCode || shortName || code || '—',
    code: code || String(item?.code || ''),
  };
}
