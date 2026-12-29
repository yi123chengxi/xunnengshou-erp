/**
 * 商品 / 销售订单 / 账单 / 采购账单的记录级权威存储。
 *
 * 每个业务对象一行，网络重试按 owner + rec_key 幂等；删除使用墓碑行，
 * 防止旧请求在删除后把记录重新写活。sort_order 只负责列表顺序，
 * 不参与业务字段比较。
 */
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';
import { mysqlPageClause } from './mysqlPaging';
import crypto from 'crypto';

export type BusinessRecordKind = 'products' | 'orders' | 'bills' | 'purchases';

export interface BusinessRecordRow {
  owner: string;
  rec_key: string;
  record_json: string;
  updated_at: number;
  sort_order: number;
  deleted: number;
  record_uid?: string | null;
  origin_tenant?: string;
  source_record_uid?: string | null;
  content_hash?: string;
}

export interface BusinessRecordMutation {
  recKey: string;
  recordJson: string;
  updatedAt: number;
  sortOrder: number;
  recordUid?: string;
  originTenant?: string;
  sourceRecordUid?: string | null;
  contentHash?: string;
}

const TABLE: Record<BusinessRecordKind, string> = {
  products: 'product_records',
  orders: 'sales_order_records',
  bills: 'bill_records',
  purchases: 'purchase_bill_records',
};

export function isBusinessRecordKind(value: unknown): value is BusinessRecordKind {
  return value === 'products' || value === 'orders' || value === 'bills' || value === 'purchases';
}

function tableOf(kind: BusinessRecordKind): string {
  const table = TABLE[kind];
  if (!table) throw new Error(`unknown business record kind: ${kind}`);
  return table;
}

function provenanceSelect(kind: BusinessRecordKind): string {
  return kind === 'products' ? ', record_uid, origin_tenant, source_record_uid, content_hash' : '';
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;
let productProvenanceReady = false;
let productProvenanceInflight: Promise<void> | null = null;

function stableContentValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableContentValue);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  for (const key of Object.keys(value).sort()) {
    if (['_recordUid', '_originTenant', '_sourceRecordUid', 'key', 'productKey'].includes(key)) continue;
    out[key] = stableContentValue(value[key]);
  }
  return out;
}

export function productContentHash(record: any): string {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(stableContentValue(record))).digest('hex');
  } catch {
    return '';
  }
}

