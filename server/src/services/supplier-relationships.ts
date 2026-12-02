/**
 * 供应商关系的唯一主体层。
 *
 * 页面仍使用 purchaser_suppliers_ / boundPurchasers_ 两个兼容镜像；
 * 服务端写入镜像时同步收敛到 supplier_relationships，快照再优先返回唯一关系，
 * 从而删除“同一段合作两张表各存一份”的长期分叉源。
 */
import crypto from 'crypto';
import { store } from '../database/store';
import type { TenantIdentity } from '../database/store';
import {
  getSupplierRelationship,
  listSupplierRelationshipsForTenant,
  upsertSupplierRelationship,
  SupplierRelationshipRow,
} from '../database/supplier-relationship-store';
import {
  ensureCooperationTables,
  listBoundPurchaserOwners,
  listBoundPurchasers,
  listSupplierDirectoryOwners,
  listSupplierDirectory,
} from '../database/cooperation-store';
import { refreshTenantIdentities } from './tenantIdentity';

const text = (value: unknown): string => String(value == null ? '' : value).trim();
const jsonObject = (raw: string): Record<string, any> => {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

interface TenantIndex {
  byUsername: Map<string, TenantIdentity>;
  ownerByTenant: Map<string, TenantIdentity>;
  ownerByCompanyNo: Map<string, TenantIdentity>;
  ownersByTaxId: Map<string, Set<string>>;
  ownersByName: Map<string, Set<string>>;
}

let tenantIndexCache: { at: number; index: TenantIndex } | null = null;

export async function organizationIndex(force = false): Promise<TenantIndex> {
  if (!force && tenantIndexCache && Date.now() - tenantIndexCache.at < 30_000) {
    return tenantIndexCache.index;
  }
  let rows = await store.listTenantIdentities();
  if (!rows.length) {
    await refreshTenantIdentities();
    rows = await store.listTenantIdentities();
  }
  const byUsername = new Map<string, TenantIdentity>();
  const ownerByTenant = new Map<string, TenantIdentity>();
  const ownerByCompanyNo = new Map<string, TenantIdentity>();
  const ownersByTaxId = new Map<string, Set<string>>();
  const ownersByName = new Map<string, Set<string>>();
  for (const row of rows) {
    const username = text(row.username);
    if (username) byUsername.set(username, row);
    if (!row.isOwner) continue;
    ownerByTenant.set(row.tenantId, row);
    const no = text(row.companyNo);
    if (no && !ownerByCompanyNo.has(no)) ownerByCompanyNo.set(no, row);
    const taxId = text(row.taxId);
    if (taxId) {
      if (!ownersByTaxId.has(taxId)) ownersByTaxId.set(taxId, new Set());
      ownersByTaxId.get(taxId)!.add(row.tenantId);
    }
    const name = text(row.tenantName);
    if (name) {
      if (!ownersByName.has(name)) ownersByName.set(name, new Set());
      ownersByName.get(name)!.add(row.tenantId);
    }
  }
  const index = { byUsername, ownerByTenant, ownerByCompanyNo, ownersByTaxId, ownersByName };
  tenantIndexCache = { at: Date.now(), index };
  return index;
}

export function invalidateOrganizationIndex(): void {
  tenantIndexCache = null;
}

export async function auditOrganizationConflicts(): Promise<{
  duplicateTaxIds: number;
  duplicateCompanyNos: number;
  duplicateCompanyNames: number;
}> {
  const index = await organizationIndex(true);
  const countDuplicates = (map: Map<string, Set<string>>): number =>
    Array.from(map.values()).filter(ids => ids.size > 1).length;
  const companyNos = new Map<string, Set<string>>();
  index.ownerByCompanyNo.forEach((owner, no) => {
    if (!companyNos.has(no)) companyNos.set(no, new Set());
    companyNos.get(no)!.add(owner.tenantId);
  });
  return {
    duplicateTaxIds: countDuplicates(index.ownersByTaxId),
    duplicateCompanyNos: countDuplicates(companyNos),
    duplicateCompanyNames: countDuplicates(index.ownersByName),
  };
}

export async function organizationConflictReport(): Promise<{
  duplicateTaxIds: Array<{ value: string; organizations: any[] }>;
  duplicateCompanyNames: Array<{ value: string; organizations: any[] }>;
}> {
  const index = await organizationIndex(true);
  const groups = (source: Map<string, Set<string>>) => Array.from(source.entries())
    .filter(([, ids]) => ids.size > 1)
    .map(([value, ids]) => ({
      value,
      organizations: Array.from(ids)
        .map(id => index.ownerByTenant.get(id))
        .filter(Boolean)
        .map(owner => ({
          tenantId: owner!.tenantId,
          companyNo: owner!.companyNo,
          companyName: owner!.tenantName,
          rootUsername: owner!.rootUsername,
          status: owner!.status,
        })),
    }));
  return {
    duplicateTaxIds: groups(index.ownersByTaxId),
    duplicateCompanyNames: groups(index.ownersByName),
  };
}

async function tenantByUsername(username: string): Promise<TenantIdentity | null> {
  const name = text(username);
  if (!name) return null;
  let identity = await store.getTenantIdentity(name);
  if (!identity) {
    await refreshTenantIdentities();
    invalidateOrganizationIndex();
    identity = await store.getTenantIdentity(name);
  }
  if (!identity) return null;
  const index = await organizationIndex();
  return index.ownerByTenant.get(identity.tenantId) || identity;
}

export async function organizationForUsername(username: string): Promise<TenantIdentity | null> {
  return tenantByUsername(username);
}

export async function hasActiveRelationshipBetween(
  rootA: string,
  rootB: string,
): Promise<boolean> {
  const left = await tenantByUsername(rootA);
  const right = await tenantByUsername(rootB);
  if (!left || !right || left.tenantId === right.tenantId) return false;
  const forward = await getSupplierRelationship(left.tenantId, right.tenantId);
  if (forward && ['active', 'terminating'].includes(forward.status)) return true;
  const reverse = await getSupplierRelationship(right.tenantId, left.tenantId);
  return !!reverse && ['active', 'terminating'].includes(reverse.status);
}

async function uniqueTenantByName(name: string): Promise<TenantIdentity | null> {
  const wanted = text(name);
  if (!wanted) return null;
  const index = await organizationIndex();
  const ids = index.ownersByName.get(wanted);
  if (!ids || ids.size !== 1) return null;
  return index.ownerByTenant.get(Array.from(ids)[0]) || null;
}

async function tenantByCompanyNo(companyNo: string): Promise<TenantIdentity | null> {
  const no = text(companyNo);
  if (!no) return null;
  const index = await organizationIndex();
  return index.ownerByCompanyNo.get(no) || null;
}

async function tenantByTaxId(taxId: string): Promise<TenantIdentity | null> {
  return organizationByTaxId(taxId);
}

export async function organizationByTaxId(taxId: string): Promise<TenantIdentity | null> {
  const normalized = text(taxId).toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!normalized) return null;
  const index = await organizationIndex();
  const ids = index.ownersByTaxId.get(normalized);
  if (!ids || ids.size !== 1) return null;
  return index.ownerByTenant.get(Array.from(ids)[0]) || null;
}

