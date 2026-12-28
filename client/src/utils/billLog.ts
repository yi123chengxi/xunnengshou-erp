/**
 * 账单操作日志工具
 * 存储方式：JSON 字符串存储在账单记录的 billLog 字段内
 * 每条日志：{ time, action, operator, detail? }
 */
import { formatBillDecimal } from './billDecimal';

// ==================== 类型 ====================

export interface BillLogEntry {
  time: string;         // 操作时间（toLocaleString）
  action: string;       // 操作类型
  operator: string;     // 操作人显示名
  detail?: string;      // 操作详情
}

// ==================== 操作人解析 ====================

/** 获取当前登录用户的显示名称 */
export const getCurrentUserDisplayName = (): string => {
  const username = localStorage.getItem('username') || '';
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const user = users.find((u: any) => u.username === username);
    if (user?.contactPerson) return user.contactPerson;
    if (user?.displayName) return user.displayName;
    if (user?.companyName) return user.companyName;
  } catch { /* ignore */ }
  return username;
};

/** 根据用户名解析显示名称 */
export const resolveOperatorName = (username: string): string => {
  if (!username) return '';
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const user = users.find((u: any) => u.username === username);
    if (user?.contactPerson) return user.contactPerson;
    if (user?.displayName) return user.displayName;
    if (user?.companyName) return user.companyName;
  } catch { /* ignore */ }
  return username;
};

// ==================== 日志读写 ====================

/** 从账单记录中读取日志 */
export const readBillLog = (record: any): BillLogEntry[] => {
  try {
    if (record?.billLog) {
      const parsed = typeof record.billLog === 'string' ? JSON.parse(record.billLog) : record.billLog;
      if (Array.isArray(parsed)) return parsed;
    }
  } catch { /* ignore */ }
  return [];
};

/** 向账单记录追加一条日志，返回更新后的 billLog JSON 字符串 */
export const appendBillLogEntry = (
  existingLog: string | undefined,
  action: string,
  operator?: string,
  detail?: string,
  time?: string,
): string => {
  let logs: BillLogEntry[] = [];
  try {
    const parsed = existingLog ? JSON.parse(existingLog) : [];
    if (Array.isArray(parsed)) logs = parsed;
  } catch { logs = []; }
  logs.push({
    time: time || new Date().toLocaleString('zh-CN'),
    action,
    operator: operator || getCurrentUserDisplayName(),
    ...(detail ? { detail } : {}),
  });
  return JSON.stringify(logs);
};

/** 历史账单没有日志时补一条创建/生成记录（已有日志不重复追加）。 */
export const ensureBillCreationLog = (
  record: any,
  action = '创建账单',
  operator?: string,
  detail?: string,
): any => {
  if (!record || readBillLog(record).length > 0) return record;
  return {
    ...record,
    billLog: appendBillLogEntry(
      undefined,
      action,
      operator || record?.creator || record?.recorder || '系统',
      detail,
      record?.createdAt || record?.createTime || undefined,
    ),
  };
};

// ==================== 字段映射 ====================

/** 供应商账单明细字段中文映射 */
export const SUPPLIER_BILL_FIELD_MAP: Record<string, string> = {
  id: '订单编号',
  outboundNo: '出库单号',
  auxDocNo: '辅助单据号',
  customerName: '客户名称',
  outboundDate: '出库日期',
  totalCount: '商品总数',
  productDetail: '货品明细',
  totalAmount: '商品总额',
  paidAmount: '已付金额',
  receivableAmount: '应收货款',
  reconResult: '对账结果',
  diffDesc: '差异说明',
  supplierReconPerson: '供应商对账人',
  purchaserReconPerson: '采购商对账人',
  items: '货品明细',
  image: '备注图片',
  creator: '创建人',
};

/** 采购商账单字段中文映射 */
export const PURCHASER_BILL_FIELD_MAP: Record<string, string> = {
  outboundNo: '出库单号',
  prefix: '单号前缀',
  supplier: '供应商',
  date: '日期',
  items: '货品明细',
  totalQty: '总数量',
  totalAmount: '采购金额',
  reconcileResult: '对账结果',
  diffNote: '差异说明',
  supplierReconciler: '供应商对账人',
  purchaserReconciler: '采购商对账人',
  recorder: '录入员',
  creator: '创建人',
  images: '图片',
  purchaserImages: '备注图片',
};

