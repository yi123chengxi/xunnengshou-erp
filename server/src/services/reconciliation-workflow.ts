import crypto from 'crypto';
import {
  ensureBusinessRecordTables,
  listBusinessRecords,
  type BusinessRecordKind,
} from '../database/business-record-store';
import pool from '../database/init';
import sqliteDb from '../database/sqlite';
import { STORE_DRIVER, store } from '../database/store';
import {
  ensureReconciliationSchema,
  getReconciliationDocument,
  listReconciliationDocuments,
  listDeletedReconciliationDocuments,
  type ReconciliationDocumentRow,
} from '../database/reconciliation-store';
import {
  normalizeLockedBillRecord,
  recordKeyOf,
  reserveBusinessRecordVersion,
} from './business-records';

export type ReconciliationWorkflowAction =
  | 'confirm'
  | 'confirmSupplier'
  | 'entryBySupplier'
  | 'entryByPurchaser'
  | 'auto'
  | 'mismatch';

export type ReconciliationWorkflowStatus = 'open' | 'mismatch' | 'completed' | 'withdrawn';

export interface ReconciliationWorkflowResult {
  ok: true;
  record: any;
  workflowStatus: ReconciliationWorkflowStatus;
  supplierRoot: string;
  purchaserRoot: string;
  supplierBillKey: string;
  purchaserBillKey: string;
  targets: string[];
  updatedAt: number;
  billVersions: { supplier: number; purchaser: number };
}

export type ReconciliationWorkflowFailure = {
  ok: false;
  status: number;
  message: string;
  current?: any;
};

interface BusinessRowRaw {
  rec_key: string;
  record_json: string;
  updated_at: number;
  sort_order: number;
  deleted: number;
}

interface BillTargets {
  supplierBillKey: string;
  purchaserBillKey: string;
  supplierBillVoided?: boolean;
  purchaserBillVoided?: boolean;
}

interface WorkflowContext {
  actor: string;
  actorRoot: string;
  actorName: string;
  action: ReconciliationWorkflowAction | 'withdraw';
  nowMs: number;
  mismatchReason?: string;
  mode?: 'normal' | 'backfill';
}

const TERMINAL_BILL_STATUSES = new Set([
  '对账完成', '确认无误', '按采方入账', '按供方入账', '已对账',
]);
const HISTORY_WORKFLOW = new Set(['completed', 'withdrawn']);

function text(value: any, max = 500): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function errorWithStatus(message: string, status: number, current?: any): ReconciliationWorkflowFailure {
  return { ok: false, status, message, ...(current ? { current } : {}) };
}

function parseJson(raw: any): any | null {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw || 'null') : raw;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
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

function sameRecord(a: any, b: any): boolean {
  return JSON.stringify(stableValue(a || {})) === JSON.stringify(stableValue(b || {}));
}

function recordFromDocument(row: ReconciliationDocumentRow): any {
  const record = parseJson(row.record_json) || { key: row.rec_key };
  return { ...record, key: text(record.key, 191) || row.rec_key };
}

function mapDocumentRow(raw: any): ReconciliationDocumentRow {
  return {
    rec_key: text(raw?.rec_key, 191),
    doc_no: text(raw?.doc_no, 191),
    supplier_root: text(raw?.supplier_root, 191),
    customer_root: text(raw?.customer_root, 191),
    supplier_username: text(raw?.supplier_username, 191),
    supplier_no: text(raw?.supplier_no, 64),
    supplier_name: text(raw?.supplier_name, 255),
    customer_username: text(raw?.customer_username, 191),
    customer_no: text(raw?.customer_no, 64),
    customer_name: text(raw?.customer_name, 255),
    initiator: text(raw?.initiator, 16),
    source: text(raw?.source, 16),
    recon_result: text(raw?.recon_result, 32),
    record_json: String(raw?.record_json || '{}'),
    updated_at: Number(raw?.updated_at) || 0,
    deleted: Number(raw?.deleted) === 1 ? 1 : 0,
    deleted_at: Number(raw?.deleted_at) || 0,
  };
}

function mapBusinessRow(raw: any): BusinessRowRaw | undefined {
  if (!raw) return undefined;
  return {
    rec_key: text(raw.rec_key, 191),
    record_json: String(raw.record_json || '{}'),
    updated_at: Number(raw.updated_at) || 0,
    sort_order: Number(raw.sort_order) || 0,
    deleted: Number(raw.deleted) === 1 ? 1 : 0,
  };
}

export function reconciliationWorkflowStatus(record: any): ReconciliationWorkflowStatus {
  if (!record) return 'open';
  const explicit = text(record._workflowStatus, 32);
  if (explicit === 'completed' || explicit === 'withdrawn' || explicit === 'mismatch' || explicit === 'open') {
    return explicit;
  }
  if (record.delisted === true) return record.withdrawn === true ? 'withdrawn' : 'completed';
  return 'open';
}

export function isReconciliationHistoryRecord(record: any): boolean {
  return HISTORY_WORKFLOW.has(reconciliationWorkflowStatus(record));
}

export function isTerminalReconciliationRecord(record: any): boolean {
  return reconciliationWorkflowStatus(record) === 'completed';
}

/**
 * 某张账单是否已被服务器完成的对账记录锁定。
 * 供 /api/bizdata 写入兜底：旧浏览器即使带 _priceLock:null 回推待对账，
 * 也不能把服务器已完成记录对应的账单降级。
 */
export async function completedReconciliationProtectsBill(
  kind: BusinessRecordKind,
  owner: string,
  incoming: any,
): Promise<boolean> {
  if ((kind !== 'bills' && kind !== 'purchases') || !owner || !incoming) return false;
  const role = kind === 'bills' ? 'supplier' : 'purchaser';
  const billKey = text(incoming.key || incoming.id, 191);
  const docNo = text(incoming.outboundNo || incoming.docNo, 191);
  if (!billKey && !docNo) return false;
  try {
    const result = await listReconciliationDocuments(owner, role, { limit: 20000 });
    return result.rows.some(row => {
      if (row.deleted === 1) return false;
      const record = recordFromDocument(row);
      if (reconciliationWorkflowStatus(record) !== 'completed') return false;
      if (kind === 'bills') {
        return (!!billKey && text(record.orderNo, 191) === billKey)
          || (!!docNo && text(record.docNo, 191) === docNo);
      }
      return (!!billKey && text(record.matchedBillKey, 191) === billKey)
        || (!!docNo && text(record.docNo, 191) === docNo);
    });
  } catch {
    return false;
  }
}

