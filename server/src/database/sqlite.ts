/**
 * SQLite 数据库初始化
 * 所有业务数据存储在 server/data/factory.db 文件中
 * 不同浏览器登录同一账号 → 读写同一个数据库文件 → 天然数据同步
 */
import Database, { Statement } from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import type { TenantIdentity } from './store';

const DATA_DIR = path.join(__dirname, '../../data');
// P2 任务17：DB_PATH 可由环境变量覆盖（集成测试指向临时 SQLite，避免污染真实 server/data/factory.db）；
// 未设置时沿用默认路径，生产行为完全不变。
const DB_PATH = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(DATA_DIR, 'factory.db');

// 确保数据库所在目录存在
const DB_DIR = path.dirname(DB_PATH);
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const db: InstanceType<typeof Database> = new Database(DB_PATH);

// 启用 WAL 模式（更好的并发读写性能）
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ============ 建表 ============
db.exec(`
  -- 页面数据集存储（替代 localStorage + 文件同步）
  CREATE TABLE IF NOT EXISTS dataset_store (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dataset_key TEXT NOT NULL UNIQUE,
    dataset_json TEXT NOT NULL,
    owner TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dataset_owner ON dataset_store(owner);

  -- 租户存储用量计数器（增量维护，避免每次查询全表扫描）
  CREATE TABLE IF NOT EXISTS owner_usage (
    owner TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  -- 注册用户表
  CREATE TABLE IF NOT EXISTS registered_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    company_name TEXT DEFAULT '',
    contact_person TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    email TEXT DEFAULT '',
    register_date TEXT DEFAULT '',
    status TEXT DEFAULT 'active',
    trial_end_date TEXT DEFAULT '',
    authorized_until TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  -- ============ 正式租户身份模型（兼容迁移基础层） ============
  -- 旧 registeredUsers 仍保留为兼容读写源；下列三表负责提供稳定 ID 和成员关系，
  -- 后续业务接口应使用 erp_* 派生出的 tenant_id，而不是继续解析键名末尾账号。
  CREATE TABLE IF NOT EXISTS erp_tenants (
    id TEXT PRIMARY KEY,
    root_username TEXT NOT NULL UNIQUE,
    company_no TEXT NOT NULL DEFAULT '',
    tax_id TEXT NOT NULL DEFAULT '',
    company_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_erp_tenants_company_no ON erp_tenants(company_no);

  CREATE TABLE IF NOT EXISTS erp_users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS erp_memberships (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    is_owner INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(tenant_id, user_id),
    FOREIGN KEY (tenant_id) REFERENCES erp_tenants(id),
    FOREIGN KEY (user_id) REFERENCES erp_users(id)
  );
  CREATE INDEX IF NOT EXISTS idx_erp_memberships_tenant ON erp_memberships(tenant_id);
  CREATE INDEX IF NOT EXISTS idx_erp_memberships_user ON erp_memberships(user_id);

  -- 系统设置（键值对）
  CREATE TABLE IF NOT EXISTS system_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    setting_key TEXT NOT NULL UNIQUE,
    setting_value TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  );

  -- Web Push 订阅信息
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    user_agent TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_push_sub_username ON push_subscriptions(username);

  -- 企业认证（三要素核验结果，服务端权威；status: certified/abnormal/revoked）
  CREATE TABLE IF NOT EXISTS enterprise_cert (
    username TEXT PRIMARY KEY,
    company_name TEXT NOT NULL DEFAULT '',
    credit_code TEXT NOT NULL DEFAULT '',
    legal_person TEXT NOT NULL DEFAULT '',
    id_card TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'certified',
    fail_reason TEXT NOT NULL DEFAULT '',
    check_result TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    verified_at TEXT NOT NULL DEFAULT '',
    last_verify_at TEXT NOT NULL DEFAULT '',
    last_check_at TEXT NOT NULL DEFAULT '',
    face_certify_id TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  );

  -- 即时通讯消息（原 chat-store 建表迁入，统一由连接模块管理）
  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    conv_id TEXT NOT NULL,
    from_user TEXT NOT NULL,
    to_user TEXT NOT NULL,
    content TEXT NOT NULL,
    msg_type TEXT DEFAULT 'text',
    conv_subject TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    read_at INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_chat_conv ON chat_messages(conv_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_chat_unread ON chat_messages(to_user, read_at);

  CREATE TABLE IF NOT EXISTS chat_friends (
    username TEXT NOT NULL,
    friend_username TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    remark TEXT DEFAULT '',
    PRIMARY KEY (username, friend_username)
  );

  CREATE TABLE IF NOT EXISTS chat_dispatch_pool (
    owner TEXT PRIMARY KEY,
    members TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS chat_pending_messages (
    id TEXT PRIMARY KEY,
    pool_owner TEXT NOT NULL,
    from_user TEXT NOT NULL,
    content TEXT NOT NULL,
    msg_type TEXT DEFAULT 'text',
    conv_subject TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_pool ON chat_pending_messages(pool_owner);

  -- 商机市场独立库：发布单/成品卡片逐条一行（替代 market_publish_orders 全局 JSON 快照，
  -- 写路径只改目标行，客户端不再持有全量副本，杜绝整键替换/墓碑并集互相覆盖）
  CREATE TABLE IF NOT EXISTS market_listings (
    listing_key TEXT PRIMARY KEY,
    publisher TEXT NOT NULL DEFAULT '',
    ltype TEXT NOT NULL DEFAULT 'semi',
    record_json TEXT NOT NULL,
    delisted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_ml_publisher ON market_listings(publisher);

  -- 库存同步设置：供应商指定哪些采购商可见实际库存（无记录的采购商一律不可见）
  CREATE TABLE IF NOT EXISTS market_inv_sync (
    publisher TEXT NOT NULL,
    viewer TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (publisher, viewer)
  );

  -- 模具管理权威真表：每条模具一行（替代 molds_ 全局 JSON 同步键，写路径只改目标行，
  -- 杜绝整键替换/陈旧副本互相覆盖导致的模具记录跨设备丢失）
  CREATE TABLE IF NOT EXISTS molds (
    owner TEXT NOT NULL,
    mold_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, mold_key)
  );

  -- 新款进度权威真表：每条记录一行（替代 newstyle_progress_/photo_/arrival_/listing_
  -- 四个全局 JSON 同步键，写路径只改目标行，杜绝整键替换/陈旧副本互相覆盖丢数据）
  CREATE TABLE IF NOT EXISTS newstyle_records (
    owner TEXT NOT NULL,
    dataset TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, dataset, rec_key)
  );

  -- 供应商菜单/合作握手权威真表：替代 purchaser_suppliers_ / boundPurchasers_ / cooperation_applications
  -- 三个跨租户同步键，写路径只改目标行，跨租户代写由 /api/cooperation/* 授权接口在服务端完成
  CREATE TABLE IF NOT EXISTS supplier_directory (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );

  CREATE TABLE IF NOT EXISTS bound_purchasers (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );

  CREATE TABLE IF NOT EXISTS cooperation_apps (
    app_key TEXT NOT NULL,
    purchaser TEXT NOT NULL DEFAULT '',
    supplier TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (app_key)
  );
  CREATE INDEX IF NOT EXISTS idx_coop_purchaser ON cooperation_apps(purchaser);
  CREATE INDEX IF NOT EXISTS idx_coop_supplier ON cooperation_apps(supplier);

  -- 客户数据权威真表：替代 customers_ / customer_archive_ / credit_adjustments_ / customer_pay_summary_
  -- 四个本地优先同步键，写路径只改目标行，跨租户代写由 /api/customer/* 授权接口在服务端完成
  CREATE TABLE IF NOT EXISTS customer_profiles (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );

  CREATE TABLE IF NOT EXISTS customer_archives (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );

  CREATE TABLE IF NOT EXISTS customer_credit_adj (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );

  CREATE TABLE IF NOT EXISTS customer_pay_summary (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );

  -- 仓库统计「导入数据源」权威真表：替代 ws_orderLabel_<owner> 整表 JSON
  CREATE TABLE IF NOT EXISTS warehouse_order_labels (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );
  CREATE INDEX IF NOT EXISTS idx_wh_order_label_owner_time
    ON warehouse_order_labels(owner, updated_at);

  -- 商品 / 销售订单 / 账单：记录级权威真表（替代三份 pageData_* 整表 JSON）
  CREATE TABLE IF NOT EXISTS product_records (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    record_uid TEXT,
    origin_tenant TEXT NOT NULL DEFAULT '',
    source_record_uid TEXT,
    content_hash TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner, rec_key)
  );
  /* 溯源三列（record_uid / source_record_uid / content_hash）的索引不能写在这里：
     存量库中 product_records 早已建好，上面的 CREATE TABLE IF NOT EXISTS 会被整体跳过，
     新列并不存在，此时 CREATE INDEX 会在模块加载期抛 "no such column: record_uid" 直接把进程打崩
     （business-record-store 无条件 import 本文件，即使 DB_DRIVER=mysql 也逃不掉）。
     补列与建索引统一由 ensureProductProvenanceSchema() 在 ALTER 之后幂等完成。 */
  CREATE INDEX IF NOT EXISTS idx_product_records_owner_list
    ON product_records(owner, deleted, sort_order, rec_key);
  CREATE INDEX IF NOT EXISTS idx_product_records_owner_version
    ON product_records(owner, updated_at);

  CREATE TABLE IF NOT EXISTS sales_order_records (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );
  CREATE INDEX IF NOT EXISTS idx_sales_order_records_owner_list
    ON sales_order_records(owner, deleted, sort_order, rec_key);
  CREATE INDEX IF NOT EXISTS idx_sales_order_records_owner_version
    ON sales_order_records(owner, updated_at);

  CREATE TABLE IF NOT EXISTS bill_records (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );
  CREATE INDEX IF NOT EXISTS idx_bill_records_owner_list
    ON bill_records(owner, deleted, sort_order, rec_key);
  CREATE INDEX IF NOT EXISTS idx_bill_records_owner_version
    ON bill_records(owner, updated_at);

  CREATE TABLE IF NOT EXISTS purchase_bill_records (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );
  CREATE INDEX IF NOT EXISTS idx_purchase_bill_records_owner_list
    ON purchase_bill_records(owner, deleted, sort_order, rec_key);
  CREATE INDEX IF NOT EXISTS idx_purchase_bill_records_owner_version
    ON purchase_bill_records(owner, updated_at);
`);

