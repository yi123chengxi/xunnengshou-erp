/**
 * 新款研发 BOM 分层工具。
 *
 * 一个成品规格最终生效的 BOM = 货号公共 BOM + 颜色专属 BOM + 规格专属 BOM。
 * - 公共 BOM / 颜色专属 BOM 分别只保存一份，不复制到每个规格；
 * - 原 `bom_<productKey>_<owner>` 继续作为规格专属层，旧数据天然兼容；
 * - 三层读取时按物料 key 合并数量，公共层或颜色层更新不会覆盖规格层。
 */

export type BomScope = 'common' | 'color' | 'spec';

export interface BomData {
  semiProducts: any[];
  rawMaterials: any[];
  processes: any[];
  /**
   * 当前层对下级子 BOM 的路径级专属补充。
   * key 为从成品根节点开始的半成品/原材料路径，例如 "semi:SEMI_A>semi:SEMI_B"；
   * value 为仅在该路径、该层生效的增量子 BOM。
   */
  overrides?: Record<string, BomData>;
}

export interface BomLayerInput {
  scope: BomScope;
  bom: any;
  label?: string;
}

export interface ProductBomLayers {
  /** 是否属于参与货号/颜色/规格分层的成品 */
  scoped: boolean;
  commonKey: string;
  colorKey: string;
  specKey: string;
  common: BomData;
  color: BomData;
  spec: BomData;
  effective: BomData;
}

export interface BomMigrationVariant {
  product: any;
  /** 迁移前该规格实际生效的 BOM（含已经存在的公共/颜色/规格层） */
  bom: any;
}

export interface BomMigrationPlan {
  common: BomData;
  colors: Record<string, BomData>;
  specs: Record<string, BomData>;
  stats: {
    variantCount: number;
    colorCount: number;
    commonItems: number;
    colorItems: number;
    specItems: number;
  };
  valid: boolean;
  warnings: string[];
}

export type BomDatasetReader = (key: string) => string | null | undefined;

type BomItemCategory = 'semiProducts' | 'rawMaterials' | 'processes';
const BOM_CATEGORIES: BomItemCategory[] = ['semiProducts', 'rawMaterials', 'processes'];

const SCOPE_LABELS: Record<BomScope, string> = {
  common: '公共 BOM',
  color: '颜色专属',
  spec: '规格专属',
};

export const emptyBom = (): BomData => ({ semiProducts: [], rawMaterials: [], processes: [] });

const normalizeOverrides = (raw: any): Record<string, BomData> | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, BomData> = {};
  Object.entries(raw).forEach(([path, value]) => {
    if (!path) return;
    const normalized = normalizeBom(value);
    if (normalized.semiProducts.length || normalized.rawMaterials.length || normalized.processes.length) {
      out[path] = normalized;
    }
  });
  return Object.keys(out).length ? out : undefined;
};

/** 统一清理 BOM 结构，任何异常输入都退化为空数组，避免读缓存时整页报错 */
export const normalizeBom = (raw: any): BomData => {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  if (!value || typeof value !== 'object') return emptyBom();
  const cleanItems = (items: any): any[] =>
    (Array.isArray(items) ? items : [])
      .filter(item => item && typeof item === 'object')
      .map(item => {
        const out: Record<string, any> = {};
        Object.keys(item).forEach((key) => {
          if (!key.startsWith('_bom')) out[key] = item[key];
        });
        return out;
      });
  const result: BomData = {
    semiProducts: cleanItems(value.semiProducts),
    rawMaterials: cleanItems(value.rawMaterials),
    processes: cleanItems(value.processes),
  };
  const overrides = normalizeOverrides(value.overrides);
  if (overrides) result.overrides = overrides;
  return result;
};

/** 子 BOM 路径中的单个节点：类别 + 物料 key，使用编码避免 key 中的分隔符造成串路径 */
export const bomPathSegment = (category: 'semi' | 'raw', key: unknown): string =>
  `${category}:${encodeURIComponent(String(key ?? '').trim())}`;

export const appendBomPath = (prefix: string, category: 'semi' | 'raw', key: unknown): string => {
  const segment = bomPathSegment(category, key);
  return prefix ? `${prefix}>${segment}` : segment;
};

export const bomOverridesOf = (bom: any): Record<string, BomData> =>
  normalizeBom(bom).overrides || {};

export const hasBomOverrides = (bom: any): boolean =>
  Object.keys(bomOverridesOf(bom)).length > 0;

/**
 * 解析某个路径在指定上下文中的生效子 BOM：
 * 半成品全局默认子 BOM + 公共层路径补充 + 颜色层路径补充 + 规格层路径补充。
 * 同一物料在多层出现时数量累加，资料（价格/单位等）按更具体的层覆盖。
 */
