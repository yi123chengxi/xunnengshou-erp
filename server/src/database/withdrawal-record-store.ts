/**
 * 提现记录专用真表。
 *
 * 每条提现记录一行，金额、店铺、银行账户快照、操作人和图片空间引用均拆为明确字段。
 * owner 始终由服务端登录身份推导，客户端不能指定其他公司。
 */
import crypto from 'crypto';
import { STORE_DRIVER } from './store';
import sqliteDb from './sqlite';
import pool from './init';

export type WithdrawalStatus = 'pending_confirm' | 'confirmed' | 'voided';

export interface WithdrawalRecordInput {
  recordKey: string;
  shopId?: string;
  shopName?: string;
  amount?: number;
  bankAccountId?: string;
  accountName?: string;
  bankName?: string;
  bankAccountNo?: string;
  bankPerson?: string;
  screenshotImageId?: string;
  inputBy?: string;
  inputByName?: string;
  withdrawalDate?: string;
  createdAt?: string;
  confirmed?: boolean;
  confirmedAt?: string;
  expectedVersion?: number;
}

export interface WithdrawalRecordRow {
  record_key: string;
  owner: string;
  shop_id: string;
  shop_name: string;
  amount: number;
  bank_account_id: string;
  account_name: string;
  bank_name: string;
  bank_account_no: string;
  bank_person: string;
  screenshot_image_id: string;
  input_by: string;
  input_by_name: string;
  withdrawal_date: string;
  status: WithdrawalStatus;
  confirmed_by: string;
  confirmed_at: string;
  created_at: string;
  created_at_ms: number;
  updated_at_ms: number;
  version: number;
  deleted: number;
}

export interface WithdrawalListFilters {
  shopName?: string;
  bankAccountNo?: string;
  operator?: string;
  dateStart?: string;
  dateEnd?: string;
  status?: WithdrawalStatus | '';
  limit?: number;
  offset?: number;
}

const CREATE_MYSQL_TABLE = `CREATE TABLE IF NOT EXISTS withdrawal_records (
  owner VARCHAR(191) NOT NULL,
  record_key VARCHAR(191) NOT NULL,
  shop_id VARCHAR(191) NOT NULL DEFAULT '',
  shop_name VARCHAR(255) NOT NULL DEFAULT '',
  amount DECIMAL(18,2) NOT NULL DEFAULT 0,
  bank_account_id VARCHAR(191) NOT NULL DEFAULT '',
  account_name VARCHAR(255) NOT NULL DEFAULT '',
  bank_name VARCHAR(255) NOT NULL DEFAULT '',
  bank_account_no VARCHAR(128) NOT NULL DEFAULT '',
  bank_person VARCHAR(255) NOT NULL DEFAULT '',
  screenshot_image_id VARCHAR(128) NOT NULL DEFAULT '',
  input_by VARCHAR(191) NOT NULL DEFAULT '',
  input_by_name VARCHAR(255) NOT NULL DEFAULT '',
  withdrawal_date VARCHAR(32) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'pending_confirm',
  confirmed_by VARCHAR(191) NOT NULL DEFAULT '',
  confirmed_at VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(64) NOT NULL DEFAULT '',
  created_at_ms BIGINT NOT NULL DEFAULT 0,
  updated_at_ms BIGINT NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 1,
  deleted TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, record_key),
  INDEX idx_withdrawal_owner_time (owner, deleted, created_at_ms, record_key),
  INDEX idx_withdrawal_shop (owner, shop_id, deleted),
  INDEX idx_withdrawal_status (owner, status, deleted),
  INDEX idx_withdrawal_date (owner, withdrawal_date, deleted)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

if (STORE_DRIVER !== 'mysql') {
  sqliteDb.exec(`CREATE TABLE IF NOT EXISTS withdrawal_records (
    owner TEXT NOT NULL,
    record_key TEXT NOT NULL,
    shop_id TEXT NOT NULL DEFAULT '',
    shop_name TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL DEFAULT 0,
    bank_account_id TEXT NOT NULL DEFAULT '',
    account_name TEXT NOT NULL DEFAULT '',
    bank_name TEXT NOT NULL DEFAULT '',
    bank_account_no TEXT NOT NULL DEFAULT '',
    bank_person TEXT NOT NULL DEFAULT '',
    screenshot_image_id TEXT NOT NULL DEFAULT '',
    input_by TEXT NOT NULL DEFAULT '',
    input_by_name TEXT NOT NULL DEFAULT '',
    withdrawal_date TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending_confirm',
    confirmed_by TEXT NOT NULL DEFAULT '',
    confirmed_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, record_key)
  )`);
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_withdrawal_owner_time ON withdrawal_records(owner, deleted, created_at_ms, record_key)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_withdrawal_shop ON withdrawal_records(owner, shop_id, deleted)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_withdrawal_status ON withdrawal_records(owner, status, deleted)');
  sqliteDb.exec('CREATE INDEX IF NOT EXISTS idx_withdrawal_date ON withdrawal_records(owner, withdrawal_date, deleted)');
}

let mysqlReady = false;
let mysqlInflight: Promise<void> | null = null;

async function ensureSchema() {
  if (STORE_DRIVER !== 'mysql' || mysqlReady) return;
  if (!mysqlInflight) {
    mysqlInflight = (async () => {
      await pool.execute(CREATE_MYSQL_TABLE);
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

async function run(sql: string, params: any[] = []): Promise<number> {
  await ensureSchema();
  if (STORE_DRIVER === 'mysql') {
    const [result] = await pool.execute(sql, params);
    return Number((result as any).affectedRows || 0);
  }
  return Number(sqliteDb.prepare(sql).run(...params).changes || 0);
}

function text(value: unknown, max = 255): string {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function amountOf(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100) / 100;
}

function createdMsOf(createdAt: unknown): number {
  const raw = String(createdAt || '').trim();
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function newRecordKey(): string {
  return `wd-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
}

