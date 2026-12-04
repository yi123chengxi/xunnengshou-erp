/**
 * 商品 / 销售订单 / 账单的记录级权威存储。
 *
 * 每个业务对象一行，网络重试按 owner + rec_key 幂等；删除使用墓碑行，
 * 防止旧请求在删除后把记录重新写活。sort_order 只负责列表顺序，
 * 不参与业务字段比较。
 */
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';
import { mysqlPageClause } from './mysqlPaging';

export type BusinessRecordKind = 'products' | 'orders' | 'bills';

export interface BusinessRecordRow {
  owner: string;
  rec_key: string;
  record_json: string;
  updated_at: number;
  sort_order: number;
  deleted: number;
}

export interface BusinessRecordMutation {
  recKey: string;
  recordJson: string;
  updatedAt: number;
  sortOrder: number;
}

const TABLE: Record<BusinessRecordKind, string> = {
  products: 'product_records',
  orders: 'sales_order_records',
  bills: 'bill_records',
};

export function isBusinessRecordKind(value: unknown): value is BusinessRecordKind {
  return value === 'products' || value === 'orders' || value === 'bills';
}

function tableOf(kind: BusinessRecordKind): string {
  const table = TABLE[kind];
  if (!table) throw new Error(`unknown business record kind: ${kind}`);
  return table;
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

async function ensureMySqlTables(): Promise<void> {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (mysqlInflight) return mysqlInflight;
  mysqlInflight = (async () => {
    for (const table of Object.values(TABLE)) {
      await pool.execute(`CREATE TABLE IF NOT EXISTS ${table} (
        owner VARCHAR(191) NOT NULL,
        rec_key VARCHAR(191) NOT NULL,
        record_json LONGTEXT NOT NULL,
        updated_at BIGINT NOT NULL DEFAULT 0,
        sort_order DOUBLE NOT NULL DEFAULT 0,
        deleted TINYINT NOT NULL DEFAULT 0,
        PRIMARY KEY (owner, rec_key),
        INDEX idx_${table}_owner_list (owner, deleted, sort_order, rec_key),
        INDEX idx_${table}_owner_version (owner, updated_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    }
    // 序号表是增强能力，初始化失败不能连带阻断商品/订单/账单核心查询。
    try {
      await pool.execute(`CREATE TABLE IF NOT EXISTS order_number_sequences (
        owner VARCHAR(191) NOT NULL,
        seq_value BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (owner)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    } catch (err: any) {
      console.error('[business-record-store] 订单序号表初始化失败:', err?.message || err);
    }
    try {
      await pool.execute(`CREATE TABLE IF NOT EXISTS business_document_sequences (
        owner VARCHAR(191) NOT NULL,
        namespace VARCHAR(191) NOT NULL,
        seq_value BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (owner, namespace)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    } catch (err: any) {
      console.error('[business-record-store] 通用单据序号表初始化失败:', err?.message || err);
    }
    mysqlReady = true;
  })().finally(() => {
    mysqlInflight = null;
  });
  return mysqlInflight;
}

// 订单号业务序号：MySQL/SQLite 都必须由数据库串行分配，不能由浏览器猜测。
try {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS order_number_sequences (
    owner TEXT PRIMARY KEY,
    last_value INTEGER NOT NULL DEFAULT 0
  )`);
} catch { /* 首次读取时会再次暴露错误 */ }
try {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS business_document_sequences (
    owner TEXT NOT NULL,
    namespace TEXT NOT NULL,
    last_value INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, namespace)
  )`);
} catch { /* 首次读取时会再次暴露错误 */ }

async function q(sql: string, params: any[] = []): Promise<any[]> {
  const [rows] = await pool.execute(sql, params);
  return rows as any[];
}

async function run(sql: string, params: any[] = []): Promise<number> {
  const [result] = await pool.execute(sql, params);
  return (result as any).affectedRows ?? 0;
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

export async function listBusinessRecords(
  kind: BusinessRecordKind,
  owner: string,
  options: { limit?: number; offset?: number; includeDeleted?: boolean } = {},
): Promise<BusinessRecordRow[]> {
  const table = tableOf(kind);
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 20000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const active = options.includeDeleted ? '' : ' AND deleted = 0';
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    return q(
      `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM ${table}
       WHERE owner = ?${active}
       ORDER BY sort_order ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [owner],
    ) as Promise<BusinessRecordRow[]>;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted
     FROM ${table}
     WHERE owner = ?${active}
     ORDER BY sort_order ASC, rec_key ASC
     LIMIT ? OFFSET ?`,
  ).all(owner, limit, offset) as BusinessRecordRow[];
}

export async function listBusinessRecordsChangedSince(
  kind: BusinessRecordKind,
  owner: string,
  since: number,
  options: { limit?: number; offset?: number } = {},
): Promise<BusinessRecordRow[]> {
  const table = tableOf(kind);
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 20000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const version = Math.max(0, Math.floor(Number(since) || 0));
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    return q(
      `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM ${table}
       WHERE owner = ? AND updated_at > ?
       ORDER BY updated_at ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [owner, version],
    ) as Promise<BusinessRecordRow[]>;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted
     FROM ${table}
     WHERE owner = ? AND updated_at > ?
     ORDER BY updated_at ASC, rec_key ASC
     LIMIT ? OFFSET ?`,
  ).all(owner, version, limit, offset) as BusinessRecordRow[];
}

export async function countBusinessRecords(kind: BusinessRecordKind, owner: string): Promise<number> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ? AND deleted = 0`, [owner]);
    return Number(rows[0]?.n) || 0;
  }
  return Number(sqliteStmt(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ? AND deleted = 0`).get(owner)?.n) || 0;
}

export async function latestBusinessRecordVersion(kind: BusinessRecordKind, owner: string): Promise<number> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(`SELECT MAX(updated_at) AS ts FROM ${table} WHERE owner = ?`, [owner]);
    return Number(rows[0]?.ts) || 0;
  }
  return Number(sqliteStmt(`SELECT MAX(updated_at) AS ts FROM ${table} WHERE owner = ?`).get(owner)?.ts) || 0;
}

/**
 * 原子分配订单业务序号。
 * 初始值取 orders 历史最大 MC 编号；之后按 owner 串行递增，进程重启/多请求并发不会复用编号。
 */
export async function allocateOrderSequence(owner: string, initialValue: number): Promise<number> {
  const initial = Math.max(1, Math.floor(Number(initialValue) || 1));
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.execute(
        `INSERT IGNORE INTO order_number_sequences (owner, seq_value) VALUES (?, ?)`,
        [owner, Math.max(0, initial - 1)],
      );
      await conn.execute(
        `UPDATE order_number_sequences SET seq_value = LAST_INSERT_ID(GREATEST(seq_value + 1, ?)) WHERE owner = ?`,
        [initial, owner],
      );
      const [rows] = await conn.execute('SELECT LAST_INSERT_ID() AS value');
      await conn.commit();
      const value = Number((rows as any[])[0]?.value);
      if (Number.isFinite(value) && value > 0) return value;
      throw new Error('订单序号分配失败');
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
  }
  const tx = sqliteDb.transaction(() => {
    sqliteStmt(`INSERT OR IGNORE INTO order_number_sequences (owner, last_value) VALUES (?, 0)`).run(owner);
    sqliteStmt(`UPDATE order_number_sequences SET last_value = MAX(last_value + 1, ?) WHERE owner = ?`).run(initial, owner);
    return Number(sqliteStmt(`SELECT last_value FROM order_number_sequences WHERE owner = ?`).get(owner)?.last_value) || 0;
  });
  return tx();
}

/** 通用业务单据号原子预留，返回本次占用到的连续序号。 */
export async function reserveBusinessDocumentSequence(
  owner: string,
  namespace: string,
  count: number,
  minLast: number,
): Promise<number[]> {
  const ns = String(namespace || '').trim();
  if (!owner || !/^[a-zA-Z0-9_-]{1,120}$/.test(ns)) throw new Error('单据序号命名空间无效');
  const amount = Math.max(1, Math.min(1000, Math.floor(Number(count) || 1)));
  const minimum = Math.max(0, Math.floor(Number(minLast) || 0));
  let end = 0;
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.execute(
        `INSERT IGNORE INTO business_document_sequences (owner, namespace, seq_value) VALUES (?, ?, 0)`,
        [owner, ns],
      );
      await conn.execute(
        `UPDATE business_document_sequences
         SET seq_value = LAST_INSERT_ID(GREATEST(seq_value + ?, ?))
         WHERE owner = ? AND namespace = ?`,
        [amount, minimum + amount, owner, ns],
      );
      const [rows] = await conn.execute('SELECT LAST_INSERT_ID() AS value');
      await conn.commit();
      end = Number((rows as any[])[0]?.value) || 0;
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
  } else {
    const tx = sqliteDb.transaction(() => {
      sqliteStmt(
        `INSERT OR IGNORE INTO business_document_sequences (owner, namespace, last_value) VALUES (?, ?, 0)`,
      ).run(owner, ns);
      sqliteStmt(
        `UPDATE business_document_sequences
         SET last_value = MAX(last_value + ?, ?)
         WHERE owner = ? AND namespace = ?`,
      ).run(amount, minimum + amount, owner, ns);
      return Number(sqliteStmt(
        `SELECT last_value FROM business_document_sequences WHERE owner = ? AND namespace = ?`,
      ).get(owner, ns)?.last_value) || 0;
    });
    end = tx();
  }
  if (end < amount) throw new Error('业务单据序号分配失败');
  return Array.from({ length: amount }, (_, index) => end - amount + index + 1);
}

export async function listBusinessRecordOrder(
  kind: BusinessRecordKind,
  owner: string,
): Promise<Array<{ rec_key: string; sort_order: number }>> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    return q(
      `SELECT rec_key, sort_order FROM ${table}
       WHERE owner = ? AND deleted = 0
       ORDER BY sort_order ASC, rec_key ASC`,
      [owner],
    ) as Promise<Array<{ rec_key: string; sort_order: number }>>;
  }
  return sqliteStmt(
    `SELECT rec_key, sort_order FROM ${table}
     WHERE owner = ? AND deleted = 0
     ORDER BY sort_order ASC, rec_key ASC`,
  ).all(owner) as Array<{ rec_key: string; sort_order: number }>;
}

export async function getBusinessRecord(
  kind: BusinessRecordKind,
  owner: string,
  recKey: string,
): Promise<BusinessRecordRow | undefined> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const rows = await q(
      `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted
       FROM ${table} WHERE owner = ? AND rec_key = ? LIMIT 1`,
      [owner, recKey],
    );
    return rows[0] as BusinessRecordRow | undefined;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted
     FROM ${table} WHERE owner = ? AND rec_key = ? LIMIT 1`,
  ).get(owner, recKey) as BusinessRecordRow | undefined;
}

/** 批量 upsert：MySQL 单事务、SQLite 单事务，避免几百条记录逐条往返。 */
export async function upsertBusinessRecordsBulk(
  kind: BusinessRecordKind,
  owner: string,
  rows: BusinessRecordMutation[],
): Promise<void> {
  if (!rows.length) return;
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const row of rows) {
        await conn.execute(
          `INSERT INTO ${table} (owner, rec_key, record_json, updated_at, sort_order, deleted)
           VALUES (?, ?, ?, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             record_json = IF(VALUES(updated_at) >= updated_at, VALUES(record_json), record_json),
             sort_order = IF(VALUES(updated_at) >= updated_at, VALUES(sort_order), sort_order),
             deleted = IF(VALUES(updated_at) >= updated_at, 0, deleted),
             updated_at = GREATEST(updated_at, VALUES(updated_at))`,
          [owner, row.recKey, row.recordJson, row.updatedAt, row.sortOrder],
        );
      }
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
    return;
  }
  const stmt = sqliteStmt(
    `INSERT INTO ${table} (owner, rec_key, record_json, updated_at, sort_order, deleted)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT(owner, rec_key) DO UPDATE SET
       record_json = CASE WHEN excluded.updated_at >= updated_at THEN excluded.record_json ELSE record_json END,
       sort_order = CASE WHEN excluded.updated_at >= updated_at THEN excluded.sort_order ELSE sort_order END,
       deleted = CASE WHEN excluded.updated_at >= updated_at THEN 0 ELSE deleted END,
       updated_at = MAX(updated_at, excluded.updated_at)`,
  );
  const tx = sqliteDb.transaction((items: BusinessRecordMutation[]) => {
    for (const row of items) stmt.run(owner, row.recKey, row.recordJson, row.updatedAt, row.sortOrder);
  });
  tx(rows);
}

