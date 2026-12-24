/**
 * 对账管理记录级真表接口。
 *
 * 新客户端只读写 /api/reconciliation，不再通过 /api/sync 拉取 recon_db_* 整库 JSON。
 * 旧 recon_db_* / recon_records 在首次访问或服务启动时幂等迁移到 reconciliation_documents。
 */
import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { currentSyncUser, SyncUser } from '../middleware/syncGuard';
import { resolveCompanyRoot } from '../services/storageUsage';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import {
  getReconciliationRecordForActor,
  listReconciliationRecordsForRole,
  migrateLegacyReconciliationForRoot,
  reconcileRecordTargetKey,
  saveReconciliationBatchForActor,
  saveReconciliationRecordForActor,
} from '../services/reconciliation-records';
import { ReconciliationRole } from '../database/reconciliation-store';
import {
  applyReconciliationWorkflowAction,
  isReconciliationHistoryRecord,
  withdrawReconciliationWorkflow,
  type ReconciliationWorkflowAction,
  type ReconciliationWorkflowFailure,
  type ReconciliationWorkflowResult,
} from '../services/reconciliation-workflow';

const router = Router();
router.use(verifyJWT);
router.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.vary('Authorization');
  next();
});

function userOf(req: Request): SyncUser {
  const user = currentSyncUser(req) as SyncUser;
  if (!user || !user.username) throw Object.assign(new Error('未登录'), { status: 401 });
  return user;
}

async function actorContext(req: Request): Promise<{ actor: string; actorRoot: string }> {
  const user = userOf(req);
  const actorRoot = await resolveCompanyRoot(user.username).catch(() => user.owner || user.username);
  return { actor: user.username, actorRoot: actorRoot || user.owner || user.username };
}

function roleOf(value: any, fallback: ReconciliationRole = 'supplier'): ReconciliationRole {
  return value === 'purchaser' ? 'purchaser' : (value === 'supplier' ? 'supplier' : fallback);
}

function failure(res: Response, err: any) {
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error('[reconciliation] request error:', err?.message || err);
  res.status(status).json({ code: status, message: err?.message || '对账数据请求失败' });
}

function notifyRecordChanged(recKey: string, targets: string[]) {
  try {
    notifyDatasetUpdated(targets, reconcileRecordTargetKey(recKey));
  } catch { /* 通知失败由下一次查询/聚焦兜底 */ }
}

const WORKFLOW_ACTIONS: ReconciliationWorkflowAction[] = [
  'confirm', 'confirmSupplier', 'entryBySupplier', 'entryByPurchaser', 'auto', 'mismatch',
];

function notifyWorkflowChanged(result: ReconciliationWorkflowResult) {
  notifyRecordChanged(String(result.record?.key || ''), result.targets);
  try {
    if (result.supplierRoot) {
      notifyDatasetUpdated(
        [result.supplierRoot],
        `pageData_customer_bill-detail_${result.supplierRoot}`,
      );
    }
    if (result.purchaserRoot) {
      notifyDatasetUpdated([result.purchaserRoot], `purchaser_bills_${result.purchaserRoot}`);
    }
  } catch { /* 下一次同步/聚焦兜底 */ }
}

function sendWorkflowFailure(res: Response, result: ReconciliationWorkflowFailure): void {
  res.status(result.status).json({
    code: result.status,
    message: result.message,
    data: { current: result.current || null },
  });
}

/** GET /api/reconciliation?role=supplier|purchaser&since=&limit=&offset= */
router.get('/', async (req: Request, res: Response) => {
  try {
    const { actorRoot } = await actorContext(req);
    const role = roleOf(req.query.role);
    const data = await listReconciliationRecordsForRole(actorRoot, role, {
      since: Number(req.query.since) || 0,
      limit: Number(req.query.limit) || 2000,
      offset: Number(req.query.offset) || 0,
    });
    res.json({
      code: 200,
      data: {
        list: data.list,
        deletes: data.deletes,
        total: data.list.length,
        updatedAt: data.updatedAt,
      },
    });
  } catch (err: any) { failure(res, err); }
});