export async function duplicateTaxIdTenants(taxId: string): Promise<TenantIdentity[]> {
  const normalized = text(taxId).toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!normalized) return [];
  const index = await organizationIndex();
  return Array.from(index.ownersByTaxId.get(normalized) || [])
    .map(id => index.ownerByTenant.get(id))
    .filter(Boolean) as TenantIdentity[];
}

function relationKeyOf(buyerTenantId: string, supplierTenantId: string): string {
  return `rel-${crypto.createHash('sha256')
    .update(`${buyerTenantId}\u0000${supplierTenantId}`)
    .digest('hex')
    .slice(0, 40)}`;
}

function normalizeRelationshipStatus(record: any): string {
  const raw = text(record?.cooperationStatus || record?.status).toLowerCase();
  if (raw === 'approved' || raw === 'active' || raw === '合作中') return 'active';
  if (raw === 'terminating' || raw === '终止中') return 'terminating';
  if (raw === 'terminated' || raw === '已终止') return 'terminated';
  if (raw === 'rejected' || raw === '已拒绝') return 'rejected';
  if (raw === 'suspended' || raw === '暂停') return 'suspended';
  return 'pending';
}

function uiStatus(status: string): string {
  if (status === 'active') return 'approved';
  return status || 'pending';
}

function eventTimestamp(record: any): number {
  if (!record || typeof record !== 'object') return 0;
  const values = [
    record.statusTs,
    record.updatedAtTs,
    record.updatedAt,
    record.approvedAt,
    record.cooperationDate,
    record.applyDate,
  ];
  let max = 0;
  values.forEach((value) => {
    const n = Number(value);
    if (Number.isFinite(n) && n > max) max = n;
    const parsed = Date.parse(String(value || '').replace(/-/g, '/'));
    if (Number.isFinite(parsed) && parsed > max) max = parsed;
  });
  return max;
}