function isLegacyCompletionRecord(record: any): boolean {
  if (!record || record.delisted !== true || record.withdrawn === true) return false;
  return text(record.supResult) !== ''
    || text(record.supDiff) !== ''
    || !!text(record.confirmedAt);
}

function chinaDateTime(ms: number): string {
  const d = new Date(ms + 8 * 60 * 60_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

function chinaDate(ms: number): string {
  return chinaDateTime(ms).slice(0, 10);
}

function appendBillLog(
  existing: any,
  action: string,
  operator: string,
  detail: string,
  nowMs: number,
): string {
  let logs: any[] = [];
  if (Array.isArray(existing)) logs = existing.slice();
  else if (typeof existing === 'string' && existing.trim()) {
    try {
      const parsed = JSON.parse(existing);
      if (Array.isArray(parsed)) logs = parsed;
    } catch { logs = []; }
  }
  logs.push({
    time: chinaDateTime(nowMs),
    action,
    operator: operator || '系统',
    detail: detail || '',
  });
  return JSON.stringify(logs);
}

function partyMatchesCustomer(record: any, bill: any): boolean {
  if (!record || !bill) return false;
  const rUser = text(record.customerUsername, 191);
  const rNo = text(record.customerNo, 64);
  const rName = text(record.customerName || (record.initiator === 'supplier' ? record.counterparty : ''), 255);
  if (!rUser && !rNo && !rName) return true;
  if (rUser && text(bill.customerUsername, 191) === rUser) return true;
  if (rNo && text(bill.customerNo, 64) === rNo) return true;
  if (rName && text(bill.customerName, 255) === rName) return true;
  return false;
}

function partyMatchesSupplier(record: any, bill: any): boolean {
  if (!record || !bill) return false;
  const rUser = text(record.supplierUsername, 191);
  const rNo = text(record.supplierNo, 64);
  const rName = text(record.supplierName || (record.initiator === 'purchaser' ? record.counterparty : ''), 255);
  if (!rUser && !rNo && !rName) return true;
  if (rUser && text(bill.supplierUsername, 191) === rUser) return true;
  if (rNo && text(bill.supplierNo, 64) === rNo) return true;
  if (rName && text(bill.supplier, 255) === rName) return true;
  return false;
}

function deterministicWorkflowBillKey(recordKey: string): string {
  return `bill-recon-${crypto.createHash('sha1').update(recordKey).digest('hex').slice(0, 24)}`;
}

export async function resolveWorkflowBillTargets(record: any, row: ReconciliationDocumentRow): Promise<BillTargets> {
  const supplierRows = await listBusinessRecords('bills', row.supplier_root, { limit: 20000 });
  const purchaseRows = await listBusinessRecords('purchases', row.customer_root, { limit: 20000 });
  const supplierBills = supplierRows.map(item => ({
    key: text(item.rec_key, 191),
    record: parseJson(item.record_json) || {},
  }));
  const purchaseBills = purchaseRows.map(item => ({
    key: text(item.rec_key, 191),
    record: parseJson(item.record_json) || {},
  }));

  const orderNo = text(record.orderNo, 191);
  const docNo = text(record.docNo, 191);
  let supplierBillKey = '';
  let supplierBillVoided = false;
  if (orderNo) {
    const exact = supplierBills.find(item => item.key === orderNo || text(item.record.id, 191) === orderNo);
    if (exact) {
      if (exact.record?.voided === true) supplierBillVoided = true;
      else supplierBillKey = exact.key;
    }
  }
  if (!supplierBillKey && !supplierBillVoided && docNo) {
    const hits = supplierBills.filter(item => (
      text(item.record.outboundNo, 191) === docNo
      && partyMatchesCustomer(record, item.record)
    ));
    const activeHits = hits.filter(item => item.record?.voided !== true);
    if (activeHits.length === 1) supplierBillKey = activeHits[0].key;
    else if (activeHits.length === 0 && hits.length === 1) supplierBillVoided = true;
  }

  let purchaserBillKey = '';
  let purchaserBillVoided = false;
  let purchaserDirectMatched = false;
  const matchedBillKey = text(record.matchedBillKey, 191);
  if (matchedBillKey) {
    const hit = purchaseBills.find(item => (
      item.key === matchedBillKey && partyMatchesSupplier(record, item.record)
    ));
    if (hit) {
      purchaserDirectMatched = true;
      if (hit.record?.voided === true) purchaserBillVoided = true;
      else purchaserBillKey = hit.key;
    }
  }
  if (!purchaserBillKey && !purchaserBillVoided && !purchaserDirectMatched && orderNo) {
    const hit = purchaseBills.find(item => item.key === orderNo && partyMatchesSupplier(record, item.record));
    if (hit) {
      purchaserDirectMatched = true;
      if (hit.record?.voided === true) purchaserBillVoided = true;
      else purchaserBillKey = hit.key;
    }
  }
  if (!purchaserBillKey && !purchaserBillVoided && !purchaserDirectMatched && docNo) {
    const hits = purchaseBills.filter(item => (
      text(item.record.outboundNo, 191) === docNo && partyMatchesSupplier(record, item.record)
    ));
    const activeHits = hits.filter(item => item.record?.voided !== true);
    if (activeHits.length === 1) purchaserBillKey = activeHits[0].key;
    else if (activeHits.length === 0 && hits.length === 1) purchaserBillVoided = true;
  }

  return {
    supplierBillKey: supplierBillKey || deterministicWorkflowBillKey(row.rec_key),
    purchaserBillKey: purchaserBillKey || deterministicWorkflowBillKey(row.rec_key),
    supplierBillVoided,
    purchaserBillVoided,
  };
}

async function actorDisplayName(actor: string): Promise<string> {
  try {
    const dataset = await store.getDataset('registeredUsers');
    const rows = dataset ? JSON.parse(dataset.dataset_json || '[]') : [];
    const hit = Array.isArray(rows)
      ? rows.find((row: any) => text(row?.username, 191) === text(actor, 191))
      : null;
    return text(
      hit?.contactPerson || hit?.legalPerson || hit?.displayName || hit?.name || actor,
      100,
    ) || actor;
  } catch {
    return actor;
  }
}

function roleOfActor(row: ReconciliationDocumentRow, actorRoot: string): 'supplier' | 'purchaser' | '' {
  if (actorRoot && actorRoot === row.supplier_root) return 'supplier';
  if (actorRoot && actorRoot === row.customer_root) return 'purchaser';
  return '';
}

function actionAllowedForRole(action: ReconciliationWorkflowAction | 'withdraw', role: string): boolean {
  if (!role) return false;
  if (action === 'withdraw' || action === 'auto') return true;
  if (action === 'confirm' || action === 'entryBySupplier' || action === 'mismatch') return role === 'purchaser';
  if (action === 'confirmSupplier' || action === 'entryByPurchaser') return role === 'supplier';
  return false;
}

function supplierItemsFromRecord(record: any): any[] {
  return (Array.isArray(record.details) ? record.details : [])
    .filter((detail: any) => (Number(detail?.ourQty) || 0) > 0 || (Number(detail?.ourPrice) || 0) > 0)
    .map((detail: any) => ({
      styleCode: text(detail.styleCode || String(detail.itemNo || '').split('-')[0], 100),
      productCode: text(detail.itemNo, 191),
      color: text(detail.color, 100),
      spec: text(detail.spec, 100),
      quantity: Number(detail.ourQty) || 0,
      unitPrice: Number(detail.ourPrice) || 0,
      amount: Number(detail.ourSubTotal) || (Number(detail.ourQty) || 0) * (Number(detail.ourPrice) || 0),
    }));
}

function purchaserItemsFromRecord(record: any): any[] {
  return (Array.isArray(record.details) ? record.details : [])
    .filter((detail: any) => (Number(detail?.theirQty) || 0) > 0 || (Number(detail?.theirPrice) || 0) > 0)
    .map((detail: any) => ({
      styleCode: text(detail.styleCode || String(detail.itemNo || '').split('-')[0], 100),
      productCode: text(detail.itemNo, 191),
      color: text(detail.color, 100),
      spec: text(detail.spec, 100),
      quantity: Number(detail.theirQty) || 0,
      price: Number(detail.theirPrice) || 0,
      unitPrice: Number(detail.theirPrice) || 0,
      amount: Number(detail.theirSubTotal) || (Number(detail.theirQty) || 0) * (Number(detail.theirPrice) || 0),
    }));
}

function completionCopy(
  record: any,
  action: ReconciliationWorkflowAction,
  role: 'supplier' | 'purchaser',
  actorName: string,
): {
  supplierStatus: string;
  supplierDiff: string;
  purchaserStatus: string;
  purchaserDiff: string;
  logAction: string;
} {
  if (action === 'entryBySupplier') {
    return {
      supplierStatus: '对账完成',
      supplierDiff: '按供方入账，采购商已确认',
      purchaserStatus: '按供方入账',
      purchaserDiff: '按供方入账',
      logAction: '按供方入账',
    };
  }
  if (action === 'entryByPurchaser') {
    return {
      supplierStatus: '按采方入账',
      supplierDiff: '本方未入账，按采方入账',
      purchaserStatus: '对账完成',
      purchaserDiff: '供应商按采方入账',
      logAction: '按采方入账',
    };
  }
  if (action === 'mismatch') {
    return {
      supplierStatus: '不相符',
      supplierDiff: text(record._lastMismatchReason || '账单不相符', 500),
      purchaserStatus: '不相符',
      purchaserDiff: text(record._lastMismatchReason || '账单不相符', 500),
      logAction: '账目不符',
    };
  }
  if (action === 'auto') {
    return {
      supplierStatus: '对账完成',
      supplierDiff: '自动核对（金额与明细完全一致）',
      purchaserStatus: '已对账',
      purchaserDiff: '自动核对（金额与明细完全一致）',
      logAction: '自动核对',
    };
  }
  // confirm / confirmSupplier
  return {
    supplierStatus: '对账完成',
    supplierDiff: '金额一致，双方对账完成',
    purchaserStatus: '已对账',
    purchaserDiff: '金额一致，双方对账完成',
    logAction: '确认对账',
  };
}

function buildSupplierBill(params: {
  existing?: BusinessRowRaw;
  key: string;
  record: any;
  row: ReconciliationDocumentRow;
  copy: ReturnType<typeof completionCopy>;
  action: ReconciliationWorkflowAction | 'withdraw';
  role: 'supplier' | 'purchaser';
  actorName: string;
  nowMs: number;
  createIfMissing: boolean;
  version: number;
}): { record: any; sortOrder: number } | null {
  const { existing, key, record, row, copy, action, role, actorName, nowMs, createIfMissing, version } = params;
  let current = existing && !existing.deleted ? parseJson(existing.record_json) : null;
  if (!current && !createIfMissing && action !== 'withdraw') return null;

  if (action === 'withdraw') {
    if (!current) return null;
    const currentStatus = text(current.reconResult, 64);
    if (TERMINAL_BILL_STATUSES.has(currentStatus)) return current;
    const next = {
      ...current,
      reconResult: '待对账',
      diffDesc: '',
      supplierReconPerson: '',
      purchaserReconPerson: '',
      confirmTime: '',
      _priceLock: null,
      _priceLockReleasedAt: nowMs,
      billLog: appendBillLog(current.billLog, '撤回对账', actorName, '供应商撤回对账，账单恢复为待对账', nowMs),
    };
    delete next._orderAmount;
    delete next._orderDiff;
    return {
      record: normalizeLockedBillRecord('bills', next),
      sortOrder: existing ? existing.sort_order : version,
    };
  }

  if (!current) {
    current = {
      key,
      id: text(record.orderNo, 191) || key,
      outboundNo: text(record.docNo, 191),
      date: chinaDate(nowMs),
      createdAt: chinaDateTime(nowMs),
      creator: actorName,
      recorder: actorName,
      customerName: text(record.customerName || record.counterparty, 255),
      customerUsername: text(row.customer_root || record.customerUsername, 191),
      customerNo: text(row.customer_no || record.customerNo, 64),
      items: supplierItemsFromRecord(record),
      paidAmount: 0,
      receivableAmount: Number(record.ourAmount) || 0,
      totalAmount: Number(record.ourAmount) || 0,
      _manual: true,
    };
  }

  let next = { ...current };
  if (action === 'entryByPurchaser') {
    const items = purchaserItemsFromRecord(record);
    const totalQty = items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    next = {
      ...next,
      items,
      totalQty,
      totalCount: totalQty,
      productDetail: items.map(item => `${item.productCode || item.styleCode || ''}×${item.quantity}`).join('，'),
      totalAmount: Number(record.theirAmount) || Number(next.totalAmount) || 0,
      receivableAmount: Number(record.theirAmount) || Number(next.receivableAmount) || 0,
      billSource: '按采方入账',
    };
  } else if (!Array.isArray(next.items) || next.items.length === 0) {
    // 仅新建/缺失明细时补入，已存在账单的明细不被普通确认覆盖。
    next.items = supplierItemsFromRecord(record);
    next.totalAmount = Number(record.ourAmount) || Number(next.totalAmount) || 0;
  }

  const supplierPerson = role === 'supplier'
    ? actorName
    : text(next.supplierReconPerson || record.supplierReconPerson, 100) || '';
  const purchaserPerson = role === 'purchaser'
    ? actorName
    : text(next.purchaserReconPerson || record.purchaserReconPerson, 100) || '';
  next = {
    ...next,
    reconResult: copy.supplierStatus,
    diffDesc: copy.supplierDiff,
    supplierReconPerson: supplierPerson,
    purchaserReconPerson: purchaserPerson,
    confirmTime: chinaDateTime(nowMs),
    billLog: appendBillLog(next.billLog, copy.logAction, actorName, copy.supplierDiff, nowMs),
  };
  delete next.lastReconWithdrawAt;
  delete next._priceLockReleasedAt;
  return {
    record: normalizeLockedBillRecord('bills', next),
    sortOrder: existing ? existing.sort_order : version,
  };
}

function buildPurchaserBill(params: {
  existing?: BusinessRowRaw;
  key: string;
  record: any;
  row: ReconciliationDocumentRow;
  copy: ReturnType<typeof completionCopy>;
  action: ReconciliationWorkflowAction | 'withdraw';
  role: 'supplier' | 'purchaser';
  actorName: string;
  nowMs: number;
  createIfMissing: boolean;
  version: number;
}): { record: any; sortOrder: number } | null {
  const { existing, key, record, row, copy, action, role, actorName, nowMs, createIfMissing, version } = params;
  let current = existing && !existing.deleted ? parseJson(existing.record_json) : null;
  // 订单发货等自动链路不得写入采购账单；仅采购商明确执行“按供方账单入账”时，
  // 允许按供方账单明细为采购商补建缺失的采购账单。
  if (!current && !createIfMissing && action !== 'withdraw') return null;

  if (action === 'withdraw') {
    if (!current) return null;
    const currentStatus = text(current.reconcileResult, 64);
    if (TERMINAL_BILL_STATUSES.has(currentStatus)) return current;
    const next = {
      ...current,
      reconcileResult: '',
      diffNote: '',
      auxDocNo: '',
      purchaserReconciler: '',
      supplierReconciler: '',
      _priceLock: null,
      _priceLockReleasedAt: nowMs,
      billLog: appendBillLog(current.billLog, '撤回对账', actorName, '供应商撤回对账，采购账单状态已还原', nowMs),
    };
    return {
      record: normalizeLockedBillRecord('purchases', next),
      sortOrder: existing ? existing.sort_order : version,
    };
  }

  if (!current) {
    current = {
      key,
      outboundNo: text(record.docNo, 191),
      prefix: '',
      supplier: text(record.supplierName || record.counterparty, 255),
      supplierUsername: text(row.supplier_root || record.supplierUsername, 191),
      date: chinaDate(nowMs),
      createdAt: chinaDateTime(nowMs),
      creator: actorName,
      recorder: actorName,
      items: supplierItemsFromRecord(record),
      images: [],
      purchaserImages: [],
      supplierImages: [],
      totalAmount: Number(record.ourAmount) || 0,
      reconcileResult: '',
    };
  }

  let next = { ...current };
  if (action === 'entryBySupplier') {
    const items = supplierItemsFromRecord(record);
    const totalQty = items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    next = {
      ...next,
      items,
      totalQty,
      totalAmount: Number(record.ourAmount) || Number(next.totalAmount) || 0,
      reconcileResult: copy.purchaserStatus,
      diffNote: copy.purchaserDiff,
      billSource: '按供方入账',
      _priceLock: null,
    };
  } else {
    next = {
      ...next,
      reconcileResult: copy.purchaserStatus,
      diffNote: copy.purchaserDiff,
    };
  }

  const supplierPerson = role === 'supplier'
    ? actorName
    : text(next.supplierReconciler || record.supplierReconPerson, 100) || '';
  const purchaserPerson = role === 'purchaser'
    ? actorName
    : text(next.purchaserReconciler || record.purchaserReconPerson, 100) || '';
  next = {
    ...next,
    supplierReconciler: supplierPerson,
    purchaserReconciler: purchaserPerson,
    billLog: appendBillLog(next.billLog, copy.logAction, actorName, copy.purchaserDiff, nowMs),
  };
  delete next._priceLockReleasedAt;
  return {
    record: normalizeLockedBillRecord('purchases', next),
    sortOrder: existing ? existing.sort_order : version,
  };
}

function buildCompletedRecord(
  currentRecord: any,
  action: ReconciliationWorkflowAction,
  role: 'supplier' | 'purchaser',
  actorName: string,
  nowMs: number,
  mismatchReason?: string,
): any {
  const copy = completionCopy({
    ...currentRecord,
    _lastMismatchReason: mismatchReason || currentRecord._lastMismatchReason,
  }, action, role, actorName);
  const nowText = chinaDateTime(nowMs);
  const today = chinaDate(nowMs);
  const status: ReconciliationWorkflowStatus = action === 'mismatch' ? 'mismatch' : 'completed';
  return {
    ...currentRecord,
    _workflowStatus: status,
    _completionAction: action,
    _completedAt: status === 'completed' ? nowMs : 0,
    _completedBy: status === 'completed' ? actorName : '',
    _completedAtText: status === 'completed' ? nowText : '',
    ...(action === 'mismatch' ? { _lastMismatchReason: text(mismatchReason || '账单不相符', 500) } : {}),
    delisted: false,
    theirEntryDate: !currentRecord.theirEntryDate || currentRecord.theirEntryDate === '-'
      ? today : currentRecord.theirEntryDate,
    ourEntryDate: !currentRecord.ourEntryDate || currentRecord.ourEntryDate === '-'
      ? today : currentRecord.ourEntryDate,
    confirmedBy: actorName || currentRecord.confirmedBy || '',
    confirmedAt: nowText,
    supResult: copy.supplierStatus,
    supDiff: copy.supplierDiff,
    purResult: copy.purchaserStatus,
    purDiff: copy.purchaserDiff,
    supPerson: role === 'supplier'
      ? actorName
      : text(currentRecord.supplierReconPerson || currentRecord.supPerson, 100),
    purPerson: role === 'purchaser'
      ? actorName
      : text(currentRecord.purchaserReconPerson || currentRecord.purPerson, 100),
  };
}

function buildWithdrawnRecord(currentRecord: any, actorName: string, nowMs: number): any {
  return {
    ...currentRecord,
    _workflowStatus: 'withdrawn',
    _withdrawnAt: nowMs,
    _withdrawnBy: actorName,
    _withdrawnAtText: chinaDateTime(nowMs),
    withdrawn: true,
    delisted: false,
    supResult: '',
    supDiff: '',
    purResult: '',
    purDiff: '',
    confirmedBy: '',
    confirmedAt: '',
  };
}

async function readActorName(actor: string): Promise<string> {
  return actorDisplayName(actor);
}

async function validateAndPrepare(
  row: ReconciliationDocumentRow,
  targets: BillTargets,
  context: WorkflowContext,
): Promise<{ ok: true; plan: any } | ReconciliationWorkflowFailure> {
  return validatePreparedSync(row, targets, context);
}

export async function applyReconciliationWorkflowAction(input: {
  key: string;
  actor: string;
  actorRoot: string;
  action: ReconciliationWorkflowAction;
  mismatchReason?: string;
  operatorName?: string;
  nowMs?: number;
}): Promise<ReconciliationWorkflowResult | ReconciliationWorkflowFailure> {
  await ensureReconciliationSchema();
  await ensureBusinessRecordTables();
  const row = await getReconciliationDocument(input.key);
  if (!row) return errorWithStatus('对账记录不存在', 404);
  const initial = recordFromDocument(row);
  const role = roleOfActor(row, input.actorRoot);
  if (!role) return errorWithStatus('无权操作该对账记录', 403, { ...initial, _rowVersion: row.updated_at });
  if (!actionAllowedForRole(input.action, role)) {
    return errorWithStatus('当前账号角色不能执行该对账动作', 403, { ...initial, _rowVersion: row.updated_at });
  }
  const initialStatus = reconciliationWorkflowStatus(initial);
  if (initialStatus === 'completed' && text(initial._completionAction, 32) === input.action) {
    const targets = await resolveWorkflowBillTargets(initial, row);
    return {
      ok: true,
      record: { ...initial, _rowVersion: row.updated_at },
      workflowStatus: 'completed',
      supplierRoot: row.supplier_root,
      purchaserRoot: row.customer_root,
      supplierBillKey: targets.supplierBillKey,
      purchaserBillKey: targets.purchaserBillKey,
      targets: [row.supplier_root, row.customer_root].filter(Boolean),
      updatedAt: row.updated_at,
      billVersions: { supplier: 0, purchaser: 0 },
    };
  }
  if (initialStatus === 'completed' || initialStatus === 'withdrawn' || row.deleted === 1) {
    return errorWithStatus('该对账已结束，不能重复提交或修改', 409, {
      ...initial,
      _rowVersion: row.updated_at,
    });
  }

  if (!row.supplier_root || !row.customer_root) {
    return errorWithStatus('对账双方租户尚未完整识别，不能完成跨租户账单联动', 409, {
      ...initial,
      _rowVersion: row.updated_at,
    });
  }
  const targets = await resolveWorkflowBillTargets(initial, row);
  if (targets.supplierBillVoided || targets.purchaserBillVoided) {
    return errorWithStatus('账单已作废，不能参与对账或入账', 409, {
      ...initial,
      _rowVersion: row.updated_at,
    });
  }
  const operatorName = text(input.operatorName || await readActorName(input.actor), 100) || input.actor;
  const nowMs = Number(input.nowMs) || Date.now();
  const supplierVersion = await reserveBusinessRecordVersion('bills', row.supplier_root, 2, nowMs);
  const purchaserVersion = await reserveBusinessRecordVersion('purchases', row.customer_root, 2, nowMs);

  return executeWorkflowTransaction({
    key: input.key,
    targets,
    context: {
      actor: input.actor,
      actorRoot: input.actorRoot,
      actorName: operatorName,
      action: input.action,
      nowMs,
      mismatchReason: input.mismatchReason,
      mode: 'normal',
    },
    supplierVersion,
    purchaserVersion,
  });
}

export async function withdrawReconciliationWorkflow(input: {
  key?: string;
  orderNo?: string;
  docNo?: string;
  actor: string;
  actorRoot: string;
  operatorName?: string;
  nowMs?: number;
}): Promise<ReconciliationWorkflowResult | ReconciliationWorkflowFailure> {
  await ensureReconciliationSchema();
  const key = text(input.key, 191);
  let row = key ? await getReconciliationDocument(key) : undefined;
  if (!row && (input.orderNo || input.docNo)) {
    const lists = await Promise.all([
      listReconciliationDocuments(input.actorRoot, 'supplier', { limit: 20000 }),
      listReconciliationDocuments(input.actorRoot, 'purchaser', { limit: 20000 }),
    ]);
    const seen = new Set<string>();
    const all = lists.flatMap(list => list.rows).filter(item => {
      if (seen.has(item.rec_key)) return false;
      seen.add(item.rec_key);
      return true;
    });
    const candidates = all.filter(item => {
      const record = recordFromDocument(item);
      return (!!input.orderNo && text(record.orderNo, 191) === text(input.orderNo, 191))
        || (!!input.docNo && text(record.docNo, 191) === text(input.docNo, 191));
    });
    if (candidates.length > 1) {
      const active = candidates.filter(item => !isReconciliationHistoryRecord(recordFromDocument(item)));
      if (active.length === 1) row = active[0];
      else if (candidates.length > 1) {
        return errorWithStatus('该单据存在多条对账记录，请刷新后在账单行重新撤回', 409);
      }
    } else if (candidates.length === 1) {
      row = candidates[0];
    }
  }
  if (!row) return errorWithStatus('未找到对应的有效对账记录，可能已经完成或撤回', 409);
  if (row.deleted === 1) {
    const record = recordFromDocument(row);
    if (isLegacyCompletionRecord(record)) {
      return errorWithStatus('对方已经完成对账或入账，普通撤回已关闭', 409, { ...record, _rowVersion: row.updated_at });
    }
    return errorWithStatus('该对账已经撤回', 409, { ...record, _rowVersion: row.updated_at });
  }
  return withdrawReconciliationWorkflowByKey({
    key: row.rec_key,
    actor: input.actor,
    actorRoot: input.actorRoot,
    operatorName: input.operatorName,
    nowMs: input.nowMs,
  });
}

async function withdrawReconciliationWorkflowByKey(input: {
  key: string;
  actor: string;
  actorRoot: string;
  operatorName?: string;
  nowMs?: number;
}): Promise<ReconciliationWorkflowResult | ReconciliationWorkflowFailure> {
  await ensureBusinessRecordTables();
  const row = await getReconciliationDocument(input.key);
  if (!row) return errorWithStatus('对账记录不存在', 404);
  const record = recordFromDocument(row);
  if (!row.supplier_root || !row.customer_root) {
    return errorWithStatus('对账双方租户尚未完整识别，不能撤回双方账单联动', 409, {
      ...record,
      _rowVersion: row.updated_at,
    });
  }
  const targets = await resolveWorkflowBillTargets(record, row);
  const operatorName = text(input.operatorName || await readActorName(input.actor), 100) || input.actor;
  const nowMs = Number(input.nowMs) || Date.now();
  const supplierVersion = await reserveBusinessRecordVersion('bills', row.supplier_root, 2, nowMs);
  const purchaserVersion = await reserveBusinessRecordVersion('purchases', row.customer_root, 2, nowMs);
  return executeWorkflowTransaction({
    key: input.key,
    targets,
    context: {
      actor: input.actor,
      actorRoot: input.actorRoot,
      actorName: operatorName,
      action: 'withdraw',
      nowMs,
      mode: 'normal',
    },
    supplierVersion,
    purchaserVersion,
  });
}

interface TransactionInput {
  key: string;
  targets: BillTargets;
  context: WorkflowContext;
  supplierVersion: number;
  purchaserVersion: number;
}

function buildTransactionResult(
  input: TransactionInput,
  row: ReconciliationDocumentRow,
  validation: { idempotent?: boolean; record?: any; status?: ReconciliationWorkflowStatus; role?: 'supplier' | 'purchaser' },
  supplierExisting: BusinessRowRaw | undefined,
  purchaserExisting: BusinessRowRaw | undefined,
): {
  result?: ReconciliationWorkflowResult | ReconciliationWorkflowFailure;
  reconciliationRecord?: any;
  reconciliationVersion?: number;
  supplierBill?: { key: string; owner: string; record: any; sortOrder: number; version: number };
  purchaserBill?: { key: string; owner: string; record: any; sortOrder: number; version: number };
} {
  const { targets, context } = input;
  const supplierCurrent = supplierExisting && !supplierExisting.deleted
    ? parseJson(supplierExisting.record_json)
    : null;
  const purchaserCurrent = purchaserExisting && !purchaserExisting.deleted
    ? parseJson(purchaserExisting.record_json)
    : null;
  if (
    context.action !== 'withdraw'
    && (supplierCurrent?.voided === true || purchaserCurrent?.voided === true)
  ) {
    return { result: errorWithStatus('账单已作废，不能参与对账或入账', 409, validation.record) };
  }
  if (validation.idempotent) {
    return {
      result: {
        ok: true,
        record: { ...validation.record, _rowVersion: row.updated_at },
        workflowStatus: 'completed',
        supplierRoot: row.supplier_root,
        purchaserRoot: row.customer_root,
        supplierBillKey: targets.supplierBillKey,
        purchaserBillKey: targets.purchaserBillKey,
        targets: [row.supplier_root, row.customer_root].filter(Boolean),
        updatedAt: row.updated_at,
        billVersions: { supplier: 0, purchaser: 0 },
      },
    };
  }

  const role = validation.role!;
  const currentRecord = validation.record!;
  const action = context.action;
  let reconciliationRecord: any;
  if (action === 'withdraw') {
    if (context.actorRoot !== row.supplier_root && context.actorRoot !== row.customer_root) {
      return { result: errorWithStatus('无权撤回该对账', 403, currentRecord) };
    }
    const supplierTerminal = text(parseJson(supplierExisting?.record_json)?.reconResult, 64);
    const purchaserTerminal = text(parseJson(purchaserExisting?.record_json)?.reconcileResult, 64);
    if (TERMINAL_BILL_STATUSES.has(supplierTerminal) || TERMINAL_BILL_STATUSES.has(purchaserTerminal)) {
      return {
        result: errorWithStatus(
          '至少一方账单已经进入对账完成/入账终态，不能普通撤回；请刷新后走管理员撤销完成流程',
          409,
          currentRecord,
        ),
      };
    }
    reconciliationRecord = buildWithdrawnRecord(currentRecord, context.actorName, context.nowMs);
  } else {
    reconciliationRecord = buildCompletedRecord(
      currentRecord,
      action,
      role,
      context.actorName,
      context.nowMs,
      context.mismatchReason,
    );
  }

  const copy = action === 'withdraw'
    ? {
      supplierStatus: '', supplierDiff: '', purchaserStatus: '', purchaserDiff: '', logAction: '撤回对账',
    }
    : completionCopy(reconciliationRecord, action, role, context.actorName);

  const createSupplier = action === 'entryByPurchaser' || action === 'withdraw';
  const createPurchaser = action === 'entryBySupplier' || action === 'withdraw';
  const supplierBuilt = buildSupplierBill({
    existing: supplierExisting,
    key: targets.supplierBillKey,
    record: reconciliationRecord,
    row,
    copy,
    action,
    role,
    actorName: context.actorName,
    nowMs: context.nowMs,
    createIfMissing: createSupplier,
    version: input.supplierVersion,
  });
  const purchaserBuilt = buildPurchaserBill({
    existing: purchaserExisting,
    key: targets.purchaserBillKey,
    record: reconciliationRecord,
    row,
    copy,
    action,
    role,
    actorName: context.actorName,
    nowMs: context.nowMs,
    createIfMissing: createPurchaser,
    version: input.purchaserVersion,
  });

  if (action !== 'withdraw' && action !== 'mismatch' && action !== 'entryByPurchaser' && action !== 'entryBySupplier') {
    if (!supplierBuilt) {
      return { result: errorWithStatus('未找到对应的供应商账单明细，无法完成联动', 409, currentRecord) };
    }
    if (!purchaserBuilt) {
      return { result: errorWithStatus('未找到对应的采购账单，无法完成联动', 409, currentRecord) };
    }
  }

  return {
    reconciliationRecord,
    supplierBill: supplierBuilt ? {
      key: targets.supplierBillKey,
      owner: row.supplier_root,
      record: supplierBuilt.record,
      sortOrder: supplierBuilt.sortOrder,
      version: input.supplierVersion,
    } : undefined,
    purchaserBill: purchaserBuilt ? {
      key: targets.purchaserBillKey,
      owner: row.customer_root,
      record: purchaserBuilt.record,
      sortOrder: purchaserBuilt.sortOrder,
      version: input.purchaserVersion,
    } : undefined,
  };
}

async function executeWorkflowTransaction(input: TransactionInput): Promise<ReconciliationWorkflowResult | ReconciliationWorkflowFailure> {
  if (STORE_DRIVER === 'mysql') {
    await ensureReconciliationSchema();
    await ensureBusinessRecordTables();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [docRows] = await conn.execute(
        'SELECT * FROM reconciliation_documents WHERE rec_key = ? FOR UPDATE',
        [input.key],
      );
      const rawDoc = (docRows as any[])[0];
      if (!rawDoc) {
        await conn.rollback();
        return errorWithStatus('对账记录不存在', 404);
      }
      const row = mapDocumentRow(rawDoc);
      const validation = await validateAndPrepare(row, input.targets, input.context);
      if (!validation.ok) {
        await conn.rollback();
        return validation;
      }
      let supplierExisting: BusinessRowRaw | undefined;
      let purchaserExisting: BusinessRowRaw | undefined;
      if (input.targets.supplierBillKey) {
        const [rows] = await conn.execute(
          'SELECT rec_key, record_json, updated_at, sort_order, deleted FROM bill_records WHERE owner = ? AND rec_key = ? FOR UPDATE',
          [row.supplier_root, input.targets.supplierBillKey],
        );
        supplierExisting = mapBusinessRow((rows as any[])[0]);
      }
      if (input.targets.purchaserBillKey) {
        const [rows] = await conn.execute(
          'SELECT rec_key, record_json, updated_at, sort_order, deleted FROM purchase_bill_records WHERE owner = ? AND rec_key = ? FOR UPDATE',
          [row.customer_root, input.targets.purchaserBillKey],
        );
        purchaserExisting = mapBusinessRow((rows as any[])[0]);
      }
      const plan = buildTransactionResult(input, row, validation.plan, supplierExisting, purchaserExisting);
      if (plan.result) {
        await conn.rollback();
        return plan.result;
      }
      const [maxRows] = await conn.execute('SELECT MAX(updated_at) AS ts FROM reconciliation_documents');
      const recVersion = Math.max(
        Date.now(),
        row.updated_at + 1,
        Number((maxRows as any[])[0]?.ts) || 0,
      ) + 1;
      const recordJson = JSON.stringify(plan.reconciliationRecord, (key, value) => key === '_rowVersion' ? undefined : value);
      await conn.execute(
        `UPDATE reconciliation_documents
         SET recon_result = ?, record_json = ?, updated_at = ?, deleted = 0, deleted_at = 0
         WHERE rec_key = ?`,
        [text(plan.reconciliationRecord.reconResult, 32), recordJson, recVersion, input.key],
      );
      if (plan.supplierBill) {
        await conn.execute(
          `INSERT INTO bill_records (owner, rec_key, record_json, updated_at, sort_order, deleted)
           VALUES (?, ?, ?, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             record_json = VALUES(record_json), updated_at = VALUES(updated_at),
             sort_order = VALUES(sort_order), deleted = 0`,
          [
            plan.supplierBill.owner, plan.supplierBill.key, JSON.stringify(plan.supplierBill.record),
            plan.supplierBill.version, plan.supplierBill.sortOrder,
          ],
        );
      }
      if (plan.purchaserBill) {
        await conn.execute(
          `INSERT INTO purchase_bill_records (owner, rec_key, record_json, updated_at, sort_order, deleted)
           VALUES (?, ?, ?, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             record_json = VALUES(record_json), updated_at = VALUES(updated_at),
             sort_order = VALUES(sort_order), deleted = 0`,
          [
            plan.purchaserBill.owner, plan.purchaserBill.key, JSON.stringify(plan.purchaserBill.record),
            plan.purchaserBill.version, plan.purchaserBill.sortOrder,
          ],
        );
      }
      await conn.commit();
      return workflowSuccess(row, plan, recVersion, input);
    } catch (err) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw err;
    } finally {
      conn.release();
    }
  }

  const runSqlite = sqliteDb.transaction(() => {
    const rawDoc = sqliteDb.prepare('SELECT * FROM reconciliation_documents WHERE rec_key = ?').get(input.key) as any;
    if (!rawDoc) return errorWithStatus('对账记录不存在', 404);
    const row = mapDocumentRow(rawDoc);
    let validation: any;
    // validateAndPrepare 实际不执行异步 I/O；SQLite 事务回调必须保持同步，因此预先在下方复用其同步核心。
    validation = validatePreparedSync(row, input.targets, input.context);
    if (!validation.ok) return validation;
    const supplierExisting = input.targets.supplierBillKey
      ? mapBusinessRow(sqliteDb.prepare(
        'SELECT rec_key, record_json, updated_at, sort_order, deleted FROM bill_records WHERE owner = ? AND rec_key = ?',
      ).get(row.supplier_root, input.targets.supplierBillKey))
      : undefined;
    const purchaserExisting = input.targets.purchaserBillKey
      ? mapBusinessRow(sqliteDb.prepare(
        'SELECT rec_key, record_json, updated_at, sort_order, deleted FROM purchase_bill_records WHERE owner = ? AND rec_key = ?',
      ).get(row.customer_root, input.targets.purchaserBillKey))
      : undefined;
    const plan = buildTransactionResult(input, row, validation.plan, supplierExisting, purchaserExisting);
    if (plan.result) return plan.result;
    const maxRaw = sqliteDb.prepare('SELECT MAX(updated_at) AS ts FROM reconciliation_documents').get() as any;
    const recVersion = Math.max(Date.now(), row.updated_at + 1, Number(maxRaw?.ts) || 0) + 1;
    const recordJson = JSON.stringify(plan.reconciliationRecord, (key, value) => key === '_rowVersion' ? undefined : value);
    sqliteDb.prepare(
      `UPDATE reconciliation_documents
       SET recon_result = ?, record_json = ?, updated_at = ?, deleted = 0, deleted_at = 0
       WHERE rec_key = ?`,
    ).run(text(plan.reconciliationRecord.reconResult, 32), recordJson, recVersion, input.key);
    if (plan.supplierBill) {
      sqliteDb.prepare(
        `INSERT INTO bill_records (owner, rec_key, record_json, updated_at, sort_order, deleted)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(owner, rec_key) DO UPDATE SET
           record_json = excluded.record_json, updated_at = excluded.updated_at,
           sort_order = excluded.sort_order, deleted = 0`,
      ).run(
        plan.supplierBill.owner, plan.supplierBill.key, JSON.stringify(plan.supplierBill.record),
        plan.supplierBill.version, plan.supplierBill.sortOrder,
      );
    }
    if (plan.purchaserBill) {
      sqliteDb.prepare(
        `INSERT INTO purchase_bill_records (owner, rec_key, record_json, updated_at, sort_order, deleted)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(owner, rec_key) DO UPDATE SET
           record_json = excluded.record_json, updated_at = excluded.updated_at,
           sort_order = excluded.sort_order, deleted = 0`,
      ).run(
        plan.purchaserBill.owner, plan.purchaserBill.key, JSON.stringify(plan.purchaserBill.record),
        plan.purchaserBill.version, plan.purchaserBill.sortOrder,
      );
    }
    return workflowSuccess(row, plan, recVersion, input);
  });
  return runSqlite();
}

