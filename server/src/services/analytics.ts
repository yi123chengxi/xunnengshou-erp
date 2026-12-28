import { store } from '../database/store';
import {
  listCustomerArchives,
  listCustomerCreditAdj,
  listCustomerProfiles,
  latestCustomerCreditVersion,
} from '../database/customer-store';
import {
  latestBoundPurchaserVersion,
  latestSupplierDirectoryVersion,
  listBoundPurchasers,
  listSupplierDirectory,
} from '../database/cooperation-store';
import { latestBusinessRecordVersion } from '../database/business-record-store';
import { latestGenericRecordVersion } from '../database/generic-record-store';
import { readBusinessRecordsForLegacyKey } from './business-records';
import { isGenericRecordKey, readGenericRecordsAsLegacy } from './generic-sync';
import { migrateLegacyCustomerReceiptVouchers } from './customer-receipt-images';
import { migrateLegacySupplierPaymentScreenshots } from './supplier-payment-images';

// 这里的键只是记录级真表的别名（readLegacyRows 按前缀反查 kind 后读权威记录表），
// 必须与 business-records 的 LEGACY_PREFIX 逐字一致；订单一度写成 sales-order-manage_，
// 纠正后不同步会令供应商仪表盘的订单统计回到空值。
export const ANALYTICS_SOURCE_PREFIXES = {
  products: 'pageData_basic-data_product-list_',
  orders: 'pageData_sales_order-manage_',
  customerBills: 'pageData_customer_bill-detail_',
  supplierPayments: 'supplier_payments_',
  receipts: 'customerReceipts_',
  bankAccounts: 'pageData_finance_bank-account_',
  salaries: 'hr_salary_',
  dailyBookkeeping: 'daily_bookkeeping_',
  reimbursements: 'reimbursement_',
  salesOutbound: 'sales_outbound_',
  purchaserBills: 'purchaser_bills_',
  purchaserSuppliers: 'purchaser_suppliers_',
  purchaserPushedOrders: 'purchaser_pushed_orders',
  productionOrders: 'pageData_production_production-order_',
  processingOrders: 'pageData_production_processing-order_',
  purchaseRequisitions: 'pageData_production_purchase-requisition_',
  schedules: 'pageData_production_production-schedule_',
  prodInbound: 'pageData_inventory_prod-in-stats_',
  warehouses: 'warehouses_',
  inventoryOutbound: 'inventory_outbound_',
  stockChangeLogs: 'stock_change_log_',
  warehouseStockStats: 'ws_stock_',
  warehouseUrgentStats: 'ws_urgent_',
  warehousePickStats: 'ws_pick_',
  warehouseNotes: 'ws_note_',
  warehouseOrderLabels: 'ws_orderLabel_',
  newstyleProgress: 'newstyle_progress_',
  newstylePhotos: 'newstyle_photo_',
  newstyleArrivals: 'newstyle_arrival_',
  newstyleListings: 'newstyle_listing_',
  salesStats: 'sales_stats_',
  productionScheduleLines: 'production_schedule_lines_',
  deferredProduction: 'sb_deferred_',
  productionLineCapacity: 'production_line_capacity_',
  productionTemplates: 'pageData_production_custom-order-templates_',
  shopInfo: 'shop_info_',
  shopProfit: 'shop_profit_',
  monthEndCheck: 'month_end_check_',
  monthEndShip: 'month_end_ship_',
  monthEndReturn: 'month_end_return_',
  withdrawals: 'withdrawal_record_',
  rechargeRecords: 'recharge_record_',
  businessLicenses: 'business_license_',
  ledgerSubjects: 'general_ledger_subjects_',
  ledgerEntries: 'general_ledger_entries_',
  ledgerSummarySources: 'ledger_summary_sources_',
  ledgerPeriodAmounts: 'ledger_period_amounts_',
  otherReceivables: 'other_receivables_',
  otherPayables: 'other_payables_',
  opsManualProfits: 'ops_stats_manual_profit_',
} as const;

export type AnalyticsSourceName = keyof typeof ANALYTICS_SOURCE_PREFIXES;

const ALL_SOURCE_NAMES = Object.keys(ANALYTICS_SOURCE_PREFIXES) as AnalyticsSourceName[];
const OBJECT_SOURCE_NAMES = new Set<AnalyticsSourceName>([
  'productionLineCapacity', 'productionTemplates', 'ledgerSummarySources', 'ledgerPeriodAmounts',
]);
const SOURCE_CACHE_TTL_MS = 5_000;
const sourceCache = new Map<string, { expiresAt: number; value: Record<string, any> }>();

const parseRows = (raw: string | null | undefined): any[] => {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

async function readLegacyRows(key: string): Promise<any[]> {
  try {
    const business = await readBusinessRecordsForLegacyKey(key);
    if (business) return business;
  } catch {
    // 未迁移或业务表暂不可用时继续尝试通用记录和旧数据集。
  }
  if (isGenericRecordKey(key)) {
    try {
      const generic = await readGenericRecordsAsLegacy(key);
      if (generic) return parseRows(generic.json);
    } catch {
      // 回退到旧 dataset_store。
    }
  }
  const row = await store.getDataset(key);
  return parseRows(row?.dataset_json);
}

async function readSource(owner: string, name: AnalyticsSourceName): Promise<any> {
  if (name === 'purchaserPushedOrders') {
    // 采购商推送订单是全局数组；读取后由统计函数按 purchaserUsername 做租户过滤。
    const row = await store.getDataset('purchaser_pushed_orders');
    return parseRows(row?.dataset_json);
  }
  if (name === 'purchaserSuppliers') {
    // 采购商供应商表可能仍在同步数据集；保持只读，不触发旧写回。
    const row = await store.getDataset(`${ANALYTICS_SOURCE_PREFIXES[name]}${owner}`);
    return parseRows(row?.dataset_json);
  }
  if (OBJECT_SOURCE_NAMES.has(name)) {
    const row = await store.getDataset(`${ANALYTICS_SOURCE_PREFIXES[name]}${owner}`);
    if (!row?.dataset_json) {
      return ['productionLineCapacity', 'ledgerSummarySources', 'ledgerPeriodAmounts'].includes(name) ? {} : null;
    }
    try {
      return JSON.parse(row.dataset_json);
    } catch {
      return ['productionLineCapacity', 'ledgerSummarySources', 'ledgerPeriodAmounts'].includes(name) ? {} : null;
    }
  }
  return readLegacyRows(`${ANALYTICS_SOURCE_PREFIXES[name]}${owner}`);
}

export function normalizeAnalyticsSourceNames(input: unknown): AnalyticsSourceName[] {
  const names = Array.isArray(input)
    ? input
    : String(input || '')
      .split(',')
      .map(name => name.trim())
      .filter(Boolean);
  return Array.from(new Set(names.filter((name): name is AnalyticsSourceName => ALL_SOURCE_NAMES.includes(name as AnalyticsSourceName))));
}

export async function loadAnalyticsSources(
  owner: string,
  requested: unknown,
  options: { fresh?: boolean } = {},
): Promise<Record<string, any>> {
  const names = normalizeAnalyticsSourceNames(requested);
  const cacheKey = `${owner}|${names.slice().sort().join(',')}`;
  const cached = sourceCache.get(cacheKey);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) return cached.value;

  const pairs = await Promise.all(names.map(async name => [name, await readSource(owner, name)] as const));
  const value = Object.fromEntries(pairs);
  if (!options.fresh) {
    sourceCache.set(cacheKey, { expiresAt: Date.now() + SOURCE_CACHE_TTL_MS, value });
  }
  return value;
}

const num = (value: any): number => Number(value) || 0;
const money = (value: any): number => Math.round((Number(value) || 0) * 100) / 100;
// 采购账单单价/金额允许 4 位小数，汇总时不能先按分（2 位）四舍五入。
const billMoney = (value: any): number => {
  const n = Number(value) || 0;
  const sign = n < 0 ? -1 : 1;
  const rounded = sign * Math.round((Math.abs(n) + Number.EPSILON) * 10000) / 10000;
  return rounded === 0 ? 0 : rounded;
};
const textOf = (value: any): string => String(value == null ? '' : value).trim();

function recordsOf(rows: Array<{ rec_key?: string; record_json: string }>): any[] {
  const out: any[] = [];
  for (const row of rows) {
    try {
      const record = JSON.parse(row.record_json || 'null');
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      if (!record.id && !record.key && row.rec_key) record.id = row.rec_key;
      out.push(record);
    } catch {
      // 单条坏行不阻断整张统计。
    }
  }
  return out;
}

export interface PartyParts {
  username?: any;
  no?: any;
  name?: any;
}

export interface ServerPartyIndex {
  identity: (party: PartyParts) => string;
  uniqueRootForName: (name: any) => string;
  rootOfUsername: (username: any) => string;
  currentName: (rootOrName: any) => string;
  noOf: (rootOrName: any) => string;
}

/**
 * 服务端主体索引。账号/编号是硬凭证，名称只在全平台唯一时解析为主体。
 * 同名两家公司且都没有凭证时返回名称键，绝不按名称 find-first 混账。
 */
export async function buildServerPartyIndex(): Promise<ServerPartyIndex> {
  let registered: any[] = [];
  try {
    const row = await store.getDataset('registeredUsers');
    const parsed = row ? JSON.parse(row.dataset_json || '[]') : [];
    registered = Array.isArray(parsed) ? parsed : [];
  } catch {
    registered = [];
  }
  const tenantRows = await store.listTenantIdentities().catch(() => []);
  const profiles = new Map<string, any>();
  for (const user of registered) {
    const username = textOf(user?.username);
    if (username) profiles.set(username, user);
  }
  for (const identity of tenantRows || []) {
    const username = textOf((identity as any)?.username);
    if (!username || profiles.has(username)) continue;
    profiles.set(username, {
      username,
      companyName: (identity as any).tenantName,
      companyNo: (identity as any).companyNo,
      parentAccount: (identity as any).rootUsername !== username ? (identity as any).rootUsername : '',
      isSubAccount: (identity as any).rootUsername !== username,
    });
  }

  const rootCache = new Map<string, string>();
  const rootOfUsername = (raw: any): string => {
    const original = textOf(raw);
    if (!original) return '';
    const cached = rootCache.get(original);
    if (cached !== undefined) return cached;
    if (!profiles.has(original)) {
      rootCache.set(original, '');
      return '';
    }
    let current = original;
    const seen = new Set<string>();
    let guard = 0;
    while (guard++ < 16 && current && !seen.has(current)) {
      seen.add(current);
      const profile = profiles.get(current);
      if (!profile || profile.isSubAccount !== true || !profile.parentAccount) break;
      const parent = textOf(profile.parentAccount);
      if (!profiles.has(parent)) break;
      current = parent;
    }
    rootCache.set(original, current);
    return current;
  };

  const rootsByName = new Map<string, Set<string>>();
  const rootsByNo = new Map<string, Set<string>>();
  const addRoot = (map: Map<string, Set<string>>, key: any, root: string) => {
    const value = textOf(key);
    if (!value || !root) return;
    if (!map.has(value)) map.set(value, new Set());
    map.get(value)!.add(root);
  };
  profiles.forEach((profile) => {
    const root = rootOfUsername(profile.username) || textOf(profile.username);
    if (!root) return;
    [profile.companyName, profile.companyShortName].forEach(name => addRoot(rootsByName, name, root));
    addRoot(rootsByNo, profile.companyNo || profile.companyShortName, root);
  });

  const renameChain = new Map<string, string>();
  try {
    const row = await store.getDataset('company_renames');
    const rows = row ? JSON.parse(row.dataset_json || '[]') : [];
    (Array.isArray(rows) ? rows : [])
      .slice()
      .sort((a, b) => (Number(a?.ts) || 0) - (Number(b?.ts) || 0))
      .forEach((rename: any) => {
        const oldName = textOf(rename?.oldName);
        const newName = textOf(rename?.newName);
        if (!oldName || !newName || oldName === newName) return;
        renameChain.forEach((value, key) => {
          if (value === oldName) renameChain.set(key, newName);
        });
        renameChain.set(oldName, newName);
        const root = rootOfUsername(rename?.username);
        if (root) {
          addRoot(rootsByName, oldName, root);
          addRoot(rootsByName, newName, root);
        }
      });
  } catch {
    // 改名链缺失时仍按账号/编号和当前唯一名称匹配。
  }

  const foldName = (raw: any): string => {
    let value = textOf(raw);
    let guard = 0;
    while (value && renameChain.has(value) && guard++ < 16) value = renameChain.get(value) || value;
    return value;
  };
  const uniqueRoot = (roots?: Set<string>): string => roots && roots.size === 1 ? Array.from(roots)[0] : '';
  const uniqueRootForName = (raw: any): string => {
    const value = textOf(raw);
    if (!value) return '';
    return uniqueRoot(rootsByName.get(value))
      || uniqueRoot(rootsByName.get(foldName(value)));
  };
  const uniqueRootForNo = (raw: any): string => {
    const value = textOf(raw);
    return value ? uniqueRoot(rootsByNo.get(value)) : '';
  };
  const identity = (party: PartyParts): string => {
    const byUsername = rootOfUsername(party?.username);
    if (byUsername) return `u:${byUsername}`;
    const byNo = uniqueRootForNo(party?.no);
    if (byNo) return `u:${byNo}`;
    const name = textOf(party?.name);
    if (!name) return '';
    const byName = uniqueRootForName(name);
    return byName ? `u:${byName}` : `n:${foldName(name) || name}`;
  };
  const currentName = (rootOrName: any): string => {
    const root = rootOfUsername(rootOrName) || uniqueRootForName(rootOrName);
    const profile = root ? profiles.get(root) : null;
    return textOf(profile?.companyName) || foldName(rootOrName) || textOf(rootOrName);
  };
  const noOf = (rootOrName: any): string => {
    const root = rootOfUsername(rootOrName) || uniqueRootForName(rootOrName);
    const profile = root ? profiles.get(root) : null;
    return textOf(profile?.companyNo || profile?.companyShortName);
  };
  return { identity, uniqueRootForName, rootOfUsername, currentName, noOf };
}