export async function deleteBusinessRecordsBulk(
  kind: BusinessRecordKind,
  owner: string,
  mutations: Array<{ recKey: string; updatedAt: number }>,
): Promise<void> {
  if (!mutations.length) return;
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const row of mutations) {
        await conn.execute(
          `INSERT INTO ${table} (owner, rec_key, record_json, updated_at, sort_order, deleted)
           VALUES (?, ?, '', ?, 0, 1)
           ON DUPLICATE KEY UPDATE
             record_json = IF(VALUES(updated_at) >= updated_at, '', record_json),
             deleted = IF(VALUES(updated_at) >= updated_at, 1, deleted),
             updated_at = GREATEST(updated_at, VALUES(updated_at))`,
          [owner, row.recKey, row.updatedAt],
        );
      }
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
    return;
  }
  const stmt = sqliteStmt(
    `INSERT INTO ${table} (owner, rec_key, record_json, updated_at, sort_order, deleted)
     VALUES (?, ?, '', ?, 0, 1)
     ON CONFLICT(owner, rec_key) DO UPDATE SET
       record_json = CASE WHEN excluded.updated_at >= updated_at THEN '' ELSE record_json END,
       deleted = CASE WHEN excluded.updated_at >= updated_at THEN 1 ELSE deleted END,
       updated_at = MAX(updated_at, excluded.updated_at)`,
  );
  const tx = sqliteDb.transaction((items: Array<{ recKey: string; updatedAt: number }>) => {
    for (const row of items) stmt.run(owner, row.recKey, row.updatedAt);
  });
  tx(mutations);
}