/** 通用字段名解析 */
export const resolveFieldName = (key: string, fieldMap: Record<string, string>): string => {
  return fieldMap[key] || key;
};

/**
 * 解析货品明细字符串为 Map<商品编码, 数量>
 * 支持分隔符：中文逗号"，"、英文逗号","、顿号"、"
 * 格式示例："6150-白色-35×3，6108-红色-36×5"
 */
const parseProductDetail = (str: string): Map<string, number> => {
  const map = new Map<string, number>();
  if (!str) return map;
  str.split(/[,，、]/).forEach(part => {
    const p = part.trim();
    if (!p) return;
    const m = p.match(/^(.+?)[×x*](\d+(?:\.\d+)?)$/);
    if (m) {
      const code = m[1].trim();
      const qty = Number(m[2]) || 0;
      map.set(code, (map.get(code) || 0) + qty);
    } else {
      map.set(p, (map.get(p) || 0) + 1);
    }
  });
  return map;
};

/**
 * 比较两个货品明细字符串，返回变更摘要（仅列出有差异的商品编码）
 * 返回 null 表示无差异
 */
const diffProductDetail = (oldStr: string, newStr: string): string | null => {
  const oldMap = parseProductDetail(oldStr);
  const newMap = parseProductDetail(newStr);
  const allCodes = new Set(Array.from(oldMap.keys()).concat(Array.from(newMap.keys())));
  const diffs: string[] = [];
  allCodes.forEach(code => {
    const oq = oldMap.get(code) || 0;
    const nq = newMap.get(code) || 0;
    if (oq === nq) return;
    if (oq === 0) {
      diffs.push(`+${code}×${nq}`);
    } else if (nq === 0) {
      diffs.push(`-${code}×${oq}`);
    } else {
      diffs.push(`${code}：${oq}→${nq}`);
    }
  });
  return diffs.length > 0 ? diffs.join('，') : null;
};

const itemCodeOf = (it: any): string => String(
  it?.productCode || it?.styleCode || it?.productName || it?.shortName || '未编码商品',
).trim() || '未编码商品';

const itemQtyOf = (it: any): number => Number(it?.quantity) || 0;

const itemPriceOf = (it: any): number => Number(it?.price ?? it?.unitPrice) || 0;

const numberText = (n: number): string => {
  if (!Number.isFinite(n)) return '0';
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10000) / 10000);
};

const keyedBillItems = (items: any): Array<{ key: string; code: string; label: string; item: any }> => {
  const occurrence = new Map<string, number>();
  return (Array.isArray(items) ? items : []).map((item: any) => {
    const code = itemCodeOf(item);
    const seq = (occurrence.get(code) || 0) + 1;
    occurrence.set(code, seq);
    return {
      key: `${code}#${seq}`,
      code,
      label: seq > 1 ? `${code}（第${seq}项）` : code,
      item,
    };
  });
};

const diffBillItems = (oldItems: any, newItems: any): string[] => {
  const oldList = keyedBillItems(oldItems);
  const newList = keyedBillItems(newItems);
  if (oldList.length === 0 && newList.length === 0) return [];
  const oldMap = new Map(oldList.map(x => [x.key, x]));
  const newMap = new Map(newList.map(x => [x.key, x]));
  const keys = Array.from(new Set(Array.from(oldMap.keys()).concat(Array.from(newMap.keys()))));
  const changes: string[] = [];
  keys.forEach(key => {
    const oldEntry = oldMap.get(key);
    const newEntry = newMap.get(key);
    if (!oldEntry && newEntry) {
      const it = newEntry.item;
      changes.push(`新增货品明细 ${newEntry.label}：数量 ${numberText(itemQtyOf(it))}，单价 ¥${formatBillDecimal(itemPriceOf(it))}`);
      return;
    }
    if (oldEntry && !newEntry) {
      const it = oldEntry.item;
      changes.push(`删除货品明细 ${oldEntry.label}：原数量 ${numberText(itemQtyOf(it))}，原单价 ¥${formatBillDecimal(itemPriceOf(it))}`);
      return;
    }
    if (!oldEntry || !newEntry) return;
    const oldIt = oldEntry.item;
    const newIt = newEntry.item;
    const oq = itemQtyOf(oldIt);
    const nq = itemQtyOf(newIt);
    const op = itemPriceOf(oldIt);
    const np = itemPriceOf(newIt);
    const parts: string[] = [];
    if (Math.abs(oq - nq) >= 1e-9) parts.push(`数量 ${numberText(oq)} → ${numberText(nq)}`);
    if (Math.abs(op - np) >= 0.000001) parts.push(`单价 ¥${formatBillDecimal(op)} → ¥${formatBillDecimal(np)}`);
    const metaFields: Array<[string, string, string]> = [
      ['styleCode', '款式编码', '款式编码'],
      ['color', '颜色', '颜色'],
      ['spec', '规格', '规格'],
      ['unit', '单位', '单位'],
      ['productType', '产品种类', '产品种类'],
    ];
    metaFields.forEach(([field, label]) => {
      const ov = String(oldIt?.[field] ?? '').trim();
      const nv = String(newIt?.[field] ?? '').trim();
      if (ov !== nv) parts.push(`${label} ${ov || '空'} → ${nv || '空'}`);
    });
    const oldName = String(oldIt?.productName ?? oldIt?.shortName ?? '').trim();
    const newName = String(newIt?.productName ?? newIt?.shortName ?? '').trim();
    if (oldName !== newName && (oldName || newName)) parts.push(`商品名称 ${oldName || '空'} → ${newName || '空'}`);
    if (parts.length > 0) changes.push(`修改货品明细 ${newEntry.label}：${parts.join('，')}`);
  });
  return changes;
};

