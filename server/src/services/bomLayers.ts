/**
 * 服务端 BOM 分层读取口径，必须与 client/src/utils/bomLayers.ts 保持一致。
 *
 * 成品生效 BOM = 货号公共 BOM + 颜色专属 BOM + 规格专属 BOM（旧 bom_<key>_<owner> 即为规格层）。
 * 公共/颜色层均为独立数据集对象，服务端按 key 合并并累加数量。
 */

export interface BomData {
  semiProducts: any[];
  rawMaterials: any[];
  processes: any[];
}

const CATEGORIES: Array<keyof BomData> = ['semiProducts', 'rawMaterials', 'processes'];

export const emptyBom = (): BomData => ({ semiProducts: [], rawMaterials: [], processes: [] });

const cleanScopeText = (value: unknown): string => String(value ?? '').trim();

export const normalizeBom = (raw: any): BomData => {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  if (!value || typeof value !== 'object') return emptyBom();
  const cleanItems = (items: any): any[] => {
    if (!Array.isArray(items)) return [];
    return items
      .filter(item => item && typeof item === 'object')
      .map(item => {
        const out: Record<string, any> = {};
        Object.keys(item).forEach((key) => {
          if (!key.startsWith('_bom')) out[key] = item[key];
        });
        return out;
      });
  };
  return {
    semiProducts: cleanItems(value.semiProducts),
    rawMaterials: cleanItems(value.rawMaterials),
    processes: cleanItems(value.processes),
  };
};

export const bomStyleValue = (value: any): string =>
  cleanScopeText(typeof value === 'object' && value !== null ? value.styleCode : value);

export const bomColorValue = (value: any): string =>
  cleanScopeText(typeof value === 'object' && value !== null ? value.color : value);

export const isScopedBomProduct = (product: any): boolean => {
  if (!product || typeof product !== 'object') return false;
  const type = cleanScopeText(product.productType);
  if (type) return type === '成品';
  const level = cleanScopeText(product.level);
  return level === '' || level === '0';
};

const fnv1a32 = (input: string, seed: number): number => {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    hash ^= code & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= code >>> 8;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
};

const hex8 = (value: number): string => (value >>> 0).toString(16).padStart(8, '0');

const stableHash64 = (input: string): string => {
  const normalized = typeof input.normalize === 'function' ? input.normalize('NFC') : input;
  return `${hex8(fnv1a32(normalized, 0x811c9dc5))}${hex8(fnv1a32(normalized, 0x9e3779b9))}`;
};

export const bomStyleDatasetKey = (styleCode: unknown, owner: unknown): string => {
  const style = cleanScopeText(styleCode);
  const root = cleanScopeText(owner);
  if (!style || !root) return '';
  return `bom_scope_style_${stableHash64(style)}_${root}`;
};

export const bomColorDatasetKey = (styleCode: unknown, color: unknown, owner: unknown): string => {
  const style = cleanScopeText(styleCode);
  const col = cleanScopeText(color);
  const root = cleanScopeText(owner);
  if (!style || !col || !root) return '';
  return `bom_scope_color_${stableHash64(`${style}\u0000${col}`)}_${root}`;
};

export const bomSpecDatasetKey = (productKey: unknown, owner: unknown): string => {
  const key = cleanScopeText(productKey);
  const root = cleanScopeText(owner);
  if (!key || !root) return '';
  return `bom_${key}_${root}`;
};

const lineKeyOf = (item: any): string => cleanScopeText(item?.key || item?.id || item?.code || item?.productCode);
const lineQty = (item: any): number => Number(item?.qty) || 1;
const roundQty = (value: number): number => Math.round(value * 100000) / 100000;

/** 合并三层 BOM；同 key 数量相加，价格等元数据以更具体层为准（spec > color > common） */
export const mergeBomLayers = (commonRaw: any, colorRaw: any, specRaw: any): BomData => {
  const out = emptyBom();
  const layers: Array<{ bom: BomData; source: string }> = [
    { bom: normalizeBom(commonRaw), source: 'common' },
    { bom: normalizeBom(colorRaw), source: 'color' },
    { bom: normalizeBom(specRaw), source: 'spec' },
  ];
  for (const category of CATEGORIES) {
    const agg = new Map<string, any>();
    const unkeyed: any[] = [];
    for (const layer of layers) {
      for (const item of layer.bom[category]) {
        const id = lineKeyOf(item);
        if (!id) {
          unkeyed.push({ ...item, qty: lineQty(item) });
          continue;
        }
        const existing = agg.get(id);
        if (!existing) {
          agg.set(id, { ...item, qty: lineQty(item) });
          continue;
        }
        agg.set(id, {
          ...existing,
          ...item,
          qty: roundQty(Number(existing.qty) + lineQty(item)),
        });
      }
    }
    out[category] = [...Array.from(agg.values()), ...unkeyed];
  }
  return out;
};

export const productBomDatasetKeys = (product: any, owner: unknown) => {
  const root = cleanScopeText(owner);
  const scoped = isScopedBomProduct(product);
  const style = bomStyleValue(product);
  const color = bomColorValue(product);
  return {
    scoped,
    specKey: bomSpecDatasetKey(product?.key, root),
    commonKey: scoped && style ? bomStyleDatasetKey(style, root) : '',
    colorKey: scoped && style && color ? bomColorDatasetKey(style, color, root) : '',
  };
};
