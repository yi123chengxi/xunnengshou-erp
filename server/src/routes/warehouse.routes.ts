import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { store } from '../database/store';
import {
  deleteWarehouseOrderLabel,
  listWarehouseOrderLabelKeys,
  listWarehouseOrderLabels,
  upsertWarehouseOrderLabel,
} from '../database/warehouse-store';
import { marketOwnerOf } from '../services/market-listings';
import { notifyDatasetUpdated } from '../ws/chat-ws';

const router = Router();
router.use(verifyJWT);

const actorOf = (req: Request): string => String((req as any).user?.username || '');

function rowsToRecords(rows: { record_json: string }[]): any[] {
  const out: any[] = [];
  rows.forEach(row => {
    try {
      const rec = JSON.parse(row.record_json);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch { /* 坏行不阻断整列表 */ }
  });
  return out;
}

async function migrateLegacyOrderLabels(owner: string): Promise<void> {
  const marker = `sys_warehouse_orderlabel_migrated_${owner}`;
  try {
    if (await store.getDataset(marker)) return;
    if ((await listWarehouseOrderLabelKeys(owner)).length === 0) {
      const legacy = await store.getDataset(`ws_orderLabel_${owner}`);
      const rows = legacy ? JSON.parse(legacy.dataset_json || '[]') : [];
      if (Array.isArray(rows) && rows.length > 0) {
        const startedAt = Date.now();
        let index = 0;
        for (const record of rows) {
          if (!record || typeof record !== 'object') continue;
          const key = String(record.key || '').trim();
          if (!key) continue;
          await upsertWarehouseOrderLabel(owner, key, JSON.stringify(record), startedAt + index++);
        }
        console.log(`[warehouse] 迁移 ws_orderLabel_${owner} → warehouse_order_labels ${index} 行`);
      }
    }
    // 空表也写标记，防止用户清空后下次请求又从旧 JSON 复活历史记录。
    await store.forceUpsertDataset(marker, '1', '', Date.now());
  } catch (err: any) {
    console.error('[warehouse] 导入数据源迁移失败:', err?.message || err);
  }
}

router.get('/order-labels', async (req: Request, res: Response) => {
  try {
    const owner = await marketOwnerOf(actorOf(req));
    if (!owner) {
      res.status(401).json({ code: 401, message: '未认证' });
      return;
    }
    await migrateLegacyOrderLabels(owner);
    const rows = await listWarehouseOrderLabels(owner);
    res.json({
      code: 200,
      data: {
        list: rowsToRecords(rows),
        updatedAt: rows.reduce((max, row) => Math.max(max, Number(row.updated_at) || 0), 0),
      },
    });
  } catch (err: any) {
    console.error('[warehouse] order-labels get error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * 记录级批量写入。接口按记录 key 幂等，网络重试不会重复创建记录。
 * upserts/deletes 每次最多 5000 条，超出要求客户端分批。
 */
router.post('/order-labels/batch', async (req: Request, res: Response) => {
  try {
    const owner = await marketOwnerOf(actorOf(req));
    if (!owner) {
      res.status(401).json({ code: 401, message: '未认证' });
      return;
    }
    const upserts = Array.isArray(req.body?.upserts) ? req.body.upserts.slice(0, 5000) : [];
    const deletes = Array.isArray(req.body?.deletes)
      ? req.body.deletes.map((value: any) => String(value || '').trim()).filter(Boolean).slice(0, 5000)
      : [];
    const startedAt = Date.now();
    let written = 0;
    for (const record of upserts) {
      if (!record || typeof record !== 'object') continue;
      const key = String(record.key || '').trim();
      if (!key || key.length > 191) continue;
      await upsertWarehouseOrderLabel(owner, key, JSON.stringify(record), startedAt + written);
      written++;
    }
    for (const key of deletes) {
      await deleteWarehouseOrderLabel(owner, key);
    }
    try { notifyDatasetUpdated([owner], `ws_orderLabel_${owner}`); } catch { /* 聚焦刷新兜底 */ }
    res.json({ code: 200, data: { written, deleted: deletes.length, updatedAt: Date.now() } });
  } catch (err: any) {
    console.error('[warehouse] order-labels batch error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
