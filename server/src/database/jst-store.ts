/**
 * 聚水潭租户对接存储。
 *
 * - jst_connections：每个租户/聚水潭公司一条授权连接，Token 只保存密文；
 * - jst_oauth_states：OAuth 一次性 state，绑定发起租户并 15 分钟过期；
 * - jst_records：店铺、商品、库存、订单、出库、售后等记录级暂存，一条外部记录一行；
 * - jst_sync_cursors / jst_sync_logs：增量游标与同步审计。
 */
import crypto from 'crypto';
import { STORE_DRIVER, store } from './store';
import sqliteDb from './sqlite';
import pool from './init';
import { mysqlPageClause } from './mysqlPaging';

export type JstResource =
  | 'shop'
  | 'product'
  | 'shop_sku'
  | 'inventory'
  | 'order'
  | 'outbound'
  | 'refund'
  | 'distributor';

export interface JstConnectionRow {
  connection_id: string;
  tenant_owner: string;
  co_id: string;
  company_name: string;
  app_key: string;
  access_token_enc: string;
  refresh_token_enc: string;
  token_expires_at: number;
  scope: string;
  status: string;
  authorized_by: string;
  authorized_at: number;
  updated_at: number;
  last_error: string;
}

export interface JstRecordInput {
  recordKey: string;
  parentKey?: string;
  shopId?: string;
  docNo?: string;
  status?: string;
  title?: string;
  amountCents?: number;
  currency?: string;
  occurredAt?: string;
  modifiedAt?: string;
  raw: any;
}

export interface JstSyncLogRow {
  log_id: string;
  tenant_owner: string;
  connection_id: string;
  resource_type: string;
  action: string;
  status: string;
  started_at: number;
  finished_at: number;
  fetched: number;
  upserted: number;
  message: string;
  error: string;
}

