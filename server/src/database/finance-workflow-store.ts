/**
 * 财务审批工作流权威真表数据访问层（第一批换轨）
 *
 * 背景：payment_requests_<owner> / payment_request_managers_<owner> / reimbursement_*_<owner> /
 * recharge_record_<owner> / withdrawal_record_<owner> 曾是「本地可写镜像 + 服务端整键并集」同步键，
 * 多角色跨设备审批同一行时整键/行级 last-write-wins 互踩且无审计留痕。
 * 现改为服务端权威真表：每条记录一行（通用行表，按 ds_key 区分数据集），写路径只 upsert/删除目标行；
 * 客户端经 /api/finance-workflow/* 读写，本地 localStorage 同名键退化为只读镜像缓存，
 * 上述前缀退出全局键同步（serverSync EXCLUDE_PREFIXES）。
 *
 * 单表设计：finance_workflow_rows(owner, ds_key, rec_key) 复合主键——
 * 五组前缀结构同构（数组数据集 + key/id 行标识），无需每键一表；快照按 ds_key 分组返回。
 *
 * 双驱动：DB_DRIVER=sqlite 走 better-sqlite3；mysql 走连接池。
 * 表在模块加载时自建（CREATE TABLE IF NOT EXISTS，幂等），不依赖手动 db:init。
 */
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';

/** 换轨到本真表的数据集键前缀（与客户端 financeWorkflowApi 同构） */
export const WORKFLOW_PREFIXES = [
  'payment_requests_',
  'payment_request_managers_',
  'reimbursement_',
  'recharge_record_',
  'withdrawal_record_',
  // 银行操作日志（append-only 审计数据，行键 blog-<ts>-<rand> 全局唯一，跨端可见）
  'bank_access_log_',
];

export const isWorkflowDatasetKey = (key: string): boolean =>
  WORKFLOW_PREFIXES.some(p => key.startsWith(p));

export interface WorkflowRow {
  owner: string;
  ds_key: string;
  rec_key: string;
  record_json: string;
  updated_at: number;
}

// ============ 自建表（幂等，启动即执行；失败不抛出——首次查询会再暴露错误） ============
const MYSQL_DDL = `CREATE TABLE IF NOT EXISTS finance_workflow_rows (
  owner VARCHAR(191) NOT NULL COMMENT '租户主账号',
  ds_key VARCHAR(191) NOT NULL COMMENT '数据集键（含 owner 后缀）',
  rec_key VARCHAR(191) NOT NULL COMMENT '行标识（key || id）',
  record_json LONGTEXT NOT NULL COMMENT '完整条目 JSON',
  updated_at BIGINT NOT NULL DEFAULT 0 COMMENT '版本时间戳',
  PRIMARY KEY (owner, ds_key, rec_key),
  KEY idx_fw_owner (owner)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='财务审批工作流（服务端权威真表，行级存储）'`;

const SQLITE_DDL = `CREATE TABLE IF NOT EXISTS finance_workflow_rows (
  owner TEXT NOT NULL,
  ds_key TEXT NOT NULL,
  rec_key TEXT NOT NULL,
  record_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, ds_key, rec_key)
)`;

async function ensureTables(): Promise<void> {
  try {
    if (STORE_DRIVER === 'mysql') await pool.execute(MYSQL_DDL);
  } catch (err: any) {
    console.error('[finance-workflow-store] MySQL 建表失败:', err?.message || err);
  }
  try {
    if (STORE_DRIVER === 'sqlite') sqliteDb.exec(SQLITE_DDL);
  } catch (err: any) {
    console.error('[finance-workflow-store] SQLite 建表失败:', err?.message || err);
  }
}
void ensureTables();

async function q(sql: string, params: any[] = []): Promise<any[]> {
  const [rows] = await pool.execute(sql, params);
  return rows as any[];
}
async function run(sql: string, params: any[] = []): Promise<number> {
  const [r] = await pool.execute(sql, params);
  return (r as any).affectedRows ?? 0;
}

/** 某数据集全部行（按 updated_at 升序，保持插入序稳定） */
export async function listWorkflowRows(owner: string, dsKey: string): Promise<WorkflowRow[]> {
  if (STORE_DRIVER === 'mysql') {
    return q('SELECT owner, ds_key, rec_key, record_json, updated_at FROM finance_workflow_rows WHERE owner = ? AND ds_key = ? ORDER BY updated_at ASC', [owner, dsKey]);
  }
  return sqliteDb.prepare('SELECT owner, ds_key, rec_key, record_json, updated_at FROM finance_workflow_rows WHERE owner = ? AND ds_key = ? ORDER BY updated_at ASC').all(owner, dsKey) as WorkflowRow[];
}

/** 某数据集行标识集合（迁移判定/删除差分用） */
export async function listWorkflowRowKeys(owner: string, dsKey: string): Promise<string[]> {
  if (STORE_DRIVER === 'mysql') {
    const rows = await q('SELECT rec_key FROM finance_workflow_rows WHERE owner = ? AND ds_key = ?', [owner, dsKey]);
    return rows.map(r => String(r.rec_key));
  }
  return (sqliteDb.prepare('SELECT rec_key FROM finance_workflow_rows WHERE owner = ? AND ds_key = ?').all(owner, dsKey) as any[]).map(r => String(r.rec_key));
}

/** 某租户已落库的全部数据集键（快照分组用） */
export async function listWorkflowDatasetKeys(owner: string): Promise<string[]> {
  if (STORE_DRIVER === 'mysql') {
    const rows = await q('SELECT DISTINCT ds_key FROM finance_workflow_rows WHERE owner = ?', [owner]);
    return rows.map(r => String(r.ds_key));
  }
  return (sqliteDb.prepare('SELECT DISTINCT ds_key FROM finance_workflow_rows WHERE owner = ?').all(owner) as any[]).map(r => String(r.ds_key));
}

export async function upsertWorkflowRow(owner: string, dsKey: string, recKey: string, recordJson: string, updatedAt: number): Promise<void> {
  if (STORE_DRIVER === 'mysql') {
    await run(
      `INSERT INTO finance_workflow_rows (owner, ds_key, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE record_json = VALUES(record_json), updated_at = VALUES(updated_at)`,
      [owner, dsKey, recKey, recordJson, updatedAt]
    );
    return;
  }
  sqliteDb.prepare(
    `INSERT INTO finance_workflow_rows (owner, ds_key, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(owner, ds_key, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at`
  ).run(owner, dsKey, recKey, recordJson, updatedAt);
}

export async function deleteWorkflowRow(owner: string, dsKey: string, recKey: string): Promise<void> {
  if (STORE_DRIVER === 'mysql') {
    await run('DELETE FROM finance_workflow_rows WHERE owner = ? AND ds_key = ? AND rec_key = ?', [owner, dsKey, recKey]);
    return;
  }
  sqliteDb.prepare('DELETE FROM finance_workflow_rows WHERE owner = ? AND ds_key = ? AND rec_key = ?').run(owner, dsKey, recKey);
}