function mapRow(row: any): WithdrawalRecordRow {
  const status = ['pending_confirm', 'confirmed', 'voided'].includes(String(row.status))
    ? String(row.status) as WithdrawalStatus
    : 'pending_confirm';
  return {
    record_key: String(row.record_key || ''),
    owner: String(row.owner || ''),
    shop_id: String(row.shop_id || ''),
    shop_name: String(row.shop_name || ''),
    amount: Math.round((Number(row.amount) || 0) * 100) / 100,
    bank_account_id: String(row.bank_account_id || ''),
    account_name: String(row.account_name || ''),
    bank_name: String(row.bank_name || ''),
    bank_account_no: String(row.bank_account_no || ''),
    bank_person: String(row.bank_person || ''),
    screenshot_image_id: String(row.screenshot_image_id || ''),
    input_by: String(row.input_by || ''),
    input_by_name: String(row.input_by_name || ''),
    withdrawal_date: String(row.withdrawal_date || ''),
    status,
    confirmed_by: String(row.confirmed_by || ''),
    confirmed_at: String(row.confirmed_at || ''),
    created_at: String(row.created_at || ''),
    created_at_ms: Number(row.created_at_ms) || 0,
    updated_at_ms: Number(row.updated_at_ms) || 0,
    version: Number(row.version) || 1,
    deleted: Number(row.deleted) === 1 ? 1 : 0,
  };
}

export async function getWithdrawalRecord(owner: string, recordKey: string): Promise<WithdrawalRecordRow | undefined> {
  const rows = await all(
    'SELECT * FROM withdrawal_records WHERE owner = ? AND record_key = ? AND deleted = 0 LIMIT 1',
    [owner, recordKey],
  );
  return rows[0] ? mapRow(rows[0]) : undefined;
}

export async function getWithdrawalRecordIncludingDeleted(owner: string, recordKey: string): Promise<WithdrawalRecordRow | undefined> {
  const rows = await all(
    'SELECT * FROM withdrawal_records WHERE owner = ? AND record_key = ? LIMIT 1',
    [owner, recordKey],
  );
  return rows[0] ? mapRow(rows[0]) : undefined;
}

