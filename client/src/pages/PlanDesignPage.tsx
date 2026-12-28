import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Card, Row, Col, Table, Typography, Button, Space,
  Select, Input, Tag, Tooltip, Empty, Modal, message, Form,
  Tabs, InputNumber, Divider, AutoComplete, Tree, Statistic, Upload, Image,
  Popconfirm, Checkbox, Popover,
} from 'antd';
import {
  PlusOutlined, DeleteOutlined, ReloadOutlined, SaveOutlined,
  SearchOutlined, ApartmentOutlined, ExperimentOutlined,
  DollarOutlined, AppstoreOutlined, PictureOutlined, UploadOutlined, CloseCircleOutlined,
  CameraOutlined, CopyOutlined, EditOutlined, ToolOutlined, DatabaseOutlined, CheckCircleOutlined,
  PlusSquareOutlined, MinusSquareOutlined, DownOutlined, RightOutlined,
  ExclamationCircleOutlined, SettingOutlined, QuestionCircleOutlined, FileTextOutlined, UpOutlined, PrinterOutlined, DownloadOutlined, BuildOutlined,
} from '@ant-design/icons';
import type { ChildPageConfig } from '../config/pageConfig';
import { saveDataset, readFreshDataset, readProductListSync, productListKey, setMemProductList } from '../utils/dataStore';
import {
  EXPANDED_BOM_PRODUCT_FIELDS,
  enrichBomRowFromProduct,
  findProductForBomRow,
  formatExpandedBomItem,
  resolveExpandedBomProductFields,
} from '../utils/bomProductEnrichment';
import { loadTenantUsers } from '../utils/tenantUsers';
import { cacheDataset } from '../utils/storageQuota';
import { uploadDatasetNow, reconcileProductListWithServer, resetProductListReconcile } from '../utils/productListSync';
import { reconcileServerFirst } from '../utils/serverFirstDataset';
import { getSessionOwner } from '../utils/dataOwner';
import { safeSearchText, safeText } from '../utils/safeText';
import { readScopedItem, writeScopedItem } from '../utils/scopedStorage';
import { getLayoutOwner } from '../utils/layoutPreference';
import { escapeHtml } from '../utils/printSafe';
import useResizableColumns from '../hooks/useResizableColumns';
import BatchAddProductModal from '../components/BatchAddProductModal';
import MoldPickerModal from '../components/MoldPickerModal';
import {
  attachImageToRecord, absoluteImageUrl, loadImageUrlMap, bindImageUrls, unbindImageUrl, registerImageRef,
} from '../utils/imageSpace';
import { recompressDataUrl } from '../utils/imageCompress';
import {
  appendBomPath, bomColorDatasetKey, bomColorValue, bomOverridesOf, bomStyleDatasetKey, bomStyleValue,
  emptyBom, getProductBomKeys, hasBomOverrides, isScopedBomProduct, loadProductBomLayers, mergeBomLayers, normalizeBom, planBomMigration,
  removeBomOverrideSubtree, resolveScopedSubBom, updateBomOverride,
} from '../utils/bomLayers';
import type { BomData, BomLayerInput, BomMigrationPlan, BomScope } from '../utils/bomLayers';
import { cleanProductShortName, productStoredShortName } from '../utils/productShortName';

const { Text, Title } = Typography;
const PRIMARY = '#1e4a7e';

// 六面图定义
const SIX_VIEWS = [
  { suffix: '', label: '正面图' },
  { suffix: '_side', label: '侧面图' },
  { suffix: '_back', label: '后视图' },
  { suffix: '_front2', label: '前视图' },
  { suffix: '_top', label: '俯视视图' },
  { suffix: '_bottom', label: '底花图' },
];

interface PlanDesignPageProps {
  pageConfig: ChildPageConfig | undefined;
  moduleKey: string;
}

// 获取数据所有者
// 单一口径复用 getSessionOwner：本页旧实现自读 isSubAccount/parentAccount/username，
// 缺少服务端确认值与 ownerRoot_ 持久化回落，刷新启动窗口会把子账号判成主账号，
// 于是读写到错桶键（pageData_..._<子账号>）——表现为“多刷几次才有数据”
const getDataOwner = (): string => getSessionOwner();

// BOM 存储 key
const getBomKey = (productKey: string): string => `bom_${productKey}_${getDataOwner()}`;

/**
 * 数据集本机镜像。
 * localStorage 只是“能加速首屏的缓存”：大清单超预算时根本不写，
 * 占用过高时又会被 proactiveQuotaCleanup/emergencyFreeSpace 整键淘汰，
 * 而本页有几十处同步读取点直读 localStorage —— 缓存缺失时页面就整块空白，
 * 等后台同步把缓存填回又恢复正常（线上“新款研发刷新时好时坏”的直接成因）。
 * 因此读取一律“localStorage 优先、镜像回落”，镜像由 IndexedDB/服务端预热。
 */
const dsMirror = new Map<string, string>();
// 上一次落库的序列化内容：内容没变就不再整键 PUT（BOM 自动保存会高频触发清单成本价回写）
const lastPersisted = new Map<string, string>();

/** 读数据集：优先 localStorage 缓存，回落本机镜像 */
const readDatasetRaw = (key: string): string | null => {
  try {
    const stored = localStorage.getItem(key);
    if (stored) { dsMirror.set(key, stored); return stored; }
  } catch { /* ignore */ }
  return dsMirror.get(key) ?? null;
};