/** GET /api/reconciliation/changes?role=...&since=... */
router.get('/changes', async (req: Request, res: Response) => {
  try {
    const { actorRoot } = await actorContext(req);
    const role = roleOf(req.query.role);
    const since = Math.max(0, Number(req.query.since) || 0);
    const data = await listReconciliationRecordsForRole(actorRoot, role, {
      since,
      limit: Number(req.query.limit) || 2000,
      offset: Number(req.query.offset) || 0,
    });
    res.json({
      code: 200,
      data: {
        list: data.list,
        deletes: data.deletes,
        updatedAt: Math.max(since, data.updatedAt),
      },
    });
  } catch (err: any) { failure(res, err); }
});

/** GET /api/reconciliation/records/:key */
router.get('/records/:key', async (req: Request, res: Response) => {
  try {
    const { actorRoot } = await actorContext(req);
    await migrateLegacyReconciliationForRoot(actorRoot);
    const record = await getReconciliationRecordForActor(String(req.params.key || ''), actorRoot);
    if (!record) {
      res.status(404).json({ code: 404, message: '对账记录不存在或无权查看' });
      return;
    }
    res.json({ code: 200, data: { record } });
  } catch (err: any) { failure(res, err); }
});

/**
 * POST /api/reconciliation/records/initiate
 * 发起对账专用入口：只有服务器保存成功才返回 200；同一账单已有在途记录时直接返回原记录，
 * 避免请求超时重试产生两条对账申请。
 */
router.post('/records/initiate', async (req: Request, res: Response) => {
  try {
    const { actorRoot } = await actorContext(req);
    const record = req.body?.record && typeof req.body.record === 'object'
      ? { ...req.body.record }
      : null;
    if (!record) {
      res.status(400).json({ code: 400, message: '缺少对账记录内容' });
      return;
    }
    const orderNo = String(record.orderNo || '').trim();
    if (!orderNo) {
      res.status(400).json({ code: 400, message: '对账记录缺少账单行编号 orderNo' });
      return;
    }
    const current = await listReconciliationRecordsForRole(actorRoot, 'supplier', { limit: 20000 });
    const existing = current.list.find((row: any) => (
      row
      && !isReconciliationHistoryRecord(row)
      && String(row.source || '') === 'bill'
      && String(row.orderNo || '').trim() === orderNo
    ));
    if (existing) {
      res.json({
        code: 200,
        data: {
          created: false,
          key: String(existing.key || ''),
          record: existing,
          updatedAt: Number(existing._rowVersion) || 0,
        },
      });
      return;
    }
    const saved = await saveReconciliationRecordForActor(actorRoot, 'supplier', record);
    if (!saved.ok) {
      res.status(saved.status).json({
        code: saved.status,
        message: saved.message,
        data: { current: saved.current || null },
      });
      return;
    }
    notifyRecordChanged(saved.record.key, saved.targets);
    res.json({
      code: 200,
      data: {
        created: true,
        key: saved.record.key,
        record: saved.record,
        updatedAt: saved.updatedAt,
      },
    });
  } catch (err: any) { failure(res, err); }
});

/** POST /api/reconciliation/records/batch — 单条或少量记录批量保存 */
router.post('/records/batch', async (req: Request, res: Response) => {
  try {
    const { actorRoot } = await actorContext(req);
    const role = roleOf(req.body?.role);
    const upserts = Array.isArray(req.body?.upserts) ? req.body.upserts : [];
    const deletes = Array.isArray(req.body?.deletes) ? req.body.deletes : [];
    const result = await saveReconciliationBatchForActor(actorRoot, role, upserts, deletes);
    result.applied.forEach(item => notifyRecordChanged(item.key, item.targets));
    res.json({
      code: 200,
      data: {
        applied: result.applied.map(item => ({
          key: item.key,
          record: item.record,
          updatedAt: item.updatedAt,
        })),
        conflicts: result.conflicts,
        rejected: result.rejected,
      },
    });
  } catch (err: any) { failure(res, err); }
});

