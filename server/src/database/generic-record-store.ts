/**
 * 通用记录级业务存储。
 *
 * 每个页面数据集（例如 shop_info_A）拆成一行一条业务记录，主键为
 * dataset_key + owner + rec_key。owner 由服务端推导并始终参与查询，
 * 不信任客户端传入的归属账号。
 *
 * 删除使用墓碑行，避免网络重试或陈旧客户端把已删除记录重新写活。
 */
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';
import { mysqlPageClause } from './mysqlPaging';

export interface GenericRecordRow {
  dataset_key: string;
  owner: string;
  rec_key: string;
  record_json: string;
  updated_at: number;
  sort_order: number;
  deleted: number;
}

export interface GenericRecordMutation {
  recKey: string;
  recordJson: string;
  updatedAt: number;
  sortOrder: number;
}

export interface GenericRecordDelete {
  recKey: string;
  updatedAt: number;
}

const CREATE_MYSQL_TABLE = `CREATE TABLE IF NOT EXISTS generic_dataset_records (
  dataset_key VARCHAR(191) NOT NULL,
  owner VARCHAR(191) NOT NULL,
  rec_key VARCHAR(191) NOT NULL,
  record_json LONGTEXT NOT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  sort_order DOUBLE NOT NULL DEFAULT 0,
  deleted TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (dataset_key, owner, rec_key),
  INDEX idx_generic_records_owner (owner),
  INDEX idx_generic_records_list (dataset_key, owner, deleted, sort_order, rec_key),
  INDEX idx_generic_records_version (dataset_key, owner, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const CREATE_MYSQL_OPERATIONS = `CREATE TABLE IF NOT EXISTS generic_sync_operations (
  owner VARCHAR(191) NOT NULL,
  operation_id VARCHAR(191) NOT NULL,
  dataset_key VARCHAR(191) NOT NULL,
  response_json LONGTEXT NOT NULL,
  applied_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, operation_id),
  INDEX idx_generic_operations_applied (applied_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

if (STORE_DRIVER !== 'mysql') {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS generic_dataset_records (
    dataset_key TEXT NOT NULL,
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (dataset_key, owner, rec_key)
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_generic_records_owner ON generic_dataset_records(owner)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_generic_records_list ON generic_dataset_records(dataset_key, owner, deleted, sort_order, rec_key)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_generic_records_version ON generic_dataset_records(dataset_key, owner, updated_at)');
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS generic_sync_operations (
    owner TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    dataset_key TEXT NOT NULL,
    response_json TEXT NOT NULL,
    applied_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, operation_id)
  )`);
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

async function ensureMySqlTables(): Promise<void> {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (mysqlInflight) return mysqlInflight;
  mysqlInflight = (async () => {
    await pool.execute(CREATE_MYSQL_TABLE);
    await pool.execute(CREATE_MYSQL_OPERATIONS);
    mysqlReady = true;
  })().finally(() => {
    mysqlInflight = null;
  });
  return mysqlInflight;
}

async function q(sql: string, params: any[] = []): Promise<any[]> {
  const [rows] = await pool.execute(sql, params);
  return rows as any[];
}

const sqliteStatements = new Map<string, any>();
function sqliteStmt(sql: string): any {
  let stmt = sqliteStatements.get(sql);
  if (!stmt) {
    stmt = sqliteDb.prepare(sql);
    sqliteStatements.set(sql, stmt);
  }
  return stmt;
}

function parseOperationResponse(row: any): any {
  try {
    return JSON.parse(String(row?.response_json || 'null'));
  } catch {
    throw new Error('通用同步操作记录损坏');
  }
}

export async function getGenericOperationResponse(
  datasetKey: string,
  owner: string,
  operationId: string,
): Promise<any | null> {
  if (!operationId) return null;
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(
      `SELECT dataset_key, response_json
       FROM generic_sync_operations
       WHERE owner = ? AND operation_id = ? LIMIT 1`,
      [owner, operationId],
    );
    const row = rows[0];
    if (!row) return null;
    if (String(row.dataset_key) !== datasetKey) {
      throw new Error('operationId 已用于其他数据集');
    }
    return parseOperationResponse(row);
  }
  const row: any = sqliteStmt(
    `SELECT dataset_key, response_json
     FROM generic_sync_operations
     WHERE owner = ? AND operation_id = ? LIMIT 1`,
  ).get(owner, operationId);
  if (!row) return null;
  if (String(row.dataset_key) !== datasetKey) {
    throw new Error('operationId 已用于其他数据集');
  }
  return parseOperationResponse(row);
}

/** 清理过期幂等登记；业务记录和删除墓碑不受影响。 */
export async function pruneGenericOperations(cutoff: number): Promise<number> {
  const before = Math.max(0, Math.floor(Number(cutoff) || 0));
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const [result] = await pool.execute(
      'DELETE FROM generic_sync_operations WHERE applied_at < ?',
      [before],
    );
    return Number((result as any).affectedRows) || 0;
  }
  const result = sqliteStmt(
    'DELETE FROM generic_sync_operations WHERE applied_at < ?',
  ).run(before);
  return Number(result.changes) || 0;
}

export async function listGenericRecords(
  datasetKey: string,
  owner: string,
  options: { limit?: number; offset?: number } = {},
): Promise<GenericRecordRow[]> {
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 20000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    return q(
      `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM generic_dataset_records
       WHERE dataset_key = ? AND owner = ? AND deleted = 0
       ORDER BY sort_order ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [datasetKey, owner],
    ) as Promise<GenericRecordRow[]>;
  }
  return sqliteStmt(
    `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
     FROM generic_dataset_records
     WHERE dataset_key = ? AND owner = ? AND deleted = 0
     ORDER BY sort_order ASC, rec_key ASC
     LIMIT ? OFFSET ?`,
  ).all(datasetKey, owner, limit, offset) as GenericRecordRow[];
}