function mergedStatus(current: SupplierRelationshipRow | null, incoming: string, record: any, ts: number): string {
  if (!current) return incoming;
  if (current.status === incoming) return incoming;
  if (current.status === 'terminated' && incoming === 'active') {
    // 终止不能被普通镜像更新直接复活；重新合作必须带晚于终止事件的新状态时间。
    return eventTimestamp(record) > Number(current.updated_at) ? incoming : current.status;
  }
  const rank: Record<string, number> = {
    pending: 10,
    rejected: 20,
    active: 30,
    suspended: 40,
    terminating: 50,
    terminated: 60,
  };
  return (rank[incoming] || 0) >= (rank[current.status] || 0) ? incoming : current.status;
}

function buyerProjection(
  record: any,
  buyer: TenantIdentity,
  supplier: TenantIdentity,
  status: string,
  relationKey: string,
): Record<string, any> {
  return {
    ...record,
    id: text(record?.id || record?.key) || relationKey,
    key: text(record?.key || record?.id) || relationKey,
    relationKey,
    buyerTenantId: buyer.tenantId,
    supplierTenantId: supplier.tenantId,
    buyerTaxId: buyer.taxId,
    supplierTaxId: supplier.taxId,
    supplierUsername: supplier.rootUsername,
    supplierNo: text(supplier.companyNo || record?.supplierNo),
    supplierName: text(supplier.tenantName || record?.supplierName),
    purchaserUsername: buyer.rootUsername,
    purchaserNo: text(buyer.companyNo || record?.purchaserNo),
    purchaserName: text(buyer.tenantName || record?.purchaserName),
    cooperationStatus: uiStatus(status),
    statusTs: Number(record?.statusTs) || Date.now(),
  };
}

function supplierProjection(
  record: any,
  buyer: TenantIdentity,
  supplier: TenantIdentity,
  status: string,
  relationKey: string,
): Record<string, any> {
  return {
    ...record,
    key: text(record?.key || record?.id) || relationKey,
    id: text(record?.id || record?.key) || relationKey,
    relationKey,
    buyerTenantId: buyer.tenantId,
    supplierTenantId: supplier.tenantId,
    buyerTaxId: buyer.taxId,
    supplierTaxId: supplier.taxId,
    purchaserUsername: buyer.rootUsername,
    purchaserNo: text(buyer.companyNo || record?.purchaserNo),
    purchaserName: text(buyer.tenantName || record?.purchaserName),
    purchaserCompanyName: text(buyer.tenantName || record?.purchaserCompanyName),
    purchaserCompany: text(buyer.tenantName || record?.purchaserCompany),
    supplierUsername: supplier.rootUsername,
    supplierNo: text(supplier.companyNo || record?.supplierNo),
    supplierName: text(supplier.tenantName || record?.supplierName),
    cooperationStatus: uiStatus(status),
    statusTs: Number(record?.statusTs) || Date.now(),
  };
}

async function resolveBuyer(
  ownerUsername: string,
  record: any,
): Promise<TenantIdentity | null> {
  return await tenantByUsername(text(record?.purchaserUsername) || ownerUsername);
}

async function resolveSupplier(
  record: any,
): Promise<TenantIdentity | null> {
  const byUser = await tenantByUsername(text(record?.supplierUsername));
  if (byUser) return byUser;
  const byNo = await tenantByCompanyNo(text(record?.supplierNo || record?.targetSupplierNo));
  if (byNo) return byNo;
  const byTax = await tenantByTaxId(text(
    record?.supplierTaxId || record?.supplierTaxpayerCode || record?.targetSupplierTaxId,
  ));
  if (byTax) return byTax;
  return uniqueTenantByName(text(record?.supplierName || record?.targetSupplierName));
}