/**
 * 对账完成统一动作：服务器事务更新对账记录、供应商账单和采购商采购账单。
 * Web、小程序和后续客户端都必须走这里，不能再由浏览器直接写对方账单。
 */
router.post('/records/:key/complete', async (req: Request, res: Response) => {
  try {
    const { actor, actorRoot } = await actorContext(req);
    const key = String(req.params.key || '').trim();
    const action = String(req.body?.action || '') as ReconciliationWorkflowAction;
    if (!key) {
      res.status(400).json({ code: 400, message: '缺少对账记录编号' });
      return;
    }
    if (!WORKFLOW_ACTIONS.includes(action)) {
      res.status(400).json({ code: 400, message: '不支持的对账完成动作' });
      return;
    }
    const result = await applyReconciliationWorkflowAction({
      key,
      actor,
      actorRoot,
      action,
      mismatchReason: String(req.body?.mismatchReason || req.body?.reason || '').trim() || undefined,
    });
    if (!result.ok) {
      sendWorkflowFailure(res, result);
      return;
    }
    notifyWorkflowChanged(result);
    res.json({ code: 200, data: result });
  } catch (err: any) { failure(res, err); }
});

/** 撤回对账：按记录 key 或账单凭证定位，服务器验证未完成后才回滚双方账单。 */
router.post(['/withdraw', '/records/:key/withdraw'], async (req: Request, res: Response) => {
  try {
    const { actor, actorRoot } = await actorContext(req);
    const result = await withdrawReconciliationWorkflow({
      key: String(req.params.key || req.body?.key || req.body?.recordKey || '').trim() || undefined,
      orderNo: String(req.body?.orderNo || req.body?.orderId || '').trim() || undefined,
      docNo: String(req.body?.docNo || req.body?.outboundNo || '').trim() || undefined,
      actor,
      actorRoot,
    });
    if (!result.ok) {
      sendWorkflowFailure(res, result);
      return;
    }
    notifyWorkflowChanged(result);
    res.json({ code: 200, data: result });
  } catch (err: any) { failure(res, err); }
});

/** PUT /api/reconciliation/records/:key — 保存/更新单条对账记录 */
router.put('/records/:key', async (req: Request, res: Response) => {
  try {
    const { actorRoot } = await actorContext(req);
    const key = String(req.params.key || '').trim();
    const record = req.body?.record && typeof req.body.record === 'object'
      ? { ...req.body.record, key }
      : { ...(req.body || {}), key };
    const result = await saveReconciliationRecordForActor(
      actorRoot,
      roleOf(req.body?.role),
      record,
      req.body?.expectedVersion,
    );
    if (!result.ok) {
      res.status(result.status).json({ code: result.status, message: result.message, data: { current: result.current || null } });
      return;
    }
    notifyRecordChanged(key, result.targets);
    res.json({
      code: 200,
      data: { key, record: result.record, updatedAt: result.updatedAt },
    });
  } catch (err: any) { failure(res, err); }
});

/** DELETE /api/reconciliation/records/:key — 兼容旧语义，但实际走安全撤回事务。 */
router.delete('/records/:key', async (req: Request, res: Response) => {
  try {
    const { actor, actorRoot } = await actorContext(req);
    const key = String(req.params.key || '').trim();
    const result = await withdrawReconciliationWorkflow({ key, actor, actorRoot });
    if (!result.ok) {
      sendWorkflowFailure(res, result);
      return;
    }
    notifyWorkflowChanged(result);
    res.json({ code: 200, data: { key, deleted: true, updatedAt: result.updatedAt, workflow: result } });
  } catch (err: any) { failure(res, err); }
});

export default router;
