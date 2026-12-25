/**
 * 订单/销售出库单内嵌图片外置。
 *
 * 订单列表只需要文字字段；把发货凭证、备注图片的 Base64 留在订单行里会让一次
 * 订单快照从几十 KB 膨胀到十几 MB，列表必须下载并解析完整快照后才显示。
 * 这里把 data:image 去重上传到图片空间，记录中只保留 URL；同一张图片被多单
 * 复用时只上传一次，其余单据登记引用位置。
 */
import { attachImageToRecord, registerImageRef } from './imageSpace';
import type { ImageRefInput } from './imageSpace';

export interface UploadEmbeddedOrderImagesResult {
  urlByRaw: Record<string, string>;
  uploaded: number;
  failed: number;
}

type Occurrence = { raw: string; ref: ImageRefInput; tags: string[]; folder: string; name: string };

const isEmbedded = (value: unknown): value is string => (
  typeof value === 'string' && value.startsWith('data:image')
);

/**
 * 图片空间资产原始 url 是 /uploads/images/<rel>.<ext>（禁止站点静态直出）。
 * 订单/出库单里存成同源接口路径且去掉扩展名，既兼容旧前端直接 <img src>，
 * 也兼容新前端 absoluteImageUrl（生产面板会拦截图片扩展名路径）。
 */
export const toPortableOrderImageUrl = (url: string): string => {
  const raw = String(url || '').trim();
  const match = /^\/uploads\/images\/(.+)\.[a-z0-9]+$/i.exec(raw);
  return match ? `/api/images/file/${match[1]}` : raw;
};

const safeArray = (value: unknown): any[] => (Array.isArray(value) ? value : []);

function collectOccurrences(orders: any[], outbounds: any[]): Occurrence[] {
  const list: Occurrence[] = [];
  for (const order of safeArray(orders)) {
    if (!order || typeof order !== 'object') continue;
    const orderId = String(order.id || order.key || '').trim();
    if (!orderId) continue;
    const orderName = String(order.id || order.key || orderId);
    const orderFields: Array<['shipImages' | 'sellerImages', string, string[]]> = [
      ['shipImages', '发货凭证', ['发货凭证']],
      ['sellerImages', '备注图片', ['订单备注图片']],
    ];
    for (const [field, fieldLabel, tags] of orderFields) {
      const values = safeArray(order[field]);
      values.forEach((raw, index) => {
        if (!isEmbedded(raw)) return;
        list.push({
          raw,
          tags,
          folder: '订单管理',
          name: `${orderName}-${fieldLabel}${index + 1}`,
          ref: {
            module: 'sales',
            moduleLabel: '销售管理',
            childKey: 'order-manage',
            childLabel: '订单管理',
            recordKey: orderId,
            recordName: orderName,
            field: `${field}[${index}]`,
          },
        });
      });
    }
  }
  for (const outbound of safeArray(outbounds)) {
    if (!outbound || typeof outbound !== 'object') continue;
    const docNo = String(outbound.docNo || outbound.key || '').trim();
    if (!docNo) continue;
    const recordName = String(outbound.docNo || outbound.orderId || docNo);
    safeArray(outbound.images).forEach((raw, index) => {
      if (!isEmbedded(raw)) return;
      list.push({
        raw,
        tags: ['发货凭证'],
        folder: '销售出库',
        name: `${recordName}-发货凭证${index + 1}`,
        ref: {
          module: 'inventory',
          moduleLabel: '库存管理',
          childKey: 'sales-out-stats',
          childLabel: '销售出库统计',
          recordKey: docNo,
          recordName,
          field: `images[${index}]`,
        },
      });
    });
  }
  return list;
}

export function hasEmbeddedOrderImages(orders: any[], outbounds: any[] = []): boolean {
  return collectOccurrences(orders, outbounds).length > 0;
}

