/**
 * 账单对账状态与可操作性判定（纯函数，供页面渲染/写入点与单测共用）。
 *
 * 背景（批次2）：账单明细行是订单的派生视图，每次刷新都按订单全量重建。旧实现只在
 * reconResult === '按采方入账' 时冻结金额三列，导致「确认无误 / 对账完成」这类同样已达成
 * 合意的行会被订单侧改写（取消/反取消/缺货拆分/拆分合并/编辑弹窗回算）覆盖金额，
 * 而会计分录只在状态跃迁入终态时按当时金额写入，两者从此脱钩且无任何留痕。
 * 这里把「哪些状态属于已入账终态」「行金额该锁还是该跟订单走」「按钮是否可点」
 * 收敛成单一判据，页面侧不再各写一套。
 */
import { roundBillDecimal } from './billDecimal';

/** 已入账终态：金额/明细锁定为对账时的数字，不再被订单重建覆盖，也不允许重复发起/撤回 */
export const RECON_BOOKED: string[] = ['对账完成', '确认无误', '按采方入账'];

/** 在途：已发送至对方，允许撤回，但不允许再次发起或就地确认无误 */
export const RECON_IN_FLIGHT = '已发起对账';

/** 初始态 */
export const RECON_PENDING = '待对账';

/** 订单来源账单允许执行对账动作的订单状态（与 initReconCore / handleBillConfirm 的校验同源） */
export const RECON_OK_ORDER_STATUS: string[] = ['已发货', '已完成'];

export const reconStateOf = (row: any): string => String(row?.reconResult || '').trim() || RECON_PENDING;

/** 是否已入账终态行（金额必须锁定） */
export const isBookedRow = (row: any): boolean => RECON_BOOKED.includes(reconStateOf(row));

/** 账单是否派生自订单（订单侧改写才会冲击金额） */
export const isOrderDerived = (row: any): boolean => String(row?.billSource || '').trim() === '订单';

/**
 * 订单来源账单的状态门槛：发货后订单状态直达「已完成」（打单拣货发货即完成交易），
 * 旧渲染判据只认「已发货」，与逻辑校验（已发货/已完成）不同源，导致撤回后发起对账按钮永久隐藏。
 */
export const orderStatusOkForRecon = (row: any): boolean =>
  !isOrderDerived(row) || RECON_OK_ORDER_STATUS.includes(String(row?.orderStatus || '').trim());

/** 可发起对账：终态与在途都不允许，且订单状态需达标 */
export const canInitRecon = (row: any): boolean =>
  !isBookedRow(row) && reconStateOf(row) !== RECON_IN_FLIGHT && orderStatusOkForRecon(row);

/**
 * 可确认无误：与发起对账同源判据。
 * 已发起对账后不可再「确认无误」——对账请求已在对方手上，本端单方确认会造成双方状态分叉。
 */
export const canConfirmBill = (row: any): boolean => canInitRecon(row);

/**
 * 可撤回对账：行状态为在途/已确认，或行状态滞后但对账库仍有存活记录
 * （存活记录是"到底发没发出去"的真值源，用于兜底历史数据：发起只改内存未落库时行会退回待对账）。
 */
export const canWithdrawRecon = (row: any, hasAliveRecon = false): boolean => {
  const st = reconStateOf(row);
  if (st === RECON_IN_FLIGHT || st === '确认无误') return true;
  return !!hasAliveRecon && !RECON_BOOKED.includes(st);
};

/**
 * 可撤回确认：仅本端单方「确认无误」可撤销，只抹掉本端的确认动作（对账单仍在对方手上，回到在途），
 * 不等于撤回对账。
 * 「对账完成 / 按采方入账」是双方已达成合意的终态，不在此列——本端不得单方抹掉入账结果。
 */
export const canRevertConfirm = (row: any): boolean => reconStateOf(row) === '确认无误';

/** 订单当前值（重建账单行时由订单算出），用于与已锁定行金额比对得出差额 */
export interface BillDerivedAmounts {
  totalCount: number;
  productDetail: string;
  totalAmount: number;
  paidAmount: number;
  items: any[];
}

/** 已锁定账单的不可变价格快照：后续改商品资料/订单/同步都不能改写这些字段。 */
export interface BillPriceLockSnapshot {
  items: any[];
  totalAmount: number;
  totalQty: number;
  totalCount?: number;
  productDetail?: string;
  status?: string;
  lockedAt: string;
}

export interface BillLockedFields extends BillDerivedAmounts {
  _priceLock?: BillPriceLockSnapshot;
  /** 仅终态行且与订单值存在差额时写入：订单当前金额 */
  _orderAmount?: number;
  /** 仅终态行且与订单值存在差额时写入：订单金额 − 账单锁定金额（元，最多四位小数） */
  _orderDiff?: number;
}

const cloneJson = <T,>(value: T): T => {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
};
const hasOwn = (obj: any, key: string): boolean => !!obj && Object.prototype.hasOwnProperty.call(obj, key);