async function resolvePurchaser(record: any): Promise<TenantIdentity | null> {
  const byUser = await tenantByUsername(text(record?.purchaserUsername));
  if (byUser) return byUser;
  const byNo = await tenantByCompanyNo(text(record?.purchaserNo));
  if (byNo) return byNo;
  const byTax = await tenantByTaxId(text(record?.purchaserTaxId || record?.purchaserTaxpayerCode));
  if (byTax) return byTax;
  return uniqueTenantByName(text(
    record?.purchaserName || record?.purchaserCompanyName || record?.purchaserCompany,
  ));
}

export async function upsertRelationshipFromBuyer(
  ownerUsername: string,
  record: any,
  updatedAt = Date.now(),
): Promise<SupplierRelationshipRow | null> {
  const buyer = await resolveBuyer(ownerUsername, record);
  const supplier = await resolveSupplier(record);
  if (!buyer || !supplier || buyer.tenantId === supplier.tenantId) return null;
  const relationKey = relationKeyOf(buyer.tenantId, supplier.tenantId);
  const current = await getSupplierRelationship(buyer.tenantId, supplier.tenantId);
  const incomingStatus = normalizeRelationshipStatus(record);
  const status = mergedStatus(current, incomingStatus, record, updatedAt);
  const currentBuyer = current ? jsonObject(current.buyer_record_json) : {};
  const currentSupplier = current ? jsonObject(current.supplier_record_json) : {};
  const buyerJson = buyerProjection({ ...currentBuyer, ...record }, buyer, supplier, status, relationKey);
  const supplierJson = supplierProjection({ ...currentSupplier }, buyer, supplier, status, relationKey);
  const row: SupplierRelationshipRow = {
    relation_key: relationKey,
    buyer_tenant_id: buyer.tenantId,
    supplier_tenant_id: supplier.tenantId,
    status,
    source: text(record?.source) || current?.source || 'buyer',
    buyer_record_json: JSON.stringify(buyerJson),
    supplier_record_json: JSON.stringify(supplierJson),
    created_at: Number(current?.created_at) || Number(updatedAt) || Date.now(),
    updated_at: Math.max(Number(current?.updated_at) || 0, Number(updatedAt) || 0),
  };
  await upsertSupplierRelationship(row);
  return row;
}

export async function upsertRelationshipFromSupplier(
  ownerUsername: string,
  record: any,
  updatedAt = Date.now(),
): Promise<SupplierRelationshipRow | null> {
  const supplier = await tenantByUsername(ownerUsername);
  const buyer = await resolvePurchaser(record);
  if (!buyer || !supplier || buyer.tenantId === supplier.tenantId) return null;
  const relationKey = relationKeyOf(buyer.tenantId, supplier.tenantId);
  const current = await getSupplierRelationship(buyer.tenantId, supplier.tenantId);
  const incomingStatus = normalizeRelationshipStatus(record);
  const status = mergedStatus(current, incomingStatus, record, updatedAt);
  const currentBuyer = current ? jsonObject(current.buyer_record_json) : {};
  const currentSupplier = current ? jsonObject(current.supplier_record_json) : {};
  const buyerJson = buyerProjection({ ...currentBuyer }, buyer, supplier, status, relationKey);
  const supplierJson = supplierProjection({ ...currentSupplier, ...record }, buyer, supplier, status, relationKey);
  const row: SupplierRelationshipRow = {
    relation_key: relationKey,
    buyer_tenant_id: buyer.tenantId,
    supplier_tenant_id: supplier.tenantId,
    status,
    source: text(record?.source) || current?.source || 'supplier',
    buyer_record_json: JSON.stringify(buyerJson),
    supplier_record_json: JSON.stringify(supplierJson),
    created_at: Number(current?.created_at) || Number(updatedAt) || Date.now(),
    updated_at: Math.max(Number(current?.updated_at) || 0, Number(updatedAt) || 0),
  };
  await upsertSupplierRelationship(row);
  return row;
}