export async function listWithdrawalRecords(owner: string, filters: WithdrawalListFilters = {}): Promise<{ items: WithdrawalRecordRow[]; total: number }> {
  const where = ['owner = ?', 'deleted = 0'];
  const params: any[] = [owner];
  if (filters.shopName) { where.push('shop_name LIKE ?'); params.push(`%${filters.shopName}%`); }
  if (filters.bankAccountNo) { where.push('bank_account_no LIKE ?'); params.push(`%${filters.bankAccountNo}%`); }
  if (filters.operator) {
    where.push('(input_by LIKE ? OR input_by_name LIKE ?)');
    params.push(`%${filters.operator}%`, `%${filters.operator}%`);
  }
  if (filters.dateStart) { where.push('withdrawal_date >= ?'); params.push(filters.dateStart); }
  if (filters.dateEnd) { where.push('withdrawal_date <= ?'); params.push(filters.dateEnd); }
  if (filters.status) { where.push('status = ?'); params.push(filters.status); }
  const limit = Math.max(1, Math.min(500, Math.floor(Number(filters.limit) || 200)));
  const offset = Math.max(0, Math.floor(Number(filters.offset) || 0));
  const clause = where.join(' AND ');
  const countRows = await all(`SELECT COUNT(*) AS total FROM withdrawal_records WHERE ${clause}`, params);
  const rows = await all(
    `SELECT * FROM withdrawal_records WHERE ${clause}
     ORDER BY created_at_ms DESC, record_key DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  return { items: rows.map(mapRow), total: Number(countRows[0]?.total) || 0 };
}

export async function createWithdrawalRecord(owner: string, input: WithdrawalRecordInput, actor: string): Promise<WithdrawalRecordRow> {
  const recordKey = text(input.recordKey, 191) || newRecordKey();
  const now = Date.now();
  const createdAt = text(input.createdAt, 64) || new Date(now).toLocaleString('zh-CN');
  const insertSql = STORE_DRIVER === 'mysql'
    ? `INSERT IGNORE INTO withdrawal_records (
        owner, record_key, shop_id, shop_name, amount, bank_account_id, account_name, bank_name,
        bank_account_no, bank_person, screenshot_image_id, input_by, input_by_name, withdrawal_date,
        status, confirmed_by, confirmed_at, created_at, created_at_ms, updated_at_ms, version, deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_confirm', '', '', ?, ?, ?, 1, 0)`
    : `INSERT OR IGNORE INTO withdrawal_records (
        owner, record_key, shop_id, shop_name, amount, bank_account_id, account_name, bank_name,
        bank_account_no, bank_person, screenshot_image_id, input_by, input_by_name, withdrawal_date,
        status, confirmed_by, confirmed_at, created_at, created_at_ms, updated_at_ms, version, deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_confirm', '', '', ?, ?, ?, 1, 0)`;
  await run(insertSql, [
    owner,
    recordKey,
    text(input.shopId, 191),
    text(input.shopName),
    amountOf(input.amount),
    text(input.bankAccountId, 191),
    text(input.accountName),
    text(input.bankName),
    text(input.bankAccountNo, 128),
    text(input.bankPerson),
    text(input.screenshotImageId, 128),
    text(input.inputBy || actor, 191),
    text(input.inputByName),
    text(input.withdrawalDate, 32) || new Date(now).toISOString().slice(0, 10),
    createdAt,
    createdMsOf(createdAt),
    now,
  ]);
  const saved = await getWithdrawalRecord(owner, recordKey);
  if (!saved) throw new Error('提现记录创建失败');
  return saved;
}

export async function updateWithdrawalRecord(owner: string, recordKey: string, patch: WithdrawalRecordInput): Promise<WithdrawalRecordRow> {
  const current = await getWithdrawalRecord(owner, recordKey);
  if (!current) throw Object.assign(new Error('提现记录不存在'), { status: 404 });
  if (current.status !== 'pending_confirm') throw Object.assign(new Error('已确认或已作废的记录不能编辑'), { status: 409 });
  if (patch.expectedVersion !== undefined && Number(patch.expectedVersion) !== current.version) {
    throw Object.assign(new Error('记录已被其他人修改，请刷新后重试'), { status: 409 });
  }
  const changed = await run(
    `UPDATE withdrawal_records SET
       shop_id = ?, shop_name = ?, amount = ?, bank_account_id = ?, account_name = ?, bank_name = ?,
       bank_account_no = ?, bank_person = ?, screenshot_image_id = ?, input_by_name = ?,
       withdrawal_date = ?, updated_at_ms = ?, version = version + 1
     WHERE owner = ? AND record_key = ? AND deleted = 0 AND status = 'pending_confirm' AND version = ?`,
    [
      text(patch.shopId, 191),
      text(patch.shopName),
      amountOf(patch.amount),
      text(patch.bankAccountId, 191),
      text(patch.accountName),
      text(patch.bankName),
      text(patch.bankAccountNo, 128),
      text(patch.bankPerson),
      text(patch.screenshotImageId, 128),
      text(patch.inputByName),
      text(patch.withdrawalDate, 32),
      Date.now(),
      owner,
      recordKey,
      current.version,
    ],
  );
  if (!changed) throw Object.assign(new Error('记录已被其他人修改，请刷新后重试'), { status: 409 });
  return (await getWithdrawalRecord(owner, recordKey))!;
}

export async function confirmWithdrawalRecord(owner: string, recordKey: string, actor: string): Promise<WithdrawalRecordRow> {
  const current = await getWithdrawalRecord(owner, recordKey);
  if (!current) throw Object.assign(new Error('提现记录不存在'), { status: 404 });
  if (current.status === 'confirmed') return current;
  if (current.status !== 'pending_confirm') throw Object.assign(new Error('当前状态不能确认到账'), { status: 409 });
  const confirmedAt = new Date().toLocaleString('zh-CN');
  const changed = await run(
    `UPDATE withdrawal_records SET status = 'confirmed', confirmed_by = ?, confirmed_at = ?,
       updated_at_ms = ?, version = version + 1
     WHERE owner = ? AND record_key = ? AND deleted = 0 AND status = 'pending_confirm'`,
    [text(actor, 191), confirmedAt, Date.now(), owner, recordKey],
  );
  if (!changed) {
    const latest = await getWithdrawalRecord(owner, recordKey);
    if (latest?.status === 'confirmed') return latest;
    throw Object.assign(new Error('确认到账失败，请刷新后重试'), { status: 409 });
  }
  return (await getWithdrawalRecord(owner, recordKey))!;
}

export async function revokeWithdrawalRecord(owner: string, recordKey: string, actor: string): Promise<WithdrawalRecordRow> {
  const current = await getWithdrawalRecord(owner, recordKey);
  if (!current) throw Object.assign(new Error('提现记录不存在'), { status: 404 });
  if (current.status === 'pending_confirm') return current;
  if (current.status !== 'confirmed') throw Object.assign(new Error('当前状态不能撤回'), { status: 409 });
  const changed = await run(
    `UPDATE withdrawal_records SET status = 'pending_confirm', confirmed_by = '', confirmed_at = '',
       updated_at_ms = ?, version = version + 1
     WHERE owner = ? AND record_key = ? AND deleted = 0 AND status = 'confirmed'`,
    [Date.now(), owner, recordKey],
  );
  if (!changed) throw Object.assign(new Error('撤回失败，记录状态已变化'), { status: 409 });
  return (await getWithdrawalRecord(owner, recordKey))!;
}

export async function deleteWithdrawalRecord(owner: string, recordKey: string): Promise<boolean> {
  const current = await getWithdrawalRecord(owner, recordKey);
  if (!current) return false;
  if (current.status === 'confirmed') throw Object.assign(new Error('已确认到账的记录应先撤回再删除'), { status: 409 });
  const changed = await run(
    `UPDATE withdrawal_records SET status = 'voided', deleted = 1, updated_at_ms = ?, version = version + 1
     WHERE owner = ? AND record_key = ? AND deleted = 0 AND status = 'pending_confirm'`,
    [Date.now(), owner, recordKey],
  );
  return changed > 0;
}
