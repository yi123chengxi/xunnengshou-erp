/**
 * 退货登记落库工具（供应商账单明细 / 采购商采购账单 双端共用）
 *
 * - buildSupplierReturnRow：供应商平台「账单明细」的负数退货行（_manual 行，重建账单时保留）；
 * - buildPurchaserReturnBill：采购商平台「采购账单」的负数退货单（billSource=退货登记）；
 * - writeReturnStockFlows：库存联动 —— 供应商侧退货仓入库（purchase_receiving_）、采购商侧退货出库（inventory_outbound_），
 *   并经 updateProductStock 同步实际库存与库存变化日志；按退货单号幂等，重复登记不重复写流水。
 */
import { updateProductStock } from './stockUtils';
import { appendRowsToRemoteKey } from './serverSync';
import { appendBillLogEntry } from './billLog';
import type { ReturnRegisterPayload } from '../components/ReturnRegisterModal';

/**
 * 退货登记下拉值编码：对方（直接客户 / 裸供应商条目）没有注册账号时，用 # 前缀合成一个
 * 唯一非空值占位（下拉必须靠 value 区分选项），提交时由 accountOfValue 还原为空账号——
 * 退货行只按名称落库，对方侧库存联动因账号为空自动跳过。
 */
export const NO_ACCOUNT_PREFIX = '#';
/** 由「账号 + 名称」得到下拉 value：有账号用账号，无账号合成 #名称 */
export const optionValueOf = (username: string, label: string): string =>
  String(username || '').trim() || `${NO_ACCOUNT_PREFIX}${String(label || '').trim()}`;
/** 由下拉 value 还原真实账号：合成值返回空串 */
export const accountOfValue = (value: string): string =>
  String(value || '').startsWith(NO_ACCOUNT_PREFIX) ? '' : String(value || '').trim();

/** 按公司名称反查注册账号 username（registeredUsers 全量账号池） */
export const resolveUsernameByCompany = (companyName: string): string => {
  const name = String(companyName || '').trim();
  if (!name) return '';
  try {
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const u = users.find((x: any) => String(x?.companyName || '').trim() === name);
    return u?.username || '';
  } catch { return ''; }
};

/** 当前数据归属账号的公司名称 */
export const getOwnCompanyName = (owner: string): string => {
  try {
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const u = users.find((x: any) => x?.username === owner);
    return u?.companyName || owner;
  } catch { return owner; }
};