async function ensureProductProvenanceSchema(): Promise<void> {
  if (productProvenanceReady) return;
  if (productProvenanceInflight) return productProvenanceInflight;
  const task = (async () => {
    if (STORE_DRIVER === 'mysql') {
      const columns = await q(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_records'`,
      );
      const names = new Set(columns.map((r: any) => String(r.COLUMN_NAME || r.column_name || '')));
      const definitions: Array<[string, string]> = [
        ['record_uid', 'VARCHAR(64) NULL'],
        ['origin_tenant', "VARCHAR(191) NOT NULL DEFAULT ''"],
        ['source_record_uid', 'VARCHAR(64) NULL'],
        ['content_hash', "CHAR(64) NOT NULL DEFAULT ''"],
      ];
      for (const [name, definition] of definitions) {
        if (!names.has(name)) await run(`ALTER TABLE product_records ADD COLUMN ${name} ${definition}`);
      }
      while (true) {
        const missing = await q(
          `SELECT owner, rec_key, record_json, deleted, record_uid, origin_tenant
             FROM product_records
            WHERE record_uid IS NULL OR record_uid = '' OR origin_tenant = '' OR (deleted = 0 AND content_hash = '')
            LIMIT 1000`,
        );
        if (missing.length === 0) break;
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          for (const row of missing) {
            let hash = '';
            if (Number(row.deleted) !== 1) {
              try { hash = productContentHash(JSON.parse(row.record_json || '{}')); } catch { hash = ''; }
            }
            const uid = String(row.record_uid || '') || crypto.randomUUID();
            await conn.execute(
              `UPDATE product_records
                  SET record_uid = ?, origin_tenant = ?, content_hash = ?
                WHERE owner = ? AND rec_key = ?`,
              [uid, String(row.origin_tenant || row.owner), hash, row.owner, row.rec_key],
            );
          }
          await conn.commit();
        } catch (err) {
          try { await conn.rollback(); } catch { /* ignore */ }
          throw err;
        } finally {
          conn.release();
        }
      }
      const indexes = await q(
        `SELECT DISTINCT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_records'`,
      );
      const indexNames = new Set(indexes.map((r: any) => String(r.INDEX_NAME || r.index_name || '')));
      if (!indexNames.has('uniq_product_records_uid')) {
        await run('ALTER TABLE product_records ADD UNIQUE KEY uniq_product_records_uid (record_uid)');
      }
      if (!indexNames.has('idx_product_records_source_uid')) {
        await run('ALTER TABLE product_records ADD INDEX idx_product_records_source_uid (source_record_uid)');
      }
      if (!indexNames.has('idx_product_records_content_hash')) {
        await run('ALTER TABLE product_records ADD INDEX idx_product_records_content_hash (content_hash)');
      }
      return;
    }
    const cols = sqliteDb.prepare('PRAGMA table_info(product_records)').all() as Array<{ name: string }>;
    const names = new Set(cols.map(c => String(c.name)));
    const defs: Array<[string, string]> = [
      ['record_uid', 'TEXT'],
      ['origin_tenant', "TEXT NOT NULL DEFAULT ''"],
      ['source_record_uid', 'TEXT'],
      ['content_hash', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [name, ddl] of defs) {
      if (!names.has(name)) sqliteDb.exec(`ALTER TABLE product_records ADD COLUMN ${name} ${ddl}`);
    }
    const missing = sqliteDb.prepare(
      `SELECT owner, rec_key, record_json, deleted, record_uid, origin_tenant
         FROM product_records
        WHERE record_uid IS NULL OR record_uid = '' OR origin_tenant = '' OR (deleted = 0 AND content_hash = '')`,
    ).all() as Array<{ owner: string; rec_key: string; record_json: string; deleted: number; record_uid?: string; origin_tenant?: string }>;
    const update = sqliteDb.prepare(
      `UPDATE product_records SET record_uid = ?, origin_tenant = ?, content_hash = ?
        WHERE owner = ? AND rec_key = ?`,
    );
    const tx = sqliteDb.transaction((rows: typeof missing) => {
      for (const row of rows) {
        let hash = '';
        if (Number(row.deleted) !== 1) {
          try { hash = productContentHash(JSON.parse(row.record_json || '{}')); } catch { hash = ''; }
        }
        update.run(String(row.record_uid || '') || crypto.randomUUID(), String(row.origin_tenant || '') || row.owner, hash, row.owner, row.rec_key);
      }
    });
    tx(missing);
    sqliteDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS uniq_product_records_uid ON product_records(record_uid)');
    sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_product_records_source_uid ON product_records(source_record_uid)');
    sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_product_records_content_hash ON product_records(content_hash)');
  })();
  productProvenanceInflight = task.then(() => {
    productProvenanceReady = true;
  }).finally(() => {
    productProvenanceInflight = null;
  });
  return productProvenanceInflight;
}

