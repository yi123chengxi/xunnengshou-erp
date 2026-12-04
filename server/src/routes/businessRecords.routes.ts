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
  countBusinessRecords,
  reserveBusinessDocumentSequence,
} from '../database/business-record-store';
import {
  businessRecordSnapshot,
  businessRecordChanges,
  ensureBusinessRecordsMigrated,
  normalizeBusinessRows,
  recordReferencesRoot,
  businessRecordBelongsToActor,
  createBusinessOrder,
  reorderBusinessRecords,
  reserveBusinessRecordVersion,
} from '../services/business-records';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import { touchMetaCache } from './sync.routes';

const router = Router();
router.use(verifyJWT);

const actorOf = (req: Request): string => String((req as any).user?.username || '');
const roleOf = (req: Request): string => String((req as any).user?.role || '');
const LEGACY_KEYS: Record<BusinessRecordKind, string> = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales-order-manage_',
  bills: 'pageData_customer_bill-detail_',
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

/** GET /api/bizdata/:kind/snapshot?owner=&limit=&offset= */
router.get('/:kind/snapshot', async (req: Request, res: Response) => {
  try {
    // 商品/订单/账单是实时权威数据，禁止浏览器、代理或 CDN 把旧快照作为 304 继续复用。
    // 否则一端刚保存后，另一端可能持续拿到旧 ETag 对应的缓存副本，直到整页刷新才更新。
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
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

/** POST /api/bizdata/orders/create：服务端原子分配 MC 编号并创建订单。 */
router.post('/orders/create', async (req: Request, res: Response) => {
  try {
    const actor = actorOf(req);
    const actorOwner = await marketOwnerOf(actor);
    if (!actorOwner) {
      res.status(401).json({ code: 401, message: '未认证' });
      return;
    }
    const requestedOwner = String(req.body?.owner || actorOwner);
    const targetOwner = await marketOwnerOf(requestedOwner);
    if (roleOf(req) !== 'dev' && targetOwner !== actorOwner) {
      res.status(403).json({ code: 403, message: '只能在当前租户创建订单' });
      return;
    }
    await ensureBusinessRecordsMigrated('orders', targetOwner);
    const created = await createBusinessOrder(targetOwner, req.body?.record);
    const legacyKey = `${LEGACY_KEYS.orders}${targetOwner}`;
    try {
      touchMetaCache(legacyKey, created.updatedAt);
      notifyDatasetUpdated([targetOwner], legacyKey);
    } catch { /* 记录轮询兜底 */ }
    res.json({ code: 200, data: created });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    console.error('[bizdata] orders create error:', err?.message || err);
    res.status(status).json({ code: status, message: status === 500 ? '订单创建失败' : err.message });
  }
});

/** POST /api/bizdata/sequences/reserve：为租户业务单据原子预留连续序号。 */
router.post('/sequences/reserve', async (req: Request, res: Response) => {
  try {
    const actorOwner = await marketOwnerOf(actorOf(req));
    if (!actorOwner) {
      res.status(401).json({ code: 401, message: '未认证' });
      return;
    }
    const requestedOwner = String(req.body?.owner || actorOwner);
    const targetOwner = await marketOwnerOf(requestedOwner);
    if (roleOf(req) !== 'dev' && targetOwner !== actorOwner) {
      res.status(403).json({ code: 403, message: '只能为当前租户分配单据编号' });
      return;
    }
    const values = await reserveBusinessDocumentSequence(
      targetOwner,
      String(req.body?.namespace || ''),
      Number(req.body?.count) || 1,
      Number(req.body?.minLast) || 0,
    );
    res.json({ code: 200, data: { values } });
  } catch (err: any) {
    const status = Number(err?.status) || 400;
    console.error('[bizdata] sequence reserve error:', err?.message || err);
    res.status(status).json({ code: status, message: err?.message || '单据编号分配失败' });
  }
});

/**
 * POST /api/bizdata/:kind/batch
 * body: { owner, updatedAt, upserts, deletes, order? }
 * upserts 中的记录按 key/id 幂等；deletes 写墓碑；order 为发生结构变化时的有序 key 列表。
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
    const normalized = normalizeBusinessRows(kind, rawUpserts);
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
    const positions = req.body?.positions && typeof req.body.positions === 'object'
      ? req.body.positions as Record<string, unknown>
      : {};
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
    }> = [];
    for (const row of normalized) {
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
      const position = Number(positions[row.key]);
      authorizedWrites.push({
        recKey: row.key,
        recordJson: JSON.stringify(row.record),
        updatedAt: updatedAt + authorizedWrites.length,
        sortOrder: Number.isFinite(position) ? position : updatedAt + authorizedWrites.length,
      });
    }
    await upsertBusinessRecordsBulk(kind, targetOwner, authorizedWrites);
    const written = authorizedWrites.length;

    const authorizedDeletes: Array<{ recKey: string; updatedAt: number }> = [];
    for (const key of deletes) {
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
        updatedAt: updatedAt + written + deleted,
      },
    });
  } catch (err: any) {
    console.error(`[bizdata] ${req.params.kind} batch error:`, err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