const readList = (key: string): any[] => {
  try { const l = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
};

const negSupplierItems = (p: ReturnRegisterPayload) => p.items.map(it => ({
  // 款式编码与采购端口径一致：缺省时取商品编码前缀（6981-黑色-36 → 6981），供款式编码汇总列/导出展示
  styleCode: String(it.productCode || '').split('-')[0],
  productCode: it.productCode,
  productName: it.productName || '',
  color: it.color || '',
  spec: it.spec || '',
  quantity: -it.quantity,
  price: it.unitPrice,
  amount: -Math.round(it.quantity * it.unitPrice * 100) / 100,
}));

const negPurchaserItems = (p: ReturnRegisterPayload) => p.items.map(it => ({
  styleCode: String(it.productCode || '').split('-')[0],
  productCode: it.productCode,
  productName: it.productName || '',
  color: it.color || '',
  spec: it.spec || '',
  quantity: -it.quantity,
  unitPrice: it.unitPrice,
  amount: -Math.round(it.quantity * it.unitPrice * 100) / 100,
  productType: '',
}));

/** 供应商平台账单明细退货行（_manual 保留行：订单重建账单时不丢失） */
export const buildSupplierReturnRow = (
  p: ReturnRegisterPayload,
  opts: { customerName: string; counterpartyUsername: string; now: string; operator?: string },
) => {
  const creator = opts.operator || '系统';
  return {
    key: `bill-${p.returnNo}`,
    id: p.returnNo,
    _manual: true,
    outboundNo: p.returnNo,
    docType: 'return',
    returnNo: p.returnNo,
    linkedOutboundNo: p.linkedOutboundNo,
    returnReason: p.reason,
    customerName: opts.customerName,
    counterpartyUsername: opts.counterpartyUsername,
    outboundDate: p.date,
    createdAt: opts.now,
    creator,
    totalCount: -p.totalQty,
    productDetail: p.items.map(it => `${it.productCode}×-${it.quantity}`).join('，'),
    totalAmount: -p.totalAmount,
    paidAmount: 0,
    billSource: '退货登记',
    orderStatus: '',
    reconResult: '待对账',
    diffDesc: '',
    supplierReconPerson: '',
    purchaserReconPerson: '',
    confirmTime: '',
    items: negSupplierItems(p),
    billLog: appendBillLogEntry(
      undefined,
      '退货登记',
      creator,
      `生成负数退货账单 ${p.returnNo}${p.linkedOutboundNo ? `，关联原单 ${p.linkedOutboundNo}` : ''}${p.reason ? `，原因：${p.reason}` : ''}`,
      opts.now,
    ),
  };
};

/**
 * 采购商平台采购账单退货单（负数账单，参与发起对账/会计分录冲抵）
 * supplierUsername 是跨租户写入凭证：采购账单已迁 /api/bizdata/purchases 记录级真表，
 * 服务端按行凭证判定「这一行是不是对方供应商的」，缺它则供应商侧后续的对账回写会被拒。
 * 与手工建单（PurchaserBillPage 新增弹窗）同口径；账号为空时留待名称自愈回填。
 */
export const buildPurchaserReturnBill = (p: ReturnRegisterPayload, opts: { operator: string; supplierName: string; now: string; supplierUsername?: string }, billLog?: any) => ({
  key: `bill-${p.returnNo}`,
  outboundNo: p.returnNo,
  prefix: 'RT',
  supplier: opts.supplierName,
  supplierUsername: opts.supplierUsername || '',
  date: p.date,
  items: negPurchaserItems(p),
  images: [],
  recorder: opts.operator,
  creator: opts.operator || '系统',
  totalQty: -p.totalQty,
  totalAmount: -p.totalAmount,
  reconcileResult: '',
  diffNote: '',
  supplierReconciler: '',
  purchaserReconciler: '',
  supplierImages: [],
  purchaserImages: [],
  createdAt: opts.now,
  billSource: '退货登记',
  docType: 'return',
  returnNo: p.returnNo,
  linkedOutboundNo: p.linkedOutboundNo,
  returnReason: p.reason,
  billLog: billLog || appendBillLogEntry(
    undefined,
    '退货登记',
    opts.operator || '系统',
    `生成负数退货账单 ${p.returnNo}${p.linkedOutboundNo ? `，关联原单 ${p.linkedOutboundNo}` : ''}${p.reason ? `，原因：${p.reason}` : ''}`,
    opts.now,
  ),
});

/** 库存联动：供应商退货仓入库 + 采购商退货出库（按退货单号幂等） */
export const writeReturnStockFlows = (p: ReturnRegisterPayload, opts: {
  supplierOwner: string; purchaserOwner: string; operator: string;
  supplierCompanyName: string; purchaserCompanyName: string;
}): void => {
  const now = new Date().toLocaleString('zh-CN');
  const readProducts = (owner: string) => readList(`pageData_basic-data_product-list_${owner}`);
  // 供应商侧：退货仓入库（purchase_receiving_ 流水 + 实际库存增加）
  if (opts.supplierOwner) {
    const recvKey = `purchase_receiving_${opts.supplierOwner}`;
    const recv = readList(recvKey);
    if (!recv.some((r: any) => r.key === p.returnNo || r.docNo === p.returnNo)) {
      const prods = readProducts(opts.supplierOwner);
      p.items.forEach(it => {
        const prod = prods.find((x: any) => x.productCode === it.productCode);
        const before = Number(prod?.actualStock) || 0;
        updateProductStock(it.productCode, before + it.quantity, {
          type: '入库', changeQty: it.quantity, beforeStock: before,
          relatedDocNo: p.returnNo, operator: opts.operator, remark: '退货入库（退货仓）',
        }, opts.supplierOwner);
      });
      void appendRowsToRemoteKey(recvKey, [{
        key: p.returnNo, docNo: p.returnNo, type: '退货入库', supplierName: opts.purchaserCompanyName,
        items: p.items.map(it => ({ productCode: it.productCode, productName: it.productName || '', unit: '', spec: it.spec || '', quantity: it.quantity, price: it.unitPrice, remark: '退货入库' })),
        operator: opts.operator, createTime: now, status: '已入库',
        remark: `退货入库（退货仓）${p.linkedOutboundNo ? ` 原单 ${p.linkedOutboundNo}` : ''}${p.reason ? ` 原因：${p.reason}` : ''}`,
      }], (r: any) => String(r?.key || r?.docNo || ''));
    }
  }
  // 采购商侧：退货出库（inventory_outbound_ 流水 + 实际库存扣减）
  if (opts.purchaserOwner) {
    const outKey = `inventory_outbound_${opts.purchaserOwner}`;
    const out = readList(outKey);
    if (!out.some((r: any) => r.key === p.returnNo || r.docNo === p.returnNo)) {
      const prods = readProducts(opts.purchaserOwner);
      p.items.forEach(it => {
        const prod = prods.find((x: any) => x.productCode === it.productCode);
        const before = Number(prod?.actualStock) || 0;
        updateProductStock(it.productCode, before - it.quantity, {
          type: '出库', changeQty: -it.quantity, beforeStock: before,
          relatedDocNo: p.returnNo, operator: opts.operator, remark: '退货出库至供应商',
        }, opts.purchaserOwner);
      });
      void appendRowsToRemoteKey(outKey, [{
        key: p.returnNo, docNo: p.returnNo, type: '退货出库',
        items: p.items.map(it => ({ productCode: it.productCode, productName: it.productName || '', unit: '', spec: it.spec || '', currentStock: Number(prodsFind(prods, it.productCode)) || 0, quantity: it.quantity, remark: '退货出库' })),
        operator: opts.operator, createTime: now, status: '已出库',
        remark: `退货出库至供应商 ${opts.supplierCompanyName}${p.linkedOutboundNo ? ` 原单 ${p.linkedOutboundNo}` : ''}${p.reason ? ` 原因：${p.reason}` : ''}`,
      }], (r: any) => String(r?.key || r?.docNo || ''));
    }
  }
};

const prodsFind = (prods: any[], code: string) => {
  const p = prods.find((x: any) => x.productCode === code);
  return p?.actualStock ?? 0;
};