// 兼容旧库：企业认证表增量列（法人身份证号 / 最近刷脸 CertifyId / 最近变更认证时间）
try { db.exec("ALTER TABLE erp_tenants ADD COLUMN tax_id TEXT NOT NULL DEFAULT ''"); } catch { /* 已存在 */ }
try { db.exec('CREATE INDEX IF NOT EXISTS idx_erp_tenants_tax_id ON erp_tenants(tax_id)'); } catch { /* ignore */ }
try { db.exec("ALTER TABLE enterprise_cert ADD COLUMN id_card TEXT NOT NULL DEFAULT ''"); } catch { /* 已存在 */ }
try { db.exec("ALTER TABLE enterprise_cert ADD COLUMN face_certify_id TEXT NOT NULL DEFAULT ''"); } catch { /* 已存在 */ }
try { db.exec("ALTER TABLE enterprise_cert ADD COLUMN last_change_at TEXT NOT NULL DEFAULT ''"); } catch { /* 已存在 */ }

// 一次性自愈：dataset_store.updated_at 历史脏行（文本日期等非整数）会让写入链 Math.max 得 NaN，
// 绑定 NOT NULL 列失败 → 写入永远落兜底且回放永远失败；文本日期可解析则转毫秒，否则置 0
// （置 0 仅影响新旧仲裁，下一次写入即可覆盖；比整行写入瘫痪安全）
try {
  const dirty = db.prepare("SELECT dataset_key, updated_at FROM dataset_store WHERE typeof(updated_at) <> 'integer'").all() as any[];
  if (dirty.length > 0) {
    const fix = db.prepare('UPDATE dataset_store SET updated_at = ? WHERE dataset_key = ?');
    for (const r of dirty) {
      const parsed = Date.parse(String(r.updated_at));
      fix.run(Number.isFinite(parsed) ? parsed : 0, r.dataset_key);
      console.warn(`[sqlite] 自愈 dataset_store 脏 updated_at：${r.dataset_key} ${JSON.stringify(r.updated_at)} → ${Number.isFinite(parsed) ? parsed : 0}`);
    }
  }
} catch (e: any) { console.error('[sqlite] updated_at 自愈失败:', e && e.message); }

