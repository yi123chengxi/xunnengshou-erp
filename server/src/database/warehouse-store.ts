/**
 * 仓库统计记录级权威表。
 *
 * `ws_orderLabel_<owner>` 是仓库统计里体积最大的整表 JSON（单个租户可达 MB 级）。
 * 第一条记录级迁移通道将“导入数据源”拆为 warehouse_order_labels：
 * - 每条记录一行；
 * - 客户端只提交新增/修改/删除的目标 key；
 * - 旧 `ws_orderLabel_` 仍保留为回滚和一次性迁移来源。
 */
import { STORE_DRIVER } from './store';
import * as sqlite from './sqlite';
import pool from './init';

export interface WarehouseOrderLabelRow {
  owner: string;
  rec_key: string;
  record_json: string;
  updated_at: number;
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

async function q(sql: string, params: any[] = []): Promise<any[]> {
  const [rows] = await pool.execute(sql, params);
  return rows as any[];
}

async function run(sql: string, params: any[] = []): Promise<number> {
  const [result] = await pool.execute(sql, params);
  return (result as any).affectedRows || 0;
}

async function ensureMySqlTable(): Promise<void> {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (mysqlInflight) return mysqlInflight;
  mysqlInflight = (async () => {
    await pool.execute(`CREATE TABLE IF NOT EXISTS warehouse_order_labels (
      owner VARCHAR(191) NOT NULL,
      rec_key VARCHAR(191) NOT NULL,
      record_json LONGTEXT NOT NULL,
      updated_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (owner, rec_key),
      INDEX idx_wh_order_label_owner_time (owner, updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    mysqlReady = true;
  })().finally(() => {
    mysqlInflight = null;
  });
  return mysqlInflight;
}

export async function listWarehouseOrderLabels(owner: string): Promise<WarehouseOrderLabelRow[]> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    return q(
      'SELECT owner, rec_key, record_json, updated_at FROM warehouse_order_labels WHERE owner = ? ORDER BY updated_at ASC',
      [owner],
    ) as Promise<WarehouseOrderLabelRow[]>;
  }
  return sqlite.stmtWhOrderLabelList.all(owner) as WarehouseOrderLabelRow[];
}

export async function listWarehouseOrderLabelKeys(owner: string): Promise<string[]> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    const rows = await q('SELECT rec_key FROM warehouse_order_labels WHERE owner = ?', [owner]);
    return rows.map(row => String(row.rec_key));
  }
  return (sqlite.stmtWhOrderLabelKeys.all(owner) as any[]).map(row => String(row.rec_key));
}

export async function upsertWarehouseOrderLabel(
  owner: string,
  recKey: string,
  recordJson: string,
  updatedAt: number,
): Promise<void> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    await run(
      `INSERT INTO warehouse_order_labels (owner, rec_key, record_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE record_json = VALUES(record_json), updated_at = VALUES(updated_at)`,
      [owner, recKey, recordJson, updatedAt],
    );
    return;
  }
  sqlite.stmtWhOrderLabelUpsert.run(owner, recKey, recordJson, updatedAt);
}

export async function deleteWarehouseOrderLabel(owner: string, recKey: string): Promise<void> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    await run('DELETE FROM warehouse_order_labels WHERE owner = ? AND rec_key = ?', [owner, recKey]);
    return;
  }
  sqlite.stmtWhOrderLabelDelete.run(owner, recKey);
}
