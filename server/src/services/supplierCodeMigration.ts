/**
 * 历史采购数据补写供应商编码（supplierCode）的一次性、可重复运行、幂等迁移。
 *
 * 目标：让历史采购账单 / 已付货款台账 / 已推送采购订单能按「供应商编码」精确归属，
 * 从而供应商列表的采购金额 / 已付货款 / 应付欠款 / 剩余额度不再因同名或编码缺失而算错。
 *
 * 两阶段：
 * - Phase 0：给 supplier_directory 中缺编码的条目在服务端补发全系统唯一 SUP- 编码
 *   （与 client/src/utils/entityCode.ts 同前缀、同字母集、同格式），并登记进全局
 *   entity_codes 登记簿，使服务端补发与客户端补发不会撞号。已有编码的条目一律不动。
 * - Phase 1：按「归一化供应商名称 -> 唯一编码」为历史三族数据补写 supplierCode。
 *
 * 铁律（与需求一致）：
 * - 按每个采购商 owner 独立处理，禁止跨租户 / 跨采购商匹配；
 * - 名称归一化 = 去零宽字符 + NFKC + trim；只允许「一个名称唯一命中一个非空编码」；
 * - 同名多码时展示行优先：恰好一条目录行状态属于 approved/pending/terminating/terminated
 *   （供应商列表可见）则归该展示行；展示行 0 条或 ≥2 条仍判歧义跳过，绝不猜；
 * - 同名命中 0 个 -> 跳过（no-match）；命中 >=2 个 -> 跳过并记录歧义（ambiguous）；
 * - 记录已有编码：相同不改、为空补写、不同不覆盖只记冲突（conflict）；
 * - 只补 supplierCode，绝不改金额 / 名称 / 对账结果 / 状态 / 日期 / 图片等业务字段；
 * - 禁止模糊 / 包含 / 拼音 / 跨账号名称匹配；
 * - dry-run 只统计不落库；每批可重跑，重复执行不重复写、不产生重复记录。
 */
import crypto from 'crypto';
import { store } from '../database/store';
import {
  listSupplierDirectory,
  listSupplierDirectoryOwners,
  upsertSupplierDirectoryRow,
} from '../database/cooperation-store';
import {
  allBusinessRecordList,
  replaceBusinessRecordsFromLegacyRows,
} from './business-records';
import { genericRecordSnapshot, syncGenericRecords } from './generic-sync';

const SUPPLIER_CODE_PREFIX = 'SUP-';
const CODE_ALPHABET = '2356789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ENTITY_CODES_KEY = 'entity_codes';
const PUSHED_ORDERS_KEY = 'purchaser_pushed_orders';
const MAX_LISTED = 500;

export type MigrationFamily = 'purchaserBills' | 'supplierPayments' | 'pushedOrders';

export interface FamilyStat {
  scanned: number;
  fillable: number;
  filled: number;
  unchanged: number;
  noMatch: number;
  ambiguous: number;
  conflict: number;
}

export interface OwnerStat {
  owner: string;
  codesIssued: number;
  fillable: number;
  filled: number;
  noMatch: number;
  ambiguous: number;
  conflict: number;
}

export interface ConflictItem {
  family: MigrationFamily;
  owner: string;
  recKey: string;
  supplierName: string;
  existingCode: string;
  matchedCode: string;
}

export interface AmbiguousItem {
  owner: string;
  supplierName: string;
  codes: string[];
}

export interface SupplierCodeMigrationReport {
  dryRun: boolean;
  generatedAt: string;
  phase0: {
    ownersScanned: number;
    directoryEntries: number;
    codesIssued: number;
    alreadyCoded: number;
  };
  totals: FamilyStat;
  byFamily: Record<MigrationFamily, FamilyStat>;
  byOwner: OwnerStat[];
  conflicts: ConflictItem[];
  conflictsTotal: number;
  ambiguousNames: AmbiguousItem[];
  ambiguousNamesTotal: number;
}

interface EntityCodeRecord { key: string; code: string; kind: string; owner: string; name: string; ts: number; }
interface DirEntry { recKey: string; record: any; name: string; code: string; listed: boolean; }