/** 解析清单 JSON：异常或非数组一律空数组（不留 null 给调用方做分支） */
const parseListJson = (json: string | null): any[] => {
  try { const parsed = JSON.parse(json || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
};

/** 空 BOM 序列化值：清空子BOM 用它覆盖而不是 removeItem（删除语义靠整键覆盖传达给服务端） */
const EMPTY_BOM_JSON = '{"semiProducts":[],"rawMaterials":[],"processes":[]}';

/** BOM 行是商品快照：读取/保存时按商品 key 或编码用最新商品档案回填款式编码、简称和单位。 */
const enrichBomData = <T extends { semiProducts?: any[]; rawMaterials?: any[]; processes?: any[] }>(bom: T): T => {
  let products: any[] = [];
  try { products = readProductListSync(getDataOwner()); } catch { products = []; }
  return {
    ...bom,
    semiProducts: Array.isArray(bom?.semiProducts) ? bom.semiProducts.map(item => enrichBomRowFromProduct(item, products)) : [],
    rawMaterials: Array.isArray(bom?.rawMaterials) ? bom.rawMaterials.map(item => enrichBomRowFromProduct(item, products)) : [],
    processes: Array.isArray(bom?.processes) ? bom.processes : [],
  } as T;
};

// 本机刚写过镜像的时刻：saveDataset 是异步落 IndexedDB 的，写完立刻回读主存可能还是旧副本，
// 短时间内以镜像为准，避免本页自身的新增要等下一轮轮询才显示
const localWriteAt = new Map<string, number>();

/**
 * 统一落库通道：内存镜像 → IndexedDB 主存 → 尽力本地缓存 → 立即上传服务端。
 * 旧实现是 safeSetItem + saveDataset 且完全不上传：服务端长期停留在旧副本，
 * 一旦对账/拉取采纳服务端版本就把本机新增整键吃掉，换电脑也看不到。
 * 上传失败不算丢数据：待上传队列持有这份最新值，由后台补传链路继续送。
 */
const persistDatasetJson = (key: string, json: string): void => {
  if (lastPersisted.get(key) === json) return;
  lastPersisted.set(key, json);
  localWriteAt.set(key, Date.now());
  dsMirror.set(key, json);
  saveDataset(key, json);
  // 缓存写不进属正常降级（超预算时 cacheDataset 会作废该键的旧副本），主存与服务端已有这份
  try { cacheDataset(key, json); } catch { /* ignore */ }
  void uploadDatasetNow(key, json).catch(() => { /* 队列补传 */ });
};

/** 商品清单落库：除通用通道外还要刷新会话内存镜像（仪表盘/价格策略等同步读取那份） */
const persistProductListJson = (owner: string, json: string): void => {
  const key = productListKey(owner);
  // 防线：本页大量“读缓存 → 改几行 → 整键覆盖”的写法，一旦读到空数组就会把
  // 全量商品抹掉并上传覆盖服务端，因此宁可拒绝这一笔也不能把整张清单写空
  if (parseListJson(json).length === 0 && parseListJson(dsMirror.get(key) ?? null).length > 0) {
    message.warning('本次保存会清空商品清单，已拦截；请刷新页面重新加载数据后再操作');
    return;
  }
  persistDatasetJson(key, json);
  try { setMemProductList(owner, JSON.parse(json)); } catch { /* ignore */ }
};

/** BOM 落库（bom_ 属同步键：换电脑必须一致） */
const persistBomJson = (productKey: string, json: string): void => {
  try {
    const bom = enrichBomData(JSON.parse(json));
    persistDatasetJson(getBomKey(productKey), JSON.stringify(bom));
  } catch {
    persistDatasetJson(getBomKey(productKey), json);
  }
};

/** 写入公共/颜色等独立 BOM 层（键本身已带 owner 后缀） */
const persistBomLayerJson = (datasetKey: string, bom: BomData): void => {
  if (!datasetKey) return;
  persistDatasetJson(datasetKey, JSON.stringify(enrichBomData(bom)));
};

/** 读 BOM 序列化内容：localStorage 缓存 → 本机镜像 */
const readBomRaw = (productKey: string): string | null => readDatasetRaw(getBomKey(productKey));

/** 读取某成品当前实际生效的 BOM（公共 + 颜色 + 规格）；半成品/原材料只读自身直接 BOM */
const loadEffectiveProductBom = (product: any): BomData => {
  if (!product) return emptyBom();
  return loadProductBomLayers(product, getDataOwner(), readDatasetRaw).effective;
};

/** 按当前清单批量构建“生效 BOM”映射（右侧成本明细、树形汇总和报表都吃这份） */
const buildBomMap = (list: any[]): Record<string, any> => {
  const map: Record<string, any> = {};
  (list || []).forEach((p: any) => { if (p && p.key) map[p.key] = loadEffectiveProductBom(p); });
  return map;
};

// 已经回源预热过的 BOM 键：确实没有 BOM 的产品不该每轮轮询都去 IndexedDB 找一遍
const bomProbed = new Set<string>();

/**
 * 预热缓存里缺失的 BOM：把 IndexedDB 主存的副本填进本机镜像，
 * 这样几十处同步读取点不会再因为 localStorage 被淘汰而拿到空 BOM（成本明细/子BOM 树整块空白）。
 * 返回填充条数，调用方据此决定是否重建 BOM 映射。
 */
const warmMissingBoms = async (list: any[]): Promise<number> => {
  const owner = getDataOwner();
  const keys = new Set<string>();
  (list || []).forEach((p: any) => {
    if (!p || !p.key) return;
    const layerKeys = getProductBomKeys(p, owner);
    [layerKeys.specKey, layerKeys.commonKey, layerKeys.colorKey].forEach((key) => {
      if (key) keys.add(key);
    });
  });
  const missing = Array.from(keys).filter(key => readDatasetRaw(key) === null && !bomProbed.has(key));
  missing.forEach(key => bomProbed.add(key));
  let filled = 0;
  for (let i = 0; i < missing.length; i += 25) {
    const chunk = missing.slice(i, i + 25);
    const vals = await Promise.all(chunk.map(async (k: string) => {
      try { return await readFreshDataset(k); } catch { return null; }
    }));
    vals.forEach((v: string | null, idx: number) => {
      if (!v) return;
      dsMirror.set(chunk[idx], v);
      filled += 1;
    });
  }
  return filled;
};

// IndexedDB 图片存储（替代 localStorage，容量可达500MB+）
export const imgDB = {
  _db: null as IDBDatabase | null,
  _init(): Promise<IDBDatabase> {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open('prodImages', 1);
        req.onupgradeneeded = () => { req.result.createObjectStore('imgs'); };
        req.onsuccess = () => { this._db = req.result; resolve(this._db); };
        req.onerror = () => reject(req.error);
      } catch (e) { reject(e); }
    });
  },
  async get(key: string): Promise<string> {
    try {
      const db = await this._init();
      return new Promise((resolve) => {
        const tx = db.transaction('imgs', 'readonly');
        const req = tx.objectStore('imgs').get(key);
        req.onsuccess = () => resolve(req.result || '');
        req.onerror = () => resolve('');
      });
    } catch { return ''; }
  },
  async set(key: string, value: string): Promise<boolean> {
    try {
      const db = await this._init();
      return new Promise((resolve) => {
        const tx = db.transaction('imgs', 'readwrite');
        tx.objectStore('imgs').put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch { return false; }
  },
  async remove(key: string): Promise<void> {
    try {
      const db = await this._init();
      return new Promise((resolve) => {
        const tx = db.transaction('imgs', 'readwrite');
        tx.objectStore('imgs').delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  },
};

// 图片空间元信息：BOM/款式设计图属于基础数据的全部商品
const IMG_SPACE_META = {
  module: 'basic-data', moduleLabel: '基础数据', childKey: 'product-list', childLabel: '全部商品',
};

/**
 * 图片上传图片空间，并把「本机图片键 → 云端 url」写入绑定表（prodImgUrl_<账号>，随数据集同步）。
 * BOM/款式图的存储键是货品 key，业务记录里没有图片字段，其他电脑只能靠这张表还原图片。
 * 失败时静默返回空串：保留本机图片，至少当前电脑可用。
 */
const uploadImageToCloud = async (
  keys: string[],
  dataUrl: string,
  opts: { recordName?: string; field?: string } = {},
): Promise<string> => {
  // 已经是云端地址（从绑定表回填）时不重复上传
  if (!dataUrl || keys.length === 0 || !dataUrl.startsWith('data:')) return '';
  const owner = getDataOwner();
  const first = keys[0];
  try {
    const asset = await attachImageToRecord(dataUrl, {
      ...IMG_SPACE_META,
      name: opts.recordName ? `${opts.recordName}-图` : first,
      tags: ['产品图'],
      recordKey: first,
      recordName: opts.recordName || first,
      field: opts.field || 'image',
    });
    const boundEntries: Record<string, string> = {};
    keys.forEach(k => { boundEntries[k] = asset.url; });
    // 整批一次写绑定表（同色多规格逐条写会每条一次全表序列化）
    bindImageUrls(owner, boundEntries);
    // 同色多规格共用一张图：其余规格也登记引用位置，图片空间详情能看到全部引用
    keys.slice(1).forEach(k => {
      void registerImageRef(asset.imageId, {
        ...IMG_SPACE_META, recordKey: k, recordName: opts.recordName || k, field: opts.field || 'image',
      });
    });
    return asset.url;
  } catch {
    return '';
  }
};

// localStorage 只保存很小的列表缩略图；完整图片只进 IndexedDB 和图片空间。
const LOCAL_PRODUCT_THUMB_MAX_EDGE = 240;
const LOCAL_PRODUCT_THUMB_QUALITY = 0.6;
const LOCAL_PRODUCT_THUMB_MAX_CHARS = 32000;

const makeLocalProductThumb = async (dataUrl: string): Promise<string> => {
  if (!dataUrl.startsWith('data:image')) return '';
  if (dataUrl.length <= LOCAL_PRODUCT_THUMB_MAX_CHARS) return dataUrl;
  try {
    const thumb = await recompressDataUrl(
      dataUrl,
      LOCAL_PRODUCT_THUMB_MAX_EDGE,
      LOCAL_PRODUCT_THUMB_QUALITY,
      LOCAL_PRODUCT_THUMB_MAX_CHARS,
    );
    return thumb && thumb.length < dataUrl.length ? thumb : '';
  } catch {
    return '';
  }
};

const writeLocalProductThumbs = async (owner: string, keys: string[], dataUrl: string): Promise<number> => {
  const thumb = await makeLocalProductThumb(dataUrl);
  if (!thumb || keys.length === 0) return 0;
  let written = 0;
  for (const key of keys) {
    const storageKey = `prodImg_${owner}_${key}`;
    try {
      localStorage.setItem(storageKey, thumb);
      written++;
    } catch {
      // 空间已被历史大图占满时，先压缩一批历史副本再重试一次。
      await compactLegacyProductImageCache(owner, 8);
      try {
        localStorage.setItem(storageKey, thumb);
        written++;
      } catch { /* 缩略图写不进不影响 IndexedDB/云端 */ }
    }
  }
  return written;
};

/**
 * 历史版本把完整 Base64 图片写进了 prodImg_ 缓存。
 * 这里先把完整图补存到 IndexedDB，再原位替换成小缩略图；不会删除图片真源。
 */
const compactLegacyProductImageCache = async (owner: string, maxEntries = 200): Promise<number> => {
  if (!owner) return 0;
  const prefix = `prodImg_${owner}_`;
  const candidates: Array<{ storageKey: string; recordKey: string; raw: string }> = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i);
      if (!storageKey || !storageKey.startsWith(prefix)) continue;
      const raw = localStorage.getItem(storageKey) || '';
      if (!raw.startsWith('data:image') || raw.length <= LOCAL_PRODUCT_THUMB_MAX_CHARS) continue;
      candidates.push({ storageKey, recordKey: storageKey.slice(prefix.length), raw });
    }
  } catch {
    return 0;
  }
  candidates.sort((a, b) => b.raw.length - a.raw.length);
  let compacted = 0;
  for (const item of candidates.slice(0, Math.max(0, maxEntries))) {
    try {
      const full = await imgDB.get(item.recordKey);
      if (!full) {
        const saved = await imgDB.set(item.recordKey, item.raw);
        if (!saved) continue;
      }
      const thumb = await makeLocalProductThumb(item.raw);
      if (!thumb || thumb.length >= item.raw.length) continue;
      localStorage.setItem(item.storageKey, thumb);
      compacted++;
      const bound = loadImageUrlMap(owner);
      if (!bound[item.recordKey]) {
        void uploadImageToCloud([item.recordKey], item.raw, {
          recordName: item.recordKey,
          field: 'image',
        });
      }
    } catch { /* 单张失败下次继续 */ }
  }
  return compacted;
};

// 保存图片到 IndexedDB + 图片空间，localStorage 只写小缩略图供既有列表同步读取。
const saveImageToKeys = async (
  keys: string[],
  dataUrl: string,
): Promise<{ saved: number; failed: number; cloudUrl: string }> => {
  if (!dataUrl || dataUrl.length < 50) {
    return { saved: 0, failed: keys.length, cloudUrl: '' };
  }
  const owner = getDataOwner();
  // 弹窗打开时若已经是云端地址，保存动作只复用该地址，不把 URL 当图片二进制写进 IndexedDB。
  if (!dataUrl.startsWith('data:image')) {
    const entries: Record<string, string> = {};
    keys.forEach(key => { entries[key] = dataUrl; });
    bindImageUrls(owner, entries);
    return { saved: keys.length, failed: 0, cloudUrl: dataUrl };
  }
  let saved = 0;
  let failed = 0;
  const savedKeys: string[] = [];
  for (const key of keys) {
    const ok = await imgDB.set(key, dataUrl);
    if (ok) {
      saved++;
      savedKeys.push(key);
    } else {
      failed++;
    }
  }
  let cloudUrl = '';
  if (saved > 0) {
    // 云端 URL 是跨电脑预览的首选；缩略图只负责兼容本机同步读取方。
    [cloudUrl] = await Promise.all([
      uploadImageToCloud(keys, dataUrl),
      writeLocalProductThumbs(owner, savedKeys, dataUrl),
    ]);
  }
  return { saved, failed, cloudUrl };
};

// 删除多个 key 的图片（同时解除云端地址绑定）
const removeImageFromKeys = async (keys: string[]): Promise<void> => {
  const owner = getDataOwner();
  for (const key of keys) {
    await imgDB.remove(key);
    unbindImageUrl(owner, key);
    try { localStorage.removeItem(`prodImg_${owner}_${key}`); } catch { /* ignore */ }
  }
};

// 加载 BOM：localStorage 缓存与本机镜像任一命中即可（镜像由挂载时从 IndexedDB/服务端预热）
const loadBom = (productKey: string): BomData => {
  try {
    const stored = readBomRaw(productKey);
    if (stored) return enrichBomData(normalizeBom(stored));
  } catch { /* ignore */ }
  return emptyBom();
};

const readBomLayer = (datasetKey: string): BomData =>
  datasetKey ? enrichBomData(normalizeBom(readDatasetRaw(datasetKey))) : emptyBom();

const resolveGroupBomScope = (
  product: any,
  owner: string,
): { scope: 'common' | 'color'; datasetKey: string; label: string; styleCode: string; color: string } | null => {
  if (!product || !product._isGroup) return null;
  const styleCode = bomStyleValue(product.styleCode);
  if (!styleCode) return null;
  if (product._colorGroup) {
    const color = bomColorValue(product._colorGroup);
    if (!color) return null;
    return {
      scope: 'color',
      datasetKey: bomColorDatasetKey(styleCode, color, owner),
      label: `颜色专属 BOM（${color}）`,
      styleCode,
      color,
    };
  }
  return {
    scope: 'common',
    datasetKey: bomStyleDatasetKey(styleCode, owner),
    label: `货号公共 BOM（${styleCode}）`,
    styleCode,
    color: '',
  };
};

const editContextFromGroupScope = (
  scope: { scope: 'common' | 'color'; datasetKey: string; styleCode: string; color: string },
): ScopedBomEditContext => ({
  scope: scope.scope,
  datasetKey: scope.datasetKey,
  styleCode: scope.styleCode,
  color: scope.color,
  label: scope.scope === 'common' ? '公共 BOM' : `${scope.color || '颜色'}专属`,
});

/** 当前编辑上下文可见的各层数据（公共层永远包含，颜色/规格按上下文逐级增加） */
const loadLayersForEditContext = (ctx: ScopedBomEditContext | null | undefined): BomLayerInput[] => {
  if (!ctx) return [];
  const owner = getDataOwner();
  const style = String(ctx.styleCode || '').trim();
  const common = style ? readBomLayer(bomStyleDatasetKey(style, owner)) : emptyBom();
  if (ctx.scope === 'common') {
    return [{ scope: 'common', bom: common, label: '公共 BOM' }];
  }
  const color = style && ctx.color ? readBomLayer(bomColorDatasetKey(style, ctx.color, owner)) : emptyBom();
  if (ctx.scope === 'color') {
    return [
      { scope: 'common', bom: common, label: '公共 BOM' },
      { scope: 'color', bom: color, label: `${ctx.color || '颜色'}专属` },
    ];
  }
  const spec = ctx.productKey ? loadBom(ctx.productKey) : emptyBom();
  return [
    { scope: 'common', bom: common, label: '公共 BOM' },
    { scope: 'color', bom: color, label: `${ctx.color || '颜色'}专属` },
    { scope: 'spec', bom: spec, label: '规格专属' },
  ];
};

/** 解析当前上下文中某个半成品路径的生效子 BOM（全局默认子 BOM + 各层路径补充） */
const resolveSubBomInContext = (targetKey: string, path: string, ctx: ScopedBomEditContext | null): BomData => {
  if (!targetKey || !path) return emptyBom();
  return resolveScopedSubBom(loadBom(targetKey), loadLayersForEditContext(ctx), path);
};

/** 给上下文解析后的子 BOM 标注：只有当前层自己补充的行可删除，默认子 BOM 和继承层只读 */
const annotateSubBomForContext = (bom: BomData, ctx: ScopedBomEditContext | null): BomData => {
  const ownLabel = ctx?.label || '';
  const mark = (items: any[]) => (items || []).map(item => {
    const sourceLabels: string[] = Array.isArray(item?._bomSourceLabels) ? item._bomSourceLabels : [];
    const own = !!ownLabel && sourceLabels.includes(ownLabel);
    return { ...item, _bomReadOnly: !own, _bomOwnedByCurrentScope: own };
  });
  return {
    semiProducts: mark(bom.semiProducts),
    rawMaterials: mark(bom.rawMaterials),
    processes: mark(bom.processes),
  };
};

const loadLayerForEditContext = (ctx: ScopedBomEditContext): BomData => {
  if (ctx.scope === 'spec' && ctx.productKey) return loadBom(ctx.productKey);
  return readBomLayer(ctx.datasetKey);
};

/** 只更新当前层、当前路径的专属补充，绝不修改其他颜色/规格或半成品的全局默认子 BOM */
const persistContextSubBom = (
  ctx: ScopedBomEditContext,
  path: string,
  updater: (current: BomData) => BomData,
): BomData => {
  const currentLayer = loadLayerForEditContext(ctx);
  const nextLayer = updateBomOverride(currentLayer, path, updater);
  persistBomLayerJson(ctx.datasetKey, nextLayer);
  return nextLayer;
};

const pruneContextSubBomDescendants = (ctx: ScopedBomEditContext, path: string): void => {
  if (!path) return;
  const layer = loadLayerForEditContext(ctx);
  persistBomLayerJson(ctx.datasetKey, removeBomOverrideSubtree(layer, path));
};

/** 某个公共/颜色/规格层增加或删除路径子 BOM 后，重算受影响成品规格的真实成本 */
const recalcProductCostsForContext = (ctx: ScopedBomEditContext): Record<string, any> => {
  const owner = getDataOwner();
  const plKey = productListKey(owner);
  let all: any[] = [];
  try { all = parseListJson(readDatasetRaw(plKey)); } catch { all = []; }
  const affected = (p: any) => (
    isScopedBomProduct(p)
    && bomStyleValue(p) === ctx.styleCode
    && (ctx.scope === 'common'
      || (ctx.scope === 'color' && bomColorValue(p) === ctx.color)
      || (ctx.scope === 'spec' && String(p.key) === String(ctx.productKey || '')))
  );
  const mergedBomMap: Record<string, any> = {};
  const updated = all.map((p: any) => {
    if (!affected(p)) return p;
    const effective = loadEffectiveProductBom(p);
    mergedBomMap[p.key] = effective;
    return { ...p, costPrice: calcProductBomCost(p, effective).toFixed(2) };
  });
  if (updated.length) persistProductListJson(owner, JSON.stringify(updated));
  return mergedBomMap;
};

// 计算半成品有效价格（递归，支持循环引用检测）
const calcSemiEffectivePrice = (
  r: any,
  visited: Set<string> = new Set(),
  path = '',
  layers: BomLayerInput[] = [],
): number => {
  if (visited.has(r.key)) return 0;
  visited.add(r.key);
  const storedPrice = Number(r.price) || 0;
  const semiPath = path || appendBomPath('', 'semi', r.key);
  const baseSubBom = loadBom(r.key);
  const subBom = layers.length ? resolveScopedSubBom(baseSubBom, layers, semiPath) : baseSubBom;
  const semiCost = (subBom.semiProducts || []).reduce((s: number, i: any) => {
    if (visited.has(i.key)) return s;
    return s + calcSemiEffectivePrice(
      i,
      new Set(visited),
      appendBomPath(semiPath, 'semi', i.key),
      layers,
    ) * (Number(i.qty) || 1);
  }, 0);
  const rawCost = (subBom.rawMaterials || []).reduce((s: number, i: any) => s + calcRawEffectivePrice(
    i,
    layers,
    appendBomPath(semiPath, 'raw', i.key),
  ) * (Number(i.qty) || 1), 0);
  const procCost = (subBom.processes || []).reduce((s: number, i: any) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
  const bomCost = semiCost + rawCost + procCost;
  // 有子BOM时使用子BOM成本（storedPrice可能是旧的子BOM快照，避免双重计算）
  // 无子BOM时使用存储价格
  return bomCost > 0 ? bomCost : storedPrice;
};

// 计算 BOM 成本（使用递归计算半成品有效价格）
const calcBomCost = (
  bom: { semiProducts: any[]; rawMaterials: any[]; processes: any[] },
  layers: BomLayerInput[] = [],
): number => {
  const semiCost = (bom.semiProducts || []).reduce((s, i) => s + calcSemiEffectivePrice(
    i,
    new Set(),
    appendBomPath('', 'semi', i.key),
    layers,
  ) * (Number(i.qty) || 1), 0);
  const rawCost = (bom.rawMaterials || []).reduce((s, i) => s + calcRawEffectivePrice(
    i,
    layers,
    appendBomPath('', 'raw', i.key),
  ) * (Number(i.qty) || 1), 0);
  const procCost = (bom.processes || []).reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
  return semiCost + rawCost + procCost;
};

// 原材料有效价格 = 自身单价 + 其子BOM工艺成本（原材料仅可添加工艺；工艺成本只计入当前添加它的BOM对象，不回写原材料成本价）
const calcRawEffectivePrice = (i: any, layers: BomLayerInput[] = [], path = ''): number => {
  const base = Number(i.price) || 0;
  let procCost = 0;
  try {
    const baseSub = loadBom(i.key);
    const rawPath = path || appendBomPath('', 'raw', i.key);
    const sub = layers.length ? resolveScopedSubBom(baseSub, layers, rawPath) : baseSub;
    procCost = (sub.processes || []).reduce((s: number, p: any) => s + (Number(p.price) || 0) * (Number(p.qty) || 1), 0);
  } catch { /* ignore */ }
  return base + procCost;
};

const contextForFinishedProduct = (product: any): ScopedBomEditContext | null => {
  if (!product || product._isGroup) return null;
  const owner = getDataOwner();
  const keys = getProductBomKeys(product, owner);
  if (!keys.specKey) return null;
  return {
    scope: 'spec',
    datasetKey: keys.specKey,
    styleCode: bomStyleValue(product.styleCode),
    color: bomColorValue(product.color),
    productKey: product.key,
    label: '规格专属',
  };
};

/** 按成品所在货号/颜色/规格上下文计算包含子 BOM 专属补充的真实成本 */
const calcProductBomCost = (product: any, effectiveBom?: any): number => {
  const bom = effectiveBom || loadEffectiveProductBom(product);
  const layers = loadLayersForEditContext(contextForFinishedProduct(product));
  return calcBomCost(bom, layers);
};

// 工序按优先级升序排序（1最高、99最低；未设置按99处理）
const sortProcs = (list: any[]): any[] => (list || []).slice().sort((a, b) => (Number(a.priority) || 99) - (Number(b.priority) || 99));

// 生成唯一条形码（13位EAN）
const genBarcode = (prefix: string, offset: number): string => {
  const base = `690000${String(prefix).padStart(4, '0')}${String(offset).padStart(4, '0')}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(base[i]) * (i % 2 === 0 ? 1 : 3);
  const check = (10 - (sum % 10)) % 10;
  return base + check;
};

// 节点类型
type NodeType = 'style' | 'color-group' | 'variant' | 'bom-semi' | 'bom-raw' | 'bom-proc';

/** 当前正在编辑的 BOM 层上下文：公共 / 颜色专属 / 规格专属 */
interface ScopedBomEditContext {
  scope: BomScope;
  datasetKey: string;
  styleCode: string;
  color: string;
  productKey?: string;
  label: string;
}

const subBomPathCategory = (record: any): 'semi' | 'raw' =>
  String(record?.code || record?.productCode || '').startsWith('RAW-') || String(record?.key || '').startsWith('raw-')
    ? 'raw'
    : 'semi';

const PlanDesignPage: React.FC<PlanDesignPageProps> = ({ pageConfig, moduleKey }) => {
  // 物料清单列宽按当前登录账号独立保存；旧裸键仅在个人键不存在时只读回退。
  const materialListLayoutOwner = getLayoutOwner();
  const { wrapColumns: wrapMaterialListCols } = useResizableColumns<any>(
    `colWidths_materialList_${materialListLayoutOwner}`,
    'colWidths_materialList',
  );
  // 数据状态
  const [finishedProducts, setFinishedProducts] = useState<any[]>([]);
  const [bomMap, setBomMap] = useState<Record<string, { semiProducts: any[]; rawMaterials: any[]; processes: any[] }>>({});

  // 选中节点
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [selectedProduct, setSelectedProduct] = useState<any>(null);
  const [groupBomVariantKey, setGroupBomVariantKey] = useState('');
  const [groupBomExpanded, setGroupBomExpanded] = useState<Record<string, boolean>>({});

  // 左侧树面板可拖拽宽度
  const [treePanelWidth, setTreePanelWidth] = useState(380);
  const treePanelDragging = useRef(false);
  const treePanelContainerRef = useRef<HTMLDivElement>(null);

  // 研发产品树搜索筛选
  const [treeSearchText, setTreeSearchText] = useState('');
  const [treeStatusFilter, setTreeStatusFilter] = useState('');

  // BOM 编辑状态
  const [bomActiveTab, setBomActiveTab] = useState('semi');
  const [bomEditorExpandedBom, setBomEditorExpandedBom] = useState<Record<string, any>>({}); // 主编辑器展开的子BOM数据
  const [bomSemiProducts, setBomSemiProducts] = useState<any[]>([]);
  const [bomRawMaterials, setBomRawMaterials] = useState<any[]>([]);
  const [bomProcesses, setBomProcesses] = useState<any[]>([]);
  const [bomShowOwnOnly, setBomShowOwnOnly] = useState(false);
  const bomLoadingRef = useRef(false); // 加载BOM时抑制自动保存
  const [bomMigrationPreview, setBomMigrationPreview] = useState<{ styleCode: string; plan: BomMigrationPlan } | null>(null);
  // 当前规格编辑上下文：用于展开、路径补充与成本计算
  const selectedEditContext = useMemo<ScopedBomEditContext | null>(() => {
    if (!selectedProduct || selectedProduct._isGroup) return null;
    const keys = getProductBomKeys(selectedProduct, getDataOwner());
    if (!keys.specKey) return null;
    return {
      scope: 'spec',
      datasetKey: keys.specKey,
      styleCode: bomStyleValue(selectedProduct.styleCode),
      color: bomColorValue(selectedProduct.color),
      productKey: selectedProduct.key,
      label: '规格专属',
    };
  }, [selectedProduct]);
  const selectedBomLayers = useMemo(
    () => loadLayersForEditContext(selectedEditContext),
    [selectedEditContext, bomMap, bomSemiProducts, bomRawMaterials, bomProcesses],
  );
  useEffect(() => {
    if (!selectedProduct?._isGroup) {
      setGroupBomVariantKey('');
      setGroupBomExpanded({});
      return;
    }
    const variants: any[] = selectedProduct.variants || [];
    setGroupBomVariantKey(prev => (variants.some(v => v.key === prev) ? prev : (variants[0]?.key || '')));
    setGroupBomExpanded({});
  }, [selectedProduct]);
  const refreshScopedCosts = useCallback((ctx: ScopedBomEditContext) => {
    const merged = recalcProductCostsForContext(ctx);
    if (Object.keys(merged).length === 0) return;
    setBomMap(prev => ({ ...prev, ...merged }));
    setFinishedProducts(prev => prev.map(p => {
      const effective = merged[p.key];
      return effective ? { ...p, costPrice: calcProductBomCost(p, effective).toFixed(2) } : p;
    }));
  }, []);
  const batchGroupScopeNow = selectedProduct?._isGroup ? resolveGroupBomScope(selectedProduct, getDataOwner()) : null;
  const batchEditContextNow = batchGroupScopeNow ? editContextFromGroupScope(batchGroupScopeNow) : null;
  const batchInheritedCommon = batchEditContextNow?.scope === 'color'
    ? readBomLayer(bomStyleDatasetKey(batchEditContextNow.styleCode, getDataOwner()))
    : emptyBom();
  const openCurrentGroupLayerEditor = (initialTab: 'semi' | 'raw' | 'proc' = 'semi') => {
    if (!batchGroupScopeNow) { message.warning('当前货号或颜色缺少有效范围，无法编辑分层 BOM'); return; }
    const layer = readBomLayer(batchGroupScopeNow.datasetKey);
    setBomSemiProducts(layer.semiProducts);
    setBomRawMaterials(layer.rawMaterials);
    setBomProcesses(layer.processes);
    setBatchExpandedBom({});
    setBatchNestedExpanded({});
    setSubBomNestedExpanded({});
    setBatchBomActiveTab(initialTab);
    setBatchBomVisible(true);
  };

  // BOM 选择弹窗
  const [bomSelectVisible, setBomSelectVisible] = useState(false);
  const [bomSelectType, setBomSelectType] = useState<'semi' | 'raw' | 'process'>('semi');
  const [bomSelectData, setBomSelectData] = useState<any[]>([]);
  const [bomSelectKeys, setBomSelectKeys] = useState<React.Key[]>([]);
  const [bomSelectSearch, setBomSelectSearch] = useState('');
  const [bomSelectField, setBomSelectField] = useState('name');
  const [bomSelectAppliedSearch, setBomSelectAppliedSearch] = useState('');
  const [bomSelectAppliedField, setBomSelectAppliedField] = useState('name');
  // 半成品/原材料选择多字段搜索：输入态 + 已应用态（回车/点查询才生效，AND 组合）
  const [bomSelectQName, setBomSelectQName] = useState('');
  const [bomSelectQStyle, setBomSelectQStyle] = useState('');
  const [bomSelectQCode, setBomSelectQCode] = useState('');
  const [bomSelectQSupplier, setBomSelectQSupplier] = useState('');
  const [bomSelectAppliedQ, setBomSelectAppliedQ] = useState({ name: '', style: '', code: '', supplier: '' });
  // 新增半成品表单
  const [newSemiVisible, setNewSemiVisible] = useState(false);
  const [newSemiName, setNewSemiName] = useState('');
  const [newSemiCode, setNewSemiCode] = useState('');
  const [newSemiUnit, setNewSemiUnit] = useState('件');
  const [newSemiPrice, setNewSemiPrice] = useState<number | undefined>(undefined);
  const [newSemiStyleCode, setNewSemiStyleCode] = useState('');
  const [newSemiLevel, setNewSemiLevel] = useState('1');
    const [newSemiMoldNumber, setNewSemiMoldNumber] = useState('');
    const [newSemiMoldPickerVisible, setNewSemiMoldPickerVisible] = useState(false);
  const [newSemiSupplier, setNewSemiSupplier] = useState('');
  const [newSemiBomItems, setNewSemiBomItems] = useState<any[]>([]); // 新半成品的物料清单
  const [newSemiBomMode, setNewSemiBomMode] = useState(false); // 新增半成品弹窗中打开BOM选择
  // 半成品编辑模式：正在编辑的记录key（复用新增半成品弹窗，提交时覆盖保存）
  const [semiEditKey, setSemiEditKey] = useState<string | null>(null);
  const newSemiUnitOptions = useMemo(() => {
    const units = new Set(['件', '米', '个', '双']);
    bomSelectData.forEach((item: any) => {
      const unit = String(item?.unit || '').trim();
      if (unit) units.add(unit);
    });
    const current = String(newSemiUnit || '').trim();
    if (current) units.add(current);
    return Array.from(units).map(value => ({ value }));
  }, [bomSelectData, newSemiUnit]);
  // 新增原材料/半成品弹窗：图片（base64）与拍照弹窗
  const [newRawImage, setNewRawImage] = useState('');
  const [newSemiImage, setNewSemiImage] = useState('');
  const [bomCamVisible, setBomCamVisible] = useState(false);
  const [bomCamTarget, setBomCamTarget] = useState<'raw' | 'semi'>('raw');
  const bomCamVideoRef = useRef<HTMLVideoElement | null>(null);
  const bomCamStreamRef = useRef<MediaStream | null>(null);
  // BOM 图片放大预览
  const [bomImgPreview, setBomImgPreview] = useState('');
  // 新增原材料表单
  const [newRawVisible, setNewRawVisible] = useState(false);
  // BOM 新增原材料：复用基础数据批量新增弹窗组件
  const [bomRawBatchVisible, setBomRawBatchVisible] = useState(false);
  const [newRawName, setNewRawName] = useState('');
  const [newRawStyleCode, setNewRawStyleCode] = useState('');
  const [newRawCode, setNewRawCode] = useState('');
  const [newRawSupplier, setNewRawSupplier] = useState('');
  const [newRawUnit, setNewRawUnit] = useState('');
    const [newRawMoldNumber, setNewRawMoldNumber] = useState('');
    const [newRawMoldPickerVisible, setNewRawMoldPickerVisible] = useState(false);
  const [newRawColor, setNewRawColor] = useState('');
  const [newRawSpec, setNewRawSpec] = useState('');
  const [newRawPrice, setNewRawPrice] = useState<number | undefined>(undefined);
  // 供应商选择弹窗（新增原材料弹窗内）
  const [rawSupplierPickVisible, setRawSupplierPickVisible] = useState(false);
  const [rawSupplierPickSearch, setRawSupplierPickSearch] = useState('');
  const [quickAddSupplierVisible, setQuickAddSupplierVisible] = useState(false);
  const [quickAddSupplierForm] = Form.useForm();
  // 新增工艺表单（复用生产工序新增弹窗布局）
  const [newProcVisible, setNewProcVisible] = useState(false);
  const [newProcId, setNewProcId] = useState('');
  const [newProcName, setNewProcName] = useState('');
  const [newProcType, setNewProcType] = useState<string | undefined>(undefined);
  const [newProcLaborPrice, setNewProcLaborPrice] = useState<number | undefined>(undefined);
  const [newProcTimeQuota, setNewProcTimeQuota] = useState<number | undefined>(undefined);
  const [newProcSetupTime, setNewProcSetupTime] = useState<number | undefined>(undefined);
  const [newProcEquipment, setNewProcEquipment] = useState('');
  const [newProcStatus, setNewProcStatus] = useState<string | undefined>(undefined);
  const [newProcPerson, setNewProcPerson] = useState<string | undefined>(undefined);
  const [newProcRemark, setNewProcRemark] = useState('');

  // 批量添加 BOM
  const [batchBomVisible, setBatchBomVisible] = useState(false);
  const [batchBomActiveTab, setBatchBomActiveTab] = useState('semi');
  const [batchSubBomTarget, setBatchSubBomTarget] = useState<any>(null); // 子BOM编辑目标半成品
  const [batchSubBomContext, setBatchSubBomContext] = useState<{ ctx: ScopedBomEditContext; path: string } | null>(null);
  const [batchContextMenu, setBatchContextMenu] = useState<{ x: number; y: number; record: any } | null>(null);
  const [batchExpandedBom, setBatchExpandedBom] = useState<Record<string, any>>({}); // 展开的子BOM数据
  const [batchNestedExpanded, setBatchNestedExpanded] = useState<Record<string, any>>({}); // 展开明细内半成品嵌套展开的子BOM数据
  const [subBomNestedExpanded, setSubBomNestedExpanded] = useState<Record<number, Record<string, any>>>({}); // 子BOM编辑器栈的嵌套展开状态（按栈层级索引）
  // BOM表格字段配置
  const BOM_FIELD_OPTIONS = [
    { key: 'styleCode', label: '款式编码', defaultVisible: true },
    { key: 'shortName', label: '商品简称', defaultVisible: true },
    { key: 'code', label: '商品编码', defaultVisible: true },
    { key: 'color', label: '颜色', defaultVisible: false },
    { key: 'spec', label: '规格', defaultVisible: false },
    { key: 'image', label: '图片', defaultVisible: true },
    { key: 'supplierName', label: '供应商', defaultVisible: true },
    { key: 'level', label: '层级', defaultVisible: true },
    { key: 'unit', label: '单位', defaultVisible: true },
    { key: 'price', label: '成本价', defaultVisible: true },
    { key: 'qty', label: '数量', defaultVisible: true },
    { key: 'subtotal', label: '小计', defaultVisible: true },
    { key: 'groupTotal', label: '分组汇总', defaultVisible: true },
    { key: 'grandTotal', label: '总成本', defaultVisible: true },
  ];
  const [bomFieldConfigVisible, setBomFieldConfigVisible] = useState(false);
  const [bomFieldOrder, setBomFieldOrder] = useState<string[]>(BOM_FIELD_OPTIONS.map(f => f.key));
  const [bomFieldHidden, setBomFieldHidden] = useState<Set<string>>(new Set(BOM_FIELD_OPTIONS.filter(f => !f.defaultVisible).map(f => f.key)));
  // 原材料表格字段配置（半成品字段 + 原材料特有的“单位/生产数量”）
  const RAW_FIELD_OPTIONS = (() => {
    const base = BOM_FIELD_OPTIONS.map(f => {
      if (f.key === 'price') return { ...f, label: '单价' };
      return f;
    });
    // 在 qty 前插入 perMeterQty
    const idx = base.findIndex(f => f.key === 'qty');
    base.splice(idx, 0, { key: 'perMeterQty', label: '单位/生产数量', defaultVisible: true });
    return base;
  })();
  const [rawFieldConfigVisible, setRawFieldConfigVisible] = useState(false);
  const [rawFieldOrder, setRawFieldOrder] = useState<string[]>(RAW_FIELD_OPTIONS.map(f => f.key));
  const [rawFieldHidden, setRawFieldHidden] = useState<Set<string>>(new Set(RAW_FIELD_OPTIONS.filter(f => !f.defaultVisible).map(f => f.key)));
  // BOM 展开行商品资料字段配置：独立于主表列，默认六项全部显示，可勾选显隐和调整顺序
  const [bomExpandFieldOrder, setBomExpandFieldOrder] = useState<string[]>(EXPANDED_BOM_PRODUCT_FIELDS.map(f => f.key));
  const [bomExpandFieldHidden, setBomExpandFieldHidden] = useState<Set<string>>(new Set());
  const resetBomExpandFieldConfig = () => {
    setBomExpandFieldOrder(EXPANDED_BOM_PRODUCT_FIELDS.map(f => f.key));
    setBomExpandFieldHidden(new Set());
  };
  // 货号/颜色总览右侧“物料明细”窗口字段配置（默认保持当前展示：名称、单位、价格、数量、小计）
  const BOM_DETAIL_FIELD_OPTIONS = [
    { key: 'displayName', label: '名称', defaultVisible: true },
    { key: 'styleCode', label: '款式编码', defaultVisible: false },
    { key: 'shortName', label: '商品简称', defaultVisible: false },
    { key: 'productCode', label: '商品编码', defaultVisible: false },
    { key: 'color', label: '颜色', defaultVisible: false },
    { key: 'spec', label: '规格', defaultVisible: false },
    { key: 'supplierName', label: '供应商', defaultVisible: false },
    { key: 'level', label: '层级', defaultVisible: false },
    { key: 'unit', label: '单位', defaultVisible: true },
    { key: 'price', label: '单价/成本价', defaultVisible: true },
    { key: 'qty', label: '数量', defaultVisible: true },
    { key: 'subtotal', label: '小计', defaultVisible: true },
  ];
  const [bomDetailFieldCfgVisible, setBomDetailFieldCfgVisible] = useState(false);
  const [bomDetailFieldOrder, setBomDetailFieldOrder] = useState<string[]>(BOM_DETAIL_FIELD_OPTIONS.map(f => f.key));
  const [bomDetailFieldHidden, setBomDetailFieldHidden] = useState<Set<string>>(
    new Set(BOM_DETAIL_FIELD_OPTIONS.filter(f => !f.defaultVisible).map(f => f.key)),
  );
  // 子BOM编辑弹窗栈（复用批量添加BOM组件布局，每层位置错开显示，支持多层嵌套）
  const [subBomEditorStack, setSubBomEditorStack] = useState<any[]>([]);

  // 批量新增弹窗（复用成品列表的批量新增组件）
  const [batchAddVisible, setBatchAddVisible] = useState(false);

  // 供应商选项
  const [supplierOptions, setSupplierOptions] = useState<{ id: string; supplierName: string; shortName: string }[]>([]);

  // 添加颜色弹窗
  const [addColorVisible, setAddColorVisible] = useState(false);
  const [addColorStyleCode, setAddColorStyleCode] = useState('');
  const [addColorName, setAddColorName] = useState('');
  const [addColorSpecs, setAddColorSpecs] = useState<string[]>(['']);
  const [addColorBasePrice, setAddColorBasePrice] = useState<number | undefined>(undefined);
  const [addColorShortName, setAddColorShortName] = useState('');
  const [addColorUnit, setAddColorUnit] = useState('件');
    const [addColorMoldNumber, setAddColorMoldNumber] = useState('');
    const [addColorMoldPickerVisible, setAddColorMoldPickerVisible] = useState(false);
  const [addColorImage, setAddColorImage] = useState('');

  // 物料清单弹窗
  const [materialListVisible, setMaterialListVisible] = useState(false);
  const [materialListSemi, setMaterialListSemi] = useState<any[]>([]);
  const [materialListRaw, setMaterialListRaw] = useState<any[]>([]);
  const [materialListProc, setMaterialListProc] = useState<any[]>([]);
  const MATERIAL_LIST_FIELDS = [
    { key: 'styleCode', label: '款式编码', defaultVisible: true },
    { key: 'shortName', label: '商品简称', defaultVisible: true },
    { key: 'code', label: '商品编码', defaultVisible: true },
    { key: 'color', label: '颜色', defaultVisible: false },
    { key: 'spec', label: '规格', defaultVisible: false },
    { key: 'level', label: '层级', defaultVisible: true },
    { key: 'unit', label: '单位', defaultVisible: true },
    { key: 'price', label: '单价', defaultVisible: true },
    { key: 'qty', label: '数量(合计)', defaultVisible: true },
    { key: 'count', label: '变体数', defaultVisible: true },
    { key: 'avgQty', label: '平均所需数量', defaultVisible: true },
    { key: 'subtotal', label: '小计(合计)', defaultVisible: true },
  ];
  const [materialListFieldOrder, setMaterialListFieldOrder] = useState<string[]>(MATERIAL_LIST_FIELDS.map(f => f.key));
  const [materialListFieldHidden, setMaterialListFieldHidden] = useState<Set<string>>(new Set(MATERIAL_LIST_FIELDS.filter(f => !f.defaultVisible).map(f => f.key)));
  const [materialListFieldConfigVisible, setMaterialListFieldConfigVisible] = useState(false);
  // 规格模版
  const [specTemplates, setSpecTemplates] = useState<{ name: string; specs: string[] }[]>(() => {
    try { return JSON.parse(readScopedItem('addColorSpecTemplates') || '[]'); } catch { return []; }
  });
  const [specTemplateModalVisible, setSpecTemplateModalVisible] = useState(false);
  const [specTemplateName, setSpecTemplateName] = useState('');
  // 变体图片上传弹窗
  const [variantImgUploadVisible, setVariantImgUploadVisible] = useState(false);
  const [variantImgUploadKey, setVariantImgUploadKey] = useState('');
  const [variantImgUploadCurrent, setVariantImgUploadCurrent] = useState('');
  const [variantImgUploadRefresh, setVariantImgUploadRefresh] = useState(0);
  const [variantImgUploadFromGallery, setVariantImgUploadFromGallery] = useState(false); // 是否从画廊（颜色级别）打开
  const [variantImgUploadSuffix, setVariantImgUploadSuffix] = useState(''); // 六面图后缀：'', '_side', '_back', '_front2', '_top', '_bottom'
  const [prodImgCache, setProdImgCache] = useState<Record<string, string>>({}); // 图片缓存（从 IndexedDB 加载）
  const legacyImgCompactRef = useRef(false);
  // 摄像头拍照目标: 'addColor' | 'variant'
  const [cameraTarget, setCameraTarget] = useState<'addColor' | 'variant'>('addColor');
  // 读取文件为 dataURL（Promise 包装，避免异步竞态）
  const readFileAsDataURL = useCallback((blob: Blob): Promise<string> => {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = () => reject(new Error('readFile failed'));
      r.readAsDataURL(blob);
    });
  }, []);

  // 压缩完整图片后写入 IndexedDB/图片空间；localStorage 仅另存小缩略图。
  const compressImage = useCallback((dataUrl: string, maxSize = 800, quality = 0.7): Promise<string> => {
    return new Promise((resolve) => {
      const img = new window.Image();
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxSize || height > maxSize) {
            if (width > height) { height = Math.round(height * maxSize / width); width = maxSize; }
            else { width = Math.round(width * maxSize / height); height = maxSize; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);
          }
          const result = canvas.toDataURL('image/jpeg', quality);
          // 验证压缩结果有效
          if (result && result.length > 100 && result.startsWith('data:')) {
            resolve(result);
          } else {
            // canvas 输出失败，尝试更小尺寸
            const smallCanvas = document.createElement('canvas');
            smallCanvas.width = 200;
            smallCanvas.height = 200;
            const sCtx = smallCanvas.getContext('2d');
            if (sCtx) {
              sCtx.fillStyle = '#FFFFFF';
              sCtx.fillRect(0, 0, 200, 200);
              sCtx.drawImage(img, 0, 0, 200, 200);
            }
            const fallback = smallCanvas.toDataURL('image/jpeg', 0.5);
            resolve(fallback && fallback.length > 100 ? fallback : dataUrl);
          }
        } catch (err) {
          console.error('[compressImage] canvas error:', err);
          resolve(dataUrl);
        }
      };
      img.onerror = () => {
        console.warn('[compressImage] img load failed, dataUrl length:', dataUrl?.length);
        // 图片加载失败，生成一个极小的占位图
        try {
          const c = document.createElement('canvas');
          c.width = 1; c.height = 1;
          const ctx = c.getContext('2d');
          if (ctx) { ctx.fillStyle = '#f0f0f0'; ctx.fillRect(0, 0, 1, 1); }
          const placeholder = c.toDataURL('image/jpeg', 0.1);
          resolve(placeholder);
        } catch {
          resolve('');
        }
      };
      img.src = dataUrl;
    });
  }, []);

  // 摄像头拍照
  const [cameraVisible, setCameraVisible] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const openCamera = useCallback(async (target: 'addColor' | 'variant' = 'addColor') => {
    setCameraTarget(target);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      streamRef.current = stream;
      setCameraVisible(true);
      setTimeout(() => { if (videoRef.current) { videoRef.current.srcObject = stream; void videoRef.current.play(); } }, 0);
    } catch { message.error('无法访问摄像头，请检查权限'); }
  }, []);
  const closeCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    setCameraVisible(false);
  }, []);
  const capturePhoto = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) { message.warning('摄像头未就绪'); return; }
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth; canvas.height = v.videoHeight;
    canvas.getContext('2d')?.drawImage(v, 0, 0);
    const raw = canvas.toDataURL('image/png');
    const dataUrl = await compressImage(raw);
    if (cameraTarget === 'variant') {
      setVariantImgUploadCurrent(dataUrl);
    } else {
      setAddColorImage(dataUrl);
    }
    closeCamera();
    message.success('已拍摄图片');
  }, [closeCamera, cameraTarget, compressImage]);
  // 剪贴板粘贴监听（支持添加颜色和变体图片上传）
  useEffect(() => {
    if (!addColorVisible && !variantImgUploadVisible) return;
    const handlePaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (!file) continue;
          (async () => {
            const raw = await readFileAsDataURL(file);
            const dataUrl = await compressImage(raw);
            if (variantImgUploadVisible) {
              setVariantImgUploadCurrent(dataUrl);
            } else {
              setAddColorImage(dataUrl);
            }
          })();
          message.success('图片已粘贴');
          return;
        }
      }
    };
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, [addColorVisible, variantImgUploadVisible, compressImage, readFileAsDataURL]);

  // 左侧树面板拖拽调整宽度
  const handleTreePanelDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    treePanelDragging.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!treePanelDragging.current) return;
      const container = treePanelContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const newWidth = Math.max(260, Math.min(e.clientX - rect.left, rect.width - 300));
      setTreePanelWidth(newWidth);
    };
    const handleMouseUp = () => {
      if (treePanelDragging.current) {
        treePanelDragging.current = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  // 已渲染的清单序列化内容：轮询/同步事件靠它去抖，内容没变就不重建 state（避免每 3 秒闪一下）
  const loadedJsonRef = useRef<string | null>(null);
  // 当前渲染属于哪个归属账号：同一会话内换账号时必须先清空，不能把上一位的数据继续挂在新账号页面上
  const loadedOwnerRef = useRef<string>('');

  // 加载产品数据：本地主存（IndexedDB）与本地缓存取较新者，两者都缺时回落会话镜像。
  // 旧实现只读 localStorage —— 清单被配额淘汰或超预算没写进去时这里直接判空，
  // 页面就整块空白，等后台同步把缓存填回又恢复正常（“刷新时好时坏”的直接表现）
  const loadProducts = useCallback(async () => {
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    if (loadedOwnerRef.current !== owner) {
      loadedOwnerRef.current = owner;
      loadedJsonRef.current = null;
      bomProbed.clear();
      setFinishedProducts([]);
      setBomMap({});
    }
    let raw: string | null = null;
    try { raw = await readFreshDataset(plKey); } catch { raw = null; }
    if (raw) dsMirror.set(plKey, raw);
    else raw = dsMirror.get(plKey) ?? null;
    // 本页刚写过而主存异步落盘未完成（读回来的还是已渲染那份旧值）：短窗口内以镜像为准；
    // 一旦读到了比当前渲染更新的内容（弹窗新增/后台拉回），一律以读到的为准
    const mirrored = dsMirror.get(plKey);
    if (mirrored && mirrored !== raw && raw === loadedJsonRef.current && Date.now() - (localWriteAt.get(plKey) || 0) < 5000) raw = mirrored;
    if (raw === null) return;                    // 一份都没读到：保持现状，不把已有渲染清空
    if (loadedJsonRef.current === raw) return;   // 内容未变：不重建 state
    loadedJsonRef.current = raw;
    const all = parseListJson(raw);
    // 历史兼容：早期导入的行没有 productType，按 level=0/空 归为成品，否则整页会过滤成空
    const finished = all.filter((p: any) => p && (p.productType === '成品'
      || (!p.productType && String(p.level === undefined || p.level === null ? '0' : p.level) === '0')));
    setFinishedProducts(finished);
    setBomMap(buildBomMap(finished));
    // BOM 缓存同样可能被淘汰：从主存预热缺失项后重建一次，避免成本明细/子BOM 树空白
    const filled = await warmMissingBoms(finished);
    if (filled > 0) setBomMap(buildBomMap(finished));
  }, []);

  // 回源对账：以服务端数据库为权威裁决新旧，采纳后重建首屏
  const syncFromServer = useCallback(async (force = false) => {
    const owner = getDataOwner();
    if (!owner) return;
    try {
      if (force) resetProductListReconcile();
      const res = await reconcileProductListWithServer(owner);
      if (res.status === 'skip') return;
      loadedJsonRef.current = null;
      await loadProducts();
    } catch { /* 离线/服务端不可用：继续用本机副本，不清空页面 */ }
  }, [loadProducts]);

  // 打开添加颜色弹窗
  const handleOpenAddColor = useCallback((styleCode: string, e?: React.MouseEvent) => {
    if (e) { e.stopPropagation(); e.preventDefault(); }
    setAddColorStyleCode(styleCode);
    setAddColorName('');
    setAddColorSpecs(['']);
    setAddColorBasePrice(undefined);
    setAddColorImage('');
    const existing = finishedProducts.find(p => p.styleCode === styleCode);
    if (existing) {
      setAddColorShortName(existing.shortName || '');
      setAddColorUnit(existing.unit || '件');
      setAddColorBasePrice(Number(existing.suggestedPrice) || undefined);
    } else {
      setAddColorShortName('');
      setAddColorUnit('件');
    }
    setAddColorVisible(true);
  }, [finishedProducts]);

  // 确认添加颜色
  const handleConfirmAddColor = useCallback(async () => {
    if (!addColorStyleCode.trim()) { message.warning('款式编码不能为空'); return; }
    if (!addColorName.trim()) { message.warning('请输入颜色名称'); return; }
    const specs = addColorSpecs.filter(s => s.trim());
    if (specs.length === 0) { message.warning('请至少添加一种规格'); return; }
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    try {
      const existing: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
      const newRecords = specs.map((spec, i) => {
        const productCode = `${addColorStyleCode.trim()}-${addColorName.trim()}-${spec}`;
        return {
          key: `ac-${Date.now()}-${i}`,
          productCode,
          name: '',
          shortName: addColorShortName || '',
          styleCode: addColorStyleCode.trim(),
          color: addColorName.trim(),
          spec,
          supplier: '',
          barcode: genBarcode(addColorStyleCode.trim(), Date.now() % 10000 + i),
          moldNumber: addColorMoldNumber.trim(),
          suggestedPrice: Number(addColorBasePrice) || 0,
          costPrice: 0,
          actualStock: 0,
          productType: '成品',
          unit: addColorUnit || '件',
          level: '0',
          status: '在售',
          suggestedRetailPrice: 0,
          productTags: '',
          createdAt: new Date().toISOString().slice(0, 10),
          updatedAt: new Date().toISOString().slice(0, 10),
        };
      });
      const existingCodes = new Set(existing.map((p: any) => String(p.productCode || '').trim()));
      const conflicts = newRecords.filter(r => existingCodes.has(r.productCode));
      if (conflicts.length > 0) {
        message.error(`商品编码 ${conflicts.map(c => c.productCode).join(', ')} 已存在`);
        return;
      }
      const merged = [...newRecords, ...existing];
      const mergedJson = JSON.stringify(merged);
      persistProductListJson(owner, mergedJson);
      // 保存图片到 IndexedDB
      if (addColorImage) {
        const imgKeys = newRecords.map((rec: any) => rec.key);
        const { saved, failed } = await saveImageToKeys(imgKeys, addColorImage);
        if (failed > 0) {
          message.warning(`图片仅保存到 ${saved}/${newRecords.length} 个规格`);
        }
      }
      setAddColorVisible(false);
      setAddColorImage(''); setAddColorMoldNumber('');
      loadProducts();
      message.success(`成功添加 ${newRecords.length} 条产品（${addColorName}）`);
    } catch { message.error('保存失败'); }
  }, [addColorStyleCode, addColorName, addColorSpecs, addColorBasePrice, addColorShortName, addColorUnit, addColorMoldNumber, addColorImage, loadProducts]);

  // 加载供应商
  useEffect(() => {
    const owner = getDataOwner();
    const key = 'purchaser_suppliers_' + owner;
    try {
      const stored = localStorage.getItem(key);
      if (stored) setSupplierOptions(JSON.parse(stored));
    } catch { /* ignore */ }
  }, []);

  // 初始加载：先用本机副本出首屏，再后台回源对账（两者都不能让页面停在空白）
  useEffect(() => {
    void loadProducts();
    // 从其他浏览器进入本页时必须强制回源，不能复用上一个页面已经消费过的对账标记。
    void syncFromServer(true);
  }, [loadProducts, syncFromServer]);

  // 轮询：仅在副本内容变化时重建（loadProducts 内部按序列化内容去抖）
  useEffect(() => {
    const interval = setInterval(() => { void loadProducts(); }, 3000);
    return () => clearInterval(interval);
  }, [loadProducts]);

  // 后台同步拉回新数据后即时刷新，不等轮询
  useEffect(() => {
    const onUpdated = () => { bomProbed.clear(); loadedJsonRef.current = null; void loadProducts(); };
    window.addEventListener('sync-data-updated', onUpdated);
    return () => window.removeEventListener('sync-data-updated', onUpdated);
  }, [loadProducts]);

  // 按款式编码分组
  const styleGroups = useMemo(() => {
    const groups: Record<string, any[]> = {};
    finishedProducts.forEach(p => {
      const sc = bomStyleValue(p) || '未分类';
      if (!groups[sc]) groups[sc] = [];
      groups[sc].push(p);
    });
    return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
  }, [finishedProducts]);

  // 构建 Tree 数据（按颜色分组）
  const treeData = useMemo(() => {
    return styleGroups.map(([styleCode, variants]) => {
      // 每个变体的成本从BOM动态计算
      const totalCost = variants.reduce((sum, v) => {
        const bom = bomMap[v.key] || { semiProducts: [], rawMaterials: [], processes: [] };
        return sum + calcProductBomCost(v, bom);
      }, 0);
      const avgCost = variants.length > 0 ? totalCost / variants.length : 0;
      // 按颜色分组
      const colorGroups: Record<string, any[]> = {};
      variants.forEach((v: any) => {
        const color = bomColorValue(v) || '未分类';
        if (!colorGroups[color]) colorGroups[color] = [];
        colorGroups[color].push(v);
      });
      const hasMultipleColors = Object.keys(colorGroups).length > 1;
      // 构建颜色组节点
      const colorChildren = Object.entries(colorGroups).map(([color, items]) => {
        const colorCost = items.reduce((sum, v) => {
          const bom = bomMap[v.key] || { semiProducts: [], rawMaterials: [], processes: [] };
          return sum + calcProductBomCost(v, bom);
        }, 0);
        const colorAvg = items.length > 0 ? colorCost / items.length : 0;
        const variantNodes = items.map((v: any) => {
          const bom = bomMap[v.key] || { semiProducts: [], rawMaterials: [], processes: [] };
          // BOM子节点名称显示优先级：商品简称 》 款式编码 》 名称 》 商品编码（均空时回退—）
          const bomLabel = (b: any) => productStoredShortName(b) || b.styleCode || cleanProductShortName(b.name, b.productCode) || b.productCode || b.code || '—';
          const bomChildren: any[] = [
            ...(bom.semiProducts || []).map((b: any) => ({
              key: `${v.key}-semi-${b.key}`,
              title: `${bomLabel(b)} ×${b.qty || 1}`,
              type: 'bom-semi' as NodeType,
              isLeaf: true,
              data: b,
              parentKey: v.key,
            })),
            ...(bom.rawMaterials || []).map((b: any) => ({
              key: `${v.key}-raw-${b.key}`,
              title: `${bomLabel(b)} ×${b.qty || 1}`,
              type: 'bom-raw' as NodeType,
              isLeaf: true,
              data: b,
              parentKey: v.key,
            })),
            ...(bom.processes || []).map((b: any) => ({
              key: `${v.key}-proc-${b.key}`,
              title: `${b.name}`,
              type: 'bom-proc' as NodeType,
              isLeaf: true,
              data: b,
              parentKey: v.key,
            })),
          ];
          return {
            key: v.key,
            title: [v.shortName, v.spec].filter(Boolean).join('-') || v.productCode,
            type: 'variant' as NodeType,
            data: v,
            bom,
            children: bomChildren.length > 0 ? bomChildren : undefined,
          };
        });
        // 只有1个颜色且所有子项无颜色字段时，不显示颜色组，直接展开
        if (!hasMultipleColors && color === '未分类') {
          return variantNodes;
        }
        return [{
          key: `color-${styleCode}-${color}`,
          title: color,
          type: 'color-group' as NodeType,
          data: { color, items, avgCost: colorAvg, styleCode },
          children: variantNodes,
        }];
      }).flat();
      return {
        key: `style-${styleCode}`,
        title: styleCode,
        type: 'style' as NodeType,
        data: { styleCode, variants, avgCost },
        children: colorChildren,
      };
    });
  }, [styleGroups, bomMap]);

  // 研发产品树搜索过滤
  const filteredTreeData = useMemo(() => {
    const keyword = treeSearchText.trim().toLowerCase();
    if (!keyword && !treeStatusFilter) return treeData;
    return treeData.filter((node: any) => {
      // 货号搜索：匹配货号（title）或商品编码
      if (keyword) {
        const styleCode = String(node.title || '').toLowerCase();
        const productCodes = (node.data?.variants || []).map((v: any) => String(v.productCode || '').toLowerCase()).join(' ');
        const shortNames = (node.data?.variants || []).map((v: any) => String(v.shortName || '').toLowerCase()).join(' ');
        if (!styleCode.includes(keyword) && !productCodes.includes(keyword) && !shortNames.includes(keyword)) return false;
      }
      // 商品状态筛选：该货号下至少有一个变体匹配所选状态
      if (treeStatusFilter) {
        const hasMatch = (node.data?.variants || []).some((v: any) => v.productStatus === treeStatusFilter);
        if (!hasMatch) return false;
      }
      return true;
    });
  }, [treeData, treeSearchText, treeStatusFilter]);

  // 研发完成：将货号所有产品状态改为在售，并触发成品市场自动上架
  const handleRdComplete = useCallback((styleCode: string) => {
    const group = styleGroups.find(([sc]) => sc === styleCode);
    if (!group) return;
    const [, variants] = group;
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    try {
      const all: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
      const variantKeys = new Set(variants.map((v: any) => v.key));
      let updatedCount = 0;
      const updated = all.map((p: any) => {
        if (variantKeys.has(p.key)) {
          updatedCount++;
          return { ...p, productStatus: '在售' };
        }
        return p;
      });
      const json = JSON.stringify(updated);
      persistProductListJson(owner, json);
      loadProducts();
      // 检查自动上架开关，若开启则触发成品市场扫描
      try {
        const cfg = JSON.parse(localStorage.getItem(`market_settings_${owner}`) || '{}');
        if (cfg.autoPublishOnSale !== false) { // 未设置默认开启，与成品市场开关口径一致
          window.dispatchEvent(new CustomEvent('product-status-updated'));
        }
      } catch { /* ignore */ }
      message.success(`货号 ${styleCode} 已完成研发，${updatedCount} 条产品状态已改为「在售」`);
    } catch { message.error('操作失败'); }
  }, [styleGroups, loadProducts]);

  // 选中节点处理
  const handleSelect = useCallback((keys: React.Key[], info: any) => {
    if (keys.length === 0) return;
    const key = String(keys[0]);
    const node = info.node;
    setSelectedKey(key);

    if (node.type === 'variant') {
      // 选中颜色子项：加载其 BOM 到编辑面板
      const product = node.data;
      setSelectedProduct(product);
      // 编辑区只编辑“规格专属”层；公共/颜色层只读叠加，保存时不会回写覆盖
      const bom = loadBom(product.key);
      bomLoadingRef.current = true;
      setBomSemiProducts(bom.semiProducts || []);
      setBomRawMaterials(bom.rawMaterials || []);
      setBomProcesses(bom.processes || []);
      setBomShowOwnOnly(false);
      setBomActiveTab('semi');
      setBatchExpandedBom({});
      setBatchNestedExpanded({});
      setSubBomNestedExpanded({});
    } else if (node.type === 'style' || node.type === 'color-group') {
      // 选中款式组或颜色组：显示款式组总览，不进入 BOM 编辑
      if (node.type === 'color-group') {
        // 颜色组：显示该颜色下的所有子项总览
        const { color, items, avgCost, styleCode } = node.data;
        setSelectedProduct({ styleCode, variants: items, avgCost, _isGroup: true, _colorGroup: color });
      } else {
        setSelectedProduct({ ...node.data, _isGroup: true });
      }
    } else {
      // 选中 BOM 子节点：定位到父产品并切换到对应 tab
      const parentKey = node.parentKey;
      const parent = finishedProducts.find(p => p.key === parentKey);
      if (parent) {
        setSelectedProduct(parent);
        setSelectedKey(parentKey);
        const bom = loadBom(parentKey);
        bomLoadingRef.current = true;
        setBomSemiProducts(bom.semiProducts || []);
        setBomRawMaterials(bom.rawMaterials || []);
        setBomProcesses(bom.processes || []);
        setBomShowOwnOnly(false);
        setBatchExpandedBom({});
        setBatchNestedExpanded({});
        setSubBomNestedExpanded({});
        if (node.type === 'bom-semi') setBomActiveTab('semi');
        else if (node.type === 'bom-raw') setBomActiveTab('raw');
        else setBomActiveTab('proc');
      }
    }
  }, [bomMap, finishedProducts]);

  // 物料清单：汇总当前层级下所有变体的BOM物料
  const handleOpenMaterialList = useCallback(() => {
    if (!selectedProduct) return;
    // 确定目标变体列表
    let targets: any[];
    if (selectedProduct._isGroup) {
      const variants = selectedProduct.variants || [];
      targets = selectedProduct._colorGroup
        ? variants.filter((v: any) => bomColorValue(v) === bomColorValue(selectedProduct._colorGroup))
        : variants;
    } else {
      targets = [selectedProduct];
    }
    // 从产品列表回退查找字段
    const getProductField = (key: string, field: string): string => {
      try {
        const owner = getDataOwner();
        const plKey = productListKey(owner);
        const products = parseListJson(readDatasetRaw(plKey));
        if (products.length) {
          const product = products.find((p: any) => p.key === key);
          return product?.[field] || '';
        }
      } catch {}
      return '';
    };
    const enrichRow = (row: any) => ({
      ...row,
      // 平均所需数量 = 数量(合计) / 变体数（规格数）
      avgQty: row.count ? Math.round(((row.qty || 0) / row.count) * 100000) / 100000 : (row.qty || 0),
      styleCode: getProductField(row.itemKey, 'styleCode') || row.styleCode || '',
      shortName: row.shortName || getProductField(row.itemKey, 'shortName') || '',
      code: row.code || getProductField(row.itemKey, 'code') || getProductField(row.itemKey, 'productCode') || row.itemKey.replace(/^(variant-|raw-)/, ''),
    });
    // 加载BOM数据
    const getBomForTarget = (t: any) => {
      if (bomMap[t.key]) return bomMap[t.key];
      return loadEffectiveProductBom(t);
    };
    // 半成品汇总
    const semiAgg = new Map<string, any>();
    // 原材料汇总（包含所有层级的原材料）
    const rawAgg = new Map<string, any>();
    // 工艺汇总（包含所有层级的工艺）
    const procAgg = new Map<string, any>();
    const addItem = (agg: Map<string, any>, item: any) => {
      const k = item.key;
      if (agg.has(k)) {
        const existing = agg.get(k);
        existing.qty += (Number(item.qty) || 1);
        existing.count += 1;
        existing.subtotal += (Number(item.price) || 0) * (Number(item.qty) || 1);
      } else {
        agg.set(k, {
          key: `${item.key}_${Math.random().toString(36).slice(2,6)}`,
          itemKey: item.key,
          name: item.name || '',
          styleCode: item.styleCode || '',
          shortName: item.shortName || '',
          code: item.code || '',
          color: item.color || '',
          spec: item.spec || '',
          level: item.level || '',
          unit: item.unit || '',
          price: Number(item.price) || 0,
          qty: Number(item.qty) || 1,
          count: 1,
          subtotal: (Number(item.price) || 0) * (Number(item.qty) || 1),
        });
      }
    };
    // 递归遍历当前规格上下文的生效 BOM 树：半成品默认子 BOM + 公共/颜色/规格路径补充
    const collectBomRecursive = (targetProduct: any, bomKey: string, depth: number, path = '') => {
      if (depth > 20) return; // 防止无限循环
      const ctx = contextForFinishedProduct(targetProduct);
      const bom = depth === 0
        ? getBomForTarget(targetProduct)
        : resolveSubBomInContext(bomKey, path, ctx);
      // 收集原材料
      (bom.rawMaterials || []).forEach((item: any) => {
        addItem(rawAgg, item);
        const rawPath = appendBomPath(path, 'raw', item.key);
        const rawProcesses = resolveSubBomInContext(item.key, rawPath, ctx).processes || [];
        rawProcesses.forEach((p: any) => addItem(procAgg, { ...p, level: item.level || p.level }));
      });
      // 收集工艺
      (bom.processes || []).forEach((item: any) => addItem(procAgg, item));
      // 收集半成品并递归（每个半成品都独立递归，不受visited限制）
      (bom.semiProducts || []).forEach((semi: any) => {
        addItem(semiAgg, semi);
        collectBomRecursive(targetProduct, semi.key, depth + 1, appendBomPath(path, 'semi', semi.key));
      });
    };
    targets.forEach((t: any) => {
      collectBomRecursive(t, t.key, 0, '');
    });
    setMaterialListSemi(Array.from(semiAgg.values()).map(enrichRow));
    setMaterialListRaw(Array.from(rawAgg.values()).map(enrichRow));
    // 工艺清单：匹配生产工序表单，带出工序编号/名称/类型/工时定额
    let procList: any[] = [];
    try { procList = JSON.parse(readDatasetRaw(`pageData_basic-data_prod-process_${getDataOwner()}`) || '[]'); } catch { procList = []; }
    setMaterialListProc(Array.from(procAgg.values()).map(enrichRow).map((r: any) => {
      const proc = procList.find((p: any) => p.key === r.itemKey || p.id === r.itemKey || p.key === r.code || p.id === r.code);
      if (!proc) return r;
      return { ...r, name: proc.name || r.name || '', code: proc.id || r.code, procType: proc.type || '', timeQuota: proc.timeQuota ?? '' };
    }));
    setMaterialListVisible(true);
  }, [selectedProduct, bomMap]);

  // 保存 BOM（silent=true 时不显示成功提示，用于自动保存）
  const handleSaveBom = useCallback((silent?: boolean) => {
    if (!selectedProduct || selectedProduct._isGroup) return;
    // 保留本规格已维护的半成品路径专属子 BOM，不能被主表保存覆盖丢失
    const existingSpecLayer = loadBom(selectedProduct.key);
    const bom = normalizeBom({
      semiProducts: bomSemiProducts,
      rawMaterials: bomRawMaterials,
      processes: bomProcesses,
      overrides: existingSpecLayer.overrides,
    });
    // 只保存“规格专属”层：公共 BOM、颜色专属 BOM 位于独立数据集，绝不被这里覆盖
    persistBomJson(selectedProduct.key, JSON.stringify(bom));
    // 计算当前规格真正生效的成本 = 公共层 + 颜色层 + 规格层
    const effectiveBom = loadEffectiveProductBom(selectedProduct);
    const cost = calcBomCost(effectiveBom, loadLayersForEditContext(selectedEditContext));
    // 更新产品列表中的成本价（成品 + BOM中的半成品）
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    try {
      const stored = readDatasetRaw(plKey);
      if (stored) {
        const all = JSON.parse(stored);
        // 更新成品成本价
        const updated = all.map((p: any) => p.key === selectedProduct.key ? { ...p, costPrice: cost.toFixed(2) } : p);
        // 同步更新BOM中半成品的成本价
        bomSemiProducts.forEach((semi: any) => {
          const semiCost = calcBomCost(loadBom(semi.key));
          for (let i = 0; i < updated.length; i++) {
            if (updated[i].key === semi.key) {
              updated[i] = { ...updated[i], costPrice: semiCost.toFixed(2) };
              break;
            }
          }
        });
        persistProductListJson(owner, JSON.stringify(updated));
      }
    } catch { /* ignore */ }
    // 刷新本地状态
    setBomMap(prev => ({ ...prev, [selectedProduct.key]: effectiveBom }));
    setFinishedProducts(prev => prev.map(p => p.key === selectedProduct.key ? { ...p, costPrice: cost.toFixed(2) } : p));
    if (!silent) message.success(`BOM 已保存，成本价：¥${cost.toFixed(2)}`);
  }, [selectedProduct, bomSemiProducts, bomRawMaterials, bomProcesses]);

  // 生成历史 BOM 分层整理预览（不直接改数据，必须管理员确认后才写入）
  const handleOpenBomMigrationPreview = useCallback(() => {
    if (!selectedProduct?._isGroup || selectedProduct._colorGroup) return;
    const styleCode = bomStyleValue(selectedProduct.styleCode);
    const variants = finishedProducts.filter(p => bomStyleValue(p) === styleCode);
    if (!styleCode || variants.length === 0) { message.warning('当前货号没有可整理的规格'); return; }
    const ownerForCheck = getDataOwner();
    const layerHasScopedSubBom = hasBomOverrides(readBomLayer(bomStyleDatasetKey(styleCode, ownerForCheck)))
      || variants.some(product => (
        hasBomOverrides(loadBom(product.key))
        || hasBomOverrides(readBomLayer(bomColorDatasetKey(styleCode, bomColorValue(product.color), ownerForCheck)))
      ));
    if (layerHasScopedSubBom) {
      message.warning('当前货号已存在颜色/规格专属子 BOM，暂不能自动整理历史 BOM，请先保留现有分层数据');
      return;
    }
    const plan = planBomMigration(variants.map(product => ({
      product,
      bom: loadEffectiveProductBom(product),
    })));
    if (!plan.valid) {
      message.error(plan.warnings[0] || '迁移前后校验不一致，已阻止整理');
      return;
    }
    setBomMigrationPreview({ styleCode, plan });
  }, [selectedProduct, finishedProducts]);

  // 确认历史 BOM 分层：公共/颜色/规格三份数据先全部按计划写入，再重算每个规格成本
  const handleConfirmBomMigration = useCallback(() => {
    if (!bomMigrationPreview || !bomMigrationPreview.plan.valid) return;
    const { styleCode, plan } = bomMigrationPreview;
    const owner = getDataOwner();
    const variants = finishedProducts.filter(p => bomStyleValue(p) === styleCode);
    if (variants.length === 0) { setBomMigrationPreview(null); return; }
    try {
      const commonKey = bomStyleDatasetKey(styleCode, owner);
      // 首次整理前保留一份原始分层快照（随账号同步），用于异常时人工回退；重复整理不覆盖最早备份
      const backupKey = commonKey.replace('bom_scope_style_', 'bom_backup_style_');
      if (backupKey && readDatasetRaw(backupKey) === null) {
        const activeColors = Array.from(new Set(variants.map(v => bomColorValue(v)).filter(Boolean)));
        const backup = {
          version: 1,
          styleCode,
          createdAt: new Date().toISOString(),
          common: readBomLayer(commonKey),
          colors: Object.fromEntries(activeColors.map(color => [
            color,
            readBomLayer(bomColorDatasetKey(styleCode, color, owner)),
          ])),
          specs: Object.fromEntries(variants.map(product => [product.key, loadBom(product.key)])),
        };
        persistDatasetJson(backupKey, JSON.stringify(backup));
      }
      if (commonKey) persistBomLayerJson(commonKey, plan.common);
      Object.entries(plan.colors).forEach(([color, colorBom]) => {
        const colorKey = bomColorDatasetKey(styleCode, color, owner);
        if (colorKey) persistBomLayerJson(colorKey, colorBom);
      });
      variants.forEach((product) => {
        persistBomJson(product.key, JSON.stringify(plan.specs[product.key] || emptyBom()));
      });

      const variantKeys = new Set(variants.map(v => v.key));
      const mergedBomMap: Record<string, any> = {};
      const plKey = productListKey(owner);
      let all: any[] = [];
      try { all = parseListJson(readDatasetRaw(plKey)); } catch { all = []; }
      const updated = (all.length ? all : variants).map((p: any) => {
        if (!variantKeys.has(p.key)) return p;
        const effective = loadEffectiveProductBom(p);
        mergedBomMap[p.key] = effective;
        return { ...p, costPrice: calcProductBomCost(p, effective).toFixed(2) };
      });
      persistProductListJson(owner, JSON.stringify(updated));
      setBomMap(prev => ({ ...prev, ...mergedBomMap }));
      setFinishedProducts(prev => prev.map(p => {
        const merged = mergedBomMap[p.key];
        return merged ? { ...p, costPrice: calcProductBomCost(p, merged).toFixed(2) } : p;
      }));
      setBomMigrationPreview(null);
      message.success(`货号 ${styleCode} 已整理：公共 ${plan.stats.commonItems} 项、颜色专属 ${plan.stats.colorItems} 项、规格专属 ${plan.stats.specItems} 项；每个规格生效结果保持不变`);
    } catch {
      message.error('分层整理过程中发生异常，请刷新页面并核对各规格成本后再重试');
    }
  }, [bomMigrationPreview, finishedProducts]);

  // 自动保存：BOM 数据变化后延迟 800ms 自动保存（加载时抑制）
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (bomLoadingRef.current) {
      bomLoadingRef.current = false;
      return;
    }
    if (!selectedProduct || selectedProduct._isGroup) return;
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      handleSaveBom(true);
    }, 800);
    return () => { if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current); };
  }, [bomSemiProducts, bomRawMaterials, bomProcesses, selectedProduct, handleSaveBom]);

  // 打开 BOM 选择弹窗
  const handleOpenBomSelect = useCallback(async (type: 'semi' | 'raw' | 'process') => {
    setBomSelectType(type);
    setBomSelectKeys([]);
    setBomSelectSearch('');
    setBomSelectAppliedSearch('');
    setBomSelectAppliedField(bomSelectField);
    setBomSelectQName(''); setBomSelectQStyle(''); setBomSelectQCode(''); setBomSelectQSupplier('');
    setBomSelectAppliedQ({ name: '', style: '', code: '', supplier: '' });
    const owner = getDataOwner();
    // 生产工序服务端为主：先对账采纳权威副本，再加载选择列表
    if (type === 'process') {
      try { await reconcileServerFirst(`pageData_basic-data_prod-process_${owner}`, true); } catch { /* 失败回落本地缓存 */ }
    }
    const plKey = productListKey(owner);
    // 先记录本地已有数据的 key，用于保护本地新建记录不被服务端旧数据覆盖
    let localKeys = new Set<string>();
    let data: any[] = [];
    try {
      const stored = readDatasetRaw(plKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          data = parsed;
          localKeys = new Set(parsed.map((p: any) => p.key).filter(Boolean));
        }
      }
    } catch { /* ignore */ }
    // 尝试从 IndexedDB 恢复更新的数据（安全：不涉及服务端拉取，不会触发 sync-data-updated）
    try {
      const { loadDataset } = await import('../utils/dataStore');
      const idb = await loadDataset(plKey);
      if (idb) {
        const lsTs = Number(localStorage.getItem(`${plKey}_ts`) || 0) || 0;
        if (idb.updatedAt > lsTs) {
          const idbList = JSON.parse(idb.json);
          if (Array.isArray(idbList) && idbList.length > data.length) {
            data = idbList;
            dsMirror.set(plKey, idb.json);   // 主存较新时回填镜像，后续同步读取点不再只看缓存
          }
        }
      }
    } catch { /* ignore */ }
    const filterType = type === 'semi' ? '半成品' : type === 'raw' ? '原材料' : null;
    if (filterType) {
      data = data.filter((p: any) => {
        // 精确匹配 productType
        if (p.productType === filterType) return true;
        // 兼容：productType 缺失时，根据 level 推断（半成品=非0层）
        if (!p.productType && type === 'semi' && p.level && String(p.level) !== '0') return true;
        return false;
      });
    } else if (type === 'process') {
      // 从生产工序加载
      try {
        const procKey = `pageData_basic-data_prod-process_${owner}`;
        const procStored = readDatasetRaw(procKey);
        data = procStored ? JSON.parse(procStored) : [];
      } catch { data = []; }
    }
    setBomSelectData(data);
    setBomSelectVisible(true);
  }, []);

  // 确认添加 BOM 项
  const handleConfirmBomSelect = useCallback(() => {
    const selected = bomSelectData.filter((d: any) => bomSelectKeys.includes(d.key));
    if (selected.length === 0) { message.warning('请选择至少一项'); return; }

    // 在半成品的子BOM中添加半成品时：若添加项与被添加的半成品重复（同key/编码/名称）则提示不能添加
    if (bomSelectType === 'semi' && batchSubBomTarget) {
      const t: any = batchSubBomTarget;
      const dup = selected.find((s: any) =>
        s.key === t.key ||
        (t.code && (s.productCode === t.code || s.code === t.code)) ||
        (t.name && (s.shortName === t.name || s.name === t.name)));
      if (dup) {
        message.error(`不能添加：「${productStoredShortName(dup) || cleanProductShortName(dup.name, dup.productCode) || dup.productCode || dup.key}」与当前被添加的半成品「${t.name}」重复`);
        return;
      }
    }

    // 半成品BOM层级自动计算：根BOM=1级，子BOM=父级+1（仅对当前BOM有效，不影响半成品菜单下的层级）
    const _parentLevel = newSemiBomMode ? (Number(newSemiLevel) || 1) : (batchSubBomTarget ? (Number(batchSubBomTarget.level) || 1) : (subBomEditorStack.length > 0 ? (Number(subBomEditorStack[subBomEditorStack.length - 1].target?.level) || subBomEditorStack.length) : 0));
    const _bomDepth = _parentLevel + 1;

    const newItems = selected.map((item: any) => {
      if (bomSelectType === 'process') {
        return { key: item.key || item.id, name: item.processName || item.name, code: item.processCode || item.code || item.id || '', price: Number(item.price) || 0, qty: 1 };
      }
      // 半成品始终优先从子BOM计算成本价，子BOM为空时才使用产品列表中的costPrice
      let price = Number(item.costPrice) || 0;
      if (bomSelectType === 'semi') {
        const subBom = loadBom(item.key);
        const calc = (items: any[]) => items.reduce((s: number, i: any) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
        const bomCost = calc(subBom.semiProducts || []) + calc(subBom.rawMaterials || []) + calc(subBom.processes || []);
        if (bomCost > 0) price = bomCost;
      }
      // 半成品自动计算BOM层级（仅对当前BOM有效），原材料保留产品原有层级
      const bomLevel = bomSelectType === 'semi' ? String(_bomDepth) : (item.level || '');
      return { key: item.key, name: [productStoredShortName(item), item.color, item.spec].filter(Boolean).join('-'), shortName: productStoredShortName(item), styleCode: item.styleCode || '', code: item.productCode || item.code || '', productCode: item.productCode || '', color: item.color || '', spec: item.spec || '', image: item.image || '', supplierName: item.supplierName || '', level: bomLevel, unit: item.unit || '', price, qty: 1 };
    });

    // 新增半成品模式：添加到新半成品的物料清单
    if (newSemiBomMode) {
      const tagged = newItems.map((n: any) => ({ ...n, type: bomSelectType }));
      setNewSemiBomItems(prev => [...prev, ...tagged.filter((n: any) => !prev.some((p: any) => p.key === n.key && p.type === n.type))]);
      setBomSelectVisible(false);
      setNewSemiBomMode(false);
      message.success(`已添加 ${tagged.length} 项到物料清单`);
      return;
    }

    // 子BOM模式：添加到指定半成品的子BOM
    if (batchSubBomTarget) {
      // 从公共/颜色/规格上下文编辑器进入：只写当前层、当前路径的专属补充
      if (!batchSubBomContext) {
        message.warning('请先进入公共、颜色或规格专属 BOM 范围后再添加子项');
        setBatchSubBomTarget(null);
        return;
      }
      const { ctx, path } = batchSubBomContext;
      const filteredItems = newItems.filter(n => n.key !== batchSubBomTarget.key);
      const field = bomSelectType === 'semi' ? 'semiProducts' : bomSelectType === 'raw' ? 'rawMaterials' : 'processes';
      const updatedLayer = persistContextSubBom(ctx, path, current => {
        const existing = current[field] || [];
        return {
          ...current,
          [field]: [...existing, ...filteredItems.filter(n => !existing.some((e: any) => e.key === n.key))],
        };
      });
      const own = normalizeBom(bomOverridesOf(updatedLayer)[path] || emptyBom());
      setSubBomEditorStack(prev => prev.map((lv, i) => i === prev.length - 1
        && lv.ctx?.datasetKey === ctx.datasetKey && lv.path === path
        ? { ...lv, semi: own.semiProducts, raw: own.rawMaterials, proc: own.processes }
        : lv));
      refreshScopedCosts(ctx);
      setBatchExpandedBom({});
      setBatchNestedExpanded({});
      setSubBomNestedExpanded({});
      setBomSelectVisible(false);
      setBatchSubBomTarget(null);
      setBatchSubBomContext(null);
      message.success(`已为「${batchSubBomTarget.name || batchSubBomTarget.shortName || ''}」添加 ${filteredItems.length} 项${ctx.label}子 BOM`);
      return;
    }

    if (bomSelectType === 'semi') setBomSemiProducts(prev => [...prev, ...newItems.filter(n => !prev.some(p => p.key === n.key))]);
    else if (bomSelectType === 'raw') setBomRawMaterials(prev => [...prev, ...newItems.filter(n => !prev.some(p => p.key === n.key))]);
    else setBomProcesses(prev => [...prev, ...newItems.filter(n => !prev.some(p => p.key === n.key))]);

    setBomSelectVisible(false);
    message.success(`已添加 ${newItems.length} 项`);
  }, [bomSelectData, bomSelectKeys, bomSelectType, batchSubBomTarget, batchSubBomContext, newSemiBomMode, newSemiLevel, refreshScopedCosts]);

  // BOM 选择弹窗：触发搜索
  const handleBomSelectSearch = useCallback(() => {
    setBomSelectAppliedSearch(bomSelectSearch);
    setBomSelectAppliedField(bomSelectField);
  }, [bomSelectSearch, bomSelectField]);

  // BOM 选择弹窗：半成品/原材料多字段搜索（输入态整体拷入已应用态）
  const handleBomSelectMultiSearch = useCallback(() => {
    setBomSelectAppliedQ({ name: bomSelectQName, style: bomSelectQStyle, code: bomSelectQCode, supplier: bomSelectQSupplier });
  }, [bomSelectQName, bomSelectQStyle, bomSelectQCode, bomSelectQSupplier]);

  const buildScopedSubBomLevel = useCallback(async (
    record: any,
    ctx: ScopedBomEditContext,
    path: string,
  ) => {
    try { await reconcileServerFirst(getBomKey(record.key)); } catch { /* 失败回落本地缓存 */ }
    const baseBom = loadBom(record.key);
    const layers = loadLayersForEditContext(ctx);
    const inheritedLayers = ctx.scope === 'common'
      ? []
      : layers.filter(layer => {
        if (ctx.scope === 'color') return layer.scope === 'common';
        if (ctx.scope === 'spec') return layer.scope === 'common' || layer.scope === 'color';
        return false;
      });
    const inheritedBom = ctx.scope === 'common'
      ? normalizeBom(baseBom)
      : resolveScopedSubBom(baseBom, inheritedLayers, path);
    const layer = loadLayerForEditContext(ctx);
    const ownBom = normalizeBom(bomOverridesOf(layer)[path] || emptyBom());
    const isRaw = subBomPathCategory(record) === 'raw';
    return {
      target: record,
      tab: isRaw ? 'proc' : 'semi',
      ctx,
      path,
      baseSemi: inheritedBom.semiProducts || [],
      baseRaw: inheritedBom.rawMaterials || [],
      baseProc: inheritedBom.processes || [],
      semi: ownBom.semiProducts || [],
      raw: ownBom.rawMaterials || [],
      proc: ownBom.processes || [],
      expanded: {},
    };
  }, []);

  // 打开当前 BOM 层上下文中的子 BOM 编辑弹窗：只编辑当前层的路径专属补充
  const handleOpenSubBomEditor = useCallback(async (
    record: any,
    ctx?: ScopedBomEditContext | null,
    path?: string,
  ) => {
    const activeCtx = ctx || selectedEditContext;
    if (!activeCtx) { message.warning('当前缺少可编辑的 BOM 范围'); return; }
    const targetPath = path || appendBomPath('', subBomPathCategory(record), record.key);
    const level = await buildScopedSubBomLevel(record, activeCtx, targetPath);
    setBatchNestedExpanded({});
    setSubBomNestedExpanded({});
    setSubBomEditorStack([level]);
    return level;
  }, [selectedEditContext, buildScopedSubBomLevel]);

  // 在当前上下文内继续下钻到下一层半成品
  const handlePushSubBomEditor = useCallback(async (
    record: any,
    ctx?: ScopedBomEditContext | null,
    parentPath?: string,
  ) => {
    const activeCtx = ctx || selectedEditContext;
    if (!activeCtx) return;
    const nextPath = appendBomPath(parentPath || '', subBomPathCategory(record), record.key);
    const level = await buildScopedSubBomLevel(record, activeCtx, nextPath);
    setSubBomEditorStack(prev => [...prev, level]);
  }, [selectedEditContext, buildScopedSubBomLevel]);

  // 保存当前层、当前路径的子 BOM 补充；不改半成品全局默认子 BOM
  const handleSubBomEditorSave = useCallback(() => {
    const top = subBomEditorStack[subBomEditorStack.length - 1];
    if (!top?.ctx || !top?.path) return;
    persistContextSubBom(top.ctx, top.path, () => normalizeBom({
      semiProducts: top.semi,
      rawMaterials: top.raw,
      processes: top.proc,
    }));
    refreshScopedCosts(top.ctx);
    setBatchExpandedBom({});
    setSubBomNestedExpanded({});
    setSubBomEditorStack(prev => prev.slice(0, -1).map((l, _i, arr) => (
      _i === arr.length - 1 ? { ...l, expanded: {} } : l
    )));
    const isRawTarget = subBomPathCategory(top.target) === 'raw';
    message.success(isRawTarget
      ? `已保存「${top.target.name || top.target.shortName || ''}」在${top.ctx.label}中的专属工艺`
      : `已保存「${top.target.name || top.target.shortName || ''}」在${top.ctx.label}中的专属子 BOM`);
  }, [subBomEditorStack, refreshScopedCosts]);

  // 删除展开子BOM中“当前层自己补充”的单项；公共默认子项与其他继承层不可删除
  const handleDeleteBatchExpandedItem = useCallback((
    parentPath: string,
    category: string,
    itemKey: string,
    ctx: ScopedBomEditContext | null,
  ) => {
    if (!ctx) return;
    const field = category === '半成品' ? 'semiProducts' : category === '原材料' ? 'rawMaterials' : 'processes';
    persistContextSubBom(ctx, parentPath, current => ({
      ...current,
      [field]: (current[field] || []).filter((i: any) => i.key !== itemKey),
    }));
    if (category === '半成品' || category === '原材料') {
      pruneContextSubBomDescendants(ctx, appendBomPath(parentPath, category === '半成品' ? 'semi' : 'raw', itemKey));
    }
    refreshScopedCosts(ctx);
    setBatchExpandedBom({});
    setSubBomNestedExpanded({});
    message.success(`已删除${ctx.label}中的专属子项`);
  }, [refreshScopedCosts]);

  // 切换展开明细内半成品的嵌套展开（加载其子BOM）
  const handleToggleBatchNestedExpand = useCallback((
    key: string,
    path: string,
    ctx: ScopedBomEditContext | null,
  ) => {
    setBatchNestedExpanded(prev => {
      if (prev[path]) { const { [path]: _, ...rest } = prev; return rest; }
      const bom = annotateSubBomForContext(resolveSubBomInContext(key, path, ctx), ctx);
      return { ...prev, [path]: bom };
    });
  }, []);

  // 展开行商品资料：按字段配置的显隐/顺序输出，显示值由商品列表最新资料回填
  const renderExpandedBomProductFields = (item: any, products: any[]) => {
    const fields = resolveExpandedBomProductFields(item, products, {
      order: bomExpandFieldOrder,
      hidden: bomExpandFieldHidden,
    }).filter(field => field.value);
    if (fields.length === 0) return <span style={{ color: '#bfbfbf' }}>—</span>;
    return fields.map(field => (
      <span
        key={field.key}
        title={field.value}
        style={{
          minWidth: 0,
          maxWidth: 260,
          color: '#262626',
          fontWeight: 500,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {field.value}
      </span>
    ));
  };

  // 字段配置弹窗共用的“展开内容显示字段”控制区
  const renderBomExpandedFieldControls = () => (
    <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid #e8e8e8' }}>
      <Text strong style={{ fontSize: 13, display: 'block', marginBottom: 4 }}>展开内容显示字段</Text>
      <Text type="secondary" style={{ fontSize: 12, marginBottom: 8, display: 'block' }}>
        控制 BOM 表格点击“展开”后显示的商品资料，显示内容按商品列表中的最新信息回填；工序展开仍显示工序名称和工序编号。
      </Text>
      {bomExpandFieldOrder.map((key, idx) => {
        const field = EXPANDED_BOM_PRODUCT_FIELDS.find(item => item.key === key);
        if (!field) return null;
        const isVisible = !bomExpandFieldHidden.has(key);
        return (
          <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid #f0f0f0' }}>
            <Checkbox
              checked={isVisible}
              onChange={e => {
                const nextHidden = new Set(bomExpandFieldHidden);
                if (e.target.checked) nextHidden.delete(key); else nextHidden.add(key);
                setBomExpandFieldHidden(nextHidden);
              }}
            >
              <span style={{ fontSize: 13 }}>{field.label}</span>
            </Checkbox>
            <div style={{ display: 'flex', gap: 2 }}>
              <Button size="small" type="text" disabled={idx === 0} icon={<span style={{ fontSize: 12 }}>↑</span>}
                onClick={() => {
                  const nextOrder = [...bomExpandFieldOrder];
                  [nextOrder[idx - 1], nextOrder[idx]] = [nextOrder[idx], nextOrder[idx - 1]];
                  setBomExpandFieldOrder(nextOrder);
                }} />
              <Button size="small" type="text" disabled={idx === bomExpandFieldOrder.length - 1} icon={<span style={{ fontSize: 12 }}>↓</span>}
                onClick={() => {
                  const nextOrder = [...bomExpandFieldOrder];
                  [nextOrder[idx], nextOrder[idx + 1]] = [nextOrder[idx + 1], nextOrder[idx]];
                  setBomExpandFieldOrder(nextOrder);
                }} />
            </div>
          </div>
        );
      })}
    </div>
  );

  // 递归渲染展开的子BOM明细（半成品可继续嵌套展开，每层向右缩进48px至父行名称列位置以区分层级）
  const renderBatchExpandedItems = (
    sub: any,
    depth: number,
    onDelete?: (category: string, itemKey: string, parentPath: string) => void,
    ctx?: ScopedBomEditContext | null,
    basePath = '',
  ): any => {
    const allItems: { item: any; category: string }[] = [
      ...(sub.semiProducts || []).map((i: any) => ({ item: i, category: '半成品' })),
      ...(sub.rawMaterials || []).map((i: any) => ({ item: i, category: '原材料' })),
      ...sortProcs(sub.processes || []).map((i: any) => ({ item: i, category: '工序' })),
    ];
    if (allItems.length === 0) return <div style={{ padding: '8px 0', color: '#999', fontSize: 12 }}>暂无子BOM明细，点击"添加BOM"开始添加</div>;
    let products: any[] = [];
    try { products = readProductListSync(getDataOwner()); } catch { /* ignore */ }
    const contextLayers = loadLayersForEditContext(ctx || null);
    return (
      <div style={{ padding: depth === 0 ? '4px 0' : 0, marginLeft: depth === 0 ? 0 : depth * 48 }}>
        {allItems.map(({ item, category }, idx) => (
          (() => {
            const itemPath = category === '半成品'
              ? appendBomPath(basePath, 'semi', item.key)
              : category === '原材料'
                ? appendBomPath(basePath, 'raw', item.key)
                : '';
            const nestedKey = itemPath || item.key;
            return (
          <div key={itemPath || item.key || idx}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '3px 12px', fontSize: 12, borderLeft: '3px solid #e6f7ff', marginLeft: 8 }}>
              {category === '半成品' ? (
                <Button size="small" type="link" icon={batchNestedExpanded[nestedKey] ? <MinusSquareOutlined /> : <PlusSquareOutlined />} style={{ padding: '0 4px', minWidth: 'auto' }} onClick={() => handleToggleBatchNestedExpand(item.key, itemPath, ctx || null)} />
              ) : <span style={{ width: 24, flexShrink: 0 }} />}
              <Tag color={category === '半成品' ? 'blue' : category === '原材料' ? 'green' : 'orange'} style={{ margin: 0, fontSize: 11 }}>{category}</Tag>
              {category === '工序' ? (() => {
                const label = formatExpandedBomItem(item, products, category);
                return <><span style={{ fontWeight: 500 }}>{label.primary}</span><span style={{ color: '#888' }}>{label.code}</span></>;
              })() : renderExpandedBomProductFields(item, products)}
              {item.level && <Tag color="cyan" style={{ margin: 0, fontSize: 10 }}>L{item.level}</Tag>}
              {(() => {
                const effectivePrice = category === '半成品'
                  ? getSemiEffectivePrice(item, new Set(), itemPath, contextLayers)
                  : category === '原材料'
                    ? calcRawEffectivePrice(item, contextLayers, itemPath)
                    : (Number(item.price) || 0);
                return (
                  <>
                    <span style={{ color: '#666' }}>¥{effectivePrice.toFixed(2)} × {Number(item.qty) || 1}</span>
                    <span style={{ color: '#389e0d', fontWeight: 500 }}>= ¥{(effectivePrice * (Number(item.qty) || 1)).toFixed(2)}</span>
                  </>
                );
              })()}
              {onDelete && !item._bomReadOnly && <Button size="small" type="link" danger icon={<DeleteOutlined />} style={{ marginLeft: 'auto' }} onClick={() => onDelete(category, item.key, basePath)}>删除</Button>}
            </div>
            {category === '半成品' && batchNestedExpanded[nestedKey] && renderBatchExpandedItems(batchNestedExpanded[nestedKey], depth + 1, onDelete, ctx, itemPath)}
          </div>
            );
          })()
        ))}
      </div>
    );
  };

  // 切换展开/收起子BOM明细（右侧面板）
  const handleToggleExpand = useCallback((
    keyOrRecord: string | any,
    ctx?: ScopedBomEditContext | null,
    path?: string,
  ) => {
    const record = typeof keyOrRecord === 'string' ? { key: keyOrRecord } : (keyOrRecord || {});
    const productKey = String(record.key || '');
    const cacheKey = String(record._bomRowKey || productKey);
    setBatchExpandedBom(prev => {
      if (prev[cacheKey]) {
        const { [cacheKey]: _, ...rest } = prev;
        return rest;
      }
      const activeCtx = ctx || selectedEditContext;
      const targetPath = path || record._bomPath || appendBomPath('', subBomPathCategory(record), productKey);
      // 加载当前上下文的生效子BOM（半成品默认子BOM + 公共/颜色/规格路径补充）
      const bom = annotateSubBomForContext(resolveSubBomInContext(productKey, targetPath, activeCtx || null), activeCtx || null);
      return { ...prev, [cacheKey]: bom };
    });
  }, [selectedEditContext]);

  // 货号/颜色总览右侧：选中规格的生效 BOM 明细（展示完整上下文，编辑只写当前总览对应的公共或颜色层）
  const renderGroupBomDetailPanel = () => {
    if (!selectedProduct?._isGroup) return null;
    const variants: any[] = selectedProduct.variants || [];
    const variant = variants.find(v => v.key === groupBomVariantKey) || variants[0];
    if (!variant) return null;
    const fullCtx = contextForFinishedProduct(variant);
    const fullLayers = loadLayersForEditContext(fullCtx);
    const products = (() => { try { return readProductListSync(getDataOwner()); } catch { return []; } })();
    const bom = bomMap[variant.key] || loadEffectiveProductBom(variant);
    const editCtx = batchEditContextNow;
    const editableInCurrentScope = (item: any, category: '半成品' | '原材料' | '工序'): boolean => {
      if (!editCtx) return false;
      const scopes: string[] = Array.isArray(item?._bomSourceScopes) ? item._bomSourceScopes : [];
      if (category === '工序') return scopes.includes(editCtx.scope);
      if (editCtx.scope === 'common') return scopes.includes('common');
      if (editCtx.scope === 'color') return scopes.includes('common') || scopes.includes('color');
      return false;
    };
    const renderRowPrice = (item: any, category: '半成品' | '原材料' | '工序', path: string) => {
      if (category === '半成品') return getSemiEffectivePrice(item, new Set(), path, fullLayers);
      if (category === '原材料') return calcRawEffectivePrice(item, fullLayers, path);
      return Number(item.price) || 0;
    };
    const totalOf = (items: any[], category: '半成品' | '原材料' | '工序', basePath: string) => (items || []).reduce((sum, item) => {
      const itemPath = category === '半成品'
        ? appendBomPath(basePath, 'semi', item.key)
        : category === '原材料'
          ? appendBomPath(basePath, 'raw', item.key)
          : '';
      return sum + renderRowPrice(item, category, itemPath) * (Number(item.qty) || 1);
    }, 0);
    const renderRows = (items: any[], category: '半成品' | '原材料' | '工序', basePath: string, depth = 0, canEditBranch = true): React.ReactNode => (
      (items || []).map((item: any, index: number) => {
        const canExpand = category !== '工序' && !!item.key;
        const itemPath = category === '半成品'
          ? appendBomPath(basePath, 'semi', item.key)
          : category === '原材料'
            ? appendBomPath(basePath, 'raw', item.key)
            : '';
        const sub = canExpand ? resolveSubBomInContext(item.key, itemPath, fullCtx) : emptyBom();
        const hasChildren = sub.semiProducts.length + sub.rawMaterials.length + sub.processes.length > 0;
        const expanded = !!itemPath && !!groupBomExpanded[itemPath];
        const label = formatExpandedBomItem(item, products, category);
        const displayName = category === '工序'
          ? (label.primary || item.name || '—')
          : [label.primary, label.code].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(' / ');
        const price = renderRowPrice(item, category, itemPath);
        const qty = Number(item.qty) || 1;
        const rowEditable = canEditBranch && editableInCurrentScope(item, category);
        const showDetailField = (key: string) => !bomDetailFieldHidden.has(key);
        const productFields = category === '工序' ? [] : resolveExpandedBomProductFields(item, products);
        const productFieldMap: Record<string, string> = Object.fromEntries(productFields.map(field => [field.key, field.value]));
        const product = findProductForBomRow(products, item);
        const extraFieldValue = (key: string): string => {
          if (key === 'supplierName') return String(product?.supplierName || product?.supplier || item?.supplierName || item?.supplier || '');
          if (key === 'level') return item?.level !== undefined && item?.level !== null && item?.level !== '' ? String(item.level) : '';
          return productFieldMap[key] || '';
        };
        const extraFieldLabel: Record<string, string> = {
          styleCode: '款式编码', shortName: '商品简称', productCode: '商品编码',
          color: '颜色', spec: '规格', supplierName: '供应商', level: '层级',
        };
        const visibleExtraFields = bomDetailFieldOrder
          .filter(key => Object.prototype.hasOwnProperty.call(extraFieldLabel, key) && showDetailField(key))
          .map(key => ({ key, label: extraFieldLabel[key], value: extraFieldValue(key) }))
          .filter(field => !!field.value);
        const unitValue = String(productFieldMap.unit || item?.unit || '').trim();
        const showPrice = showDetailField('price');
        const showQty = showDetailField('qty');
        const showSubtotal = showDetailField('subtotal');
        const hasCostSummary = showPrice || showQty || showSubtotal;
        const costText = (() => {
          if (showPrice && showQty && showSubtotal) {
            return `¥${price.toFixed(2)} × ${Number(qty.toFixed(5))} = ¥${(price * qty).toFixed(2)}`;
          }
          const parts: string[] = [];
          if (showPrice) parts.push(`¥${price.toFixed(2)}`);
          if (showQty) parts.push(showPrice ? `× ${Number(qty.toFixed(5))}` : `${Number(qty.toFixed(5))}`);
          if (showSubtotal) parts.push(parts.length ? `= ¥${(price * qty).toFixed(2)}` : `¥${(price * qty).toFixed(2)}`);
          return parts.join(' ');
        })();
        return (
          <div key={itemPath || `${category}-${item.key || index}-${depth}`}>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
              padding: depth === 0 ? '5px 0' : '3px 0', fontSize: depth === 0 ? 12 : 11,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, paddingLeft: depth * 16 }}>
                {canExpand ? (
                  <span
                    onClick={() => {
                      if (!hasChildren) return;
                      setGroupBomExpanded(prev => ({ ...prev, [itemPath]: !prev[itemPath] }));
                    }}
                    style={{ width: 12, flexShrink: 0, cursor: hasChildren ? 'pointer' : 'default', color: hasChildren ? '#1677ff' : '#bfbfbf', fontSize: 10 }}
                  >
                    {hasChildren ? (expanded ? <DownOutlined /> : <RightOutlined />) : '·'}
                  </span>
                ) : <span style={{ width: 12, flexShrink: 0 }} />}
                {showDetailField('displayName') && (
                  <span style={{ fontWeight: depth === 0 ? 500 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={displayName}>
                    {displayName}{showDetailField('unit') && unitValue ? ` (${unitValue})` : ''}
                  </span>
                )}
                {!showDetailField('displayName') && showDetailField('unit') && unitValue && (
                  <span style={{ color: '#8c8c8c', fontSize: 11, whiteSpace: 'nowrap' }}>{unitValue}</span>
                )}
                {visibleExtraFields.map(field => (
                  <span key={field.key} style={{ color: '#8c8c8c', fontSize: 11, whiteSpace: 'nowrap' }} title={`${field.label}：${field.value}`}>
                    {field.value}
                  </span>
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {hasCostSummary && costText && (
                  <span style={{ color: depth === 0 ? '#595959' : '#8c8c8c', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                    {costText}
                  </span>
                )}
                {editCtx && rowEditable && (
                  <Button
                    type="link" size="small" icon={<EditOutlined />}
                    style={{ padding: '0 2px', height: 22, fontSize: 11 }}
                    onClick={e => {
                      e.stopPropagation();
                      if (category === '工序') openCurrentGroupLayerEditor('proc');
                      else void handleOpenSubBomEditor(item, editCtx, itemPath);
                    }}
                  >
                    编辑BOM
                  </Button>
                )}
                {editCtx && !rowEditable && (
                  <Tooltip title={`该行来自更具体的专属层，请在对应的颜色或规格页面修改；当前页面只能修改${editCtx.label}`}>
                    <Button type="link" size="small" icon={<EditOutlined />} disabled style={{ padding: '0 2px', height: 22, fontSize: 11 }}>
                      编辑BOM
                    </Button>
                  </Tooltip>
                )}
              </div>
            </div>
            {expanded && hasChildren && (
              <div style={{ marginLeft: 14 + depth * 16, borderLeft: '2px solid rgba(0,0,0,0.08)', paddingLeft: 8 }}>
                {renderRows(sub.semiProducts, '半成品', itemPath, depth + 1, rowEditable)}
                {renderRows(sub.rawMaterials, '原材料', itemPath, depth + 1, rowEditable)}
                {renderRows(sortProcs(sub.processes), '工序', itemPath, depth + 1, rowEditable)}
              </div>
            )}
          </div>
        );
      })
    );
    const renderGroup = (
      title: string,
      items: any[],
      category: '半成品' | '原材料' | '工序',
      color: string,
      background: string,
    ) => {
      if (!items || items.length === 0) return null;
      const groupTotal = totalOf(items, category, '');
      return (
        <div style={{ marginBottom: 12, borderLeft: `3px solid ${color}`, background, borderRadius: 4, padding: '8px 12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
            <Text strong style={{ fontSize: 12, color }}>{title} ({items.length}项)</Text>
            <Tag color={editCtx?.scope === 'common' ? 'blue' : 'cyan'} style={{ margin: 0, fontSize: 10 }}>
              仅编辑{editCtx?.label || '当前层'}
            </Tag>
          </div>
          {renderRows(items, category, '', 0)}
          {!bomDetailFieldHidden.has('groupTotal') && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4, paddingTop: 4, borderTop: '1px dashed rgba(0,0,0,0.12)', fontSize: 12 }}>
              <Text strong style={{ fontSize: 12, color }}>汇总金额</Text>
              <Text strong style={{ fontSize: 12, color }}>¥{groupTotal.toFixed(2)}</Text>
            </div>
          )}
        </div>
      );
    };
    const grandTotal = totalOf(bom.semiProducts || [], '半成品', '')
      + totalOf(bom.rawMaterials || [], '原材料', '')
      + totalOf(bom.processes || [], '工序', '');
    return (
      <Card
        size="small"
        style={{ flex: '1 1 0', minWidth: 0, height: '100%' }}
        bodyStyle={{ padding: 12, overflowY: 'auto' }}
        title={(
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Space size={6}>
              <span style={{ color: '#722ed1' }}><BuildOutlined style={{ marginRight: 6 }} />物料明细</span>
              <Tooltip title="设置物料明细窗口显示的字段">
                <Button
                  type="link" size="small" icon={<SettingOutlined />}
                  style={{ padding: 0, height: 22, fontSize: 12 }}
                  onClick={() => setBomDetailFieldCfgVisible(true)}
                >
                  字段
                </Button>
              </Tooltip>
            </Space>
            <Space size={4}>
              <Tag color="purple" style={{ margin: 0 }}>{[variant.color, variant.spec].filter(Boolean).join(' / ') || variant.productCode}</Tag>
              {editCtx && <Tag color={editCtx.scope === 'common' ? 'blue' : 'cyan'} style={{ margin: 0 }}>当前只改{editCtx.label}</Tag>}
            </Space>
          </div>
        )}
      >
        {renderGroup('半成品', bom.semiProducts || [], '半成品', '#1677ff', '#f0f5ff')}
        {renderGroup('原材料', bom.rawMaterials || [], '原材料', '#52c41a', '#f6ffed')}
        {renderGroup('工艺路线', sortProcs(bom.processes || []), '工序', '#faad14', '#fffbe6')}
        {grandTotal === 0 && (bom.semiProducts?.length || 0) + (bom.rawMaterials?.length || 0) + (bom.processes?.length || 0) === 0 && (
          <Empty description="该规格暂无 BOM 明细" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        )}
        {!bomDetailFieldHidden.has('grandTotal') && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 6 }}>
            <Text strong>总成本</Text>
            <Text strong style={{ color: '#722ed1', fontSize: 16 }}>¥{grandTotal.toFixed(2)}</Text>
          </div>
        )}
      </Card>
    );
  };

  // 子BOM编辑弹窗成本合计（按层计算）
  const calcSubBomLevelCost = (lv: any) => {
    const liveOverride = normalizeBom({ semiProducts: lv.semi || [], rawMaterials: lv.raw || [], processes: lv.proc || [] });
    const layers = loadLayersForEditContext(lv.ctx).map(layer => (
      layer.scope === lv.ctx.scope
        ? { ...layer, bom: updateBomOverride(layer.bom, lv.path, () => liveOverride) }
        : layer
    ));
    if (subBomPathCategory(lv.target) === 'raw') {
      return calcRawEffectivePrice({ ...lv.target, price: Number(lv.target.price) || 0 }, layers, lv.path);
    }
    return getSemiEffectivePrice(lv.target, new Set(), lv.path, layers);
  };

  // 打开半成品编辑弹窗（复用新增半成品弹窗）：回显简称/款式编码/商品编码/层级/单位/成本价 + 图片 + 物料清单
  const openSemiEditForm = useCallback(async (rec: any) => {
    setSemiEditKey(rec.key);
    setNewSemiName(productStoredShortName(rec));
    setNewSemiStyleCode(rec.styleCode || '');
    setNewSemiCode(rec.productCode || '');
    setNewSemiLevel(rec.level !== undefined && rec.level !== '' ? String(rec.level) : '1');
    setNewSemiUnit(rec.unit || '件');
    setNewSemiSupplier(rec.supplierName || rec.supplier || '');
    setNewSemiPrice(Number(rec.costPrice ?? rec.suggestedPrice) || undefined);
    setNewSemiImage('');
    imgDB.get(rec.key).then(v => { if (v) setNewSemiImage(v); else { const url = loadImageUrlMap(getDataOwner())[rec.key]; if (url) setNewSemiImage(absoluteImageUrl(url)); } });
    let items: any[] = [];
    try { await reconcileServerFirst(getBomKey(rec.key)); } catch { /* 失败回落本地缓存 */ }
    try {
      const bom = JSON.parse(readBomRaw(rec.key) || 'null');
      if (bom) {
        items = [
          ...(bom.semiProducts || []).map((i: any) => ({ ...i, type: 'semi' })),
          ...(bom.rawMaterials || []).map((i: any) => ({ ...i, type: 'raw' })),
          ...(bom.processes || []).map((i: any) => ({ ...i, type: 'process' })),
        ];
      }
    } catch { /* ignore */ }
    setNewSemiBomItems(items);
    setNewSemiVisible(true);
  }, []);

  // 复制并创建：复制勾选的半成品生成新半成品（含图片与物料清单），随后打开首个副本的编辑弹窗
  const handleCopyCreateSemi = useCallback(async () => {
    const sources = bomSelectData.filter(i => bomSelectKeys.includes(i.key));
    if (sources.length === 0) { message.warning('请先勾选要复制的半成品'); return; }
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    let productList: any[] = [];
    try { productList = JSON.parse(readDatasetRaw(plKey) || '[]'); } catch { /* ignore */ }
    const codes = new Set([...productList.map((p: any) => String(p.productCode || '').trim()), ...bomSelectData.map((p: any) => String(p.productCode || '').trim())].filter(Boolean));
    const now = new Date();
    const newRecords: any[] = [];
    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      let code = ''; let tries = 0;
      do { code = `SEMI-${String(Math.floor(100000 + Math.random() * 900000))}`; tries++; } while (codes.has(code) && tries < 100);
      if (codes.has(code)) { message.error('无法生成唯一编码，请重试'); return; }
      codes.add(code);
      const newKey = `semi-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`;
      const baseName = productStoredShortName(src) || src.code || src.productCode || '半成品';
      const rec: any = {
        ...src,
        key: newKey,
        productCode: code,
        shortName: `${baseName}-副本`,
        name: src.name ? `${baseName}-副本` : src.name,
        createdAt: now.toISOString().slice(0, 10),
        updatedAt: now.toISOString().slice(0, 10),
      };
      newRecords.push(rec);
      productList = [rec, ...productList];
      // 复制物料清单（子BOM）
      try {
        const storedBom = readBomRaw(src.key);
        if (storedBom) persistBomJson(newKey, storedBom);
      } catch { /* ignore */ }
      // 复制图片（IndexedDB + 缓存 + 云端绑定）
      try {
        const img = await imgDB.get(src.key);
        if (img) { await imgDB.set(newKey, img); setProdImgCache(prev => ({ ...prev, [newKey]: img })); }
        // 云端绑定同样复制，保证新货号在其他电脑上也能看到图片
        const owner = getDataOwner();
        const urlMap = loadImageUrlMap(owner);
        const copiedEntries: Record<string, string> = {};
        for (const { suffix } of SIX_VIEWS) {
          const oldKey = `${src.key}${suffix}`;
          if (urlMap[oldKey]) copiedEntries[`${newKey}${suffix}`] = urlMap[oldKey];
        }
        bindImageUrls(owner, copiedEntries);
      } catch { /* ignore */ }
    }
    const mergedJson = JSON.stringify(productList);
    persistProductListJson(owner, mergedJson);
    setBomSelectData(prev => [...newRecords, ...prev]);
    setBomSelectKeys(prev => [...prev, ...newRecords.map(r => r.key)]);
    message.success(`已复制创建 ${newRecords.length} 个新半成品，已打开编辑窗口，修改不同处后点“保存修改”`);
    openSemiEditForm(newRecords[0]);
  }, [bomSelectData, bomSelectKeys, openSemiEditForm]);

  // 新增半成品确认
  const handleConfirmNewSemi = useCallback(async () => {
    if (!newSemiName.trim()) { message.warning('请输入名称'); return; }
    if (!newSemiStyleCode.trim()) { message.warning('请输入款式编码'); return; }
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    // 编辑模式（复制并创建/行内编辑）：覆盖保存已有半成品，不新建记录
    if (semiEditKey) {
      const editKey = semiEditKey;
      const editCode = newSemiCode.trim();
      if (!editCode) { message.warning('请输入商品编码'); return; }
      try {
        const existing0: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
        if ([...existing0, ...bomSelectData].some((p: any) => p.key !== editKey && String(p.productCode || '').trim() === editCode)) {
          message.error(`编码 ${editCode} 已存在，请重新生成`);
          return;
        }
        const updates: any = {
          productCode: editCode,
          shortName: newSemiName.trim(),
          styleCode: newSemiStyleCode.trim(),
          unit: newSemiUnit.trim() || '件',
          level: newSemiLevel.trim() || '1',
          costPrice: Number(newSemiPrice) || 0,
          supplierName: newSemiSupplier.trim(),
          supplier: newSemiSupplier.trim(),
          updatedAt: new Date().toISOString().slice(0, 10),
        };
        const merged0 = existing0.map((p: any) => p.key === editKey ? { ...p, ...updates } : p);
        const json0 = JSON.stringify(merged0);
        persistProductListJson(owner, json0);
        // 物料清单覆盖保存（清空则删除子BOM）
        if (newSemiBomItems.length > 0) {
          const bom = { semiProducts: [] as any[], rawMaterials: [] as any[], processes: [] as any[] };
          newSemiBomItems.forEach((it: any) => {
            const item = { key: it.key, name: it.name, code: it.code || '', level: it.level || '', unit: it.unit || '', supplierName: it.supplierName || it.supplier || '', price: Number(it.price) || 0, qty: it.qty || 1 };
            if (it.type === 'semi') bom.semiProducts.push(item);
            else if (it.type === 'raw') bom.rawMaterials.push(item);
            else bom.processes.push(item);
          });
          persistBomJson(editKey, JSON.stringify(bom));
        } else {
          persistBomJson(editKey, EMPTY_BOM_JSON);
        }
        // 图片：有则保存（同时上传图片空间），清除则删除
        if (newSemiImage) {
          await imgDB.set(editKey, newSemiImage);
          setProdImgCache(prev => ({ ...prev, [editKey]: newSemiImage }));
          await uploadImageToCloud([editKey], newSemiImage, { recordName: newSemiName.trim(), field: 'semiImage' });
        } else {
          await imgDB.remove(editKey);
          unbindImageUrl(getDataOwner(), editKey);
          setProdImgCache(prev => { const n = { ...prev }; delete n[editKey]; return n; });
        }
        setBomSelectData(prev => prev.map(p => p.key === editKey ? { ...p, ...updates } : p));
        // 同步已加入BOM列表中的名称/编码/价格
        setBomSemiProducts(prev => prev.map(p => p.key === editKey ? { ...p, name: newSemiName.trim(), shortName: newSemiName.trim(), code: editCode, unit: newSemiUnit.trim() || '件', price: Number(newSemiPrice) || p.price } : p));
        setSemiEditKey(null);
        setNewSemiVisible(false);
        setNewSemiName(''); setNewSemiCode(''); setNewSemiPrice(undefined); setNewSemiUnit('件'); setNewSemiMoldNumber('');
        setNewSemiStyleCode(''); setNewSemiLevel('1'); setNewSemiBomItems([]); setNewSemiImage(''); setNewSemiSupplier('');
        message.success(`半成品「${newSemiName.trim()}」修改已保存`);
      } catch { message.error('保存失败'); }
      return;
    }
    try {
      // 写入前重新读取 localStorage，确保拿到最新数据（避免 pullAllDatasets 等异步操作覆盖）
      const existing: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
      if (!newSemiCode.trim()) { message.warning('请输入商品编码'); return; }
      const code = newSemiCode.trim();
      // 去重检查：同时检查 localStorage 和 bomSelectData 中已有编码
      const allItems = [...existing, ...bomSelectData];
      if (allItems.some((p: any) => String(p.productCode || '').trim() === code)) {
        message.error(`编码 ${code} 已存在，请重新生成`);
        return;
      }
      // 使用更唯一的 key：结合时间戳和随机数，避免快速连续创建时 key 重复
      const uniqueKey = `semi-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const record = {
        key: uniqueKey,
        productCode: code,
        name: '',
        shortName: newSemiName.trim(),
        styleCode: newSemiStyleCode.trim(),
        color: '',
        spec: '',
        supplier: newSemiSupplier.trim(),
        supplierName: newSemiSupplier.trim(),
        barcode: '',
        moldNumber: newSemiMoldNumber.trim(),
        suggestedPrice: 0,
        costPrice: Number(newSemiPrice) || 0,
        actualStock: 0,
        productType: '半成品',
        unit: newSemiUnit.trim() || '件',
        level: (() => { const _al = subBomEditorStack.length > 0 ? String((Number(subBomEditorStack[subBomEditorStack.length - 1].target?.level) || subBomEditorStack.length) + 1) : (batchSubBomTarget ? String((Number(batchSubBomTarget.level) || 1) + 1) : '1'); return newSemiLevel.trim() || _al; })(),
        status: '在售',
        suggestedRetailPrice: 0,
        productTags: '',
        createdAt: new Date().toISOString().slice(0, 10),
        updatedAt: new Date().toISOString().slice(0, 10),
      };
      // 合并时去重：确保新记录不会替换已有同 key 的记录
      const merged = [record, ...existing.filter((e: any) => e.key !== uniqueKey && e.productCode !== code)];
      const mergedJson = JSON.stringify(merged);
      // 写入 localStorage 并检查结果
      persistProductListJson(owner, mergedJson);
      // 保存图片到 IndexedDB（key 与产品 key 一致，BOM 表格图片列可读取），同时上传图片空间
      if (newSemiImage) {
        await imgDB.set(uniqueKey, newSemiImage);
        setProdImgCache(prev => ({ ...prev, [uniqueKey]: newSemiImage }));
        await uploadImageToCloud([uniqueKey], newSemiImage, { recordName: newSemiName.trim(), field: 'semiImage' });
      }
      if (newSemiBomItems.length > 0) {
        const bom = { semiProducts: [] as any[], rawMaterials: [] as any[], processes: [] as any[] };
        newSemiBomItems.forEach((it: any) => {
          const item = { key: it.key, name: it.name, code: it.code || '', level: it.level || '', unit: it.unit || '', supplierName: it.supplierName || it.supplier || '', price: Number(it.price) || 0, qty: it.qty || 1 };
          if (it.type === 'semi') bom.semiProducts.push(item);
          else if (it.type === 'raw') bom.rawMaterials.push(item);
          else bom.processes.push(item);
        });
        persistBomJson(record.key, JSON.stringify(bom));
      }
      // 添加到当前列表并自动选中，同时刷新 bomSelectData 确保切换类型后不丢失
      setBomSelectData(prev => {
        // 去重：确保不会重复添加
        if (prev.some((p: any) => p.key === record.key)) return prev;
        return [record, ...prev];
      });
      setBomSelectKeys(prev => prev.includes(record.key) ? prev : [...prev, record.key]);
      // 非子BOM模式下，直接添加到批量BOM的半成品列表（自动计算BOM层级）
      if (!batchSubBomTarget) {
        const _newBomLevel = subBomEditorStack.length > 0 ? String((Number(subBomEditorStack[subBomEditorStack.length - 1].target?.level) || subBomEditorStack.length) + 1) : '1';
      const bomItem = { key: record.key, name: [productStoredShortName(record), record.color, record.spec].filter(Boolean).join('-'), shortName: productStoredShortName(record), styleCode: record.styleCode || '', code: record.productCode || '', level: _newBomLevel, unit: record.unit || '', price: Number(record.costPrice) || 0, qty: 1 };
        setBomSemiProducts(prev => prev.some(p => p.key === bomItem.key) ? prev : [...prev, bomItem]);
      }
      setNewSemiVisible(false);
      setNewSemiName(''); setNewSemiCode(''); setNewSemiPrice(undefined); setNewSemiUnit('件'); setNewSemiMoldNumber('');
      setNewSemiStyleCode(''); setNewSemiLevel('1'); setNewSemiBomItems([]); setNewSemiImage(''); setNewSemiSupplier('');
      message.success(`半成品「${newSemiName.trim()}」已创建并选中`);
    } catch { message.error('创建失败'); }
  }, [newSemiName, newSemiCode, newSemiUnit, newSemiPrice, newSemiStyleCode, newSemiLevel, newSemiBomItems, bomSelectData, batchSubBomTarget, newSemiImage, subBomEditorStack, semiEditKey, newSemiMoldNumber, newSemiSupplier]);

  // 随机生成半成品编码（确保不与全部商品及当前选择列表中已有编码重复）
  const generateRandomSemiCode = useCallback(() => {
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    const existing: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
    // 同时检查 bomSelectData 中已创建但可能尚未同步的记录
    const allItems = [...existing, ...bomSelectData];
    const existingCodes = new Set(allItems.map((p: any) => String(p.productCode || '').trim()).filter(Boolean));
    let code: string;
    let attempts = 0;
    do {
      code = `SEMI-${String(Math.floor(100000 + Math.random() * 900000))}`;
      attempts++;
    } while (existingCodes.has(code) && attempts < 100);
    if (existingCodes.has(code)) {
      message.error('无法生成唯一编码，请手动输入');
      return;
    }
    setNewSemiCode(code);
  }, [bomSelectData]);

  // 随机生成原材料编码（检查 localStorage 与 bomSelectData 防重复）
  const generateRandomRawCode = useCallback(() => {
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    const existing: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
    const allItems = [...existing, ...bomSelectData];
    const existingCodes = new Set(allItems.map((p: any) => String(p.productCode || '').trim()).filter(Boolean));
    let code: string;
    let attempts = 0;
    do {
      code = `RAW-${String(Math.floor(100000 + Math.random() * 900000))}`;
      attempts++;
    } while (existingCodes.has(code) && attempts < 100);
    if (existingCodes.has(code)) {
      message.error('无法生成唯一编码，请手动输入');
      return;
    }
    setNewRawCode(code);
  }, [bomSelectData]);

  // 随机生成款式编码
  const generateRandomRawStyleCode = useCallback(() => {
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    const existing: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
    const allItems = [...existing, ...bomSelectData];
    const existingCodes = new Set(allItems.map((p: any) => String(p.styleCode || '').trim()).filter(Boolean));
    let code: string;
    let attempts = 0;
    do {
      code = String(Math.floor(100000 + Math.random() * 900000));
      attempts++;
    } while (existingCodes.has(code) && attempts < 100);
    if (existingCodes.has(code)) {
      message.error('无法生成唯一款式编码，请手动输入');
      return;
    }
    setNewRawStyleCode(code);
  }, [bomSelectData]);

  // 新增原材料确认（采购价即成本价）
  const handleConfirmNewRaw = useCallback(async () => {
    if (!newRawName.trim()) { message.warning('请输入商品简称'); return; }
    if (!newRawStyleCode.trim()) { message.warning('请输入款式编码'); return; }
    if (!newRawSupplier.trim()) { message.warning('请输入供应商'); return; }
    if (!newRawUnit.trim()) { message.warning('请输入单位'); return; }
    if (newRawPrice === undefined || newRawPrice === null) { message.warning('请输入采购价'); return; }
    const owner = getDataOwner();
    const plKey = productListKey(owner);
    try {
      const existing: any[] = JSON.parse(readDatasetRaw(plKey) || '[]');
      const code = newRawCode.trim() || `RAW-${Date.now()}`;
      const allItems = [...existing, ...bomSelectData];
      if (allItems.some((p: any) => String(p.productCode || '').trim() === code)) {
        message.error(`编码 ${code} 已存在，请重新生成`);
        return;
      }
      const uniqueKey = `raw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const record = {
        key: uniqueKey,
        productCode: code,
        name: '',
        shortName: newRawName.trim(),
        styleCode: newRawStyleCode.trim(),
        color: newRawColor.trim(),
        spec: newRawSpec.trim(),
        supplier: newRawSupplier.trim(),
        supplierName: newRawSupplier.trim(),
        barcode: '',
        moldNumber: newRawMoldNumber.trim(),
        suggestedPrice: 0,
        costPrice: Number(newRawPrice) || 0,
        actualStock: 0,
        productType: '原材料',
        unit: newRawUnit.trim(),
        level: '1',
        status: '在售',
        suggestedRetailPrice: 0,
        productTags: '',
        createdAt: new Date().toISOString().slice(0, 10),
        updatedAt: new Date().toISOString().slice(0, 10),
      };
      const merged = [record, ...existing.filter((e: any) => e.key !== uniqueKey && e.productCode !== code)];
      const mergedJson = JSON.stringify(merged);
      persistProductListJson(owner, mergedJson);
      // 保存图片到 IndexedDB（key 与产品 key 一致，BOM 表格图片列可读取），同时上传图片空间
      if (newRawImage) {
        await imgDB.set(uniqueKey, newRawImage);
        setProdImgCache(prev => ({ ...prev, [uniqueKey]: newRawImage }));
        await uploadImageToCloud([uniqueKey], newRawImage, { recordName: newRawName.trim(), field: 'rawImage' });
      }
      setBomSelectData(prev => {
        if (prev.some((p: any) => p.key === record.key)) return prev;
        return [record, ...prev];
      });
      setBomSelectKeys(prev => prev.includes(record.key) ? prev : [...prev, record.key]);
      // 非子BOM/新半成品/子编辑模式下，直接添加到批量BOM的原材料列表
      if (!batchSubBomTarget && !newSemiBomMode && subBomEditorStack.length === 0) {
        const bomItem = { key: record.key, name: [record.shortName, record.color, record.spec].filter(Boolean).join('-'), shortName: record.shortName || '', styleCode: record.styleCode || '', code: record.productCode || '', level: record.level || '', unit: record.unit || '', price: Number(record.costPrice) || 0, qty: 1 };
        setBomRawMaterials(prev => prev.some(p => p.key === bomItem.key) ? prev : [...prev, bomItem]);
      }
      setNewRawVisible(false);
      setNewRawName(''); setNewRawStyleCode(''); setNewRawCode(''); setNewRawSupplier(''); setNewRawUnit(''); setNewRawPrice(undefined); setNewRawImage(''); setNewRawColor(''); setNewRawSpec(''); setNewRawMoldNumber('');
      message.success(`原材料「${newRawName.trim()}」已创建并选中`);
    } catch { message.error('创建失败'); }
  }, [newRawName, newRawStyleCode, newRawCode, newRawSupplier, newRawUnit, newRawPrice, bomSelectData, batchSubBomTarget, newSemiBomMode, subBomEditorStack, newRawImage, newRawColor, newRawSpec, newRawMoldNumber]);

  // 拍照弹窗：打开/关闭/拍摄
  const openBomCam = (target: 'raw' | 'semi') => { setBomCamTarget(target); setBomCamVisible(true); };
  const closeBomCam = useCallback(() => {
    setBomCamVisible(false);
    if (bomCamStreamRef.current) { bomCamStreamRef.current.getTracks().forEach(t => t.stop()); bomCamStreamRef.current = null; }
  }, []);
  useEffect(() => {
    if (!bomCamVisible) return;
    let cancelled = false;
    navigator.mediaDevices.getUserMedia({ video: true }).then(stream => {
      if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
      bomCamStreamRef.current = stream;
      if (bomCamVideoRef.current) bomCamVideoRef.current.srcObject = stream;
    }).catch(() => message.error('无法打开摄像头'));
    return () => { cancelled = true; };
  }, [bomCamVisible]);
  const captureBomCam = () => {
    const video = bomCamVideoRef.current;
    if (!video || !video.videoWidth) { message.warning('摄像头未就绪'); return; }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext('2d')?.drawImage(video, 0, 0);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    if (bomCamTarget === 'raw') setNewRawImage(dataUrl); else setNewSemiImage(dataUrl);
    closeBomCam();
    message.success('已拍照');
  };

  // 图片上传槽（点击上传 / Ctrl+V 粘贴 / 拍照）
  const renderBomImgUpload = (value: string, setValue: (v: string) => void, target: 'raw' | 'semi') => (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <div
        tabIndex={0}
        style={{ width: 84, height: 84, border: '1px dashed #d9d9d9', borderRadius: 4, background: '#fafafa', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', outline: 'none', overflow: 'hidden' }}
        onClick={() => {
          const input = document.createElement('input');
          input.type = 'file'; input.accept = 'image/*';
          input.onchange = (ev) => {
            const file = (ev.target as HTMLInputElement).files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = e => setValue(String(e.target?.result || ''));
            reader.readAsDataURL(file);
          };
          input.click();
        }}
        onPaste={(e) => {
          const items = e.clipboardData?.items;
          if (!items) return;
          for (const it of Array.from(items) as DataTransferItem[]) {
            if (it.type.startsWith('image/')) {
              const blob = it.getAsFile();
              if (!blob) continue;
              const reader = new FileReader();
              reader.onload = e => setValue(String(e.target?.result || ''));
              reader.readAsDataURL(blob);
              break;
            }
          }
        }}
      >
        {value ? <img src={absoluteImageUrl(value)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : (
          <div style={{ color: '#999', fontSize: 11, textAlign: 'center' }}><PlusOutlined style={{ fontSize: 16 }} /><div>点击/粘贴</div></div>
        )}
      </div>
      <Space direction="vertical" size={4}>
        <Button size="small" icon={<CameraOutlined />} onClick={() => openBomCam(target)}>拍照</Button>
        <Button size="small" icon={<CopyOutlined />} onClick={async () => {
          try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
              const type = item.types.find(t => t.startsWith('image/'));
              if (type) {
                const blob = await item.getType(type);
                const reader = new FileReader();
                reader.onload = e => setValue(String(e.target?.result || ''));
                reader.readAsDataURL(blob);
                message.success('已粘贴剪切板图片');
                return;
              }
            }
            message.warning('剪切板中没有图片');
          } catch {
            message.warning('无法读取剪切板，请点击图片框后按 Ctrl+V 粘贴');
          }
        }}>粘贴</Button>
        {value && <Button size="small" danger icon={<DeleteOutlined />} onClick={() => setValue('')}>清除</Button>}
      </Space>
    </div>
  );

  // BOM 表格图片单元格：缩略图 + 悬停放大 + 点击预览
  const BomImageCell = ({ k }: { k: string }) => {
    const [src, setSrc] = useState<string>(() => prodImgCache[k] || '');
    useEffect(() => {
      let cancelled = false;
      // 预览优先用云端 URL，避免把完整 Base64 常驻页面内存；断网时回落 IndexedDB。
      const url = loadImageUrlMap(getDataOwner())[k];
      if (url) {
        setSrc(absoluteImageUrl(url));
        return () => { cancelled = true; };
      }
      if (src) return () => { cancelled = true; };
      imgDB.get(k).then(v => {
        if (!cancelled && v) setSrc(v);
      });
      return () => { cancelled = true; };
    }, [k]);
    if (!src) return <span style={{ color: '#bbb' }}>—</span>;
    return (
      <Popover content={<img src={src} alt="" style={{ width: 220, maxHeight: 220, objectFit: 'contain' }} />} trigger="hover" placement="right">
        <img src={src} alt="" style={{ width: 32, height: 32, objectFit: 'cover', borderRadius: 4, cursor: 'zoom-in', display: 'block' }} onClick={() => setBomImgPreview(src)} />
      </Popover>
    );
  };

  // 负责人选项（与生产工序新增弹窗一致）
  const getProcPersonOptions = useCallback(() => {
    const options: { label: string; value: string }[] = [];
    const seen = new Set<string>();
    try {
      // 租户隔离：仅本租户成员账号（主账号 + 归属子账号）
      const users = loadTenantUsers();
      users.forEach((u: any) => {
        const name = u.contactPerson || u.companyName || u.username;
        if (name && !seen.has(name)) { seen.add(name); options.push({ label: name, value: name }); }
      });
    } catch { /* ignore */ }
    try {
      const accounts = JSON.parse(localStorage.getItem('accounts_' + getDataOwner()) || '[]');
      accounts.forEach((a: any) => {
        const name = a.displayName || a.person || a.username;
        if (name && !seen.has(name)) { seen.add(name); options.push({ label: name, value: name }); }
      });
    } catch { /* ignore */ }
    return options;
  }, []);

  // 随机生成工序编号
  const generateRandomProcId = useCallback(() => {
    const owner = getDataOwner();
    const procKey = `pageData_basic-data_prod-process_${owner}`;
    let existing: any[] = [];
    try { existing = JSON.parse(readDatasetRaw(procKey) || '[]'); } catch { existing = []; }
    const existingIds = new Set(existing.map((p: any) => String(p.id || '').trim()).filter(Boolean));
    let code: string;
    let attempts = 0;
    do {
      code = `GX${String(Math.floor(10000 + Math.random() * 90000))}`;
      attempts++;
    } while (existingIds.has(code) && attempts < 100);
    if (existingIds.has(code)) {
      message.error('无法生成唯一编号，请手动输入');
      return;
    }
    setNewProcId(code);
  }, []);

  // 新增工艺确认（写入生产工序数据源）
  const handleConfirmNewProc = useCallback(() => {
    if (!newProcId.trim()) { message.warning('请输入工序编号'); return; }
    if (!newProcName.trim()) { message.warning('请输入工序名称'); return; }
    if (newProcLaborPrice === undefined || newProcLaborPrice === null) { message.warning('请输入工价'); return; }
    if (newProcTimeQuota === undefined || newProcTimeQuota === null) { message.warning('请输入工时定额'); return; }
    const owner = getDataOwner();
    const procKey = `pageData_basic-data_prod-process_${owner}`;
    try {
      const existing: any[] = JSON.parse(readDatasetRaw(procKey) || '[]');
      if (existing.some((p: any) => String(p.id || '').trim() === newProcId.trim())) {
        message.error(`工序编号 ${newProcId.trim()} 已存在，请重新生成`);
        return;
      }
      const uniqueKey = `proc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const now = new Date();
      const record = {
        key: uniqueKey,
        id: newProcId.trim(),
        name: newProcName.trim(),
        type: newProcType || '',
        laborPrice: Number(newProcLaborPrice) || 0,
        price: Number(newProcLaborPrice) || 0, // BOM选择弹窗价格列读取 price
        timeQuota: Number(newProcTimeQuota) || 0,
        setupTime: Number(newProcSetupTime) || 0,
        equipment: newProcEquipment.trim(),
        status: newProcStatus || 'pending',
        person: newProcPerson || '',
        remark: newProcRemark.trim(),
        date: now.toLocaleDateString('zh-CN').replace(/\//g, '-'),
        creator: localStorage.getItem('username') || 'admin',
        createdAt: now.toISOString().slice(0, 10),
        updatedAt: now.toISOString().slice(0, 10),
      };
      const merged = [record, ...existing.filter((e: any) => e.key !== uniqueKey && e.id !== record.id)];
      const mergedJson = JSON.stringify(merged);
      persistDatasetJson(procKey, mergedJson);
      setBomSelectData(prev => {
        if (prev.some((p: any) => p.key === record.key)) return prev;
        return [record, ...prev];
      });
      setBomSelectKeys(prev => prev.includes(record.key) ? prev : [...prev, record.key]);
      setNewProcVisible(false);
      setNewProcId(''); setNewProcName(''); setNewProcType(undefined); setNewProcLaborPrice(undefined);
      setNewProcTimeQuota(undefined); setNewProcSetupTime(undefined); setNewProcEquipment('');
      setNewProcStatus(undefined); setNewProcPerson(undefined); setNewProcRemark('');
      message.success(`工序「${record.name}」已创建并选中`);
    } catch { message.error('创建失败'); }
  }, [newProcId, newProcName, newProcType, newProcLaborPrice, newProcTimeQuota, newProcSetupTime, newProcEquipment, newProcStatus, newProcPerson, newProcRemark]);

  // 货号/颜色组 BOM 保存：只写公共层或颜色专属层一次，不复制、不覆盖任何规格的既有专属 BOM。
  const handleBatchBomConfirm = useCallback(() => {
    if (!selectedProduct || !selectedProduct._isGroup) return;
    const owner = getDataOwner();
    const scope = resolveGroupBomScope(selectedProduct, owner);
    if (!scope) { message.warning('当前货号或颜色缺少有效范围，无法保存分层 BOM'); return; }
    const plKey = productListKey(owner);
    try {
      const stored = readDatasetRaw(plKey);
      const all = stored ? JSON.parse(stored) : [];
      const affected = all.filter((p: any) =>
        isScopedBomProduct(p)
        && bomStyleValue(p) === scope.styleCode
        && (scope.scope === 'common' || bomColorValue(p) === scope.color));
      if (affected.length === 0) { message.warning('没有找到受此次分层 BOM 影响的规格'); return; }

      const existingLayer = readBomLayer(scope.datasetKey);
      const layerBom = normalizeBom({
        semiProducts: bomSemiProducts,
        rawMaterials: bomRawMaterials,
        processes: bomProcesses,
        overrides: existingLayer.overrides,
      });
      persistBomLayerJson(scope.datasetKey, layerBom);

      const mergedBomMap: Record<string, any> = {};
      const affectedKeys = new Set(affected.map((p: any) => p.key));
      const updated = all.map((p: any) => {
        if (!affectedKeys.has(p.key)) return p;
        const effective = loadEffectiveProductBom(p);
        mergedBomMap[p.key] = effective;
        return { ...p, costPrice: calcProductBomCost(p, effective).toFixed(2) };
      });
      persistProductListJson(owner, JSON.stringify(updated));

      setBomMap(prev => ({ ...prev, ...mergedBomMap }));
      setFinishedProducts(prev => prev.map(p => {
        const merged = mergedBomMap[p.key];
        if (!merged) return p;
        return { ...p, costPrice: calcProductBomCost(p, merged).toFixed(2) };
      }));
      setBatchBomVisible(false);
      message.success(scope.scope === 'common'
        ? `公共 BOM 已保存，已重算 ${affected.length} 个规格的成本；颜色专属、规格专属项均未改动`
        : `「${scope.color}」颜色专属 BOM 已保存，已重算 ${affected.length} 个规格的成本；公共层和其他颜色未受影响`);
    } catch {
      message.error('分层 BOM 保存失败，请刷新页面后重试');
    }
  }, [selectedProduct, bomSemiProducts, bomRawMaterials, bomProcesses]);



  // 当前选中货号的所有图片（从 IndexedDB 缓存加载）
  const groupImages = useMemo(() => {
    if (!selectedProduct || !selectedProduct._isGroup) return [];
    return (selectedProduct.variants || []).map((v: any) => prodImgCache[v.key] || '');
  }, [selectedProduct, prodImgCache]);

  // 按颜色分组的图片映射（画廊用）
  const colorImageMap = useMemo(() => {
    if (!selectedProduct || !selectedProduct._isGroup) return [];
    const variants = selectedProduct.variants || [];
    const groups: Record<string, any[]> = {};
    variants.forEach((v: any) => {
      const c = bomColorValue(v) || '未分类';
      if (!groups[c]) groups[c] = [];
      groups[c].push(v);
    });
    return Object.entries(groups).map(([color, items]) => {
      let firstImg = '';
      let firstKey = '';
      for (const v of items) {
        const img = prodImgCache[v.key];
        if (img) { firstImg = img; firstKey = v.key; break; }
      }
      return { color, items, firstImg, firstKey };
    });
  }, [selectedProduct, prodImgCache]);

  // 从 IndexedDB 加载当前选中产品的所有图片到缓存；本机没有图片时用图片空间的云端地址补齐
  useEffect(() => {
    if (!selectedProduct) return;
    const variants = (selectedProduct.variants && selectedProduct.variants.length > 0)
      ? selectedProduct.variants
      : [selectedProduct];
    let cancelled = false;
    const load = async () => {
      const cache: Record<string, string> = {};
      // 换电脑后本机图片库为空，靠绑定表里的云端地址还原图片
      const urlMap = loadImageUrlMap(getDataOwner());
      const put = (k: string, local: string) => {
        if (urlMap[k]) cache[k] = absoluteImageUrl(urlMap[k]);
        else if (local) cache[k] = local;
      };
      for (const v of variants) {
        // 正面图
        const img = await imgDB.get(v.key);
        if (cancelled) return;
        put(v.key, img);
        // 六面图后缀
        for (const { suffix } of SIX_VIEWS) {
          if (suffix === '') continue;
          const viewImg = await imgDB.get(`${v.key}${suffix}`);
          if (cancelled) return;
          put(`${v.key}${suffix}`, viewImg);
        }
      }
      // 合并而非覆盖：BOM 表格还会用到其他货品的图片缓存
      if (!cancelled) setProdImgCache(prev => ({ ...prev, ...cache }));
    };
    load();
    return () => { cancelled = true; };
  }, [selectedProduct, variantImgUploadRefresh]);

  // 首次进入本品研发页时，把历史完整 Base64 缓存原地替换成小缩略图，释放 localStorage。
  useEffect(() => {
    if (legacyImgCompactRef.current) return;
    legacyImgCompactRef.current = true;
    const timer = setTimeout(() => {
      void compactLegacyProductImageCache(getDataOwner());
    }, 1200);
    return () => clearTimeout(timer);
  }, []);

  // 成本统计
  // 获取半成品的有效成本价（优先从子BOM动态计算，确保编辑子BOM后价格实时更新）
  function getSemiEffectivePrice(
    r: any,
    visited: Set<string> = new Set(),
    path = '',
    layers: BomLayerInput[] = [],
  ): number {
    if (visited.has(r.key)) return 0; // 防止循环引用导致无限递归
    visited.add(r.key);
    const storedPrice = Number(r.price) || 0;
    const semiPath = path || appendBomPath('', 'semi', r.key);
    const baseSubBom = loadBom(r.key);
    const subBom = layers.length ? resolveScopedSubBom(baseSubBom, layers, semiPath) : baseSubBom;
    // 计算子BOM成本：半成品使用递归计算有效价格，原材料和工艺直接使用 price
    const semiCost = (subBom.semiProducts || []).reduce((s: number, i: any) => {
      if (visited.has(i.key)) return s; // 跳过自引用
      return s + getSemiEffectivePrice(
        i,
        new Set(visited),
        appendBomPath(semiPath, 'semi', i.key),
        layers,
      ) * (Number(i.qty) || 1);
    }, 0);
    const rawCost = (subBom.rawMaterials || []).reduce((s: number, i: any) => {
      const rawPath = appendBomPath(semiPath, 'raw', i.key);
      const baseRaw = loadBom(i.key);
      const effectiveRaw = layers.length ? resolveScopedSubBom(baseRaw, layers, rawPath) : baseRaw;
      const procExtra = effectiveRaw.processes.reduce((sum: number, p: any) => sum + (Number(p.price) || 0) * (Number(p.qty) || 1), 0);
      return s + ((Number(i.price) || 0) + procExtra) * (Number(i.qty) || 1);
    }, 0);
    const procCost = (subBom.processes || []).reduce((s: number, i: any) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
    const bomCost = semiCost + rawCost + procCost;
    // 有子BOM时使用子BOM成本（storedPrice可能是旧的快照，避免双重计算）
    return bomCost > 0 ? bomCost : storedPrice;
  }

  // 当前选中成品的继承层（公共 BOM + 颜色专属 BOM）；规格专属层使用编辑区实时 state
  const inheritedBomLayers = useMemo(() => {
    if (!selectedProduct || selectedProduct._isGroup) return { common: emptyBom(), color: emptyBom() };
    const layers = loadProductBomLayers(selectedProduct, getDataOwner(), readDatasetRaw);
    return { common: layers.common, color: layers.color };
  }, [selectedProduct, bomMap]);

  // 当前规格实际生效的 BOM：公共 + 颜色 + 规格，同物料数量自动累加
  const effectiveLiveBom = useMemo(() => mergeBomLayers([
    { scope: 'common', bom: inheritedBomLayers.common, label: '公共 BOM' },
    { scope: 'color', bom: inheritedBomLayers.color, label: '颜色专属' },
    { scope: 'spec', bom: { semiProducts: bomSemiProducts, rawMaterials: bomRawMaterials, processes: bomProcesses }, label: '规格专属' },
  ]), [inheritedBomLayers, bomSemiProducts, bomRawMaterials, bomProcesses]);

  // 规格编辑面板的“分层明细”：继承行只读、规格专属行可编辑，同一物料在两层出现时各展示一行，计算时再累加
  const layeredBomRows = useMemo(() => {
    const annotate = (category: 'semi' | 'raw' | 'process', items: any[], scope: 'common' | 'color' | 'spec', label: string, readOnly: boolean) =>
      (items || []).map((item: any, index: number) => ({
        ...item,
        _bomScope: scope,
        _bomScopeLabel: label,
        _bomReadOnly: readOnly,
        _bomRowKey: `${scope}:${category}:${item?.key || item?.id || index}:${index}`,
        _bomPath: category === 'semi'
          ? appendBomPath('', 'semi', item?.key)
          : category === 'raw'
            ? appendBomPath('', 'raw', item?.key)
            : '',
      }));
    if (!selectedProduct || selectedProduct._isGroup) {
      return { semi: [] as any[], raw: [] as any[], proc: [] as any[] };
    }
    const scoped = isScopedBomProduct(selectedProduct);
    const colorName = bomColorValue(selectedProduct.color);
    const colorLabel = colorName ? `${colorName}专属` : '颜色专属';
    const common = scoped ? inheritedBomLayers.common : emptyBom();
    const color = scoped ? inheritedBomLayers.color : emptyBom();
    if (bomShowOwnOnly) {
      return {
        semi: annotate('semi', bomSemiProducts, 'spec', '规格专属', false),
        raw: annotate('raw', bomRawMaterials, 'spec', '规格专属', false),
        proc: annotate('process', bomProcesses, 'spec', '规格专属', false),
      };
    }
    return {
      semi: [
        ...annotate('semi', common.semiProducts, 'common', '公共 BOM', true),
        ...annotate('semi', color.semiProducts, 'color', colorLabel, true),
        ...annotate('semi', bomSemiProducts, 'spec', '规格专属', false),
      ],
      raw: [
        ...annotate('raw', common.rawMaterials, 'common', '公共 BOM', true),
        ...annotate('raw', color.rawMaterials, 'color', colorLabel, true),
        ...annotate('raw', bomRawMaterials, 'spec', '规格专属', false),
      ],
      proc: [
        ...annotate('process', common.processes, 'common', '公共 BOM', true),
        ...annotate('process', color.processes, 'color', colorLabel, true),
        ...annotate('process', bomProcesses, 'spec', '规格专属', false),
      ],
    };
  }, [selectedProduct, inheritedBomLayers, bomShowOwnOnly, bomSemiProducts, bomRawMaterials, bomProcesses]);

  const totalCost = useMemo(
    () => calcBomCost(effectiveLiveBom, selectedBomLayers),
    [effectiveLiveBom, selectedBomLayers],
  );

  // BOM 表格列（customSetters 供嵌套子BOM编辑弹窗复用，绑定各自的列表 state；customOpCol 供子BOM编辑器栈使用不同的操作列）
  const bomColumns = (
    type: 'semi' | 'raw' | 'process',
    customSetters?: Record<'semi' | 'raw' | 'process', (fn: any) => void>,
    customOpCol?: any,
    options?: {
      readOnlyRow?: (row: any) => boolean;
      showScope?: boolean;
      onAddBom?: (row: any) => void;
      onAddScopedBom?: (row: any) => void;
      scopedAddLabel?: string;
      onToggleExpand?: (row: any) => void;
      costLayers?: BomLayerInput[];
      costBasePath?: string;
    },
  ) => {
    const setter = customSetters ? customSetters[type] : (type === 'semi' ? setBomSemiProducts : type === 'raw' ? setBomRawMaterials : setBomProcesses);
    const isReadOnly = (r: any): boolean => Boolean(options?.readOnlyRow?.(r));
    // 加载完整产品列表（包含成品+半成品+原材料）用于字段回退查找
    const getProductField = (key: string, field: string): string => {
      try {
        const owner = getDataOwner();
        const plKey = productListKey(owner);
        const products = parseListJson(readDatasetRaw(plKey));
        if (products.length) {
          const product = products.find((p: any) => p.key === key);
          return product?.[field] || '';
        }
      } catch {}
      return '';
    };
    // 匹配生产工序表单记录（多键：key/id/code/name），用于工序名称/工序编号回填
    const getProcRecord = (r: any): any => {
      try {
        const owner = getDataOwner();
        const stored = readDatasetRaw(`pageData_basic-data_prod-process_${owner}`);
        if (stored) {
          const procs = JSON.parse(stored);
          return procs.find((p: any) =>
            (r.key && (p.key === r.key || p.id === r.key)) ||
            (r.code && (p.key === r.code || p.id === r.code)) ||
            (r.name && p.name === r.name)) || null;
        }
      } catch {}
      return null;
    };
    // 定义所有可能的列
    const allCols: Record<string, any> = {
      styleCode: { title: '款式编码', dataIndex: 'styleCode', width: 110, render: (v: string, r: any) => {
        if (v) return v;
        return getProductField(r.key, 'styleCode') || '—';
      } },
      shortName: { title: '商品简称', dataIndex: 'shortName', width: 100, render: (v: string, r: any) => {
        if (v) return v;
        return getProductField(r.key, 'shortName') || '—';
      } },
      code: { title: '商品编码', dataIndex: 'code', width: 100, render: (v: string) => v || '—' },
      color: { title: '颜色', dataIndex: 'color', width: 60, render: (v: string, r: any) => {
        const val = v || getProductField(r.key, 'color');
        return val ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: val, border: '1px solid #d9d9d9' }} />
          <span>{val}</span>
        </div>
      ) : '—';
      } },
      spec: { title: '规格', dataIndex: 'spec', width: 60, render: (v: string, r: any) => v || getProductField(r.key, 'spec') || '—' },
      image: { title: '图片', dataIndex: 'image', width: 60, render: (_v: string, r: any) => <BomImageCell k={r.key} /> },
      supplierName: { title: '供应商', dataIndex: 'supplierName', width: 100, render: (v: string, r: any) => v || r.supplier || getProductField(r.key, 'supplierName') || getProductField(r.key, 'supplier') || '—' },
      level: type !== 'process' ? { title: '层级', dataIndex: 'level', width: 60, align: 'center' as const, render: (v: any) => v ? <Tag color="blue">{v}</Tag> : '—' } : null,
      unit: type !== 'process' ? { title: '单位', dataIndex: 'unit', width: 60, align: 'center' as const, render: (v: any) => v || '—' } : null,
      price: { title: type === 'semi' ? '成本价' : '单价', dataIndex: 'price', width: 90, render: (v: any, r: any) => {
        if (type === 'semi') return `¥${getSemiEffectivePrice(
          r,
          new Set(),
          appendBomPath(options?.costBasePath || '', 'semi', r.key),
          options?.costLayers || selectedBomLayers,
        ).toFixed(2)}`;
        if (type === 'process') {
          if (isReadOnly(r)) return `¥${(Number(v) || 0).toFixed(2)}`;
          // 工序单价可编辑：仅修改当前BOM条目的价格，不影响生产工序列表中的单价
          return (
            <InputNumber size="small" min={0} step={0.01} precision={2} value={Number(v) || 0} style={{ width: 80 }}
              onChange={val => setter((prev: any[]) => prev.map(i => i.key === r.key ? { ...i, price: val || 0 } : i))} />
          );
        }
        return `¥${(Number(v) || 0).toFixed(2)}`;
      } },
      perMeterQty: type === 'raw' ? {
        title: <Tooltip title="输入每单位可以生产的数量。比如皮料每米可以裁剪出50片，那就输入50即可自动计算本商品需要的数量">单位/生产数量 <QuestionCircleOutlined style={{ color: '#1890ff' }} /></Tooltip>, dataIndex: 'perMeterQty', width: 140,
        render: (v: any, r: any) => {
          if (isReadOnly(r)) return v || '—';
          return <InputNumber size="small" min={0} step={0.1} precision={5} value={v || undefined} style={{ width: 100 }} placeholder="选填"
            onChange={val => {
              const perMeter = val || 0;
              const newQty = perMeter > 0 ? 1 / perMeter : (Number(r.qty) || 0.00001);
              setter((prev: any[]) => prev.map(i => i.key === r.key ? { ...i, perMeterQty: perMeter, qty: perMeter > 0 ? newQty : (i.qty || 0.00001) } : i));
            }} />;
        },
      } : null,
      qty: {
        title: '数量', dataIndex: 'qty', width: 100,
        render: (v: any, r: any) => {
          if (isReadOnly(r)) return Number(v) || 1;
          return <InputNumber size="small" min={0.00001} step={0.1} precision={5} value={v} style={{ width: 80 }}
            onChange={val => setter((prev: any[]) => prev.map(i => i.key === r.key ? { ...i, qty: val || 0.00001 } : i))} />;
        },
      },
      subtotal: { title: '小计', width: 90, render: (_: any, r: any) => {
        const costLayers = options?.costLayers || selectedBomLayers;
        const semiPath = appendBomPath(options?.costBasePath || '', 'semi', r.key);
        const rawPath = appendBomPath(options?.costBasePath || '', 'raw', r.key);
        const p = type === 'semi'
          ? getSemiEffectivePrice(r, new Set(), semiPath, costLayers)
          : (type === 'raw' ? calcRawEffectivePrice(r, costLayers, rawPath) : (Number(r.price) || 0));
        return `¥${(p * (Number(r.qty) || 1)).toFixed(2)}`;
      } },
    };
    // 序号列（固定在最前面）
    const indexCol = { title: '序号', width: 50, align: 'center' as const, render: (_: any, __: any, index: number) => index + 1 };
    const scopeCol = {
      title: '来源', dataIndex: '_bomScopeLabel', width: 110,
      render: (v: string, r: any) => {
        const color = r._bomScope === 'common' ? 'blue' : r._bomScope === 'color' ? 'cyan' : 'purple';
        return <Tag color={color} style={{ margin: 0 }}>{v || '规格专属'}</Tag>;
      },
    };
    // 操作列（添加BOM、展开、删除）- 优先使用自定义操作列
    const opCol = customOpCol || {
      title: '操作', width: options?.onAddScopedBom ? 220 : 150, fixed: 'right' as const,
      render: (_: any, r: any) => {
        const toggleExpand = () => options?.onToggleExpand ? options.onToggleExpand(r) : handleToggleExpand(r);
        if (isReadOnly(r)) {
          return (
            <Space size={4}>
              {options?.onAddScopedBom && type !== 'process' && (
                <Button type="link" size="small" icon={<PlusOutlined />} onClick={() => options.onAddScopedBom!(r)}>
                  {options.scopedAddLabel || '添加专属BOM'}
                </Button>
              )}
              <Button type="link" size="small" icon={batchExpandedBom[r._bomRowKey || r.key] ? <MinusSquareOutlined /> : <PlusSquareOutlined />} onClick={toggleExpand}>展开</Button>
              <Tag style={{ margin: 0 }}>继承只读</Tag>
            </Space>
          );
        }
        return (
          <Space size={4}>
            {type !== 'process' && <Button type="link" size="small" icon={<PlusOutlined />} onClick={() => options?.onAddBom ? options.onAddBom(r) : handleOpenSubBomEditor(r)}>添加BOM</Button>}
            {type !== 'process' && <Button type="link" size="small" icon={batchExpandedBom[r._bomRowKey || r.key] ? <MinusSquareOutlined /> : <PlusSquareOutlined />} onClick={toggleExpand}>展开</Button>}
            <Button type="link" size="small" danger icon={<DeleteOutlined />} onClick={() => setter((prev: any[]) => prev.filter(i => i.key !== r.key))}>删除</Button>
          </Space>
        );
      },
    };
    // 半成品使用配置的字段顺序和可见性
    if (type === 'semi') {
      const cols = bomFieldOrder
        .filter(key => !bomFieldHidden.has(key) && allCols[key])
        .map(key => ({ ...allCols[key], key }));
      return [indexCol, ...(options?.showScope ? [scopeCol] : []), ...cols, opCol];
    }
    // 原材料使用配置的字段顺序和可见性（与半成品相同配置）
    if (type === 'raw') {
      const cols = rawFieldOrder
        .filter(key => !rawFieldHidden.has(key) && allCols[key])
        .map(key => ({ ...allCols[key], key }));
      return [indexCol, ...(options?.showScope ? [scopeCol] : []), ...cols, opCol];
    }
    // 工艺使用固定列（工序名称/工序编号：匹配生产工序列表对应工序内容）
    const procNameCol = { title: '工序名称', dataIndex: 'name', width: 100, render: (v: string, r: any) => v || getProcRecord(r)?.name || r.shortName || '—' };
    const processCodeCol = { title: '工序编号', dataIndex: 'code', width: 100, render: (v: string, r: any) => { const p = getProcRecord(r); if (p?.id) return p.id; if (v && !String(v).startsWith('proc-')) return v; return '—'; } };
    // 优先级：1-99可编辑，99最低；同一对象多个工序按此排序
    const priorityCol = { title: <Tooltip title="优先级1-99，数字越小越靠前，99最低；未设置按99处理">优先级 <QuestionCircleOutlined style={{ color: '#1890ff' }} /></Tooltip>, dataIndex: 'priority', width: 80, align: 'center' as const, render: (v: any, r: any) => (
      isReadOnly(r)
        ? (v ?? '—')
        : <InputNumber size="small" min={1} max={99} precision={0} value={v ?? undefined} placeholder="1-99" style={{ width: 60 }}
          onChange={val => setter((prev: any[]) => prev.map(i => i.key === r.key ? { ...i, priority: val ?? undefined } : i))} />
    ) };
    const result: any[] = [
      indexCol, ...(options?.showScope ? [scopeCol] : []), procNameCol, processCodeCol, priorityCol,
      ...(allCols.level ? [allCols.level] : []),
      ...(allCols.unit ? [allCols.unit] : []),
      allCols.price,
      ...(allCols.perMeterQty ? [allCols.perMeterQty] : []),
      allCols.qty, allCols.subtotal,
      opCol,
    ];
    return result;
  };

  // 树节点自定义渲染
  const titleRender = (nodeData: any) => {
    const { type, data, title, bom } = nodeData;
    if (type === 'style') {
      const cost = data.avgCost || 0;
      // 统计该货号下所有变体的商品状态
      const statusColorMap: Record<string, string> = { '在售': '#52c41a', '开发': '#13c2c2', '预售': '#1890ff', '停产': '#f5222d', '下架': '#8c8c8c' };
      const statusCounts: Record<string, number> = {};
      (data.variants || []).forEach((v: any) => {
        const s = v.productStatus;
        if (s) statusCounts[s] = (statusCounts[s] || 0) + 1;
      });
      const statusTags = Object.entries(statusCounts).map(([s, cnt]) => (
        <Tag key={s} color={statusColorMap[s] || '#8c8c8c'} style={{ margin: 0, fontSize: 11, lineHeight: '18px' }}>{s}{cnt > 1 ? ` ${cnt}` : ''}</Tag>
      ));
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' }}>
          <ApartmentOutlined style={{ color: PRIMARY, fontSize: 15 }} />
          <Text strong style={{ fontSize: 13, color: PRIMARY }}>货号：{title}</Text>
          <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>{data.variants?.length || 0} 款</Tag>
          {statusTags}
          {cost > 0 && <Text style={{ fontSize: 11, color: '#8c8c8c' }}>均价 ¥{cost.toFixed(2)}</Text>}
          <Tooltip title="添加颜色">
            <Button type="link" size="small" icon={<PlusOutlined />} style={{ fontSize: 11, padding: '0 4px', color: PRIMARY }}
              onClick={(e) => handleOpenAddColor(title, e)}>添加颜色</Button>
          </Tooltip>
        </div>
      );
    }
    if (type === 'color-group') {
      const color = data.color || '';
      const count = data.items?.length || 0;
      const avgCost = data.avgCost || 0;
      const colorMap: Record<string, string> = { '黑色': '#333', '白色': '#f0f0f0', '红色': '#ff4d4f', '蓝色': '#1890ff', '绿色': '#52c41a', '黄色': '#faad14', '紫色': '#722ed1', '粉色': '#eb2f96', '橙色': '#fa8c16' };
      const bgColor = colorMap[color] || '#d9d9d9';
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' }}>
          <span style={{ display: 'inline-block', width: 12, height: 12, borderRadius: '50%', background: bgColor, border: '1px solid #d9d9d9', flexShrink: 0 }} />
          <Text strong style={{ fontSize: 12 }}>{title}</Text>
          <Tag color="blue" style={{ margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px' }}>{count} 款</Tag>
          {avgCost > 0 && <Text style={{ fontSize: 10, color: '#8c8c8c' }}>均价 ¥{avgCost.toFixed(2)}</Text>}
        </div>
      );
    }
    if (type === 'variant') {
      const cost = bom ? calcProductBomCost(data, bom) : (Number(data.costPrice) || 0);
      const bomCount = (bom?.semiProducts?.length || 0) + (bom?.rawMaterials?.length || 0) + (bom?.processes?.length || 0);
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0' }}>
          {data.color && <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: data.color === '黑色' ? '#333' : data.color === '白色' ? '#f0f0f0' : data.color === '红色' ? '#ff4d4f' : data.color === '蓝色' ? '#1890ff' : data.color === '绿色' ? '#52c41a' : '#d9d9d9', border: '1px solid #d9d9d9', flexShrink: 0 }} />}
          <Text style={{ fontSize: 12, fontWeight: 500 }}>{title}</Text>
          {cost > 0 && <Tag color="green" style={{ margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px' }}>¥{cost.toFixed(2)}</Tag>}
          {bomCount > 0 && <Tag style={{ margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px' }} color="purple">{bomCount} BOM</Tag>}
        </div>
      );
    }
    // BOM 子节点
    const typeColors: Record<string, string> = { 'bom-semi': 'cyan', 'bom-raw': 'orange', 'bom-proc': 'geekblue' };
    const typeLabels: Record<string, string> = { 'bom-semi': '半成品', 'bom-raw': '原材料', 'bom-proc': '工序' };
    const subtotal = (Number(data.price) || 0) * (Number(data.qty) || 1);
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '2px 0' }}>
        <Tag color={typeColors[type]} style={{ margin: 0, fontSize: 10, lineHeight: '15px', padding: '0 3px' }}>{typeLabels[type]}</Tag>
        <Text style={{ fontSize: 11 }}>{title}</Text>
        {subtotal > 0 && <Text style={{ fontSize: 10, color: '#8c8c8c' }}>¥{subtotal.toFixed(2)}</Text>}
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* 顶部工具栏 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ExperimentOutlined style={{ fontSize: 20, color: PRIMARY }} />
          <Title level={5} style={{ margin: 0, color: PRIMARY }}>新款研发</Title>
          <Tag color="blue">{finishedProducts.length} 款</Tag>
          <Tag color="green">{styleGroups.length} 货号</Tag>
        </div>
        <Space>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setBatchAddVisible(true)}>新增研发产品</Button>
          <Tooltip title="刷新数据"><Button icon={<ReloadOutlined />} onClick={() => { void loadProducts(); void syncFromServer(true); }} /></Tooltip>
        </Space>
      </div>

      {/* 主内容区 */}
      <div ref={treePanelContainerRef} style={{ flex: 1, display: 'flex', gap: 0, overflow: 'hidden', minHeight: 0 }}>
        {/* 左侧树形导图 */}
        <Card
          title={<span style={{ fontSize: 13 }}><AppstoreOutlined style={{ marginRight: 6 }} />研发产品树</span>}
          style={{ width: treePanelWidth, flexShrink: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
          bodyStyle={{ padding: '8px 4px', flex: 1, overflowY: 'auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}
          size="small"
        >
          {/* 搜索筛选栏 */}
          <div style={{ display: 'flex', gap: 4, marginBottom: 8, flexShrink: 0, padding: '0 2px' }}>
            <Input
              size="small"
              placeholder="搜索货号/编码"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              allowClear
              value={treeSearchText}
              onChange={e => setTreeSearchText(e.target.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <Select
              size="small"
              placeholder="状态"
              allowClear
              value={treeStatusFilter || undefined}
              onChange={v => setTreeStatusFilter(v || '')}
              style={{ width: 90, flexShrink: 0 }}
              options={[
                { label: '全部', value: '' },
                { label: '在售', value: '在售' },
                { label: '开发', value: '开发' },
                { label: '预售', value: '预售' },
                { label: '停产', value: '停产' },
                { label: '下架', value: '下架' },
              ]}
            />
          </div>
          {filteredTreeData.length === 0 ? (
            <Empty description={treeData.length === 0 ? '暂无研发产品，请点击「新增研发产品」' : '无匹配结果'} image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 40 }} />
          ) : (
            <Tree
              treeData={filteredTreeData}
              selectedKeys={selectedKey ? [selectedKey] : []}
              onSelect={handleSelect}
              titleRender={titleRender}
              showLine
              blockNode
              style={{ fontSize: 12 }}
            />
          )}
          {/* 货号图片展示区 */}
          {selectedProduct && selectedProduct._isGroup && !selectedProduct._colorGroup && (() => {
            const variants = selectedProduct.variants || [];
            const localColorImages: { color: string; img: string }[] = [];
            const seenColors = new Set<string>();
            variants.forEach((v: any) => {
              if (seenColors.has(v.color)) return;
              seenColors.add(v.color);
              const img = prodImgCache[v.key];
              if (img) localColorImages.push({ color: bomColorValue(v) || '未分类', img });
            });
            if (localColorImages.length === 0) return null;
            return (
              <div style={{ marginTop: 12, padding: '8px', borderTop: '1px solid #f0f0f0' }}>
                <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 8, color: '#8c8c8c' }}>货号图片</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {localColorImages.map((item, i) => (
                    <div key={i} style={{ textAlign: 'center' }}>
                      <img src={item.img} alt={item.color} style={{ width: 56, height: 56, objectFit: 'contain', borderRadius: 4, border: '1px solid #eee', display: 'block', background: '#fafafa' }} />
                      <div style={{ fontSize: 10, color: '#8c8c8c', marginTop: 2 }}>{item.color}</div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
        </Card>

        {/* 可拖拽分隔线 */}
        <div
          onMouseDown={handleTreePanelDragStart}
          style={{
            width: 6,
            cursor: 'col-resize',
            background: '#f0f0f0',
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            transition: 'background 0.2s',
            position: 'relative',
          }}
          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = '#d9d9d9'; }}
          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = '#f0f0f0'; }}
        >
          <div style={{ width: 2, height: 32, background: '#bfbfbf', borderRadius: 1 }} />
        </div>

        {/* 右侧 BOM 编辑面板 */}
        <Card
          style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
          bodyStyle={{ flex: 1, overflowY: 'auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}
          size="small"
          title={selectedProduct ? (
            selectedProduct._isGroup ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13 }}>货号总览：{selectedProduct.styleCode}{selectedProduct._colorGroup ? ` > ${selectedProduct._colorGroup}` : ''}（{selectedProduct.variants?.length || 0} 款）</span>
                <Button type="link" size="small" icon={<PlusOutlined />} onClick={() => handleOpenAddColor(selectedProduct.styleCode)}>添加颜色</Button>
                {selectedProduct._isGroup && (
                  <Button type="link" size="small" icon={<ApartmentOutlined />} onClick={() => {
                    openCurrentGroupLayerEditor();
                  }}>{selectedProduct._colorGroup ? '编辑颜色专属 BOM' : '编辑公共 BOM'}</Button>
                )}
                {selectedProduct._isGroup && !selectedProduct._colorGroup && (
                  <Tooltip title="把历史按规格保存的 BOM 自动整理为公共、颜色专属、规格专属三层，先预览再确认写入">
                    <Button type="link" size="small" icon={<ApartmentOutlined />} onClick={handleOpenBomMigrationPreview}>整理历史 BOM</Button>
                  </Tooltip>
                )}
                {selectedProduct._isGroup && (
                  <Button type="link" size="small" icon={<FileTextOutlined />} onClick={handleOpenMaterialList}>物料清单</Button>
                )}
                {selectedProduct._isGroup && !selectedProduct._colorGroup && (
                  <Tooltip title="点击研发完成产品将转成在售状态">
                  <Button size="small" type="primary" icon={<CheckCircleOutlined />} style={{ background: '#52c41a', borderColor: '#52c41a' }}
                    onClick={() => handleRdComplete(selectedProduct.styleCode)}>研发完成</Button>
                </Tooltip>
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {selectedProduct.color && (
                  <span style={{ display: 'inline-block', width: 14, height: 14, borderRadius: '50%', background: selectedProduct.color, border: '1px solid #d9d9d9' }} />
                )}
                <Text strong style={{ fontSize: 13 }}>{[productStoredShortName(selectedProduct), selectedProduct.color, selectedProduct.spec].filter(Boolean).join('-')}</Text>
                <Tag color="blue" style={{ margin: 0 }}>{selectedProduct.productCode}</Tag>
                <Tag style={{ margin: 0 }}>层级 {selectedProduct.level || '0'}</Tag>
              </div>
            )
          ) : <span style={{ fontSize: 13, color: '#8c8c8c' }}>请在左侧选择产品</span>}
          extra={selectedProduct && !selectedProduct._isGroup && (
            <Space>
              <Tag color="green" style={{ margin: 0 }}><DollarOutlined /> 成本：¥{totalCost.toFixed(2)}</Tag>
              <Button size="small" icon={<FileTextOutlined />} onClick={handleOpenMaterialList}>物料清单</Button>
            </Space>
          )}
        >
          {!selectedProduct ? (
            <Empty description="请在左侧树中选择一个颜色子项进行 BOM 编辑" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} />
          ) : selectedProduct._isGroup ? (
            // 货号总览
            <div>
              {/* 图片展示 + 统计同行 */}
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, marginBottom: 16, padding: '6px 8px', background: '#fafafa', borderRadius: 8, border: '1px solid #f0f0f0' }}>
                {/* 左侧：按颜色展示图片 */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <span style={{ fontSize: 13, fontWeight: 500, color: '#595959' }}>产品图片</span>
                    <Space size={4}>
                      <Button size="small" icon={<CameraOutlined />} onClick={() => {
                        const variants = selectedProduct.variants || [];
                        const target = variants.find((v: any) => !prodImgCache[v.key]) || variants[0];
                        if (!target) return;
                        const img = prodImgCache[target.key] || '';
                        setVariantImgUploadKey(target.key); setVariantImgUploadCurrent(img); setVariantImgUploadFromGallery(true); setVariantImgUploadVisible(true);
                      }}>拍照</Button>
                      <Tooltip title="也可以直接 Ctrl+V 粘贴图片">
                        <Button size="small" icon={<CopyOutlined />} onClick={async () => {
                          const variants = selectedProduct.variants || [];
                          const target = variants.find((v: any) => !prodImgCache[v.key]) || variants[0];
                          if (!target) return;
                          try {
                            const items = await navigator.clipboard.read();
                            for (const item of items) {
                              const imgType = item.types.find(t => t.startsWith('image/'));
                              if (imgType) {
                                const blob = await item.getType(imgType);
                                const raw = await readFileAsDataURL(blob);
                                const dataUrl = await compressImage(raw);
                                const targetColor = target.color || '';
                                const sameColor = (selectedProduct.variants || []).filter((vv: any) => (vv.color || '') === targetColor);
                                const keys = sameColor.map((vv: any) => vv.key);
                                const { saved, failed, cloudUrl } = await saveImageToKeys(keys, dataUrl);
                                const previewSrc = cloudUrl ? absoluteImageUrl(cloudUrl) : dataUrl;
                                setProdImgCache(prev => {
                                  const next = { ...prev };
                                  keys.forEach((k: string) => { if (saved > 0) next[k] = previewSrc; });
                                  return next;
                                });
                                setVariantImgUploadRefresh(prev => prev + 1);
                                if (saved > 0) {
                                  if (failed > 0) {
                                    message.warning(`图片仅粘贴到 ${saved}/${keys.length} 个规格`);
                                  } else {
                                    message.success(`图片已粘贴到 ${target.color || '未分类'}（${saved} 个规格）`);
                                  }
                                } else {
                                  message.error('图片保存失败');
                                }
                                return;
                              }
                            }
                            message.warning('剪贴板中没有图片');
                          } catch { message.info('无法读取剪贴板，请使用 Ctrl+V 粘贴'); }
                        }}>粘贴</Button>
                      </Tooltip>
                    </Space>
                  </div>
                  {selectedProduct._colorGroup ? (() => {
                    const firstKey = (selectedProduct.variants || [])[0]?.key || '';
                    if (!firstKey) return null;
                    return (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                        {SIX_VIEWS.map(({ suffix, label }) => {
                          const cacheKey = `${firstKey}${suffix}`;
                          const img = prodImgCache[cacheKey] || '';
                          return (
                            <div key={suffix || 'front'} style={{ textAlign: 'center', position: 'relative' }}>
                              <div style={{ position: 'relative', width: 150, height: 150, overflow: 'hidden', border: img ? '1px solid #eee' : '1px dashed #d9d9d9', borderRadius: 4, background: '#fff' }}>
                                {img ? (
                                  <>
                                    <Image src={img} alt={label} width={150} height={150} style={{ objectFit: 'contain', display: 'block', background: '#fafafa' }} preview={{ src: img, imageRender: () => (<img src={img} alt={label} style={{ maxWidth: '90vw', maxHeight: '90vh', objectFit: 'contain' }} />) }} />
                                    <Tooltip title="更换图片">
                                      <Button type="text" size="small" icon={<EditOutlined />}
                                        style={{ position: 'absolute', top: 2, right: 2, background: 'rgba(255,255,255,0.85)', borderRadius: '50%', width: 24, height: 24, padding: 0, boxShadow: '0 1px 3px rgba(0,0,0,0.2)', zIndex: 10 }}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setVariantImgUploadKey(firstKey);
                                          setVariantImgUploadSuffix(suffix);
                                          setVariantImgUploadCurrent(img);
                                          setVariantImgUploadFromGallery(false);
                                          setVariantImgUploadVisible(true);
                                        }} />
                                    </Tooltip>
                                  </>
                                ) : (
                                  <div style={{ width: 150, height: 150, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
                                    onClick={() => {
                                      setVariantImgUploadKey(firstKey);
                                      setVariantImgUploadSuffix(suffix);
                                      setVariantImgUploadCurrent(img);
                                      setVariantImgUploadFromGallery(false);
                                      setVariantImgUploadVisible(true);
                                    }}>
                                    <PlusOutlined style={{ fontSize: 20, color: '#bfbfbf' }} />
                                  </div>
                                )}
                                <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: 'rgba(0,0,0,0.45)', color: '#fff', fontSize: 11, textAlign: 'center', padding: '2px 0', lineHeight: '16px', zIndex: 5 }}>
                                  {label}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })() : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                    {colorImageMap.map(({ color, items, firstImg, firstKey }) => {
                        const colorMap: Record<string, string> = { '黑色': '#333', '白色': '#f0f0f0', '红色': '#ff4d4f', '蓝色': '#1890ff', '绿色': '#52c41a', '黄色': '#faad14', '紫色': '#722ed1', '粉色': '#eb2f96', '橙色': '#fa8c16' };
                        const dotColor = colorMap[color] || '#d9d9d9';
                        if (firstImg) {
                          return (
                            <div key={color} style={{ textAlign: 'center', position: 'relative' }}>
                              <div style={{ position: 'relative', width: 150, height: 150, overflow: 'hidden', border: '1px solid #eee', borderRadius: 4 }}>
                                <Image src={firstImg} alt={color} width={150} height={150} style={{ objectFit: 'contain', display: 'block', background: '#fafafa' }} preview={{ src: firstImg, imageRender: () => (<img src={firstImg} alt={color} style={{ maxWidth: '90vw', maxHeight: '90vh', objectFit: 'contain' }} />) }}
                                  onError={(e) => { console.error('[gallery] img load failed, src length:', firstImg?.length); }} />
                                <Tooltip title="更换图片">
                                  <Button type="text" size="small" icon={<EditOutlined />}
                                    style={{ position: 'absolute', top: 2, right: 2, background: 'rgba(255,255,255,0.85)', borderRadius: '50%', width: 24, height: 24, padding: 0, boxShadow: '0 1px 3px rgba(0,0,0,0.2)', zIndex: 10 }}
                                    onClick={(e) => { e.stopPropagation(); setVariantImgUploadKey(firstKey); setVariantImgUploadCurrent(firstImg); setVariantImgUploadFromGallery(true); setVariantImgUploadVisible(true); }} />
                                </Tooltip>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3, marginTop: 2 }}>
                                <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: dotColor, border: '1px solid #d9d9d9', flexShrink: 0 }} />
                                <span style={{ fontSize: 10, color: '#8c8c8c' }}>{color}（{items.length}）</span>
                              </div>
                            </div>
                          );
                        }
                        return (
                          <div key={color} style={{ textAlign: 'center', cursor: 'pointer' }}
                            onClick={() => { const target = items[0]; setVariantImgUploadKey(target.key); setVariantImgUploadCurrent(''); setVariantImgUploadFromGallery(true); setVariantImgUploadVisible(true); }}>
                            <div style={{ width: 150, height: 150, border: '1px dashed #d9d9d9', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff' }}>
                              <PlusOutlined style={{ fontSize: 20, color: '#bfbfbf' }} />
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3, marginTop: 2 }}>
                              <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: dotColor, border: '1px solid #d9d9d9', flexShrink: 0 }} />
                              <span style={{ fontSize: 10, color: '#8c8c8c' }}>{color}（{items.length}）</span>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                  )}
                </div>
                {/* 右侧：统计卡片 */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0, minWidth: 130 }}>
                  <Card size="small" style={{ textAlign: 'right' }}><Statistic title="款式总数" value={selectedProduct.variants?.length || 0} suffix="款" valueStyle={{ fontSize: 18 }} /></Card>
                  <Card size="small" style={{ textAlign: 'right' }}><Statistic title="平均成本" value={selectedProduct.avgCost || 0} precision={2} prefix="¥" valueStyle={{ fontSize: 18, color: PRIMARY }} /></Card>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'stretch', gap: 12 }}>
                <div style={{ flex: '1 1 0', minWidth: 0 }}>
              <Table
                key={`variants-${variantImgUploadRefresh}`}
                bordered
                size="small"
                dataSource={selectedProduct.variants || []}
                rowKey="key"
                pagination={false}
                scroll={{ x: 620 }}
                onRow={(r: any) => ({
                  onClick: () => {
                    setGroupBomVariantKey(r.key);
                    setGroupBomExpanded({});
                  },
                  style: {
                    cursor: 'pointer',
                    background: String(r.key) === String(groupBomVariantKey || selectedProduct.variants?.[0]?.key || '') ? '#e6f4ff' : undefined,
                  },
                })}
                columns={[
                  { title: '图片', width: 60, render: (_: any, r: any) => {
                    const img = prodImgCache[r.key] || '';
                    if (img) {
                      return (
                        <div style={{ position: 'relative', width: 40, height: 40, cursor: 'pointer' }}
                          onClick={() => { setVariantImgUploadKey(r.key); setVariantImgUploadCurrent(img); setVariantImgUploadFromGallery(false); setVariantImgUploadVisible(true); }}>
                          <img src={img} alt="" style={{ width: 40, height: 40, objectFit: 'contain', borderRadius: 4, display: 'block', border: '1px solid #eee', background: '#fafafa' }}
                            onError={(e) => { console.error('[table] img load failed for key:', r.key, 'src length:', img?.length); (e.target as HTMLImageElement).style.visibility = 'hidden'; }} />
                          <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.4)', borderRadius: 4, display: 'none', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 11 }}
                            className="img-hover-overlay">
                            更换
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div style={{ width: 40, height: 40, border: '1px dashed #d9d9d9', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', background: '#fafafa' }}
                        onClick={() => { setVariantImgUploadKey(r.key); setVariantImgUploadCurrent(''); setVariantImgUploadFromGallery(false); setVariantImgUploadVisible(true); }}>
                        <PlusOutlined style={{ fontSize: 14, color: '#bfbfbf' }} />
                      </div>
                    );
                  } },
                  { title: '颜色', dataIndex: 'color', width: 80, render: (v: string) => v ? <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><span style={{ display: 'inline-block', width: 12, height: 12, borderRadius: '50%', background: v, border: '1px solid #d9d9d9' }} />{v}</div> : '—' },
                  { title: '规格', dataIndex: 'spec', width: 80 },
                  { title: '商品编码', dataIndex: 'productCode', width: 140 },
                  { title: '成本价', dataIndex: 'costPrice', width: 100, render: (_: any, r: any) => {
                    const effectiveBom = bomMap[r.key] || loadEffectiveProductBom(r);
                    const dynamicCost = calcProductBomCost(r, effectiveBom);
                    const displayCost = dynamicCost > 0 ? dynamicCost : (Number(r.costPrice) || 0);
                    return `¥${displayCost.toFixed(2)}`;
                  } },
                  { title: 'BOM', width: 80, render: (_: any, r: any) => { const b = bomMap[r.key]; const c = b ? (b.semiProducts?.length || 0) + (b.rawMaterials?.length || 0) + (b.processes?.length || 0) : 0; return c > 0 ? <Tag color="purple">{c} 项</Tag> : <Tag>无</Tag>; }},
                  { title: '操作', width: 80, render: (_: any, r: any) => <Button type="link" size="small" onClick={() => {
                    setSelectedProduct(r); setSelectedKey(r.key);
                    const bom = loadBom(r.key);
                    bomLoadingRef.current = true;
                    setBomSemiProducts(bom.semiProducts || []);
                    setBomRawMaterials(bom.rawMaterials || []);
                    setBomProcesses(bom.processes || []);
                    setBomShowOwnOnly(false);
                  }}>编辑 BOM</Button> },
                ]}
              />
                </div>
                {renderGroupBomDetailPanel()}
              </div>
            </div>
          ) : (
            // 变体 BOM 编辑面板
            <div style={{ flex: 1, minHeight: 0 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 12, gap: 12 }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{productStoredShortName(selectedProduct) || selectedProduct.styleCode || selectedProduct.productCode} - {selectedProduct.color} {selectedProduct.spec}</div>
                  <Space size={4} wrap style={{ marginTop: 6 }}>
                    <Tag color="blue" style={{ margin: 0 }}>公共 BOM {isScopedBomProduct(selectedProduct) ? inheritedBomLayers.common.semiProducts.length + inheritedBomLayers.common.rawMaterials.length + inheritedBomLayers.common.processes.length : 0} 项</Tag>
                    <Tag color="cyan" style={{ margin: 0 }}>{bomColorValue(selectedProduct.color) ? `${bomColorValue(selectedProduct.color)}专属` : '颜色专属'} {isScopedBomProduct(selectedProduct) ? inheritedBomLayers.color.semiProducts.length + inheritedBomLayers.color.rawMaterials.length + inheritedBomLayers.color.processes.length : 0} 项</Tag>
                    <Tag color="purple" style={{ margin: 0 }}>规格专属 {bomSemiProducts.length + bomRawMaterials.length + bomProcesses.length} 项</Tag>
                    <Checkbox checked={bomShowOwnOnly} onChange={e => setBomShowOwnOnly(e.target.checked)}>仅看规格专属</Checkbox>
                  </Space>
                  <div style={{ fontSize: 12, color: '#8c8c8c', marginTop: 4 }}>公共和颜色层自动参与计算并继承只读；在这里可直接添加规格专属项，也可在继承的半成品上点“添加规格专属BOM”，只给当前规格扩展其内部组成。</div>
                </div>
                <Space>
                  <Button size="small" icon={<FileTextOutlined />} onClick={handleOpenMaterialList}>物料清单</Button>
                  <Button type="primary" size="small" onClick={() => handleSaveBom()}>保存规格专属 BOM</Button>
                </Space>
              </div>
              <Tabs
                activeKey={batchBomActiveTab}
                onChange={setBatchBomActiveTab}
                items={[
                  {
                    key: 'semi', label: `半成品 (${layeredBomRows.semi.length})`,
                    children: (
                      <div onContextMenu={e => e.preventDefault()}>
                        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => handleOpenBomSelect('semi')}>添加规格专属半成品</Button>
                          <Button size="small" icon={<SettingOutlined />} onClick={() => setBomFieldConfigVisible(true)}>字段</Button>
                        </div>
                        <Table
                          bordered size="small" rowKey={(r: any) => r._bomRowKey || r.key}
                          dataSource={layeredBomRows.semi}
                          columns={bomColumns('semi', undefined, undefined, {
                            readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                            showScope: true,
                            onAddBom: (r: any) => { void handleOpenSubBomEditor(r, selectedEditContext, r._bomPath); },
                            onAddScopedBom: (r: any) => { void handleOpenSubBomEditor(r, selectedEditContext, r._bomPath); },
                            scopedAddLabel: '添加规格专属BOM',
                            onToggleExpand: (r: any) => handleToggleExpand(r, selectedEditContext, r._bomPath),
                          })}
                          pagination={false}
                          scroll={{ y: 360 }}
                          rowClassName={() => 'bom-row'}
                          expandable={{
                            expandedRowKeys: Object.keys(batchExpandedBom),
                            expandedRowRender: (record: any) => {
                              const cacheKey = record._bomRowKey || record.key;
                              const sub = batchExpandedBom[cacheKey];
                              if (!sub) return null;
                              const parentPath = record._bomPath || appendBomPath('', subBomPathCategory(record), record.key);
                              return renderBatchExpandedItems(
                                sub,
                                0,
                                (category, itemKey, path) => handleDeleteBatchExpandedItem(path, category, itemKey, selectedEditContext),
                                selectedEditContext,
                                parentPath,
                              );
                            },
                            expandIcon: () => null,
                            expandIconColumnIndex: -1,
                          }}
                        />
                      </div>
                    ),
                  },
                  {
                    key: 'raw', label: `原材料 (${layeredBomRows.raw.length})`,
                    children: (
                      <div onContextMenu={e => e.preventDefault()}>
                        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => handleOpenBomSelect('raw')}>添加规格专属原材料</Button>
                          <Button size="small" icon={<SettingOutlined />} onClick={() => setBomFieldConfigVisible(true)}>字段</Button>
                        </div>
                        <Table
                          bordered size="small" rowKey={(r: any) => r._bomRowKey || r.key}
                          dataSource={layeredBomRows.raw}
                          columns={bomColumns('raw', undefined, undefined, {
                            readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                            showScope: true,
                            onAddBom: (r: any) => { void handleOpenSubBomEditor(r, selectedEditContext, r._bomPath); },
                            onAddScopedBom: (r: any) => { void handleOpenSubBomEditor(r, selectedEditContext, r._bomPath); },
                            scopedAddLabel: '添加规格专属工艺',
                            onToggleExpand: (r: any) => handleToggleExpand(r, selectedEditContext, r._bomPath),
                          })}
                          pagination={false}
                          scroll={{ y: 360 }}
                          rowClassName={() => 'bom-row'}
                          expandable={{
                            expandedRowKeys: Object.keys(batchExpandedBom),
                            expandedRowRender: (record: any) => {
                              const cacheKey = record._bomRowKey || record.key;
                              const sub = batchExpandedBom[cacheKey];
                              if (!sub) return null;
                              const parentPath = record._bomPath || appendBomPath('', subBomPathCategory(record), record.key);
                              return renderBatchExpandedItems(
                                sub,
                                0,
                                (category, itemKey, path) => handleDeleteBatchExpandedItem(path, category, itemKey, selectedEditContext),
                                selectedEditContext,
                                parentPath,
                              );
                            },
                            expandIcon: () => null,
                            expandIconColumnIndex: -1,
                          }}
                        />
                      </div>
                    ),
                  },
                  {
                    key: 'proc', label: `工序 (${layeredBomRows.proc.length})`,
                    children: (
                      <div onContextMenu={e => e.preventDefault()}>
                        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => handleOpenBomSelect('process')}>添加规格专属工序</Button>
                          <Button size="small" icon={<SettingOutlined />} onClick={() => setBomFieldConfigVisible(true)}>字段</Button>
                        </div>
                        <Table
                          bordered size="small" rowKey={(r: any) => r._bomRowKey || r.key}
                          dataSource={sortProcs(layeredBomRows.proc)}
                          columns={bomColumns('process', undefined, undefined, {
                            readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                            showScope: true,
                            onToggleExpand: (r: any) => handleToggleExpand(r, selectedEditContext, r._bomPath),
                          })}
                          pagination={false}
                          scroll={{ y: 360 }}
                          rowClassName={() => 'bom-row'}
                          expandable={{
                            expandedRowKeys: Object.keys(batchExpandedBom),
                            expandedRowRender: (record: any) => {
                              const cacheKey = record._bomRowKey || record.key;
                              const sub = batchExpandedBom[cacheKey];
                              if (!sub) return null;
                              const parentPath = record._bomPath || appendBomPath('', subBomPathCategory(record), record.key);
                              return renderBatchExpandedItems(
                                sub,
                                0,
                                (category, itemKey, path) => handleDeleteBatchExpandedItem(path, category, itemKey, selectedEditContext),
                                selectedEditContext,
                                parentPath,
                              );
                            },
                            expandIcon: () => null,
                            expandIconColumnIndex: -1,
                          }}
                        />
                      </div>
                    ),
                  },
                ]}
              />
            </div>
          )}
        </Card>
      </div>

      {/* 批量添加 BOM 弹窗 */}
      <Modal
        title={(() => {
          const scope = selectedProduct ? resolveGroupBomScope(selectedProduct, getDataOwner()) : null;
          return scope ? `编辑${scope.label}` : '编辑分层 BOM';
        })()}
        open={batchBomVisible}
        onCancel={() => { setBatchBomVisible(false); setBatchContextMenu(null); setBatchExpandedBom({}); setBatchNestedExpanded({}); setSubBomNestedExpanded({}); }}
        onOk={handleBatchBomConfirm}
        okText={selectedProduct?._colorGroup ? '保存颜色专属 BOM' : '保存公共 BOM'}
        width={1440}
        destroyOnClose
      >
        {(() => {
          const owner = getDataOwner();
          const scope = selectedProduct ? resolveGroupBomScope(selectedProduct, owner) : null;
          if (!scope) {
            return <div style={{ marginBottom: 8, padding: '6px 12px', background: '#fff2f0', border: '1px solid #ffccc7', borderRadius: 6, fontSize: 12, color: '#cf1322' }}>当前范围无效，无法保存分层 BOM。</div>;
          }
          const styleVariants = finishedProducts.filter(p => bomStyleValue(p) === scope.styleCode);
          if (scope.scope === 'common') {
            return (
              <div style={{ marginBottom: 8, padding: '6px 12px', background: '#e6f7ff', border: '1px solid #91d5ff', borderRadius: 6, fontSize: 12 }}>
                保存到「{scope.styleCode}」的<strong>货号公共 BOM</strong>，只保存一份并自动应用到该货号全部 {styleVariants.length} 个规格。这里只修改公共层，<strong>不会修改各颜色、各规格已有的专属物料和工序</strong>。
              </div>
            );
          }
          const colorVariants = styleVariants.filter(p => bomColorValue(p) === scope.color);
          const commonKey = bomStyleDatasetKey(scope.styleCode, owner);
          const commonBom = readBomLayer(commonKey);
          const commonCount = commonBom.semiProducts.length + commonBom.rawMaterials.length + commonBom.processes.length;
          return (
            <div style={{ marginBottom: 8, padding: '6px 12px', background: '#e6fffb', border: '1px solid #87e8de', borderRadius: 6, fontSize: 12 }}>
                保存到「{scope.styleCode} / {scope.color}」的<strong>颜色专属 BOM</strong>，只保存一份并自动应用到该颜色全部 {colorVariants.length} 个规格。这里只修改这个颜色的专属层，<strong>不会修改公共 BOM、其他颜色或规格专属项</strong>；公共 BOM 的 {commonCount} 项会自动继承。公共半成品可在操作列点“添加颜色专属BOM”，只给当前颜色扩展其内部组成。
            </div>
          );
        })()}
        <Tabs
          activeKey={batchBomActiveTab}
          onChange={setBatchBomActiveTab}
          items={[
            {
              key: 'semi', label: `半成品 (${bomSemiProducts.length + (batchEditContextNow?.scope === 'color' ? batchInheritedCommon.semiProducts.length : 0)})`,
              children: (
                <div onContextMenu={e => e.preventDefault()}>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                    <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => handleOpenBomSelect('semi')}>添加半成品</Button>
                    <Button size="small" icon={<SettingOutlined />} onClick={() => setBomFieldConfigVisible(true)}>字段</Button>
                  </div>
                  <Table bordered dataSource={[
                    ...(batchEditContextNow?.scope === 'color' ? batchInheritedCommon.semiProducts.map((item, index) => ({
                      ...item,
                      _bomReadOnly: true,
                      _bomScopeLabel: '公共继承',
                      _bomRowKey: `batch-common-semi:${item.key}:${index}`,
                      _bomPath: appendBomPath('', 'semi', item.key),
                    })) : []),
                    ...bomSemiProducts.map((item, index) => ({
                      ...item,
                      _bomReadOnly: false,
                      _bomScopeLabel: batchEditContextNow?.label || '专属',
                      _bomRowKey: `batch-own-semi:${item.key}:${index}`,
                      _bomPath: appendBomPath('', 'semi', item.key),
                    })),
                  ]} rowKey={(record: any) => record._bomRowKey || record.key} size="small" pagination={false} scroll={{ y: 300 }}
                    columns={bomColumns('semi', undefined, undefined, {
                      readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                      onAddBom: (r: any) => { void handleOpenSubBomEditor(r, batchEditContextNow, r._bomPath); },
                      onAddScopedBom: (r: any) => { void handleOpenSubBomEditor(r, batchEditContextNow, r._bomPath); },
                      scopedAddLabel: batchEditContextNow?.scope === 'color' ? `添加${batchEditContextNow.color}专属BOM` : '添加公共层专属BOM',
                      onToggleExpand: (r: any) => handleToggleExpand(r, batchEditContextNow, r._bomPath),
                      costLayers: loadLayersForEditContext(batchEditContextNow),
                    })}
                    expandable={{
                      expandedRowKeys: Object.keys(batchExpandedBom),
                      expandedRowRender: (record: any) => {
                        const sub = batchExpandedBom[record._bomRowKey || record.key];
                        if (!sub) return null;
                        const parentPath = record._bomPath || appendBomPath('', subBomPathCategory(record), record.key);
                        return renderBatchExpandedItems(
                          sub,
                          0,
                          (category, itemKey, path) => handleDeleteBatchExpandedItem(path, category, itemKey, batchEditContextNow),
                          batchEditContextNow,
                          parentPath,
                        );
                      },
                      expandIcon: () => null,
                      expandIconColumnIndex: -1,
                    }}
                    onRow={(record) => ({
                      onContextMenu: (e) => {
                        e.preventDefault(); e.stopPropagation();
                        if (!record._bomReadOnly) setBatchContextMenu({ x: e.clientX, y: e.clientY, record });
                      },
                    })}
                    locale={{ emptyText: <Empty description="暂无半成品" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }} />
                </div>
              ),
            },
            {
              key: 'raw', label: `原材料 (${bomRawMaterials.length + (batchEditContextNow?.scope === 'color' ? batchInheritedCommon.rawMaterials.length : 0)})`,
              children: (
                <div>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                    <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => handleOpenBomSelect('raw')}>添加原材料</Button>
                    <Button size="small" icon={<SettingOutlined />} onClick={() => setRawFieldConfigVisible(true)}>字段</Button>
                  </div>
                  <Table bordered dataSource={[
                    ...(batchEditContextNow?.scope === 'color' ? batchInheritedCommon.rawMaterials.map((item, index) => ({
                      ...item,
                      _bomReadOnly: true,
                      _bomScopeLabel: '公共继承',
                      _bomRowKey: `batch-common-raw:${item.key}:${index}`,
                      _bomPath: appendBomPath('', 'raw', item.key),
                    })) : []),
                    ...bomRawMaterials.map((item, index) => ({
                      ...item,
                      _bomReadOnly: false,
                      _bomScopeLabel: batchEditContextNow?.label || '专属',
                      _bomRowKey: `batch-own-raw:${item.key}:${index}`,
                      _bomPath: appendBomPath('', 'raw', item.key),
                    })),
                  ]} rowKey={(record: any) => record._bomRowKey || record.key} size="small" pagination={false} scroll={{ y: 200 }}
                    columns={bomColumns('raw', undefined, undefined, {
                      readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                      onAddBom: (r: any) => { void handleOpenSubBomEditor(r, batchEditContextNow, r._bomPath); },
                      onAddScopedBom: (r: any) => { void handleOpenSubBomEditor(r, batchEditContextNow, r._bomPath); },
                      scopedAddLabel: batchEditContextNow?.scope === 'color' ? `添加${batchEditContextNow.color}专属工艺` : '添加公共层工艺',
                      costLayers: loadLayersForEditContext(batchEditContextNow),
                    })}
                    expandable={{
                      expandedRowKeys: Object.keys(batchExpandedBom),
                      expandedRowRender: (record: any) => {
                        const sub = batchExpandedBom[record._bomRowKey || record.key];
                        if (!sub) return null;
                        const parentPath = record._bomPath || appendBomPath('', subBomPathCategory(record), record.key);
                        return renderBatchExpandedItems(
                          sub,
                          0,
                          (category, itemKey, path) => handleDeleteBatchExpandedItem(path, category, itemKey, batchEditContextNow),
                          batchEditContextNow,
                          parentPath,
                        );
                      },
                      expandIcon: () => null,
                      expandIconColumnIndex: -1,
                    }}
                    locale={{ emptyText: <Empty description="暂无原材料" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }} />
                </div>
              ),
            },
            {
              key: 'proc', label: `工序 (${bomProcesses.length})`,
              children: (
                <div>
                  <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => handleOpenBomSelect('process')} style={{ marginBottom: 8 }}>添加工序</Button>
                  <Table bordered dataSource={sortProcs(bomProcesses)} rowKey="key" size="small" pagination={false} scroll={{ y: 200 }} columns={bomColumns('process')} locale={{ emptyText: <Empty description="暂无工序" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }} />
                </div>
              ),
            },
          ]}
        />
        <div style={{ marginTop: 8, textAlign: 'right' }}>
          <Text strong>本层成本合计：¥{totalCost.toFixed(2)}</Text>
        </div>
      </Modal>

      {/* 历史 BOM 分层整理预览：只预览，确认后才写入公共/颜色/规格三层 */}
      <Modal
        title={`整理历史 BOM — ${bomMigrationPreview?.styleCode || ''}`}
        open={Boolean(bomMigrationPreview)}
        onCancel={() => setBomMigrationPreview(null)}
        onOk={handleConfirmBomMigration}
        okText="确认整理为三层 BOM"
        cancelText="暂不整理"
        okButtonProps={{ disabled: !bomMigrationPreview?.plan?.valid }}
        width={860}
        destroyOnClose
      >
        {bomMigrationPreview && (() => {
          const { plan } = bomMigrationPreview;
          const itemNames = (bom: BomData) => [
            ...(bom.semiProducts || []).map((i: any) => productStoredShortName(i) || i.code || i.key || '半成品'),
            ...(bom.rawMaterials || []).map((i: any) => productStoredShortName(i) || i.code || i.key || '原材料'),
            ...(bom.processes || []).map((i: any) => i.name || i.code || i.key || '工序'),
          ];
          const rows: any[] = [
            {
              key: 'common',
              scope: '货号公共 BOM',
              applies: '全部规格共用',
              count: plan.stats.commonItems,
              names: itemNames(plan.common),
            },
            ...Object.entries(plan.colors).map(([color, bom]) => ({
              key: `color-${color}`,
              scope: `${color} 颜色专属 BOM`,
              applies: `仅 ${color} 的所有尺码`,
              count: itemNames(bom).length,
              names: itemNames(bom),
            })),
            {
              key: 'spec',
              scope: '规格专属 BOM',
              applies: '只属于单个尺码/规格的差异项',
              count: plan.stats.specItems,
              names: [],
            },
          ];
          return (
            <div>
              <div style={{ marginBottom: 12, padding: '8px 12px', background: '#fffbe6', border: '1px solid #ffe58f', borderRadius: 6, fontSize: 12, lineHeight: 1.8 }}>
                共检查 <strong>{plan.stats.variantCount}</strong> 个规格、<strong>{plan.stats.colorCount}</strong> 个颜色。整理规则：全部规格完全相同的项目放进公共层；同一颜色所有尺码相同但其他颜色不同的项目放进颜色专属层；其余留在各自规格专属层。数量不同的项目不会强行提取。
                <br />确认前系统已逐个规格核对“迁移前后生效 BOM 一致”，任何规格不一致都会禁止写入。
              </div>
              <Table
                size="small"
                bordered
                pagination={false}
                dataSource={rows}
                columns={[
                  { title: '保存层级', dataIndex: 'scope', width: 180 },
                  { title: '适用范围', dataIndex: 'applies', width: 210 },
                  { title: '项目数', dataIndex: 'count', width: 80, align: 'center' as const },
                  {
                    title: '提取/保留内容',
                    dataIndex: 'names',
                    render: (names: string[]) => {
                      if (!names.length) return <Text type="secondary">各规格自己的特殊、数量不同项目留在原规格，详见各规格 BOM</Text>;
                      return names.join('、');
                    },
                  },
                ]}
              />
              <div style={{ marginTop: 10, fontSize: 12, color: '#8c8c8c' }}>
                确认后只重组 BOM 的归属层，各规格实际物料、数量、价格和成本保持原值；原规格专属 BOM 中有移出到公共/颜色层的项目时会从该规格层移除，避免重复计算。
              </div>
              {plan.warnings.length > 0 && (
                <div style={{ marginTop: 8, color: '#cf1322', fontSize: 12 }}>
                  {plan.warnings.map((warning, index) => <div key={index}>{warning}</div>)}
                </div>
              )}
            </div>
          );
        })()}
      </Modal>

      {/* 子BOM编辑弹窗栈：复用批量添加BOM组件布局，每层位置错开以区分上下层弹窗，操作列可继续下钻 */}
      {subBomEditorStack.map((lv, idx) => {
        const setters = {
          semi: (fn: any) => setSubBomEditorStack(prev => prev.map((l, i) => i === idx ? { ...l, semi: fn(l.semi) } : l)),
          raw: (fn: any) => setSubBomEditorStack(prev => prev.map((l, i) => i === idx ? { ...l, raw: fn(l.raw) } : l)),
          process: (fn: any) => setSubBomEditorStack(prev => prev.map((l, i) => i === idx ? { ...l, proc: fn(l.proc) } : l)),
        };
        const deleteScopedChild = (parentPath: string, category: string, itemKey: string) => {
          const field = category === '半成品' ? 'semiProducts' : category === '原材料' ? 'rawMaterials' : 'processes';
          persistContextSubBom(lv.ctx, parentPath, current => ({
            ...current,
            [field]: (current[field] || []).filter((it: any) => it.key !== itemKey),
          }));
          if (category === '半成品' || category === '原材料') {
            pruneContextSubBomDescendants(
              lv.ctx,
              appendBomPath(parentPath, category === '半成品' ? 'semi' : 'raw', itemKey),
            );
          }
          refreshScopedCosts(lv.ctx);
          setSubBomEditorStack(prev => prev.map((l, _i) => ({ ...l, expanded: {} })));
          setBatchNestedExpanded({});
          message.success(`已删除${lv.ctx.label}中的专属子项`);
        };
        const opCol = {
          title: '操作', width: 230, align: 'center' as const,
          render: (_: any, record: any) => {
            const cacheKey = record._bomRowKey || record.key;
            const recordPath = record._bomPath || appendBomPath(lv.path, subBomPathCategory(record), record.key);
            const isProcessRow = record._bomEditCategory === 'proc';
            return (
              <div style={{ display: 'flex', gap: 4, justifyContent: 'center' }}>
                {!isProcessRow && <Button size="small" type="link" icon={<ApartmentOutlined />} onClick={() => { void handlePushSubBomEditor(record, lv.ctx, recordPath); }}>添加BOM</Button>}
                {!isProcessRow && <Button size="small" type="link" icon={(lv.expanded || {})[cacheKey] ? <MinusSquareOutlined /> : <PlusSquareOutlined />} onClick={() => {
                  setSubBomEditorStack(prev => prev.map((l, i) => {
                    if (i !== idx) return l;
                    const expanded = { ...(l.expanded || {}) } as Record<string, any>;
                    if (expanded[cacheKey]) delete expanded[cacheKey];
                    else expanded[cacheKey] = annotateSubBomForContext(resolveSubBomInContext(record.key, recordPath, l.ctx), l.ctx);
                    return { ...l, expanded };
                  }));
                }}>{(lv.expanded || {})[cacheKey] ? '收起' : '展开'}</Button>}
                {record._bomReadOnly ? <Tag style={{ margin: 0 }}>继承只读</Tag> : (
                  <Popconfirm
                    title="确认删除"
                    description={`仅删除${lv.ctx.label}中的补充项「${record.name || record.shortName || ''}」，不影响公共默认子 BOM`}
                    onConfirm={() => {
                      const field = record._bomEditCategory === 'semi' ? 'semiProducts' : record._bomEditCategory === 'raw' ? 'rawMaterials' : 'processes';
                      persistContextSubBom(lv.ctx, lv.path, current => ({
                        ...current,
                        [field]: (current[field] || []).filter((it: any) => it.key !== record.key),
                      }));
                      if (field !== 'processes') {
                        pruneContextSubBomDescendants(
                          lv.ctx,
                          appendBomPath(lv.path, field === 'semiProducts' ? 'semi' : 'raw', record.key),
                        );
                      }
                      setSubBomEditorStack(prev => prev.map((l, i) => i === idx ? {
                        ...l,
                        semi: (l.semi || []).filter((it: any) => !(field === 'semiProducts' && it.key === record.key)),
                        raw: (l.raw || []).filter((it: any) => !(field === 'rawMaterials' && it.key === record.key)),
                        proc: (l.proc || []).filter((it: any) => !(field === 'processes' && it.key === record.key)),
                        expanded: {},
                      } : l));
                      refreshScopedCosts(lv.ctx);
                      setBatchNestedExpanded({});
                      message.success(`已删除${lv.ctx.label}中的补充项`);
                    }}
                    okText="确定"
                    cancelText="取消"
                    okType="danger"
                  >
                    <Button size="small" type="link" danger icon={<DeleteOutlined />}>删除</Button>
                  </Popconfirm>
                )}
              </div>
            );
          },
        };
        const expandableCfg = {
          expandedRowKeys: Object.keys(lv.expanded || {}),
          expandedRowRender: (record: any) => {
            const cacheKey = record._bomRowKey || record.key;
            const sub = (lv.expanded || {})[cacheKey];
            if (!sub) return null;
            const recordPath = record._bomPath || appendBomPath(lv.path, subBomPathCategory(record), record.key);
            return (
              <div style={{ padding: '4px 0' }}>
                {renderBatchExpandedItems(
                  sub,
                  0,
                  (category, itemKey, path) => deleteScopedChild(path, category, itemKey),
                  lv.ctx,
                  recordPath,
                )}
              </div>
            );
          },
          expandIcon: () => null,
          expandIconColumnIndex: -1,
        };
        const baseRows = (items: any[], category: 'semi' | 'raw' | 'proc') => (items || []).map((item, index) => ({
          ...item,
          _bomReadOnly: true,
          _bomScopeLabel: '继承只读',
          _bomEditCategory: category,
          _bomRowKey: `sub-base-${idx}-${category}:${item.key}:${index}`,
          _bomPath: category === 'proc' ? '' : appendBomPath(lv.path, category, item.key),
        }));
        const ownRows = (items: any[], category: 'semi' | 'raw' | 'proc') => (items || []).map((item, index) => ({
          ...item,
          _bomReadOnly: false,
          _bomScopeLabel: lv.ctx.label,
          _bomEditCategory: category,
          _bomRowKey: `sub-own-${idx}-${category}:${item.key}:${index}`,
          _bomPath: category === 'proc' ? '' : appendBomPath(lv.path, category, item.key),
        }));
        const baseSemiRows = baseRows(lv.baseSemi || [], 'semi');
        const ownSemiRows = ownRows(lv.semi || [], 'semi');
        const baseRawRows = baseRows(lv.baseRaw || [], 'raw');
        const ownRawRows = ownRows(lv.raw || [], 'raw');
        const baseProcRows = baseRows(lv.baseProc || [], 'proc');
        const ownProcRows = ownRows(lv.proc || [], 'proc');
        const openScopedSelect = (type: 'semi' | 'raw' | 'process') => {
          setBatchSubBomTarget(lv.target);
          setBatchSubBomContext({ ctx: lv.ctx, path: lv.path });
          handleOpenBomSelect(type);
        };
        return (
          <Modal
            key={`${lv.target?.key || ''}-${idx}`}
            title={`${lv.ctx.label}子 BOM — ${lv.target?.name || lv.target?.shortName || ''}`}
            open
            onCancel={() => {
              setSubBomEditorStack(prev => prev.slice(0, idx).map((l, i, arr) => (
                i === arr.length - 1 ? { ...l, expanded: {} } : l
              )));
              setBatchSubBomContext(null);
              setBatchNestedExpanded({});
              setSubBomNestedExpanded({});
            }}
            onOk={handleSubBomEditorSave}
            okText="保存 BOM"
            cancelText="取消"
            width={1200}
            zIndex={1050 + idx * 5}
            style={{ top: 150 + idx * 36, transform: `translateX(${110 + idx * 50}px)` }}
            destroyOnClose
          >
            <div style={{ marginBottom: 8, padding: '6px 12px', background: '#f6ffed', border: '1px solid #b7eb8f', borderRadius: 6, fontSize: 12 }}>
              当前编辑范围：<strong>{lv.ctx.label}</strong>。下方“继承只读”行来自半成品默认子 BOM 及更上层公共/颜色补充，不可在此修改；在这里新增或删除的子项仅作用于{lv.ctx.label}，不会修改半成品全局资料、公共 BOM 或其他颜色/规格。
            </div>
            <Tabs
              activeKey={lv.tab}
              onChange={v => setSubBomEditorStack(prev => prev.map((l, i) => i === idx ? { ...l, tab: v } : l))}
              items={(() => {
                const isRawTarget = String(lv.target?.code || '').startsWith('RAW-');
                const allTabs = [
                  {
                    key: 'semi', label: `半成品 (${baseSemiRows.length + ownSemiRows.length})`,
                    children: (
                      <div>
                        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openScopedSelect('semi')} style={{ marginBottom: 8 }}>添加{lv.ctx.label}半成品</Button>
                        <Table bordered dataSource={[...baseSemiRows, ...ownSemiRows]} rowKey={(r: any) => r._bomRowKey || r.key} size="small" pagination={false} scroll={{ y: 260 }}
                          columns={bomColumns('semi', setters, opCol, {
                            readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                            costLayers: loadLayersForEditContext(lv.ctx),
                            costBasePath: lv.path,
                          })}
                          expandable={expandableCfg}
                          locale={{ emptyText: <Empty description="暂无半成品" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }} />
                      </div>
                    ),
                  },
                  {
                    key: 'raw', label: `原材料 (${baseRawRows.length + ownRawRows.length})`,
                    children: (
                      <div>
                        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openScopedSelect('raw')} style={{ marginBottom: 8 }}>添加{lv.ctx.label}原材料</Button>
                        <Table bordered dataSource={[...baseRawRows, ...ownRawRows]} rowKey={(r: any) => r._bomRowKey || r.key} size="small" pagination={false} scroll={{ y: 220 }}
                          columns={bomColumns('raw', setters, opCol, {
                            readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                            costLayers: loadLayersForEditContext(lv.ctx),
                            costBasePath: lv.path,
                          })}
                          expandable={expandableCfg}
                          locale={{ emptyText: <Empty description="暂无原材料" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }} />
                      </div>
                    ),
                  },
                  {
                    key: 'proc', label: `工序 (${baseProcRows.length + ownProcRows.length})`,
                    children: (
                      <div>
                        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openScopedSelect('process')} style={{ marginBottom: 8 }}>添加{lv.ctx.label}工序</Button>
                        <Table bordered dataSource={sortProcs([...baseProcRows, ...ownProcRows])} rowKey={(r: any) => r._bomRowKey || r.key} size="small" pagination={false} scroll={{ y: 220 }}
                          columns={bomColumns('process', setters, opCol, {
                            readOnlyRow: (r: any) => Boolean(r._bomReadOnly),
                            costLayers: loadLayersForEditContext(lv.ctx),
                            costBasePath: lv.path,
                          })}
                          expandable={expandableCfg}
                          locale={{ emptyText: <Empty description="暂无工序" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }} />
                      </div>
                    ),
                  },
                ];
                // 原材料只允许添加工艺，隐藏半成品和原材料标签页
                return isRawTarget ? allTabs.filter(t => t.key === 'proc') : allTabs;
              })()}
            />
            <div style={{ marginTop: 8, textAlign: 'right' }}>
              <Text strong>成本合计：¥{calcSubBomLevelCost(lv).toFixed(2)}</Text>
            </div>
          </Modal>
        );
      })}

      {/* 批量BOM右键菜单 */}
      {batchContextMenu && (
        <div
          style={{ position: 'fixed', left: batchContextMenu.x, top: batchContextMenu.y, zIndex: 9999, background: '#fff', border: '1px solid #d9d9d9', borderRadius: 6, boxShadow: '0 3px 12px rgba(0,0,0,0.15)', padding: '4px 0', minWidth: 150 }}
          onClick={() => setBatchContextMenu(null)}
          onMouseLeave={() => setBatchContextMenu(null)}
        >
          <div style={{ padding: '4px 12px', fontSize: 12, color: '#999', borderBottom: '1px solid #f0f0f0', marginBottom: 2 }}>{batchContextMenu.record.name}</div>
          <div style={{ padding: '6px 12px', cursor: 'pointer', fontSize: 13 }} onMouseEnter={e => (e.currentTarget.style.background = '#f5f5f5')} onMouseLeave={e => (e.currentTarget.style.background = 'transparent')} onClick={() => {
            const rec = batchContextMenu.record;
            void handleOpenSubBomEditor(rec, batchEditContextNow, rec._bomPath).then(() => {
              setSubBomEditorStack(prev => prev.map((l, i) => i === prev.length - 1 ? { ...l, tab: 'semi' } : l));
            });
          }}>
            <ApartmentOutlined style={{ marginRight: 8, color: '#1890ff' }} />添加半成品
          </div>
          <div style={{ padding: '6px 12px', cursor: 'pointer', fontSize: 13 }} onMouseEnter={e => (e.currentTarget.style.background = '#f5f5f5')} onMouseLeave={e => (e.currentTarget.style.background = 'transparent')} onClick={() => {
            const rec = batchContextMenu.record;
            void handleOpenSubBomEditor(rec, batchEditContextNow, rec._bomPath).then(() => {
              setSubBomEditorStack(prev => prev.map((l, i) => i === prev.length - 1 ? { ...l, tab: 'raw' } : l));
            });
          }}>
            <DatabaseOutlined style={{ marginRight: 8, color: '#52c41a' }} />添加原材料
          </div>
          <div style={{ padding: '6px 12px', cursor: 'pointer', fontSize: 13 }} onMouseEnter={e => (e.currentTarget.style.background = '#f5f5f5')} onMouseLeave={e => (e.currentTarget.style.background = 'transparent')} onClick={() => {
            const rec = batchContextMenu.record;
            void handleOpenSubBomEditor(rec, batchEditContextNow, rec._bomPath).then(() => {
              setSubBomEditorStack(prev => prev.map((l, i) => i === prev.length - 1 ? { ...l, tab: 'proc' } : l));
            });
          }}>
            <ToolOutlined style={{ marginRight: 8, color: '#fa8c16' }} />添加工序
          </div>
        </div>
      )}

      {/* BOM 选择弹窗 */}
      <Modal
        title={`${batchSubBomTarget ? `为「${batchSubBomTarget.name}」` : newSemiBomMode ? '为新半成品' : ''}选择${bomSelectType === 'semi' ? '半成品' : bomSelectType === 'raw' ? '原材料' : '工序'}`}
        open={bomSelectVisible}
        onOk={handleConfirmBomSelect}
        onCancel={() => { setBomSelectVisible(false); setBatchSubBomTarget(null); setBatchSubBomContext(null); setNewSemiBomMode(false); }}
        okText={`添加 (${bomSelectKeys.length})`}
        width={1000}
        zIndex={newSemiBomMode ? 1300 : 1100}
        destroyOnClose
      >
        {/* 子BOM/新半成品模式：类型切换按钮 */}
        {(batchSubBomTarget || newSemiBomMode) && (
          <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
            <Button size="small" type={bomSelectType === 'semi' ? 'primary' : 'default'} icon={<ApartmentOutlined />} onClick={() => handleOpenBomSelect('semi')}>半成品</Button>
            <Button size="small" type={bomSelectType === 'raw' ? 'primary' : 'default'} icon={<DatabaseOutlined />} onClick={() => handleOpenBomSelect('raw')}>原材料</Button>
            <Button size="small" type={bomSelectType === 'process' ? 'primary' : 'default'} icon={<ToolOutlined />} onClick={() => handleOpenBomSelect('process')}>工序</Button>
          </div>
        )}
        {/* 工具栏：搜索 + 新增按钮 */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          {bomSelectType !== 'process' && (
            <>
              <Input size="small" placeholder="商品简称" value={bomSelectQName} onChange={e => setBomSelectQName(e.target.value)} onPressEnter={handleBomSelectMultiSearch} style={{ width: 130, flexShrink: 0 }} allowClear />
              <Input size="small" placeholder="款式编码" value={bomSelectQStyle} onChange={e => setBomSelectQStyle(e.target.value)} onPressEnter={handleBomSelectMultiSearch} style={{ width: 110, flexShrink: 0 }} allowClear />
              <Input size="small" placeholder="商品编码" value={bomSelectQCode} onChange={e => setBomSelectQCode(e.target.value)} onPressEnter={handleBomSelectMultiSearch} style={{ width: 130, flexShrink: 0 }} allowClear />
              <Input size="small" placeholder="供应商" value={bomSelectQSupplier} onChange={e => setBomSelectQSupplier(e.target.value)} onPressEnter={handleBomSelectMultiSearch} style={{ width: 110, flexShrink: 0 }} allowClear />
            </>
          )}
          {bomSelectType === 'process' && (
            <Select size="small" value={bomSelectField} onChange={v => setBomSelectField(v)} style={{ width: 90, flexShrink: 0 }}>
              <Select.Option value="name">名称</Select.Option>
              <Select.Option value="code">编码</Select.Option>
            </Select>
          )}
          {bomSelectType === 'process' && (
            <Input
              size="small"
              prefix={<SearchOutlined />}
              placeholder="输入关键词搜索..."
              value={bomSelectSearch}
              onChange={e => setBomSelectSearch(e.target.value)}
              onPressEnter={handleBomSelectSearch}
              style={{ flex: 1 }}
              allowClear
            />
          )}
          <Button size="small" type="primary" icon={<SearchOutlined />} onClick={bomSelectType === 'process' ? handleBomSelectSearch : handleBomSelectMultiSearch}>查询</Button>
          {bomSelectType === 'semi' && !newSemiBomMode && (
            <Button size="small" icon={<PlusOutlined />} onClick={() => {
              setNewSemiName(''); setNewSemiCode(''); setNewSemiPrice(undefined); setNewSemiUnit('件');
              // 自动计算BOM层级：子BOM编辑器中取父级+1，否则默认1级
              const _autoLevel = subBomEditorStack.length > 0 ? String((Number(subBomEditorStack[subBomEditorStack.length - 1].target?.level) || subBomEditorStack.length) + 1) : (batchSubBomTarget ? String((Number(batchSubBomTarget.level) || 1) + 1) : '1');
              setNewSemiStyleCode(''); setNewSemiLevel(_autoLevel); setNewSemiBomItems([]);
              setSemiEditKey(null); setNewSemiImage(''); setNewSemiSupplier('');
              setNewSemiVisible(true);
            }}>新增半成品</Button>
          )}
          {bomSelectType === 'semi' && !newSemiBomMode && (
            <Tooltip title="复制勾选的半成品快速创建新半成品（含图片与物料清单），创建后弹窗编辑修改不同处">
              <Button size="small" icon={<CopyOutlined />} disabled={bomSelectKeys.length === 0} onClick={handleCopyCreateSemi}>复制并创建{bomSelectKeys.length > 0 ? `(${bomSelectKeys.length})` : ''}</Button>
            </Tooltip>
          )}
          {bomSelectType === 'raw' && (
            <Button size="small" icon={<PlusOutlined />} onClick={() => {
              setBomRawBatchVisible(true);
            }}>新增原材料</Button>
          )}
          {bomSelectType === 'process' && (
            <Button size="small" icon={<PlusOutlined />} onClick={() => {
              setNewProcId(''); setNewProcName(''); setNewProcType(undefined); setNewProcLaborPrice(undefined);
              setNewProcTimeQuota(undefined); setNewProcSetupTime(undefined); setNewProcEquipment('');
              setNewProcStatus(undefined); setNewProcPerson(undefined); setNewProcRemark('');
              setNewProcVisible(true);
            }}>新增工序</Button>
          )}
        </div>
        <Table
          bordered
          size="small"
          rowKey="key"
          dataSource={bomSelectData.filter((d: any) => {
            // 半成品/原材料：四字段已应用态 AND 组合模糊匹配（回车/点查询才生效）
            if (bomSelectType !== 'process') {
              const qn = safeSearchText(bomSelectAppliedQ.name);
              if (qn && !safeSearchText(`${productStoredShortName(d)} ${cleanProductShortName(d?.name, d?.productCode)}`).includes(qn)) return false;
              const qs = safeSearchText(bomSelectAppliedQ.style);
              if (qs && !safeSearchText(d?.styleCode).includes(qs)) return false;
              const qc = safeSearchText(bomSelectAppliedQ.code);
              if (qc && !safeSearchText(d?.productCode || d?.code).includes(qc)) return false;
              const qp = safeSearchText(bomSelectAppliedQ.supplier);
              if (qp && !safeSearchText(d?.supplierName || d?.supplier).includes(qp)) return false;
              return true;
            }
            if (!safeText(bomSelectAppliedSearch).trim()) return true;
            const q = safeSearchText(bomSelectAppliedSearch);
            const field = bomSelectAppliedField;
            if (field === 'name') {
              return safeSearchText(`${productStoredShortName(d)} ${cleanProductShortName(d?.name, d?.productCode)} ${d?.processName || ''}`).includes(q);
            } else if (field === 'code') {
              return safeSearchText(d?.productCode || d?.processCode || d?.code).includes(q);
            }
            return true;
          })}
          columns={bomSelectType === 'process' ? [
            { title: '工序名称', dataIndex: 'processName', render: (v: any, r: any) => v || r.name || '—' },
            { title: '工序编号', dataIndex: 'processCode', render: (v: any, r: any) => v || r.id || r.code || '—' },
            { title: '价格', dataIndex: 'price', width: 100, render: (v: any) => `¥${(Number(v) || 0).toFixed(2)}` },
          ] : [
            { title: '商品简称', dataIndex: 'shortName', render: (v: any) => v || '' },
            { title: '款式编码', dataIndex: 'styleCode', width: 100, render: (v: string) => v || '—' },
            { title: '商品编码', dataIndex: 'productCode', width: 120 },
            { title: '颜色', dataIndex: 'color', width: 80, render: (v: string) => v || '—' },
            { title: '规格', dataIndex: 'spec', width: 80, render: (v: string) => v || '—' },
            { title: '层级', dataIndex: 'level', width: 60, align: 'center' as const, render: (v: any) => v ? <Tag color="blue">{v}</Tag> : '—' },
            { title: '单位', dataIndex: 'unit', width: 60, align: 'center' as const, render: (v: string) => v || '—' },
            { title: '供应商', dataIndex: 'supplierName', width: 110, render: (v: string, r: any) => v || r.supplier || '—' },
            { title: '成本价', dataIndex: 'costPrice', width: 90, render: (v: any, r: any) => {
              // 半成品优先从子BOM计算成本价
              let price = Number(v) || 0;
              if (bomSelectType === 'semi') {
                const subBom = loadBom(r.key);
                const calc = (items: any[]) => items.reduce((s: number, i: any) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);
                const bomCost = calc(subBom.semiProducts || []) + calc(subBom.rawMaterials || []) + calc(subBom.processes || []);
                if (bomCost > 0) price = bomCost;
              }
              return `¥${price.toFixed(2)}`;
            } },
            { title: '操作', width: 70, align: 'center' as const, render: (_: any, r: any) => <Button size="small" type="link" icon={<EditOutlined />} onClick={() => openSemiEditForm(r)}>编辑</Button> },
          ]}
          rowSelection={{
            selectedRowKeys: bomSelectKeys,
            onChange: (keys) => setBomSelectKeys(keys),
          }}
          tableLayout="fixed"
          scroll={{ y: 360, x: 980 }}
          pagination={{ defaultPageSize: 10, showSizeChanger: true, showTotal: t => `共 ${t} 条` }}
        />
      </Modal>

      {/* 新增半成品弹窗（布局参考设计图：商品简称/款式编码/商品编码 + 层级/添加BOM + 物料清单） */}
      <Modal
        title={semiEditKey ? '编辑半成品' : '新增半成品'}
        open={newSemiVisible}
        onOk={handleConfirmNewSemi}
        onCancel={() => { setSemiEditKey(null); setNewSemiVisible(false); setNewSemiBomItems([]); setNewSemiImage(''); setNewSemiMoldNumber(''); setNewSemiSupplier(''); }}
        okText={semiEditKey ? '保存修改' : '创建'}
        cancelText="取消"
        width={960}
        zIndex={1200}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {semiEditKey && (
            <div style={{ padding: '6px 12px', background: '#e6f7ff', border: '1px solid #91d5ff', borderRadius: 6, fontSize: 12 }}>
              正在编辑半成品：修改不同处后点击“保存修改”覆盖保存（含图片与物料清单）
            </div>
          )}
          {/* 第一行：商品简称 / 款式编码 / 商品编码 */}
          <Row gutter={12}>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>商品简称 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input size="small" placeholder="商品简称" value={newSemiName} onChange={e => setNewSemiName(e.target.value)} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>款式编码 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input size="small" placeholder="款式编码" value={newSemiStyleCode} onChange={e => setNewSemiStyleCode(e.target.value)} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>商品编码 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Space.Compact style={{ width: '100%' }}>
                <Input size="small" placeholder="请输入商品编码" value={newSemiCode} onChange={e => setNewSemiCode(e.target.value)} style={{ flex: 1 }} />
                <Tooltip title="随机生成唯一编码">
                  <Button size="small" icon={<ReloadOutlined />} onClick={generateRandomSemiCode} />
                </Tooltip>
              </Space.Compact>
            </Col>
          </Row>
          {/* 第二行：层级 / 单位 / 成本价 / 添加BOM */}
          <Row gutter={12} align="bottom">
            <Col span={6}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>层级</div>
              <Input size="small" placeholder="如：1" value={newSemiLevel} onChange={e => setNewSemiLevel(e.target.value)} />
            </Col>
            <Col span={4}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>单位</div>
              <AutoComplete
                size="small"
                value={newSemiUnit}
                onChange={v => setNewSemiUnit(String(v || ''))}
                options={newSemiUnitOptions}
                placeholder="选择或输入单位"
                filterOption={(input, option) =>
                  String(option?.value || '').toLowerCase().includes(input.trim().toLowerCase())
                }
                style={{ width: '100%' }}
                allowClear
              />
            </Col>
            <Col span={6}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>成本价</div>
              <InputNumber size="small" placeholder="成本价" value={newSemiPrice} onChange={v => setNewSemiPrice(v ?? undefined)} min={0} step={0.01} style={{ width: '100%' }} />
            </Col>
            <Col span={8} style={{ textAlign: 'right' }}>
              <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => { setNewSemiBomMode(true); handleOpenBomSelect('semi'); }}>添加BOM</Button>
            </Col>
          </Row>
          {/* 模具编号 / 供应商 */}
          <Row gutter={12}>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>模具编号</div>
              <Input size="small" placeholder="点击选择模具" value={newSemiMoldNumber} readOnly
                onClick={() => setNewSemiMoldPickerVisible(true)} style={{ cursor: 'pointer' }} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>供应商</div>
              <Input size="small" placeholder="供应商" value={newSemiSupplier} onChange={e => setNewSemiSupplier(e.target.value)} />
            </Col>
          </Row>
          {/* 图片上传（点击/粘贴/拍照） */}
          <Row gutter={12}>
            <Col span={24}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>图片（点击/粘贴/拍照）</div>
              {renderBomImgUpload(newSemiImage, setNewSemiImage, 'semi')}
            </Col>
          </Row>
          {/* 物料清单区域 */}
          <div style={{ border: '1px solid #d9d9d9', borderRadius: 4, padding: 10, minHeight: 240, background: '#fafafa' }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8, color: '#1a2b45' }}>物料清单</div>
            <Table
              bordered
              size="small"
              rowKey={(r: any) => `${r.type}-${r.key}`}
              dataSource={newSemiBomItems}
              pagination={false}
              tableLayout="fixed"
              scroll={{ y: 200, x: 940 }}
              columns={[
                { title: '商品简称', dataIndex: 'shortName', render: (v: string) => v || '' },
                { title: '商品编码', dataIndex: 'code', width: 110, render: (v: string, r: any) => v || r.productCode || '—' },
                { title: '供应商', dataIndex: 'supplierName', width: 100, render: (v: string, r: any) => v || r.supplier || '—' },
                { title: '类型', dataIndex: 'type', width: 70, align: 'center' as const, render: (t: string) => <Tag color={t === 'semi' ? 'blue' : t === 'raw' ? 'green' : 'orange'}>{t === 'semi' ? '半成品' : t === 'raw' ? '原材料' : '工序'}</Tag> },
                { title: '层级', dataIndex: 'level', width: 50, align: 'center' as const, render: (v: any) => v || '—' },
                { title: '单价', dataIndex: 'price', width: 80, render: (v: any) => `¥${(Number(v) || 0).toFixed(2)}` },
                { title: '单位/生产数量', dataIndex: 'perMeterQty', width: 110, render: (v: any, r: any, idx: number) => (
                  <InputNumber size="small" min={0} step={0.1} precision={5} value={v || undefined} style={{ width: 90 }} placeholder="选填"
                    onChange={val => {
                      const perMeter = val || 0;
                      const newQty = perMeter > 0 ? 1 / perMeter : (Number(r.qty) || 1);
                      setNewSemiBomItems(prev => prev.map((item, i) => i === idx ? { ...item, perMeterQty: perMeter, qty: perMeter > 0 ? newQty : (item.qty || 1) } : item));
                    }} />
                ) },
                { title: '数量', dataIndex: 'qty', width: 90, render: (v: any, _: any, idx: number) => (
                  <InputNumber size="small" min={0.00001} step={0.1} precision={5} value={v || 1} style={{ width: 75 }}
                    onChange={val => setNewSemiBomItems(prev => prev.map((item, i) => i === idx ? { ...item, qty: val || 1 } : item))} />
                ) },
                { title: '小计', width: 80, render: (_: any, r: any) => `¥${((Number(r.price) || 0) * (Number(r.qty) || 1)).toFixed(2)}` },
                { title: '操作', width: 100, align: 'center' as const, render: (_: any, r: any, idx: number) => (
                  <Space size="small">
                    {(r.type === 'semi' || r.type === 'raw') && (
                      <Tooltip title="添加工序">
                        <Button size="small" type="link" icon={<ToolOutlined />} style={{ color: '#fa8c16', padding: '0 4px' }}
                          onClick={() => { setNewSemiBomMode(true); handleOpenBomSelect('process'); }} />
                      </Tooltip>
                    )}
                    <Button size="small" danger icon={<DeleteOutlined />} onClick={() => setNewSemiBomItems(prev => prev.filter((_, i) => i !== idx))} />
                  </Space>
                ) },
              ]}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={'暂无物料，点击“添加BOM”按钮添加'} /> }}
            />
          </div>
        </div>
      </Modal>

      {/* 新增原材料弹窗（布局参考设计图：商品简称/款式编码/商品编码 + 供应商/单位/采购价） */}
      <Modal
        title="新增原材料"
        open={newRawVisible}
        onOk={handleConfirmNewRaw}
        onCancel={() => { setNewRawVisible(false); setNewRawMoldNumber(''); }}
        okText="创建"
        cancelText="取消"
        width={760}
        zIndex={newSemiBomMode ? 1400 : 1200}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Row gutter={12}>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>商品简称 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input size="small" placeholder="商品简称" value={newRawName} onChange={e => setNewRawName(e.target.value)} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>款式编码 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Space.Compact style={{ width: '100%' }}>
                <Input size="small" placeholder="款式编码" value={newRawStyleCode} onChange={e => setNewRawStyleCode(e.target.value)} style={{ flex: 1 }} />
                <Tooltip title="随机生成款式编码">
                  <Button size="small" icon={<ReloadOutlined />} onClick={generateRandomRawStyleCode} />
                </Tooltip>
              </Space.Compact>
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>商品编码 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Space.Compact style={{ width: '100%' }}>
                <Input size="small" placeholder="留空自动生成" value={newRawCode} onChange={e => setNewRawCode(e.target.value)} style={{ flex: 1 }} />
                <Tooltip title="随机生成唯一编码">
                  <Button size="small" icon={<ReloadOutlined />} onClick={generateRandomRawCode} />
                </Tooltip>
              </Space.Compact>
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>供应商 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input size="small" placeholder="点击选择供应商" value={newRawSupplier} readOnly
                style={{ cursor: 'pointer' }}
                onClick={() => { setRawSupplierPickSearch(''); setRawSupplierPickVisible(true); }} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>单位 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input size="small" placeholder="如：米/件/个" value={newRawUnit} onChange={e => setNewRawUnit(e.target.value)} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>采购价 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <InputNumber size="small" placeholder="采购价（即成本价）" value={newRawPrice} onChange={v => setNewRawPrice(v ?? undefined)} min={0} step={0.01} style={{ width: '100%' }} />
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>颜色</div>
              <Input size="small" placeholder="如：黑色/白色" value={newRawColor} onChange={e => setNewRawColor(e.target.value)} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>规格</div>
              <Input size="small" placeholder="如：1.4mm/50m卷" value={newRawSpec} onChange={e => setNewRawSpec(e.target.value)} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>模具编号</div>
              <Input size="small" placeholder="点击选择模具" value={newRawMoldNumber} readOnly
                onClick={() => setNewRawMoldPickerVisible(true)} style={{ cursor: 'pointer' }} />
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={24}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>图片（点击/粘贴/拍照）</div>
              {renderBomImgUpload(newRawImage, setNewRawImage, 'raw')}
            </Col>
          </Row>
        </div>
      </Modal>

      {/* 供应商选择弹窗（采购平台供应商列表） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><SearchOutlined style={{ marginRight: 8 }} />选择供应商（采购平台供应商列表）</span>}
        open={rawSupplierPickVisible}
        onCancel={() => setRawSupplierPickVisible(false)}
        footer={[<Button key="close" onClick={() => setRawSupplierPickVisible(false)}>关闭</Button>]}
        width={640}
        zIndex={newSemiBomMode ? 1500 : 1300}
        destroyOnClose
      >
        <Input.Search
          placeholder="搜索供应商名称/简称"
          allowClear
          value={rawSupplierPickSearch}
          onChange={e => setRawSupplierPickSearch(e.target.value)}
          style={{ marginBottom: 12 }}
        />
        {supplierOptions.length === 0 ? (
          <Empty description="采购平台暂无供应商，请先通过下方按钮新增" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <Table
            size="small"
            rowKey="id"
            bordered
            pagination={{ pageSize: 8, size: 'small' }}
            dataSource={supplierOptions.filter(s => {
              const q = rawSupplierPickSearch.trim();
              return !q || (s.supplierName || '').includes(q) || (s.shortName || '').includes(q);
            })}
            columns={[
              { title: '供应商名称', dataIndex: 'supplierName', key: 'supplierName' },
              { title: '简称', dataIndex: 'shortName', key: 'shortName', width: 120, render: (v: string) => v || '—' },
              {
                title: '操作', key: 'op', width: 80, render: (_: any, s: any) => (
                  <Button size="small" type="primary" onClick={() => {
                    setNewRawSupplier(s.supplierName);
                    setRawSupplierPickVisible(false);
                  }}>选择</Button>
                ),
              },
            ]}
            onRow={(s: any) => ({
              style: { cursor: 'pointer' },
              onClick: () => {
                setNewRawSupplier(s.supplierName);
                setRawSupplierPickVisible(false);
              },
            })}
          />
        )}
        <Divider style={{ margin: '8px 0 4px' }} />
        <div style={{ textAlign: 'center' }}>
          <Button size="small" type="link" icon={<PlusOutlined />} onClick={() => { setQuickAddSupplierVisible(true); quickAddSupplierForm.resetFields(); }}>
            快速新增供应商
          </Button>
        </div>
      </Modal>

      {/* 新增供应商弹窗 */}
      <Modal
        title={<span style={{ color: PRIMARY }}><PlusOutlined style={{ marginRight: 8 }} />新增供应商</span>}
        open={quickAddSupplierVisible}
        onCancel={() => { setQuickAddSupplierVisible(false); quickAddSupplierForm.resetFields(); }}
        onOk={() => {
          quickAddSupplierForm.validateFields().then(values => {
            const dataOwner = getDataOwner();
            const supplierKey = 'purchaser_suppliers_' + dataOwner;
            const now = new Date();
            const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
            const newSupplier: any = {
              id: `SP-${Date.now()}`,
              supplierName: values.supplierName.trim(),
              shortName: values.shortName?.trim() || '',
              contactPerson: values.contactPerson || '',
              contactPhone: values.contactPhone || '',
              email: values.email || '',
              province: values.province || '',
              city: values.city || '',
              district: values.district || '',
              address: values.address || '',
              cooperationStatus: 'pending',
              addedDate: dateStr,
              remark: values.remark || '',
            };
            try {
              const current = JSON.parse(localStorage.getItem(supplierKey) || '[]');
              localStorage.setItem(supplierKey, JSON.stringify([newSupplier, ...current]));
              const token = Array.from({ length: 32 }, () => 'abcdef0123456789'[Math.floor(Math.random() * 16)]).join('');
              const username = localStorage.getItem('username') || 'admin';
              const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
              const currentUser = users.find((u: any) => u.username === username);
              const cooperationTokens: any[] = JSON.parse(localStorage.getItem('cooperation_tokens') || '[]');
              cooperationTokens.push({
                token,
                purchaserName: username,
                purchaserCompany: currentUser?.companyName || username,
                purchaserContact: currentUser?.contactPerson || '',
                purchaserPhone: currentUser?.phone || '',
                supplierName: values.supplierName.trim(),
                supplierId: newSupplier.id,
                purchaserSupplierEntryId: newSupplier.id,
                status: 'pending',
                createdAt: dateStr,
              });
              localStorage.setItem('cooperation_tokens', JSON.stringify(cooperationTokens));
              setSupplierOptions(prev => [...prev, newSupplier]);
              setNewRawSupplier(values.supplierName.trim());
              message.success(`供应商「${values.supplierName.trim()}」已添加，合作链接已生成`);
              setQuickAddSupplierVisible(false);
              quickAddSupplierForm.resetFields();
            } catch { message.error('创建失败'); }
          });
        }}
        okText="确认添加并生成合作链接"
        cancelText="取消"
        width={600}
        zIndex={1400}
        destroyOnClose
      >
        <Form autoComplete="off" form={quickAddSupplierForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item name="supplierName" label="供应商名称" rules={[{ required: true, message: '请输入供应商名称' }]}>
            <Input placeholder="请输入供应商全称" />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="shortName" label="简称">
                <Input placeholder="供应商简称（选填）" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="contactPerson" label="联系人">
                <Input placeholder="联系人姓名" />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="contactPhone" label="联系电话">
                <Input placeholder="联系电话" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="email" label="邮箱">
                <Input placeholder="邮箱地址" />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={8}>
              <Form.Item name="province" label="省">
                <Input placeholder="省份" />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="city" label="市">
                <Input placeholder="城市" />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="district" label="区">
                <Input placeholder="区/县" />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="address" label="详细地址">
            <Input placeholder="详细地址" />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} placeholder="备注信息（选填）" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 新增工艺弹窗（复用生产工序新增弹窗布局：工序编号/名称/类型 + 工价/工时/准备时间 + 设备/状态/负责人 + 备注） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><PlusOutlined style={{ marginRight: 8 }} />新增记录</span>}
        open={newProcVisible}
        onOk={handleConfirmNewProc}
        onCancel={() => setNewProcVisible(false)}
        okText="确认新增"
        cancelText="取消"
        width={760}
        zIndex={newSemiBomMode ? 1400 : 1200}
        destroyOnClose
      >
        <Row gutter={16}>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}><span style={{ color: '#ff4d4f', marginRight: 2 }}>*</span>工序编号</div>
            <Space.Compact style={{ width: '100%' }}>
              <Input size="small" placeholder="工序编号" value={newProcId} onChange={e => setNewProcId(e.target.value)} style={{ flex: 1 }} />
              <Tooltip title="随机生成唯一编号">
                <Button size="small" icon={<ReloadOutlined />} onClick={generateRandomProcId} />
              </Tooltip>
            </Space.Compact>
          </Col>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}><span style={{ color: '#ff4d4f', marginRight: 2 }}>*</span>工序名称</div>
            <Input size="small" placeholder="工序名称" value={newProcName} onChange={e => setNewProcName(e.target.value)} />
          </Col>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>工序类型</div>
            <Select size="small" placeholder="选择类型" allowClear value={newProcType} onChange={v => setNewProcType(v)} style={{ width: '100%' }}
              options={[{ label: '自制', value: 'self' }, { label: '外协', value: 'outsource' }, { label: '检验', value: 'inspect' }, { label: '装配', value: 'assembly' }]} />
          </Col>
        </Row>
        <Row gutter={16} style={{ marginTop: 12 }}>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}><span style={{ color: '#ff4d4f', marginRight: 2 }}>*</span>工价(元)</div>
            <InputNumber size="small" placeholder="工价(元)" value={newProcLaborPrice} onChange={v => setNewProcLaborPrice(v ?? undefined)} min={0} precision={2} prefix="¥" style={{ width: '100%' }} />
          </Col>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}><span style={{ color: '#ff4d4f', marginRight: 2 }}>*</span>工时定额(小时)</div>
            <InputNumber size="small" placeholder="工时定额(小时)" value={newProcTimeQuota} onChange={v => setNewProcTimeQuota(v ?? undefined)} min={0} style={{ width: '100%' }} />
          </Col>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>准备时间(小时)</div>
            <InputNumber size="small" placeholder="准备时间(小时)" value={newProcSetupTime} onChange={v => setNewProcSetupTime(v ?? undefined)} min={0} style={{ width: '100%' }} />
          </Col>
        </Row>
        <Row gutter={16} style={{ marginTop: 12 }}>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>设备要求</div>
            <Input size="small" placeholder="设备要求" value={newProcEquipment} onChange={e => setNewProcEquipment(e.target.value)} />
          </Col>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>状态</div>
            <Select size="small" placeholder="选择状态" allowClear value={newProcStatus} onChange={v => setNewProcStatus(v)} style={{ width: '100%' }}
              options={[{ label: '已完成', value: 'completed' }, { label: '进行中', value: 'processing' }, { label: '待处理', value: 'pending' }, { label: '预警', value: 'warning' }, { label: '已取消', value: 'cancelled' }, { label: '已逾期', value: 'overdue' }]} />
          </Col>
          <Col span={8}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>负责人</div>
            <Select size="small" showSearch placeholder="选择负责人" allowClear value={newProcPerson} onChange={v => setNewProcPerson(v)} style={{ width: '100%' }}
              options={getProcPersonOptions()} />
          </Col>
        </Row>
        <div style={{ marginTop: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>备注</div>
          <Input.TextArea size="small" rows={2} placeholder="请输入备注信息" value={newProcRemark} onChange={e => setNewProcRemark(e.target.value)} />
        </div>
      </Modal>

      {/* 批量新增研发产品弹窗（复用成品列表的批量新增组件） */}
      <BatchAddProductModal
        open={batchAddVisible}
        onClose={() => setBatchAddVisible(false)}
        productType="成品"
        zIndex={1100}
        onCreated={() => {
          loadProducts();
        }}
      />

      {/* 添加颜色弹窗 */}
      <Modal
        title={`添加颜色 — 货号 ${addColorStyleCode}`}
        open={addColorVisible}
        onCancel={() => { setAddColorVisible(false); setAddColorImage(''); setAddColorMoldNumber(''); }}
        onOk={handleConfirmAddColor}
        okText="确认添加"
        width={560}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}>款式编码</span>
            <Input value={addColorStyleCode} disabled style={{ flex: 1 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}><span style={{ color: '#ff4d4f' }}>*</span> 颜色名称</span>
            <Input value={addColorName} onChange={e => setAddColorName(e.target.value)} placeholder="如：红色、黑色" style={{ flex: 1 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}>商品简称</span>
            <Input value={addColorShortName} onChange={e => setAddColorShortName(e.target.value)} placeholder="自动复用同款简称" style={{ flex: 1 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}>基础售价</span>
            <InputNumber value={addColorBasePrice} onChange={(v: number | null) => setAddColorBasePrice(v === null ? undefined : v)} min={0} precision={2} placeholder="复用同款售价" style={{ flex: 1 }} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}>模具编号</span>
            <Input value={addColorMoldNumber} onChange={e => setAddColorMoldNumber(e.target.value)} placeholder="点击选择模具" readOnly
              onClick={() => setAddColorMoldPickerVisible(true)} style={{ flex: 1, cursor: 'pointer' }} />
          </div>
          {/* 图片上传 */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0, paddingTop: 4 }}>图片</span>
            <div style={{ flex: 1 }}>
              {addColorImage ? (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                  <div style={{ position: 'relative', width: 72, height: 72 }}>
                    <img src={addColorImage} alt="" style={{ width: 72, height: 72, objectFit: 'contain', borderRadius: 6, border: '1px solid #eee', display: 'block', background: '#fafafa' }} />
                    <Button size="small" type="text" danger icon={<DeleteOutlined />}
                      style={{ position: 'absolute', top: -10, right: -10, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.25)', width: 22, height: 22, padding: 0 }}
                      onClick={() => setAddColorImage('')} />
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <Button size="small" icon={<CameraOutlined />} onClick={() => openCamera('addColor')}>拍照</Button>
                    <Button size="small" icon={<CopyOutlined />} onClick={async () => {
                      try {
                        const items = await navigator.clipboard.read();
                        for (const item of items) {
                          const imgType = item.types.find(t => t.startsWith('image/'));
                          if (imgType) {
                            const blob = await item.getType(imgType);
                            const raw = await readFileAsDataURL(blob);
                            const compressed = await compressImage(raw);
                            setAddColorImage(compressed);
                            message.success('图片已粘贴');
                            return;
                          }
                        }
                        message.warning('剪贴板中没有图片');
                      } catch { message.info('无法读取剪贴板，请使用 Ctrl+V 粘贴'); }
                    }}>粘贴</Button>
                  </div>
                </div>
              ) : (
                <div>
                  <Upload.Dragger
                    accept="image/*"
                    showUploadList={false}
                    customRequest={async ({ file }) => {
                      const raw = await readFileAsDataURL(file as File);
                      const compressed = await compressImage(raw);
                      setAddColorImage(compressed);
                    }}
                    style={{ width: '100%', maxWidth: 280 }}
                  >
                    <p style={{ color: '#bfbfbf', fontSize: 28, margin: '8px 0 4px' }}><UploadOutlined style={{ fontSize: 22 }} /></p>
                    <p style={{ fontSize: 12, color: '#8c8c8c' }}>点击或拖拽图片到这里上传</p>
                  </Upload.Dragger>
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <Button size="small" icon={<CameraOutlined />} onClick={() => openCamera('addColor')}>拍照</Button>
                    <Tooltip title="也可以直接 Ctrl+V 粘贴图片">
                      <Button size="small" icon={<CopyOutlined />} onClick={async () => {
                        try {
                          const items = await navigator.clipboard.read();
                          for (const item of items) {
                            const imgType = item.types.find(t => t.startsWith('image/'));
                            if (imgType) {
                              const blob = await item.getType(imgType);
                              const raw = await readFileAsDataURL(blob);
                              const compressed = await compressImage(raw);
                              setAddColorImage(compressed);
                              message.success('图片已粘贴');
                              return;
                            }
                          }
                          message.warning('剪贴板中没有图片');
                        } catch { message.info('无法读取剪贴板，请使用 Ctrl+V 粘贴'); }
                      }}>粘贴</Button>
                    </Tooltip>
                  </div>
                </div>
              )}
            </div>
          </div>
          {/* 规格 + 模版 */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}><span style={{ color: '#ff4d4f' }}>*</span> 规格</span>
              <Button size="small" type="link" icon={<PlusOutlined />} onClick={() => setAddColorSpecs(prev => [...prev, ''])}>添加规格</Button>
              {addColorSpecs.length > 1 && <Button size="small" type="link" danger onClick={() => setAddColorSpecs(prev => prev.slice(0, -1))}>删除末项</Button>}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginLeft: 78 }}>
              {addColorSpecs.map((spec, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Input value={spec} placeholder={`规格${idx + 1}`} style={{ width: 80 }}
                    onChange={e => setAddColorSpecs(prev => prev.map((s, i) => i === idx ? e.target.value : s))} />
                  {addColorSpecs.length > 1 && (
                    <Button type="text" size="small" danger icon={<DeleteOutlined />}
                      onClick={() => setAddColorSpecs(prev => prev.filter((_, i) => i !== idx))} />
                  )}
                </div>
              ))}
            </div>
          </div>
          {/* 规格模版 */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              <span style={{ width: 70, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}>规格模版</span>
              <Button size="small" type="link" icon={<SaveOutlined />}
                onClick={() => { setSpecTemplateName(''); setSpecTemplateModalVisible(true); }}>保存为模版</Button>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginLeft: 78 }}>
              {specTemplates.length === 0 ? (
                <span style={{ fontSize: 12, color: '#bfbfbf' }}>暂无模版，添加规格后可保存为模版</span>
              ) : (
                specTemplates.map((tpl, idx) => (
                  <Tag key={idx} style={{ cursor: 'pointer', padding: '2px 8px' }}
                    onClick={() => setAddColorSpecs([...tpl.specs])}
                  >
                    {tpl.name}
                    <CloseCircleOutlined style={{ marginLeft: 4, color: '#bfbfbf' }}
                      onClick={(e: React.MouseEvent) => { e.stopPropagation(); const next = specTemplates.filter((_, i) => i !== idx); setSpecTemplates(next); try { writeScopedItem('addColorSpecTemplates', JSON.stringify(next)); } catch {} }} />
                  </Tag>
                ))
              )}
            </div>
          </div>
          <div style={{ padding: '8px 12px', background: '#f6ffed', border: '1px solid #b7eb8f', borderRadius: 6, fontSize: 12, color: '#389e0d' }}>
            将生成 {addColorSpecs.filter(s => s.trim()).length} 条新产品，格式：{addColorStyleCode || 'XXXX'}-{addColorName || '颜色'}-规格
          </div>
        </div>
      </Modal>

      {/* 保存规格模版弹窗 */}
      <Modal
        title="保存规格模版"
        open={specTemplateModalVisible}
        onCancel={() => setSpecTemplateModalVisible(false)}
        onOk={() => {
          const name = specTemplateName.trim();
          if (!name) { message.warning('请输入模版名称'); return; }
          const specs = addColorSpecs.filter(s => s.trim());
          if (specs.length === 0) { message.warning('当前没有规格，无法保存模版'); return; }
          const next = [...specTemplates, { name, specs }];
          setSpecTemplates(next);
          try { writeScopedItem('addColorSpecTemplates', JSON.stringify(next)); } catch {}
          setSpecTemplateModalVisible(false);
          message.success(`模版“${name}”已保存`);
        }}
        okText="保存"
        width={360}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 60, textAlign: 'right', fontSize: 13, fontWeight: 500, flexShrink: 0 }}>模版名称</span>
            <Input value={specTemplateName} onChange={e => setSpecTemplateName(e.target.value)} placeholder="如：鞋码模版、服装尺码" style={{ flex: 1 }} />
          </div>
          <div style={{ padding: '8px 12px', background: '#fafafa', borderRadius: 4, fontSize: 12 }}>
            当前规格：{addColorSpecs.filter(s => s.trim()).join('、') || '无'}
          </div>
        </div>
      </Modal>

      {/* 变体图片上传弹窗 */}
      <Modal
        title="上传图片"
        open={variantImgUploadVisible}
        onCancel={() => { setVariantImgUploadVisible(false); setVariantImgUploadCurrent(''); setVariantImgUploadFromGallery(false); }}
        onOk={async () => {
          if (variantImgUploadCurrent) {
            if (variantImgUploadFromGallery && selectedProduct?._isGroup) {
              // 画廊模式：填充到同颜色所有规格
              const currentVariant = (selectedProduct.variants || []).find((v: any) => v.key === variantImgUploadKey);
              const color = currentVariant?.color || '';
              const sameColor = (selectedProduct.variants || []).filter((v: any) => (v.color || '') === color);
              const keys = sameColor.map((v: any) => v.key);
              const { saved, failed, cloudUrl } = await saveImageToKeys(keys, variantImgUploadCurrent);
              if (saved === 0) { message.error('图片保存失败'); return; }
              const previewSrc = cloudUrl ? absoluteImageUrl(cloudUrl) : variantImgUploadCurrent;
              setProdImgCache(prev => {
                const next = { ...prev };
                keys.forEach((k: string) => { next[k] = previewSrc; });
                return next;
              });
              if (failed > 0) {
                message.warning(`图片仅保存到 ${saved}/${keys.length} 个规格`);
              } else {
                message.success(`图片已保存到 ${color}（${saved} 个规格）`);
              }
            } else {
              // 单个规格模式（含六面图后缀）
              const actualKey = variantImgUploadKey + variantImgUploadSuffix;
              const { saved, cloudUrl } = await saveImageToKeys([actualKey], variantImgUploadCurrent);
              if (saved === 0) { message.error('图片保存失败'); return; }
              setProdImgCache(prev => ({
                ...prev,
                [actualKey]: cloudUrl ? absoluteImageUrl(cloudUrl) : variantImgUploadCurrent,
              }));
              message.success('图片已保存');
            }
          } else {
            if (variantImgUploadFromGallery && selectedProduct?._isGroup) {
              const currentVariant = (selectedProduct.variants || []).find((v: any) => v.key === variantImgUploadKey);
              const color = currentVariant?.color || '';
              const keys = (selectedProduct.variants || []).filter((v: any) => (v.color || '') === color).map((v: any) => v.key);
              await removeImageFromKeys(keys);
              setProdImgCache(prev => {
                const next = { ...prev };
                keys.forEach((k: string) => { delete next[k]; });
                return next;
              });
              message.info(`已清除 ${color} 所有规格的图片`);
            } else {
              const actualKey = variantImgUploadKey + variantImgUploadSuffix;
              await removeImageFromKeys([actualKey]);
              setProdImgCache(prev => {
                const next = { ...prev };
                delete next[actualKey];
                return next;
              });
              message.info('已清除图片');
            }
          }
          setVariantImgUploadVisible(false);
          setVariantImgUploadCurrent('');
          setVariantImgUploadFromGallery(false);
          setVariantImgUploadRefresh(prev => prev + 1);
        }}
        okText="保存"
        width={480}
        destroyOnClose
      >
        <div style={{ padding: '0' }}>
          {variantImgUploadCurrent ? (
            <div style={{ position: 'relative', width: '100%', marginBottom: 12 }}>
              <img src={variantImgUploadCurrent} alt="" style={{ width: '100%', maxHeight: 360, objectFit: 'contain', display: 'block' }} />
              <Button size="small" type="text" danger icon={<DeleteOutlined />}
                style={{ position: 'absolute', top: 4, right: 4, background: 'rgba(255,255,255,0.85)', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.25)', width: 28, height: 28, padding: 0 }}
                onClick={() => setVariantImgUploadCurrent('')} />
              {variantImgUploadFromGallery && (
                <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: 'rgba(0,0,0,0.5)', color: '#fff', fontSize: 12, textAlign: 'center', padding: '4px 0' }}>
                  保存后将填充到该颜色所有规格
                </div>
              )}
            </div>
          ) : (
            <Upload.Dragger
              accept="image/*"
              showUploadList={false}
              customRequest={async ({ file }) => {
                const raw = await readFileAsDataURL(file as File);
                const compressed = await compressImage(raw);
                setVariantImgUploadCurrent(compressed);
              }}
              style={{ marginBottom: 12 }}
            >
              <p style={{ color: '#bfbfbf', fontSize: 36, margin: '12px 0 4px' }}><UploadOutlined style={{ fontSize: 28 }} /></p>
              <p style={{ fontSize: 13, color: '#8c8c8c' }}>点击或拖拽图片到这里上传</p>
            </Upload.Dragger>
          )}
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
            <Button icon={<CameraOutlined />} onClick={() => openCamera('variant')}>拍照</Button>
            <Tooltip title="也可以直接 Ctrl+V 粘贴图片">
              <Button icon={<CopyOutlined />} onClick={async () => {
                try {
                  const items = await navigator.clipboard.read();
                  for (const item of items) {
                    const imgType = item.types.find(t => t.startsWith('image/'));
                    if (imgType) {
                      const blob = await item.getType(imgType);
                      const raw = await readFileAsDataURL(blob);
                      const compressed = await compressImage(raw);
                      setVariantImgUploadCurrent(compressed);
                      message.success('图片已粘贴');
                      return;
                    }
                  }
                  message.warning('剪贴板中没有图片');
                } catch { message.info('无法读取剪贴板，请使用 Ctrl+V 粘贴'); }
              }}>粘贴</Button>
            </Tooltip>
          </div>
        </div>
      </Modal>

      {/* 摄像头拍照弹窗 */}
      <Modal
        title={<span style={{ color: PRIMARY }}><CameraOutlined style={{ marginRight: 8 }} />摄像头拍照</span>}
        open={cameraVisible} onCancel={closeCamera} width={480} destroyOnClose
        footer={[
          <Button key="cancel" onClick={closeCamera}>取消</Button>,
          <Button key="shot" type="primary" icon={<CameraOutlined />} onClick={capturePhoto}>拍照</Button>,
        ]}
      >
        <div style={{ textAlign: 'center' }}>
          <video ref={videoRef} autoPlay playsInline style={{ width: '100%', maxWidth: 432, borderRadius: 8, background: '#000' }} />
        </div>
      </Modal>

      {/* BOM字段配置弹窗 */}
      <Modal
        title={<span><SettingOutlined style={{ marginRight: 8 }} />字段显示配置</span>}
        open={bomFieldConfigVisible}
        onOk={() => setBomFieldConfigVisible(false)}
        onCancel={() => setBomFieldConfigVisible(false)}
        okText="确定"
        cancelText="取消"
        width={420}
        zIndex={1100}
      >
        <div style={{ marginTop: 12, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>
          <Text type="secondary" style={{ fontSize: 12, marginBottom: 12, display: 'block' }}>
            主表格显示字段：勾选需要显示的字段，拖动上下箭头调整显示顺序
          </Text>
          {bomFieldOrder.map((key, idx) => {
            const field = BOM_FIELD_OPTIONS.find(f => f.key === key);
            if (!field) return null;
            const isVisible = !bomFieldHidden.has(key);
            return (
              <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid #f0f0f0' }}>
                <Checkbox
                  checked={isVisible}
                  onChange={(e) => {
                    const newHidden = new Set(bomFieldHidden);
                    if (e.target.checked) newHidden.delete(key); else newHidden.add(key);
                    setBomFieldHidden(newHidden);
                  }}
                >
                  <span style={{ fontSize: 13 }}>{field.label}</span>
                </Checkbox>
                <div style={{ display: 'flex', gap: 2 }}>
                  <Button size="small" type="text" disabled={idx === 0} icon={<span style={{ fontSize: 12 }}>↑</span>}
                    onClick={() => {
                      const newOrder = [...bomFieldOrder];
                      [newOrder[idx - 1], newOrder[idx]] = [newOrder[idx], newOrder[idx - 1]];
                      setBomFieldOrder(newOrder);
                    }} />
                  <Button size="small" type="text" disabled={idx === bomFieldOrder.length - 1} icon={<span style={{ fontSize: 12 }}>↓</span>}
                    onClick={() => {
                      const newOrder = [...bomFieldOrder];
                      [newOrder[idx], newOrder[idx + 1]] = [newOrder[idx + 1], newOrder[idx]];
                      setBomFieldOrder(newOrder);
                    }} />
                </div>
              </div>
            );
          })}
          {renderBomExpandedFieldControls()}
          <div style={{ marginTop: 12, textAlign: 'right' }}>
            <Button size="small" onClick={() => {
              setBomFieldOrder(BOM_FIELD_OPTIONS.map(f => f.key));
              setBomFieldHidden(new Set(BOM_FIELD_OPTIONS.filter(f => !f.defaultVisible).map(f => f.key)));
              resetBomExpandFieldConfig();
            }}>恢复默认</Button>
          </div>
        </div>
      </Modal>

      {/* 原材料字段显示配置弹窗 */}
      <Modal
        title={<span><SettingOutlined style={{ marginRight: 8 }} />原材料字段显示配置</span>}
        open={rawFieldConfigVisible}
        onOk={() => setRawFieldConfigVisible(false)}
        onCancel={() => setRawFieldConfigVisible(false)}
        okText="确定"
        cancelText="取消"
        width={420}
        zIndex={1100}
      >
        <div style={{ marginTop: 12, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>
          <Text type="secondary" style={{ fontSize: 12, marginBottom: 12, display: 'block' }}>
            主表格显示字段：勾选需要显示的字段，拖动上下箭头调整显示顺序
          </Text>
          {rawFieldOrder.map((key, idx) => {
            const field = RAW_FIELD_OPTIONS.find(f => f.key === key);
            if (!field) return null;
            const isVisible = !rawFieldHidden.has(key);
            return (
              <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid #f0f0f0' }}>
                <Checkbox
                  checked={isVisible}
                  onChange={(e) => {
                    const newHidden = new Set(rawFieldHidden);
                    if (e.target.checked) newHidden.delete(key); else newHidden.add(key);
                    setRawFieldHidden(newHidden);
                  }}
                >
                  <span style={{ fontSize: 13 }}>{field.label}</span>
                </Checkbox>
                <div style={{ display: 'flex', gap: 2 }}>
                  <Button size="small" type="text" disabled={idx === 0} icon={<span style={{ fontSize: 12 }}>↑</span>}
                    onClick={() => {
                      const newOrder = [...rawFieldOrder];
                      [newOrder[idx - 1], newOrder[idx]] = [newOrder[idx], newOrder[idx - 1]];
                      setRawFieldOrder(newOrder);
                    }} />
                  <Button size="small" type="text" disabled={idx === rawFieldOrder.length - 1} icon={<span style={{ fontSize: 12 }}>↓</span>}
                    onClick={() => {
                      const newOrder = [...rawFieldOrder];
                      [newOrder[idx], newOrder[idx + 1]] = [newOrder[idx + 1], newOrder[idx]];
                      setRawFieldOrder(newOrder);
                    }} />
                </div>
              </div>
            );
          })}
          {renderBomExpandedFieldControls()}
          <div style={{ marginTop: 12, textAlign: 'right' }}>
            <Button size="small" onClick={() => {
              setRawFieldOrder(RAW_FIELD_OPTIONS.map(f => f.key));
              setRawFieldHidden(new Set(RAW_FIELD_OPTIONS.filter(f => !f.defaultVisible).map(f => f.key)));
              resetBomExpandFieldConfig();
            }}>恢复默认</Button>
          </div>
        </div>
      </Modal>
      {/* 货号/颜色总览右侧物料明细字段配置 */}
      <Modal
        title={<span><SettingOutlined style={{ marginRight: 8 }} />物料明细字段显示配置</span>}
        open={bomDetailFieldCfgVisible}
        onOk={() => setBomDetailFieldCfgVisible(false)}
        onCancel={() => setBomDetailFieldCfgVisible(false)}
        okText="确定"
        cancelText="取消"
        width={420}
        zIndex={1100}
        destroyOnClose
      >
        <div style={{ marginTop: 8, maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 }}>
          <Text type="secondary" style={{ fontSize: 12, marginBottom: 12, display: 'block' }}>
            勾选需要显示的字段，使用上下箭头调整显示顺序。仅影响右侧“物料明细”窗口，不改变编辑 BOM 表格字段；编辑BOM按钮和分组标题固定显示。
          </Text>
          {bomDetailFieldOrder.map((key, idx) => {
            const field = BOM_DETAIL_FIELD_OPTIONS.find(f => f.key === key);
            if (!field) return null;
            const isVisible = !bomDetailFieldHidden.has(key);
            return (
              <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid #f0f0f0' }}>
                <Checkbox
                  checked={isVisible}
                  onChange={e => {
                    const nextHidden = new Set(bomDetailFieldHidden);
                    if (e.target.checked) nextHidden.delete(key); else nextHidden.add(key);
                    setBomDetailFieldHidden(nextHidden);
                  }}
                >
                  <span style={{ fontSize: 13 }}>{field.label}</span>
                </Checkbox>
                <div style={{ display: 'flex', gap: 2 }}>
                  <Button
                    size="small" type="text" disabled={idx === 0} icon={<span style={{ fontSize: 12 }}>↑</span>}
                    onClick={() => {
                      const nextOrder = [...bomDetailFieldOrder];
                      [nextOrder[idx - 1], nextOrder[idx]] = [nextOrder[idx], nextOrder[idx - 1]];
                      setBomDetailFieldOrder(nextOrder);
                    }}
                  />
                  <Button
                    size="small" type="text" disabled={idx === bomDetailFieldOrder.length - 1} icon={<span style={{ fontSize: 12 }}>↓</span>}
                    onClick={() => {
                      const nextOrder = [...bomDetailFieldOrder];
                      [nextOrder[idx], nextOrder[idx + 1]] = [nextOrder[idx + 1], nextOrder[idx]];
                      setBomDetailFieldOrder(nextOrder);
                    }}
                  />
                </div>
              </div>
            );
          })}
          <div style={{ marginTop: 12, textAlign: 'right' }}>
            <Button
              size="small"
              onClick={() => {
                setBomDetailFieldOrder(BOM_DETAIL_FIELD_OPTIONS.map(f => f.key));
                setBomDetailFieldHidden(new Set(BOM_DETAIL_FIELD_OPTIONS.filter(f => !f.defaultVisible).map(f => f.key)));
              }}
            >
              恢复默认
            </Button>
          </div>
        </div>
      </Modal>
      {/* 物料清单弹窗 */}
      <Modal
        title={
          <span style={{ color: PRIMARY }}>
            <FileTextOutlined style={{ marginRight: 8 }} />
            物料清单 — {selectedProduct?._isGroup ? (selectedProduct.styleCode + (selectedProduct._colorGroup ? ` > ${selectedProduct._colorGroup}` : '')) : (productStoredShortName(selectedProduct) || selectedProduct?.productCode || '')}
            <span style={{ fontSize: 12, color: '#8c8c8c', marginLeft: 8 }}>(半成品{materialListSemi.length} / 原材料{materialListRaw.length} / 工艺{materialListProc.length})</span>
          </span>
        }
        open={materialListVisible}
        onCancel={() => setMaterialListVisible(false)}
        footer={<Button onClick={() => setMaterialListVisible(false)}>关闭</Button>}
        width={1100}
        zIndex={1000}
        destroyOnClose
      >
        <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
          <Button size="small" icon={<SettingOutlined />} onClick={() => setMaterialListFieldConfigVisible(true)}>字段显示配置</Button>
        </div>
        {(() => {
          const allCols: Record<string, any> = {
            styleCode: { title: '款式编码', dataIndex: 'styleCode', width: 110, align: 'center' as const, render: (v: string) => v || '—' },
            shortName: { title: '商品简称', dataIndex: 'shortName', width: 100, align: 'center' as const, render: (v: string) => v || '—' },
            code: { title: '商品编码', dataIndex: 'code', width: 120, align: 'center' as const, render: (v: string) => v || '—' },
            color: { title: '颜色', dataIndex: 'color', width: 70, align: 'center' as const, render: (v: string) => v || '—' },
            spec: { title: '规格', dataIndex: 'spec', width: 70, align: 'center' as const, render: (v: string) => v || '—' },
            level: { title: '层级', dataIndex: 'level', width: 60, align: 'center' as const, render: (v: any) => v ? <Tag color="blue">{v}</Tag> : '—' },
            unit: { title: '单位', dataIndex: 'unit', width: 60, align: 'center' as const, render: (v: string) => v || '—' },
            price: { title: '单价', dataIndex: 'price', width: 80, align: 'center' as const, render: (v: number) => `¥${(v || 0).toFixed(2)}` },
            qty: { title: '数量(合计)', dataIndex: 'qty', width: 100, align: 'center' as const, render: (v: number) => (v || 0).toFixed(5) },
            count: { title: '变体数', dataIndex: 'count', width: 80, align: 'center' as const, render: (v: number) => <Tag>{v}</Tag> },
            avgQty: { title: '平均所需数量', dataIndex: 'avgQty', width: 110, align: 'center' as const, render: (v: number) => (v || 0).toFixed(5) },
            subtotal: { title: '小计(合计)', dataIndex: 'subtotal', width: 110, align: 'center' as const, render: (v: number) => <Text style={{ fontFamily: 'monospace', fontWeight: 500 }}>¥{(v || 0).toFixed(2)}</Text> },
          };
          const buildCols = (overrides?: Record<string, any>, hiddenKeys?: string[], insertCols?: { key: string; col: any; after?: string }[]) => {
            const cols = materialListFieldOrder
              .filter(key => !materialListFieldHidden.has(key) && allCols[key] && !(hiddenKeys || []).includes(key))
              .map(key => ({ ...allCols[key], ...((overrides || {})[key] || {}), key }));
            (insertCols || []).forEach(({ key, col, after }) => {
              if (cols.some(c => c.key === key)) return;
              const idx = after ? cols.findIndex(c => c.key === after) : cols.length - 1;
              cols.splice(idx < 0 ? cols.length : idx + 1, 0, { ...col, key });
            });
            return wrapMaterialListCols(cols as any);
          };
          const renderTable = (data: any[], title: string, color: string, icon: string, overrides?: Record<string, any>, hiddenKeys?: string[], insertCols?: { key: string; col: any; after?: string }[]) => {
            const cols = buildCols(overrides, hiddenKeys, insertCols);
            const totalCost = data.reduce((sum: number, row: any) => sum + (row.subtotal || 0), 0);
            return (
              <div style={{ marginBottom: 20 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 14, color: PRIMARY }}>
                    {icon} {title} <Tag color={color} style={{ marginLeft: 4 }}>{data.length}</Tag>
                  </span>
                  <Space size={4}>
                    <Button size="small" icon={<DownloadOutlined />} onClick={() => {
                      const header = cols.map((c: any) => c.title).join(',');
                      const rows = data.map((r: any) => cols.map((c: any) => {
                        const val = r[c.dataIndex];
                        if (c.dataIndex === 'price' || c.dataIndex === 'subtotal') return `¥${(Number(val) || 0).toFixed(2)}`;
                        if (c.dataIndex === 'qty' || c.dataIndex === 'avgQty') return (Number(val) || 0).toFixed(5);
                        return val ?? '';
                      }).join(','));
                      const csv = '\uFEFF' + [header, ...rows].join('\n');
                      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url; a.download = `${title}.csv`; a.click();
                      URL.revokeObjectURL(url);
                    }}>导出</Button>
                    <Button size="small" icon={<PrinterOutlined />} onClick={() => {
                      const w = window.open('', '_blank');
                      if (!w) return;
                      w.document.write(`<html><head><title>${escapeHtml(title)}</title><style>table{border-collapse:collapse;width:100%;font-size:12px}th,td{border:1px solid #333;padding:4px 6px;text-align:center}th{background:#f0f0f0}</style></head><body><h3>${escapeHtml(title)}</h3><table><thead><tr>${cols.map((c: any) => `<th>${escapeHtml(c.title)}</th>`).join('')}</tr></thead><tbody>${data.map((r: any) => `<tr>${cols.map((c: any) => `<td>${escapeHtml(r[c.dataIndex] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table><p>合计：¥${totalCost.toFixed(2)}</p></body></html>`);
                      w.document.close(); w.print();
                    }}>打印</Button>
                  </Space>
                </div>
                <Table
                  bordered
                  dataSource={data}
                  columns={cols}
                  rowKey="key"
                  size="small"
                  pagination={false}
                  scroll={{ y: 200 }}
                  summary={() => (
                    <Table.Summary.Row>
                      <Table.Summary.Cell index={0} colSpan={cols.length - 1} align="right">
                        <Text strong>合计：</Text>
                      </Table.Summary.Cell>
                      <Table.Summary.Cell index={cols.length - 1} align="center">
                        <Text strong style={{ fontFamily: 'monospace', color: '#722ed1' }}>¥{totalCost.toFixed(2)}</Text>
                      </Table.Summary.Cell>
                    </Table.Summary.Row>
                  )}
                />
              </div>
            );
          };
          return (
            <>
              {renderTable(materialListSemi, '半成品清单', 'cyan', '🟢')}
              {renderTable(materialListRaw, '原材料清单', 'orange', '🟠')}
              {renderTable(materialListProc, '工艺清单', 'gold', '🟡', {
                code: { title: '工序编号' },
                shortName: { title: '工序名称', render: (v: string, r: any) => r.name || r.shortName || '—' },
              }, ['styleCode', 'level', 'unit'], [
                { key: 'procType', after: 'code', col: { title: '工序类型', dataIndex: 'procType', width: 90, align: 'center' as const, render: (v: string) => ({ self: '自制', outsource: '外协', inspect: '检验', assembly: '装配' } as Record<string, string>)[v] || v || '—' } },
                { key: 'timeQuota', after: 'procType', col: { title: '工时定额(小时)', dataIndex: 'timeQuota', width: 110, align: 'center' as const, render: (v: any) => (v === '' || v === undefined || v === null) ? '—' : String(v) } },
              ])}
            </>
          );
        })()}
      </Modal>
      {/* 物料清单字段配置弹窗 */}
      <Modal
        title="物料清单字段显示配置"
        open={materialListFieldConfigVisible}
        onCancel={() => setMaterialListFieldConfigVisible(false)}
        onOk={() => setMaterialListFieldConfigVisible(false)}
        zIndex={1100}
        width={400}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {materialListFieldOrder.map((key, idx) => {
            const field = MATERIAL_LIST_FIELDS.find(f => f.key === key);
            if (!field) return null;
            return (
              <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', background: '#fafafa', borderRadius: 4 }}>
                <Checkbox
                  checked={!materialListFieldHidden.has(key)}
                  onChange={(e) => {
                    setMaterialListFieldHidden(prev => {
                      const next = new Set(prev);
                      if (e.target.checked) next.delete(key); else next.add(key);
                      return next;
                    });
                  }}
                >
                  {field.label}
                </Checkbox>
                <div style={{ flex: 1 }} />
                <Button size="small" type="text" disabled={idx === 0} onClick={() => {
                  setMaterialListFieldOrder(prev => {
                    const next = [...prev];
                    [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                    return next;
                  });
                }}><UpOutlined /></Button>
                <Button size="small" type="text" disabled={idx === materialListFieldOrder.length - 1} onClick={() => {
                  setMaterialListFieldOrder(prev => {
                    const next = [...prev];
                    [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                    return next;
                  });
                }}><DownOutlined /></Button>
              </div>
            );
          })}
        </div>
      </Modal>

      {/* BOM 新增弹窗：摄像头拍照 */}
      <Modal
        title="摄像头拍照"
        open={bomCamVisible}
        onCancel={closeBomCam}
        width={480}
        zIndex={1600}
        footer={[
          <Button key="c" onClick={closeBomCam}>取消</Button>,
          <Button key="s" type="primary" icon={<CameraOutlined />} onClick={captureBomCam}>拍照</Button>,
        ]}
      >
        <div style={{ textAlign: 'center' }}>
          <video ref={bomCamVideoRef} autoPlay playsInline style={{ width: '100%', maxWidth: 432, borderRadius: 8, background: '#000' }} />
        </div>
      </Modal>

      {/* BOM 图片放大预览 */}
      <Modal open={!!bomImgPreview} onCancel={() => setBomImgPreview('')} footer={null} width={640} centered zIndex={1700}>
        <img src={bomImgPreview} alt="图片预览" style={{ width: '100%', maxHeight: 520, objectFit: 'contain' }} />
      </Modal>

      {/* BOM 新增原材料：复用基础数据批量新增弹窗组件（原材料层级默认99） */}
      <BatchAddProductModal
        open={bomRawBatchVisible}
        onClose={() => setBomRawBatchVisible(false)}
        productType="原材料"
        defaultLevel="99"
        zIndex={newSemiBomMode ? 1400 : subBomEditorStack.length > 0 ? 1200 + subBomEditorStack.length * 10 : 1250}
        onCreated={(recs) => {
          setBomSelectData(prev => [...recs.filter((r: any) => !prev.some((p: any) => p.key === r.key)), ...prev]);
          setBomSelectKeys(prev => [...prev, ...recs.map((r: any) => r.key).filter((k: string) => !prev.includes(k))]);
          if (!batchSubBomTarget && !newSemiBomMode && subBomEditorStack.length === 0) {
            setBomRawMaterials(prev => [...prev, ...recs.filter((r: any) => !prev.some((p: any) => p.key === r.key)).map((r: any) => ({
              key: r.key, name: [r.shortName, r.color, r.spec].filter(Boolean).join('-'), shortName: r.shortName || '', styleCode: r.styleCode || '',
              code: r.productCode || '', level: r.level || '', unit: r.unit || '', price: Number(r.costPrice) || 0, qty: 1,
            }))]);
          }
        }}
      />

      {/* 添加颜色 - 模具选择弹窗 */}
      <MoldPickerModal
        open={addColorMoldPickerVisible}
        value={addColorMoldNumber}
        onSelect={(code) => { setAddColorMoldNumber(code); setAddColorMoldPickerVisible(false); }}
        onCancel={() => setAddColorMoldPickerVisible(false)}
      />
      {/* 新增半成品 - 模具选择弹窗（层级须高于半成品弹窗的 1200） */}
      <MoldPickerModal
        open={newSemiMoldPickerVisible}
        value={newSemiMoldNumber}
        onSelect={(code) => { setNewSemiMoldNumber(code); setNewSemiMoldPickerVisible(false); }}
        onCancel={() => setNewSemiMoldPickerVisible(false)}
        zIndex={1300}
      />
      {/* 新增原材料 - 模具选择弹窗（层级须高于原材料弹窗的 1200/1400） */}
      <MoldPickerModal
        open={newRawMoldPickerVisible}
        value={newRawMoldNumber}
        onSelect={(code) => { setNewRawMoldNumber(code); setNewRawMoldPickerVisible(false); }}
        onCancel={() => setNewRawMoldPickerVisible(false)}
        zIndex={newSemiBomMode ? 1500 : 1300}
      />
    </div>
  );
};

export default PlanDesignPage;