/**
 * 商品回收站到期清理候选。
 *
 * 返回值仍带 dataset_key + owner，调用方必须按这两个字段分别生成删除墓碑，
 * 不能把不同租户的记录合并成一个删除批次。
 */
export async function listExpiredProductRecycleBinRows(
  cutoffIso: string,
  cutoffMs: number,
  datasetKey?: string,
): Promise<GenericRecordRow[]> {
  const prefix = 'basic_data_product_recycle_bin_';
  const exactKey = String(datasetKey || '').trim();
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const where = [
      'dataset_key LIKE ?',
      'deleted = 0',
      `(
        (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(record_json, '$._recycledAt')), '') IS NOT NULL
          AND JSON_UNQUOTE(JSON_EXTRACT(record_json, '$._recycledAt')) <= ?)
        OR
        (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(record_json, '$._recycledAt')), '') IS NULL
          AND updated_at <= ?)
      )`,
    ];
    const params: any[] = [`${prefix}%`, cutoffIso, Math.max(0, Math.floor(cutoffMs))];
    if (exactKey) {
      where.push('dataset_key = ?');
      params.push(exactKey);
    }
    return q(
      `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM generic_dataset_records
       WHERE ${where.join(' AND ')}
       ORDER BY updated_at ASC, dataset_key ASC, rec_key ASC
       LIMIT 20000`,
      params,
    ) as Promise<GenericRecordRow[]>;
  }

  const rows = exactKey
    ? (sqliteStmt(
      `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM generic_dataset_records
       WHERE dataset_key = ? AND deleted = 0
       ORDER BY updated_at ASC, rec_key ASC
       LIMIT 20000`,
    ).all(exactKey) as GenericRecordRow[])
    : (sqliteStmt(
      `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM generic_dataset_records
       WHERE dataset_key LIKE ? AND deleted = 0
       ORDER BY updated_at ASC, dataset_key ASC, rec_key ASC
       LIMIT 20000`,
    ).all(`${prefix}%`) as GenericRecordRow[]);
  return rows.filter(row => String(row.dataset_key).startsWith(prefix));
}

