/**
 * 对账管理记录级真表。
 *
 * 旧实现把同一个账号的对账记录放在一份 recon_db_* JSON 里，一条记录变化会
 * 触发整库写回，并在供应商/采购商多个账号副本之间复制。这里改为：
 * - 一条对账记录一行，供应商和采购商读取同一行；
 * - rec_key 全局唯一，双方通过 supplier_root / customer_root 授权读取；
 * - updated_at 作为版本号，支持冲突检测和 since 增量读取；
 * - delisted 记录保留墓碑，避免陈旧浏览器把已完成对账复活。
 */
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';
import { mysqlPageClause } from './mysqlPaging';

export type ReconciliationRole = 'supplier' | 'purchaser';

export interface ReconciliationDocumentRow {
  rec_key: string;
  doc_no: string;
  supplier_root: string;
  customer_root: string;
  supplier_username: string;
  supplier_no: string;
  supplier_name: string;
  customer_username: string;
  customer_no: string;
  customer_name: string;
  initiator: string;
  source: string;
  recon_result: string;
  record_json: string;
  updated_at: number;
  deleted: number;
  deleted_at: number;
}

export interface ReconciliationDocumentWrite {
  recKey: string;
  docNo: string;
  supplierRoot: string;
  customerRoot: string;
  supplierUsername: string;
  supplierNo: string;
  supplierName: string;
  customerUsername: string;
  customerNo: string;
  customerName: string;
  initiator: string;
  source: string;
  reconResult: string;
  recordJson: string;
  deleted: boolean;
  expectedVersion?: number;
  /** 旧数据迁移时保留来源版本，避免迁移时间戳倒挂导致双方副本无法继续合并。 */
  versionHint?: number;
}

export interface ReconciliationWriteConflict {
  recKey: string;
  current?: ReconciliationDocumentRow;
}

export interface ReconciliationWriteResult {
  applied: ReconciliationDocumentRow[];
  conflicts: ReconciliationWriteConflict[];
  blocked: ReconciliationWriteConflict[];
}

export interface ReconciliationListOptions {
  since?: number;
  limit?: number;
  offset?: number;
}

