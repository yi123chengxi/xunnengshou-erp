/**
 * 供应商改名后的关联数据修复。
 *
 * 归属永远优先按 supplierCode，其次供应商账号/公司编号；只有无编码历史数据
 * 且旧名称在供应商列表内唯一时，才允许按旧名称兜底。名称只作为业务展示快照。
 */
import { safeSetItem } from './storageQuota';
import { saveDataset, readFreshDataset } from './dataStore';
import { flushDatasetUploadAsync } from './serverSync';
import {
  refreshSupplierPaid,
  refreshSupplierPurchase,
  supplierSummaryKey,
} from './paySummary';

export interface SupplierRenameIdentity {
  code: string;
  username?: string;
  no?: string;
  oldName: string;
  newName: string;
  /** 改名之前，旧名称是否只对应这一家供应商（无编码历史行的兜底资格）。 */
  oldNameUnique: boolean;
}

export interface SupplierRenameRepairResult {
  billsUpdated: number;
  paymentsUpdated: number;
  paymentRequestsUpdated: number;
  summaryKeysMigrated: number;
}

export interface SupplierReferenceBackfillResult {
  billsUpdated: number;
  paymentsUpdated: number;
  paymentRequestsUpdated: number;
  names: string[];
}

interface DatasetSpec {
  prefix: string;
  nameField: string;
  codeField: string;
  usernameField: string;
  noField: string;
}

const BILL_SPEC: DatasetSpec = {
  prefix: 'purchaser_bills_',
  nameField: 'supplier',
  codeField: 'supplierCode',
  usernameField: 'supplierUsername',
  noField: 'supplierNo',
};

const PAYMENT_SPEC: DatasetSpec = {
  prefix: 'supplier_payments_',
  nameField: 'supplierName',
  codeField: 'supplierCode',
  usernameField: 'supplierUsername',
  noField: 'supplierNo',
};

const PAYMENT_REQUEST_SPEC: DatasetSpec = {
  prefix: 'payment_requests_',
  nameField: 'supplierName',
  codeField: 'supplierCode',
  usernameField: 'supplierUsername',
  noField: 'supplierNo',
};

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function normName(value: unknown): string {
  return text(value)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .normalize('NFKC')
    .trim();
}

function rowMatchesSupplier(row: any, spec: DatasetSpec, identity: SupplierRenameIdentity): boolean {
  if (!row || typeof row !== 'object') return false;
  const targetCode = text(identity.code).toUpperCase();
  const rowCode = text(row[spec.codeField]).toUpperCase();
  // 有编码时只认编码，绝不按同名名称改到另一家供应商。
  if (rowCode) return !!targetCode && rowCode === targetCode;

  const targetUser = text(identity.username);
  const rowUser = text(row[spec.usernameField]);
  if (targetUser && rowUser && rowUser !== targetUser) return false;
  if (targetUser && rowUser && rowUser === targetUser) return true;

  const targetNo = text(identity.no).toUpperCase();
  const rowNo = text(row[spec.noField]).toUpperCase();
  if (targetNo && rowNo && rowNo !== targetNo) return false;
  if (targetNo && rowNo && rowNo === targetNo) return true;

  // 无编码、无凭证的历史行，只有旧名在供应商目录中唯一时才允许兜底。
  return identity.oldNameUnique && normName(row[spec.nameField]) === normName(identity.oldName);
}

async function commitDataset(key: string, rows: any[]): Promise<void> {
  const json = JSON.stringify(rows);
  safeSetItem(key, json);
  saveDataset(key, json);
  await flushDatasetUploadAsync(key, json).catch(() => false);
}

async function repairDataset(owner: string, spec: DatasetSpec, identity: SupplierRenameIdentity): Promise<number> {
  const key = `${spec.prefix}${owner}`;
  let rows: any[] = [];
  try {
    const raw = await readFreshDataset(key);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    rows = parsed;
  } catch {
    return 0;
  }
  let changed = 0;
  const next = rows.map(row => {
    if (!rowMatchesSupplier(row, spec, identity)) return row;
    const patch: Record<string, unknown> = {};
    if (text(row[spec.nameField]) !== text(identity.newName)) patch[spec.nameField] = identity.newName;
    // 命中的历史行补稳定编码，下一次改名不再依赖名称兜底。
    if (!text(row[spec.codeField]) && text(identity.code)) patch[spec.codeField] = text(identity.code);
    if (!Object.keys(patch).length) return row;
    changed += 1;
    return { ...row, ...patch };
  });
  if (changed > 0) await commitDataset(key, next);
  return changed;
}