/** 与 validateAndPrepare 相同的同步校验核心，供 SQLite 事务回调使用。 */
function validatePreparedSync(
  row: ReconciliationDocumentRow,
  _targets: BillTargets,
  context: WorkflowContext,
): { ok: true; plan: any } | ReconciliationWorkflowFailure {
  const record = recordFromDocument(row);
  const status = reconciliationWorkflowStatus(record);
  const role = roleOfActor(row, context.actorRoot);
  if (!role) return errorWithStatus('无权操作该对账记录', 403, { ...record, _rowVersion: row.updated_at });
  if (!actionAllowedForRole(context.action, role)) {
    return errorWithStatus('当前账号角色不能执行该对账动作', 403, { ...record, _rowVersion: row.updated_at });
  }
  if (context.mode === 'backfill' && row.deleted === 1 && isLegacyCompletionRecord(record)) {
    return { ok: true, plan: { idempotent: false, record, status, role } };
  }
  if (context.action === 'withdraw') {
    const legacyCompletion = row.deleted === 1 && isLegacyCompletionRecord(record);
    if (status === 'completed' || legacyCompletion) {
      return errorWithStatus('对方已经完成对账或入账，普通撤回已关闭；如确需反悔，请由管理员走撤销完成流程', 409, {
        ...record,
        _rowVersion: row.updated_at,
      });
    }
    if (status === 'withdrawn' || (row.deleted === 1 && !legacyCompletion)) {
      return errorWithStatus('该对账已经撤回', 409, { ...record, _rowVersion: row.updated_at });
    }
  } else if (status === 'completed' || status === 'withdrawn') {
    const sameAction = status === 'completed' && text(record._completionAction, 32) === context.action;
    if (sameAction && context.mode !== 'backfill') {
      return { ok: true, plan: { idempotent: true, record, status, role } };
    }
    return errorWithStatus('该对账已结束，不能重复提交或修改', 409, {
      ...record,
      _rowVersion: row.updated_at,
    });
  } else if (row.deleted === 1 && context.mode !== 'backfill') {
    return errorWithStatus('该对账记录已删除，不能继续操作', 409, {
      ...record,
      _rowVersion: row.updated_at,
    });
  }
  // 普通“确认对账/确认入账”只以双方总金额是否一致为门槛；
  // 明细差异仍完整展示供人工核对，但金额不一致或尚未入账时不得完成对账。
  if (context.action === 'confirm' || context.action === 'confirmSupplier') {
    const hasAmount = (value: any): boolean => (
      value !== null
      && value !== undefined
      && String(value).trim() !== ''
      && Number.isFinite(Number(value))
    );
    const amountEqual = hasAmount(record.ourAmount)
      && hasAmount(record.theirAmount)
      && Math.abs(Number(record.ourAmount) - Number(record.theirAmount)) < 0.00005;
    if (text(record.reconResult, 32) === 'pending' || !amountEqual) {
      return errorWithStatus(
        '仅双方金额一致的对账记录可以完成对账，金额不一致或尚未入账时请先核对明细',
        409,
        { ...record, _rowVersion: row.updated_at },
      );
    }
  }
  return { ok: true, plan: { idempotent: false, record, status, role } };
}