export const resolveScopedSubBom = (
  baseBom: any,
  layers: BomLayerInput[],
  path: string,
): BomData => {
  const mergedLayers: BomLayerInput[] = [{ scope: 'common', bom: normalizeBom(baseBom), label: '半成品默认' }];
  (layers || []).forEach(layer => {
    const override = normalizeBom(layer?.bom).overrides?.[path];
    if (override) {
      mergedLayers.push({
        ...layer,
        bom: override,
        label: layer.label || (layer.scope === 'spec' ? '规格专属' : layer.scope === 'color' ? '颜色专属' : '公共 BOM'),
      });
    }
  });
  return mergeBomLayers(mergedLayers);
};

/** 更新当前层某个路径的专属子 BOM；空补充自动删除，避免遗留无效路径 */
export const updateBomOverride = (
  layer: any,
  path: string,
  updater: (current: BomData) => BomData,
): BomData => {
  const normalized = normalizeBom(layer);
  const overrides = { ...(normalized.overrides || {}) };
  const next = normalizeBom(updater(normalizeBom(overrides[path] || emptyBom())));
  if (next.semiProducts.length || next.rawMaterials.length || next.processes.length) overrides[path] = next;
  else delete overrides[path];
  const out: BomData = {
    semiProducts: normalized.semiProducts,
    rawMaterials: normalized.rawMaterials,
    processes: normalized.processes,
  };
  if (Object.keys(overrides).length) out.overrides = overrides;
  return out;
};

/** 删除某路径的专属子 BOM 时，同时清理其下级路径，避免重新加入同一半成品时恢复旧数据 */
export const removeBomOverrideSubtree = (layer: any, path: string): BomData => {
  const normalized = normalizeBom(layer);
  const overrides: Record<string, BomData> = {};
  Object.entries(normalized.overrides || {}).forEach(([key, value]) => {
    if (key === path || key.startsWith(`${path}>`)) return;
    overrides[key] = value;
  });
  const out: BomData = {
    semiProducts: normalized.semiProducts,
    rawMaterials: normalized.rawMaterials,
    processes: normalized.processes,
  };
  if (Object.keys(overrides).length) out.overrides = overrides;
  return out;
};

const cleanScopeText = (value: unknown): string => String(value ?? '').trim();

export const bomStyleValue = (value: any): string =>
  cleanScopeText(typeof value === 'object' && value !== null ? value.styleCode : value);

export const bomColorValue = (value: any): string =>
  cleanScopeText(typeof value === 'object' && value !== null ? value.color : value);

/**
 * 仅成品参与货号/颜色 BOM 继承。
 * 兼容历史成品记录：没有 productType 且 level 为空或 0 的记录，与研发页过滤口径一致。
 */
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

/**
 * 货号公共 BOM 数据集键。
 * 使用哈希避免款式编码里的下划线干扰“末段为归属账号”的同步归属判断，也不受数据库键长限制。
 */
export const bomStyleDatasetKey = (styleCode: unknown, owner: unknown): string => {
  const style = cleanScopeText(styleCode);
  const root = cleanScopeText(owner);
  if (!style || !root) return '';
  return `bom_scope_style_${stableHash64(style)}_${root}`;
};

/** 颜色专属 BOM 数据集键（颜色同时带所属货号，避免不同货号同色串数据） */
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