export async function upsertRelationshipFromApplication(
  application: any,
  updatedAt = Date.now(),
): Promise<SupplierRelationshipRow | null> {
  const buyer = await resolvePurchaser(application);
  const supplier = await resolveSupplier(application);
  if (!buyer || !supplier || buyer.tenantId === supplier.tenantId) return null;
  const relationKey = relationKeyOf(buyer.tenantId, supplier.tenantId);
  const current = await getSupplierRelationship(buyer.tenantId, supplier.tenantId);
  const incomingStatus = normalizeRelationshipStatus({
    status: application?.type === 'terminate' && application?.status === 'approved'
      ? 'terminated'
      : application?.status,
  });
  const status = mergedStatus(current, incomingStatus, application, updatedAt);
  const buyerJson = buyerProjection(
    {
      ...(current ? jsonObject(current.buyer_record_json) : {}),
      supplierUsername: supplier.rootUsername,
      supplierNo: supplier.companyNo,
      supplierName: supplier.tenantName,
      cooperationStatus: uiStatus(status),
      cooperationDate: application?.approveDate || application?.applyDate,
      statusTs: Number(application?.statusTs) || Number(updatedAt) || Date.now(),
    },
    buyer,
    supplier,
    status,
    relationKey,
  );
  const supplierJson = supplierProjection(
    {
      ...(current ? jsonObject(current.supplier_record_json) : {}),
      purchaserUsername: buyer.rootUsername,
      purchaserNo: buyer.companyNo,
      purchaserName: buyer.tenantName,
      purchaserCompanyName: buyer.tenantName,
      cooperationStatus: uiStatus(status),
      cooperationDate: application?.approveDate || application?.applyDate,
      statusTs: Number(application?.statusTs) || Number(updatedAt) || Date.now(),
    },
    buyer,
    supplier,
    status,
    relationKey,
  );
  const row: SupplierRelationshipRow = {
    relation_key: relationKey,
    buyer_tenant_id: buyer.tenantId,
    supplier_tenant_id: supplier.tenantId,
    status,
    source: current?.source || 'application',
    buyer_record_json: JSON.stringify(buyerJson),
    supplier_record_json: JSON.stringify(supplierJson),
    created_at: Number(current?.created_at) || Number(updatedAt) || Date.now(),
    updated_at: Math.max(Number(current?.updated_at) || 0, Number(updatedAt) || 0),
  };
  await upsertSupplierRelationship(row);
  return row;
}

export async function markRelationshipRemoved(
  ownerUsername: string,
  side: 'buyer' | 'supplier',
  record: any,
  updatedAt = Date.now(),
): Promise<SupplierRelationshipRow | null> {
  if (!record || typeof record !== 'object') return null;
  const marked = {
    ...record,
    cooperationStatus: 'terminated',
    statusTs: updatedAt,
    source: 'removal',
    ...(side === 'buyer' ? { hiddenForBuyer: true } : { hiddenForSupplier: true }),
  };
  return side === 'buyer'
    ? upsertRelationshipFromBuyer(ownerUsername, marked, updatedAt)
    : upsertRelationshipFromSupplier(ownerUsername, marked, updatedAt);
}

export async function backfillOwnerRelationships(ownerUsername: string): Promise<{
  buyerRows: number;
  supplierRows: number;
}> {
  const owner = text(ownerUsername);
  if (!owner) return { buyerRows: 0, supplierRows: 0 };
  let buyerRows = 0;
  let supplierRows = 0;
  for (const row of await listSupplierDirectory(owner)) {
    try {
      const record = JSON.parse(row.record_json || '{}');
      if (await upsertRelationshipFromBuyer(owner, record, Number(row.updated_at) || Date.now())) {
        buyerRows++;
      }
    } catch { /* 坏行保留在旧镜像，不阻断整表 */ }
  }
  for (const row of await listBoundPurchasers(owner)) {
    try {
      const record = JSON.parse(row.record_json || '{}');
      if (await upsertRelationshipFromSupplier(owner, record, Number(row.updated_at) || Date.now())) {
        supplierRows++;
      }
    } catch { /* 坏行保留在旧镜像 */ }
  }
  return { buyerRows, supplierRows };
}

