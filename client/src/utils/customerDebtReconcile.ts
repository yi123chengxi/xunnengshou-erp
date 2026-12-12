/**
 * 客户欠款对账纯函数（与 server/src/services/analytics.ts 的 debtTotals 同一前提：
 * 金额只在服务端按主体身份现算，前端不得另拼公式）。
 *
 * 解决的问题：老板看板「客户欠款总和」汇总的是服务端在册主体全集，而客户基础信息顶部
 * 「应收欠款总额」历史上只汇总本机已上屏的列表行。服务端存在挂账但本机列表没有对应行时
 * （其他设备/账号新增、绑定行被本机剪枝、旧快照镜像滞后），两边必然对不上。
 * 这里把「服务端主体行」与「本机已认领主体」做成显式集合差，供页面补行与取总额复用。
 */

export interface ServerDebtRowLike {
  identity?: string;
  archived?: boolean;
  customerName?: string;
  customerId?: string;
  customerNo?: string;
  customerUsername?: string;
  purchaseAmount?: number;
  receivedAmount?: number;
  dueAmount?: number;
  orderOccupied?: number;
  baseCredit?: number;
  effectiveCredit?: number;
  remainingCredit?: number;
}

const round2 = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;

/** 本机列表行已经认领的服务端主体身份键（同一主体只显示一行，避免金额重复累加） */
export function claimedIdentitiesOf(statsList: Array<{ identity?: string } | undefined | null>): Set<string> {
  const set = new Set<string>();
  (statsList || []).forEach((stats) => {
    const identity = String(stats?.identity || '');
    if (identity) set.add(identity);
  });
  return set;
}

/**
 * 服务端有挂账金额、但本机列表没有对应行的主体：
 * - archived（已归档分区）不补，归档主体只在「已归档客户」页签按同口径给数；
 * - 已被本机任一行按身份键认领的不补；
 * - 采购/已收/欠款三项全为 0 的主体不影响总额也不补，避免历史空档案刷出噪音行。
 */
export function pickUnlistedServerRows<T extends ServerDebtRowLike>(rows: T[], claimed: Set<string>): T[] {
  return (rows || []).filter((row) => {
    if (!row || row.archived) return false;
    if (row.identity && claimed.has(row.identity)) return false;
    return round2(row.purchaseAmount) !== 0 || round2(row.receivedAmount) !== 0 || round2(row.dueAmount) !== 0;
  });
}

/**
 * 顶部「应收欠款总额」取数：
 * - 未筛选时以服务端在册主体合计为准，与老板看板「客户欠款总和」由构造保证同值；
 * - 一旦页签/搜索/等级/类型/业务员任一生效，退回当前上屏行求和（保持总额随筛选联动的语义）；
 * - 服务端合计不可用（首屏未到位、接口失败）时同样回退本地上屏行求和，绝不用 0 覆盖。
 */
export function resolveHeaderDebt(opts: {
  filtersActive: boolean;
  serverDueAmount?: number | null;
  listedSum: number;
}): number {
  // null 经 Number() 会得到 0，必须先行排除，否则服务端未到位时顶部总额会被归零
  const raw = opts.serverDueAmount;
  const server = raw === null || raw === undefined ? NaN : Number(raw);
  if (!opts.filtersActive && Number.isFinite(server)) return round2(server);
  return round2(opts.listedSum);
}

/** 顶部总额与本地上屏行合计的差额（服务端口径减去列表口径），用于「待核主体」提示 */
export function debtGapAmount(headerDebt: number, listedSum: number): number {
  return round2(Number(headerDebt) || 0) - round2(Number(listedSum) || 0);
}
