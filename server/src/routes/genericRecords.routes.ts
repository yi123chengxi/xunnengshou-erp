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
  explicitRecordKey,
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
    const requestedDeletes = Array.isArray(req.body?.deletes)
      ? req.body.deletes
      : (Array.isArray(req.body?.removedIds) ? req.body.removedIds : []);
    // 撤销收/付款会联动回退资金账目，属主账号管理员专属：子账号即使绕过前端直接调接口，
    // 也不能作废或解除作废台账行、受管辖银行流水、总账冲红分录与撤销产生的记账凭证。
    if (
      REVOKE_GUARD_PREFIXES.some((p) => access.key.startsWith(p))
      && (requestedUpserts.length > 0 || requestedDeletes.length > 0)
    ) {
      const user = userOf(req);
      const isMainOrDev = user.role === 'dev' || !user.owner || user.username === user.owner;
      if (!isMainOrDev) {
        const beforeRows = new Map<string, any>();
        let baselineDegraded = false;
        try {
          const snap = await readGenericRecordsAsLegacy(access.key);
          // 受管辖的键必然是通用记录键，读不到快照说明服务端状态不可知，不能当成「服务端没有行」
          const parsed = snap ? JSON.parse(snap.json || '[]') : null;
          if (Array.isArray(parsed)) {
            parsed.forEach((row: any) => {
              // 入库主键是 explicitRecordKey（长键会退化成 auto-<sha>），deletes 传的也是它，
              // 因此基线索引必须同时挂上 rec_key 与行内原始 key/id，否则按另一种键形即可绕过
              [explicitRecordKey(row), String(row?.key ?? '').trim(), String(row?.id ?? '').trim()]
                .forEach((id) => { if (id) beforeRows.set(id, row); });
            });
          } else {
            baselineDegraded = true;
          }
        } catch {
          baselineDegraded = true;
        }
        // 基线读不到就无法判断作废标记是被清除还是被改写，一律 fail-closed：
        // 早先只对 deletes 兜底，而「解除作废」的 upsert 在空基线前后标记集同为空，
        // 会被判成无跃迁而放行，等于基线异常的一瞬间子账号可以静默解掉管理员的作废痕迹
        if (baselineDegraded) {
          res.status(403).json({ code: 403, message: '数据基线读取失败，请稍后重试；撤销类操作请由管理员执行' });
          return;
        }
        if (revocationViolation(access.key, beforeRows, requestedUpserts, requestedDeletes)) {
          res.status(403).json({ code: 403, message: '请联系管理员撤销' });
          return;
        }
      }
    }
    const beforePayRequests = access.key.startsWith('payment_requests_')
      ? await readGenericRecordsAsLegacy(access.key)
      : null;
    const data = await syncGenericRecords({
      key: access.key,
      operationId: String(req.body?.operationId || '').trim(),
      upserts: requestedUpserts,
      deletes: requestedDeletes,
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

/**
 * 撤销/作废会联动回退资金账目，属主账号管理员专属动作。
 * 判据取「作废形态跃迁」而不是「携带作废标记」：客户端 upserts 本就是与基线的差异集，
 * 已作废行改其它字段属正常编辑，按存在性一律拒绝会误伤子账号的日常同步。
 */
const REVOKE_GUARD_PREFIXES = [
  'supplier_payments_',
  'customerReceipts_',
  'general_ledger_entries_',
  'daily_bookkeeping_',
  'pageData_finance_bank-account_',
];
// 由收/付申请确认产生的银行流水才受管理员撤销管辖；子账号自建流水仍可自查作废
const REVOKE_BANK_SOURCE_PREFIXES = ['payment-request:', 'receipt-confirm:'];
// 记账凭证的作废只在它本身由撤销流程产生时受管辖（子账号作废自己录入的凭证是既有功能）
const isRevokeProducedBookRow = (row: any): boolean =>
  !!String(row?.revokedCustomerReceiptKey ?? '').trim() || !!String(row?.revokedSupplierPaymentKey ?? '').trim();

/** 取一行上受管辖的作废标记（台账行本身 / 冲红分录 / 账户内受管辖流水），用于与旧行比对得出跃迁方向 */
function revokeMarksOf(key: string, row: any): string[] {
  if (!row || typeof row !== 'object') return [];
  const out: string[] = [];
  if (key.startsWith('supplier_payments_') || key.startsWith('customerReceipts_')) {
    if (row.voided === true) out.push('ledger-voided');
    return out;
  }
  if (key.startsWith('general_ledger_entries_')) {
    const reversal = String(row.reversesAutoSourceKey ?? '').trim();
    if (reversal) out.push(`reversal:${reversal}`);
    return out;
  }
  if (key.startsWith('daily_bookkeeping_')) {
    if (row.isVoided === true && isRevokeProducedBookRow(row)) out.push('book-voided');
    return out;
  }
  if (key.startsWith('pageData_finance_bank-account_') && Array.isArray(row.transactions)) {
    row.transactions.forEach((txn: any, i: number) => {
      const source = String(txn?.sourceKey ?? '');
      const managed = REVOKE_BANK_SOURCE_PREFIXES.some((p) => source.startsWith(p));
      if (txn && txn.voided === true && managed) out.push(`txn:${source || String(txn?.id ?? i)}`);
    });
  }
  return out.sort();
}

/** 按与入库一致的口径回查旧行：rec_key 优先，再退行内 key/id，避免同一行因键形不同而匹配不到 */
function beforeRowOf(beforeRows: Map<string, any>, row: any): any {
  if (!row || typeof row !== 'object') return undefined;
  for (const cand of [
    explicitRecordKey(row),
    String(row.key ?? '').trim(),
    String(row.id ?? '').trim(),
  ]) {
    if (cand && beforeRows.has(cand)) return beforeRows.get(cand);
  }
  return undefined;
}

/**
 * 判定子账号的本次写入是否越权：
 * 清除或改写服务端的既有作废痕迹一律越权；引入新作废标记则仅对上面受管辖的对象越权。
 */
function revocationViolation(
  key: string,
  beforeRows: Map<string, any>,
  upserts: any[],
  deletes: any[],
): boolean {
  for (const row of upserts) {
    if (!row || typeof row !== 'object') continue;
    const before = revokeMarksOf(key, beforeRowOf(beforeRows, row));
    const after = revokeMarksOf(key, row);
    if (before.some((mark) => !after.includes(mark))) return true;
    if (after.some((mark) => !before.includes(mark))) return true;
  }
  return deletes.some((id) => {
    const raw = String(id ?? '').trim();
    if (!raw) return false;
    // deletes 携带的是入库 rec_key，用同一个口径回查（beforeRowOf 会再兜住行内 key/id 形态）
    return revokeMarksOf(key, beforeRows.get(raw) ?? beforeRowOf(beforeRows, { key: raw })).length > 0;
  });
}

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