export const isValidBillPriceLock = (lock: any): lock is BillPriceLockSnapshot =>
  !!lock && typeof lock === 'object' && Array.isArray(lock.items)
  && Number.isFinite(Number(lock.totalAmount));

/** 在当前账单金额尚未被改写前，生成不可变价格快照。 */
export const createBillPriceLock = (record: any, status?: string): BillPriceLockSnapshot => {
  const items = cloneJson(Array.isArray(record?.items) ? record.items : []);
  const totalQtyRaw = hasOwn(record, 'totalQty')
    ? Number(record.totalQty)
    : Number(record?.totalCount);
  const totalQty = Number.isFinite(totalQtyRaw)
    ? totalQtyRaw
    : items.reduce((sum: number, it: any) => sum + (Number(it?.quantity) || 0), 0);
  const lock: BillPriceLockSnapshot = {
    items,
    totalAmount: Number(record?.totalAmount) || 0,
    totalQty,
    lockedAt: new Date().toISOString(),
  };
  if (hasOwn(record, 'totalCount')) lock.totalCount = Number(record.totalCount) || 0;
  if (hasOwn(record, 'productDetail')) lock.productDetail = String(record.productDetail || '');
  const statusText = String(status ?? record?.reconcileResult ?? record?.reconResult ?? '').trim();
  if (statusText) lock.status = statusText;
  return lock;
};

export const applyBillPriceLock = (record: any, lock: BillPriceLockSnapshot): any => {
  const out: any = {
    ...record,
    items: cloneJson(lock.items),
    totalAmount: Number(lock.totalAmount) || 0,
    _priceLock: cloneJson(lock),
  };
  if (hasOwn(record, 'totalQty')) out.totalQty = Number(lock.totalQty) || 0;
  if (hasOwn(record, 'totalCount') || lock.totalCount !== undefined) {
    out.totalCount = Number(lock.totalCount ?? lock.totalQty) || 0;
  }
  if (hasOwn(record, 'productDetail') || lock.productDetail !== undefined) {
    out.productDetail = String(lock.productDetail ?? record?.productDetail ?? '');
  }
  return out;
};

/** 采购商账单：对账完成、已对账、按供方入账或本端确认无误后锁定价格。 */
export const PURCHASE_BILL_LOCKED: string[] = ['对账完成', '已对账', '按供方入账', '确认无误'];
export const isPurchaseBillLocked = (row: any): boolean =>
  PURCHASE_BILL_LOCKED.includes(purReconStateOf(row));

/**
 * 读取/同步账单时统一应用价格锁：
 * - 已锁定状态：首次从当前金额生成快照，以后始终以快照覆盖外来改价；
 * - 已撤回/未锁定状态：释放旧锁并写 null，向后端明确声明“允许后续重新计价”。
 */
export const normalizeBillPriceLock = (
  record: any,
  side: 'supplier' | 'purchaser',
): any => {
  const locked = side === 'purchaser' ? isPurchaseBillLocked(record) : isBookedRow(record);
  if (!locked) {
    if (hasOwn(record, '_priceLock') && record._priceLock !== null) {
      return { ...record, _priceLock: null };
    }
    return record;
  }
  const lock = isValidBillPriceLock(record?._priceLock)
    ? record._priceLock
    : createBillPriceLock(record, side === 'purchaser' ? record?.reconcileResult : record?.reconResult);
  const lockedRecord = applyBillPriceLock(record, lock);
  const sameItems = JSON.stringify(record?.items ?? []) === JSON.stringify(lockedRecord.items);
  const sameLock = JSON.stringify(record?._priceLock ?? null) === JSON.stringify(lockedRecord._priceLock);
  const sameTotal = Number(record?.totalAmount) === Number(lockedRecord.totalAmount);
  const sameQty = (!hasOwn(record, 'totalQty') && !hasOwn(lockedRecord, 'totalQty'))
    || Number(record?.totalQty) === Number(lockedRecord.totalQty);
  const sameCount = (!hasOwn(record, 'totalCount') && !hasOwn(lockedRecord, 'totalCount'))
    || Number(record?.totalCount) === Number(lockedRecord.totalCount);
  const sameDetail = String(record?.productDetail ?? '') === String(lockedRecord.productDetail ?? '');
  return sameItems && sameLock && sameTotal && sameQty && sameCount && sameDetail ? record : lockedRecord;
};

/**
 * 重建账单行时的金额/明细归属裁决：
 * - 未入账且未人工编辑：跟随订单当前值（发货/拆单等正常流转能实时反映）；
 * - 未入账但已在账单中人工修改：保留人工修改后的数量、单价与金额，不再被订单重建覆盖；
 * - 已入账行：锁定账单自身入账时的商品总额与明细（对账标的），
 *   订单值与其不一致时只挂差额标记（_orderAmount/_orderDiff）供列表提示，绝不改写已入账金额；
 * - 已付金额始终跟随订单：收款是独立于对账争议的事实事件，冻结会让发货后新收款不再体现在账单上。
 * 差额为 0 时清空标记，避免存储里堆积无意义字段。
 */
