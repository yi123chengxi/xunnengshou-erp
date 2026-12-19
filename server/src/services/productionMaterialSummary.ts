import { getGenericRecord } from '../database/generic-record-store';
import { listBusinessRecords } from '../database/business-record-store';
import { store } from '../database/store';
import { ensureBusinessRecordsMigrated } from './business-records';
import { ensureGenericRecordsMigrated } from './generic-sync';
import {
  BomData,
  emptyBom,
  mergeBomLayers,
  normalizeBom,
  productBomDatasetKeys,
} from './bomLayers';

export interface ProductionMaterialSummary {
  orderKey: string;
  orderTitle: string;
  planQty: number;
  semiProducts: any[];
  rawMaterials: any[];
  processes: any[];
  warnings: string[];
}

const round = (value: number, digits = 2): number => {
  const factor = Math.pow(10, digits);
  return Math.round((Number(value) || 0) * factor) / factor;
};

const textOf = (value: unknown): string => String(value ?? '').trim();

const labelOf = (item: any): string =>
  item?.shortName || item?.styleCode || item?.code || item?.productCode || '—';

/**
 * 纯计算入口：由调用方提供商品和 BOM 读取函数，便于单测与服务端复用。
 * 规则与生产订单页面一致：按规格（变体）汇总，每双用量 × 该规格生产数量。
 */