const paymentYuan = (row: any): number => {
  if (row?.amountCents !== undefined && row?.amountCents !== null) return money(num(row.amountCents) / 100);
  return money(row?.amount);
};

const isOccupyingCustomerOrder = (row: any): boolean => {
  if (!row || textOf(row.auditStatus) === '已取消') return false;
  const status = textOf(row.orderStatus);
  if (!status || ['待付款', '已发货', '已完成', '已取消'].includes(status)) return false;
  return textOf(row.payMethod) === '余额支付'
    || textOf(row.orderTags).includes('余额支付')
    || textOf(row.orderTag).includes('余额支付');
};
const monthOf = (value: any): string => {
  const text = String(value || '');
  const direct = text.match(/^(\d{4})[-/](\d{2})/);
  if (direct) return `${direct[1]}-${direct[2]}`;
  const date = new Date(text.replace(/\//g, '-'));
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};
const dayOf = (value: any): string => {
  const text = String(value || '');
  const direct = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (direct) return `${direct[1]}-${direct[2]}-${direct[3]}`;
  const date = new Date(text.replace(/\//g, '-'));
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const recentMonths = (count: number): string[] => {
  const now = new Date();
  const out: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    out.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`);
  }
  return out;
};
const currentMonth = (): string => recentMonths(1)[0];
const lastMonth = (): string => recentMonths(2)[0];
const currentDay = (): string => dayOf(new Date());

/**
 * 销售口径订单（首页 KPI 与老板看板共用同一判定，不得再各拼一套状态白名单）：
 * 只排除已取消（含审核层取消）与待付款，其余订单一律计入销售。
 */
export const isSaleCountedOrder = (row: any): boolean => {
  if (!row) return false;
  const status = textOf(row.orderStatus);
  if (status === '已取消' || status === '待付款') return false;
  return textOf(row.auditStatus) !== '已取消';
};
/**
 * 订单口径的月度销售：金额取 productAmount（即订单管理列表「货品总额」列），
 * 归月按付款时间优先、无付款时间回退创建时间，与首页趋势图同一时间轴。
 */
export function monthOrderSales(rows: any[], month: string): { amount: number; count: number } {
  let amount = 0;
  let count = 0;
  (rows || []).forEach((order: any) => {
    if (!isSaleCountedOrder(order)) return;
    if (monthOf(order.payTime || order.createTime || order.date) !== month) return;
    amount += num(order.productAmount);
    count += 1;
  });
  return { amount: money(amount), count };
}

export async function customerCreditSummary(owner: string) {
  const index = await buildServerPartyIndex();
  const [profiles, boundRows, archiveRows, adjustmentRows, sources] = await Promise.all([
    listCustomerProfiles(owner).then(recordsOf),
    listBoundPurchasers(owner).then(recordsOf),
    listCustomerArchives(owner).then(recordsOf),
    listCustomerCreditAdj(owner).then(recordsOf),
    loadAnalyticsSources(owner, ['customerBills', 'receipts', 'orders'], { fresh: true }),
  ]);
  // 历史收款凭证仍内嵌 Base64 时先迁入图片空间，再重新读一次收款台账，保证明细接口只返回图片地址。
  if ((sources.receipts || []).some((receipt: any) =>
    /^data:image\//i.test(String(receipt?.voucher || '').trim())
    || /^data:image\//i.test(String(receipt?.screenshot || '').trim()))) {
    const migrated = await migrateLegacyCustomerReceiptVouchers(owner).catch(() => ({ migrated: 0 }));
    if (migrated.migrated > 0) {
      const refreshed = await loadAnalyticsSources(owner, ['receipts'], { fresh: true }).catch(() => null);
      if (Array.isArray(refreshed?.receipts)) sources.receipts = refreshed.receipts;
    }
  }

  type Party = {
    identity: string;
    customerIds: Set<string>;
    customerUsernames: Set<string>;
    customerNos: Set<string>;
    customerNames: Set<string>;
    active: boolean;
    profileCredit?: number;
    boundCredit?: number;
  };
  const parties = new Map<string, Party>();
  const ensureParty = (party: PartyParts & { id?: any }, active = true): Party => {
    const identity = index.identity(party) || `id:${textOf(party.id)}`;
    if (!parties.has(identity)) {
      parties.set(identity, {
        identity,
        customerIds: new Set(),
        customerUsernames: new Set(),
        customerNos: new Set(),
        customerNames: new Set(),
        active,
      });
    }
    const value = parties.get(identity)!;
    // 在册种子先置 active，归档主体在下方统一压制（归档判定晚于本函数所有调用）
    if (active) value.active = true;
    const id = textOf(party.id);
    const username = textOf(party.username);
    const no = textOf(party.no);
    const name = textOf(party.name);
    if (id) value.customerIds.add(id);
    if (username) value.customerUsernames.add(username);
    if (no) value.customerNos.add(no);
    if (name) value.customerNames.add(name);
    return value;
  };

  for (const profile of profiles) {
    const party = ensureParty({
      id: profile.id || profile.key,
      username: profile.purchaserUsername,
      no: profile.purchaserNo,
      name: profile.name || profile.customerName,
    });
    const customerCode = textOf(profile.customerCode);
    if (customerCode) party.customerIds.add(customerCode);
    if (profile.credit !== undefined && profile.credit !== null) {
      party.profileCredit = num(profile.credit);
    }
  }
  for (const bound of boundRows) {
    const party = ensureParty({
      id: bound.id || bound.key,
      username: bound.purchaserUsername,
      no: bound.purchaserNo,
      name: bound.purchaserName,
    });
    const customerCode = textOf(bound.customerCode);
    if (customerCode) party.customerIds.add(customerCode);
    if (bound.credit !== undefined && bound.credit !== null) {
      party.boundCredit = num(bound.credit);
    } else if (bound.customerId) {
      const linked = profiles.find(profile => textOf(profile.id || profile.key) === textOf(bound.customerId));
      if (linked && linked.credit !== undefined && linked.credit !== null) {
        party.profileCredit = num(linked.credit);
      }
    }
  }
  // 归档主体也入册现算，但只进 archivedRows：归档客户不在客户列表显示，其欠款在
  // 「已归档客户」页签按同一口径给数，避免该列继续吃各端上传的按名称派生旧快照
  const archivedIdentities = new Set<string>();
  for (const archive of archiveRows) {
    const profile: any = archive.snapshot?.directProfile || {};
    const bound: any = archive.snapshot?.boundRow || {};
    const username = textOf(archive.username || profile.purchaserUsername || bound.purchaserUsername);
    const no = textOf(archive.no || profile.purchaserNo || bound.purchaserNo);
    const name = textOf(archive.name || bound.purchaserName || profile.name || profile.customerName);
    if (!username && !no && !name) continue;
    const archivedParty = ensureParty({ id: profile.id || profile.key, username, no, name }, false);
    [profile.customerCode, bound.customerCode].forEach((code: any) => {
      const value = textOf(code);
      if (value) archivedParty.customerIds.add(value);
    });
    archivedIdentities.add(archivedParty.identity);
  }
  // 归档命中即无条件压制：与前端 customerArchive.archiveActiveForParty「不做时间戳让位」同语义。
  // 归档条目只能由「恢复」或新合作批准写点显式解除，所以同主体仍留在档案表/绑定表时也必须移出
  // 在册口径——历史上这里按「在册优先」放行，导致用户归档成功的客户继续计入客户欠款总和。
  parties.forEach((party) => {
    if (archivedIdentities.has(party.identity)) party.active = false;
  });

  // 一个客户 ID / 客户编码只允许指向一个主体；脏数据中出现多主体共用同一 ID 时
  // 标记为歧义并直接排除，绝不按遍历顺序 find-last 错并到其中一个客户。
  const identityByCustomerId = new Map<string, string>();
  parties.forEach((party) => {
    party.customerIds.forEach((id) => {
      if (!identityByCustomerId.has(id)) {
        identityByCustomerId.set(id, party.identity);
      } else if (identityByCustomerId.get(id) !== party.identity) {
        identityByCustomerId.set(id, '');
      }
    });
  });

  // 本租户内的软凭证索引：历史账单/收款可能只带旧名称，或旧 customerId 已不存在。
  // 仅在「本租户主体集合内唯一命中」时才按名称兜底；显式账号/编号则始终是硬凭证，
  // 指向其他账号或无法解析时不允许再按名称错并。
  const identitiesByUsername = new Map<string, Set<string>>();
  const identitiesByNo = new Map<string, Set<string>>();
  const identitiesByName = new Map<string, Set<string>>();
  const addLookup = (map: Map<string, Set<string>>, raw: any, identity: string) => {
    const key = textOf(raw);
    if (!key || !identity) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key)!.add(identity);
  };
  parties.forEach((party) => {
    party.customerUsernames.forEach(username => addLookup(identitiesByUsername, username, party.identity));
    party.customerNos.forEach(no => addLookup(identitiesByNo, no, party.identity));
    party.customerNames.forEach((name) => {
      addLookup(identitiesByName, name, party.identity);
      const folded = textOf(index.currentName(name));
      if (folded) addLookup(identitiesByName, folded, party.identity);
    });
  });
  const uniquePartyIn = (map: Map<string, Set<string>>, raw: any): string => {
    const key = textOf(raw);
    if (!key) return '';
    const matches = map.get(key);
    return matches && matches.size === 1 ? Array.from(matches)[0] : '';
  };

  const identityOfCustomerRow = (row: any): string => {
    // 1) 客户 ID / 客户编码是历史行最高优先级锚点。收款改名后名称仍是旧名，
    //    但 customerId 正确时必须归回该 ID 对应主体。
    for (const rawId of [row?.customerId, row?.customerCode]) {
      const id = textOf(rawId);
      if (id && identityByCustomerId.has(id)) {
        return identityByCustomerId.get(id) || '';
      }
    }

    // 2) 账号 / 公司编号是平台硬凭证。只要本租户或全平台能解析，就必须按凭证归属；
    //    即使不属于本租户主体集合也返回该身份（后续 add 会忽略），防止按同名落到本租户客户。
    const username = textOf(row?.customerUsername);
    const no = textOf(row?.customerNo);
    const credentialMatches = new Set<string>();
    if (username) {
      const local = uniquePartyIn(identitiesByUsername, username);
      if (local) credentialMatches.add(local);
      const root = index.rootOfUsername(username);
      if (root) credentialMatches.add(`u:${root}`);
    }
    if (no) {
      const local = uniquePartyIn(identitiesByNo, no);
      if (local) credentialMatches.add(local);
      const global = index.identity({ no });
      if (global) credentialMatches.add(global);
    }
    if (credentialMatches.size === 1) return Array.from(credentialMatches)[0];
    if (credentialMatches.size > 1) return '';
    if (username || no) return '';

    // 3) 仅无任何显式凭证的历史行（如旧额度调整、手工订单 MC000007）才按名称兜底。
    //    只在当前租户主体内唯一匹配；同名多主体保持未归属，避免串账。
    const name = textOf(row?.customerName);
    if (!name) return '';
    const localName = uniquePartyIn(identitiesByName, name)
      || uniquePartyIn(identitiesByName, textOf(index.currentName(name)));
    if (localName) return localName;
    const globalName = index.identity({ name });
    return globalName && parties.has(globalName) ? globalName : '';
  };

  const purchase = new Map<string, number>();
  const received = new Map<string, number>();
  const occupied = new Map<string, number>();
  const receiptRecords = new Map<string, any[]>();
  const occupyingOrders = new Map<string, any[]>();
  const add = (map: Map<string, number>, identity: string, amount: number) => {
    if (!identity || !parties.has(identity)) return;
    map.set(identity, money((map.get(identity) || 0) + amount));
  };

  (sources.customerBills || []).forEach((bill: any) => {
    if (bill?.voided) return;
    add(purchase, identityOfCustomerRow(bill), num(bill?.totalAmount));
  });
  (sources.receipts || []).forEach((receipt: any) => {
    if (receipt?.voided) return; // 管理员撤销后的收款台账行仅保留审计，不计入已收款与收款明细
    const identity = identityOfCustomerRow(receipt);
    if (!identity || !parties.has(identity)) return;
    add(received, identity, num(receipt?.amount));
    if (!receiptRecords.has(identity)) receiptRecords.set(identity, []);
    receiptRecords.get(identity)!.push({
      key: textOf(receipt?.key || receipt?.id),
      receiptNo: textOf(receipt?.receiptNo) || '-',
      date: textOf(receipt?.date || receipt?.createdAt),
      amount: money(receipt?.amount),
      account: textOf(receipt?.account) || '-',
      voucher: textOf(receipt?.voucher || receipt?.screenshot),
      source: '手工登记',
    });
  });
  (sources.orders || []).forEach((order: any) => {
    if (!isOccupyingCustomerOrder(order)) return;
    const identity = identityOfCustomerRow(order);
    if (!identity || !parties.has(identity)) return;
    add(occupied, identity, num(order?.productAmount));
    if (!occupyingOrders.has(identity)) occupyingOrders.set(identity, []);
    occupyingOrders.get(identity)!.push({
      orderId: textOf(order?.id || order?.key),
      orderStatus: textOf(order?.orderStatus),
      amount: money(order?.productAmount),
      orderSource: textOf(order?.orderSource) || '手工新增',
      payMethod: textOf(order?.payMethod) || '-',
      createTime: textOf(order?.createTime),
    });
  });

  const adjustmentFor = (party: Party): number => {
    let net = 0;
    adjustmentRows.forEach((row: any) => {
      // 与账单/收款/订单共用同一归属解析：正确 customerId 优先；旧 ID 已无对应档案且
      // 无账号/编号凭证时，才允许按本租户唯一客户名称归回主体。
      if (identityOfCustomerRow(row) !== party.identity) return;
      const amount = num(row?.amount);
      net += textOf(row?.type) === 'increase' ? amount : -amount;
    });
    return money(net);
  };

  const allRows = Array.from(parties.values()).map((party) => {
    const purchaseAmount = purchase.get(party.identity) || 0;
    const receivedAmount = received.get(party.identity) || 0;
    const orderOccupied = occupied.get(party.identity) || 0;
    const baseCredit = party.boundCredit !== undefined
      ? party.boundCredit
      : (party.profileCredit !== undefined ? party.profileCredit : 0);
    const creditAdjustment = adjustmentFor(party);
    const effectiveCredit = money(baseCredit + creditAdjustment);
    const dueAmount = money(purchaseAmount - receivedAmount);
    const root = party.identity.startsWith('u:') ? party.identity.slice(2) : '';
    const fallbackName = Array.from(party.customerNames)[0] || '';
    return {
      identity: party.identity,
      archived: !party.active,
      customerId: Array.from(party.customerIds)[0] || '',
      customerIds: Array.from(party.customerIds),
      customerUsername: Array.from(party.customerUsernames)[0] || '',
      customerUsernames: Array.from(party.customerUsernames),
      customerNo: Array.from(party.customerNos)[0] || '',
      customerNos: Array.from(party.customerNos),
      customerName: root ? index.currentName(root) : fallbackName,
      customerNames: Array.from(party.customerNames),
      purchaseAmount,
      receivedAmount,
      dueAmount,
      orderOccupied,
      baseCredit: money(baseCredit),
      creditAdjustment,
      effectiveCredit,
      remainingCredit: money(effectiveCredit + receivedAmount - purchaseAmount - orderOccupied),
      receiptRecords: (receiptRecords.get(party.identity) || [])
        .slice()
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
      occupyingOrders: (occupyingOrders.get(party.identity) || [])
        .slice()
        .sort((a, b) => String(b.createTime || '').localeCompare(String(a.createTime || ''))),
    };
  });
  const byCustomerName = (a: { customerName: string }, b: { customerName: string }) => (
    a.customerName.localeCompare(b.customerName, 'zh-CN')
  );
  // rows 只含在册主体（客户列表顶部总额、首页与老板看板欠款均取此集），
  // archivedRows 是同一批现算结果的归档分区，供「已归档客户」页签取数
  const rows = allRows.filter(row => !row.archived).sort(byCustomerName);
  const archivedRows = allRows.filter(row => row.archived).sort(byCustomerName);

  return {
    generatedAt: new Date().toISOString(),
    rows,
    archivedRows,
    totals: {
      purchaseAmount: money(rows.reduce((sum, row) => sum + row.purchaseAmount, 0)),
      receivedAmount: money(rows.reduce((sum, row) => sum + row.receivedAmount, 0)),
      dueAmount: money(rows.reduce((sum, row) => sum + row.dueAmount, 0)),
      orderOccupied: money(rows.reduce((sum, row) => sum + row.orderOccupied, 0)),
    },
  };
}

/** 供应商名称归一化：去零宽字符 + NFKC + trim，供目录名称与账单/付款名称同口径匹配。 */
function normSupplierName(value: any): string {
  return String(value == null ? '' : value)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .normalize('NFKC')
    .trim();
}

async function buildSupplierPaySummary(owner: string) {
  const index = await buildServerPartyIndex();
  const [directoryRows, sources] = await Promise.all([
    listSupplierDirectory(owner).then(recordsOf),
    loadAnalyticsSources(
      owner,
      ['purchaserBills', 'supplierPayments', 'purchaserPushedOrders'],
      { fresh: true },
    ),
  ]);

  type Supplier = {
    identity: string;
    supplierIds: Set<string>;
    supplierUsernames: Set<string>;
    supplierNos: Set<string>;
    /** 供应商编码（采购商列表自动发号、全系统唯一）：未建立合作的同名供应商只能靠它归属 */
    supplierCodes: Set<string>;
    supplierNames: Set<string>;
    listed: boolean;
  };
  const suppliers = new Map<string, Supplier>();
  const ensureSupplier = (party: PartyParts & { id?: any; code?: any }, listed = false, forceIdentity = ''): Supplier => {
    const identity = forceIdentity || index.identity(party) || `id:${textOf(party.id)}`;
    if (!suppliers.has(identity)) {
      suppliers.set(identity, {
        identity,
        supplierIds: new Set(),
        supplierUsernames: new Set(),
        supplierNos: new Set(),
        supplierCodes: new Set(),
        supplierNames: new Set(),
        listed: false,
      });
    }
    const supplier = suppliers.get(identity)!;
    const id = textOf(party.id);
    const username = textOf(party.username);
    const no = textOf(party.no);
    const code = textOf(party.code);
    const name = textOf(party.name);
    if (id) supplier.supplierIds.add(id);
    if (username) supplier.supplierUsernames.add(username);
    if (no) supplier.supplierNos.add(no);
    if (code) supplier.supplierCodes.add(code);
    if (name) supplier.supplierNames.add(name);
    if (listed) supplier.listed = true;
    return supplier;
  };

  // 编码锚定目录条目（无平台凭证、仅有编码）的「归一化名称 -> 身份」映射：
  // 历史账单/付款行未带编码时按名称唯一命中这类条目即可正确归属。
  // 展示行优先：同名多条编码锚定条目时，仅当恰好一条是列表页展示行
  // （状态 approved/pending/terminating/terminated）才归属——钱要落在用户看得见的行上；
  // 展示行 0 条或 ≥2 条记 '' 表示歧义不归属（遗留/归档等非展示行同名不参与）。
  const codeAnchoredCandidates = new Map<string, Array<{ identity: string; listed: boolean }>>();
  directoryRows.forEach((row: any) => {
    const code = textOf(row.supplierCode);
    const hasCred = !!(textOf(row.supplierUsername) || textOf(row.supplierNo));
    // 与 buildSnapshot 供应商列表同口径：已被关系视图软隐藏/终止替换的旧镜像行不再算展示行，
    // 否则列表看不到该行，但首页/统计卡仍把它的采购与欠款算进总额。
    const listed = row?.hiddenForBuyer !== true
      && row?._relationHidden !== true
      && ['approved', 'pending', 'terminating', 'terminated'].includes(textOf(row.cooperationStatus || row.status));
    // 无平台凭证但已发编码的条目（未建立合作的供应商）：以编码为身份锚。
    // 否则两条同名条目会折叠进同一个 n:名称 实体，编码也就失去了区分意义；
    // 已建立合作的条目仍用账号身份（后续该条获得凭证时，编码→身份映射自然跟着指到新身份，历史行不会分裂）
    const forcedIdentity = (!hasCred && code) ? `c:${code}` : '';
    const sup = ensureSupplier({
      id: row.id || row.key,
      username: row.supplierUsername,
      no: row.supplierNo,
      code,
      name: row.supplierName || row.name,
    }, listed, forcedIdentity);
    if (sup.identity.startsWith('c:')) {
      const nm = normSupplierName(row.supplierName || row.name);
      if (nm) {
        const list = codeAnchoredCandidates.get(nm) || [];
        list.push({
          identity: sup.identity,
          listed,
        });
        codeAnchoredCandidates.set(nm, list);
      }
    }
  });
  const codeAnchoredIdentityByName = new Map<string, string>();
  codeAnchoredCandidates.forEach((list, nm) => {
    const listedIds = Array.from(new Set(list.filter(x => x.listed).map(x => x.identity)));
    if (listedIds.length === 1) { codeAnchoredIdentityByName.set(nm, listedIds[0]); return; }
    const allIds = Array.from(new Set(list.map(x => x.identity)));
    codeAnchoredIdentityByName.set(nm, allIds.length === 1 ? allIds[0] : '');
  });
  const identityBySupplierId = new Map<string, string>();
  suppliers.forEach((supplier) => {
    supplier.supplierIds.forEach(id => identityBySupplierId.set(id, supplier.identity));
  });
  const supplierIdentityOf = (row: any): string => index.identity({
    username: row?.supplierUsername,
    no: row?.supplierNo,
    name: row?.supplierName || row?.supplier || row?.supplierCompany,
  }) || identityBySupplierId.get(textOf(row?.supplierId)) || '';

  // 付款台账历史行只存供应商名称（无账号/编号）：平台存在同名独立账号时，
  // 名称行会被全局名称解析判歧义而归进 n:名称 实体，与目录的 u:账号 实体分裂，
  // 该供应商的已付货款明细与合计永远查不到这笔（实测 FK20261213001 即此）。
  // 用「本所有者目录」做二次归属：目录内名称唯一命中一个带凭证实体才归属，
  // 命中多个或零个则保持原归类，绝不跨主体错并。
  const directoryIdentityByName = new Map<string, string>();
  suppliers.forEach((supplier) => {
    if (!supplier.supplierUsernames.size && !supplier.supplierNos.size) return;
    supplier.supplierNames.forEach((name) => {
      const prev = directoryIdentityByName.get(name);
      if (prev === undefined) directoryIdentityByName.set(name, supplier.identity);
      else if (prev !== supplier.identity) directoryIdentityByName.set(name, '');
    });
  });
  const directoryCredByName = (row: any): { username: string; no: string } => {
    if (textOf(row?.supplierUsername) || textOf(row?.supplierNo) || textOf(row?.supplierId)) return { username: '', no: '' };
    const identity = directoryIdentityByName.get(textOf(row?.supplierName || row?.supplier));
    const dir = identity ? suppliers.get(identity) : null;
    if (!dir) return { username: '', no: '' };
    return {
      username: Array.from(dir.supplierUsernames)[0] || '',
      no: Array.from(dir.supplierNos)[0] || '',
    };
  };

  // ============ 供应商编码层（优先级高于账号/编号/名称）============
  // 未建立合作的供应商在平台没有账号也没有公司编号，两家公司同名时无论按名称还是按身份键
  // 都无法分辨，账单/付款会归到同一家。采购商列表给每条供应商发了全系统唯一的编码并随单落库，
  // 因此：行上带编码时**只认编码**——编码在本所有者目录里 → 归该主体；不在 → 不归任何目录主体
  // （独立成 c:<编码> 实体，金额仍可见但不会串到同名供应商头上）。
  // 目录里一个编码都还没回填时（存量未水合）不启用本层，退回凭证+名称口径，避免把全部汇总算成 0。
  const identityBySupplierCode = new Map<string, string>();
  suppliers.forEach((supplier) => {
    supplier.supplierCodes.forEach((code) => {
      const prev = identityBySupplierCode.get(code);
      if (prev === undefined) identityBySupplierCode.set(code, supplier.identity);
      else if (prev !== supplier.identity) identityBySupplierCode.set(code, '');
    });
  });
  const codeLayerOn = Array.from(identityBySupplierCode.values()).some(Boolean);
  type SupplierCodeHit = { kind: 'none' } | { kind: 'hit'; identity: string } | { kind: 'miss'; code: string };
  const supplierCodeHit = (row: any): SupplierCodeHit => {
    if (!codeLayerOn) return { kind: 'none' };
    const code = textOf(row?.supplierCode);
    if (!code) return { kind: 'none' };
    const identity = identityBySupplierCode.get(code);
    // 目录内编码撞号（理论上不可能）按「不在目录」处理：宁可不归，也绝不猜一家
    return identity ? { kind: 'hit', identity } : { kind: 'miss', code };
  };

  const purchase = new Map<string, number>();
  const paid = new Map<string, { amount: number; count: number }>();
  const occupied = new Map<string, number>();
  const paymentRecords = new Map<string, any[]>();
  const occupyingOrders = new Map<string, any[]>();
  const addPurchase = (identity: string, amount: number) => {
    if (!identity || !suppliers.has(identity)) return;
    purchase.set(identity, money((purchase.get(identity) || 0) + amount));
  };

  (sources.purchaserBills || []).forEach((bill: any) => {
    if (bill?.voided) return;
    const codeHit = supplierCodeHit(bill);
    if (codeHit.kind === 'hit') { addPurchase(codeHit.identity, num(bill?.totalAmount)); return; }
    // 编码不在本所有者目录：这张账单不属于本方任何供应商，绝不按名称并入同名供应商
    if (codeHit.kind === 'miss') return;
    // 历史账单未带编码：按名称唯一命中编码锚定目录条目归属（同名歧义不归属，仍退回原口径）
    const anchored = codeAnchoredIdentityByName.get(normSupplierName(bill?.supplier || bill?.supplierName)) || '';
    if (anchored) { addPurchase(anchored, num(bill?.totalAmount)); return; }
    const identity = supplierIdentityOf(bill);
    if (identity) {
      ensureSupplier({
        id: bill?.supplierId,
        username: bill?.supplierUsername,
        no: bill?.supplierNo,
        code: bill?.supplierCode,
        name: bill?.supplier || bill?.supplierName,
      });
      addPurchase(identity, num(bill?.totalAmount));
    }
  });
  (sources.supplierPayments || []).forEach((row: any) => {
    // 撤销支付后的台账行保留用作审计，但不再计入已付货款与明细。
    if (row?.voided) return;
    const codeHit = supplierCodeHit(row);
    const cred = codeHit.kind === 'none' ? directoryCredByName(row) : { username: '', no: '' };
    const anchoredPay = codeHit.kind === 'none'
      ? (codeAnchoredIdentityByName.get(normSupplierName(row?.supplierName || row?.supplier)) || '')
      : '';
    const supplier = codeHit.kind === 'hit'
      ? suppliers.get(codeHit.identity)!
      : (codeHit.kind === 'miss'
        // 台账行的编码不在本目录 → 独立实体（保留金额可见，不串到同名供应商头上）
        ? ensureSupplier({ name: row?.supplierName || row?.supplier, code: codeHit.code }, false, `c:${codeHit.code}`)
        : (anchoredPay && suppliers.has(anchoredPay)
          ? suppliers.get(anchoredPay)!
          : ensureSupplier({
            id: row?.supplierId,
            username: row?.supplierUsername || cred.username,
            no: row?.supplierNo || cred.no,
            code: row?.supplierCode,
            name: row?.supplierName || row?.supplier,
          })));
    const value = paid.get(supplier.identity) || { amount: 0, count: 0 };
    value.amount = money(value.amount + paymentYuan(row));
    value.count += 1;
    paid.set(supplier.identity, value);
    if (!paymentRecords.has(supplier.identity)) paymentRecords.set(supplier.identity, []);
    paymentRecords.get(supplier.identity)!.push({
      key: textOf(row?.key || row?.id),
      supplierName: textOf(row?.supplierName || row?.supplier),
      supplierUsername: textOf(row?.supplierUsername),
      supplierNo: textOf(row?.supplierNo),
      supplierCode: textOf(row?.supplierCode),
      amount: paymentYuan(row),
      bankAccount: textOf(row?.bankAccount),
      bankAccountKey: textOf(row?.bankAccountKey),
      bankName: textOf(row?.bankName),
      bankAccountNo: textOf(row?.bankAccountNo),
      screenshot: textOf(row?.screenshot),
      payDate: textOf(row?.payDate || row?.createdAt),
      operator: textOf(row?.operator),
      createdAt: textOf(row?.createdAt),
      paymentRequestKey: textOf(row?.paymentRequestKey),
      requestNo: textOf(row?.requestNo),
      dailyBookKey: textOf(row?.dailyBookKey),
      bankTxnSourceKey: textOf(row?.bankTxnSourceKey),
      autoEntrySourceKey: textOf(row?.autoEntrySourceKey),
      receiptInboxPaymentKey: textOf(row?.receiptInboxPaymentKey),
      debitSubject: textOf(row?.debitSubject),
      creditSubject: textOf(row?.creditSubject),
    });
  });

  (sources.purchaserPushedOrders || []).forEach((row: any) => {
    if (textOf(row?.status) !== '已推送') return;
    const purchaserRoot = index.rootOfUsername(row?.purchaserUsername || row?.purchaserOwner);
    if (!purchaserRoot || purchaserRoot !== owner) return;
    const supplier = ensureSupplier({
      id: row?.supplierId,
      username: row?.supplierUsername,
      no: row?.supplierNo,
      name: row?.supplierCompany || row?.supplierName,
    });
    const amount = money(row?.totalAmount ?? row?.productAmount);
    occupied.set(supplier.identity, money((occupied.get(supplier.identity) || 0) + amount));
    if (!occupyingOrders.has(supplier.identity)) occupyingOrders.set(supplier.identity, []);
    let items = row?.items;
    if (typeof items === 'string') {
      try { items = JSON.parse(items); } catch { items = []; }
    }
    const detail = {
      key: textOf(row?.key || row?.id),
      id: textOf(row?.id || row?.key),
      items: Array.isArray(items) ? items : [],
      totalAmount: amount,
      pushTime: textOf(row?.pushTime || row?.createdAt || row?.createTime),
    };
    const existing = occupyingOrders.get(supplier.identity)!;
    if (!existing.some(item => item.key && item.key === detail.key)) existing.push(detail);
  });

  const supplierCredit = async (supplier: Supplier): Promise<{
    baseCredit: number;
    creditAdjustment: number;
    effectiveCredit: number;
    creditSource: string;
  }> => {
    const usernameRoot = Array.from(supplier.supplierUsernames)
      .map(username => index.rootOfUsername(username))
      .find(Boolean) || '';
    const resolvedIdentity = usernameRoot
      ? `u:${usernameRoot}`
      : index.identity({
        no: Array.from(supplier.supplierNos)[0],
        name: Array.from(supplier.supplierNames)[0],
      });
    const supplierRoot = usernameRoot || (resolvedIdentity.startsWith('u:') ? resolvedIdentity.slice(2) : '');
    if (!supplierRoot || supplierRoot === owner) {
      return { baseCredit: 0, creditAdjustment: 0, effectiveCredit: 0, creditSource: 'unresolved' };
    }
    const buyerIdentity = index.identity({ username: owner, name: index.currentName(owner) });
    const [supplierProfiles, supplierBoundRows, supplierAdjustments] = await Promise.all([
      listCustomerProfiles(supplierRoot).then(recordsOf),
      listBoundPurchasers(supplierRoot).then(recordsOf),
      listCustomerCreditAdj(supplierRoot).then(recordsOf),
    ]);
    const bound = supplierBoundRows.find(row => index.identity({
      username: row?.purchaserUsername,
      no: row?.purchaserNo,
      name: row?.purchaserName,
    }) === buyerIdentity);
    const profile = supplierProfiles.find(row => index.identity({
      username: row?.purchaserUsername,
      no: row?.purchaserNo,
      name: row?.name || row?.customerName,
    }) === buyerIdentity)
      || (bound?.customerId
        ? supplierProfiles.find(row => textOf(row?.id || row?.key) === textOf(bound.customerId))
        : null);
    if (!bound && !profile) {
      return { baseCredit: 0, creditAdjustment: 0, effectiveCredit: 0, creditSource: 'unlinked' };
    }
    const ids = new Set<string>([
      textOf(bound?.id),
      textOf(bound?.key),
      textOf(profile?.id),
      textOf(profile?.key),
    ].filter(Boolean));
    let baseCredit = 0;
    let creditSource = 'customer';
    if (bound && bound.credit !== undefined && bound.credit !== null) {
      baseCredit = num(bound.credit);
      creditSource = 'bound';
    } else if (profile && profile.credit !== undefined && profile.credit !== null) {
      baseCredit = num(profile.credit);
      creditSource = 'customer';
    }
    const creditAdjustment = money(supplierAdjustments.reduce((sum: number, row: any) => {
      const rowId = textOf(row?.customerId);
      const rowIdentity = index.identity({
        username: row?.customerUsername,
        no: row?.customerNo,
        name: row?.customerName,
      });
      if (!(rowId && ids.has(rowId)) && rowIdentity !== buyerIdentity) return sum;
      return sum + (textOf(row?.type) === 'increase' ? num(row?.amount) : -num(row?.amount));
    }, 0));
    return {
      baseCredit: money(baseCredit),
      creditAdjustment,
      effectiveCredit: money(baseCredit + creditAdjustment),
      creditSource,
    };
  };

  const creditEntries = await Promise.all(
    Array.from(suppliers.values()).map(async supplier => [supplier.identity, await supplierCredit(supplier)] as const),
  );
  const creditMap = new Map(creditEntries);
  const summary = Array.from(suppliers.values()).map((supplier) => {
    const purchaseAmount = purchase.get(supplier.identity) || 0;
    const paidInfo = paid.get(supplier.identity) || { amount: 0, count: 0 };
    const dueAmount = money(purchaseAmount - paidInfo.amount);
    const orderOccupied = occupied.get(supplier.identity) || 0;
    const credit = creditMap.get(supplier.identity)!;
    const root = supplier.identity.startsWith('u:') ? supplier.identity.slice(2) : '';
    const fallbackName = Array.from(supplier.supplierNames)[0] || '';
    return {
      identity: supplier.identity,
      supplierId: Array.from(supplier.supplierIds)[0] || '',
      supplierIds: Array.from(supplier.supplierIds),
      supplierUsername: Array.from(supplier.supplierUsernames).map(username => index.rootOfUsername(username) || username)[0] || '',
      supplierUsernames: Array.from(supplier.supplierUsernames),
      supplierNo: Array.from(supplier.supplierNos)[0] || (root ? index.noOf(root) : ''),
      supplierNos: Array.from(supplier.supplierNos),
      supplierCode: Array.from(supplier.supplierCodes)[0] || '',
      supplierCodes: Array.from(supplier.supplierCodes),
      supplierName: root ? index.currentName(root) : fallbackName,
      supplierNames: Array.from(supplier.supplierNames),
      listed: supplier.listed,
      purchaseAmount,
      paidAmount: paidInfo.amount,
      dueAmount,
      paidCount: paidInfo.count,
      orderOccupied,
      baseCredit: credit.baseCredit,
      creditAdjustment: credit.creditAdjustment,
      effectiveCredit: credit.effectiveCredit,
      creditSource: credit.creditSource,
      remainingCredit: money(credit.effectiveCredit - dueAmount - orderOccupied),
      paymentRecords: (paymentRecords.get(supplier.identity) || [])
        .slice()
        .sort((a, b) => String(b.payDate || b.createdAt || '').localeCompare(String(a.payDate || a.createdAt || ''))),
      occupyingOrders: (occupyingOrders.get(supplier.identity) || [])
        .slice()
        .sort((a, b) => String(b.pushTime || '').localeCompare(String(a.pushTime || ''))),
    };
  }).sort((a, b) => a.supplierName.localeCompare(b.supplierName, 'zh-CN'));
  const listedRows = summary.filter(row => row.listed);
  return {
    generatedAt: new Date().toISOString(),
    summary,
    totals: listedRows.reduce((acc, row) => ({
      purchaseAmount: money(acc.purchaseAmount + row.purchaseAmount),
      paidAmount: money(acc.paidAmount + row.paidAmount),
      dueAmount: money(acc.dueAmount + row.dueAmount),
      orderOccupied: money(acc.orderOccupied + row.orderOccupied),
      remainingCredit: money(acc.remainingCredit + row.remainingCredit),
    }), { purchaseAmount: 0, paidAmount: 0, dueAmount: 0, orderOccupied: 0, remainingCredit: 0 }),
  };
}

type SupplierPayFullRow = Awaited<ReturnType<typeof buildSupplierPaySummary>>['summary'][number];
type SupplierPayListRow = Omit<SupplierPayFullRow, 'paymentRecords' | 'occupyingOrders'>;
type SupplierPayLightSummary = {
  generatedAt: string;
  summary: SupplierPayListRow[];
  totals: Awaited<ReturnType<typeof buildSupplierPaySummary>>['totals'];
};

const SUPPLIER_PAY_LIST_CACHE_TTL_MS = 60_000;
const SUPPLIER_PAY_LIST_CACHE_MAX_OWNERS = 200;
const supplierPayListCache = new Map<string, { version: string; expiresAt: number; value: SupplierPayLightSummary }>();
const supplierPayListInflight = new Map<string, { version: string; promise: Promise<SupplierPayLightSummary> }>();

/**
 * 供应商列表统计的版本指纹：覆盖采购账单、付款台账、推送订单、供应商目录、
 * 授信绑定/额度调整以及账号名称来源。任一来源变化都会立即让缓存失效；
 * 版本未变时复用最近一次汇总结果，避免每次轮询都全量重读流水。
 */
async function supplierPayVersion(owner: string): Promise<string> {
  const paymentKey = `supplier_payments_${owner}`;
  const [
    billVersion,
    paymentRecordVersion,
    paymentMirror,
    pushedOrders,
    directoryVersion,
    boundVersion,
    customerVersion,
    registeredUsers,
    companyRenames,
  ] = await Promise.all([
    latestBusinessRecordVersion('purchases', owner).catch(() => 0),
    latestGenericRecordVersion(paymentKey, owner).catch(() => 0),
    store.getDatasetMeta(paymentKey).catch(() => undefined),
    store.getDatasetMeta('purchaser_pushed_orders').catch(() => undefined),
    latestSupplierDirectoryVersion(owner).catch(() => '0:0'),
    latestBoundPurchaserVersion().catch(() => '0:0'),
    latestCustomerCreditVersion().catch(() => ''),
    store.getDatasetMeta('registeredUsers').catch(() => undefined),
    store.getDatasetMeta('company_renames').catch(() => undefined),
  ]);
  return [
    `b:${Number(billVersion) || 0}`,
    `pg:${Number(paymentRecordVersion) || 0}`,
    `pd:${Number(paymentMirror?.updated_at) || 0}`,
    `po:${Number(pushedOrders?.updated_at) || 0}`,
    `dir:${directoryVersion}`,
    `bound:${boundVersion}`,
    `credit:${customerVersion}`,
    `ru:${Number(registeredUsers?.updated_at) || 0}`,
    `rn:${Number(companyRenames?.updated_at) || 0}`,
  ].join('|');
}

function stripSupplierPayDetails(row: SupplierPayFullRow): SupplierPayListRow {
  const { paymentRecords: _paymentRecords, occupyingOrders: _occupyingOrders, ...lightRow } = row;
  return lightRow;
}

function pruneSupplierPayCache(now: number): void {
  supplierPayListCache.forEach((entry, key) => {
    if (entry.expiresAt <= now) supplierPayListCache.delete(key);
  });
  while (supplierPayListCache.size > SUPPLIER_PAY_LIST_CACHE_MAX_OWNERS) {
    const oldest = supplierPayListCache.keys().next().value;
    if (!oldest) break;
    supplierPayListCache.delete(oldest);
  }
}

/**
 * 轻量列表统计：只返回每家供应商的金额/额度标量，不携带付款截图和占用订单明细。
 * 缓存严格绑定数据版本；付款、账单、目录或授信任何变化后都会自动重算。
 */
export async function supplierPaySummaryLight(owner: string): Promise<SupplierPayLightSummary> {
  const version = await supplierPayVersion(owner);
  const now = Date.now();
  const cached = supplierPayListCache.get(owner);
  if (cached && cached.version === version && cached.expiresAt > now) return cached.value;
  const running = supplierPayListInflight.get(owner);
  if (running && running.version === version) return running.promise;

  let promise: Promise<SupplierPayLightSummary>;
  promise = (async () => {
    const full = await buildSupplierPaySummary(owner);
    const value: SupplierPayLightSummary = {
      generatedAt: full.generatedAt,
      summary: full.summary.map(stripSupplierPayDetails),
      totals: full.totals,
    };
    // 若版本在计算期间变化，不写入缓存，下一轮按新指纹重算。
    const afterVersion = await supplierPayVersion(owner).catch(() => version);
    if (afterVersion === version) {
      const expiresAt = Date.now() + SUPPLIER_PAY_LIST_CACHE_TTL_MS;
      supplierPayListCache.set(owner, { version, expiresAt, value });
      pruneSupplierPayCache(Date.now());
    }
    // 列表本身不需要截图；仅当仍有历史 Base64 截图时后台搬到图片空间，后续明细接口直接返回 URL。
    if (hasEmbeddedPaymentScreenshot(full)) {
      void migrateLegacySupplierPaymentScreenshots(owner).then(result => {
        if (result.migrated > 0) supplierPayListCache.delete(owner);
      }).catch(() => undefined);
    }
    return value;
  })().finally(() => {
    if (supplierPayListInflight.get(owner)?.promise === promise) supplierPayListInflight.delete(owner);
  });
  supplierPayListInflight.set(owner, { version, promise });
  return promise;
}

/** 供应商付款/占用明细按需加载：只返回被点击的那一家供应商，且先完成历史截图图片空间化。 */
export async function supplierPayDetail(owner: string, identity: string) {
  const wanted = textOf(identity);
  if (!wanted) return { generatedAt: new Date().toISOString(), supplier: null };
  await migrateLegacySupplierPaymentScreenshots(owner).catch(() => undefined);
  const full = await buildSupplierPaySummary(owner);
  const row = full.summary.find(item => item.identity === wanted);
  if (!row) return { generatedAt: full.generatedAt, supplier: null };
  return {
    generatedAt: full.generatedAt,
    supplier: {
      identity: row.identity,
      supplierId: row.supplierId,
      supplierName: row.supplierName,
      paymentRecords: row.paymentRecords,
      occupyingOrders: row.occupyingOrders,
    },
  };
}

/** 兼容旧调用（Web 兼容接口、小程序、看板/账簿复算）：仍返回完整明细。 */
export async function supplierPaySummary(owner: string) {
  const result = await buildSupplierPaySummary(owner);
  if (hasEmbeddedPaymentScreenshot(result)) {
    void migrateLegacySupplierPaymentScreenshots(owner).then(migrated => {
      if (migrated.migrated > 0) supplierPayListCache.delete(owner);
    }).catch(() => undefined);
  }
  return result;
}

function hasEmbeddedPaymentScreenshot(result: { summary: any[] }): boolean {
  return (result.summary || []).some(row => (Array.isArray(row?.paymentRecords) ? row.paymentRecords : [])
    .some((payment: any) => /^data:image\//i.test(String(payment?.screenshot || '').trim())));
}

const previousMonthOf = (month: string): string => {
  const [year, value] = month.split('-').map(Number);
  if (!year || !value) return '';
  const date = new Date(year, value - 2, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

const localMonthOf = (value: any): string => {
  const direct = String(value || '').replace(/\//g, '-').match(/^(\d{4})-(\d{2})/);
  return direct ? `${direct[1]}-${direct[2]}` : monthOf(value);
};

export async function accountingReport(owner: string, period: string) {
  const selectedPeriod = /^\d{4}-\d{2}$/.test(period) ? period : currentMonth();
  const sources = await loadAnalyticsSources(owner, [
    'ledgerSubjects', 'ledgerEntries', 'ledgerSummarySources', 'ledgerPeriodAmounts',
    'bankAccounts', 'products', 'otherReceivables', 'otherPayables', 'monthEndCheck',
    'dailyBookkeeping', 'salaries',
  ], { fresh: true });
  const subjects: any[] = Array.isArray(sources.ledgerSubjects) ? sources.ledgerSubjects : [];
  const entries: any[] = Array.isArray(sources.ledgerEntries) ? sources.ledgerEntries : [];

  const directions = new Map<string, string>();
  subjects.forEach(subject => directions.set(textOf(subject.code), textOf(subject.direction) || 'debit'));
  const periodBuckets = new Map<string, { debit: number; credit: number }>();
  entries.forEach(entry => {
    const entryPeriod = String(entry?.date || '').slice(0, 7);
    const subjectCode = textOf(entry?.subjectCode);
    if (!entryPeriod || !subjectCode) return;
    const value = periodBuckets.get(subjectCode) || { debit: 0, credit: 0 };
    if (entryPeriod <= selectedPeriod) value.debit += num(entry?.debitAmount);
    if (entryPeriod <= selectedPeriod) value.credit += num(entry?.creditAmount);
    if (entryPeriod < selectedPeriod) {
      // 期初只统计严格早于当前期间的借贷累计。
    }
    periodBuckets.set(subjectCode, value);
  });
  const openingBuckets = new Map<string, { debit: number; credit: number }>();
  entries.forEach(entry => {
    const entryPeriod = String(entry?.date || '').slice(0, 7);
    const subjectCode = textOf(entry?.subjectCode);
    if (!entryPeriod || entryPeriod >= selectedPeriod || !subjectCode) return;
    const value = openingBuckets.get(subjectCode) || { debit: 0, credit: 0 };
    value.debit += num(entry?.debitAmount);
    value.credit += num(entry?.creditAmount);
    openingBuckets.set(subjectCode, value);
  });
  const currentBuckets = new Map<string, { debit: number; credit: number }>();
  entries.forEach(entry => {
    const entryPeriod = String(entry?.date || '').slice(0, 7);
    const subjectCode = textOf(entry?.subjectCode);
    if (entryPeriod !== selectedPeriod || !subjectCode) return;
    const value = currentBuckets.get(subjectCode) || { debit: 0, credit: 0 };
    value.debit += num(entry?.debitAmount);
    value.credit += num(entry?.creditAmount);
    currentBuckets.set(subjectCode, value);
  });

  const snapshotMap = sources.ledgerPeriodAmounts && typeof sources.ledgerPeriodAmounts === 'object'
    ? sources.ledgerPeriodAmounts as Record<string, Record<string, number>>
    : {};
  const priorSnapshots = snapshotMap[previousMonthOf(selectedPeriod)] || {};
  const balanceRows = subjects.map((subject) => {
    const code = textOf(subject.code);
    const direction = directions.get(code) || 'debit';
    const opening = openingBuckets.get(code) || { debit: 0, credit: 0 };
    const current = currentBuckets.get(code) || { debit: 0, credit: 0 };
    const openingBalance = direction === 'debit'
      ? opening.debit - opening.credit
      : opening.credit - opening.debit;
    const closingBalance = direction === 'debit'
      ? openingBalance + current.debit - current.credit
      : openingBalance + current.credit - current.debit;
    return {
      subjectCode: code,
      subjectName: textOf(subject.name),
      category: textOf(subject.category),
      direction,
      openingBalance: money(openingBalance),
      periodDebit: money(current.debit),
      periodCredit: money(current.credit),
      closingBalance: money(closingBalance),
      simpleOpeningBalance: money(num(priorSnapshots[code])),
    };
  }).sort((a, b) => a.subjectCode.localeCompare(b.subjectCode));

  const categoryTotals: Record<string, number> = {};
  balanceRows.forEach(row => {
    categoryTotals[row.category] = money((categoryTotals[row.category] || 0) + row.closingBalance);
  });

  // 应收/应付与老板看板、客户基础信息、供应商列表同源：走服务端主体归集现算
  // （在册主体才算、作废账单不计、预收多付照实冲减），不再读各端上传的派生快照，
  // 也不自行按名称分组采购账单，以免账薄本期金额与上述列表页对不上
  const [ledgerAr, ledgerAp] = await Promise.all([
    customerCreditSummary(owner).then(res => debtTotals(res.rows)),
    supplierPaySummary(owner).then(res => debtTotals((res.summary || []).filter((row: any) => row.listed))),
  ]);
  const ar = ledgerAr.total;
  const ap = ledgerAp.total;
  const stockValue = (type: string) => (sources.products || [])
    .filter((product: any) => product.productType === type)
    .reduce((sum: number, product: any) => sum + num(product.actualStock) * num(product.costPrice), 0);
  const sourceValues = {
    bank: money((sources.bankAccounts || []).reduce((sum: number, bank: any) => sum + num(bank.balance), 0)),
    inventory: money(stockValue('成品')),
    raw: money(stockValue('原材料')),
    semi: money(stockValue('半成品')),
    receivable: money((sources.otherReceivables || []).reduce(
      (sum: number, row: any) => sum + num(row.amount) - num(row.receivedAmount), 0,
    )),
    payable: money((sources.otherPayables || []).reduce(
      (sum: number, row: any) => sum + num(row.amount) - num(row.paidAmount), 0,
    )),
    platform: money((sources.monthEndCheck || [])
      .filter((row: any) => row.calcMonth === selectedPeriod)
      .reduce((sum: number, row: any) => sum
        + num(row.currentBalance) + num(row.pendingAmount) + num(row.adFunds) + num(row.deposit), 0)),
    ar: money(ar),
    ap: money(ap),
    salary: money((sources.salaries || [])
      .filter((row: any) => row.month === selectedPeriod)
      .reduce((sum: number, row: any) => sum + num(row.netPay), 0)),
  };
  const sourceConfig = sources.ledgerSummarySources && typeof sources.ledgerSummarySources === 'object'
    ? sources.ledgerSummarySources as Record<string, any>
    : {};
  const dailyMainOf = (category: any) => {
    const value = textOf(category);
    const index = value.indexOf('-');
    return index > 0 ? value.slice(0, index) : value;
  };
  const dailyRows = sources.dailyBookkeeping || [];
  const summarySourceAmounts: Record<string, number> = {};
  balanceRows.forEach(row => {
    const config = sourceConfig[row.subjectCode];
    const source = textOf(config?.source);
    if (!source) {
      summarySourceAmounts[row.subjectCode] = 0;
    } else if (source === 'manual') {
      summarySourceAmounts[row.subjectCode] = money(config?.manualMonths?.[selectedPeriod]);
    } else if (source === 'daily') {
      const type = row.category === 'revenue' ? '收入' : row.category === 'expense' ? '支出' : '';
      summarySourceAmounts[row.subjectCode] = money(dailyRows
        .filter((daily: any) => !daily.isVoided
          && daily.bookType === type
          && String(daily.bookDate || '').slice(0, 7) === selectedPeriod
          && dailyMainOf(daily.category) === row.subjectName)
        .reduce((sum: number, daily: any) => sum + num(daily.amount), 0));
    } else {
      summarySourceAmounts[row.subjectCode] = money((sourceValues as any)[source]);
    }
  });
  return {
    generatedAt: new Date().toISOString(),
    period: selectedPeriod,
    rows: balanceRows,
    sourceValues,
    summarySourceAmounts,
    categoryTotals,
    netProfit: money((categoryTotals.revenue || 0) - (categoryTotals.expense || 0)),
    totals: {
      openingBalance: money(balanceRows.reduce((sum, row) => sum + row.openingBalance, 0)),
      simpleOpeningBalance: money(balanceRows.reduce((sum, row) => sum + row.simpleOpeningBalance, 0)),
      periodDebit: money(balanceRows.reduce((sum, row) => sum + row.periodDebit, 0)),
      periodCredit: money(balanceRows.reduce((sum, row) => sum + row.periodCredit, 0)),
      closingBalance: money(balanceRows.reduce((sum, row) => sum + row.closingBalance, 0)),
      summarySourceAmount: money(balanceRows.reduce((sum, row) => sum + (summarySourceAmounts[row.subjectCode] || 0), 0)),
    },
  };
}

function serverListingStats(
  shops: Array<{ shopName: string; brand?: string }>,
  progress: any[],
  photos: any[],
  nonExclusiveBrands: Set<string>,
) {
  const styleCodes = Array.from(new Set(photos.map(photo => textOf(photo?.styleCode)).filter(Boolean)));
  let shouldList = 0;
  let listedCount = 0;
  shops.forEach(shop => {
    const shopBrand = textOf(shop.brand);
    styleCodes.forEach(styleCode => {
      const record = progress.find(item => textOf(item?.styleCode) === styleCode);
      const recordBrand = textOf(record?.brand);
      const matches = recordBrand === shopBrand || (!recordBrand && nonExclusiveBrands.has(shopBrand));
      if (!matches) return;
      shouldList += 1;
      const photo = photos.find(item => textOf(item?.styleCode) === styleCode);
      if (photo && Array.isArray(photo.listingShops) && photo.listingShops.includes(shop.shopName)) {
        listedCount += 1;
      }
    });
  });
  return {
    shouldList,
    listedCount,
    notListed: shouldList - listedCount,
    listingRate: shouldList > 0 ? (listedCount / shouldList) * 100 : 0,
  };
}

export async function shopOperationsReport(owner: string, month: string, platform = 'dev') {
  const selectedMonth = /^\d{4}-\d{2}$/.test(month) ? month : currentMonth();
  const previousMonth = previousMonthOf(selectedMonth);
  const sources = await loadAnalyticsSources(owner, [
    'shopInfo', 'shopProfit', 'monthEndCheck', 'monthEndShip', 'monthEndReturn',
    'withdrawals', 'rechargeRecords', 'businessLicenses', 'newstyleProgress', 'newstylePhotos',
    'opsManualProfits',
  ], { fresh: true });
  const [registeredRows, accountRows, authBrands, ownBrands, groupRows] = await Promise.all([
    readLegacyRows('registeredUsers'),
    readLegacyRows(`accounts_${owner}`),
    readLegacyRows(`brandauth_auth_brandledger_${owner}`),
    readLegacyRows(`brandauth_own_${owner}`),
    readLegacyRows(platform === 'dev' ? 'dev_ops_groups' : `${platform}_analytics_${owner}_ops_groups`),
  ]);
  const allUsers = [...accountRows, ...registeredRows]
    .filter((row: any) => row && row.username)
    .filter((row: any, index, list) => list.findIndex((item: any) => textOf(item.username) === textOf(row.username)) === index);
  const aliasesOf = (user: any): string[] => Array.from(new Set([
    user?.username, user?.displayName, user?.contactPerson, user?.person, user?.name, user?.companyName,
  ].map(textOf).filter(Boolean)));
  const personUsername = (value: any): string => {
    const wanted = textOf(value);
    if (!wanted) return '';
    return textOf(allUsers.find(user => aliasesOf(user).includes(wanted))?.username) || wanted;
  };
  const personDisplayName = (value: any): string => {
    const wanted = textOf(value);
    if (!wanted) return '';
    const user = allUsers.find(item => textOf(item.username) === wanted || aliasesOf(item).includes(wanted));
    return textOf(user?.displayName || user?.contactPerson || user?.person || user?.name || user?.companyName || user?.username || wanted);
  };

  const shops = (sources.shopInfo || []).map((shop: any) => ({
    ...shop,
    person: personUsername(shop.person),
  }));
  const profitRecords = sources.shopProfit || [];
  const checkRecords = sources.monthEndCheck || [];
  const shipRecords = sources.monthEndShip || [];
  const returnRecords = sources.monthEndReturn || [];
  const withdrawalRecords = sources.withdrawals || [];
  const rechargeRecords = sources.rechargeRecords || [];
  const licenses = sources.businessLicenses || [];
  const nonExclusiveBrands = new Set<string>();
  [...authBrands, ...ownBrands].forEach((brand: any) => {
    if (textOf(brand?.brandName) && textOf(brand?.isExclusive) !== '是') {
      nonExclusiveBrands.add(textOf(brand.brandName));
    }
  });

  const shopProfitRows = shops.map((shop: any) => {
    const record = profitRecords.find((row: any) => row.shopId === shop.key && row.calcMonth === selectedMonth);
    const base: any = record ? { ...record } : {
      key: `server-profit-${shop.key}-${selectedMonth}`,
      shopId: shop.key,
      shopName: shop.shopName,
      calcMonth: selectedMonth,
      currentBalance: 0,
      pendingAmount: 0,
      adFunds: 0,
      deposit: 0,
      withdrawAmount: 0,
      shippingCost: 0,
      realAmount: 0,
      refundAmount: 0,
      refundAmountByConfirm: 0,
      returnFee: 0,
      adRecharges: [],
      prevBalance: 0,
      prevPending: 0,
      prevDeposit: 0,
      prevAdFunds: 0,
      manualAdjustment: 0,
      status: 0,
      inputBy: '',
    };
    const previous = profitRecords.find((row: any) => row.shopId === shop.key && row.calcMonth === previousMonth)
      || checkRecords.find((row: any) => row.shopId === shop.key && row.calcMonth === previousMonth);
    if (previous) {
      base.prevBalance = num(previous.currentBalance);
      base.prevPending = num(previous.pendingAmount);
      base.prevDeposit = num(previous.deposit);
      base.prevAdFunds = num(previous.adFunds);
    }
    const check = checkRecords.find((row: any) => row.shopId === shop.key && row.calcMonth === selectedMonth);
    if (check) {
      base.currentBalance = num(check.currentBalance);
      base.pendingAmount = num(check.pendingAmount);
      base.adFunds = num(check.adFunds);
      base.deposit = num(check.deposit);
    }
    const ship = shipRecords.find((row: any) => row.shopId === shop.key && row.calcMonth === selectedMonth)
      || shipRecords.find((row: any) => row.shopName === shop.shopName && row.calcMonth === selectedMonth);
    if (ship) {
      base.shippingCost = money(num(ship.realCost) + num(ship.freightCost));
      base.realAmount = money(ship.realAmount);
      base.refundAmount = money(ship.returnCost);
    }
    const matchingReturns = returnRecords.filter((row: any) =>
      (row.shopId === shop.key || row.shopName === shop.shopName) && row.calcMonth === selectedMonth);
    base.refundAmountByConfirm = money(matchingReturns.reduce(
      (sum: number, row: any) => sum + num(row.actualReceiptAmount), 0,
    ));
    base.returnFee = money(returnRecords
      .filter((row: any) => (row.shopId === shop.key || row.shopName === shop.shopName)
        && (row.payMonth || row.calcMonth) === selectedMonth)
      .reduce((sum: number, row: any) => sum + num(row.returnFee), 0));
    base.withdrawAmount = money(withdrawalRecords
      .filter((row: any) => row.shopId === shop.key && row.confirmed
        && localMonthOf(row.withdrawalDate || row.createdAt) === selectedMonth)
      .reduce((sum: number, row: any) => sum + num(row.amount), 0));
    const externalRecharge = money(rechargeRecords
      .filter((row: any) => row.status === 'paid' && row.paidAt
        && (row.shopId === shop.key || row.shopName === shop.shopName)
        && localMonthOf(row.paidAt) === selectedMonth)
      .reduce((sum: number, row: any) => sum + num(row.amount), 0));
    const rechargeTotal = externalRecharge > 0
      ? externalRecharge
      : money((Array.isArray(base.adRecharges) ? base.adRecharges : [])
        .reduce((sum: number, row: any) => sum + num(row.amount), 0));
    const license = licenses.find((row: any) => textOf(row.companyName) === textOf(shop.companyName));
    base.taxPayable = typeof license?.vatRate === 'number'
      ? money((num(base.realAmount) - num(base.refundAmountByConfirm)) * license.vatRate / 100)
      : 0;
    const currentNet = num(base.currentBalance) + num(base.pendingAmount) + num(base.adFunds)
      + num(base.withdrawAmount) + num(base.deposit);
    const previousNet = num(base.prevBalance) + num(base.prevPending)
      + num(base.prevDeposit) + num(base.prevAdFunds);
    base.totalRecharge = rechargeTotal;
    base.profit = money(currentNet - previousNet - num(base.shippingCost) + num(base.refundAmount)
      - num(base.returnFee) - num(base.taxPayable) - rechargeTotal + num(base.manualAdjustment));
    base.inventoryDiff = money(currentNet - previousNet - num(base.realAmount)
      + num(base.refundAmountByConfirm) - rechargeTotal + num(base.manualAdjustment));
    base.key = record?.key || base.key;
    base.shopId = shop.key;
    base.shopName = shop.shopName;
    base.calcMonth = selectedMonth;
    base.platform = textOf(shop.platform);
    base.person = personUsername(shop.person);
    base.personName = personDisplayName(shop.person);
    return base;
  });

  const manualRows = sources.opsManualProfits || [];
  const manualProfits = new Map<string, number>();
  manualRows.filter((row: any) => row.month === selectedMonth).forEach((row: any) => {
    manualProfits.set(personUsername(row.person), num(row.profit));
  });
  const people = Array.from(new Set(shops.map((shop: any) => textOf(shop.person)).filter(Boolean)));
  const operationsRows = people.map((person) => {
    const personShops = shops.filter((shop: any) => shop.person === person);
    const monthShipRows = shipRecords.filter((row: any) => row.calcMonth === selectedMonth)
      .filter((row: any) => {
        const shopPerson = shops.find((shop: any) => shop.key === row.shopId || shop.shopName === row.shopName)?.person;
        return personUsername(row.chargePerson || shopPerson) === person;
      });
    const listing = serverListingStats(
      personShops.map((shop: any) => ({ shopName: shop.shopName, brand: shop.brand })),
      sources.newstyleProgress || [],
      sources.newstylePhotos || [],
      nonExclusiveBrands,
    );
    const personShopProfits = shopProfitRows.filter((row: any) => row.person === person);
    const tableProfit = money(personShopProfits.reduce((sum: number, row: any) => sum + num(row.profit), 0));
    return {
      key: person,
      person,
      personName: personDisplayName(person),
      shopCount: personShops.length,
      shouldList: listing.shouldList,
      notListed: listing.notListed,
      listingRate: listing.listingRate,
      realOrders: monthShipRows.reduce((sum: number, row: any) => sum + num(row.realOrders), 0),
      realQty: monthShipRows.reduce((sum: number, row: any) => sum + num(row.realQty), 0),
      returnOrders: monthShipRows.reduce((sum: number, row: any) => sum + num(row.returnOrders), 0),
      returnQty: monthShipRows.reduce((sum: number, row: any) => sum + num(row.returnQty), 0),
      returnRate: 0,
      realAmount: money(monthShipRows.reduce((sum: number, row: any) => sum + num(row.realAmount), 0)),
      profit: tableProfit,
      tableProfit,
      manualProfit: money(manualProfits.get(String(person)) || 0),
      shops: personShopProfits.map((row: any) => ({
        key: row.shopId,
        shopName: row.shopName,
        platform: row.platform,
        profit: row.profit,
        realOrders: monthShipRows.find((ship: any) => ship.shopId === row.shopId || ship.shopName === row.shopName)?.realOrders || 0,
        returnOrders: monthShipRows.find((ship: any) => ship.shopId === row.shopId || ship.shopName === row.shopName)?.returnOrders || 0,
      })),
    };
  }).map((row) => ({
    ...row,
    returnRate: row.realOrders > 0 ? row.returnOrders / row.realOrders * 100 : 0,
    shops: row.shops.map((shop: any) => ({
      ...shop,
      returnRate: shop.realOrders > 0 ? shop.returnOrders / shop.realOrders * 100 : 0,
    })),
  }));
  const operationsSummary = operationsRows.reduce((summary, row) => ({
    shopCount: summary.shopCount + row.shopCount,
    realOrders: summary.realOrders + row.realOrders,
    realQty: summary.realQty + row.realQty,
    returnOrders: summary.returnOrders + row.returnOrders,
    returnQty: summary.returnQty + row.returnQty,
    realAmount: money(summary.realAmount + row.realAmount),
    profit: money(summary.profit + row.profit),
  }), { shopCount: 0, realOrders: 0, realQty: 0, returnOrders: 0, returnQty: 0, realAmount: 0, profit: 0 });
  const operationsSummaryWithRate = {
    ...operationsSummary,
    returnRate: operationsSummary.realOrders > 0
      ? operationsSummary.returnOrders / operationsSummary.realOrders * 100
      : 0,
  };
  const groups = (Array.isArray(groupRows) ? groupRows : []).map((group: any) => {
    const memberNames = Array.from(new Set([group.leader, ...(Array.isArray(group.members) ? group.members : [])]
      .map(personUsername).filter(Boolean)));
    const members = memberNames.map(person => {
      const row = operationsRows.find(item => item.person === person);
      return {
        staffName: personDisplayName(person),
        isLeader: person === personUsername(group.leader),
        groupName: textOf(group.name),
        shopCount: row?.shopCount || 0,
        shouldList: row?.shouldList || 0,
        notListed: row?.notListed || 0,
        listingRate: row?.listingRate || 0,
        realOrders: row?.realOrders || 0,
        realQty: row?.realQty || 0,
        returnOrders: row?.returnOrders || 0,
        returnQty: row?.returnQty || 0,
        returnRate: row?.returnRate || 0,
        realAmount: row?.realAmount || 0,
        opsProfit: row?.tableProfit || 0,
      };
    });
    const total = (key: keyof typeof members[number]) => members.reduce(
      (sum: number, member: any) => sum + num(member[key]), 0,
    );
    const realOrders = total('realOrders');
    return {
      leaderId: textOf(group.id),
      leaderName: personDisplayName(group.leader),
      roleName: textOf(group.name),
      memberCount: members.length,
      shopCount: total('shopCount'),
      shouldList: total('shouldList'),
      notListed: total('notListed'),
      listingRate: total('shouldList') > 0
        ? (total('shouldList') - total('notListed')) / total('shouldList') * 100
        : 0,
      realOrders,
      realQty: total('realQty'),
      returnOrders: total('returnOrders'),
      returnQty: total('returnQty'),
      returnRate: realOrders > 0 ? total('returnOrders') / realOrders * 100 : 0,
      realAmount: money(total('realAmount')),
      opsProfit: money(total('opsProfit')),
      members,
    };
  });
  const shopProfitTotals = shopProfitRows.reduce((totals: any, row: any) => ({
    currentBalance: money(totals.currentBalance + num(row.currentBalance)),
    pendingAmount: money(totals.pendingAmount + num(row.pendingAmount)),
    adFunds: money(totals.adFunds + num(row.adFunds)),
    deposit: money(totals.deposit + num(row.deposit)),
    withdrawAmount: money(totals.withdrawAmount + num(row.withdrawAmount)),
    shippingCost: money(totals.shippingCost + num(row.shippingCost)),
    realAmount: money(totals.realAmount + num(row.realAmount)),
    refundAmount: money(totals.refundAmount + num(row.refundAmount)),
    refundAmountByConfirm: money(totals.refundAmountByConfirm + num(row.refundAmountByConfirm)),
    returnFee: money(totals.returnFee + num(row.returnFee)),
    taxPayable: money(totals.taxPayable + num(row.taxPayable)),
    totalRecharge: money(totals.totalRecharge + num(row.totalRecharge)),
    manualAdjustment: money(totals.manualAdjustment + num(row.manualAdjustment)),
    profit: money(totals.profit + num(row.profit)),
    inventoryDiff: money(totals.inventoryDiff + num(row.inventoryDiff)),
  }), {
    currentBalance: 0, pendingAmount: 0, adFunds: 0, deposit: 0, withdrawAmount: 0,
    shippingCost: 0, realAmount: 0, refundAmount: 0, refundAmountByConfirm: 0,
    returnFee: 0, taxPayable: 0, totalRecharge: 0, manualAdjustment: 0, profit: 0, inventoryDiff: 0,
  });
  return {
    generatedAt: new Date().toISOString(),
    month: selectedMonth,
    shopProfit: { rows: shopProfitRows, totals: shopProfitTotals },
    operations: { rows: operationsRows, summary: operationsSummaryWithRate, groups },
  };
}

export async function warehouseReport(owner: string, month: string, viewerUsername: string) {
  const selectedMonth = /^\d{4}-\d{2}$/.test(month) ? month : '';
  const sources = await loadAnalyticsSources(owner, [
    'warehouseStockStats', 'warehouseUrgentStats', 'warehousePickStats',
    'warehouseNotes', 'warehouseOrderLabels',
  ], { fresh: true });
  let displayScope = '';
  if (viewerUsername && viewerUsername !== owner) {
    const managerRow = await store.getDataset(`ws_managers_${owner}`);
    let managers: any = null;
    try { managers = managerRow ? JSON.parse(managerRow.dataset_json || 'null') : null; } catch { managers = null; }
    const viewManagers = Array.isArray(managers) ? managers : managers?.viewManagers || [];
    const editManagers = Array.isArray(managers) ? managers : managers?.editManagers || [];
    if (!viewManagers.map(String).includes(viewerUsername) && !editManagers.map(String).includes(viewerUsername)) {
      const users = await readLegacyRows('registeredUsers');
      const user = users.find((row: any) => textOf(row.username) === viewerUsername);
      displayScope = textOf(user?.displayName || user?.contactPerson || user?.name || viewerUsername);
    }
  }
  const scoped = (rows: any[]) => displayScope
    ? rows.filter((row: any) => textOf(row?.creator) === displayScope)
    : rows;
  const stocks = scoped(sources.warehouseStockStats || []);
  const urgents = scoped(sources.warehouseUrgentStats || []);
  const picks = scoped(sources.warehousePickStats || []);
  const notes: any[] = sources.warehouseNotes || [];
  const orderLabels = scoped(sources.warehouseOrderLabels || []);
  const allMonths = Array.from(new Set([
    ...stocks.map(row => textOf(row.month)),
    ...urgents.map(row => textOf(row.month)),
    ...picks.map(row => textOf(row.month)),
    ...notes.map(row => textOf(row.month)),
  ].filter(Boolean))).sort().reverse();

  const monthlySalary = new Map<string, any[]>();
  allMonths.forEach(monthValue => {
    const qcMap = new Map<string, { stockWage: number; urgentWage: number; qty: number }>();
    const packMap = new Map<string, { stockPack: number; urgentPack: number }>();
    const pickMap = new Map<string, { wage: number; qty: number }>();
    const teamMap = new Map<string, number>();
    const noteMap = new Map<string, number>();
    stocks.filter(row => row.month === monthValue && !row.voided).forEach(row => {
      if (row.qcInspector) {
        const value = qcMap.get(row.qcInspector) || { stockWage: 0, urgentWage: 0, qty: 0 };
        value.stockWage += num(row.qcWage); value.qty += num(row.quantity); qcMap.set(row.qcInspector, value);
      }
      if (row.packer) {
        const value = packMap.get(row.packer) || { stockPack: 0, urgentPack: 0 };
        value.stockPack += num(row.packWage); packMap.set(row.packer, value);
      }
      if (row.foreignTeam) teamMap.set(row.foreignTeam, (teamMap.get(row.foreignTeam) || 0) + num(row.commission));
    });
    urgents.filter(row => row.month === monthValue && !row.voided).forEach(row => {
      if (row.inspector) {
        const value = qcMap.get(row.inspector) || { stockWage: 0, urgentWage: 0, qty: 0 };
        value.urgentWage += num(row.wage); value.qty += num(row.quantity); qcMap.set(row.inspector, value);
      }
      if (row.packer) {
        const value = packMap.get(row.packer) || { stockPack: 0, urgentPack: 0 };
        value.urgentPack += num(row.packWage); packMap.set(row.packer, value);
      }
      if (row.foreignTeam) teamMap.set(row.foreignTeam, (teamMap.get(row.foreignTeam) || 0) + num(row.commission));
    });
    picks.filter(row => row.month === monthValue && !row.voided).forEach(row => {
      const person = textOf(row.picker || row.creator);
      if (!person) return;
      const value = pickMap.get(person) || { wage: 0, qty: 0 };
      value.wage += num(row.wage); value.qty += num(row.quantity); pickMap.set(person, value);
    });
    notes.filter(row => row.month === monthValue && row.person).forEach(row => {
      noteMap.set(row.person, (noteMap.get(row.person) || 0)
        + (row.type === 'punishment' ? -1 : 1) * num(row.amount));
    });
    const people = Array.from(new Set([
      ...qcMap.keys(), ...packMap.keys(), ...pickMap.keys(), ...teamMap.keys(), ...noteMap.keys(),
    ])).filter(person => !displayScope || person === displayScope);
    monthlySalary.set(monthValue, people.map(person => {
      const stockWage = qcMap.get(person)?.stockWage || 0;
      const urgentWage = qcMap.get(person)?.urgentWage || 0;
      const pickWage = pickMap.get(person)?.wage || 0;
      const packStockWage = packMap.get(person)?.stockPack || 0;
      const packUrgentWage = packMap.get(person)?.urgentPack || 0;
      const teamWage = teamMap.get(person) || 0;
      const otherPayable = noteMap.get(person) || 0;
      return {
        person,
        stockWage: money(stockWage),
        urgentWage: money(urgentWage),
        pickWage: money(pickWage),
        packStockWage: money(packStockWage),
        packUrgentWage: money(packUrgentWage),
        teamWage: money(teamWage),
        otherPayable: money(otherPayable),
        total: money(stockWage + urgentWage + pickWage + packStockWage + packUrgentWage + teamWage + otherPayable),
      };
    }));
  });
  const salaryMonth = selectedMonth || allMonths[0] || currentMonth();
  const salaryRows = monthlySalary.get(salaryMonth) || [];
  const salaryTotals = {
    stockQty: stocks.filter(row => row.month === salaryMonth && !row.voided)
      .reduce((sum, row) => sum + num(row.quantity), 0),
    urgentQty: urgents.filter(row => row.month === salaryMonth && !row.voided)
      .reduce((sum, row) => sum + num(row.quantity), 0),
    pickQty: picks.filter(row => row.month === salaryMonth && !row.voided)
      .reduce((sum, row) => sum + num(row.quantity), 0),
    total: money(salaryRows.reduce((sum, row) => sum + row.total, 0)),
  };

  const scopeForAnalysis = (row: any) => !displayScope || textOf(row.creator) === displayScope;
  const analysisStocks = stocks.filter(scopeForAnalysis);
  const analysisUrgents = urgents.filter(scopeForAnalysis);
  const filteredStocks = (selectedMonth ? analysisStocks.filter(row => row.month === selectedMonth) : analysisStocks)
    .filter(row => !row.voided);
  const filteredUrgents = (selectedMonth ? analysisUrgents.filter(row => row.month === selectedMonth) : analysisUrgents)
    .filter(row => !row.voided);
  const overview: any = {
    stockQty: filteredStocks.reduce((sum, row) => sum + num(row.quantity), 0),
    urgentQty: filteredUrgents.reduce((sum, row) => sum + num(row.quantity), 0),
    stockCount: filteredStocks.length,
    urgentCount: filteredUrgents.length,
    qcWage: money(filteredStocks.reduce((sum, row) => sum + num(row.qcWage), 0)),
    packWage: money(filteredStocks.reduce((sum, row) => sum + num(row.packWage), 0)),
    commission: money(filteredStocks.reduce((sum, row) => sum + num(row.commission), 0)),
    urgentWage: money(filteredUrgents.reduce((sum, row) => sum + num(row.wage), 0)),
    urgentPackWage: money(filteredUrgents.reduce((sum, row) => sum + num(row.packWage), 0)),
    urgentCommission: money(filteredUrgents.reduce((sum, row) => sum + num(row.commission), 0)),
  };
  overview['totalWage'] = money(overview.qcWage + overview.packWage + overview.commission
    + overview.urgentWage + overview.urgentPackWage + overview.urgentCommission);

  const trendMap = new Map<string, any>();
  analysisStocks.filter(row => row.month && !row.voided).forEach(row => {
    const value = trendMap.get(row.month) || {
      month: row.month, stockQty: 0, urgentQty: 0, stockCount: 0, urgentCount: 0,
      qcWage: 0, packWage: 0, commission: 0, totalWage: 0,
    };
    value.stockQty += num(row.quantity); value.stockCount += 1;
    value.qcWage += num(row.qcWage); value.packWage += num(row.packWage); value.commission += num(row.commission);
    trendMap.set(row.month, value);
  });
  analysisUrgents.filter(row => row.month && !row.voided).forEach(row => {
    const value = trendMap.get(row.month) || {
      month: row.month, stockQty: 0, urgentQty: 0, stockCount: 0, urgentCount: 0,
      qcWage: 0, packWage: 0, commission: 0, totalWage: 0,
    };
    value.urgentQty += num(row.quantity); value.urgentCount += 1; trendMap.set(row.month, value);
  });
  const monthlyTrend = Array.from(trendMap.values()).sort((a, b) => a.month.localeCompare(b.month))
    .map(row => ({ ...row, totalWage: money(row.qcWage + row.packWage + row.commission) }));
  const materialDist = Array.from(filteredStocks.reduce((map: Map<string, number>, row: any) => {
    const material = textOf(row.material) || '未设置';
    map.set(material, (map.get(material) || 0) + num(row.quantity));
    return map;
  }, new Map<string, number>()).entries()).sort((a: [string, number], b: [string, number]) => b[1] - a[1]);
  const urgentMaterialDist = Array.from(filteredUrgents.reduce((map: Map<string, number>, row: any) => {
    const material = textOf(row.material) || '未设置';
    map.set(material, (map.get(material) || 0) + num(row.quantity));
    return map;
  }, new Map<string, number>()).entries()).sort((a: [string, number], b: [string, number]) => b[1] - a[1]);
  const personnelRank = { inspectors: [] as any[], packers: [] as any[], teams: [] as any[] };
  const rank = (
    field: string,
    wageField: string,
    target: any[],
  ) => {
    const map = new Map<string, any>();
    filteredStocks.forEach(row => {
      const name = textOf(row[field]);
      if (!name) return;
      const value = map.get(name) || { name, count: 0, qty: 0, wage: 0 };
      value.count += 1; value.qty += num(row.quantity); value.wage += num(row[wageField]);
      map.set(name, value);
    });
    target.push(...Array.from(map.values())
      .map(value => ({ ...value, wage: money(value.wage) }))
      .sort((a, b) => b.qty - a.qty));
  };
  rank('qcInspector', 'qcWage', personnelRank.inspectors);
  rank('packer', 'packWage', personnelRank.packers);
  rank('foreignTeam', 'commission', personnelRank.teams);
  const productMap = new Map<string, any>();
  filteredStocks.filter(row => row.productCode).forEach(row => {
    const value = productMap.get(row.productCode) || {
      productCode: row.productCode, material: row.material || '', count: 0, qty: 0,
      qcWage: 0, packWage: 0, commission: 0, totalWage: 0,
    };
    value.count += 1; value.qty += num(row.quantity);
    value.qcWage += num(row.qcWage); value.packWage += num(row.packWage); value.commission += num(row.commission);
    productMap.set(row.productCode, value);
  });
  const productRank = Array.from(productMap.values())
    .map(row => ({ ...row, totalWage: money(row.qcWage + row.packWage + row.commission) }))
    .sort((a, b) => b.qty - a.qty);
  const labelQty = new Map<string, number>();
  orderLabels.filter(scopeForAnalysis).forEach(row => {
    if (row.orderNo) labelQty.set(row.orderNo, (labelQty.get(row.orderNo) || 0) + num(row.quantity));
  });
  const stockQtyByOrder = new Map<string, number>();
  filteredStocks.forEach(row => {
    if (row.orderNo) stockQtyByOrder.set(row.orderNo, (stockQtyByOrder.get(row.orderNo) || 0) + num(row.quantity));
  });
  const compareResult = { overCount: 0, matchCount: 0, underCount: 0, noSource: 0 };
  stockQtyByOrder.forEach((qty, orderNo) => {
    const sourceQty = labelQty.get(orderNo);
    if (sourceQty === undefined) compareResult.noSource += 1;
    else if (qty > sourceQty) compareResult.overCount += 1;
    else if (qty < sourceQty) compareResult.underCount += 1;
    else compareResult.matchCount += 1;
  });
  return {
    generatedAt: new Date().toISOString(),
    month: salaryMonth,
    analysisMonth: selectedMonth,
    allMonths,
    salary: { rows: salaryRows, totals: salaryTotals },
    analysis: {
      overview,
      monthlyTrend,
      materialDist,
      urgentMaterialDist,
      personnelRank,
      productRank,
      compareResult,
    },
  };
}

export async function orderProfitReport(owner: string) {
  const sources = await loadAnalyticsSources(owner, ['orders', 'products'], { fresh: true });
  const productCost = new Map<string, number>();
  (sources.products || []).forEach((product: any) => {
    const code = textOf(product.productCode || product.code);
    const cost = num(product.cost || product.costPrice);
    if (code && cost > 0) productCost.set(code, cost);
  });
  const rows: any[] = (sources.orders || [])
    .filter((order: any) => order && (order.id || order.key)
      && order.orderStatus !== '已取消' && order.auditStatus !== '已取消')
    .map((order: any) => {
      let items: any[] = [];
      try { items = typeof order.orderItems === 'string' ? JSON.parse(order.orderItems) : (order.orderItems || []); } catch { items = []; }
      const salesAmount = money(items.reduce((sum: number, item: any) =>
        sum + num(item.quantity) * num(item.price || item.unitPrice), 0));
      const costAmount = money(items.reduce((sum: number, item: any) =>
        sum + num(item.quantity) * (productCost.get(textOf(item.productCode || item.code)) || 0), 0));
      const profit = money(salesAmount - costAmount);
      return {
        key: textOf(order.id || order.key),
        orderId: textOf(order.id),
        orderNo: textOf(order.orderNo || order.id),
        customerName: textOf(order.customerName),
        salesAmount,
        costAmount,
        profit,
        margin: salesAmount > 0 ? profit / salesAmount * 100 : 0,
        orderDate: textOf(order.createTime || order.payTime),
        person: textOf(order.person),
        status: textOf(order.orderStatus),
        itemCount: Array.isArray(items) ? items.length : 0,
      };
    })
    .filter((row: any) => row.salesAmount > 0 || row.costAmount > 0);
  const totals = rows.reduce((sum: any, row: any) => ({
    total: sum.total + 1,
    totalSales: money(sum.totalSales + row.salesAmount),
    totalProfit: money(sum.totalProfit + row.profit),
    marginSum: sum.marginSum + row.margin,
    highProfit: sum.highProfit + (row.margin >= 30 ? 1 : 0),
    lossOrder: sum.lossOrder + (row.margin < 0 ? 1 : 0),
    warningCount: sum.warningCount + (row.margin < 10 && row.margin >= 0 ? 1 : 0),
  }), { total: 0, totalSales: 0, totalProfit: 0, marginSum: 0, highProfit: 0, lossOrder: 0, warningCount: 0 });
  return {
    generatedAt: new Date().toISOString(),
    rows,
    totals: {
      total: totals.total,
      totalSales: totals.totalSales,
      totalProfit: totals.totalProfit,
      avgMargin: totals.total > 0 ? totals.marginSum / totals.total : 0,
      highProfit: totals.highProfit,
      lossOrder: totals.lossOrder,
      warningCount: totals.warningCount,
    },
  };
}

export async function purchaserBillsReport(owner: string) {
  const sources = await loadAnalyticsSources(owner, ['purchaserBills'], { fresh: true });
  const all = sources.purchaserBills || [];
  const active = all.filter((row: any) => !row?.voided);
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      totalAmount: billMoney(active.reduce((sum: number, row: any) => sum + num(row.totalAmount), 0)),
      totalQty: active.reduce((sum: number, row: any) => sum + num(row.totalQty), 0),
      count: active.length,
      voidedCount: all.length - active.length,
    },
  };
}

export async function salaryReport(owner: string, month: string) {
  const selectedMonth = /^\d{4}-\d{2}$/.test(month) ? month : currentMonth();
  const sources = await loadAnalyticsSources(owner, ['salaries'], { fresh: true });
  const rows = (sources.salaries || []).filter((row: any) => row.month === selectedMonth);
  return {
    generatedAt: new Date().toISOString(),
    month: selectedMonth,
    totals: {
      grossTotal: money(rows.reduce((sum: number, row: any) => sum + num(row.grossPay), 0)),
      deductTotal: money(rows.reduce((sum: number, row: any) => sum + num(row.totalDeduction), 0)),
      netTotal: money(rows.reduce((sum: number, row: any) => sum + num(row.netPay), 0)),
      count: rows.length,
    },
  };
}

export async function purchaserDashboard(owner: string, username: string) {
  const sources = await loadAnalyticsSources(owner, ['purchaserSuppliers', 'purchaserBills', 'products']);
  const market = await readLegacyRows('market_trade_orders');
  const trades = market.filter((row: any) => row?.purchaserUsername === username || row?.purchaserUsername === owner);
  const suppliers = sources.purchaserSuppliers || [];
  const bills = sources.purchaserBills || [];
  const products = sources.products || [];
  const nowM = currentMonth();
  const months = recentMonths(6);
  const trend = Object.fromEntries(months.map(month => [month, 0])) as Record<string, number>;
  let billTotal = 0;
  let monthAmount = 0;
  let monthBillCount = 0;
  let unreconCount = 0;
  const reconDone = ['一致', '已对账', '对账完成', '按供方入账'];
  bills.forEach((bill: any) => {
    if (!bill) return;
    const amount = num(bill.totalAmount);
    billTotal += amount;
    const month = monthOf(bill.date || bill.createdAt);
    if (month in trend) trend[month] += amount;
    if (month === nowM) {
      monthAmount += amount;
      monthBillCount += 1;
    }
    if (!reconDone.includes(String(bill.reconcileResult || ''))) unreconCount += 1;
  });
  const waitPush = trades.filter((row: any) => row.status === '待推送');
  const pushed = trades.filter((row: any) => row.status === '已推送');
  return {
    generatedAt: new Date().toISOString(),
    approvedCount: suppliers.filter((row: any) => row.cooperationStatus === 'approved').length,
    pendingSupplierCount: suppliers.filter((row: any) => row.cooperationStatus === 'pending').length,
    monthAmount,
    monthBillCount,
    billTotal,
    unreconCount,
    waitPushCount: waitPush.length,
    pushedCount: pushed.length,
    tradeTotal: trades.reduce((sum: number, row: any) => sum + num(row.totalAmount), 0),
    productCount: products.length,
    months,
    trend: months.map(month => Math.round(trend[month] * 100) / 100),
    statusDist: [
      { name: '待推送', value: waitPush.length },
      { name: '已推送', value: pushed.length },
      { name: '其他状态', value: Math.max(0, trades.length - waitPush.length - pushed.length) },
    ],
    recentBills: [...bills]
      .sort((a: any, b: any) => String(b.date || b.createdAt || '').localeCompare(String(a.date || a.createdAt || '')))
      .slice(0, 6),
  };
}

export async function supplierDashboard(owner: string) {
  const sources = await loadAnalyticsSources(owner, [
    'orders', 'products', 'customerBills', 'productionOrders', 'receipts',
  ]);
  const customers = await listCustomerProfiles(owner);
  // 应收欠款与「客户基础信息-应收欠款总额」同源：走服务端主体归集现算，不再读各端上传的派生快照
  const receivable = debtTotals((await customerCreditSummary(owner)).rows);
  const orders = sources.orders || [];
  const products = sources.products || [];
  const production = sources.productionOrders || [];
  const bills = sources.customerBills || [];
  const receipts = (sources.receipts || []).filter((row: any) => !row?.voided);
  const nowM = currentMonth();
  const today = currentDay();
  const months = recentMonths(6);
  const trend = Object.fromEntries(months.map(month => [month, 0])) as Record<string, number>;
  let monthSales = 0;
  let pendingPayCount = 0;
  let pendingShipCount = 0;
  let todaySoldAmount = 0;
  const recentOrders = [...orders]
    .sort((a: any, b: any) => String(b.createTime || b.date || '').localeCompare(String(a.createTime || a.date || '')));
  orders.forEach((order: any) => {
    const status = String(order.orderStatus || '');
    if (status === '待付款') pendingPayCount += 1;
    if (status === '已付款') pendingShipCount += 1;
    if (isSaleCountedOrder(order)) {
      const amount = num(order.productAmount);
      const month = monthOf(order.payTime || order.createTime || order.date);
      if (month in trend) trend[month] += amount;
      if (month === nowM) monthSales += amount;
      if (dayOf(order.payTime || order.createTime) === today) todaySoldAmount += amount;
    }
  });
  const customerRows = customers.map(row => {
    try { return JSON.parse(row.record_json); } catch { return null; }
  }).filter(Boolean);
  const finished = products.filter((product: any) => product.productType === '成品' && !String(product.productCode || '').startsWith('SEMI-'));
  const activeProduction = production.filter((row: any) => row.status !== '已完成' && row.status !== 'completed' && row.status !== '已取消');
  const pendingPayOrders = orders.filter((row: any) => row.orderStatus === '待付款');
  const pendingShipOrders = orders.filter((row: any) => row.orderStatus === '已付款');
  const todayReceipts = receipts.filter((row: any) => dayOf(row.receiptDate || row.createdAt) === today);
  const todayNewOrders = orders.filter((row: any) => dayOf(row.createTime) === today);
  const todaySoldOrders = orders.filter((row: any) => dayOf(row.payTime || row.createTime) === today);
  const todayShippedOrders = orders.filter((row: any) => dayOf(row.shipTime) === today);
  const todayProdDone = production.filter((row: any) => (
    row.status === 'completed' || row.status === '已完成'
  ) && dayOf(row.updateTime || row.wf?.updatedAt) === today);
  return {
    generatedAt: new Date().toISOString(),
    monthSales,
    pendingPayCount,
    pendingShipCount,
    pendingPay: pendingPayOrders,
    pendingShip: pendingShipOrders,
    debt: receivable.positive,
    stockout: finished.filter((product: any) => num(product.actualStock) <= 0),
    stockoutCount: finished.filter((product: any) => num(product.actualStock) <= 0).length,
    stockQty: finished.reduce((sum: number, product: any) => sum + num(product.actualStock), 0),
    customerCount: customerRows.length,
    boundCount: customerRows.filter((row: any) => row.type === 'purchaser').length,
    productCount: products.length,
    finishedCount: finished.length,
    productionActiveCount: activeProduction.length,
    prodActive: activeProduction,
    prodList: production,
    prodTotal: production.length,
    prodWarning: production.filter((row: any) => row.status === 'warning').length,
    monthBillCount: bills.filter((bill: any) => monthOf(bill.date || bill.createdAt) === nowM).length,
    orderTotal: orders.length,
    todaySoldAmount,
    today: today,
    todayNewOrders,
    todaySoldOrders,
    todayShippedOrders,
    todayReceipts,
    todayReceiptAmount: todayReceipts.reduce((sum: number, row: any) => sum + num(row.amount), 0),
    todayProdDone,
    months,
    trend: months.map(month => Math.round(trend[month] * 100) / 100),
    statusDist: ['待付款', '已付款', '已发货', '已完成', '已取消'].map(name => ({
      name,
      value: orders.filter((row: any) => String(row.orderStatus || '') === name).length,
    })),
    recentOrders: recentOrders.slice(0, 8),
  };
}

/**
 * 老板看板指标。
 * 客户欠款总和/供应商应付总和必须与各列表页同源：复用 customerCreditSummary / supplierPaySummary
 * 的主体归集结果（按账号>编号>名称身份键归组、只计在册主体、作废账单不计、负数参与冲减）。
 * 旧实现读 customer_pay_summary 派生快照（按名称存行、由各端算好后上传）并自行按名称分组采购账单，
 * 既会把已归档/已删主体的残留行与无档案的历史名称计入，也滞后于账单收付款变更，
 * 表现为看板金额比「客户基础信息-应收欠款总额」偏高。
 */
export async function bossDashboard(owner: string) {
  const warnings: string[] = [];
  // 看板各区块独立计算。此前任一子统计（尤其是供应商应付/授信查询）抛错都会让
  // 整个 scope=boss 返回 500，客户欠款明明能独立算对也无法刷新。
  const [sourcesResult, arResult, apResult] = await Promise.allSettled([
    loadAnalyticsSources(owner, [
      'bankAccounts', 'products', 'orders', 'purchaserBills', 'salaries',
    ]),
    customerCreditSummary(owner).then(res => debtTotals(res.rows)),
    // 应付只取在册供应商（listed=目录里命中合作状态白名单），与「供应商-供应商列表」可见行一致
    supplierPaySummary(owner).then(res => debtTotals((res.summary || []).filter((row: any) => row.listed))),
  ]);
  const sources: Record<string, any> = sourcesResult.status === 'fulfilled' ? sourcesResult.value : {};
  const sourcesAvailable = sourcesResult.status === 'fulfilled';
  const arAvailable = arResult.status === 'fulfilled';
  const apAvailable = apResult.status === 'fulfilled';
  const ar = arResult.status === 'fulfilled' ? arResult.value : { total: 0, positive: 0, count: 0 };
  const ap = apResult.status === 'fulfilled' ? apResult.value : { total: 0, positive: 0, count: 0 };
  if (!sourcesAvailable) {
    const reason = (sourcesResult as PromiseRejectedResult).reason;
    console.error('[analytics] boss sources failed:', reason?.message || reason);
    warnings.push('银行、库存或月度经营数据暂未加载');
  }
  if (!arAvailable) {
    const reason = (arResult as PromiseRejectedResult).reason;
    console.error('[analytics] boss customer debt failed:', reason?.message || reason);
    warnings.push('客户欠款统计暂未加载');
  }
  if (!apAvailable) {
    const reason = (apResult as PromiseRejectedResult).reason;
    console.error('[analytics] boss supplier payable failed:', reason?.message || reason);
    warnings.push('供应商应付统计暂未加载');
  }
  const bankAccounts = sources.bankAccounts || [];
  const nowM = currentMonth();
  const lm = lastMonth();
  const currentMonthAccounts = bankAccounts.reduce((sum: number, bank: any) => sum + num(bank.balance), 0);
  let monthIn = 0;
  let monthOut = 0;
  let monthInCount = 0;
  let monthOutCount = 0;
  bankAccounts.forEach((bank: any) => {
    (Array.isArray(bank.transactions) ? bank.transactions : []).forEach((transaction: any) => {
      if (monthOf(transaction.date || transaction.time) !== nowM) return;
      if (transaction.type === 'in' || transaction.type === '收入') { monthIn += num(transaction.amount); monthInCount += 1; }
      if (transaction.type === 'out' || transaction.type === '支出') { monthOut += num(transaction.amount); monthOutCount += 1; }
    });
  });
  const stock = { raw: { amount: 0, qty: 0, count: 0 }, semi: { amount: 0, qty: 0, count: 0 }, finished: { amount: 0, qty: 0, count: 0 } };
  (sources.products || []).forEach((product: any) => {
    const bucket = product.productType === '原材料' ? stock.raw
      : product.productType === '半成品' ? stock.semi
        : product.productType === '成品' ? stock.finished : null;
    if (!bucket) return;
    const qty = num(product.actualStock ?? product.currentStock);
    bucket.qty += qty;
    bucket.amount += qty * num(product.costPrice);
    bucket.count += 1;
  });
  const salaryRows = (sources.salaries || []).filter((row: any) => row.month === lm);
  // 本月销售改按「订单管理」口径（与首页本月销售额同一判定）：旧实现把客户账单与采购账单
  // 合并求和输出为单一字段，供应商端看到的实际是当月采购额（实测 16,264,503.65 全来自采购账单）
  const sales = monthOrderSales(sources.orders || [], nowM);
  // 采购商端看板的「本月采购金额」仍取采购账单合计（采购商自己下的采购单），与供应商端订单口径分流
  const monthPurchaserBills = (sources.purchaserBills || [])
    .filter((row: any) => !row.voided && monthOf(row.date || row.billDate) === nowM);
  return {
    generatedAt: new Date().toISOString(),
    bankBalance: currentMonthAccounts,
    bankCount: bankAccounts.length,
    arTotal: ar.total,
    arCount: ar.count,
    apTotal: ap.total,
    apCount: ap.count,
    sourcesAvailable,
    arAvailable,
    apAvailable,
    warnings,
    raw: stock.raw,
    semi: stock.semi,
    finished: stock.finished,
    lastMonthSalary: salaryRows.reduce((sum: number, row: any) => sum + num(row.netPay), 0),
    lastMonthSalaryCount: salaryRows.length,
    monthSales: sales.amount,
    monthSalesCount: sales.count,
    monthPurchases: money(monthPurchaserBills.reduce((sum: number, row: any) => sum + num(row.totalAmount), 0)),
    monthPurchasesCount: monthPurchaserBills.length,
    monthIn,
    monthInCount,
    monthOut,
    monthOutCount,
    curMonthLabel: nowM,
    lastMonthLabel: lm,
  };
}

/**
 * 欠款合计纯聚合（与列表页逐行相加同口径，单独抽出便于回归）：
 * - total 含负数（预收/多付）冲减，等于「应收欠款总额」「应付欠款总额」的逐行合计；
 * - positive 只取正欠款之和，供沿用「只算欠款方」历史语义的消费端（供应商仪表盘）；
 * - count 只数正欠款主体，0.005 元阈值滤掉分位浮点残渣，避免「几厘钱也算一家」。
 */
export function debtTotals(rows: Array<{ dueAmount?: number }>): { total: number; positive: number; count: number } {
  const values = (rows || []).map(row => money(row?.dueAmount));
  return {
    total: money(values.reduce((sum, value) => sum + value, 0)),
    positive: money(values.reduce((sum, value) => sum + Math.max(0, value), 0)),
    count: values.filter(value => value > 0.005).length,
  };
}

export async function pageRows(owner: string, source: string) {
  const rows = await loadAnalyticsSources(owner, [source]);
  return { generatedAt: new Date().toISOString(), rows: rows[source] || [] };
}