export async function ensureBusinessRecordTables(): Promise<void> {
  if (STORE_DRIVER !== 'mysql') {
    await ensureProductProvenanceSchema();
    return;
  }
  if (mysqlReady) {
    await ensureProductProvenanceSchema();
    return;
  }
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
    await ensureProductProvenanceSchema();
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
    await ensureBusinessRecordTables();
    return q(
      `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted${provenanceSelect(kind)}
       FROM ${table}
       WHERE owner = ?${active}
       ORDER BY sort_order ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [owner],
    ) as Promise<BusinessRecordRow[]>;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted${provenanceSelect(kind)}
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
    await ensureBusinessRecordTables();
    return q(
      `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted${provenanceSelect(kind)}
       FROM ${table}
       WHERE owner = ? AND updated_at > ?
       ORDER BY updated_at ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [owner, version],
    ) as Promise<BusinessRecordRow[]>;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted${provenanceSelect(kind)}
     FROM ${table}
     WHERE owner = ? AND updated_at > ?
     ORDER BY updated_at ASC, rec_key ASC
     LIMIT ? OFFSET ?`,
  ).all(owner, version, limit, offset) as BusinessRecordRow[];
}

export async function countBusinessRecords(kind: BusinessRecordKind, owner: string): Promise<number> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureBusinessRecordTables();
    const rows = await q(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ? AND deleted = 0`, [owner]);
    return Number(rows[0]?.n) || 0;
  }
  return Number(sqliteStmt(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = ? AND deleted = 0`).get(owner)?.n) || 0;
}

export async function latestBusinessRecordVersion(kind: BusinessRecordKind, owner: string): Promise<number> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureBusinessRecordTables();
    const rows = await q(`SELECT MAX(updated_at) AS ts FROM ${table} WHERE owner = ?`, [owner]);
    return Number(rows[0]?.ts) || 0;
  }
  return Number(sqliteStmt(`SELECT MAX(updated_at) AS ts FROM ${table} WHERE owner = ?`).get(owner)?.ts) || 0;
}

export async function listBusinessRecordOrder(
  kind: BusinessRecordKind,
  owner: string,
): Promise<Array<{ rec_key: string; sort_order: number }>> {
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureBusinessRecordTables();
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
    await ensureBusinessRecordTables();
    const rows = await q(
      `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted${provenanceSelect(kind)}
       FROM ${table} WHERE owner = ? AND rec_key = ? LIMIT 1`,
      [owner, recKey],
    );
    return rows[0] as BusinessRecordRow | undefined;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_json, updated_at, sort_order, deleted${provenanceSelect(kind)}
     FROM ${table} WHERE owner = ? AND rec_key = ? LIMIT 1`,
  ).get(owner, recKey) as BusinessRecordRow | undefined;
}

export interface ProductProvenanceRow {
  owner: string;
  rec_key: string;
  record_uid: string;
  origin_tenant: string;
  source_record_uid: string | null;
  deleted: number;
}

/** 商品全局记录身份查询：用于识别“携带别租户 record_uid 的误传缓存”。 */
export async function getProductRecordByUid(uid: string): Promise<ProductProvenanceRow | undefined> {
  const key = String(uid || '').trim();
  if (!key) return undefined;
  await ensureBusinessRecordTables();
  if (STORE_DRIVER === 'mysql') {
    const rows = await q(
      `SELECT owner, rec_key, record_uid, origin_tenant, source_record_uid, deleted
         FROM product_records WHERE record_uid = ? LIMIT 1`,
      [key],
    );
    return rows[0] as ProductProvenanceRow | undefined;
  }
  return sqliteStmt(
    `SELECT owner, rec_key, record_uid, origin_tenant, source_record_uid, deleted
       FROM product_records WHERE record_uid = ? LIMIT 1`,
  ).get(key) as ProductProvenanceRow | undefined;
}

/** 返回指定内容指纹在其他租户中的命中数，仅供异常审计，不参与硬拒绝。 */
export async function countForeignProductContentHashes(
  owner: string,
  hashes: string[],
): Promise<Map<string, number>> {
  const list = Array.from(new Set((hashes || []).map(h => String(h || '').trim()).filter(Boolean)));
  const out = new Map<string, number>();
  if (list.length === 0) return out;
  await ensureBusinessRecordTables();
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    const placeholders = part.map(() => '?').join(',');
    const sql = `SELECT content_hash, COUNT(*) AS n
                   FROM product_records
                  WHERE owner <> ? AND deleted = 0 AND content_hash IN (${placeholders})
                  GROUP BY content_hash`;
    const rows = STORE_DRIVER === 'mysql'
      ? await q(sql, [owner, ...part])
      : sqliteStmt(sql).all(owner, ...part) as any[];
    for (const row of rows) out.set(String(row.content_hash), Number(row.n) || 0);
  }
  return out;
}

/**
 * 批量读取指定 rec_key 的当前状态（含墓碑行）。
 *
 * upsert 前用它判断哪些行已被别的电脑删除：记录表按版本大小覆盖，而版本号由
 * reserveBusinessRecordVersion 单调分配，陈旧浏览器整表回推总能拿到最大版本，
 * 于是会把墓碑写活（商品转回收站后另一台电脑又把商品推回来的根因）。
 */