function newFamilyStat(): FamilyStat {
  return { scanned: 0, fillable: 0, filled: 0, unchanged: 0, noMatch: 0, ambiguous: 0, conflict: 0 };
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** 名称归一化：去零宽字符 + NFKC + trim。目录名与记录名走同一函数，保证比较口径一致。 */
export function normalizeSupplierName(value: any): string {
  return String(value == null ? '' : value)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .normalize('NFKC')
    .trim();
}

/** 生成一个不与 used 冲突的 SUP- 编码；成功后把该码加入 used。 */
export function generateSupplierCode(used: Set<string>): string {
  for (let attempt = 0; attempt < 10000; attempt += 1) {
    const bytes = crypto.randomBytes(8);
    let body = '';
    for (let i = 0; i < 8; i += 1) body += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    const code = SUPPLIER_CODE_PREFIX + body;
    if (!used.has(code)) { used.add(code); return code; }
  }
  throw new Error('无法生成唯一供应商编码（重试过多）');
}

async function loadEntityCodes(): Promise<{ rows: EntityCodeRecord[]; used: Set<string> }> {
  const rec = await store.getDataset(ENTITY_CODES_KEY);
  let rows: EntityCodeRecord[] = [];
  if (rec?.dataset_json) {
    try {
      const parsed = JSON.parse(rec.dataset_json);
      if (Array.isArray(parsed)) rows = parsed.filter((r) => r && typeof r === 'object') as EntityCodeRecord[];
    } catch { rows = []; }
  }
  const used = new Set<string>();
  rows.forEach((r) => { const c = String(r.code || r.key || '').trim(); if (c) used.add(c); });
  return { rows, used };
}

type Resolved = { kind: 'unique'; code: string } | { kind: 'none' } | { kind: 'ambiguous'; codes: string[] };

/** 列表页展示态：仅这四种状态的目录行会出现在供应商列表（与 analytics 的 listed 口径一致） */
const LISTED_STATUSES = ['approved', 'pending', 'terminating', 'terminated'];
function isListedRecord(record: any): boolean {
  return LISTED_STATUSES.includes(String(record?.cooperationStatus || record?.status || '').trim());
}

interface NameCodeBucket { all: Set<string>; listed: Set<string>; }

function buildNameCodeMap(entries: Array<{ name: string; code: string; listed: boolean }>): Map<string, NameCodeBucket> {
  const map = new Map<string, NameCodeBucket>();
  entries.forEach((e) => {
    if (!e.name || !e.code) return;
    const bucket = map.get(e.name) || { all: new Set<string>(), listed: new Set<string>() };
    bucket.all.add(e.code);
    if (e.listed) bucket.listed.add(e.code);
    map.set(e.name, bucket);
  });
  return map;
}

/**
 * 名称→编码解析（展示行优先）：同名多码时若恰好一条是列表页展示行，归该展示行——
 * 历史账单的钱必须落到用户看得见的行上，遗留/归档等非展示行同名不参与归属；
 * 展示行 0 条或 ≥2 条仍判歧义不猜。
 */
function resolveCode(map: Map<string, NameCodeBucket>, name: string): Resolved {
  if (!name) return { kind: 'none' };
  const bucket = map.get(name);
  if (!bucket || bucket.all.size === 0) return { kind: 'none' };
  if (bucket.listed.size === 1) return { kind: 'unique', code: Array.from(bucket.listed)[0] };
  if (bucket.all.size === 1) return { kind: 'unique', code: Array.from(bucket.all)[0] };
  return { kind: 'ambiguous', codes: Array.from(bucket.all) };
}

type Classification = 'fill' | 'unchanged' | 'conflict' | 'noMatch' | 'ambiguous';

/** 先按名称解析唯一编码，再对照记录已有编码决定动作（与需求规则一致）。 */
function classify(existingCode: string, resolved: Resolved): Classification {
  const cur = String(existingCode || '').trim();
  if (resolved.kind === 'ambiguous') return 'ambiguous';
  if (resolved.kind === 'none') return 'noMatch';
  if (!cur) return 'fill';
  return cur === resolved.code ? 'unchanged' : 'conflict';
}

function recKeyOf(record: any): string {
  for (const value of [record?.key, record?.id, record?.applicationId]) {
    const key = String(value == null ? '' : value).trim();
    if (key) return key;
  }
  return '';
}

export interface RunOptions { dryRun?: boolean; owner?: string; }

export async function runSupplierCodeMigration(options: RunOptions = {}): Promise<SupplierCodeMigrationReport> {
  const dryRun = options.dryRun !== false; // 缺省按 dry-run，避免误触发写库
  const filterOwner = String(options.owner || '').trim();

  const report: SupplierCodeMigrationReport = {
    dryRun,
    generatedAt: new Date().toISOString(),
    phase0: { ownersScanned: 0, directoryEntries: 0, codesIssued: 0, alreadyCoded: 0 },
    totals: newFamilyStat(),
    byFamily: { purchaserBills: newFamilyStat(), supplierPayments: newFamilyStat(), pushedOrders: newFamilyStat() },
    byOwner: [],
    conflicts: [],
    conflictsTotal: 0,
    ambiguousNames: [],
    ambiguousNamesTotal: 0,
  };

  const { rows: registryRows, used } = await loadEntityCodes();
  const newRegistryRows: EntityCodeRecord[] = [...registryRows];

  let owners = await listSupplierDirectoryOwners();
  if (filterOwner) owners = owners.filter((o) => o === filterOwner);

  const ownerMaps = new Map<string, Map<string, NameCodeBucket>>();
  const ownerStats = new Map<string, OwnerStat>();
  const ambiguousSeen = new Set<string>();

  const pushAmbiguous = (owner: string, name: string, codes: string[]) => {
    const dedupe = `${owner}\u0000${name}`;
    if (ambiguousSeen.has(dedupe)) return;
    ambiguousSeen.add(dedupe);
    report.ambiguousNamesTotal += 1;
    if (report.ambiguousNames.length < MAX_LISTED) {
      report.ambiguousNames.push({ owner, supplierName: name, codes: codes.slice().sort() });
    }
  };

  const pushConflict = (item: ConflictItem) => {
    report.conflictsTotal += 1;
    if (report.conflicts.length < MAX_LISTED) report.conflicts.push(item);
  };

  const tally = (
    family: MigrationFamily,
    owner: string,
    cls: Classification,
    name: string,
    resolved: Resolved,
    existingCode: string,
    recKey: string,
  ) => {
    const fam = report.byFamily[family];
    const own = ownerStats.get(owner)!;
    fam.scanned += 1;
    report.totals.scanned += 1;
    if (cls === 'fill') {
      fam.fillable += 1; report.totals.fillable += 1;
      own.fillable += 1;
      if (!dryRun) { fam.filled += 1; report.totals.filled += 1; own.filled += 1; }
    } else if (cls === 'unchanged') {
      fam.unchanged += 1; report.totals.unchanged += 1;
    } else if (cls === 'noMatch') {
      fam.noMatch += 1; report.totals.noMatch += 1; own.noMatch += 1;
    } else if (cls === 'ambiguous') {
      fam.ambiguous += 1; report.totals.ambiguous += 1; own.ambiguous += 1;
      if (resolved.kind === 'ambiguous') pushAmbiguous(owner, name, resolved.codes);
    } else if (cls === 'conflict') {
      fam.conflict += 1; report.totals.conflict += 1; own.conflict += 1;
      pushConflict({
        family, owner, recKey, supplierName: name,
        existingCode: String(existingCode || ''), matchedCode: resolved.kind === 'unique' ? resolved.code : '',
      });
    }
  };

  // ============ Phase 0：目录补发编码 + 建 name->code 映射 ============
  for (const owner of owners) {
    report.phase0.ownersScanned += 1;
    const stat: OwnerStat = { owner, codesIssued: 0, fillable: 0, filled: 0, noMatch: 0, ambiguous: 0, conflict: 0 };
    ownerStats.set(owner, stat);

    const dirRows = await listSupplierDirectory(owner);
    const entries: DirEntry[] = [];
    for (const dr of dirRows) {
      let record: any;
      try { record = JSON.parse(dr.record_json); } catch { continue; }
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      report.phase0.directoryEntries += 1;
      const name = normalizeSupplierName(record.supplierName || record.name);
      let code = String(record.supplierCode || '').trim();
      if (code) {
        report.phase0.alreadyCoded += 1;
        used.add(code);
      } else if (name) {
        code = generateSupplierCode(used);
        report.phase0.codesIssued += 1;
        stat.codesIssued += 1;
        const nextRecord = { ...record, supplierCode: code };
        if (!dryRun) {
          await upsertSupplierDirectoryRow(
            owner,
            dr.rec_key,
            JSON.stringify(nextRecord),
            Math.max(Date.now(), Number(dr.updated_at) || 0),
          );
          newRegistryRows.push({
            key: code, code, kind: 'supplier', owner,
            name: String(record.supplierName || record.name || ''), ts: Date.now(),
          });
        }
        record = nextRecord;
      }
      entries.push({ recKey: dr.rec_key, record, name, code, listed: isListedRecord(record) });
    }
    ownerMaps.set(owner, buildNameCodeMap(entries));
  }

  // 服务端补发的新码写回全局登记簿（union 合并，客户端 entity_codes 同步面会拉到）
  if (!dryRun && newRegistryRows.length > registryRows.length) {
    await store.forceUpsertDataset(ENTITY_CODES_KEY, JSON.stringify(newRegistryRows), '', Date.now());
  }

  // ============ Phase 1a：采购账单（业务记录 purchases）============
  for (const owner of owners) {
    const map = ownerMaps.get(owner)!;
    const key = `purchaser_bills_${owner}`;
    let rows: any[] = [];
    try { rows = await allBusinessRecordList('purchases', owner); } catch { rows = []; }
    let changed = false;
    const next = rows.map((r) => {
      const name = normalizeSupplierName(r?.supplier || r?.supplierName);
      const existing = String(r?.supplierCode || '');
      const resolved = resolveCode(map, name);
      const cls = classify(existing, resolved);
      tally('purchaserBills', owner, cls, name, resolved, existing, recKeyOf(r));
      if (cls === 'fill' && resolved.kind === 'unique') {
        changed = true;
        return { ...r, supplierCode: resolved.code };
      }
      return r;
    });
    if (changed && !dryRun) {
      await replaceBusinessRecordsFromLegacyRows(key, next);
    }
  }

  // ============ Phase 1b：已付货款台账（通用记录 supplier_payments）============
  for (const owner of owners) {
    const map = ownerMaps.get(owner)!;
    const key = `supplier_payments_${owner}`;
    let snapshot;
    try { snapshot = await genericRecordSnapshot(key, { limit: 20000 }); } catch { snapshot = null; }
    if (!snapshot) continue;
    const upserts: any[] = [];
    const positions: Record<string, number> = {};
    const rowVersions: Record<string, number> = {};
    snapshot.list.forEach((r) => {
      const recKey = recKeyOf(r);
      const name = normalizeSupplierName(r?.supplierName || r?.supplier);
      const existing = String(r?.supplierCode || '');
      const resolved = resolveCode(map, name);
      const cls = classify(existing, resolved);
      tally('supplierPayments', owner, cls, name, resolved, existing, recKey);
      if (cls === 'fill' && resolved.kind === 'unique' && recKey) {
        upserts.push({ ...r, supplierCode: resolved.code });
        positions[recKey] = Number(snapshot!.sortOrders[recKey]) || 0;
        rowVersions[recKey] = Number(snapshot!.recordVersions[recKey]) || 0;
      }
    });
    if (upserts.length > 0 && !dryRun) {
      const operationId = `supcode-mig-v1-${sha256(
        [key, ...upserts.map((u) => `${recKeyOf(u)}:${u.supplierCode}`)].join('\u0000'),
      ).slice(0, 40)}`;
      await syncGenericRecords({ key, operationId, upserts, positions, rowVersions });
    }
  }

  // ============ Phase 1c：已推送采购订单（全局 dataset_store blob，按 purchaserUsername 归属）============
  {
    const row = await store.getDataset(PUSHED_ORDERS_KEY);
    let rows: any[] = [];
    if (row?.dataset_json) {
      try { const parsed = JSON.parse(row.dataset_json); if (Array.isArray(parsed)) rows = parsed; } catch { rows = []; }
    }
    let changed = false;
    const next = rows.map((r) => {
      const owner = String(r?.purchaserUsername || r?.purchaserOwner || '').trim();
      const map = owner ? ownerMaps.get(owner) : undefined;
      // 该采购商没有供应商目录（或不在本次范围）：无从在其自有列表内匹配，跳过不猜
      if (!map) return r;
      const name = normalizeSupplierName(r?.supplierCompany || r?.supplierName);
      const existing = String(r?.supplierCode || '');
      const resolved = resolveCode(map, name);
      const cls = classify(existing, resolved);
      tally('pushedOrders', owner, cls, name, resolved, existing, recKeyOf(r));
      if (cls === 'fill' && resolved.kind === 'unique') {
        changed = true;
        return { ...r, supplierCode: resolved.code };
      }
      return r;
    });
    if (changed && !dryRun) {
      await store.forceUpsertDataset(
        PUSHED_ORDERS_KEY,
        JSON.stringify(next),
        '',
        Math.max(Date.now(), Number(row?.updated_at) || 0),
      );
    }
  }

  report.byOwner = Array.from(ownerStats.values())
    .filter((s) => s.codesIssued || s.fillable || s.filled || s.noMatch || s.ambiguous || s.conflict)
    .sort((a, b) => (b.fillable - a.fillable) || a.owner.localeCompare(b.owner));

  const summary = [
    `[supplier-code-migration] dryRun=${dryRun} owners=${report.phase0.ownersScanned}`,
    `phase0(entries=${report.phase0.directoryEntries} alreadyCoded=${report.phase0.alreadyCoded} codesIssued=${report.phase0.codesIssued})`,
    `totals(scanned=${report.totals.scanned} fillable=${report.totals.fillable} filled=${report.totals.filled} unchanged=${report.totals.unchanged} noMatch=${report.totals.noMatch} ambiguous=${report.totals.ambiguous} conflict=${report.totals.conflict})`,
    `bills(f=${report.byFamily.purchaserBills.fillable}/${report.byFamily.purchaserBills.filled})`,
    `payments(f=${report.byFamily.supplierPayments.fillable}/${report.byFamily.supplierPayments.filled})`,
    `pushed(f=${report.byFamily.pushedOrders.fillable}/${report.byFamily.pushedOrders.filled})`,
  ].join(' ');
  console.log(summary);

  return report;
}