// ============ 预编译语句 ============

// dataset_store
export const stmtPing: Statement = db.prepare('SELECT 1 AS ok');
export const stmtGetDataset: Statement = db.prepare('SELECT dataset_key, dataset_json, updated_at FROM dataset_store WHERE dataset_key = ?');
export const stmtGetDatasetMeta: Statement = db.prepare('SELECT dataset_key, updated_at FROM dataset_store WHERE dataset_key = ?');
export const stmtGetAllMeta: Statement = db.prepare('SELECT dataset_key, updated_at FROM dataset_store');
export const stmtUpsertDataset: Statement = db.prepare(`
  INSERT INTO dataset_store (dataset_key, dataset_json, owner, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(dataset_key) DO UPDATE SET
    dataset_json = excluded.dataset_json,
    owner = excluded.owner,
    updated_at = excluded.updated_at
  WHERE excluded.updated_at > dataset_store.updated_at
`);
export const stmtForceUpsertDataset: Statement = db.prepare(`
  INSERT INTO dataset_store (dataset_key, dataset_json, owner, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(dataset_key) DO UPDATE SET
    dataset_json = excluded.dataset_json,
    owner = excluded.owner,
    updated_at = excluded.updated_at
`);
export const stmtDeleteDataset: Statement = db.prepare('DELETE FROM dataset_store WHERE dataset_key = ?');
export const stmtAllKeySizes: Statement = db.prepare('SELECT dataset_key, LENGTH(dataset_json) AS bytes FROM dataset_store');