export async function findBusinessRecordStates(
  kind: BusinessRecordKind,
  owner: string,
  keys: string[],
): Promise<Map<string, { deleted: boolean; updatedAt: number }>> {
  const list = Array.from(new Set((keys || []).map(key => String(key || '')).filter(Boolean)));
  const out = new Map<string, { deleted: boolean; updatedAt: number }>();
  if (list.length === 0) return out;
  const table = tableOf(kind);
  const chunk = 500;
  for (let i = 0; i < list.length; i += chunk) {
    const part = list.slice(i, i + chunk);
    const placeholders = part.map(() => '?').join(',');
    const sql = `SELECT rec_key, deleted, updated_at FROM ${table} WHERE owner = ? AND rec_key IN (${placeholders})`;
    let rows: Array<{ rec_key: string; deleted: number; updated_at: number }>;
    if (STORE_DRIVER === 'mysql') {
      await ensureBusinessRecordTables();
      rows = await q(sql, [owner, ...part]);
    } else {
      rows = sqliteStmt(sql).all(owner, ...part);
    }
    for (const row of rows) {
      out.set(String(row.rec_key), {
        deleted: Number(row.deleted) === 1,
        updatedAt: Number(row.updated_at) || 0,
      });
    }
  }
  return out;
}

/** 批量读取当前记录原文：用于账单写入前保留既有不可变价格锁。 */
export async function getBusinessRecordsByKeys(
  kind: BusinessRecordKind,
  owner: string,
  keys: string[],
): Promise<Map<string, {
  recordJson: string;
  deleted: boolean;
  updatedAt: number;
  recordUid?: string;
  originTenant?: string;
  sourceRecordUid?: string | null;
}>> {
  const list = Array.from(new Set((keys || []).map(key => String(key || '')).filter(Boolean)));
  const out = new Map<string, {
    recordJson: string;
    deleted: boolean;
    updatedAt: number;
    recordUid?: string;
    originTenant?: string;
    sourceRecordUid?: string | null;
  }>();
  if (list.length === 0) return out;
  const table = tableOf(kind);
  const chunk = 500;
  for (let i = 0; i < list.length; i += chunk) {
    const part = list.slice(i, i + chunk);
    const placeholders = part.map(() => '?').join(',');
    const sql = `SELECT rec_key, record_json, deleted, updated_at${provenanceSelect(kind)} FROM ${table} WHERE owner = ? AND rec_key IN (${placeholders})`;
    let rows: Array<{
      rec_key: string;
      record_json: string;
      deleted: number;
      updated_at: number;
      record_uid?: string;
      origin_tenant?: string;
      source_record_uid?: string | null;
    }>;
    if (STORE_DRIVER === 'mysql') {
      await ensureBusinessRecordTables();
      rows = await q(sql, [owner, ...part]);
    } else {
      rows = sqliteStmt(sql).all(owner, ...part);
    }
    for (const row of rows) {
      out.set(String(row.rec_key), {
        recordJson: String(row.record_json || ''),
        deleted: Number(row.deleted) === 1,
        updatedAt: Number(row.updated_at) || 0,
        recordUid: row.record_uid ? String(row.record_uid) : undefined,
        originTenant: row.origin_tenant ? String(row.origin_tenant) : undefined,
        sourceRecordUid: row.source_record_uid ? String(row.source_record_uid) : null,
      });
    }
  }
  return out;
}