export async function calculateProductionMaterialSummary(
  rec: any,
  products: any[],
  getBom: (productKey: string) => Promise<BomData>,
): Promise<ProductionMaterialSummary> {
  const semiAgg = new Map<string, any>();
  const rawAgg = new Map<string, any>();
  const procAgg = new Map<string, any>();
  const warnings = new Set<string>();
  const productsByCode = new Map<string, any>();
  const productsByKey = new Map<string, any>();
  (products || []).forEach(product => {
    const code = textOf(product?.productCode);
    const key = textOf(product?.key);
    if (code) productsByCode.set(code, product);
    if (key) productsByKey.set(key, product);
  });

  const addItem = (agg: Map<string, any>, item: any, extra: Record<string, any> = {}) => {
    const key = textOf(item?.key || item?.code);
    if (!key) return;
    const current = agg.get(key);
    const qty = Number(item?.qty) || 1;
    if (current) {
      current.perPair = round(current.perPair + qty, 5);
      return;
    }
    agg.set(key, {
      key,
      styleCode: textOf(item?.styleCode),
      shortName: textOf(item?.shortName || item?.name),
      code: textOf(item?.code),
      level: textOf(item?.level),
      unit: textOf(item?.unit),
      price: Number(item?.price) || 0,
      perPair: qty,
      parentLabel: textOf(item?.parentLabel),
      supplierName: textOf(item?.supplierName || item?.supplier),
      ...extra,
    });
  };

  const planItems: any[] = Array.isArray(rec?.planItems) ? rec.planItems : [];
  for (const planItem of planItems) {
    const productCode = textOf(planItem?.productCode);
    const product = productsByCode.get(productCode);
    if (!product?.key) {
      warnings.add(`计划商品 ${productCode || '（空编码）'} 未找到对应规格`);
      continue;
    }
    const variantQty = Number(planItem?.productionQty ?? planItem?.quantity) || 0;
    const localSemi = new Map<string, any>();
    const localRaw = new Map<string, any>();
    const localProc = new Map<string, any>();

    const walk = async (productKey: string, depth: number, parentLabel: string, seen: Set<string>) => {
      if (!productKey) return;
      if (depth > 20 || seen.has(productKey)) {
        warnings.add(`BOM 层级过深或存在循环引用：${productKey}`);
        return;
      }
      seen.add(productKey);
      const bom = await getBom(productKey);
      const semiItems = Array.isArray(bom?.semiProducts) ? bom.semiProducts : [];
      const rawItems = Array.isArray(bom?.rawMaterials) ? bom.rawMaterials : [];
      const processItems = Array.isArray(bom?.processes) ? bom.processes : [];
      if (depth === 0 && semiItems.length + rawItems.length + processItems.length === 0) {
        warnings.add(`商品规格 ${parentLabel} 的 BOM 为空`);
      }

      for (const raw of rawItems) {
        addItem(localRaw, raw);
        const rawBom = await getBom(textOf(raw?.key));
        (Array.isArray(rawBom?.processes) ? rawBom.processes : []).forEach((process: any) => {
          addItem(localProc, {
            ...process,
            key: `${textOf(raw?.key)}::${textOf(process?.key || process?.code)}`,
            parentLabel: labelOf(raw),
          });
        });
      }
      processItems.forEach((process: any) => {
        addItem(localProc, {
          ...process,
          key: `${productKey}::${textOf(process?.key || process?.code)}`,
          parentLabel,
        });
      });
      for (const semi of semiItems) {
        addItem(localSemi, semi, { _bomDepth: depth + 1 });
        await walk(textOf(semi?.key), depth + 1, labelOf(semi), seen);
      }
      seen.delete(productKey);
    };

    await walk(textOf(product.key), 0, labelOf(product), new Set<string>());
    const merge = (global: Map<string, any>, local: Map<string, any>) => {
      local.forEach((row, key) => {
        const current = global.get(key);
        if (current) {
          current.totalQty = round(current.totalQty + row.perPair * variantQty, 5);
          current.specQty = round((current.specQty || 0) + variantQty, 5);
        } else {
          global.set(key, {
            ...row,
            totalQty: round(row.perPair * variantQty, 5),
            specQty: variantQty,
          });
        }
      });
    };
    merge(semiAgg, localSemi);
    merge(rawAgg, localRaw);
    merge(procAgg, localProc);
  }

  const planQty = Number(rec?.planQuantity)
    || planItems.reduce((sum, item) => sum + (Number(item?.productionQty) || Number(item?.quantity) || 0), 0)
    || 0;
  const bomCache = new Map<string, Promise<BomData>>();
  const cachedBom = (key: string) => {
    if (!bomCache.has(key)) bomCache.set(key, getBom(key));
    return bomCache.get(key)!;
  };
  const priceCache = new Map<string, Promise<number>>();
  const resolvePrice = async (
    key: string,
    fallback: number,
    kind: 'semi' | 'raw' | 'proc',
    seen: Set<string>,
  ): Promise<number> => {
    if (kind === 'proc') return Number(fallback) || 0;
    const cacheKey = `${kind}:${key}:${Number(fallback) || 0}`;
    if (!seen.size && priceCache.has(cacheKey)) return priceCache.get(cacheKey)!;
    const task = (async () => {
      const product = productsByKey.get(key);
      if (kind === 'raw') {
        const base = Number(product?.costPrice) > 0 ? Number(product.costPrice) : Number(fallback) || 0;
        const rawBom = await cachedBom(key);
        const processCost = (Array.isArray(rawBom?.processes) ? rawBom.processes : [])
          .reduce((sum: number, process: any) => sum + (Number(process?.price) || 0) * (Number(process?.qty) || 1), 0);
        return round(base + processCost, 4);
      }
      if (seen.has(key)) return Number(product?.costPrice) || Number(fallback) || 0;
      seen.add(key);
      const bom = await cachedBom(key);
      let cost = 0;
      for (const semi of bom?.semiProducts || []) {
        cost += await resolvePrice(textOf(semi?.key), Number(semi?.price) || 0, 'semi', seen) * (Number(semi?.qty) || 1);
      }
      for (const raw of bom?.rawMaterials || []) {
        cost += await resolvePrice(textOf(raw?.key), Number(raw?.price) || 0, 'raw', seen) * (Number(raw?.qty) || 1);
      }
      for (const process of bom?.processes || []) {
        cost += (Number(process?.price) || 0) * (Number(process?.qty) || 1);
      }
      seen.delete(key);
      if (cost > 0) return round(cost, 4);
      const stored = Number(product?.costPrice) || 0;
      return stored > 0 ? stored : Number(fallback) || 0;
    })();
    if (!seen.size) priceCache.set(cacheKey, task);
    return task;
  };

  const toRows = async (agg: Map<string, any>, kind: 'semi' | 'raw' | 'proc') => {
    const rows: any[] = [];
    for (const row of Array.from(agg.values())) {
      const price = await resolvePrice(row.key, row.price, kind, new Set<string>());
      const totalQty = round(row.totalQty ?? row.perPair * planQty, 5);
      rows.push({
        ...row,
        price,
        planQty: row.specQty ?? planQty,
        totalQty,
        subtotal: round(totalQty * price, 2),
      });
    }
    return rows;
  };

  return {
    orderKey: textOf(rec?.key || rec?.id),
    orderTitle: textOf(rec?.id || rec?.key),
    planQty,
    semiProducts: await toRows(semiAgg, 'semi'),
    rawMaterials: await toRows(rawAgg, 'raw'),
    processes: await toRows(procAgg, 'proc'),
    warnings: Array.from(warnings),
  };
}