export const getProductBomKeys = (product: any, owner: unknown) => {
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

const readBomDataset = (key: string, read: BomDatasetReader): BomData => {
  if (!key) return emptyBom();
  try {
    const raw = read(key);
    if (!raw) return emptyBom();
    return normalizeBom(raw);
  } catch {
    return emptyBom();
  }
};

export const loadProductBomLayers = (
  product: any,
  owner: unknown,
  read: BomDatasetReader,
): ProductBomLayers => {
  const keys = getProductBomKeys(product, owner);
  const spec = readBomDataset(keys.specKey, read);
  if (!keys.scoped) {
    return {
      ...keys,
      common: emptyBom(),
      color: emptyBom(),
      spec,
      effective: normalizeBom(spec),
    };
  }
  const common = readBomDataset(keys.commonKey, read);
  const color = readBomDataset(keys.colorKey, read);
  const effective = mergeBomLayers([
    { scope: 'common', bom: common, label: '公共 BOM' },
    { scope: 'color', bom: color, label: color ? '颜色专属' : undefined },
    { scope: 'spec', bom: spec, label: '规格专属' },
  ]);
  return { ...keys, common, color, spec, effective };
};

const lineKeyOf = (item: any): string => cleanScopeText(item?.key || item?.id || item?.code || item?.productCode);
const lineQty = (item: any): number => Number(item?.qty) || 1;
const roundQty = (value: number): number => Math.round(value * 100000) / 100000;

const sourceLabelsOf = (item: any): string[] =>
  Array.isArray(item?._bomSourceLabels) ? item._bomSourceLabels.slice() : [];

/**
 * 合并多个 BOM 层：
 * - 同类别、同 key 的物料数量相加（公共 1 + 颜色 0.5 = 生效 1.5）；
 * - 元数据（价格/单位等）以更具体层为准：规格 > 颜色 > 公共；
 * - 返回新对象，不修改传入的层数据。
 */
export const mergeBomLayers = (layers: BomLayerInput[]): BomData => {
  const out = emptyBom();
  for (const category of BOM_CATEGORIES) {
    const agg = new Map<string, any>();
    const unkeyed: any[] = [];
    for (const layer of layers || []) {
      const bom = normalizeBom(layer?.bom);
      for (const rawItem of bom[category]) {
        const item = { ...rawItem };
        const id = lineKeyOf(item);
        const label = layer.label || SCOPE_LABELS[layer.scope];
        if (!id) {
          unkeyed.push({
            ...item,
            qty: lineQty(item),
            _bomSourceScopes: [layer.scope],
            _bomSourceLabels: [label],
          });
          continue;
        }
        const existing = agg.get(id);
        if (!existing) {
          agg.set(id, {
            ...item,
            qty: lineQty(item),
            _bomSourceScopes: [layer.scope],
            _bomSourceLabels: [label],
          });
          continue;
        }
        const scopes: BomScope[] = Array.isArray(existing._bomSourceScopes) ? existing._bomSourceScopes : [];
        const labels: string[] = sourceLabelsOf(existing);
        const nextScopes = scopes.includes(layer.scope) ? scopes : [...scopes, layer.scope];
        const nextLabels = labels.includes(label) ? labels : [...labels, label];
        // 更具体的层覆盖价格/单位等元数据；数量保留各层累计值。
        agg.set(id, {
          ...existing,
          ...item,
          qty: roundQty(lineQty(existing) + lineQty(item)),
          _bomSourceScopes: nextScopes,
          _bomSourceLabels: nextLabels,
        });
      }
    }
    out[category] = [...Array.from(agg.values()), ...unkeyed];
  }
  return out;
};

const stripInternalFields = (item: any): Record<string, any> => {
  const out: Record<string, any> = {};
  Object.keys(item || {}).forEach((key) => {
    if (key.startsWith('_bom')) return;
    out[key] = item[key];
  });
  return out;
};

const stableStringify = (value: any): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
};

const lineShapeSignature = (item: any): string => {
  const clean = stripInternalFields(item);
  delete clean.qty;
  return stableStringify(clean);
};

/** 判断两行是否为“同一物料且配置完全相同”（数量、单位、价格等均一致，数量单独比较） */
const sameExactLine = (a: any, b: any): boolean =>
  roundQty(lineQty(a)) === roundQty(lineQty(b)) && lineShapeSignature(a) === lineShapeSignature(b);

const cloneLines = (items: any[]): any[] => items.map(item => ({ ...item }));

const canonicalCategorySignature = (items: any[]): string => {
  const keyed = new Map<string, any>();
  const unkeyed: any[] = [];
  for (const item of items || []) {
    const id = lineKeyOf(item);
    if (!id) {
      unkeyed.push({ ...stripInternalFields(item), qty: lineQty(item) });
      continue;
    }
    const current = keyed.get(id);
    if (!current) {
      keyed.set(id, { ...stripInternalFields(item), qty: lineQty(item) });
    } else {
      keyed.set(id, {
        ...stripInternalFields(item),
        qty: roundQty(Number(current.qty) + lineQty(item)),
      });
    }
  }
  const rows = Array.from(keyed.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, row]) => ({ id, row: stripInternalFields({ ...row, qty: roundQty(Number(row.qty)) }) }));
  const unkeyedRows = unkeyed.map(row => ({ row: stripInternalFields(row) })).sort((a, b) => {
    const sa = stableStringify(a.row);
    const sb = stableStringify(b.row);
    return sa.localeCompare(sb);
  });
  return stableStringify({ rows, unkeyedRows });
};

export const canonicalBomSignature = (raw: any): string => {
  const bom = normalizeBom(raw);
  return stableStringify({
    semiProducts: canonicalCategorySignature(bom.semiProducts),
    rawMaterials: canonicalCategorySignature(bom.rawMaterials),
    processes: canonicalCategorySignature(bom.processes),
  });
};

const equalBomEffective = (a: any, b: any): boolean => canonicalBomSignature(a) === canonicalBomSignature(b);