const CREATE_MYSQL_DOCUMENTS = `CREATE TABLE IF NOT EXISTS reconciliation_documents (
  rec_key VARCHAR(191) NOT NULL,
  doc_no VARCHAR(191) NOT NULL DEFAULT '',
  supplier_root VARCHAR(191) NOT NULL DEFAULT '',
  customer_root VARCHAR(191) NOT NULL DEFAULT '',
  supplier_username VARCHAR(191) NOT NULL DEFAULT '',
  supplier_no VARCHAR(64) NOT NULL DEFAULT '',
  supplier_name VARCHAR(255) NOT NULL DEFAULT '',
  customer_username VARCHAR(191) NOT NULL DEFAULT '',
  customer_no VARCHAR(64) NOT NULL DEFAULT '',
  customer_name VARCHAR(255) NOT NULL DEFAULT '',
  initiator VARCHAR(16) NOT NULL DEFAULT '',
  source VARCHAR(16) NOT NULL DEFAULT '',
  recon_result VARCHAR(32) NOT NULL DEFAULT '',
  record_json LONGTEXT NOT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  deleted TINYINT NOT NULL DEFAULT 0,
  deleted_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (rec_key),
  INDEX idx_recon_doc_supplier (supplier_root, deleted, updated_at),
  INDEX idx_recon_doc_customer (customer_root, deleted, updated_at),
  INDEX idx_recon_doc_updated (updated_at),
  INDEX idx_recon_doc_no (doc_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const CREATE_MYSQL_MIGRATION = `CREATE TABLE IF NOT EXISTS reconciliation_migration_state (
  source_key VARCHAR(191) NOT NULL,
  source_updated_at BIGINT NOT NULL DEFAULT 0,
  migrated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (source_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

if (STORE_DRIVER !== 'mysql') {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS reconciliation_documents (
    rec_key TEXT NOT NULL PRIMARY KEY,
    doc_no TEXT NOT NULL DEFAULT '',
    supplier_root TEXT NOT NULL DEFAULT '',
    customer_root TEXT NOT NULL DEFAULT '',
    supplier_username TEXT NOT NULL DEFAULT '',
    supplier_no TEXT NOT NULL DEFAULT '',
    supplier_name TEXT NOT NULL DEFAULT '',
    customer_username TEXT NOT NULL DEFAULT '',
    customer_no TEXT NOT NULL DEFAULT '',
    customer_name TEXT NOT NULL DEFAULT '',
    initiator TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    recon_result TEXT NOT NULL DEFAULT '',
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER NOT NULL DEFAULT 0
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_recon_doc_supplier ON reconciliation_documents(supplier_root, deleted, updated_at)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_recon_doc_customer ON reconciliation_documents(customer_root, deleted, updated_at)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_recon_doc_updated ON reconciliation_documents(updated_at)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_recon_doc_no ON reconciliation_documents(doc_no)');
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS reconciliation_migration_state (
    source_key TEXT NOT NULL PRIMARY KEY,
    source_updated_at INTEGER NOT NULL DEFAULT 0,
    migrated_at INTEGER NOT NULL DEFAULT 0
  )`);
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

export async function ensureReconciliationSchema(): Promise<void> {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (!mysqlInflight) {
    mysqlInflight = (async () => {
      await pool.execute(CREATE_MYSQL_DOCUMENTS);
      await pool.execute(CREATE_MYSQL_MIGRATION);
      mysqlReady = true;
    })().finally(() => { mysqlInflight = null; });
  }
  await mysqlInflight;
}

function mapRow(row: any): ReconciliationDocumentRow {
  return {
    rec_key: String(row?.rec_key || ''),
    doc_no: String(row?.doc_no || ''),
    supplier_root: String(row?.supplier_root || ''),
    customer_root: String(row?.customer_root || ''),
    supplier_username: String(row?.supplier_username || ''),
    supplier_no: String(row?.supplier_no || ''),
    supplier_name: String(row?.supplier_name || ''),
    customer_username: String(row?.customer_username || ''),
    customer_no: String(row?.customer_no || ''),
    customer_name: String(row?.customer_name || ''),
    initiator: String(row?.initiator || ''),
    source: String(row?.source || ''),
    recon_result: String(row?.recon_result || ''),
    record_json: String(row?.record_json || '{}'),
    updated_at: Number(row?.updated_at) || 0,
    deleted: Number(row?.deleted) === 1 ? 1 : 0,
    deleted_at: Number(row?.deleted_at) || 0,
  };
}

async function all(sql: string, params: any[] = []): Promise<any[]> {
  await ensureReconciliationSchema();
  if (STORE_DRIVER === 'mysql') {
    const [rows] = await pool.execute(sql, params);
    return rows as any[];
  }
  return sqliteDb.prepare(sql).all(...params) as any[];
}

async function one(sql: string, params: any[] = []): Promise<any | undefined> {
  const rows = await all(sql, params);
  return rows[0];
}

export async function getReconciliationDocument(recKey: string): Promise<ReconciliationDocumentRow | undefined> {
  const key = String(recKey || '').trim();
  if (!key) return undefined;
  const row = await one('SELECT * FROM reconciliation_documents WHERE rec_key = ? LIMIT 1', [key]);
  return row ? mapRow(row) : undefined;
}

/** 列出旧版本用 deleted=1 表示的完成墓碑，供启动修复任务恢复对账历史和双方账单终态。 */
export async function listDeletedReconciliationDocuments(limit = 5000): Promise<ReconciliationDocumentRow[]> {
  const safeLimit = Math.max(1, Math.min(20000, Math.floor(Number(limit) || 5000)));
  const rows = await all(
    `SELECT * FROM reconciliation_documents
     WHERE deleted = 1
     ORDER BY updated_at ASC, rec_key ASC
     ${mysqlPageClause(safeLimit, 0)}`,
  );
  return rows.map(mapRow);
}

export async function getReconciliationDocumentsByKeys(keys: string[]): Promise<Map<string, ReconciliationDocumentRow>> {
  const clean = Array.from(new Set((keys || []).map(key => String(key || '').trim()).filter(Boolean))).slice(0, 5000);
  const out = new Map<string, ReconciliationDocumentRow>();
  if (clean.length === 0) return out;
  const CHUNK = 400;
  for (let i = 0; i < clean.length; i += CHUNK) {
    const part = clean.slice(i, i + CHUNK);
    const placeholders = part.map(() => '?').join(',');
    const rows = await all(
      `SELECT * FROM reconciliation_documents WHERE rec_key IN (${placeholders})`,
      part,
    );
    rows.forEach(row => {
      const mapped = mapRow(row);
      if (mapped.rec_key) out.set(mapped.rec_key, mapped);
    });
  }
  return out;
}

export async function listReconciliationDocuments(
  partyRoot: string,
  role: ReconciliationRole,
  options: ReconciliationListOptions = {},
): Promise<{ rows: ReconciliationDocumentRow[]; updatedAt: number }> {
  const root = String(partyRoot || '').trim();
  if (!root) return { rows: [], updatedAt: 0 };
  const column = role === 'supplier' ? 'supplier_root' : 'customer_root';
  const since = Math.max(0, Math.floor(Number(options.since) || 0));
  const limit = Math.max(1, Math.min(20000, Math.floor(Number(options.limit) || 2000)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  let rows: any[];
  if (since > 0) {
    rows = await all(
      `SELECT * FROM reconciliation_documents
       WHERE ${column} = ? AND updated_at > ?
       ORDER BY updated_at ASC, rec_key ASC
       ${mysqlPageClause(limit, offset)}`,
      [root, since],
    );
  } else {
    rows = await all(
      `SELECT * FROM reconciliation_documents
       WHERE ${column} = ? AND deleted = 0
       ORDER BY updated_at DESC, rec_key DESC
       ${mysqlPageClause(limit, offset)}`,
      [root],
    );
  }
  const mapped = rows.map(mapRow);
  const maxRow = mapped.reduce((max, row) => Math.max(max, row.updated_at), 0);
  const latestRow = await one(
    `SELECT MAX(updated_at) AS ts FROM reconciliation_documents WHERE ${column} = ?`,
    [root],
  );
  return { rows: mapped, updatedAt: Math.max(maxRow, Number(latestRow?.ts) || 0, since) };
}

export async function applyReconciliationWrites(
  writes: ReconciliationDocumentWrite[],
): Promise<ReconciliationWriteResult> {
  const list = (Array.isArray(writes) ? writes : []).filter(item => item && item.recKey);
  const applied: ReconciliationDocumentRow[] = [];
  const conflicts: ReconciliationWriteConflict[] = [];
  const blocked: ReconciliationWriteConflict[] = [];
  if (list.length === 0) return { applied, conflicts, blocked };

  const decide = (
    existing: ReconciliationDocumentRow | undefined,
    item: ReconciliationDocumentWrite,
    version: number,
  ): { action: 'write'; row: ReconciliationDocumentRow } | { action: 'skip'; row: ReconciliationDocumentRow } | { action: 'conflict'; current?: ReconciliationDocumentRow } | { action: 'blocked'; current: ReconciliationDocumentRow } => {
    const expected = Number(item.expectedVersion) || 0;
    if (existing) {
      const sameJson = existing.record_json === item.recordJson;
      const sameDeleted = (existing.deleted === 1) === !!item.deleted;
      const sameRoots = existing.supplier_root === item.supplierRoot && existing.customer_root === item.customerRoot;
      const sameRecord = sameJson && sameDeleted && sameRoots;
      if (expected > 0 && existing.updated_at !== expected) {
        if (sameRecord) return { action: 'skip', row: existing };
        return { action: 'conflict', current: existing };
      }
      if (existing.deleted === 1 && !item.deleted) return { action: 'blocked', current: existing };
      if (sameRecord) return { action: 'skip', row: existing };
      const hint = Number(item.versionHint) || 0;
      const nextVersion = hint > 0
        ? Math.max(hint, existing.updated_at + 1)
        : Math.max(version, existing.updated_at + 1);
      return {
        action: 'write',
        row: {
          rec_key: item.recKey,
          doc_no: item.docNo,
          supplier_root: item.supplierRoot,
          customer_root: item.customerRoot,
          supplier_username: item.supplierUsername,
          supplier_no: item.supplierNo,
          supplier_name: item.supplierName,
          customer_username: item.customerUsername,
          customer_no: item.customerNo,
          customer_name: item.customerName,
          initiator: item.initiator,
          source: item.source,
          recon_result: item.reconResult,
          record_json: item.recordJson,
          updated_at: nextVersion,
          deleted: item.deleted ? 1 : 0,
          deleted_at: item.deleted ? nextVersion : 0,
        },
      };
    }
    if (expected > 0) return { action: 'conflict' };
    const hint = Number(item.versionHint) || 0;
    const createdVersion = hint > 0 ? hint : Math.max(version, Date.now());
    return {
      action: 'write',
      row: {
        rec_key: item.recKey,
        doc_no: item.docNo,
        supplier_root: item.supplierRoot,
        customer_root: item.customerRoot,
        supplier_username: item.supplierUsername,
        supplier_no: item.supplierNo,
        supplier_name: item.supplierName,
        customer_username: item.customerUsername,
        customer_no: item.customerNo,
        customer_name: item.customerName,
        initiator: item.initiator,
        source: item.source,
        recon_result: item.reconResult,
        record_json: item.recordJson,
        updated_at: createdVersion,
        deleted: item.deleted ? 1 : 0,
        deleted_at: item.deleted ? createdVersion : 0,
      },
    };
  };

  const versionBase = Date.now();
  if (STORE_DRIVER === 'mysql') {
    await ensureReconciliationSchema();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        const [existingRows] = await conn.execute(
          'SELECT * FROM reconciliation_documents WHERE rec_key = ? FOR UPDATE',
          [item.recKey],
        );
        const existing = (existingRows as any[])[0] ? mapRow((existingRows as any[])[0]) : undefined;
        const decided = decide(existing, item, versionBase + i);
        if (decided.action === 'conflict') {
          conflicts.push({ recKey: item.recKey, current: decided.current });
          continue;
        }
        if (decided.action === 'blocked') {
          blocked.push({ recKey: item.recKey, current: decided.current });
          continue;
        }
        if (decided.action === 'skip') {
          applied.push(decided.row);
          continue;
        }
        const row = decided.row;
        await conn.execute(
          `INSERT INTO reconciliation_documents
             (rec_key, doc_no, supplier_root, customer_root, supplier_username, supplier_no, supplier_name,
              customer_username, customer_no, customer_name, initiator, source, recon_result,
              record_json, updated_at, deleted, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             doc_no = VALUES(doc_no), supplier_root = VALUES(supplier_root), customer_root = VALUES(customer_root),
             supplier_username = VALUES(supplier_username), supplier_no = VALUES(supplier_no), supplier_name = VALUES(supplier_name),
             customer_username = VALUES(customer_username), customer_no = VALUES(customer_no), customer_name = VALUES(customer_name),
             initiator = VALUES(initiator), source = VALUES(source), recon_result = VALUES(recon_result),
             record_json = VALUES(record_json), updated_at = VALUES(updated_at),
             deleted = VALUES(deleted), deleted_at = VALUES(deleted_at)`,
          [
            row.rec_key, row.doc_no, row.supplier_root, row.customer_root,
            row.supplier_username, row.supplier_no, row.supplier_name,
            row.customer_username, row.customer_no, row.customer_name,
            row.initiator, row.source, row.recon_result, row.record_json,
            row.updated_at, row.deleted, row.deleted_at,
          ],
        );
        applied.push(row);
      }
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
    return { applied, conflicts, blocked };
  }

  const selectStmt = sqliteDb.prepare('SELECT * FROM reconciliation_documents WHERE rec_key = ?');
  const upsertStmt = sqliteDb.prepare(`
    INSERT INTO reconciliation_documents
      (rec_key, doc_no, supplier_root, customer_root, supplier_username, supplier_no, supplier_name,
       customer_username, customer_no, customer_name, initiator, source, recon_result,
       record_json, updated_at, deleted, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(rec_key) DO UPDATE SET
      doc_no = excluded.doc_no, supplier_root = excluded.supplier_root, customer_root = excluded.customer_root,
      supplier_username = excluded.supplier_username, supplier_no = excluded.supplier_no, supplier_name = excluded.supplier_name,
      customer_username = excluded.customer_username, customer_no = excluded.customer_no, customer_name = excluded.customer_name,
      initiator = excluded.initiator, source = excluded.source, recon_result = excluded.recon_result,
      record_json = excluded.record_json, updated_at = excluded.updated_at,
      deleted = excluded.deleted, deleted_at = excluded.deleted_at
  `);
  const tx = sqliteDb.transaction(() => {
    list.forEach((item, i) => {
      const raw = selectStmt.get(item.recKey) as any;
      const existing = raw ? mapRow(raw) : undefined;
      const decided = decide(existing, item, versionBase + i);
      if (decided.action === 'conflict') {
        conflicts.push({ recKey: item.recKey, current: decided.current });
        return;
      }
      if (decided.action === 'blocked') {
        blocked.push({ recKey: item.recKey, current: decided.current });
        return;
      }
      if (decided.action === 'skip') {
        applied.push(decided.row);
        return;
      }
      const row = decided.row;
      upsertStmt.run(
        row.rec_key, row.doc_no, row.supplier_root, row.customer_root,
        row.supplier_username, row.supplier_no, row.supplier_name,
        row.customer_username, row.customer_no, row.customer_name,
        row.initiator, row.source, row.recon_result, row.record_json,
        row.updated_at, row.deleted, row.deleted_at,
      );
      applied.push(row);
    });
  });
  tx();
  return { applied, conflicts, blocked };
}

export async function getReconciliationMigrationVersion(sourceKey: string): Promise<number> {
  const row = await one(
    'SELECT source_updated_at FROM reconciliation_migration_state WHERE source_key = ? LIMIT 1',
    [sourceKey],
  );
  return Number(row?.source_updated_at) || 0;
}

export async function setReconciliationMigrationVersion(sourceKey: string, sourceUpdatedAt: number): Promise<void> {
  const value = Math.max(0, Math.floor(Number(sourceUpdatedAt) || 0));
  const migratedAt = Date.now();
  if (STORE_DRIVER === 'mysql') {
    await ensureReconciliationSchema();
    await pool.execute(
      `INSERT INTO reconciliation_migration_state (source_key, source_updated_at, migrated_at)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE source_updated_at = GREATEST(source_updated_at, VALUES(source_updated_at)), migrated_at = VALUES(migrated_at)`,
      [sourceKey, value, migratedAt],
    );
    return;
  }
  sqliteDb.prepare(
    `INSERT INTO reconciliation_migration_state (source_key, source_updated_at, migrated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(source_key) DO UPDATE SET
       source_updated_at = MAX(source_updated_at, excluded.source_updated_at),
       migrated_at = excluded.migrated_at`,
  ).run(sourceKey, value, migratedAt);
}
