/**
 * 对账管理记录级业务层。
 *
 * - 供应商/采购商双方读取同一条 reconciliation_documents 记录；
 * - 新客户端走记录级接口，旧 recon_db_* 数据在首次访问或启动时幂等迁移；
 * - 未解析到平台账号的对手方保留空 root，仅本人可见，避免按同名误授权。
 */
import crypto from 'crypto';
import { store } from '../database/store';
import {
  ReconciliationDocumentRow,
  ReconciliationDocumentWrite,
  ReconciliationRole,
  ReconciliationWriteConflict,
  applyReconciliationWrites,
  getReconciliationDocument,
  getReconciliationDocumentsByKeys,
  getReconciliationMigrationVersion,
  listReconciliationDocuments,
  setReconciliationMigrationVersion,
} from '../database/reconciliation-store';

const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function text(value: any, max = 500): string {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, max);
}

function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  Object.keys(value).sort().forEach(key => {
    if (key === '_rowVersion') return;
    out[key] = stableValue(value[key]);
  });
  return out;
}

export function stableReconciliationJson(record: any): string {
  return JSON.stringify(stableValue(record));
}

function normalizeKey(raw: any): string {
  const key = text(raw, 191);
  if (!key || RESERVED_KEYS.has(key)) return '';
  if (key.length <= 191) return key;
  return `recon-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
}

interface PartyLookup {
  rootOfUsername: (username: any) => string;
  noByRoot: Map<string, string>;
  nameByRoot: Map<string, string>;
  rootsByNo: Map<string, Set<string>>;
  rootsByName: Map<string, Set<string>>;
  rootOfNo: (no: any) => string;
  rootOfName: (name: any) => string;
  resolve: (party: { username?: any; no?: any; name?: any }) => string;
}

const normLookupName = (value: any): string => text(value).toLowerCase();

function addRoot(map: Map<string, Set<string>>, raw: any, root: string): void {
  const key = normLookupName(raw);
  if (!key || !root) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(root);
}

function uniqueRoot(set?: Set<string>): string {
  return set && set.size === 1 ? Array.from(set)[0] : '';
}

async function buildPartyLookup(): Promise<PartyLookup> {
  const users: any[] = [];
  try {
    const rec = await store.getDataset('registeredUsers');
    const parsed = rec ? JSON.parse(rec.dataset_json || '[]') : [];
    if (Array.isArray(parsed)) users.push(...parsed);
  } catch { /* ignore */ }
  try {
    const identities = await store.listTenantIdentities().catch(() => []);
    (identities || []).forEach((row: any) => {
      const username = text(row?.username);
      if (!username || users.some(u => text(u?.username) === username)) return;
      users.push({
        username,
        companyName: row?.tenantName,
        companyNo: row?.companyNo,
        parentAccount: row?.rootUsername && row.rootUsername !== username ? row.rootUsername : '',
        isSubAccount: row?.rootUsername && row.rootUsername !== username,
      });
    });
  } catch { /* ignore */ }

  const byUsername = new Map<string, any>();
  users.forEach(user => {
    const username = text(user?.username);
    if (username) byUsername.set(username, user);
  });
  const rootCache = new Map<string, string>();
  const rootOfUsername = (raw: any): string => {
    const username = text(raw);
    if (!username) return '';
    if (rootCache.has(username)) return rootCache.get(username)!;
    if (!byUsername.has(username)) {
      rootCache.set(username, '');
      return '';
    }
    let cur = username;
    const seen = new Set<string>();
    let guard = 0;
    while (guard++ < 16 && cur && !seen.has(cur)) {
      seen.add(cur);
      const row = byUsername.get(cur);
      if (!row || row.isSubAccount !== true || !row.parentAccount) break;
      const parent = text(row.parentAccount);
      if (!byUsername.has(parent)) break;
      cur = parent;
    }
    rootCache.set(username, cur);
    return cur;
  };

  const noByRoot = new Map<string, string>();
  const nameByRoot = new Map<string, string>();
  const rootsByNo = new Map<string, Set<string>>();
  const rootsByName = new Map<string, Set<string>>();
  byUsername.forEach((user, username) => {
    const root = rootOfUsername(username) || username;
    if (!root) return;
    const no = text(user.companyNo || user.companyShortName);
    const name = text(user.companyName || user.companyShortName);
    if (no) {
      if (!noByRoot.has(root)) noByRoot.set(root, no);
      addRoot(rootsByNo, no, root);
    }
    if (name) {
      if (!nameByRoot.has(root)) nameByRoot.set(root, name);
      addRoot(rootsByName, name, root);
      addRoot(rootsByName, user.companyShortName, root);
    }
  });
  const rootOfNo = (raw: any) => uniqueRoot(rootsByNo.get(normLookupName(raw)));
  const rootOfName = (raw: any) => uniqueRoot(rootsByName.get(normLookupName(raw)));
  const resolve = (party: { username?: any; no?: any; name?: any }): string => {
    const byUser = rootOfUsername(party.username);
    if (byUser) return byUser;
    const byNo = rootOfNo(party.no);
    if (byNo) return byNo;
    return rootOfName(party.name);
  };
  return { rootOfUsername, noByRoot, nameByRoot, rootsByNo, rootsByName, rootOfNo, rootOfName, resolve };
}

function parseJsonObject(raw: string): any | null {
  try {
    const value = JSON.parse(raw || 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function workflowStatusOfRecord(record: any): string {
  const explicit = text(record?._workflowStatus, 32);
  if (explicit === 'completed' || explicit === 'withdrawn') return explicit;
  if (record?.delisted === true) return record?.withdrawn === true ? 'withdrawn' : 'completed';
  return 'open';
}

function isLegacyClientWorkflowTombstone(record: any): boolean {
  if (!record || record.delisted !== true || record.source !== 'bill') return false;
  return record.withdrawn === true
    || text(record.supResult) !== ''
    || !!text(record.confirmedAt)
    || text(record.reconResult, 32) === 'matched';
}

export function parseReconciliationDocumentRow(row: ReconciliationDocumentRow): any | null {
  const record = parseJsonObject(row.record_json);
  if (!record) return null;
  return {
    ...record,
    key: text(record.key) || row.rec_key,
    _rowVersion: Number(row.updated_at) || 0,
  };
}

function recordScore(record: any): number {
  return (Array.isArray(record?.details) ? record.details.length * 10 : 0)
    + (record?.matchedBillKey ? 6 : 0)
    + (record?.orderNo ? 3 : 0)
    + (record?.confirmedAt ? 4 : 0)
    + (record?.reconResult && record.reconResult !== 'pending' ? 2 : 0)
    + (record?.source === 'bill' ? 1 : 0);
}

function isBlank(value: any): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

export function mergeReconciliationRecords(a: any, b: any): any {
  const left = a && typeof a === 'object' ? a : {};
  const right = b && typeof b === 'object' ? b : {};
  const primary = recordScore(right) > recordScore(left) ? right : left;
  const secondary = primary === right ? left : right;
  const out: Record<string, any> = { ...secondary, ...primary };
  Object.keys(secondary).forEach(key => {
    if (isBlank(out[key]) && !isBlank(secondary[key])) out[key] = secondary[key];
  });
  if (left.delisted === true || right.delisted === true) {
    const tomb = left.delisted === true ? left : right;
    out.delisted = true;
    out.delistedAt = text(tomb.delistedAt) || text(out.delistedAt);
    ['supResult', 'supDiff', 'supPerson', 'purPerson', 'confirmedBy', 'confirmedAt']
      .forEach(key => { if (!isBlank(tomb[key])) out[key] = tomb[key]; });
  }
  return out;
}

function documentWriteFromRecord(
  record: any,
  roots: { supplierRoot: string; customerRoot: string },
  existing?: ReconciliationDocumentRow,
  expectedVersion?: number,
  versionHint?: number,
): ReconciliationDocumentWrite | null {
  const key = normalizeKey(record?.key);
  if (!key) return null;
  const stored = { ...record, key };
  delete (stored as any)._rowVersion;
  delete (stored as any)._localOnly;
  const deleted = stored.delisted === true;
  return {
    recKey: key,
    docNo: text(stored.docNo, 191),
    supplierRoot: roots.supplierRoot,
    customerRoot: roots.customerRoot,
    supplierUsername: text(stored.supplierUsername, 191),
    supplierNo: text(stored.supplierNo, 64),
    supplierName: text(stored.supplierName, 255),
    customerUsername: text(stored.customerUsername, 191),
    customerNo: text(stored.customerNo, 64),
    customerName: text(stored.customerName, 255),
    initiator: text(stored.initiator, 16),
    source: text(stored.source, 16),
    reconResult: text(stored.reconResult, 32),
    recordJson: stableReconciliationJson(stored),
    deleted,
    expectedVersion: expectedVersion ?? existing?.updated_at,
    versionHint,
  };
}

function resolveLegacyRoots(
  sourceKey: string,
  record: any,
  lookup: PartyLookup,
): { supplierRoot: string; customerRoot: string } {
  let supplierRoot = '';
  let customerRoot = '';
  const supplierPrefix = 'recon_db_supplier_';
  const purchaserPrefix = 'recon_db_purchaser_';
  if (sourceKey.startsWith(supplierPrefix)) {
    supplierRoot = lookup.rootOfUsername(sourceKey.slice(supplierPrefix.length))
      || text(sourceKey.slice(supplierPrefix.length));
  } else if (sourceKey.startsWith(purchaserPrefix)) {
    customerRoot = lookup.rootOfUsername(sourceKey.slice(purchaserPrefix.length))
      || text(sourceKey.slice(purchaserPrefix.length));
  }
  if (!supplierRoot) {
    supplierRoot = lookup.resolve({
      username: record.supplierUsername,
      no: record.supplierNo,
      name: record.supplierName,
    });
  }
  if (!customerRoot) {
    customerRoot = lookup.resolve({
      username: record.customerUsername,
      no: record.customerNo,
      name: record.customerName,
    });
  }
  const initiator = text(record.initiator);
  if (!customerRoot && (initiator === 'supplier' || sourceKey.startsWith(supplierPrefix))) {
    customerRoot = lookup.resolve({ name: record.customerName || record.counterparty });
  }
  if (!supplierRoot && (initiator === 'purchaser' || sourceKey.startsWith(purchaserPrefix))) {
    supplierRoot = lookup.resolve({ name: record.supplierName || record.counterparty });
  }
  return { supplierRoot, customerRoot };
}

const migrationLocks = new Map<string, Promise<void>>();

async function migrateSourceKey(sourceKey: string, lookup?: PartyLookup): Promise<void> {
  const key = text(sourceKey);
  if (!key) return;
  const existingLock = migrationLocks.get(key);
  if (existingLock) return existingLock;
  const task = (async () => {
    const dataset = await store.getDataset(key).catch(() => undefined);
    if (!dataset) return;
    const sourceUpdatedAt = Number(dataset.updated_at) || 0;
    if (!sourceUpdatedAt) return;
    const migrated = await getReconciliationMigrationVersion(key);
    if (sourceUpdatedAt <= migrated) return;
    let rows: any[] = [];
    try {
      const parsed = JSON.parse(dataset.dataset_json || '[]');
      if (Array.isArray(parsed)) rows = parsed;
    } catch { return; }
    const partyLookup = lookup || await buildPartyLookup();
    const grouped = new Map<string, { seed: any; roots: { supplierRoot: string; customerRoot: string } }>();
    rows.forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const keyValue = normalizeKey(raw.key);
      if (!keyValue) return;
      const seed = { ...raw, key: keyValue };
      const roots = resolveLegacyRoots(key, seed, partyLookup);
      const prev = grouped.get(keyValue);
      if (!prev) {
        grouped.set(keyValue, { seed, roots });
        return;
      }
      grouped.set(keyValue, {
        seed: mergeReconciliationRecords(prev.seed, seed),
        roots: {
          supplierRoot: prev.roots.supplierRoot || roots.supplierRoot,
          customerRoot: prev.roots.customerRoot || roots.customerRoot,
        },
      });
    });
    const existingRows = await getReconciliationDocumentsByKeys(Array.from(grouped.keys()));
    const writes: ReconciliationDocumentWrite[] = [];
    grouped.forEach(({ seed, roots: resolvedRoots }, keyValue) => {
      let roots = resolvedRoots;
      const current = existingRows.get(keyValue);
      if (current) {
        if (current.updated_at > sourceUpdatedAt) return;
        roots = {
          supplierRoot: current.supplier_root || roots.supplierRoot,
          customerRoot: current.customer_root || roots.customerRoot,
        };
        const previous = parseJsonObject(current.record_json);
        const merged = mergeReconciliationRecords(previous || {}, seed);
        const write = documentWriteFromRecord(merged, roots, current, current.updated_at, sourceUpdatedAt);
        if (write) writes.push(write);
        return;
      }
      const write = documentWriteFromRecord(seed, roots, undefined, 0, sourceUpdatedAt);
      if (write) writes.push(write);
    });
    if (writes.length > 0) {
      const result = await applyReconciliationWrites(writes);
      // 与记录级实时编辑发生并发冲突时保留迁移标记为未完成，下次首访/启动继续补迁；
      // blocked 表示目标已是新墓碑，按墓碑优先直接视为已收敛。
      if (result.conflicts.length > 0) return;
    }
    await setReconciliationMigrationVersion(key, sourceUpdatedAt);
  })().finally(() => {
    if (migrationLocks.get(key) === task) migrationLocks.delete(key);
  });
  migrationLocks.set(key, task);
  return task;
}

export async function migrateLegacyReconciliationForRoot(root: string): Promise<void> {
  const cleanRoot = text(root);
  if (!cleanRoot) return;
  // 必须串行：同一个 rec_key 往往同时存在于供方库、采方库和旧全局键，并发迁移会互相覆盖。
  for (const sourceKey of [`recon_db_supplier_${cleanRoot}`, `recon_db_purchaser_${cleanRoot}`, 'recon_records']) {
    try {
      await migrateSourceKey(sourceKey);
    } catch { /* 单个旧键失败不影响页面读新表 */ }
  }
  // 同一记录的供采双方副本可能分属两个账号库；首访时把其余旧库也补迁一次，
  // 才能把对方账号/编号等互补字段合并进来。迁移有版本标记，后续访问几乎零开销。
  if (Date.now() - lastAllMigrationAt > 30000) {
    await migrateAllLegacyReconciliationRecords().catch(() => 0);
  }
}

let allMigrationInFlight: Promise<number> | null = null;
let lastAllMigrationAt = 0;
export async function migrateAllLegacyReconciliationRecords(): Promise<number> {
  if (allMigrationInFlight) return allMigrationInFlight;
  const task = (async () => {
    const meta = await store.getAllMeta().catch(() => []);
    const keys = (meta || [])
      .map(row => String(row.dataset_key || ''))
      .filter(key => key === 'recon_records' || key.startsWith('recon_db_supplier_') || key.startsWith('recon_db_purchaser_'));
    let migrated = 0;
    for (const key of keys) {
      try {
        await migrateSourceKey(key);
        migrated += 1;
      } catch { /* 单个键失败下次启动重试 */ }
    }
    lastAllMigrationAt = Date.now();
    return migrated;
  })().finally(() => { allMigrationInFlight = null; });
  allMigrationInFlight = task;
  return task;
}

export async function listReconciliationRecordsForRole(
  root: string,
  role: ReconciliationRole,
  options: { since?: number; limit?: number; offset?: number } = {},
) {
  await migrateLegacyReconciliationForRoot(root);
  const result = await listReconciliationDocuments(root, role, options);
  const since = Math.max(0, Number(options.since) || 0);
  const list: any[] = [];
  const deletes: string[] = [];
  result.rows.forEach(row => {
    if (since > 0 && row.deleted === 1) {
      deletes.push(row.rec_key);
      return;
    }
    if (row.deleted === 1) return;
    const record = parseReconciliationDocumentRow(row);
    if (record) list.push(record);
  });
  return { list, deletes, updatedAt: result.updatedAt };
}

export async function getReconciliationRecordForActor(
  recKey: string,
  actorRoot: string,
): Promise<any | null> {
  const row = await getReconciliationDocument(recKey);
  if (!row || row.deleted === 1) return null;
  if (actorRoot !== row.supplier_root && actorRoot !== row.customer_root) return null;
  return parseReconciliationDocumentRow(row);
}

function canonicalizeActorWrite(
  actorRoot: string,
  role: ReconciliationRole,
  rawRecord: any,
  existing: ReconciliationDocumentRow | undefined,
  lookup: PartyLookup,
): { ok: true; write: ReconciliationDocumentWrite } | { ok: false; reason: string; conflict?: ReconciliationDocumentRow } {
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return { ok: false, reason: '对账记录格式不正确' };
  }
  const key = normalizeKey(rawRecord.key);
  if (!key) return { ok: false, reason: '缺少对账记录编号' };
  if (existing) {
    const isActor = actorRoot === existing.supplier_root || actorRoot === existing.customer_root;
    if (!isActor) return { ok: false, reason: '无权修改该对账记录' };
    const previous = parseJsonObject(existing.record_json) || {};
    const previousStatus = workflowStatusOfRecord(previous);
    if (previousStatus !== 'open') {
      return {
        ok: false,
        reason: previousStatus === 'withdrawn'
          ? '该对账已经撤回，不能重新写活'
          : '该对账已经完成，普通编辑不能覆盖；如需反悔请使用管理员撤销完成流程',
      };
    }
  }
  if (isLegacyClientWorkflowTombstone(rawRecord)) {
    return { ok: false, reason: '旧版完成/撤回写法已停用，请刷新页面后使用服务器对账动作' };
  }
  const record = { ...rawRecord, key };
  const resolvedSupplier = lookup.resolve({
    username: record.supplierUsername,
    no: record.supplierNo,
    name: record.supplierName,
  });
  const resolvedCustomer = lookup.resolve({
    username: record.customerUsername,
    no: record.customerNo,
    name: record.customerName,
  });
  let supplierRoot = existing?.supplier_root || resolvedSupplier || '';
  let customerRoot = existing?.customer_root || resolvedCustomer || '';
  if (!customerRoot && role === 'supplier') {
    customerRoot = lookup.resolve({ name: record.customerName || (record.initiator === 'supplier' ? record.counterparty : '') });
  }
  if (!supplierRoot && role === 'purchaser') {
    supplierRoot = lookup.resolve({ name: record.supplierName || (record.initiator === 'purchaser' ? record.counterparty : '') });
  }
  if (!existing) {
    const actorAlreadyResolved = supplierRoot === actorRoot || customerRoot === actorRoot;
    if (!actorAlreadyResolved) {
      if (role === 'supplier' && !supplierRoot) supplierRoot = actorRoot;
      if (role === 'purchaser' && !customerRoot) customerRoot = actorRoot;
    }
    if (supplierRoot !== actorRoot && customerRoot !== actorRoot) {
      return { ok: false, reason: '对账记录缺少当前租户凭证' };
    }
  }
  if (existing) {
    // 双方主体是记录授权锚点，客户端不能通过改账号/名称把记录挪给另一租户。
    supplierRoot = existing.supplier_root || supplierRoot;
    customerRoot = existing.customer_root || customerRoot;
  }
  const write = documentWriteFromRecord(record, { supplierRoot, customerRoot }, existing, undefined);
  if (!write) return { ok: false, reason: '对账记录编号不合法' };
  return { ok: true, write };
}

function conflictPayload(row?: ReconciliationDocumentRow): any {
  if (!row) return null;
  const record = parseReconciliationDocumentRow(row);
  return record ? { ...record, _rowVersion: row.updated_at } : null;
}

export async function saveReconciliationRecordForActor(
  actorRoot: string,
  role: ReconciliationRole,
  rawRecord: any,
  expectedVersion?: number,
): Promise<{ ok: true; record: any; updatedAt: number; targets: string[] } | { ok: false; status: number; message: string; current?: any }> {
  const lookup = await buildPartyLookup();
  const key = normalizeKey(rawRecord?.key);
  if (!key) return { ok: false, status: 400, message: '缺少对账记录编号' };
  const existing = await getReconciliationDocument(key);
  const prepared = canonicalizeActorWrite(actorRoot, role, rawRecord, existing, lookup);
  if (!prepared.ok) {
    return {
      ok: false,
      status: prepared.conflict ? 409 : 403,
      message: prepared.reason,
      current: conflictPayload(prepared.conflict),
    };
  }
  prepared.write.expectedVersion = Number.isFinite(Number(expectedVersion))
    ? Number(expectedVersion)
    : existing?.updated_at;
  const result = await applyReconciliationWrites([prepared.write]);
  if (result.conflicts.length > 0) {
    const current = result.conflicts[0].current;
    return { ok: false, status: 409, message: '该对账记录已被其他设备修改，请刷新后重试', current: conflictPayload(current) };
  }
  if (result.blocked.length > 0) {
    return { ok: false, status: 409, message: '该对账记录已完成，不能重新写活', current: conflictPayload(result.blocked[0].current) };
  }
  const row = result.applied[0];
  if (!row) return { ok: false, status: 500, message: '对账记录保存失败' };
  const record = parseReconciliationDocumentRow(row);
  return {
    ok: true,
    record: { ...(record || rawRecord), key, _rowVersion: row.updated_at },
    updatedAt: row.updated_at,
    targets: reconciliationRecordTargets(row),
  };
}

const initiateLocks = new Map<string, Promise<void>>();

/**
 * 同一供应商账号、同一账单行的“查重 + 新建”串行化。
 * 仅靠先查后插在并发请求下存在竞态，两个标签页可能各自创建一条在途对账。
 */
async function withInitiateLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const previous = initiateLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  initiateLocks.set(lockKey, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (initiateLocks.get(lockKey) === tail) initiateLocks.delete(lockKey);
  }
}

/** 发起对账：同一账单行幂等；只有服务器确认新建成功才返回 created=true。 */
export async function initiateReconciliationForActor(
  actorRoot: string,
  rawRecord: any,
): Promise<
  | { ok: true; created: boolean; key: string; record: any; updatedAt: number; targets: string[] }
  | { ok: false; status: number; message: string; current?: any }
> {
  const orderNo = text(rawRecord?.orderNo, 191);
  if (!orderNo) return { ok: false, status: 400, message: '对账记录缺少账单行编号 orderNo' };
  const lockKey = `${actorRoot}\u0001${orderNo}`;
  return withInitiateLock(lockKey, async () => {
    const current = await listReconciliationRecordsForRole(actorRoot, 'supplier', { limit: 20000 });
    const existing = current.list.find((row: any) => (
      row
      && workflowStatusOfRecord(row) === 'open'
      && String(row.source || '') === 'bill'
      && String(row.orderNo || '').trim() === orderNo
    ));
    if (existing) {
      return {
        ok: true,
        created: false,
        key: String(existing.key || ''),
        record: existing,
        updatedAt: Number(existing._rowVersion) || 0,
        targets: [actorRoot],
      };
    }
    const saved = await saveReconciliationRecordForActor(actorRoot, 'supplier', rawRecord);
    if (!saved.ok) return saved;
    return {
      ok: true,
      created: true,
      key: saved.record.key,
      record: saved.record,
      updatedAt: saved.updatedAt,
      targets: saved.targets,
    };
  });
}

export async function saveReconciliationBatchForActor(
  actorRoot: string,
  role: ReconciliationRole,
  upserts: Array<{ key?: string; record?: any; expectedVersion?: number }>,
  deletes: Array<{ key?: string; expectedVersion?: number }>,
): Promise<{
  applied: Array<{ key: string; record: any; updatedAt: number; targets: string[] }>;
  conflicts: Array<{ key: string; current: any; reason: string }>;
  rejected: Array<{ key: string; reason: string }>;
}> {
  const lookup = await buildPartyLookup();
  const cleanUpserts = Array.isArray(upserts) ? upserts.slice(0, 500) : [];
  const cleanDeletes = Array.isArray(deletes) ? deletes.slice(0, 500) : [];
  const allKeys = [
    ...cleanUpserts.map(item => normalizeKey(item?.record?.key || item?.key)),
    ...cleanDeletes.map(item => normalizeKey(item?.key)),
  ].filter(Boolean);
  const existingMap = await getReconciliationDocumentsByKeys(allKeys);
  const writes: ReconciliationDocumentWrite[] = [];
  const rejected: Array<{ key: string; reason: string }> = [];
  const preConflicts: Array<{ key: string; current: any; reason: string }> = [];

  for (const item of cleanUpserts) {
    const record = item?.record || item;
    const key = normalizeKey(record?.key || item?.key);
    if (!key) { rejected.push({ key: '', reason: '缺少对账记录编号' }); continue; }
    const existing = existingMap.get(key);
    const prepared = canonicalizeActorWrite(actorRoot, role, { ...record, key }, existing, lookup);
    if (!prepared.ok) {
      rejected.push({ key, reason: prepared.reason });
      continue;
    }
    const expected = item?.expectedVersion !== undefined ? Number(item.expectedVersion) : undefined;
    if (expected !== undefined && Number.isFinite(expected) && expected > 0 && existing && existing.updated_at !== expected) {
      const same = existing.record_json === prepared.write.recordJson
        && ((existing.deleted === 1) === prepared.write.deleted);
      if (!same) {
        preConflicts.push({ key, current: conflictPayload(existing), reason: '记录已被其他设备修改' });
        continue;
      }
    }
    prepared.write.expectedVersion = expected;
    writes.push(prepared.write);
  }
  for (const item of cleanDeletes) {
    const key = normalizeKey(item?.key);
    if (!key) continue;
    const existing = existingMap.get(key);
    if (!existing) continue;
    rejected.push({ key, reason: '对账记录不能通过批量删除改写，请使用“撤回对账”或管理员撤销完成流程' });
    continue;
  }

  const result = await applyReconciliationWrites(writes);
  const applied = result.applied
    .map(row => {
      const record = parseReconciliationDocumentRow(row);
      return record
        ? { key: row.rec_key, record, updatedAt: row.updated_at, targets: reconciliationRecordTargets(row) }
        : null;
    })
    .filter(Boolean) as Array<{ key: string; record: any; updatedAt: number; targets: string[] }>;
  const conflicts = [
    ...preConflicts,
    ...result.conflicts.map(item => ({
      key: item.recKey,
      current: conflictPayload(item.current),
      reason: '记录已被其他设备修改',
    })),
    ...result.blocked.map(item => ({
      key: item.recKey,
      current: conflictPayload(item.current),
      reason: '记录已完成，不能重新写活',
    })),
  ];
  return { applied, conflicts, rejected };
}

export function reconciliationRecordTargets(row: Pick<ReconciliationDocumentRow, 'supplier_root' | 'customer_root'>): string[] {
  return Array.from(new Set([row.supplier_root, row.customer_root].map(text).filter(Boolean)));
}

/** WebSocket 广播键：不匹配旧同步范围 recon_，避免客户端把它当成旧同步键再次整表拉取。 */
export function reconcileRecordTargetKey(recKey: string): string {
  return `reconciliation_record:${normalizeKey(recKey)}`;
}

export function reconciliationRecordFromWrite(write: ReconciliationDocumentWrite): any {
  return {
    ...parseJsonObject(write.recordJson),
    key: write.recKey,
  };
}

export function reconciliationConflictRecord(row: ReconciliationDocumentRow): any {
  return conflictPayload(row);
}

export function reconciliationRowRoleAllowed(row: Pick<ReconciliationDocumentRow, 'supplier_root' | 'customer_root'>, actorRoot: string): boolean {
  return actorRoot === row.supplier_root || actorRoot === row.customer_root;
}

export function reconciliationLookupHelpers() {
  return { buildPartyLookup };
}

export type { ReconciliationWriteConflict };