/**
 * 将某个货号所有规格“当前生效 BOM”整理为三层结构。
 *
 * 迁移规则刻意保守：
 * - 至少两个规格完全一致的项目，才提取为公共 BOM；
 * - 同一颜色至少两个尺码完全一致、且不属于公共 BOM 的项目，才提取为该颜色专属；
 * - 其余全部留在规格专属层；
 * - 返回前自动校验每个规格迁移前后的生效结果一致，不一致则 valid=false，不允许写入。
 */
export const planBomMigration = (inputs: BomMigrationVariant[]): BomMigrationPlan => {
  const variants = (inputs || [])
    .filter(input => input && input.product && cleanScopeText(input.product.key))
    .map(input => ({
      product: input.product,
      productKey: cleanScopeText(input.product.key),
      color: bomColorValue(input.product),
      source: normalizeBom(input.bom),
      residual: normalizeBom(input.bom),
    }));

  const common = emptyBom();
  const colors: Record<string, BomData> = {};
  const specs: Record<string, BomData> = {};
  const warnings: string[] = [];

  const colorNames = Array.from(new Set(variants.map(v => v.color).filter(Boolean)));
  colorNames.forEach(name => { colors[name] = emptyBom(); });

  for (const category of BOM_CATEGORIES) {
    // 1) 提取所有规格完全相同的项目 → 公共 BOM
    if (variants.length >= 2) {
      const firstCounts = new Map<string, any[]>();
      for (const item of variants[0].residual[category]) {
        const id = lineKeyOf(item);
        if (!id) continue;
        const list = firstCounts.get(id) || [];
        list.push(item);
        firstCounts.set(id, list);
      }
      Array.from(firstCounts.entries()).forEach(([id, firstLines]) => {
        if (firstLines.length !== 1) return; // 源数据本身同 key 重复，保守留在规格层
        const candidate = firstLines[0];
        const universal = variants.slice(1).every(v => {
          const matches = v.residual[category].filter(item => lineKeyOf(item) === id);
          return matches.length === 1 && sameExactLine(matches[0], candidate);
        });
        if (!universal) return;
        common[category].push({ ...candidate, qty: lineQty(candidate) });
        variants.forEach(v => {
          v.residual[category] = v.residual[category].filter(item => lineKeyOf(item) !== id);
        });
      });
    }

    // 2) 提取同一颜色内所有尺码相同的项目 → 颜色专属 BOM
    for (const color of colorNames) {
      const group = variants.filter(v => v.color === color);
      if (group.length < 2) continue;
      const firstCounts = new Map<string, any[]>();
      for (const item of group[0].residual[category]) {
        const id = lineKeyOf(item);
        if (!id) continue;
        const list = firstCounts.get(id) || [];
        list.push(item);
        firstCounts.set(id, list);
      }
      Array.from(firstCounts.entries()).forEach(([id, firstLines]) => {
        if (firstLines.length !== 1) return;
        const candidate = firstLines[0];
        const universal = group.slice(1).every(v => {
          const matches = v.residual[category].filter(item => lineKeyOf(item) === id);
          return matches.length === 1 && sameExactLine(matches[0], candidate);
        });
        if (!universal) return;
        colors[color][category].push({ ...candidate, qty: lineQty(candidate) });
        group.forEach(v => {
          v.residual[category] = v.residual[category].filter(item => lineKeyOf(item) !== id);
        });
      });
    }
  }

  variants.forEach((v) => {
    specs[v.productKey] = normalizeBom({
      semiProducts: cloneLines(v.residual.semiProducts),
      rawMaterials: cloneLines(v.residual.rawMaterials),
      processes: cloneLines(v.residual.processes),
    });
  });

  let valid = true;
  for (const variant of variants) {
    const colorBom = variant.color ? colors[variant.color] : emptyBom();
    const rebuilt = mergeBomLayers([
      { scope: 'common', bom: common, label: '公共 BOM' },
      { scope: 'color', bom: colorBom, label: '颜色专属' },
      { scope: 'spec', bom: specs[variant.productKey], label: '规格专属' },
    ]);
    if (!equalBomEffective(variant.source, rebuilt)) {
      valid = false;
      warnings.push(`规格 ${variant.product?.productCode || variant.productKey} 迁移前后不一致，已阻止写入`);
    }
  }

  const countItems = (bom: BomData) =>
    bom.semiProducts.length + bom.rawMaterials.length + bom.processes.length;

  return {
    common,
    colors,
    specs,
    stats: {
      variantCount: variants.length,
      colorCount: colorNames.length,
      commonItems: countItems(common),
      colorItems: Object.values(colors).reduce((sum, bom) => sum + countItems(bom), 0),
      specItems: Object.values(specs).reduce((sum, bom) => sum + countItems(bom), 0),
    },
    valid,
    warnings,
  };
};