/**
 * 按客户端当前可见顺序重排。仅在新增/删除导致顺序变化时调用；
 * 业务内容仍按记录单独写入，不产生整表 JSON 覆盖。
 */
export async function setBusinessRecordOrder(
  kind: BusinessRecordKind,
  owner: string,
  recKeys: string[],
  version = 0,
): Promise<void> {
  const table = tableOf(kind);
  const keys = Array.from(new Set(recKeys.map(key => String(key || '')).filter(Boolean)));
  if (keys.length === 0) return;
  const current = await listBusinessRecordOrder(kind, owner);
  const currentKeys = current.map(row => String(row.rec_key));
  const existing = new Set(currentKeys);
  const requestedExisting = keys.filter(key => existing.has(key));
  // 常见场景是“新增一行”：现有记录相对顺序没变时只写新增行的中间序值，
  // 不因 5 万条商品里新增 1 条而更新 5 万行。
  if (requestedExisting.length === currentKeys.length
    && requestedExisting.every((key, i) => key === currentKeys[i])) {
    const values = new Map(current.map(row => [String(row.rec_key), Number(row.sort_order) || 0]));
    const changed: Array<{ key: string; sortOrder: number }> = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (values.has(key)) continue;
      let prev: number | null = null;
      for (let j = i - 1; j >= 0; j--) {
        const v = values.get(keys[j]);
        if (v !== undefined) { prev = v; break; }
      }
      let next: number | null = null;
      for (let j = i + 1; j < keys.length; j++) {
        const v = values.get(keys[j]);
        if (v !== undefined) { next = v; break; }
      }
      let value: number;
      if (prev === null && next === null) value = i;
      else if (prev === null) value = next! - 1;
      else if (next === null) value = prev + 1;
      else value = (prev + next) / 2;
      if (next !== null && (value >= next || value <= (prev ?? -Infinity))) {
        values.clear();
        break;
      }
      values.set(key, value);
      changed.push({ key, sortOrder: value });
    }
    if (changed.length === 0) return;
    if (values.size > current.length) {
      if (STORE_DRIVER === 'mysql') {
        await ensureMySqlTables();
        for (const row of changed) {
          await run(
            `UPDATE ${table} SET sort_order = ? WHERE owner = ? AND rec_key = ? AND deleted = 0`,
            [row.sortOrder, owner, row.key],
          );
        }
      } else {
        const update = sqliteStmt(
          `UPDATE ${table} SET sort_order = ? WHERE owner = ? AND rec_key = ? AND deleted = 0`,
        );
        const tx = sqliteDb.transaction((items: Array<{ key: string; sortOrder: number }>) => {
          items.forEach(row => update.run(row.sortOrder, owner, row.key));
        });
        tx(changed);
      }
      return;
    }
  }
  const sortVersion = Math.max(Date.now(), Number(version) || 0);
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (let i = 0; i < keys.length; i++) {
        await conn.execute(
          `UPDATE ${table} SET sort_order = ?, updated_at = ?
           WHERE owner = ? AND rec_key = ? AND deleted = 0`,
          [i, sortVersion + i, owner, keys[i]],
        );
      }
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
    return;
  }
  const update = sqliteStmt(
    `UPDATE ${table} SET sort_order = ?, updated_at = ?
     WHERE owner = ? AND rec_key = ? AND deleted = 0`,
  );
  const tx = sqliteDb.transaction((ordered: string[]) => {
    ordered.forEach((key, i) => update.run(i, sortVersion + i, owner, key));
  });
  tx(keys);
}

