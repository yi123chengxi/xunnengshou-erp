/**
 * 采购商与供应商的唯一关系表。
 *
 * 旧 supplier_directory / bound_purchasers 是同一段关系的两份镜像。
 * 新表以 buyer_tenant_id + supplier_tenant_id 为唯一主体对，保存双方投影，
 * 页面暂时继续读取旧镜像，但服务端会逐步以本表作为关系真相。
 */
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';

export interface SupplierRelationshipRow {
  relation_key: string;
  buyer_tenant_id: string;
  supplier_tenant_id: string;
  status: string;
  source: string;
  buyer_record_json: string;
  supplier_record_json: string;
  created_at: number;
  updated_at: number;
}

const MYSQL_DDL = `CREATE TABLE IF NOT EXISTS supplier_relationships (
  relation_key VARCHAR(191) NOT NULL,
  buyer_tenant_id VARCHAR(191) NOT NULL,
  supplier_tenant_id VARCHAR(191) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  source VARCHAR(32) NOT NULL DEFAULT 'legacy',
  buyer_record_json LONGTEXT NOT NULL,
  supplier_record_json LONGTEXT NOT NULL,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (relation_key),
  UNIQUE KEY uq_supplier_relationship_pair (buyer_tenant_id, supplier_tenant_id),
  KEY idx_supplier_relationship_buyer (buyer_tenant_id, status, updated_at),
  KEY idx_supplier_relationship_supplier (supplier_tenant_id, status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

if (STORE_DRIVER !== 'mysql') {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS supplier_relationships (
    relation_key TEXT NOT NULL PRIMARY KEY,
    buyer_tenant_id TEXT NOT NULL,
    supplier_tenant_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    source TEXT NOT NULL DEFAULT 'legacy',
    buyer_record_json TEXT NOT NULL DEFAULT '{}',
    supplier_record_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE(buyer_tenant_id, supplier_tenant_id)
  )`);
  sqliteDb.exec(
    'CREATE INDEX IF NOT EXISTS idx_supplier_relationship_buyer ON supplier_relationships(buyer_tenant_id, status, updated_at)',
  );
  sqliteDb.exec(
    'CREATE INDEX IF NOT EXISTS idx_supplier_relationship_supplier ON supplier_relationships(supplier_tenant_id, status, updated_at)',
  );
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

async function ensureMySqlTable(): Promise<void> {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (mysqlInflight) return mysqlInflight;
  mysqlInflight = (async () => {
    await pool.execute(MYSQL_DDL);
    mysqlReady = true;
  })().finally(() => {
    mysqlInflight = null;
  });
  return mysqlInflight;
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

export async function getSupplierRelationship(
  buyerTenantId: string,
  supplierTenantId: string,
): Promise<SupplierRelationshipRow | null> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    const [rows] = await pool.execute(
      `SELECT relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
              buyer_record_json, supplier_record_json, created_at, updated_at
       FROM supplier_relationships
       WHERE buyer_tenant_id = ? AND supplier_tenant_id = ? LIMIT 1`,
      [buyerTenantId, supplierTenantId],
    );
    return (rows as SupplierRelationshipRow[])[0] || null;
  }
  return (sqliteStmt(
    `SELECT relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
            buyer_record_json, supplier_record_json, created_at, updated_at
     FROM supplier_relationships
     WHERE buyer_tenant_id = ? AND supplier_tenant_id = ? LIMIT 1`,
  ).get(buyerTenantId, supplierTenantId) as SupplierRelationshipRow | undefined) || null;
}

export async function listSupplierRelationshipsForTenant(
  tenantId: string,
): Promise<SupplierRelationshipRow[]> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    const [rows] = await pool.execute(
      `SELECT relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
              buyer_record_json, supplier_record_json, created_at, updated_at
       FROM supplier_relationships
       WHERE buyer_tenant_id = ? OR supplier_tenant_id = ?
       ORDER BY updated_at ASC, relation_key ASC`,
      [tenantId, tenantId],
    );
    return rows as SupplierRelationshipRow[];
  }
  return sqliteStmt(
    `SELECT relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
            buyer_record_json, supplier_record_json, created_at, updated_at
     FROM supplier_relationships
     WHERE buyer_tenant_id = ? OR supplier_tenant_id = ?
     ORDER BY updated_at ASC, relation_key ASC`,
  ).all(tenantId, tenantId) as SupplierRelationshipRow[];
}

export async function listAllSupplierRelationships(): Promise<SupplierRelationshipRow[]> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    const [rows] = await pool.execute(
      `SELECT relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
              buyer_record_json, supplier_record_json, created_at, updated_at
       FROM supplier_relationships
       ORDER BY updated_at ASC, relation_key ASC`,
    );
    return rows as SupplierRelationshipRow[];
  }
  return sqliteStmt(
    `SELECT relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
            buyer_record_json, supplier_record_json, created_at, updated_at
     FROM supplier_relationships
     ORDER BY updated_at ASC, relation_key ASC`,
  ).all() as SupplierRelationshipRow[];
}

export async function upsertSupplierRelationship(
  row: SupplierRelationshipRow,
): Promise<void> {
  if (STORE_DRIVER === 'mysql') {
    await ensureMySqlTable();
    await pool.execute(
      `INSERT INTO supplier_relationships
         (relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
          buyer_record_json, supplier_record_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         status = IF(VALUES(updated_at) >= updated_at, VALUES(status), status),
         source = IF(VALUES(updated_at) >= updated_at, VALUES(source), source),
         buyer_record_json = IF(VALUES(updated_at) >= updated_at, VALUES(buyer_record_json), buyer_record_json),
         supplier_record_json = IF(VALUES(updated_at) >= updated_at, VALUES(supplier_record_json), supplier_record_json),
         updated_at = GREATEST(updated_at, VALUES(updated_at))`,
      [
        row.relation_key,
        row.buyer_tenant_id,
        row.supplier_tenant_id,
        row.status,
        row.source,
        row.buyer_record_json,
        row.supplier_record_json,
        row.created_at,
        row.updated_at,
      ],
    );
    return;
  }
  sqliteStmt(
    `INSERT INTO supplier_relationships
       (relation_key, buyer_tenant_id, supplier_tenant_id, status, source,
        buyer_record_json, supplier_record_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(buyer_tenant_id, supplier_tenant_id) DO UPDATE SET
       status = CASE WHEN excluded.updated_at >= updated_at THEN excluded.status ELSE status END,
       source = CASE WHEN excluded.updated_at >= updated_at THEN excluded.source ELSE source END,
       buyer_record_json = CASE WHEN excluded.updated_at >= updated_at THEN excluded.buyer_record_json ELSE buyer_record_json END,
       supplier_record_json = CASE WHEN excluded.updated_at >= updated_at THEN excluded.supplier_record_json ELSE supplier_record_json END,
       updated_at = MAX(updated_at, excluded.updated_at)`,
  ).run(
    row.relation_key,
    row.buyer_tenant_id,
    row.supplier_tenant_id,
    row.status,
    row.source,
    row.buyer_record_json,
    row.supplier_record_json,
    row.created_at,
    row.updated_at,
  );
}