function workflowSuccess(
  row: ReconciliationDocumentRow,
  plan: any,
  recVersion: number,
  input: TransactionInput,
): ReconciliationWorkflowResult {
  const record = plan.reconciliationRecord;
  return {
    ok: true,
    record: { ...record, _rowVersion: recVersion },
    workflowStatus: reconciliationWorkflowStatus(record),
    supplierRoot: row.supplier_root,
    purchaserRoot: row.customer_root,
    supplierBillKey: plan.supplierBill?.key || input.targets.supplierBillKey,
    purchaserBillKey: plan.purchaserBill?.key || input.targets.purchaserBillKey,
    targets: [row.supplier_root, row.customer_root].filter(Boolean),
    updatedAt: recVersion,
    billVersions: {
      supplier: plan.supplierBill?.version || 0,
      purchaser: plan.purchaserBill?.version || 0,
    },
  };
}

function inferLegacyAction(record: any): ReconciliationWorkflowAction {
  const diff = text(record.supDiff, 500);
  const supResult = text(record.supResult, 64);
  if (diff.includes('按供方入账')) return 'entryBySupplier';
  if (supResult === '按采方入账' || diff.includes('按采方')) return 'entryByPurchaser';
  if (diff.includes('自动核对')) return 'auto';
  return 'confirm';
}

