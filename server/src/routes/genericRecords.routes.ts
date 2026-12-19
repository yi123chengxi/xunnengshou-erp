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
  isCrossTenantGenericRecordKey,
  isGenericRecordKey,
  rawGenericTarget,
  readGenericRecordsAsLegacy,
  syncGenericRecords,
} from '../services/generic-sync';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import { notifyNewPayRequests, touchMetaCache } from './sync.routes';
import { getGenericRecord, listGenericRecords } from '../database/generic-record-store';
import { companyIndex, hasCooperationRelation, rootOfAccount } from './cooperation.routes';

const router = Router();
router.use(verifyJWT);
// 通用记录同样必须实时读取；禁止 304 条件缓存，避免查询账单/收款等页面时拿到空响应体。
router.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.vary('Authorization');
  next();
});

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
      if (!isCrossTenantGenericRecordKey(target.key)) {
        return { ok: false, key: target.key, owner: target.owner, status: 403 };
      }
      const idx = await companyIndex();
      const actorRoot = rootOfAccount(idx, user.username) || callerRoot;
      const targetRoot = rootOfAccount(idx, target.owner) || target.owner;
      if (!(await hasCooperationRelation(actorRoot, targetRoot, idx))) {
        return { ok: false, key: target.key, owner: target.owner, status: 403 };
      }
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
    const requestedUpserts = Array.isArray(req.body?.upserts)
      ? req.body.upserts
      : (Array.isArray(req.body?.rows) ? req.body.rows : []);
    // 撤销支付/收款是主账号管理员专属：子账号即使绕过前端直接调接口，也不能将付款/收款台账作废。
    if (access.key.startsWith('supplier_payments_') || access.key.startsWith('customerReceipts_')) {
      const user = userOf(req);
      const isMainOrDev = user.role === 'dev' || !user.owner || user.username === user.owner;
      const marksVoided = requestedUpserts.some((row: any) => row && row.voided === true);
      if (!isMainOrDev && marksVoided) {
        res.status(403).json({ code: 403, message: '请联系管理员撤销' });
        return;
      }
    }
    const beforePayRequests = access.key.startsWith('payment_requests_')
      ? await readGenericRecordsAsLegacy(access.key)
      : null;
    const data = await syncGenericRecords({
      key: access.key,
      operationId: String(req.body?.operationId || '').trim(),
      upserts: requestedUpserts,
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
        if (beforePayRequests) {
          const afterPayRequests = await readGenericRecordsAsLegacy(access.key);
          void notifyNewPayRequests(
            access.key,
            beforePayRequests.json || '[]',
            afterPayRequests?.json || '[]',
          );
        }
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

const dailyBookkeepingKey = (owner: string) => `daily_bookkeeping_${owner}`;

function parseDailyRows(rows: Array<{ record_json: string; updated_at: number }>): any[] {
  const out: any[] = [];
  rows.forEach(row => {
    try {
      const record = JSON.parse(row.record_json || 'null');
      if (!record || typeof record !== 'object' || Array.isArray(record)) return;
      out.push({ ...record, _rowVersion: Number(row.updated_at) || 0 });
    } catch { /* 跳过损坏行 */ }
  });
  return out;
}

function dailyImageList(record: any): string[] {
  const raw: unknown[] = Array.isArray(record?.images) ? record.images : [];
  const list: string[] = raw
    .map(item => String(item ?? '').trim())
    .filter(item => item.length > 0);
  if (list.length > 0) return Array.from(new Set(list)).slice(0, 5);
  const legacy = String(record?.image || '').trim();
  return legacy ? [legacy] : [];
}

function dailyLightRecord(record: any, includeImage: boolean): any {
  const rawImages = dailyImageList(record);
  const imagePendingMigration = rawImages.some(image => /^data:image\//i.test(image));
  const images = includeImage
    ? rawImages
    : rawImages.filter(image => !/^data:image\//i.test(image));
  const image = images[0] || '';
  const hasImage = rawImages.length > 0;
  return {
    ...record,
    image,
    images,
    hasImage,
    imagePendingMigration,
  };
}

/** 日常记账轻量列表：从记录级真表读取，默认不传输历史 Base64 图片。 */
router.get('/daily-bookkeeping/list', async (req: Request, res: Response) => {
  try {
    const user = userOf(req);
    const callerRoot = await resolveCompanyRoot(user.username).catch(() => user.owner || user.username);
    const tokenRoot = await resolveCompanyRoot(user.owner || user.username).catch(() => user.owner || user.username);
    const owner = tokenRoot || callerRoot;
    const key = dailyBookkeepingKey(owner);
    // 触发一次旧 JSON 兼容迁移；迁移完成后只读取记录级真表。
    await genericRecordSnapshot(key, { limit: 1, offset: 0 });
    const rows = await listGenericRecords(key, owner, { limit: 20000, offset: 0 });
    const list = parseDailyRows(rows).map(record => dailyLightRecord(record, false));
    res.json({
      code: 200,
      data: {
        list,
        total: list.length,
        updatedAt: rows.reduce((max, row) => Math.max(max, Number(row.updated_at) || 0), 0),
      },
    });
  } catch (err: any) {
    console.error('[records] daily-bookkeeping/list error:', err?.message || err);
    res.status(500).json({ code: 500, message: '日常记账读取失败' });
  }
});

/** 单条完整凭证：仅编辑、查看凭证或按需查看图片时调用。 */
router.get('/daily-bookkeeping/record', async (req: Request, res: Response) => {
  try {
    const user = userOf(req);
    const owner = await resolveCompanyRoot(user.owner || user.username).catch(() => user.owner || user.username);
    const recordKey = String(req.query.key || '').trim();
    if (!owner || !recordKey) {
      res.status(400).json({ code: 400, message: '缺少凭证编号' });
      return;
    }
    const row = await getGenericRecord(dailyBookkeepingKey(owner), owner, recordKey);
    if (!row || row.deleted) {
      res.status(404).json({ code: 404, message: '凭证不存在' });
      return;
    }
    let record: any = null;
    try { record = JSON.parse(row.record_json); } catch { record = null; }
    if (!record || typeof record !== 'object') {
      res.status(500).json({ code: 500, message: '凭证数据损坏' });
      return;
    }
    res.json({ code: 200, data: { record: { ...record, _rowVersion: Number(row.updated_at) || 0 } } });
  } catch (err: any) {
    console.error('[records] daily-bookkeeping/record error:', err?.message || err);
    res.status(500).json({ code: 500, message: '凭证读取失败' });
  }
});

/** 后台图片迁移专用批次：最多返回指定数量的历史 Base64 凭证。 */
router.get('/daily-bookkeeping/pending-images', async (req: Request, res: Response) => {
  try {
    const user = userOf(req);
    const owner = await resolveCompanyRoot(user.owner || user.username).catch(() => user.owner || user.username);
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 5));
    const rows = await listGenericRecords(dailyBookkeepingKey(owner), owner, { limit: 20000, offset: 0 });
    const pending = parseDailyRows(rows)
      .filter(record => dailyImageList(record).some(image => /^data:image\//i.test(image)))
      .slice(0, limit);
    res.json({ code: 200, data: { list: pending } });
  } catch (err: any) {
    console.error('[records] daily-bookkeeping/pending-images error:', err?.message || err);
    res.status(500).json({ code: 500, message: '待迁移图片读取失败' });
  }
});

export default router;