async function loadProductRows(owner: string): Promise<any[]> {
  await ensureBusinessRecordsMigrated('products', owner);
  const rows: any[] = [];
  let offset = 0;
  while (true) {
    const page = await listBusinessRecords('products', owner, { limit: 2000, offset });
    for (const row of page) {
      try {
        const record = JSON.parse(row.record_json);
        if (record && typeof record === 'object') rows.push(record);
      } catch { /* 单行损坏不阻断汇总 */ }
    }
    if (page.length < 2000) break;
    offset += page.length;
  }
  return rows;
}

export async function productionMaterialSummary(
  owner: string,
  orderKey: string,
): Promise<ProductionMaterialSummary> {
  const target = await ensureGenericRecordsMigrated(`pageData_production_production-order_${owner}`, owner);
  const row = await getGenericRecord(target.key, target.owner, orderKey);
  if (!row || row.deleted) {
    throw Object.assign(new Error('生产订单不存在或已删除'), { status: 404 });
  }
  let rec: any;
  try {
    rec = JSON.parse(row.record_json);
  } catch {
    throw Object.assign(new Error('生产订单数据格式错误'), { status: 422 });
  }
  const products = await loadProductRows(owner);
  const productsByKey = new Map<string, any>();
  products.forEach(product => {
    const key = textOf(product?.key);
    if (key) productsByKey.set(key, product);
  });
  const datasetBomCache = new Map<string, Promise<BomData>>();
  const getDatasetBom = (datasetKey: string): Promise<BomData> => {
    if (!datasetKey) return Promise.resolve(emptyBom());
    if (!datasetBomCache.has(datasetKey)) {
      datasetBomCache.set(datasetKey, (async () => {
        try {
          const stored = await store.getDataset(datasetKey);
          return stored?.dataset_json ? normalizeBom(stored.dataset_json) : emptyBom();
        } catch {
          return emptyBom();
        }
      })());
    }
    return datasetBomCache.get(datasetKey)!;
  };
  const getBom = (productKey: string): Promise<BomData> => {
    const key = textOf(productKey);
    if (!key) return Promise.resolve(emptyBom());
    const product = productsByKey.get(key);
    const keys = productBomDatasetKeys(product || { key }, owner);
    if (!product || !keys.scoped) return getDatasetBom(keys.specKey);
    return Promise.all([
      getDatasetBom(keys.commonKey),
      getDatasetBom(keys.colorKey),
      getDatasetBom(keys.specKey),
    ]).then(([common, color, spec]) => mergeBomLayers(common, color, spec));
  };
  return calculateProductionMaterialSummary(rec, products, getBom);
}
