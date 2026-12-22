import { fetchAnalyticsSummary } from './analyticsApi';
import { buildCredIndex } from './nameSync';

export interface CustomerCreditRow {
  identity: string;
  archived?: boolean;
  customerId: string;
  customerIds: string[];
  customerUsername: string;
  customerUsernames: string[];
  customerNo: string;
  customerNos: string[];
  customerName: string;
  customerNames: string[];
  purchaseAmount: number;
  receivedAmount: number;
  dueAmount: number;
  orderOccupied: number;
  baseCredit: number;
  creditAdjustment: number;
  effectiveCredit: number;
  remainingCredit: number;
  receiptRecords: any[];
  occupyingOrders: any[];
}

export interface CustomerCreditSummaryResponse {
  generatedAt: string;
  rows: CustomerCreditRow[];
  archivedRows: CustomerCreditRow[];
  totals: {
    purchaseAmount: number;
    receivedAmount: number;
    dueAmount: number;
    orderOccupied: number;
  };
}

export interface CustomerCreditParty {
  customerId?: string;
  customerCode?: string;
  customerName?: string;
  customerUsername?: string;
  customerNo?: string;
}

const textOf = (value: any): string => String(value == null ? '' : value).trim();

function uniqueRows(rows: CustomerCreditRow[]): CustomerCreditRow[] {
  const map = new Map<string, CustomerCreditRow>();
  rows.forEach((row, index) => {
    const key = textOf(row.identity) || textOf(row.customerId) || `row:${index}`;
    if (!map.has(key)) map.set(key, row);
  });
  return Array.from(map.values());
}

/**
 * 在服务端 customer-credit 汇总里找到订单所属客户。
 *
 * 顺序与后端 customerCreditSummary 的归属规则一致：
 * 1. customerId / customerCode；
 * 2. 账号 / 公司编号（显式凭证一旦存在，不能因为没命中就退回按名称匹配）；
 * 3. 无显式凭证时，按本租户内唯一的客户名称兜底。
 */
export function resolveCustomerCreditRow(
  summary: CustomerCreditSummaryResponse | null | undefined,
  party: CustomerCreditParty | null | undefined,
): CustomerCreditRow | undefined {
  if (!summary || !party) return undefined;
  const rows = uniqueRows([
    ...(Array.isArray(summary.rows) ? summary.rows : []),
    ...(Array.isArray(summary.archivedRows) ? summary.archivedRows : []),
  ]);
  if (rows.length === 0) return undefined;

  for (const rawId of [party.customerId, party.customerCode]) {
    const id = textOf(rawId);
    if (!id) continue;
    const hits = rows.filter(row => (
      textOf(row.customerId) === id
      || (Array.isArray(row.customerIds) && row.customerIds.some(value => textOf(value) === id))
    ));
    if (hits.length > 0) {
      const distinct = uniqueRows(hits);
      return distinct.length === 1 ? distinct[0] : undefined;
    }
  }

  const idx = buildCredIndex();
  const username = textOf(party.customerUsername);
  const no = textOf(party.customerNo);
  const credentialMatches = new Map<string, CustomerCreditRow>();
  const addCredentialMatch = (row: CustomerCreditRow) => {
    const key = textOf(row.identity) || textOf(row.customerId) || textOf(row.customerName);
    if (key) credentialMatches.set(key, row);
  };

  if (username) {
    rows.forEach((row) => {
      if (
        textOf(row.customerUsername) === username
        || (Array.isArray(row.customerUsernames) && row.customerUsernames.some(value => textOf(value) === username))
      ) addCredentialMatch(row);
    });
    const identity = idx.identity({ username });
    if (identity) rows.forEach(row => { if (textOf(row.identity) === identity) addCredentialMatch(row); });
  }
  if (no) {
    rows.forEach((row) => {
      if (
        textOf(row.customerNo) === no
        || (Array.isArray(row.customerNos) && row.customerNos.some(value => textOf(value) === no))
      ) addCredentialMatch(row);
    });
    const identity = idx.identity({ no });
    if (identity) rows.forEach(row => { if (textOf(row.identity) === identity) addCredentialMatch(row); });
  }
  if (credentialMatches.size === 1) return Array.from(credentialMatches.values())[0];
  if (credentialMatches.size > 1) return undefined;
  if (username || no) return undefined;

  const name = textOf(party.customerName);
  if (!name) return undefined;
  const identity = idx.identity({ name });
  if (identity) {
    const byIdentity = rows.filter(row => textOf(row.identity) === identity);
    if (byIdentity.length > 0) return byIdentity[0];
  }
  const names = new Set([name, textOf(idx.currentNameOf(name))].filter(Boolean));
  const nameHits = rows.filter(row => (
    names.has(textOf(row.customerName))
    || (Array.isArray(row.customerNames) && row.customerNames.some(value => names.has(textOf(value))))
  ));
  const distinct = uniqueRows(nameHits);
  return distinct.length === 1 ? distinct[0] : undefined;
}

export async function fetchCustomerCreditSummary(): Promise<CustomerCreditSummaryResponse> {
  return fetchAnalyticsSummary<CustomerCreditSummaryResponse>('customer-credit');
}

export async function fetchCustomerRemainingCredit(
  party: CustomerCreditParty | null | undefined,
): Promise<number | null> {
  if (!party || (!textOf(party.customerId) && !textOf(party.customerCode)
    && !textOf(party.customerName) && !textOf(party.customerUsername) && !textOf(party.customerNo))) {
    return null;
  }
  const summary = await fetchCustomerCreditSummary();
  const row = resolveCustomerCreditRow(summary, party);
  if (!row) return null;
  const value = Number(row.remainingCredit);
  return Number.isFinite(value) ? value : null;
}
