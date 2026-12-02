/**
 * 通用记录级同步接口。
 *
 * 列表读取按 limit/offset 分页；后续同步按 since 拉增量；
 * 写入只提交变化行和显式删除，不再让客户端上传整份数组。
 */
import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { SyncUser, isKeyAllowed } from '../middleware/syncGuard';
import { resolveCompanyRoot } from '../services/storageUsage';
import {
  canonicalGenericTarget,
  genericRecordChanges,
  genericRecordSnapshot,
  isGenericRecordKey,
  rawGenericTarget,
  syncGenericRecords,
} from '../services/generic-sync';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import { touchMetaCache } from './sync.routes';

const router = Router();
router.use(verifyJWT);

function userOf(req: Request): SyncUser {
  return (req as any).user as SyncUser;
}

async function authorizeGenericKey(
  req: Request,
  key: string,
  action: 'read' | 'write',
): Promise<{ ok: boolean; key: string; owner: string; status: number }> {
  if (!isGenericRecordKey(key) || !rawGenericTarget(key)) {
    return { ok: false, key, owner: '', status: 400 };
  }
  const user = userOf(req);
  const target = await canonicalGenericTarget(key);
  if (!target) return { ok: false, key, owner: '', status: 400 };
  if (!isKeyAllowed(target.key, user, action)) {
    return { ok: false, key: target.key, owner: target.owner, status: 403 };
  }
  if (user.role !== 'dev') {
    const callerRoot = await resolveCompanyRoot(user.username).catch(() => user.owner || user.username);
    const tokenRoot = await resolveCompanyRoot(user.owner || user.username).catch(() => user.owner || user.username);
    if (target.owner !== callerRoot && target.owner !== tokenRoot) {
      return { ok: false, key: target.key, owner: target.owner, status: 403 };
    }
  }
  return { ok: true, key: target.key, owner: target.owner, status: 200 };
}

router.get('/snapshot', async (req: Request, res: Response) => {
  try {
    const key = String(req.query.key || '').trim();
    const access = await authorizeGenericKey(req, key, 'read');
    if (!access.ok) {
      res.status(access.status).json({
        code: access.status,
        message: access.status === 403 ? '无权读取该数据' : '数据键不合法',
      });
      return;
    }
    const data = await genericRecordSnapshot(access.key, {
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
    });
    touchMetaCache(access.key, data.updatedAt);
    res.json({ code: 200, data });
  } catch (err: any) {
    console.error('[records] snapshot error:', err?.message || err);
    res.status(err?.status || 500).json({ code: err?.status || 500, message: '记录读取失败' });
  }
});

router.get('/changes', async (req: Request, res: Response) => {
  try {
    const key = String(req.query.key || '').trim();
    const access = await authorizeGenericKey(req, key, 'read');
    if (!access.ok) {
      res.status(access.status).json({
        code: access.status,
        message: access.status === 403 ? '无权读取该数据' : '数据键不合法',
      });
      return;
    }
    const data = await genericRecordChanges(access.key, Number(req.query.since) || 0, {
      limit: Number(req.query.limit) || 200,
      offset: Number(req.query.offset) || 0,
    });
    touchMetaCache(access.key, data.updatedAt);
    res.json({ code: 200, data });
  } catch (err: any) {
    console.error('[records] changes error:', err?.message || err);
    res.status(err?.status || 500).json({ code: err?.status || 500, message: '增量读取失败' });
  }
});

router.post('/sync', async (req: Request, res: Response) => {
  try {
    const key = String(req.body?.key || '').trim();
    const access = await authorizeGenericKey(req, key, 'write');
    if (!access.ok) {
      res.status(access.status).json({
        code: access.status,
        message: access.status === 403 ? '无权写入该数据' : '数据键不合法',
      });
      return;
    }
    const data = await syncGenericRecords({
      key: access.key,
      operationId: String(req.body?.operationId || '').trim(),
      upserts: Array.isArray(req.body?.upserts)
        ? req.body.upserts
        : (Array.isArray(req.body?.rows) ? req.body.rows : []),
      deletes: Array.isArray(req.body?.deletes)
        ? req.body.deletes
        : (Array.isArray(req.body?.removedIds) ? req.body.removedIds : []),
      positions: req.body?.positions,
      rowVersions: req.body?.rowVersions,
      baseVersion: Number(req.body?.baseVersion) || 0,
      allowBulkDelete: req.body?.allowBulkDelete === true,
    });
    if (!data.duplicate) {
      try {
        touchMetaCache(access.key, data.updatedAt);
        notifyDatasetUpdated([access.owner], access.key);
      } catch { /* 实时通知失败时仍由页面刷新/增量轮询兜底 */ }
    }
    res.json({ code: 200, data });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    console.error('[records] sync error:', err?.message || err);
    res.status(status).json({
      code: status,
      message: status === 500 ? '记录写入失败' : err.message,
    });
  }
});

export default router;