export const resolveBillAmountFields = (prev: any, derived: BillDerivedAmounts): BillLockedFields => {
  if (!isBookedRow(prev)) {
    if (prev?._billEdited === true && Array.isArray(prev.items)) {
      const items = cloneJson(prev.items);
      const computedQty = items.reduce((sum: number, it: any) => sum + (Number(it?.quantity) || 0), 0);
      const computedAmount = roundBillDecimal(items.reduce(
        (sum: number, it: any) => sum + (Number(it?.quantity) || 0) * (Number(it?.price ?? it?.unitPrice) || 0),
        0,
      ));
      return {
        items,
        totalCount: Number.isFinite(Number(prev.totalCount)) ? Number(prev.totalCount) : computedQty,
        totalAmount: Number.isFinite(Number(prev.totalAmount)) ? roundBillDecimal(Number(prev.totalAmount)) : computedAmount,
        productDetail: String(prev.productDetail || items.map(
          (it: any) => `${it.productCode || it.styleCode || ''}×${Number(it.quantity) || 0}`,
        ).join('，')),
        paidAmount: Number(derived.paidAmount) || 0,
      };
    }
    return { ...derived };
  }
  // 优先使用不可变快照；没有快照的历史终态账单单次补建，之后不再跟随任何外部改价。
  const priceLock = isValidBillPriceLock(prev._priceLock)
    ? prev._priceLock
    : createBillPriceLock(prev, reconStateOf(prev));
  const lockedAmount = Number(priceLock.totalAmount) || 0;
  const orderAmount = Number(derived.totalAmount) || 0;
  const diff = roundBillDecimal(orderAmount - lockedAmount);
  const lockedItems = priceLock.items.length ? priceLock.items : (Array.isArray(prev.items) ? prev.items : derived.items);
  const lockedCount = Number(priceLock.totalCount ?? priceLock.totalQty)
    || lockedItems.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0);
  const out: BillLockedFields = {
    items: lockedItems,
    totalAmount: lockedAmount,
    paidAmount: Number(derived.paidAmount) || 0,
    totalCount: lockedCount,
    productDetail: priceLock.productDetail
      || (lockedItems.length ? lockedItems.map((it: any) => `${it.productCode || ''}×${Number(it.quantity) || 0}`).join('，') : derived.productDetail),
    _priceLock: priceLock,
  };
  if (Math.abs(diff) >= 0.00005) { out._orderAmount = orderAmount; out._orderDiff = diff; }
  return out;
};

/** 行状态与对账库存活记录的一致性自愈结果 */
export const deriveReconState = (row: any, hasAliveRecon: boolean): { reconResult: string; changed: boolean } => {
  const st = reconStateOf(row);
  // 发起只写了内存未落库（或落库被旧端覆盖）时，行会退回待对账而对账记录仍存活 → 补回在途态
  if (hasAliveRecon && st === RECON_PENDING) return { reconResult: RECON_IN_FLIGHT, changed: true };
  return { reconResult: st, changed: false };
};

/* ==================== 采购商侧（采购账单）判据 ====================
 * 采购商平台的行状态字段是 reconcileResult（供应商侧叫 reconResult），终态值域也不同：
 * 供应商按「按采方入账」收口，采购商按「已对账 / 按供方入账」收口。两侧共用本文件，
 * 但各自一套常量与函数，避免把一方的值域口径套到另一方（曾出现过把「确认无误」
 * 并进采购商 RECON_DONE 的误判，会让确认档直接生成会计分录）。
 */

/** 采购商侧对账终态：双方已达成合意，本端不得再单方改写 */
export const RECON_PUR_DONE: string[] = ['对账完成', '已对账', '按供方入账'];

/** 采购商侧本端单方确认档（与供应商侧「确认无误」同语义、同档显示） */
export const RECON_PUR_CONFIRMED = '确认无误';

/** 采购商账单行状态归一（未发起对账时为空串，语义等同未对账） */
export const purReconStateOf = (row: any): string => String(row?.reconcileResult || '').trim();

/**
 * 采购商可确认无误：未作废、未处于对账终态、未确认过。
 * 与供应商侧 canConfirmBill 的差异：采购商在「已发起对账」后仍允许确认——采购账单常由
 * 供应商先行发起，若沿用供应商门槛会让本端永远没有确认入口，无法给供应商侧的撤回拦截
 * （读 purResult）提供生产者。争议中的「不相符」同样可被确认覆盖，表示争议已解决。
 */
export const canPurConfirm = (row: any): boolean => !row?.voided
  && !RECON_PUR_DONE.includes(purReconStateOf(row))
  && purReconStateOf(row) !== RECON_PUR_CONFIRMED;

/** 采购商可撤回确认：仅本端单方「确认无误」可撤销，终态不得单方抹掉 */
export const canPurRevertConfirm = (row: any): boolean => !row?.voided && purReconStateOf(row) === RECON_PUR_CONFIRMED;