const MYSQL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jst_connections (
    connection_id VARCHAR(64) NOT NULL,
    tenant_owner VARCHAR(191) NOT NULL,
    co_id VARCHAR(64) NOT NULL DEFAULT '',
    company_name VARCHAR(255) NOT NULL DEFAULT '',
    app_key VARCHAR(191) NOT NULL DEFAULT '',
    access_token_enc LONGTEXT NOT NULL,
    refresh_token_enc LONGTEXT NOT NULL,
    token_expires_at BIGINT NOT NULL DEFAULT 0,
    scope VARCHAR(64) NOT NULL DEFAULT '',
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    authorized_by VARCHAR(191) NOT NULL DEFAULT '',
    authorized_at BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL DEFAULT 0,
    last_error VARCHAR(1000) NOT NULL DEFAULT '',
    PRIMARY KEY (connection_id),
    INDEX idx_jst_conn_tenant (tenant_owner, status, updated_at),
    INDEX idx_jst_conn_co (tenant_owner, co_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS jst_oauth_states (
    state VARCHAR(128) NOT NULL,
    tenant_owner VARCHAR(191) NOT NULL,
    username VARCHAR(191) NOT NULL,
    connection_id VARCHAR(64) NOT NULL,
    created_at BIGINT NOT NULL DEFAULT 0,
    expires_at BIGINT NOT NULL DEFAULT 0,
    used_at BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (state),
    INDEX idx_jst_state_exp (expires_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS jst_records (
    tenant_owner VARCHAR(191) NOT NULL,
    connection_id VARCHAR(64) NOT NULL,
    co_id VARCHAR(64) NOT NULL DEFAULT '',
    resource_type VARCHAR(32) NOT NULL,
    rec_key VARCHAR(191) NOT NULL,
    parent_key VARCHAR(191) NOT NULL DEFAULT '',
    shop_id VARCHAR(64) NOT NULL DEFAULT '',
    doc_no VARCHAR(191) NOT NULL DEFAULT '',
    status VARCHAR(64) NOT NULL DEFAULT '',
    title VARCHAR(500) NOT NULL DEFAULT '',
    amount_cents BIGINT NOT NULL DEFAULT 0,
    currency VARCHAR(16) NOT NULL DEFAULT '',
    occurred_at VARCHAR(32) NOT NULL DEFAULT '',
    modified_at VARCHAR(32) NOT NULL DEFAULT '',
    raw_json LONGTEXT NOT NULL,
    synced_at BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_owner, connection_id, resource_type, rec_key),
    INDEX idx_jst_rec_list (tenant_owner, connection_id, resource_type, updated_at),
    INDEX idx_jst_rec_shop (tenant_owner, resource_type, shop_id),
    INDEX idx_jst_rec_doc (tenant_owner, resource_type, doc_no)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS jst_sync_cursors (
    tenant_owner VARCHAR(191) NOT NULL,
    connection_id VARCHAR(64) NOT NULL,
    resource_type VARCHAR(32) NOT NULL,
    cursor_end VARCHAR(32) NOT NULL DEFAULT '',
    last_success_at BIGINT NOT NULL DEFAULT 0,
    last_error VARCHAR(500) NOT NULL DEFAULT '',
    PRIMARY KEY (tenant_owner, connection_id, resource_type)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS jst_sync_logs (
    log_id VARCHAR(64) NOT NULL,
    tenant_owner VARCHAR(191) NOT NULL,
    connection_id VARCHAR(64) NOT NULL,
    resource_type VARCHAR(32) NOT NULL,
    action VARCHAR(32) NOT NULL DEFAULT 'sync',
    status VARCHAR(32) NOT NULL DEFAULT 'running',
    started_at BIGINT NOT NULL DEFAULT 0,
    finished_at BIGINT NOT NULL DEFAULT 0,
    fetched INT NOT NULL DEFAULT 0,
    upserted INT NOT NULL DEFAULT 0,
    message VARCHAR(1000) NOT NULL DEFAULT '',
    error VARCHAR(1000) NOT NULL DEFAULT '',
    PRIMARY KEY (log_id),
    INDEX idx_jst_log_tenant (tenant_owner, started_at),
    INDEX idx_jst_log_conn (connection_id, started_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

if (STORE_DRIVER !== 'mysql') {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS jst_connections (
    connection_id TEXT NOT NULL PRIMARY KEY,
    tenant_owner TEXT NOT NULL,
    co_id TEXT NOT NULL DEFAULT '',
    company_name TEXT NOT NULL DEFAULT '',
    app_key TEXT NOT NULL DEFAULT '',
    access_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT NOT NULL,
    token_expires_at INTEGER NOT NULL DEFAULT 0,
    scope TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    authorized_by TEXT NOT NULL DEFAULT '',
    authorized_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT ''
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_conn_tenant ON jst_connections(tenant_owner, status, updated_at)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_conn_co ON jst_connections(tenant_owner, co_id)');
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS jst_oauth_states (
    state TEXT NOT NULL PRIMARY KEY,
    tenant_owner TEXT NOT NULL,
    username TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0,
    used_at INTEGER NOT NULL DEFAULT 0
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_state_exp ON jst_oauth_states(expires_at)');
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS jst_records (
    tenant_owner TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    co_id TEXT NOT NULL DEFAULT '',
    resource_type TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    parent_key TEXT NOT NULL DEFAULT '',
    shop_id TEXT NOT NULL DEFAULT '',
    doc_no TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    amount_cents INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT '',
    occurred_at TEXT NOT NULL DEFAULT '',
    modified_at TEXT NOT NULL DEFAULT '',
    raw_json TEXT NOT NULL,
    synced_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_owner, connection_id, resource_type, rec_key)
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_rec_list ON jst_records(tenant_owner, connection_id, resource_type, updated_at)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_rec_shop ON jst_records(tenant_owner, resource_type, shop_id)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_rec_doc ON jst_records(tenant_owner, resource_type, doc_no)');
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS jst_sync_cursors (
    tenant_owner TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    cursor_end TEXT NOT NULL DEFAULT '',
    last_success_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (tenant_owner, connection_id, resource_type)
  )`);
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS jst_sync_logs (
    log_id TEXT NOT NULL PRIMARY KEY,
    tenant_owner TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    action TEXT NOT NULL DEFAULT 'sync',
    status TEXT NOT NULL DEFAULT 'running',
    started_at INTEGER NOT NULL DEFAULT 0,
    finished_at INTEGER NOT NULL DEFAULT 0,
    fetched INTEGER NOT NULL DEFAULT 0,
    upserted INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT ''
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_log_tenant ON jst_sync_logs(tenant_owner, started_at)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_jst_log_conn ON jst_sync_logs(connection_id, started_at)');
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

async function ensureSchema(): Promise<void> {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (!mysqlInflight) {
    mysqlInflight = (async () => {
      for (const sql of MYSQL_SCHEMA) await pool.execute(sql);
      mysqlReady = true;
    })().finally(() => { mysqlInflight = null; });
  }
  await mysqlInflight;
}

async function all(sql: string, params: any[] = []): Promise<any[]> {
  await ensureSchema();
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

async function run(sql: string, params: any[] = []): Promise<number> {
  await ensureSchema();
  if (STORE_DRIVER === 'mysql') {
    const [result] = await pool.execute(sql, params);
    return Number((result as any).affectedRows) || 0;
  }
  return Number(sqliteDb.prepare(sql).run(...params).changes) || 0;
}

const text = (value: any, max = 500): string => String(value == null ? '' : value).trim().slice(0, max);
const integer = (value: any): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
};

function mapConnection(row: any): JstConnectionRow {
  return {
    connection_id: text(row?.connection_id, 64),
    tenant_owner: text(row?.tenant_owner, 191),
    co_id: text(row?.co_id, 64),
    company_name: text(row?.company_name, 255),
    app_key: text(row?.app_key, 191),
    access_token_enc: String(row?.access_token_enc || ''),
    refresh_token_enc: String(row?.refresh_token_enc || ''),
    token_expires_at: integer(row?.token_expires_at),
    scope: text(row?.scope, 64),
    status: text(row?.status, 32) || 'active',
    authorized_by: text(row?.authorized_by, 191),
    authorized_at: integer(row?.authorized_at),
    updated_at: integer(row?.updated_at),
    last_error: text(row?.last_error, 1000),
  };
}

function mapLog(row: any): JstSyncLogRow {
  return {
    log_id: text(row?.log_id, 64),
    tenant_owner: text(row?.tenant_owner, 191),
    connection_id: text(row?.connection_id, 64),
    resource_type: text(row?.resource_type, 32),
    action: text(row?.action, 32),
    status: text(row?.status, 32),
    started_at: integer(row?.started_at),
    finished_at: integer(row?.finished_at),
    fetched: integer(row?.fetched),
    upserted: integer(row?.upserted),
    message: text(row?.message, 1000),
    error: text(row?.error, 1000),
  };
}

export function newJstConnectionId(): string {
  return `jst-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

export async function createJstOAuthState(input: {
  state: string; tenantOwner: string; username: string; connectionId: string; ttlMs?: number;
}): Promise<void> {
  const now = Date.now();
  const expires = now + Math.max(60_000, Math.min(15 * 60_000, Number(input.ttlMs) || 15 * 60_000));
  // 顺手清理一天前已过期的授权 state，避免长期无效记录堆积。
  await run('DELETE FROM jst_oauth_states WHERE expires_at < ?', [now - 24 * 60 * 60_000]);
  await run(
    `INSERT INTO jst_oauth_states (state, tenant_owner, username, connection_id, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
    [text(input.state, 128), text(input.tenantOwner, 191), text(input.username, 191), text(input.connectionId, 64), now, expires],
  );
}

export async function consumeJstOAuthState(state: string): Promise<{
  tenantOwner: string; username: string; connectionId: string;
} | null> {
  const key = text(state, 128);
  if (!key) return null;
  const row = await one('SELECT * FROM jst_oauth_states WHERE state = ? LIMIT 1', [key]);
  if (!row) return null;
  const now = Date.now();
  if (Number(row.used_at) > 0 || Number(row.expires_at) < now) return null;
  // 以原子条件更新确认本次调用确实消费了 state。不能用时间戳反查，
  // 否则两个并发回调落在同一毫秒时，失败方也可能误读到成功方的 used_at。
  const affected = await run(
    'UPDATE jst_oauth_states SET used_at = ? WHERE state = ? AND used_at = 0 AND expires_at >= ?',
    [now, key, now],
  );
  if (affected !== 1) return null;
  return {
    tenantOwner: text(row.tenant_owner, 191),
    username: text(row.username, 191),
    connectionId: text(row.connection_id, 64),
  };
}

export async function getJstConnection(connectionId: string): Promise<JstConnectionRow | undefined> {
  const row = await one('SELECT * FROM jst_connections WHERE connection_id = ? LIMIT 1', [text(connectionId, 64)]);
  return row ? mapConnection(row) : undefined;
}

export async function getJstConnectionForTenant(
  tenantOwner: string,
  connectionId: string,
): Promise<JstConnectionRow | undefined> {
  const row = await one(
    'SELECT * FROM jst_connections WHERE tenant_owner = ? AND connection_id = ? LIMIT 1',
    [text(tenantOwner, 191), text(connectionId, 64)],
  );
  return row ? mapConnection(row) : undefined;
}

export async function listJstConnections(tenantOwner: string): Promise<JstConnectionRow[]> {
  const rows = await all(
    'SELECT * FROM jst_connections WHERE tenant_owner = ? ORDER BY updated_at DESC, connection_id DESC',
    [text(tenantOwner, 191)],
  );
  return rows.map(mapConnection);
}

export async function listActiveJstConnections(): Promise<JstConnectionRow[]> {
  const rows = await all(
    `SELECT * FROM jst_connections
     WHERE status = 'active' AND access_token_enc <> ''
     ORDER BY updated_at ASC, connection_id ASC`,
  );
  return rows.map(mapConnection);
}

export async function findJstConnectionByCoId(tenantOwner: string, coId: string): Promise<JstConnectionRow | undefined> {
  if (!coId) return undefined;
  const row = await one(
    'SELECT * FROM jst_connections WHERE tenant_owner = ? AND co_id = ? ORDER BY updated_at DESC LIMIT 1',
    [text(tenantOwner, 191), text(coId, 64)],
  );
  return row ? mapConnection(row) : undefined;
}

export async function saveJstConnection(input: {
  connectionId: string;
  tenantOwner: string;
  coId: string;
  companyName?: string;
  appKey: string;
  accessTokenEnc: string;
  refreshTokenEnc: string;
  tokenExpiresAt: number;
  scope: string;
  status?: string;
  authorizedBy: string;
  authorizedAt?: number;
}): Promise<JstConnectionRow> {
  const now = Date.now();
  const authorizedAt = Number(input.authorizedAt);
  const row: JstConnectionRow = {
    connection_id: text(input.connectionId, 64),
    tenant_owner: text(input.tenantOwner, 191),
    co_id: text(input.coId, 64),
    company_name: text(input.companyName, 255),
    app_key: text(input.appKey, 191),
    access_token_enc: input.accessTokenEnc,
    refresh_token_enc: input.refreshTokenEnc,
    token_expires_at: integer(input.tokenExpiresAt),
    scope: text(input.scope, 64),
    status: text(input.status || 'active', 32),
    authorized_by: text(input.authorizedBy, 191),
    // 每次保存都来自一次新的 OAuth 授权；重新授权时更新时间，便于客户端确认授权已完成。
    authorized_at: Number.isFinite(authorizedAt) && authorizedAt > 0 ? Math.round(authorizedAt) : now,
    updated_at: now,
    last_error: '',
  };
  if (STORE_DRIVER === 'mysql') {
    await ensureSchema();
    await pool.execute(
      `INSERT INTO jst_connections
         (connection_id, tenant_owner, co_id, company_name, app_key, access_token_enc, refresh_token_enc,
          token_expires_at, scope, status, authorized_by, authorized_at, updated_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
       ON DUPLICATE KEY UPDATE
         tenant_owner = VALUES(tenant_owner), co_id = VALUES(co_id), company_name = VALUES(company_name),
         app_key = VALUES(app_key), access_token_enc = VALUES(access_token_enc),
         refresh_token_enc = VALUES(refresh_token_enc), token_expires_at = VALUES(token_expires_at),
         scope = VALUES(scope), status = VALUES(status), authorized_by = VALUES(authorized_by),
         authorized_at = VALUES(authorized_at), updated_at = VALUES(updated_at), last_error = ''`,
      [
        row.connection_id, row.tenant_owner, row.co_id, row.company_name, row.app_key,
        row.access_token_enc, row.refresh_token_enc, row.token_expires_at, row.scope,
        row.status, row.authorized_by, row.authorized_at, row.updated_at,
      ],
    );
  } else {
    await run(
      `INSERT INTO jst_connections
         (connection_id, tenant_owner, co_id, company_name, app_key, access_token_enc, refresh_token_enc,
          token_expires_at, scope, status, authorized_by, authorized_at, updated_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
       ON CONFLICT(connection_id) DO UPDATE SET
         tenant_owner = excluded.tenant_owner, co_id = excluded.co_id, company_name = excluded.company_name,
         app_key = excluded.app_key, access_token_enc = excluded.access_token_enc,
         refresh_token_enc = excluded.refresh_token_enc, token_expires_at = excluded.token_expires_at,
         scope = excluded.scope, status = excluded.status, authorized_by = excluded.authorized_by,
         authorized_at = excluded.authorized_at, updated_at = excluded.updated_at, last_error = ''`,
      [
        row.connection_id, row.tenant_owner, row.co_id, row.company_name, row.app_key,
        row.access_token_enc, row.refresh_token_enc, row.token_expires_at, row.scope,
        row.status, row.authorized_by, row.authorized_at, row.updated_at,
      ],
    );
  }
  return row;
}

export async function updateJstConnectionFields(
  connectionId: string,
  fields: Partial<Pick<JstConnectionRow, 'co_id' | 'company_name' | 'status' | 'last_error'>>,
): Promise<void> {
  const sets: string[] = [];
  const params: any[] = [];
  if (fields.co_id !== undefined) { sets.push('co_id = ?'); params.push(text(fields.co_id, 64)); }
  if (fields.company_name !== undefined) { sets.push('company_name = ?'); params.push(text(fields.company_name, 255)); }
  if (fields.status !== undefined) { sets.push('status = ?'); params.push(text(fields.status, 32)); }
  if (fields.last_error !== undefined) { sets.push('last_error = ?'); params.push(text(fields.last_error, 1000)); }
  sets.push('updated_at = ?');
  params.push(Date.now(), text(connectionId, 64));
  await run(`UPDATE jst_connections SET ${sets.join(', ')} WHERE connection_id = ?`, params);
}

export async function markJstConnectionExpired(connectionId: string, reason = 'access_token 已过期，请租户管理员重新授权'): Promise<void> {
  // 过期/失效的访问令牌不再保留在库里；重新授权时会覆盖恢复。
  await run(
    `UPDATE jst_connections
     SET status = 'expired', access_token_enc = '', refresh_token_enc = '', token_expires_at = 0,
         last_error = ?, updated_at = ?
     WHERE connection_id = ?`,
    [text(reason, 1000), Date.now(), text(connectionId, 64)],
  );
}

export async function revokeJstConnection(tenantOwner: string, connectionId: string): Promise<boolean> {
  const affected = await run(
    `UPDATE jst_connections
     SET status = 'revoked', access_token_enc = '', refresh_token_enc = '', token_expires_at = 0,
         updated_at = ?, last_error = '租户已解除授权'
     WHERE tenant_owner = ? AND connection_id = ?`,
    [Date.now(), text(tenantOwner, 191), text(connectionId, 64)],
  );
  return affected > 0;
}

export async function upsertJstRecords(
  tenantOwner: string,
  connection: Pick<JstConnectionRow, 'connection_id' | 'co_id'>,
  resource: JstResource,
  records: JstRecordInput[],
): Promise<number> {
  const list = Array.isArray(records) ? records.filter(record => record && record.recordKey) : [];
  if (list.length === 0) return 0;
  const now = Date.now();
  let written = 0;
  const CHUNK = 100;
  for (let offset = 0; offset < list.length; offset += CHUNK) {
    const part = list.slice(offset, offset + CHUNK);
    if (STORE_DRIVER === 'mysql') {
      await ensureSchema();
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        for (const item of part) {
          const json = JSON.stringify(item.raw == null ? {} : item.raw);
          await conn.execute(
            `INSERT INTO jst_records
               (tenant_owner, connection_id, co_id, resource_type, rec_key, parent_key, shop_id, doc_no,
                status, title, amount_cents, currency, occurred_at, modified_at, raw_json, synced_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               co_id = VALUES(co_id), parent_key = VALUES(parent_key), shop_id = VALUES(shop_id),
               doc_no = VALUES(doc_no), status = VALUES(status), title = VALUES(title),
               amount_cents = VALUES(amount_cents), currency = VALUES(currency),
               occurred_at = VALUES(occurred_at), modified_at = VALUES(modified_at),
               raw_json = VALUES(raw_json), synced_at = VALUES(synced_at), updated_at = VALUES(updated_at)`,
            [
              text(tenantOwner, 191), text(connection.connection_id, 64), text(connection.co_id, 64),
              resource, text(item.recordKey, 191), text(item.parentKey, 191), text(item.shopId, 64),
              text(item.docNo, 191), text(item.status, 64), text(item.title, 500),
              integer(item.amountCents), text(item.currency, 16), text(item.occurredAt, 32),
              text(item.modifiedAt, 32), json, now, now,
            ],
          );
          written++;
        }
        await conn.commit();
      } catch (err) {
        try { await conn.rollback(); } catch { /* ignore */ }
        throw err;
      } finally {
        conn.release();
      }
    } else {
      const stmt = sqliteDb.prepare(
        `INSERT INTO jst_records
           (tenant_owner, connection_id, co_id, resource_type, rec_key, parent_key, shop_id, doc_no,
            status, title, amount_cents, currency, occurred_at, modified_at, raw_json, synced_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_owner, connection_id, resource_type, rec_key) DO UPDATE SET
           co_id = excluded.co_id, parent_key = excluded.parent_key, shop_id = excluded.shop_id,
           doc_no = excluded.doc_no, status = excluded.status, title = excluded.title,
           amount_cents = excluded.amount_cents, currency = excluded.currency,
           occurred_at = excluded.occurred_at, modified_at = excluded.modified_at,
           raw_json = excluded.raw_json, synced_at = excluded.synced_at, updated_at = excluded.updated_at`,
      );
      const writeChunk = sqliteDb.transaction((items: JstRecordInput[]) => {
        for (const item of items) {
          stmt.run(
            text(tenantOwner, 191), text(connection.connection_id, 64), text(connection.co_id, 64),
            resource, text(item.recordKey, 191), text(item.parentKey, 191), text(item.shopId, 64),
            text(item.docNo, 191), text(item.status, 64), text(item.title, 500),
            integer(item.amountCents), text(item.currency, 16), text(item.occurredAt, 32),
            text(item.modifiedAt, 32), JSON.stringify(item.raw == null ? {} : item.raw), now, now,
          );
        }
      });
      writeChunk(part);
      written += part.length;
    }
  }
  return written;
}

export async function listJstRecords(input: {
  tenantOwner: string;
  connectionId?: string;
  resource: JstResource;
  search?: string;
  filters?: {
    soId?: string;
    oId?: string;
    outerSoId?: string;
    shop?: string;
    platform?: string;
    status?: string;
    distributorSource?: string;
  };
  limit?: number;
  offset?: number;
}): Promise<{ rows: any[]; total: number }> {
  const owner = text(input.tenantOwner, 191);
  const resource = input.resource;
  const limit = Math.max(1, Math.min(500, Math.floor(Number(input.limit) || 50)));
  const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
  const where = ['tenant_owner = ?', 'resource_type = ?'];
  const params: any[] = [owner, resource];
  if (input.connectionId) { where.push('connection_id = ?'); params.push(text(input.connectionId, 64)); }
  const keyword = text(input.search, 191);
  if (keyword) {
    where.push('(doc_no LIKE ? OR title LIKE ? OR status LIKE ? OR shop_id LIKE ?)');
    const like = `%${keyword}%`;
    params.push(like, like, like, like);
  }
  if (resource === 'order') {
    const jsonExtract = (key: string) => `JSON_EXTRACT(jst_records.raw_json, '$."${key}"')`;
    const jsonTextValue = (key: string) => (
      STORE_DRIVER === 'mysql'
        ? `JSON_UNQUOTE(${jsonExtract(key)})`
        : `CAST(${jsonExtract(key)} AS TEXT)`
    );
    const rawText = (key: string) => `LOWER(COALESCE(${jsonTextValue(key)}, ''))`;
    const addRawContains = (keys: string[], value: unknown) => {
      const needle = text(value, 191).toLowerCase();
      if (!needle) return;
      const like = `%${needle}%`;
      where.push(`(${keys.map(key => `${rawText(key)} LIKE ?`).join(' OR ')})`);
      keys.forEach(() => params.push(like));
    };
    addRawContains(['so_id'], input.filters?.soId);
    addRawContains(['o_id'], input.filters?.oId);
    addRawContains(['outer_so_id'], input.filters?.outerSoId);
    addRawContains(['shop_name', 'shop_id'], input.filters?.shop);
    addRawContains(['shop_site'], input.filters?.platform);
    addRawContains(['status_zh', 'status'], input.filters?.status);
    const distributorKeyword = text(input.filters?.distributorSource, 191);
    if (distributorKeyword) {
      const like = `%${distributorKeyword.toLowerCase()}%`;
      where.push(`(
        ${rawText('drp_from')} LIKE ?
        OR ${rawText('drp_co_id_from')} LIKE ?
        OR EXISTS (
          SELECT 1 FROM jst_records d
          WHERE d.tenant_owner = jst_records.tenant_owner
            AND d.connection_id = jst_records.connection_id
            AND d.resource_type = 'distributor'
            AND d.rec_key = ${jsonTextValue('drp_co_id_from')}
            AND LOWER(d.title) LIKE ?
        )
      )`);
      params.push(like, like, like);
    }
  }
  const clause = where.join(' AND ');
  const countRow = await one(`SELECT COUNT(*) AS n FROM jst_records WHERE ${clause}`, params);
  const rows = await all(
    `SELECT * FROM jst_records WHERE ${clause}
     ORDER BY occurred_at DESC, updated_at DESC, rec_key DESC
     ${mysqlPageClause(limit, offset)}`,
    params,
  );
  return {
    total: Number(countRow?.n) || 0,
    rows: rows.map(row => {
      let raw: any = null;
      try { raw = JSON.parse(row.raw_json || 'null'); } catch { raw = null; }
      return {
        key: String(row.rec_key || ''),
        connectionId: String(row.connection_id || ''),
        coId: String(row.co_id || ''),
        resource: String(row.resource_type || ''),
        shopId: String(row.shop_id || ''),
        docNo: String(row.doc_no || ''),
        status: String(row.status || ''),
        title: String(row.title || ''),
        amountCents: Number(row.amount_cents) || 0,
        currency: String(row.currency || ''),
        occurredAt: String(row.occurred_at || ''),
        modifiedAt: String(row.modified_at || ''),
        updatedAt: Number(row.updated_at) || 0,
        raw,
      };
    }),
  };
}

/**
 * 按记录键批量读取标题，供订单列表把分销商编号解析成公司名称。
 * 只查同一租户、同一连接下的指定资源，不跨租户读取。
 */
export async function getJstRecordTitleMap(input: {
  tenantOwner: string;
  connectionId: string;
  resource: JstResource;
  keys: string[];
}): Promise<Map<string, string>> {
  const owner = text(input.tenantOwner, 191);
  const connectionId = text(input.connectionId, 64);
  const resource = input.resource;
  const keys = Array.from(new Set(
    (Array.isArray(input.keys) ? input.keys : [])
      .map(key => text(key, 191))
      .filter(Boolean),
  )).slice(0, 5000);
  const result = new Map<string, string>();
  if (!owner || !connectionId || !resource || keys.length === 0) return result;

  // SQLite 默认变量上限为 999；每批 250 个键，远低于该上限，MySQL 同样适用。
  const CHUNK = 250;
  for (let offset = 0; offset < keys.length; offset += CHUNK) {
    const part = keys.slice(offset, offset + CHUNK);
    const placeholders = part.map(() => '?').join(',');
    const rows = await all(
      `SELECT rec_key, title FROM jst_records
       WHERE tenant_owner = ? AND connection_id = ? AND resource_type = ?
         AND rec_key IN (${placeholders})`,
      [owner, connectionId, resource, ...part],
    );
    for (const row of rows) {
      const key = text(row.rec_key, 191);
      const title = text(row.title, 500);
      if (key && title) result.set(key, title);
    }
  }
  return result;
}

export async function getJstCursor(tenantOwner: string, connectionId: string, resource: JstResource): Promise<{ cursorEnd: string; lastSuccessAt: number } | null> {
  const row = await one(
    'SELECT cursor_end, last_success_at FROM jst_sync_cursors WHERE tenant_owner = ? AND connection_id = ? AND resource_type = ? LIMIT 1',
    [text(tenantOwner, 191), text(connectionId, 64), resource],
  );
  return row ? { cursorEnd: String(row.cursor_end || ''), lastSuccessAt: Number(row.last_success_at) || 0 } : null;
}

export async function saveJstCursor(tenantOwner: string, connectionId: string, resource: JstResource, cursorEnd: string, error = ''): Promise<void> {
  const now = Date.now();
  if (!error) {
    if (STORE_DRIVER === 'mysql') {
      await ensureSchema();
      await pool.execute(
        `INSERT INTO jst_sync_cursors (tenant_owner, connection_id, resource_type, cursor_end, last_success_at, last_error)
         VALUES (?, ?, ?, ?, ?, '')
         ON DUPLICATE KEY UPDATE cursor_end = VALUES(cursor_end), last_success_at = VALUES(last_success_at), last_error = ''`,
        [text(tenantOwner, 191), text(connectionId, 64), resource, cursorEnd, now],
      );
      return;
    }
    await run(
      `INSERT INTO jst_sync_cursors (tenant_owner, connection_id, resource_type, cursor_end, last_success_at, last_error)
       VALUES (?, ?, ?, ?, ?, '')
       ON CONFLICT(tenant_owner, connection_id, resource_type) DO UPDATE SET
         cursor_end = excluded.cursor_end, last_success_at = excluded.last_success_at, last_error = ''`,
      [text(tenantOwner, 191), text(connectionId, 64), resource, cursorEnd, now],
    );
    return;
  }
  if (STORE_DRIVER === 'mysql') {
    await ensureSchema();
    await pool.execute(
      `INSERT INTO jst_sync_cursors (tenant_owner, connection_id, resource_type, cursor_end, last_success_at, last_error)
       VALUES (?, ?, ?, ?, 0, ?)
       ON DUPLICATE KEY UPDATE last_error = VALUES(last_error)`,
      [text(tenantOwner, 191), text(connectionId, 64), resource, cursorEnd, text(error, 500)],
    );
    return;
  }
  await run(
    `INSERT INTO jst_sync_cursors (tenant_owner, connection_id, resource_type, cursor_end, last_success_at, last_error)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(tenant_owner, connection_id, resource_type) DO UPDATE SET last_error = excluded.last_error`,
    [text(tenantOwner, 191), text(connectionId, 64), resource, cursorEnd, text(error, 500)],
  );
}

export async function createJstSyncLog(input: {
  tenantOwner: string; connectionId: string; resource: string; action?: string;
}): Promise<string> {
  const id = `jstlog-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  await run(
    `INSERT INTO jst_sync_logs
       (log_id, tenant_owner, connection_id, resource_type, action, status, started_at, finished_at, fetched, upserted, message, error)
     VALUES (?, ?, ?, ?, ?, 'running', ?, 0, 0, 0, '', '')`,
    [id, text(input.tenantOwner, 191), text(input.connectionId, 64), text(input.resource, 32), text(input.action || 'sync', 32), Date.now()],
  );
  return id;
}

export async function finishJstSyncLog(
  logId: string,
  result: { status: 'success' | 'error'; fetched?: number; upserted?: number; message?: string; error?: string },
): Promise<void> {
  await run(
    `UPDATE jst_sync_logs
     SET status = ?, finished_at = ?, fetched = ?, upserted = ?, message = ?, error = ?
     WHERE log_id = ?`,
    [
      result.status, Date.now(), integer(result.fetched), integer(result.upserted),
      text(result.message, 1000), text(result.error, 1000), text(logId, 64),
    ],
  );
}

export async function listJstSyncLogs(tenantOwner: string, connectionId?: string, limit = 50): Promise<JstSyncLogRow[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const rows = connectionId
    ? await all(
      `SELECT * FROM jst_sync_logs WHERE tenant_owner = ? AND connection_id = ?
       ORDER BY started_at DESC, log_id DESC ${mysqlPageClause(safeLimit, 0)}`,
      [text(tenantOwner, 191), text(connectionId, 64)],
    )
    : await all(
      `SELECT * FROM jst_sync_logs WHERE tenant_owner = ?
       ORDER BY started_at DESC, log_id DESC ${mysqlPageClause(safeLimit, 0)}`,
      [text(tenantOwner, 191)],
    );
  return rows.map(mapLog);
}

export async function pruneJstSyncLogs(olderThanMs: number): Promise<number> {
  const cutoff = Math.max(0, Math.floor(Number(olderThanMs) || 0));
  if (!cutoff) return 0;
  return run('DELETE FROM jst_sync_logs WHERE started_at < ? AND status <> ?', [cutoff, 'running']);
}

export async function jstConnectionStats(owner: string, connectionId: string): Promise<Record<string, number>> {
  const rows = await all(
    `SELECT resource_type, COUNT(*) AS n FROM jst_records
     WHERE tenant_owner = ? AND connection_id = ? GROUP BY resource_type`,
    [text(owner, 191), text(connectionId, 64)],
  );
  const out: Record<string, number> = {};
  rows.forEach(row => { out[String(row.resource_type || '')] = Number(row.n) || 0; });
  return out;
}

export async function jstHasRecordOccurredBy(input: {
  tenantOwner: string;
  connectionId: string;
  resource: JstResource;
  occurredBy: string;
}): Promise<boolean> {
  const row = await one(
    `SELECT 1 AS hit FROM jst_records
     WHERE tenant_owner = ? AND connection_id = ? AND resource_type = ?
       AND occurred_at <> '' AND occurred_at <= ?
     LIMIT 1`,
    [
      text(input.tenantOwner, 191),
      text(input.connectionId, 64),
      input.resource,
      text(input.occurredBy, 32),
    ],
  );
  return !!row;
}

const JST_SWITCH_RESOURCES: JstResource[] = [
  'shop',
  'product',
  'shop_sku',
  'inventory',
  'order',
  'outbound',
  'refund',
  'distributor',
];

function jstSyncSwitchesKey(tenantOwner: string, connectionId: string): string {
  return `jst_sync_switches_${text(tenantOwner, 191)}_${text(connectionId, 64)}`;
}

/** 每个连接的分类同步开关；没有保存过设置时默认全部开启，保持升级前行为。 */
export async function getJstSyncSwitches(
  tenantOwner: string,
  connectionId: string,
): Promise<Record<JstResource, boolean>> {
  const result = Object.fromEntries(JST_SWITCH_RESOURCES.map(resource => [resource, true])) as Record<JstResource, boolean>;
  try {
    const dataset = await store.getDataset(jstSyncSwitchesKey(tenantOwner, connectionId));
    const parsed = dataset ? JSON.parse(dataset.dataset_json || '{}') : {};
    JST_SWITCH_RESOURCES.forEach(resource => {
      if (typeof parsed?.[resource] === 'boolean') result[resource] = parsed[resource];
    });
  } catch { /* 配置损坏时按默认全开处理 */ }
  return result;
}

export async function setJstSyncSwitch(
  tenantOwner: string,
  connectionId: string,
  resource: JstResource,
  enabled: boolean,
): Promise<Record<JstResource, boolean>> {
  const current = await getJstSyncSwitches(tenantOwner, connectionId);
  const next = { ...current, [resource]: enabled === true };
  await store.forceUpsertDataset(
    jstSyncSwitchesKey(tenantOwner, connectionId),
    JSON.stringify(next),
    text(tenantOwner, 191),
    Date.now(),
  );
  return next;
}