/** 批量 upsert：MySQL 单事务、SQLite 单事务，避免几百条记录逐条往返。 */
export async function upsertBusinessRecordsBulk(
  kind: BusinessRecordKind,
  owner: string,
  rows: BusinessRecordMutation[],
): Promise<void> {
  if (!rows.length) return;
  const table = tableOf(kind);
  const prepared: BusinessRecordMutation[] = kind === 'products'
    ? rows.map(row => {
        let hash = String(row.contentHash || '');
        if (!hash) {
          try { hash = productContentHash(JSON.parse(row.recordJson || '{}')); } catch { hash = ''; }
        }
        return {
          ...row,
          recordUid: String(row.recordUid || '') || crypto.randomUUID(),
          originTenant: String(row.originTenant || '') || owner,
          sourceRecordUid: row.sourceRecordUid || null,
          contentHash: hash,
        };
      })
    : rows;
  if (STORE_DRIVER === 'mysql') {
    await ensureBusinessRecordTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const row of prepared) {
        if (kind === 'products') {
          const sql = `INSERT INTO product_records
               (owner, rec_key, record_json, updated_at, sort_order, deleted,
                record_uid, origin_tenant, source_record_uid, content_hash)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               record_json = IF(VALUES(updated_at) >= updated_at, VALUES(record_json), record_json),
               sort_order = IF(VALUES(updated_at) >= updated_at, VALUES(sort_order), sort_order),
               deleted = IF(VALUES(updated_at) >= updated_at, 0, deleted),
               updated_at = GREATEST(updated_at, VALUES(updated_at)),
               content_hash = IF(VALUES(updated_at) >= updated_at, VALUES(content_hash), content_hash)`;
          const values: any[] = [
            owner, row.recKey, row.recordJson, row.updatedAt, row.sortOrder,
            row.recordUid, row.originTenant, row.sourceRecordUid, row.contentHash,
          ];
          await conn.execute(sql, values);
        } else {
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
  if (kind === 'products') {
    const stmt = sqliteStmt(
      `INSERT INTO product_records
         (owner, rec_key, record_json, updated_at, sort_order, deleted,
          record_uid, origin_tenant, source_record_uid, content_hash)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
       ON CONFLICT(owner, rec_key) DO UPDATE SET
         record_json = CASE WHEN excluded.updated_at >= updated_at THEN excluded.record_json ELSE record_json END,
         sort_order = CASE WHEN excluded.updated_at >= updated_at THEN excluded.sort_order ELSE sort_order END,
         deleted = CASE WHEN excluded.updated_at >= updated_at THEN 0 ELSE deleted END,
         updated_at = MAX(updated_at, excluded.updated_at),
         content_hash = CASE WHEN excluded.updated_at >= updated_at THEN excluded.content_hash ELSE content_hash END`,
    );
    const tx = sqliteDb.transaction((items: BusinessRecordMutation[]) => {
      for (const row of items) {
        stmt.run(
          owner, row.recKey, row.recordJson, row.updatedAt, row.sortOrder,
          row.recordUid, row.originTenant, row.sourceRecordUid, row.contentHash,
        );
      }
    });
    tx(prepared);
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
  tx(prepared);
}

/**
 * 写删除墓碑。
 *
 * 只更新已存在的行，不再 INSERT 兜底：一个从未存在过的 rec_key（页面多口径申报时
 * 常见的副身份、或已彻底清理过的旧行）没有任何可复活的内容，插入空记录徒然污染表；
 * 更关键的是它会永久抹掉这次“未命中”的事实，使调用方后续再也无法察觉删除键口径失配。
 */
export async function deleteBusinessRecordsBulk(
  kind: BusinessRecordKind,
  owner: string,
  mutations: Array<{ recKey: string; updatedAt: number }>,
): Promise<void> {
  if (!mutations.length) return;
  const table = tableOf(kind);
  if (STORE_DRIVER === 'mysql') {
    await ensureBusinessRecordTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const row of mutations) {
        await conn.execute(
          `UPDATE ${table}
              SET record_json = '', deleted = 1, updated_at = ?
            WHERE owner = ? AND rec_key = ? AND updated_at <= ?`,
          [row.updatedAt, owner, row.recKey, row.updatedAt],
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
    `UPDATE ${table}
        SET record_json = '', deleted = 1, updated_at = ?
      WHERE owner = ? AND rec_key = ? AND updated_at <= ?`,
  );
  const tx = sqliteDb.transaction((items: Array<{ recKey: string; updatedAt: number }>) => {
    for (const row of items) stmt.run(row.updatedAt, owner, row.recKey, row.updatedAt);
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
        await ensureBusinessRecordTables();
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
    await ensureBusinessRecordTables();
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