function migrateSummaryKey(owner: string, identity: SupplierRenameIdentity): number {
  const key = supplierSummaryKey(owner);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    const oldKey = text(identity.oldName);
    const newKey = text(identity.newName);
    if (!oldKey || !newKey || oldKey === newKey || !Object.prototype.hasOwnProperty.call(parsed, oldKey)) return 0;
    // 汇总快照只是派生缓存：旧键删除，随后由账单/台账按新名称重算。
    delete parsed[oldKey];
    const json = JSON.stringify(parsed);
    safeSetItem(key, json);
    saveDataset(key, json);
    return 1;
  } catch {
    return 0;
  }
}

/** 供应商改名后更新账单、付款、付款申请中的名称快照并补历史编码。 */
export async function renameSupplierReferences(owner: string, identity: SupplierRenameIdentity): Promise<SupplierRenameRepairResult> {
  const oldName = text(identity.oldName);
  const newName = text(identity.newName);
  const result: SupplierRenameRepairResult = {
    billsUpdated: 0,
    paymentsUpdated: 0,
    paymentRequestsUpdated: 0,
    summaryKeysMigrated: 0,
  };
  if (!owner || !oldName || !newName || oldName === newName) return result;
  result.billsUpdated = await repairDataset(owner, BILL_SPEC, identity);
  result.paymentsUpdated = await repairDataset(owner, PAYMENT_SPEC, identity);
  result.paymentRequestsUpdated = await repairDataset(owner, PAYMENT_REQUEST_SPEC, identity);
  result.summaryKeysMigrated = migrateSummaryKey(owner, identity);
  await refreshSupplierPurchase(owner, [newName]).catch(() => undefined);
  refreshSupplierPaid(owner, [newName]);
  return result;
}

function supplierOfRow(row: any, spec: DatasetSpec, suppliers: any[]): any | null {
  const rowCode = text(row?.[spec.codeField]).toUpperCase();
  if (rowCode) return suppliers.find(s => text(s?.supplierCode).toUpperCase() === rowCode) || null;
  const username = text(row?.[spec.usernameField]);
  if (username) {
    const hits = suppliers.filter(s => text(s?.supplierUsername) === username);
    return hits.length === 1 ? hits[0] : null;
  }
  const no = text(row?.[spec.noField]).toUpperCase();
  if (no) {
    const hits = suppliers.filter(s => text(s?.supplierNo).toUpperCase() === no);
    return hits.length === 1 ? hits[0] : null;
  }
  const name = normName(row?.[spec.nameField]);
  if (!name) return null;
  const hits = suppliers.filter(s => normName(s?.supplierName) === name);
  return hits.length === 1 ? hits[0] : null;
}

async function backfillDataset(owner: string, spec: DatasetSpec, suppliers: any[], names: Set<string>): Promise<number> {
  const key = `${spec.prefix}${owner}`;
  let rows: any[] = [];
  try {
    const raw = await readFreshDataset(key);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    rows = parsed;
  } catch {
    return 0;
  }
  let changed = 0;
  const next = rows.map(row => {
    const supplier = supplierOfRow(row, spec, suppliers);
    if (!supplier) return row;
    const patch: Record<string, unknown> = {};
    const currentName = text(supplier.supplierName);
    const code = text(supplier.supplierCode);
    if (currentName && text(row[spec.nameField]) !== currentName) patch[spec.nameField] = currentName;
    if (code && !text(row[spec.codeField])) patch[spec.codeField] = code;
    if (!Object.keys(patch).length) return row;
    changed += 1;
    if (currentName) names.add(currentName);
    return { ...row, ...patch };
  });
  if (changed > 0) await commitDataset(key, next);
  return changed;
}

/**
 * 页面加载时幂等修复：按当前 supplierCode 回填历史账单/台账中的名称快照和缺失编码。
 * 只在编码、账号、公司编号或当前唯一名称能确认时修复，歧义行保持原样。
 */
export async function repairSupplierReferenceSnapshots(owner: string): Promise<SupplierReferenceBackfillResult> {
  const result: SupplierReferenceBackfillResult = {
    billsUpdated: 0,
    paymentsUpdated: 0,
    paymentRequestsUpdated: 0,
    names: [],
  };
  if (!owner) return result;
  let suppliers: any[] = [];
  try {
    const raw = await readFreshDataset(`purchaser_suppliers_${owner}`);
    const parsed = raw ? JSON.parse(raw) : [];
    suppliers = Array.isArray(parsed) ? parsed.filter((s: any) => s && text(s.supplierCode)) : [];
  } catch {
    return result;
  }
  if (!suppliers.length) return result;
  const names = new Set<string>();
  result.billsUpdated = await backfillDataset(owner, BILL_SPEC, suppliers, names);
  result.paymentsUpdated = await backfillDataset(owner, PAYMENT_SPEC, suppliers, names);
  result.paymentRequestsUpdated = await backfillDataset(owner, PAYMENT_REQUEST_SPEC, suppliers, names);
  result.names = Array.from(names);
  for (const name of result.names) {
    await refreshSupplierPurchase(owner, [name]).catch(() => undefined);
    refreshSupplierPaid(owner, [name]);
  }
  return result;
}