// owner_usage（增量用量计数器）
export const stmtGetUsageBytes: Statement = db.prepare('SELECT bytes FROM owner_usage WHERE owner = ?');
export const stmtAddUsageDelta: Statement = db.prepare(`
  INSERT INTO owner_usage (owner, bytes, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(owner) DO UPDATE SET bytes = MAX(0, bytes + excluded.bytes), updated_at = excluded.updated_at
`);
export const stmtSetUsageBytes: Statement = db.prepare(`
  INSERT INTO owner_usage (owner, bytes, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(owner) DO UPDATE SET bytes = excluded.bytes, updated_at = excluded.updated_at
`);
export const stmtAllUsage: Statement = db.prepare('SELECT owner, bytes FROM owner_usage');
export const stmtUsageCount: Statement = db.prepare('SELECT COUNT(*) AS c FROM owner_usage');

// registered_users
export const stmtGetUser: Statement = db.prepare('SELECT * FROM registered_users WHERE username = ?');
export const stmtGetAllUsers: Statement = db.prepare('SELECT * FROM registered_users');
export const stmtInsertUser: Statement = db.prepare(`
  INSERT OR IGNORE INTO registered_users (username, password, role, company_name, contact_person, phone, email, register_date, status)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
export const stmtUpdateUser: Statement = db.prepare(`
  UPDATE registered_users SET
    password = COALESCE(?, password),
    role = COALESCE(?, role),
    company_name = COALESCE(?, company_name),
    contact_person = COALESCE(?, contact_person),
    phone = COALESCE(?, phone),
    email = COALESCE(?, email),
    status = COALESCE(?, status),
    updated_at = datetime('now')
  WHERE username = ?
`);
export const stmtDeleteUser: Statement = db.prepare('DELETE FROM registered_users WHERE username = ?');

// ============ 正式租户身份模型 ============
export const stmtGetTenantIdentity: Statement = db.prepare(`
  SELECT
    t.id AS tenant_id,
    t.company_name AS tenant_name,
    t.company_no,
    t.tax_id,
    t.root_username,
    u.id AS user_id,
    u.username,
    u.role,
    m.id AS membership_id,
    m.is_owner,
    m.status,
    MAX(t.updated_at, u.updated_at, m.updated_at) AS updated_at
  FROM erp_memberships m
  INNER JOIN erp_users u ON u.id = m.user_id
  INNER JOIN erp_tenants t ON t.id = m.tenant_id
  WHERE u.username = ?
  ORDER BY m.is_owner DESC, m.updated_at DESC
  LIMIT 1
`);
export const stmtListTenantIdentities: Statement = db.prepare(`
  SELECT
    t.id AS tenant_id,
    t.company_name AS tenant_name,
    t.company_no,
    t.tax_id,
    t.root_username,
    u.id AS user_id,
    u.username,
    u.role,
    m.id AS membership_id,
    m.is_owner,
    m.status,
    MAX(t.updated_at, u.updated_at, m.updated_at) AS updated_at
  FROM erp_memberships m
  INNER JOIN erp_users u ON u.id = m.user_id
  INNER JOIN erp_tenants t ON t.id = m.tenant_id
  ORDER BY t.id, m.is_owner DESC, u.username
`);
const stmtUpsertErpTenant: Statement = db.prepare(`
  INSERT INTO erp_tenants (id, root_username, company_no, tax_id, company_name, status, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    root_username = excluded.root_username,
    company_no = excluded.company_no,
    tax_id = excluded.tax_id,
    company_name = excluded.company_name,
    updated_at = excluded.updated_at
`);
const stmtUpsertErpUser: Statement = db.prepare(`
  INSERT INTO erp_users (id, username, role, status, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    username = excluded.username,
    role = excluded.role,
    status = excluded.status,
    updated_at = excluded.updated_at
`);
const stmtUpsertErpMembership: Statement = db.prepare(`
  INSERT INTO erp_memberships (id, tenant_id, user_id, is_owner, status, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    tenant_id = excluded.tenant_id,
    user_id = excluded.user_id,
    is_owner = excluded.is_owner,
    status = excluded.status,
    updated_at = excluded.updated_at
`);

const writeTenantIdentityBatchTx = db.transaction((identities: TenantIdentity[]) => {
  for (const identity of identities) {
    stmtUpsertErpTenant.run(
      identity.tenantId,
      identity.rootUsername,
      identity.companyNo,
      identity.taxId,
      identity.tenantName,
      identity.updatedAt,
      identity.updatedAt,
    );
    stmtUpsertErpUser.run(
      identity.userId,
      identity.username,
      identity.role,
      identity.status,
      identity.updatedAt,
      identity.updatedAt,
    );
    stmtUpsertErpMembership.run(
      identity.membershipId,
      identity.tenantId,
      identity.userId,
      identity.isOwner ? 1 : 0,
      identity.status,
      identity.updatedAt,
      identity.updatedAt,
    );
  }
});

export function writeTenantIdentities(identities: TenantIdentity[]): void {
  if (identities.length === 0) return;
  writeTenantIdentityBatchTx(identities);
}

// system_settings
export const stmtGetSetting: Statement = db.prepare('SELECT setting_value FROM system_settings WHERE setting_key = ?');
export const stmtSetSetting: Statement = db.prepare(`
  INSERT INTO system_settings (setting_key, setting_value, updated_at)
  VALUES (?, ?, datetime('now'))
  ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = datetime('now')
`);

// push_subscriptions
export const stmtUpsertPushSub: Statement = db.prepare(`
  INSERT INTO push_subscriptions (username, endpoint, keys_p256dh, keys_auth, user_agent, updated_at)
  VALUES (?, ?, ?, ?, ?, datetime('now'))
  ON CONFLICT(endpoint) DO UPDATE SET
    username = excluded.username,
    keys_p256dh = excluded.keys_p256dh,
    keys_auth = excluded.keys_auth,
    user_agent = excluded.user_agent,
    updated_at = datetime('now')
`);
export const stmtGetSubsByUsername: Statement = db.prepare('SELECT * FROM push_subscriptions WHERE username = ?');
export const stmtDeletePushSub: Statement = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?');
export const stmtDeletePushSubByUsername: Statement = db.prepare('DELETE FROM push_subscriptions WHERE username = ?');

// enterprise_cert（企业认证）
export const stmtGetCert: Statement = db.prepare('SELECT * FROM enterprise_cert WHERE username = ?');
export const stmtUpsertCert: Statement = db.prepare(`
  INSERT INTO enterprise_cert (username, company_name, credit_code, legal_person, id_card, status, fail_reason, check_result, attempts, verified_at, last_verify_at, last_check_at, last_change_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  ON CONFLICT(username) DO UPDATE SET
    company_name = excluded.company_name,
    credit_code = excluded.credit_code,
    legal_person = excluded.legal_person,
    id_card = excluded.id_card,
    status = excluded.status,
    fail_reason = excluded.fail_reason,
    check_result = excluded.check_result,
    attempts = excluded.attempts,
    verified_at = excluded.verified_at,
    last_verify_at = excluded.last_verify_at,
    last_check_at = excluded.last_check_at,
    last_change_at = excluded.last_change_at,
    updated_at = datetime('now')
`);
export const stmtUpdateCertStatus: Statement = db.prepare(`
  UPDATE enterprise_cert SET status = ?, fail_reason = ?, check_result = ?, last_check_at = ?, updated_at = datetime('now') WHERE username = ?
`);
export const stmtCertsDueCheck: Statement = db.prepare(`
  SELECT * FROM enterprise_cert WHERE status = 'certified' AND (last_check_at = '' OR last_check_at <= ?) ORDER BY last_check_at ASC LIMIT ?
`);
export const stmtAllCerts: Statement = db.prepare('SELECT * FROM enterprise_cert');

// 刷脸认证结果落库：通过 → certified + 刷脸时间；未通过 → 保持 pending + 失败原因
export const stmtCertFacePass: Statement = db.prepare(`
  UPDATE enterprise_cert SET status = 'certified', fail_reason = '', check_result = 'face_ok', face_certify_id = ?,
    verified_at = datetime('now'), last_check_at = datetime('now'), updated_at = datetime('now') WHERE username = ?
`);
export const stmtCertFaceFail: Statement = db.prepare(`
  UPDATE enterprise_cert SET fail_reason = ?, face_certify_id = ?, updated_at = datetime('now') WHERE username = ?
`);

// ============ 即时通讯（chat_messages / chat_friends / chat_dispatch_pool / chat_pending_messages） ============
export const stmtChatInsert: Statement = db.prepare(`
  INSERT OR IGNORE INTO chat_messages (id, conv_id, from_user, to_user, content, msg_type, conv_subject, created_at, read_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
`);
export const stmtChatHistory: Statement = db.prepare(`
  SELECT * FROM chat_messages WHERE conv_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?
`);
export const stmtChatUnreadCount: Statement = db.prepare(`
  SELECT COUNT(*) as cnt FROM chat_messages WHERE to_user = ? AND read_at = 0
`);
export const stmtChatMarkRead: Statement = db.prepare(`
  UPDATE chat_messages SET read_at = ? WHERE conv_id = ? AND to_user = ? AND read_at = 0
`);
export const stmtChatConversations: Statement = db.prepare(`
  SELECT
    m.conv_id,
    CASE WHEN m.from_user = ? THEN m.to_user ELSE m.from_user END as other_user,
    m.content as last_message,
    m.msg_type as last_message_type,
    m.conv_subject,
    m.created_at as last_time
  FROM chat_messages m
  INNER JOIN (
    SELECT conv_id, MAX(created_at) as max_ts
    FROM chat_messages
    WHERE from_user = ? OR to_user = ?
    GROUP BY conv_id
  ) latest ON m.conv_id = latest.conv_id AND m.created_at = latest.max_ts
  WHERE m.from_user = ? OR m.to_user = ?
  GROUP BY m.conv_id
  ORDER BY m.created_at DESC
`);
export const stmtChatConvUnread: Statement = db.prepare(`
  SELECT COUNT(*) as cnt FROM chat_messages WHERE conv_id = ? AND to_user = ? AND read_at = 0
`);
export const stmtFriendAdd: Statement = db.prepare(`
  INSERT OR IGNORE INTO chat_friends (username, friend_username, created_at) VALUES (?, ?, ?)
`);
export const stmtFriendRemove: Statement = db.prepare(`DELETE FROM chat_friends WHERE username = ? AND friend_username = ?`);
export const stmtFriendList: Statement = db.prepare(`
  SELECT friend_username, remark, created_at FROM chat_friends WHERE username = ? ORDER BY created_at DESC
`);
export const stmtFriendIs: Statement = db.prepare(`SELECT 1 FROM chat_friends WHERE username = ? AND friend_username = ?`);
export const stmtPoolGet: Statement = db.prepare(`SELECT members FROM chat_dispatch_pool WHERE owner = ?`);
export const stmtPoolSet: Statement = db.prepare(`
  INSERT INTO chat_dispatch_pool (owner, members) VALUES (?, ?)
  ON CONFLICT(owner) DO UPDATE SET members = excluded.members
`);
export const stmtPoolAll: Statement = db.prepare(`SELECT owner, members FROM chat_dispatch_pool`);
export const stmtPendingInsert: Statement = db.prepare(`
  INSERT INTO chat_pending_messages (id, pool_owner, from_user, content, msg_type, conv_subject, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
export const stmtPendingList: Statement = db.prepare(`
  SELECT * FROM chat_pending_messages WHERE pool_owner = ? ORDER BY created_at ASC
`);
export const stmtPendingDelete: Statement = db.prepare(`DELETE FROM chat_pending_messages WHERE id = ?`);

// ============ 商机市场独立库（market_listings / market_inv_sync） ============
export const stmtMarketListAll: Statement = db.prepare('SELECT listing_key, publisher, ltype, record_json, delisted, updated_at FROM market_listings');
export const stmtMarketGet: Statement = db.prepare('SELECT listing_key, publisher, ltype, record_json, delisted, updated_at FROM market_listings WHERE listing_key = ?');
export const stmtMarketUpsert: Statement = db.prepare(`
  INSERT INTO market_listings (listing_key, publisher, ltype, record_json, delisted, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(listing_key) DO UPDATE SET
    publisher = excluded.publisher,
    ltype = excluded.ltype,
    record_json = excluded.record_json,
    delisted = excluded.delisted,
    updated_at = excluded.updated_at
`);
export const stmtMarketDelete: Statement = db.prepare('DELETE FROM market_listings WHERE listing_key = ?');
export const stmtMarketInvGet: Statement = db.prepare('SELECT viewer FROM market_inv_sync WHERE publisher = ?');
export const stmtMarketInvDelPublisher: Statement = db.prepare('DELETE FROM market_inv_sync WHERE publisher = ?');
export const stmtMarketInvAdd: Statement = db.prepare(`
  INSERT INTO market_inv_sync (publisher, viewer, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(publisher, viewer) DO UPDATE SET updated_at = excluded.updated_at
`);

// ============ 模具管理权威真表（molds） ============
export const stmtMoldList: Statement = db.prepare('SELECT owner, mold_key, record_json, updated_at FROM molds WHERE owner = ? ORDER BY updated_at ASC');
export const stmtMoldUpsert: Statement = db.prepare(`
  INSERT INTO molds (owner, mold_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, mold_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtMoldDelete: Statement = db.prepare('DELETE FROM molds WHERE owner = ? AND mold_key = ?');

// ============ 新款进度权威真表（newstyle_records） ============
export const stmtNewStyleList: Statement = db.prepare('SELECT owner, dataset, rec_key, record_json, updated_at FROM newstyle_records WHERE owner = ? AND dataset = ? ORDER BY updated_at ASC');
export const stmtNewStyleKeys: Statement = db.prepare('SELECT rec_key FROM newstyle_records WHERE owner = ? AND dataset = ?');
export const stmtNewStyleUpsert: Statement = db.prepare(`
INSERT INTO newstyle_records (owner, dataset, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(owner, dataset, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtNewStyleDelete: Statement = db.prepare('DELETE FROM newstyle_records WHERE owner = ? AND dataset = ? AND rec_key = ?');

// ============ 供应商目录权威真表（supplier_directory） ============
export const stmtSupDirList: Statement = db.prepare('SELECT owner, rec_key, record_json, updated_at FROM supplier_directory WHERE owner = ? ORDER BY updated_at ASC');
export const stmtSupDirKeys: Statement = db.prepare('SELECT rec_key FROM supplier_directory WHERE owner = ?');
export const stmtSupDirUpsert: Statement = db.prepare(`
  INSERT INTO supplier_directory (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtSupDirDelete: Statement = db.prepare('DELETE FROM supplier_directory WHERE owner = ? AND rec_key = ?');

// ============ 已绑定采购商权威真表（bound_purchasers） ============
export const stmtBoundPurchList: Statement = db.prepare('SELECT owner, rec_key, record_json, updated_at FROM bound_purchasers WHERE owner = ? ORDER BY updated_at ASC');
export const stmtBoundPurchKeys: Statement = db.prepare('SELECT rec_key FROM bound_purchasers WHERE owner = ?');
export const stmtBoundPurchUpsert: Statement = db.prepare(`
  INSERT INTO bound_purchasers (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtBoundPurchDelete: Statement = db.prepare('DELETE FROM bound_purchasers WHERE owner = ? AND rec_key = ?');

// ============ 合作申请权威真表（cooperation_apps） ============
export const stmtCoopAppListFor: Statement = db.prepare('SELECT app_key, purchaser, supplier, status, record_json, updated_at FROM cooperation_apps WHERE purchaser = ? OR supplier = ? ORDER BY updated_at ASC');
export const stmtCoopAppGet: Statement = db.prepare('SELECT app_key, purchaser, supplier, status, record_json, updated_at FROM cooperation_apps WHERE app_key = ?');
export const stmtCoopAppUpsert: Statement = db.prepare(`
  INSERT INTO cooperation_apps (app_key, purchaser, supplier, status, record_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(app_key) DO UPDATE SET purchaser = excluded.purchaser, supplier = excluded.supplier, status = excluded.status, record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtCoopAppDelete: Statement = db.prepare('DELETE FROM cooperation_apps WHERE app_key = ?');
export const stmtCoopAppListAll: Statement = db.prepare('SELECT app_key, purchaser, supplier, status, record_json, updated_at FROM cooperation_apps ORDER BY updated_at ASC');

// ============ 客户档案权威真表（customer_profiles） ============
export const stmtCustProfList: Statement = db.prepare('SELECT owner, rec_key, record_json, updated_at FROM customer_profiles WHERE owner = ? ORDER BY updated_at ASC');
export const stmtCustProfKeys: Statement = db.prepare('SELECT rec_key FROM customer_profiles WHERE owner = ?');
export const stmtCustProfUpsert: Statement = db.prepare(`
  INSERT INTO customer_profiles (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtCustProfDelete: Statement = db.prepare('DELETE FROM customer_profiles WHERE owner = ? AND rec_key = ?');

// ============ 客户归档册权威真表（customer_archives） ============
export const stmtCustArchList: Statement = db.prepare('SELECT owner, rec_key, record_json, updated_at FROM customer_archives WHERE owner = ? ORDER BY updated_at ASC');
export const stmtCustArchKeys: Statement = db.prepare('SELECT rec_key FROM customer_archives WHERE owner = ?');
export const stmtCustArchUpsert: Statement = db.prepare(`
  INSERT INTO customer_archives (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtCustArchDelete: Statement = db.prepare('DELETE FROM customer_archives WHERE owner = ? AND rec_key = ?');

// ============ 额度调整权威真表（customer_credit_adj） ============
export const stmtCustCreditList: Statement = db.prepare('SELECT owner, rec_key, record_json, updated_at FROM customer_credit_adj WHERE owner = ? ORDER BY updated_at ASC');
export const stmtCustCreditKeys: Statement = db.prepare('SELECT rec_key FROM customer_credit_adj WHERE owner = ?');
export const stmtCustCreditUpsert: Statement = db.prepare(`
  INSERT INTO customer_credit_adj (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtCustCreditDelete: Statement = db.prepare('DELETE FROM customer_credit_adj WHERE owner = ? AND rec_key = ?');

// ============ 客户欠款汇总权威真表（customer_pay_summary，按主体名拆行） ============
export const stmtCustSummaryList: Statement = db.prepare('SELECT owner, rec_key, record_json, updated_at FROM customer_pay_summary WHERE owner = ? ORDER BY updated_at ASC');
export const stmtCustSummaryKeys: Statement = db.prepare('SELECT rec_key FROM customer_pay_summary WHERE owner = ?');
export const stmtCustSummaryUpsert: Statement = db.prepare(`
  INSERT INTO customer_pay_summary (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtCustSummaryDelete: Statement = db.prepare('DELETE FROM customer_pay_summary WHERE owner = ? AND rec_key = ?');

// ============ 仓库导入数据源权威真表（warehouse_order_labels） ============
export const stmtWhOrderLabelList: Statement = db.prepare(
  'SELECT owner, rec_key, record_json, updated_at FROM warehouse_order_labels WHERE owner = ? ORDER BY updated_at ASC'
);
export const stmtWhOrderLabelKeys: Statement = db.prepare(
  'SELECT rec_key FROM warehouse_order_labels WHERE owner = ?'
);
export const stmtWhOrderLabelUpsert: Statement = db.prepare(`
  INSERT INTO warehouse_order_labels (owner, rec_key, record_json, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(owner, rec_key) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at
`);
export const stmtWhOrderLabelDelete: Statement = db.prepare(
  'DELETE FROM warehouse_order_labels WHERE owner = ? AND rec_key = ?'
);

export default db;
