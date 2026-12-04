/**
 * 财务审批工作流权威真表接口（/api/finance-workflow/*）
 *
 * 架构口径：服务端行级真表 finance_workflow_rows 是唯一权威源；客户端本地同名键
 * （payment_requests_ / payment_request_managers_ / reimbursement_ / recharge_record_ /
 * withdrawal_record_）退化为只读镜像缓存，五组前缀退出全局键同步。
 * - 全部接口必须 JWT；归属（owner）由服务端令牌解析（marketOwnerOf，子账号归主账号），不接受客户端传 owner。
 * - 仅本人租户可写（私有键语义，无跨租户代写场景）；ds_key 必须以允许前缀开头且以 _<owner> 结尾。
 * - 删除只认显式 removedKeys（客户端镜像差集申报），杜绝整键覆盖缩水。
 * - 首访自动从 dataset_store 旧同步键一次性迁移历史行（真表该 ds_key 为空时才迁）。
 */
import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { store } from '../database/store';
import {
  WORKFLOW_PREFIXES, isWorkflowDatasetKey,
  listWorkflowRows, listWorkflowRowKeys, listWorkflowDatasetKeys,
  upsertWorkflowRow, deleteWorkflowRow,
} from '../database/finance-workflow-store';
import { marketOwnerOf } from '../services/market-listings';
import { notifyDatasetUpdated } from '../ws/chat-ws';

const router = Router();
router.use(verifyJWT);

const actorOf = (req: Request): string => String((req as any).user?.username || '');

/** 行转记录：record_json 解析失败的行跳过（坏行不阻断整列表） */
function rowsToRecords(rows: { record_json: string }[]): any[] {
  const out: any[] = [];
  rows.forEach((r) => {
    try {
      const rec = JSON.parse(r.record_json);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch { /* ignore */ }
  });
  return out;
}

const rowKeyOf = (r: any): string => String(r?.key || r?.id || '');

/** 一次性迁移：真表该 ds_key 为空时从 dataset_store 旧同步键导入历史行 */
async function migrateDataset(owner: string, dsKey: string): Promise<void> {
  try {
    if ((await listWorkflowRowKeys(owner, dsKey)).length) return;
    const legacy = await store.getDataset(dsKey);
    if (!legacy) return;
    const parsed = JSON.parse(legacy.dataset_json || '[]');
    if (!Array.isArray(parsed) || !parsed.length) return;
    const ts = Date.now();
    let i = 0;
    for (const rec of parsed) {
      const key = rowKeyOf(rec);
      if (!rec || !key) continue;
      await upsertWorkflowRow(owner, dsKey, key, JSON.stringify(rec), ts + (i++));
    }
    console.log(`[finance-workflow] 迁移 ${dsKey} → finance_workflow_rows ${i} 行`);
  } catch (err: any) {
    console.error(`[finance-workflow] 迁移 ${dsKey} 失败:`, err?.message || err);
  }
}

/** 组装 actor 的权威快照（读前先迁移全部允许键） */
async function buildSnapshot(owner: string): Promise<Record<string, any[]>> {
  for (const p of WORKFLOW_PREFIXES) await migrateDataset(owner, p + owner);
  const dsKeys = await listWorkflowDatasetKeys(owner);
  const datasets: Record<string, any[]> = {};
  for (const dsKey of dsKeys) {
    if (!isWorkflowDatasetKey(dsKey) || !dsKey.endsWith(`_${owner}`)) continue;
    datasets[dsKey] = rowsToRecords(await listWorkflowRows(owner, dsKey));
  }
  return datasets;
}

/** GET /api/finance-workflow/snapshot —— 拉取本人五组工作流数据集（首访自动迁移旧键） */
router.get('/snapshot', async (req: Request, res: Response) => {
  try {
    const owner = await marketOwnerOf(actorOf(req));
    res.json({ code: 200, data: await buildSnapshot(owner) });
  } catch (err: any) {
    console.error('[finance-workflow] snapshot error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * POST /api/finance-workflow/push —— 授权写入（可只带其中若干数据集），返回 actor 最新完整快照。
 * body: { datasets: { [ds_key]: { rows: any[], removedKeys?: string[] } } }
 * ds_key 必须命中允许前缀且归属 actor 租户；否则该段整体拒绝。
 */
router.post('/push', async (req: Request, res: Response) => {
  try {
    const actor = actorOf(req);
    const owner = await marketOwnerOf(actor);
    const body = req.body || {};
    const datasets = body.datasets && typeof body.datasets === 'object' ? body.datasets : {};
    const rejected: { dsKey: string; key: string; reason: string }[] = [];
    const touched = new Set<string>();

    for (const [dsKey, section] of Object.entries(datasets as Record<string, any>)) {
      if (!section || typeof section !== 'object') continue;
      if (!isWorkflowDatasetKey(dsKey) || !dsKey.endsWith(`_${owner}`)) {
        rejected.push({ dsKey, key: '*', reason: '数据集键不在授权范围或不归属当前租户' });
        continue;
      }
      await migrateDataset(owner, dsKey);
      const rows: any[] = Array.isArray(section.rows) ? section.rows : [];
      const removed: string[] = Array.isArray(section.removedKeys) ? section.removedKeys.map((k: any) => String(k)) : [];
      const ts = Date.now();
      let i = 0;
      for (const r of rows) {
        const key = rowKeyOf(r);
        if (!r || !key) continue;
        await upsertWorkflowRow(owner, dsKey, key, JSON.stringify(r), ts + (i++));
      }
      for (const k of removed) { if (k) await deleteWorkflowRow(owner, dsKey, k); }
      touched.add(dsKey);
    }

    if (rejected.length) {
      console.warn(`[finance-workflow] 写入被门禁拦下 ${rejected.length} 项（actor=${actor}）:`,
        rejected.slice(0, 5).map(r => `${r.dsKey}/${r.key}: ${r.reason}`).join(' | '));
    }
    touched.forEach(dsKey => {
      try { notifyDatasetUpdated([owner], dsKey); } catch { /* 轮询/聚焦兜底 */ }
    });
    // 旧版回退通道桥接：真表写入后整键回写 dataset_store，
    // 使旧版客户端的 /sync/meta 时间戳与整键拉取能感知新版写入（回退期间数据互通）
    for (const dsKey of touched) {
      try {
        const rows = rowsToRecords(await listWorkflowRows(owner, dsKey));
        await store.forceUpsertDataset(dsKey, JSON.stringify(rows), owner, Date.now());
      } catch { /* 桥接失败不阻断主路径，下次 push 自愈 */ }
    }
    res.json({ code: 200, data: await buildSnapshot(owner), rejected });
  } catch (err: any) {
    console.error('[finance-workflow] push error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