/** 去重上传订单、出库单内嵌图片；失败的图片原样保留，下次可重试。 */
export async function uploadEmbeddedOrderImages(
  orders: any[],
  outbounds: any[] = [],
  concurrency = 3,
): Promise<UploadEmbeddedOrderImagesResult> {
  const occurrences = collectOccurrences(orders, outbounds);
  if (occurrences.length === 0) return { urlByRaw: {}, uploaded: 0, failed: 0 };

  const grouped = new Map<string, Occurrence[]>();
  occurrences.forEach((item) => {
    const group = grouped.get(item.raw);
    if (group) group.push(item);
    else grouped.set(item.raw, [item]);
  });

  const entries = Array.from(grouped.entries());
  const uploaded = new Map<string, { imageId: string; url: string }>();
  const failedRaw = new Set<string>();
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, entries.length));
  const worker = async () => {
    while (cursor < entries.length) {
      const currentIndex = cursor++;
      const [raw, items] = entries[currentIndex];
      const first = items[0];
      try {
        const asset = await attachImageToRecord(raw, {
          module: first.ref.module,
          moduleLabel: first.ref.moduleLabel,
          childKey: first.ref.childKey,
          childLabel: first.ref.childLabel,
          recordKey: first.ref.recordKey,
          recordName: first.ref.recordName,
          field: first.ref.field,
          folder: first.folder,
          tags: first.tags,
          name: first.name,
        });
        uploaded.set(raw, { imageId: asset.imageId, url: asset.url });
      } catch {
        failedRaw.add(raw);
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const extraRefs: Array<Promise<boolean>> = [];
  for (const [raw, items] of entries) {
    const asset = uploaded.get(raw);
    if (!asset) continue;
    for (let i = 1; i < items.length; i++) {
      const ref = items[i].ref;
      extraRefs.push(registerImageRef(asset.imageId, {
        module: ref.module,
        moduleLabel: ref.moduleLabel,
        childKey: ref.childKey,
        childLabel: ref.childLabel,
        recordKey: ref.recordKey,
        recordName: ref.recordName,
        field: ref.field,
      }).catch(() => false));
    }
  }
  await Promise.all(extraRefs);

  const urlByRaw: Record<string, string> = {};
  uploaded.forEach((asset, raw) => { urlByRaw[raw] = toPortableOrderImageUrl(asset.url); });
  return {
    urlByRaw,
    uploaded: uploaded.size,
    failed: failedRaw.size,
  };
}

function replaceArray(values: unknown, urlByRaw: Record<string, string>): { values: unknown; changed: boolean } {
  if (!Array.isArray(values)) return { values, changed: false };
  let changed = false;
  const next = values.map((value) => {
    if (isEmbedded(value) && urlByRaw[value]) {
      changed = true;
      return urlByRaw[value];
    }
    return value;
  });
  return { values: changed ? next : values, changed };
}

/** 将成功上传的 data:image 替换为图片空间 URL；未上传成功的保持原样。 */
export function applyOrderImageUrls(
  orders: any[],
  outbounds: any[],
  urlByRaw: Record<string, string>,
): { orders: any[]; outbounds: any[]; changed: boolean } {
  if (!urlByRaw || Object.keys(urlByRaw).length === 0) {
    return { orders, outbounds, changed: false };
  }
  let changed = false;
  const nextOrders = safeArray(orders).map((order) => {
    if (!order || typeof order !== 'object') return order;
    const ship = replaceArray(order.shipImages, urlByRaw);
    const seller = replaceArray(order.sellerImages, urlByRaw);
    if (!ship.changed && !seller.changed) return order;
    changed = true;
    return {
      ...order,
      ...(ship.changed ? { shipImages: ship.values } : {}),
      ...(seller.changed ? { sellerImages: seller.values } : {}),
    };
  });
  const nextOutbounds = safeArray(outbounds).map((outbound) => {
    if (!outbound || typeof outbound !== 'object') return outbound;
    const images = replaceArray(outbound.images, urlByRaw);
    if (!images.changed) return outbound;
    changed = true;
    return { ...outbound, images: images.values };
  });
  return { orders: nextOrders, outbounds: nextOutbounds, changed };
}