export async function listGenericRecordsChangedSince(
  datasetKey: string,
  owner: string,
  since: number,
  options: { limit?: number; offset?: number } = {},
): Promise<GenericRecordRow[]> {
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 20000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const version = Math.max(0, Math.floor(Number(since) || 0));
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    return q(
      `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM generic_dataset_records
       WHERE dataset_key = ? AND owner = ? AND updated_at > ?
       ORDER BY updated_at ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [datasetKey, owner, version],
    ) as Promise<GenericRecordRow[]>;
  }
  return sqliteStmt(
    `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
     FROM generic_dataset_records
     WHERE dataset_key = ? AND owner = ? AND updated_at > ?
     ORDER BY updated_at ASC, rec_key ASC
     LIMIT ? OFFSET ?`,
  ).all(datasetKey, owner, version, limit, offset) as GenericRecordRow[];
}

export async function countGenericRecords(datasetKey: string, owner: string): Promise<number> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(
      'SELECT COUNT(*) AS n FROM generic_dataset_records WHERE dataset_key = ? AND owner = ? AND deleted = 0',
      [datasetKey, owner],
    );
    return Number(rows[0]?.n) || 0;
  }
  return Number(sqliteStmt(
    'SELECT COUNT(*) AS n FROM generic_dataset_records WHERE dataset_key = ? AND owner = ? AND deleted = 0',
  ).get(datasetKey, owner)?.n) || 0;
}

export async function listDeletedGenericRecordKeys(
  datasetKey: string,
  owner: string,
  limit = 5000,
): Promise<string[]> {
  const safeLimit = Math.max(1, Math.min(20000, Math.floor(Number(limit) || 5000)));
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(
      `SELECT rec_key FROM generic_dataset_records
       WHERE dataset_key = ? AND owner = ? AND deleted = 1
       ORDER BY updated_at DESC, rec_key ASC
       ${mysqlPageClause(safeLimit, 0)}`,
      [datasetKey, owner],
    );
    return rows.map(row => String(row.rec_key));
  }
  return (sqliteStmt(
    `SELECT rec_key FROM generic_dataset_records
     WHERE dataset_key = ? AND owner = ? AND deleted = 1
     ORDER BY updated_at DESC, rec_key ASC
     LIMIT ? OFFSET 0`,
  ).all(datasetKey, owner, safeLimit) as any[]).map(row => String(row.rec_key));
}

export async function latestGenericRecordVersion(datasetKey: string, owner: string): Promise<number> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(
      'SELECT MAX(updated_at) AS ts FROM generic_dataset_records WHERE dataset_key = ? AND owner = ?',
      [datasetKey, owner],
    );
    return Number(rows[0]?.ts) || 0;
  }
  return Number(sqliteStmt(
    'SELECT MAX(updated_at) AS ts FROM generic_dataset_records WHERE dataset_key = ? AND owner = ?',
  ).get(datasetKey, owner)?.ts) || 0;
}

export async function getGenericRecord(
  datasetKey: string,
  owner: string,
  recKey: string,
): Promise<GenericRecordRow | undefined> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(
      `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM generic_dataset_records
       WHERE dataset_key = ? AND owner = ? AND rec_key = ? LIMIT 1`,
      [datasetKey, owner, recKey],
    );
    return rows[0] as GenericRecordRow | undefined;
  }
  return sqliteStmt(
    `SELECT dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted
     FROM generic_dataset_records
     WHERE dataset_key = ? AND owner = ? AND rec_key = ? LIMIT 1`,
  ).get(datasetKey, owner, recKey) as GenericRecordRow | undefined;
}

/**
 * 幂等事务：操作登记、增改、删除在同一个数据库事务内提交。
 * 相同 operationId 重试直接返回第一次的结果，不再改记录。
 */
export async function applyGenericRecordOperation(
  datasetKey: string,
  owner: string,
  operationId: string,
  upserts: GenericRecordMutation[],
  deletes: GenericRecordDelete[],
  response: any,
): Promise<{ duplicate: boolean; response: any }> {
  const responseJson = JSON.stringify(response);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [existingRows] = await conn.execute(
        `SELECT dataset_key, response_json
         FROM generic_sync_operations
         WHERE owner = ? AND operation_id = ? LIMIT 1`,
        [owner, operationId],
      );
      const existing = (existingRows as any[])[0];
      if (existing) {
        if (String(existing.dataset_key) !== datasetKey) {
          throw new Error('operationId 已用于其他数据集');
        }
        await conn.commit();
        return { duplicate: true, response: parseOperationResponse(existing) };
      }
      for (const row of upserts) {
        await conn.execute(
          `INSERT INTO generic_dataset_records
             (dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted)
           VALUES (?, ?, ?, ?, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             record_json = IF(VALUES(updated_at) >= updated_at, VALUES(record_json), record_json),
             sort_order = IF(VALUES(updated_at) >= updated_at, VALUES(sort_order), sort_order),
             deleted = IF(VALUES(updated_at) >= updated_at, 0, deleted),
             updated_at = GREATEST(updated_at, VALUES(updated_at))`,
          [datasetKey, owner, row.recKey, row.recordJson, row.updatedAt, row.sortOrder],
        );
      }
      for (const row of deletes) {
        await conn.execute(
          `INSERT INTO generic_dataset_records
             (dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted)
           VALUES (?, ?, ?, '', ?, 0, 1)
           ON DUPLICATE KEY UPDATE
             record_json = IF(VALUES(updated_at) >= updated_at, '', record_json),
             deleted = IF(VALUES(updated_at) >= updated_at, 1, deleted),
             updated_at = GREATEST(updated_at, VALUES(updated_at))`,
          [datasetKey, owner, row.recKey, row.updatedAt],
        );
      }
      await conn.execute(
        `INSERT INTO generic_sync_operations
           (owner, operation_id, dataset_key, response_json, applied_at)
         VALUES (?, ?, ?, ?, ?)`,
        [owner, operationId, datasetKey, responseJson, Date.now()],
      );
      await conn.commit();
      return { duplicate: false, response };
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
  }

  const findOperation = sqliteStmt(
    `SELECT dataset_key, response_json
     FROM generic_sync_operations
     WHERE owner = ? AND operation_id = ? LIMIT 1`,
  );
  const upsertStmt = sqliteStmt(
    `INSERT INTO generic_dataset_records
       (dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted)
     VALUES (?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(dataset_key, owner, rec_key) DO UPDATE SET
       record_json = CASE WHEN excluded.updated_at >= updated_at THEN excluded.record_json ELSE record_json END,
       sort_order = CASE WHEN excluded.updated_at >= updated_at THEN excluded.sort_order ELSE sort_order END,
       deleted = CASE WHEN excluded.updated_at >= updated_at THEN 0 ELSE deleted END,
       updated_at = MAX(updated_at, excluded.updated_at)`,
  );
  const deleteStmt = sqliteStmt(
    `INSERT INTO generic_dataset_records
       (dataset_key, owner, rec_key, record_json, updated_at, sort_order, deleted)
     VALUES (?, ?, ?, '', ?, 0, 1)
     ON CONFLICT(dataset_key, owner, rec_key) DO UPDATE SET
       record_json = CASE WHEN excluded.updated_at >= updated_at THEN '' ELSE record_json END,
       deleted = CASE WHEN excluded.updated_at >= updated_at THEN 1 ELSE deleted END,
       updated_at = MAX(updated_at, excluded.updated_at)`,
  );
  const saveOperation = sqliteStmt(
    `INSERT INTO generic_sync_operations
       (owner, operation_id, dataset_key, response_json, applied_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const tx = sqliteDb.transaction((
    items: GenericRecordMutation[],
    removed: GenericRecordDelete[],
  ): { duplicate: boolean; response: any } => {
    const existing: any = findOperation.get(owner, operationId);
    if (existing) {
      if (String(existing.dataset_key) !== datasetKey) {
        throw new Error('operationId 已用于其他数据集');
      }
      return { duplicate: true, response: parseOperationResponse(existing) };
    }
    for (const row of items) {
      upsertStmt.run(datasetKey, owner, row.recKey, row.recordJson, row.updatedAt, row.sortOrder);
    }
    for (const row of removed) {
      deleteStmt.run(datasetKey, owner, row.recKey, row.updatedAt);
    }
    saveOperation.run(owner, operationId, datasetKey, responseJson, Date.now());
    return { duplicate: false, response };
  });
  return tx(upserts, deletes);
}