/** 比较两个账单记录的差异，返回变更详情字符串 */
export const diffBillRecords = (
  oldRec: any,
  newRec: any,
  fieldMap: Record<string, string>,
  excludeKeys: string[] = [],
): string => {
  const changes: string[] = [];
  // 调用方通常传入“本次可修改字段”的补丁；只比较补丁内出现的键，避免把未提交字段误记为清空。
  const allKeys = new Set(Object.keys(newRec || {}));
  // 排除内部字段
  const skip = new Set(['key', 'billLog', 'createdAt', 'updatedAt', '_manual', ...excludeKeys]);
  const itemChanges = diffBillItems(oldRec?.items, newRec?.items);
  if (itemChanges.length > 0) changes.push(...itemChanges);
  allKeys.forEach(key => {
    if (skip.has(key) || key.startsWith('_')) return;
    const oldVal = oldRec?.[key];
    const newVal = newRec?.[key];
    // 货品明细已按行比较数量/单价/规格等，避免再重复输出汇总摘要
    if (key === 'items') return;
    if (key === 'image' || key === 'images' || key === 'purchaserImages' || key === 'supplierImages') {
      if (JSON.stringify(oldVal ?? null) !== JSON.stringify(newVal ?? null)) {
        const label = resolveFieldName(key, fieldMap);
        changes.push(`${label}：内容已修改`);
      }
      return;
    }
    // productDetail 字段：智能对比，仅显示有变更的商品编码
    if (key === 'productDetail') {
      if (itemChanges.length > 0) return;
      const o = String(oldVal ?? '');
      const n = String(newVal ?? '');
      if (o !== n) {
        const diff = diffProductDetail(o, n);
        if (diff) {
          changes.push(`货品明细变更：${diff}`);
        }
        // 不输出完整字符串对比，避免日志过长
      }
      return;
    }
    if (typeof oldVal === 'object' || typeof newVal === 'object') return;
    if (String(oldVal ?? '') !== String(newVal ?? '')) {
      const label = resolveFieldName(key, fieldMap);
      const o = oldVal !== undefined && oldVal !== null && oldVal !== '' ? String(oldVal) : '空';
      const n = newVal !== undefined && newVal !== null && newVal !== '' ? String(newVal) : '空';
      changes.push(`${label}：${o} → ${n}`);
    }
  });
  return changes.join('\n');
};

// ==================== 操作颜色 ====================

/** 账单日志操作类型 → 颜色 */
export const billLogColor = (action: string): string => {
  if (action.includes('创建')) return '#fa8c16';
  if (action.includes('系统')) return '#8c8c8c';
  if (action.includes('编辑')) return '#722ed1';
  if (action.includes('删除')) return '#f5222d';
  if (action.includes('发起对账')) return '#1677ff';
  if (action.includes('撤回')) return '#ff7a45';
  if (action.includes('按供方入账') || action.includes('按采方入账')) return '#13c2c2';
  if (action.includes('确认') || action.includes('对账完成')) return '#52c41a';
  if (action.includes('不相符') || action.includes('账目不符')) return '#f5222d';
  return '#595959';
};