export async function backfillAllSupplierRelationships(): Promise<{
  owners: number;
  buyerRows: number;
  supplierRows: number;
}> {
  await ensureCooperationTables();
  const owners = Array.from(new Set([
    ...(await listSupplierDirectoryOwners()),
    ...(await listBoundPurchaserOwners()),
  ]));
  let buyerRows = 0;
  let supplierRows = 0;
  for (const owner of owners) {
    const result = await backfillOwnerRelationships(owner);
    buyerRows += result.buyerRows;
    supplierRows += result.supplierRows;
  }
  // 尚未进入新表、只存在 dataset_store 旧 JSON 的账号也要纳入主体关系。
  const meta = await store.getAllMeta();
  for (const item of meta) {
    const key = String(item.dataset_key || '');
    const buyerPrefix = 'purchaser_suppliers_';
    const supplierPrefix = 'boundPurchasers_';
    const isBuyer = key.startsWith(buyerPrefix);
    const isSupplier = key.startsWith(supplierPrefix);
    if (!isBuyer && !isSupplier) continue;
    const owner = key.slice((isBuyer ? buyerPrefix : supplierPrefix).length);
    if (!owner) continue;
    const row = await store.getDataset(key).catch(() => undefined);
    if (!row?.dataset_json) continue;
    let records: any[] = [];
    try {
      const parsed = JSON.parse(row.dataset_json);
      if (Array.isArray(parsed)) records = parsed;
    } catch { continue; }
    for (const record of records) {
      if (isBuyer) {
        if (await upsertRelationshipFromBuyer(owner, record, Number(row.updated_at) || Date.now())) {
          buyerRows++;
        }
      } else if (await upsertRelationshipFromSupplier(owner, record, Number(row.updated_at) || Date.now())) {
        supplierRows++;
      }
    }
  }
  return { owners: owners.length, buyerRows, supplierRows };
}

export async function relationshipViewsForOwner(
  ownerUsername: string,
  includeHidden = false,
): Promise<{
  tenantId: string;
  suppliers: any[];
  boundPurchasers: any[];
}> {
  const owner = await tenantByUsername(ownerUsername);
  if (!owner) return { tenantId: '', suppliers: [], boundPurchasers: [] };
  const rows = await listSupplierRelationshipsForTenant(owner.tenantId);
  const suppliers: any[] = [];
  const boundPurchasers: any[] = [];
  for (const row of rows) {
    const buyer = jsonObject(row.buyer_record_json);
    const supplier = jsonObject(row.supplier_record_json);
    if (row.buyer_tenant_id === owner.tenantId) {
      if (includeHidden || buyer.hiddenForBuyer !== true) {
        suppliers.push({
          ...buyer,
          id: buyer.id || row.relation_key,
          key: buyer.key || row.relation_key,
          cooperationStatus: uiStatus(row.status),
          ...(buyer.hiddenForBuyer === true ? { _relationHidden: true } : {}),
        });
      }
    }
    if (row.supplier_tenant_id === owner.tenantId) {
      if (includeHidden || supplier.hiddenForSupplier !== true) {
        boundPurchasers.push({
          ...supplier,
          key: supplier.key || row.relation_key,
          id: supplier.id || row.relation_key,
          cooperationStatus: uiStatus(row.status),
          ...(supplier.hiddenForSupplier === true ? { _relationHidden: true } : {}),
        });
      }
    }
  }
  return { tenantId: owner.tenantId, suppliers, boundPurchasers };
}

export function dedupeMirrorAgainstRelationships(
  rows: any[],
  side: 'buyer' | 'supplier',
  canonicalRows: any[],
): any[] {
  const canonicalNames = new Set<string>();
  const canonicalNos = new Set<string>();
  const canonicalIds = new Set<string>();
  canonicalRows.forEach((row) => {
    if (side === 'buyer') {
      const username = text(row.supplierUsername);
      const no = text(row.supplierNo);
      if (username) canonicalNames.add(username);
      if (no) canonicalNos.add(no);
    } else {
      const username = text(row.purchaserUsername);
      const no = text(row.purchaserNo);
      if (username) canonicalNames.add(username);
      if (no) canonicalNos.add(no);
    }
    const id = text(row.id || row.key);
    if (id) canonicalIds.add(id);
  });
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const id = text(row?.id || row?.key);
    if (id && canonicalIds.has(id)) return false;
    if (side === 'buyer') {
      const username = text(row?.supplierUsername);
      const no = text(row?.supplierNo);
      return !(username && canonicalNames.has(username)) && !(no && canonicalNos.has(no));
    }
    const username = text(row?.purchaserUsername);
    const no = text(row?.purchaserNo);
    return !(username && canonicalNames.has(username)) && !(no && canonicalNos.has(no));
  });
}

