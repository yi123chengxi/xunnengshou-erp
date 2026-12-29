import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { marketOwnerOf } from '../services/market-listings';
import { companyIndex, rootOfAccount, hasCooperationRelation } from './cooperation.routes';
import {
  isBusinessRecordKind,
  BusinessRecordKind,
  upsertBusinessRecordsBulk,
  deleteBusinessRecordsBulk,
  getBusinessRecord,
  getBusinessRecordsByKeys,
  findBusinessRecordStates,
  countBusinessRecords,
  getProductRecordByUid,
  countForeignProductContentHashes,
  productContentHash,
} from '../database/business-record-store';
import {
  businessRecordSnapshot,
  businessRecordChanges,
  ensureBusinessRecordsMigrated,
  normalizeBusinessRows,
  mergeProtectedOrderRecord,
  preserveExistingBillPriceLock,
  recordKeyOf,
  recordReferencesRoot,
  businessRecordBelongsToActor,
  reorderBusinessRecords,
  reserveBusinessRecordVersion,
} from '../services/business-records';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import { touchMetaCache } from './sync.routes';
import { completedReconciliationProtectsBill } from '../services/reconciliation-workflow';
import {
  productAvailabilityOverview,
  productReservationDetail,
  resolveProductAvailability,
} from '../services/product-availability';

const router = Router();
router.use(verifyJWT);
// 记录快照属于按租户实时变化的数据。若允许浏览器/代理按 ETag 返回 304，
// fetch 会得到无响应体的 304，客户端无法装配最新列表，页面会误显示为空。
router.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.vary('Authorization');
  next();
});

const actorOf = (req: Request): string => String((req as any).user?.username || '');
const roleOf = (req: Request): string => String((req as any).user?.role || '');
const LEGACY_KEYS: Record<BusinessRecordKind, string> = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales_order-manage_',
  bills: 'pageData_customer_bill-detail_',
  purchases: 'purchaser_bills_',
};

function kindOf(req: Request): BusinessRecordKind | null {
  const kind = String(req.params.kind || '');
  return isBusinessRecordKind(kind) ? kind : null;
}

async function canReadTarget(
  req: Request,
  kind: BusinessRecordKind,
  targetOwner: string,
  actorOwner: string,
): Promise<boolean> {
  if (roleOf(req) === 'dev' || targetOwner === actorOwner) return true;
  try {
    const idx = await companyIndex();
    const actorRoot = rootOfAccount(idx, actorOf(req)) || actorOwner;
    const targetRoot = rootOfAccount(idx, targetOwner) || targetOwner;
    return actorRoot !== targetRoot && await hasCooperationRelation(actorRoot, targetRoot, idx);
  } catch {
    return false;
  }
}

async function canWriteTarget(
  req: Request,
  kind: BusinessRecordKind,
  targetOwner: string,
  actorOwner: string,
): Promise<boolean> {
  if (roleOf(req) === 'dev' || targetOwner === actorOwner) return true;
  // 商品清单只允许本租户写；账单跨租户协作要求有效合作关系。
  if (kind === 'products') return false;
  // 采购商/市场买家可能尚未建立长期合作，但每条订单必须携带本人 pushRef
  // 或采购商凭证；逐行校验在下方 batch handler 内完成。
  if (kind === 'orders') return true;
  try {
    const idx = await companyIndex();
    const actorRoot = rootOfAccount(idx, actorOf(req)) || actorOwner;
    const targetRoot = rootOfAccount(idx, targetOwner) || targetOwner;
    return actorRoot !== targetRoot && await hasCooperationRelation(actorRoot, targetRoot, idx);
  } catch {
    return false;
  }
}

/**
 * POST /api/bizdata/products/availability
 * 订单编辑、商品列表与占用明细统一从服务端商品/订单记录表读取。
 * mode=resolve 只解析当前单据涉及的编码；mode=overview 返回列表页库存汇总；
 * mode=reservations 返回单个商品的占用订单明细，三者共用同一占用口径。
 */