/**
 * 修复旧版本留下的“完成墓碑已写入、但供应商账单没更新”的数据。
 * 幂等：转换后的记录不再 deleted=1，下次启动不会重复执行。
 */
export async function backfillLegacyCompletedReconciliations(): Promise<number> {
  await ensureReconciliationSchema();
  await ensureBusinessRecordTables();
  const rows = await listDeletedReconciliationDocuments(5000);
  let fixed = 0;
  for (const row of rows) {
    const record = recordFromDocument(row);
    if (!isLegacyCompletionRecord(record)) continue;
    const action = inferLegacyAction(record);
    const role: 'supplier' | 'purchaser' = action === 'confirmSupplier' || action === 'entryByPurchaser'
      ? 'supplier'
      : 'purchaser';
    const actorRoot = role === 'supplier' ? row.supplier_root : row.customer_root;
    const actor = text(
      record.purPerson || record.supPerson || record.confirmedBy || actorRoot,
      191,
    ) || actorRoot;
    if (!row.supplier_root || !row.customer_root) continue;
    try {
      const targets = await resolveWorkflowBillTargets(record, row);
      if (targets.supplierBillVoided || targets.purchaserBillVoided) {
        console.warn(`[reconciliation-backfill] ${row.rec_key} 对应账单已作废，跳过修复`);
        continue;
      }
      const supplierVersion = await reserveBusinessRecordVersion('bills', row.supplier_root, 2);
      const purchaserVersion = await reserveBusinessRecordVersion('purchases', row.customer_root, 2);
      const result = await executeWorkflowTransaction({
        key: row.rec_key,
        targets,
        context: {
          actor,
          actorRoot,
          actorName: text(record.confirmedBy || record.purPerson || record.supPerson || '系统回填', 100),
          action,
          nowMs: Number(record._completedAt) || Date.now(),
          mode: 'backfill',
        },
        supplierVersion,
        purchaserVersion,
      });
      if (result.ok && result.workflowStatus === 'completed') fixed += 1;
      else if (!result.ok) {
        console.warn(`[reconciliation-backfill] ${row.rec_key} 暂未完成修复:`, result.message);
      }
    } catch (err: any) {
      console.warn(`[reconciliation-backfill] ${row.rec_key} 修复失败:`, err?.message || err);
    }
  }
  return fixed;
}