router.post('/products/availability', async (req: Request, res: Response) => {
  try {
    const actor = actorOf(req);
    const actorOwner = await marketOwnerOf(actor);
    if (!actorOwner) {
      res.status(401).json({ code: 401, message: '未认证' });
      return;
    }
    const requestedOwner = String(req.body?.owner || actorOwner);
    const targetOwner = await marketOwnerOf(requestedOwner);
    if (!(await canReadTarget(req, 'products', targetOwner, actorOwner))) {
      res.status(403).json({ code: 403, message: '无权读取该租户商品与库存' });
      return;
    }

    const mode = String(req.body?.mode || 'resolve');
    if (mode === 'overview') {
      const data = await productAvailabilityOverview(targetOwner);
      res.json({ code: 200, data });
      return;
    }
    if (mode === 'reservations') {
      const productCode = String(req.body?.productCode || '').trim();
      if (!productCode) {
        res.status(400).json({ code: 400, message: '缺少商品编码' });
        return;
      }
      const data = await productReservationDetail(targetOwner, productCode);
      res.json({ code: 200, data });
      return;
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const data = await resolveProductAvailability(
      targetOwner,
      items,
      req.body?.excludeOrderIds,
    );
    res.json({ code: 200, data });
  } catch (err: any) {
    console.error('[bizdata] products availability error:', err?.message || err);
    res.status(500).json({ code: 500, message: '商品与可用库存解析失败' });
  }
});

/** GET /api/bizdata/:kind/snapshot?owner=&limit=&offset= */
router.get('/:kind/snapshot', async (req: Request, res: Response) => {
  try {
    const kind = kindOf(req);
    if (!kind) { res.status(404).json({ code: 404, message: '未知业务数据类型' }); return; }
    const actor = actorOf(req);
    const actorOwner = await marketOwnerOf(actor);
    if (!actorOwner) { res.status(401).json({ code: 401, message: '未认证' }); return; }
    const requestedOwner = String(req.query.owner || actorOwner);
    const targetOwner = await marketOwnerOf(requestedOwner);
    if (!(await canReadTarget(req, kind, targetOwner, actorOwner))) {
      res.status(403).json({ code: 403, message: '无权读取该租户记录' });
      return;
    }
    const since = Number(req.query.since);
    const data = Number.isFinite(since) && req.query.since !== undefined
      ? await businessRecordChanges(kind, targetOwner, since, {
          limit: Number(req.query.limit) || 20000,
          offset: Number(req.query.offset) || 0,
        })
      : await businessRecordSnapshot(kind, targetOwner, {
          limit: Number(req.query.limit) || 20000,
          offset: Number(req.query.offset) || 0,
        });
    res.json({ code: 200, data });
  } catch (err: any) {
    console.error(`[bizdata] ${req.params.kind} snapshot error:`, err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * POST /api/bizdata/:kind/batch
 * body: { owner, updatedAt, upserts, deletes, order?, allowBulkDelete?, reviveKeys?, insertOnly? }
 * upserts 中的记录按 key/id 幂等；deletes 写墓碑；order 为发生结构变化时的有序 key 列表。
 * insertOnly=true 时，已存在的未删行一律跳过并计入 existedKeys（跨租户追加只需上报新增行，
 * 不必先把对方整桶读回本地）。
 */
router.post(['/:kind/batch', '/:kind/sync'], async (req: Request, res: Response) => {
  try {
    const kind = kindOf(req);
    if (!kind) { res.status(404).json({ code: 404, message: '未知业务数据类型' }); return; }
    const actor = actorOf(req);
    const actorOwner = await marketOwnerOf(actor);
    if (!actorOwner) { res.status(401).json({ code: 401, message: '未认证' }); return; }
    const requestedOwner = String(req.body?.owner || actorOwner);
    const targetOwner = await marketOwnerOf(requestedOwner);
    if (!(await canWriteTarget(req, kind, targetOwner, actorOwner))) {
      res.status(403).json({ code: 403, message: '无权写入该租户记录' });
      return;
    }
    // 首次写入前也先完成旧 JSON 迁移，避免“新表已有新行”导致旧行被误判为已迁移。
    await ensureBusinessRecordsMigrated(kind, targetOwner);

    const rawUpserts = Array.isArray(req.body?.upserts) ? req.body.upserts.slice(0, 2000) : [];
    let preparedUpserts = rawUpserts;
    if (kind === 'orders' && rawUpserts.length > 0) {
      // 订单状态和日志不能被旧浏览器整行快照回退。先与服务器现有行做保护性合并，
      // 再进入统一规范化与落库。
      const rawKeys = rawUpserts.map((row: any) => recordKeyOf(kind, row)).filter(Boolean);
      const existingRows = await getBusinessRecordsByKeys(kind, targetOwner, rawKeys);
      preparedUpserts = rawUpserts.map((row: any) => {
        const key = recordKeyOf(kind, row);
        const existing = key ? existingRows.get(key) : undefined;
        if (!existing || existing.deleted) return row;
        let previous: any = null;
        try { previous = JSON.parse(existing.recordJson); } catch { previous = null; }
        return previous ? mergeProtectedOrderRecord(previous, row) : row;
      });
    }
    if ((kind === 'bills' || kind === 'purchases') && rawUpserts.length > 0) {
      // 终态账单价格锁由服务端最后兜底：旧客户端未携带快照时沿用数据库已有锁；
      // 新客户端撤回时显式传 _priceLock:null 才允许解锁重算。
      const rawKeys = rawUpserts.map((row: any) => recordKeyOf(kind, row)).filter(Boolean);
      const existingRows = await getBusinessRecordsByKeys(kind, targetOwner, rawKeys);
      preparedUpserts = await Promise.all(rawUpserts.map(async (row: any) => {
        const key = recordKeyOf(kind, row);
        const existing = key ? existingRows.get(key) : undefined;
        let incoming = row;
        if (
          existing && !existing.deleted
          && incoming && typeof incoming === 'object'
          && Object.prototype.hasOwnProperty.call(incoming, '_priceLock')
          && incoming._priceLock === null
          && await completedReconciliationProtectsBill(kind, targetOwner, incoming)
        ) {
          // 已完成对账由服务器事务形成最终状态；旧端新时间戳不能把终态账单解锁回“待对账”。
          incoming = { ...incoming };
          delete incoming._priceLock;
          delete incoming._priceLockReleasedAt;
        }
        return preserveExistingBillPriceLock(
          kind,
          incoming,
          existing && !existing.deleted ? existing.recordJson : undefined,
        );
      }));
    }
    const normalized = normalizeBusinessRows(kind, preparedUpserts);
    const productMetaByKey = new Map<string, {
      recordUid: string;
      originTenant: string;
      sourceRecordUid: string;
    }>();
    if (kind === 'products') {
      for (const raw of rawUpserts) {
        const key = recordKeyOf(kind, raw);
        if (!key) continue;
        productMetaByKey.set(key, {
          recordUid: String(raw?._recordUid || '').trim(),
          originTenant: String(raw?._originTenant || '').trim(),
          sourceRecordUid: String(raw?._sourceRecordUid || '').trim(),
        });
      }
    }
    const deletes: string[] = Array.isArray(req.body?.deletes)
      ? Array.from(new Set<string>(
          req.body.deletes.map((key: any) => String(key || '').trim()).filter(Boolean),
        )).slice(0, 2000)
      : [];
    // 旧客户端/新电脑初始空白可能把 "[]" 误解释成删除整表。无新增且一次删除达到 50 条，
    // 或删除数量覆盖当前全部有效记录时，必须携带页面明确产生的 allowBulkDelete=true，
    // 否则整个请求 fail-closed。
    // 该保护位于服务端：即使其他浏览器仍运行旧包，也不能再清空商品、订单或账单真表。
    if (normalized.length === 0 && deletes.length > 0 && req.body?.allowBulkDelete !== true) {
      const activeCount = await countBusinessRecords(kind, targetOwner);
      if (activeCount > 0 && (deletes.length >= activeCount || deletes.length >= 50)) {
        res.status(409).json({
          code: 409,
          message: '已阻止未确认的整表清空；请通过页面删除操作重试',
        });
        return;
      }
    }
    const requestedTs = Number(req.body?.updatedAt);
    const requestedVersion = Number.isFinite(requestedTs) && requestedTs > 0
      ? Math.min(Math.floor(requestedTs), Date.now() + 5 * 60_000)
      : 0;
    const updatedAt = await reserveBusinessRecordVersion(
      kind,
      targetOwner,
      normalized.length + deletes.length + 1,
      requestedVersion,
    );
    const rejected: Array<{ key: string; reason: string }> = [];
    // 墓碑防复活：版本号总是新的，所以“哪台电脑先推”不能决定结果，必须由服务端裁定
    // 已删除的行不允许被一次普通 upsert 写活。仅回收站恢复这类显式 revive 请求可覆盖。
    const reviveKeys = new Set<string>(
      Array.isArray(req.body?.reviveKeys)
        ? req.body.reviveKeys.map((key: any) => String(key || '').trim()).filter(Boolean)
        : [],
    );
    const resurrectBlocked: string[] = [];
    const deleteMisses: string[] = [];
    let tombstoned = new Set<string>();
    const guardKeys = normalized.map(row => row.key).filter(key => !reviveKeys.has(key));
    const guardKeySet = new Set(guardKeys);
    // 一次批量读取同时服务两个守卫：哪些 upsert 会复活墓碑、哪些 delete 根本没命中任何行。
    const knownStates = await findBusinessRecordStates(kind, targetOwner, [...guardKeys, ...deletes]);
    if (guardKeys.length > 0) {
      tombstoned = new Set(
        Array.from(knownStates.entries())
          .filter(([key, state]) => state.deleted && guardKeySet.has(key))
          .map(([key]) => key),
      );
    }
    const positions = req.body?.positions && typeof req.body.positions === 'object'
      ? req.body.positions as Record<string, unknown>
      : {};
    const insertOnly = req.body?.insertOnly === true;
    const existedKeys: string[] = [];
    const crossTenant = targetOwner !== actorOwner && roleOf(req) !== 'dev';
    let idx: any = null;
    const rootOf = (username: string): string => {
      if (!idx) return username;
      return rootOfAccount(idx, username) || username;
    };
    if (crossTenant) idx = await companyIndex();
    const actorRoot = crossTenant ? rootOf(actor) : actorOwner;

    const authorizedWrites: Array<{
      recKey: string;
      recordJson: string;
      updatedAt: number;
      sortOrder: number;
      recordUid?: string;
      originTenant?: string;
      sourceRecordUid?: string | null;
      contentHash?: string;
    }> = [];
    const existingProductRows = kind === 'products'
      ? await getBusinessRecordsByKeys('products', targetOwner, normalized.map(row => row.key))
      : null;
    const newProductHashes: string[] = [];
    for (const row of normalized) {
      if (tombstoned.has(row.key)) {
        resurrectBlocked.push(row.key);
        continue;
      }
      // 只新增模式：行已经存在（且未被删）就跳过。用墓碑守卫那次批量查的结果判定，
      // 不额外读库，也不依赖调用方持有对方整桶快照。
      const known = knownStates.get(row.key);
      if (insertOnly && known && !known.deleted) {
        existedKeys.push(row.key);
        continue;
      }
      if (crossTenant) {
        const pointsToActor = recordReferencesRoot(kind, row.record, actorRoot, rootOf);
        const existingRow = await getBusinessRecord(kind, targetOwner, row.key);
        let existingPointsToActor = false;
        if (existingRow && !existingRow.deleted) {
          try {
            existingPointsToActor = recordReferencesRoot(
              kind,
              JSON.parse(existingRow.record_json),
              actorRoot,
              rootOf,
            );
          } catch { /* 坏行按无权处理 */ }
        }
        const allowed = existingRow ? existingPointsToActor : pointsToActor;
        if (!allowed) {
          rejected.push({ key: row.key, reason: '记录凭证未指向当前租户' });
          continue;
        }
      }
      let recordUid: string | undefined;
      let originTenant: string | undefined;
      let sourceRecordUid: string | null | undefined;
      let contentHash: string | undefined;
      if (kind === 'products') {
        const meta = productMetaByKey.get(row.key) || { recordUid: '', originTenant: '', sourceRecordUid: '' };
        const existing = existingProductRows?.get(row.key);
        if (existing) {
          if (meta.recordUid && existing.recordUid && meta.recordUid !== existing.recordUid) {
            rejected.push({ key: row.key, reason: '记录身份与服务器不一致，已拒绝覆盖' });
            continue;
          }
          if (meta.originTenant && existing.originTenant && meta.originTenant !== existing.originTenant) {
            rejected.push({ key: row.key, reason: '原始租户不可修改' });
            continue;
          }
          recordUid = existing.recordUid;
          originTenant = existing.originTenant || targetOwner;
          sourceRecordUid = existing.sourceRecordUid || null;
        } else {
          // 已携带全局身份的旧缓存被误传到另一个租户：这是原记录，不能伪装成本租户新增。
          if (meta.recordUid) {
            const identity = await getProductRecordByUid(meta.recordUid);
            if (identity && identity.owner !== targetOwner) {
              rejected.push({ key: row.key, reason: '记录身份属于其他租户，已拒绝跨租户复写' });
              continue;
            }
            if (identity && identity.rec_key !== row.key) {
              rejected.push({ key: row.key, reason: '记录身份已被本租户另一条记录占用' });
              continue;
            }
          }
          if (meta.originTenant && meta.originTenant !== targetOwner && !meta.sourceRecordUid) {
            rejected.push({ key: row.key, reason: '原始租户与目标租户不一致，且没有授权复制来源' });
            continue;
          }
          if (meta.sourceRecordUid) {
            const source = await getProductRecordByUid(meta.sourceRecordUid);
            if (!source || Number(source.deleted) === 1) {
              rejected.push({ key: row.key, reason: '复制来源记录不存在或已删除' });
              continue;
            }
            const sourceOwner = String(source.origin_tenant || source.owner || '');
            const authorized = source.owner === targetOwner
              || await canReadTarget(req, 'products', sourceOwner, actorOwner);
            if (!authorized) {
              rejected.push({ key: row.key, reason: '无权复制该来源租户的商品记录' });
              continue;
            }
            originTenant = targetOwner;
            sourceRecordUid = String(source.record_uid || '');
          } else {
            originTenant = targetOwner;
            sourceRecordUid = null;
          }
          contentHash = productContentHash(row.record);
          newProductHashes.push(contentHash);
        }
      }
      const position = Number(positions[row.key]);
      authorizedWrites.push({
        recKey: row.key,
        recordJson: JSON.stringify(row.record),
        updatedAt: updatedAt + authorizedWrites.length,
        sortOrder: Number.isFinite(position) ? position : updatedAt + authorizedWrites.length,
        ...(kind === 'products' ? {
          recordUid,
          originTenant,
          sourceRecordUid,
          contentHash,
        } : {}),
      });
    }
    if (kind === 'products' && newProductHashes.length > 0) {
      try {
        const foreignHashes = await countForeignProductContentHashes(targetOwner, newProductHashes);
        const matched = newProductHashes.filter(hash => (foreignHashes.get(hash) || 0) > 0).length;
        if (newProductHashes.length >= 10 && matched >= 10 && matched / newProductHashes.length >= 0.8) {
          console.warn('[bizdata-audit] 商品新增批次与他租户内容高度重合（仅审计，不拦截）', {
            owner: targetOwner,
            newRows: newProductHashes.length,
            identicalToOtherTenant: matched,
          });
        }
      } catch { /* 审计失败不影响写入 */ }
    }
    await upsertBusinessRecordsBulk(kind, targetOwner, authorizedWrites);
    const written = authorizedWrites.length;

    const authorizedDeletes: Array<{ recKey: string; updatedAt: number }> = [];
    const orderDeleteExplicit = kind === 'orders' && req.body?.allowBulkDelete === true;
    const existingOrderDeletes = kind === 'orders' && orderDeleteExplicit && deletes.length > 0
      ? await getBusinessRecordsByKeys('orders', targetOwner, deletes)
      : null;
    for (const key of deletes) {
      if (kind === 'orders') {
        if (!orderDeleteExplicit) {
          rejected.push({ key, reason: '订单只能取消或合并，删除前必须由拆分撤回明确授权' });
          continue;
        }
        const existing = existingOrderDeletes?.get(key);
        if (existing && !existing.deleted) {
          let record: any = null;
          try { record = JSON.parse(existing.recordJson || '{}'); } catch { record = null; }
          if (!record || !String(record.splitFromId || '').trim()) {
            rejected.push({ key, reason: '普通订单不能删除；仅缺货拆分生成的子订单可在撤回拆分时删除' });
            continue;
          }
        }
      }
      if (crossTenant) {
        const deletable = kind === 'orders' && await businessRecordBelongsToActor(
          kind,
          targetOwner,
          key,
          actorRoot,
          rootOf,
        );
        if (!deletable) {
          rejected.push({ key, reason: '跨租户记录只能由创建方删除' });
          continue;
        }
      }
      authorizedDeletes.push({
        recKey: key,
        updatedAt: updatedAt + written + authorizedDeletes.length,
      });
    }
    await deleteBusinessRecordsBulk(kind, targetOwner, authorizedDeletes);
    const deleted = authorizedDeletes.length;
    // 页面会为同一行同时上报 key/productKey/id 等多个身份，部分 miss 是正常的；
    // 但“一个都没命中”说明删除的键与实际 rec_key 口径不一致，必须让调用方知道此次真的没删掉任何东西。
    authorizedDeletes.forEach((row) => {
      if (!knownStates.has(row.recKey)) deleteMisses.push(row.recKey);
    });

    const order: string[] = Array.isArray(req.body?.order)
      ? Array.from(new Set<string>(
          req.body.order.map((key: any) => String(key || '').trim()).filter(Boolean),
        ))
      : [];
    // 跨租户请求只允许写带本人凭证的记录；列表重排会影响对方整桶，跨租户一律忽略。
    if (order.length > 0 && !crossTenant) {
      await reorderBusinessRecords(kind, targetOwner, order, updatedAt + written + deleted + 1);
    }

    // 记录表写入完成后立即通知同租户所有在线浏览器。商品/订单/账单走独立记录接口，
    // 不会再经过 /api/sync 的旧整表通知；缺这一步时另一端只能等 60 秒轮询。
    const legacyKey = `${LEGACY_KEYS[kind]}${targetOwner}`;
    try {
      touchMetaCache(legacyKey, updatedAt + written + deleted);
      notifyDatasetUpdated([targetOwner], legacyKey);
    } catch { /* 实时通知失败不影响写库，客户端仍有增量轮询兜底 */ }

    res.json({
      code: 200,
      data: {
        written,
        deleted,
        reordered: crossTenant ? 0 : order.length,
        rejected,
        resurrectBlocked,
        deleteMisses,
        existedKeys,
        updatedAt: updatedAt + written + deleted,
      },
    });
  } catch (err: any) {
    console.error(`[bizdata] ${req.params.kind} batch error:`, err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
