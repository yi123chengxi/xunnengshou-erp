import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Card, Table, Button, Space, Tag, message, Typography, Modal, Input, InputNumber, DatePicker,
  Row, Col, Image, Popover, Empty, Upload, Select, Descriptions, Checkbox, AutoComplete, Alert, Dropdown,
  Radio, Tooltip, Spin,
} from 'antd';
import {
  PlusOutlined, FileTextOutlined, PictureOutlined, DeleteOutlined, TeamOutlined, ReloadOutlined,
  CameraOutlined, CopyOutlined, EditOutlined, EyeOutlined, SettingOutlined, ShopOutlined,
  SearchOutlined, ShoppingCartOutlined, SwapOutlined, UndoOutlined, ClockCircleOutlined,
  MenuOutlined, DownloadOutlined, FileExcelOutlined, RollbackOutlined, StopOutlined,
  MoreOutlined, CheckCircleOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import useResizableColumns from '../hooks/useResizableColumns';
import FieldConfigModal from '../components/FieldConfigModal';
import { appendBillLogEntry, readBillLog, billLogColor, resolveOperatorName, diffBillRecords, PURCHASER_BILL_FIELD_MAP, getCurrentUserDisplayName, ensureBillCreationLog } from '../utils/billLog';
import { refreshSupplierPurchase } from '../utils/paySummary';
import { isAccountingMode, writeAutoEntries, removeAutoEntries, loadSubjectOptions } from '../utils/accountingBridge';
import { downloadBillExportCsv, BillItemExportRow, loadExportFieldCfg, loadProductMasterMap, resolveItemColorSpec } from '../utils/billItemsExport';
import BillExportFieldModal from '../components/BillExportFieldModal';
import BillLogModal from '../components/BillLogModal';
import ReturnRegisterModal from '../components/ReturnRegisterModal';
import type { ReturnRegisterPayload } from '../components/ReturnRegisterModal';
import { buildPurchaserReturnBill, writeReturnStockFlows, getOwnCompanyName, optionValueOf } from '../utils/returnRegister';
import { hasBillItemData, isReturnBill, normalizeEditableBillQuantity } from '../utils/billReturnEdit';
import { BILL_SOURCE_BY_SUPPLIER, resolveBillSource } from '../utils/billSource';
import {
  calculateBillLineAmount,
  formatBillDecimal,
  formatBillDecimalInput,
  normalizeBillUnitPrice,
  parseBillDecimalInput,
  roundBillDecimal,
  sumBillAmounts,
} from '../utils/billDecimal';
import { findDuplicateOutboundBills } from '../utils/billDuplicateCheck';
import { safeSetItem } from '../utils/storageQuota';
import { saveDataset, loadDataset, readProductListSync, loadProductListLatest } from '../utils/dataStore';
import { reloadAfterPull, flushDatasetUploadAsync } from '../utils/serverSync';
import { compressImageFile } from '../utils/imageCompress';
import { absoluteImageUrl, attachImageToRecord } from '../utils/imageSpace';
import { loadSupplierFinishedProducts, loadSupplierProducts, resolveSupplierOwnerOfEntry } from '../utils/supplierProducts';
import { loadRoleRecords, loadRoleAll, upsertRecords, loadAllReconRecordsUnion } from '../utils/reconStore';
import {
  RECON_PUR_DONE, RECON_PUR_CONFIRMED, canPurConfirm, canPurRevertConfirm,
  createBillPriceLock, normalizeBillPriceLock, isPurchaseBillLocked,
} from '../utils/reconState';
import { resolveLatestCompanyName } from '../utils/nameSync';
import { appMatchesSupplierEntry, purchaserNoOf, myCompanyNo, findUserByNoOrUniqueName, noFromUsername } from '../utils/cooperationCred';
import { fetchAnalyticsSummary } from '../utils/analyticsApi';
import { resolveProductItemMeta } from '../utils/productItemEnrichment';
import { productStoredShortName } from '../utils/productShortName';
import { buildReconStyleCompare } from '../utils/reconciliationStyle';
import {
  aliveReconOfBill as aliveReconOf,
  matchPurchaserInitiatedRecon as matchPurchaserRecon,
  matchSupplierInitiatedRecon as matchSupplierRecon,
} from '../utils/reconciliationBillMatch';
import { isBillInDateRange } from '../utils/billDate';
import { summarizePurchaseBills } from '../utils/purchaseBillSummary';

const { Text } = Typography;
const { RangePicker } = DatePicker;
const PRIMARY = '#1890ff';

// 明细行是否有效（有编码/数量/单价任一即保留，避免负数的退货行被误过滤）
const hasData = (it: BillItem) => hasBillItemData(it);

// 对账终态（对账完成/已对账/按供方入账）与本端单方确认档（确认无误）：
// 判据与供应商平台账单明细同一真值源（utils/reconState 采购商套），页面不再内联字符串比较。
// 确认档不并入 RECON_DONE——那是会计入账与列表筛选的口径（已核对但双方尚未走到终态）
const RECON_DONE = RECON_PUR_DONE;
const RECON_CONFIRMED = RECON_PUR_CONFIRMED;
/** 账单创建时间（毫秒）：createdAt 优先（兼容 'YYYY/M/D HH:mm:ss' 与 ISO），缺失时回退 key 内时间戳、账单日期；用于列表按最新创建排前 */
const billCreatedMs = (b: any): number => {
  const raw = String(b?.createdAt || '');
  if (raw) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
    const m = raw.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)).getTime();
      if (!Number.isNaN(t)) return t;
    }
  }
  const km = String(b?.key || '').match(/(\d{13})/);
  if (km) return Number(km[1]);
  const dm = String(b?.date || '').match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (dm) return new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])).getTime();
  return 0;
};

const formatBillCreatedAt = (record: any): string => {
  const raw = String(record?.createdAt || record?.createTime || '').trim();
  if (raw) {
    const parsed = dayjs(raw);
    if (parsed.isValid()) return parsed.format('YYYY-MM-DD HH:mm:ss');
    return raw.replace(/\//g, '-');
  }
  const fallback = billCreatedMs(record);
  return fallback > 0 ? dayjs(fallback).format('YYYY-MM-DD HH:mm:ss') : '—';
};

// 默认5行空明细
const emptyRows = (): BillItem[] => Array.from({ length: 5 }, () => ({ styleCode: '', productCode: '', color: '', spec: '', quantity: 0, unitPrice: 0, amount: 0, productType: '', unit: '' }));

/** 合并相同商品编码的明细行（数量求和，单价取第一条，金额重算） */
const mergeDuplicateItems = (items: BillItem[]): BillItem[] => {
  const map = new Map<string, BillItem>();
  const order: string[] = [];
  items.forEach(it => {
    const code = (it.productCode || '').trim();
    const unitPrice = normalizeBillUnitPrice(it.unitPrice);
    const quantity = Number(it.quantity) || 0;
    if (!code) { // 空编码行保留
      const key = `__empty_${Date.now()}_${Math.random()}`;
      map.set(key, { ...it, quantity, unitPrice, amount: calculateBillLineAmount(quantity, unitPrice) });
      order.push(key);
      return;
    }
    if (map.has(code)) {
      const existing = map.get(code)!;
      existing.quantity += Number(it.quantity) || 0;
      existing.amount = calculateBillLineAmount(existing.quantity, existing.unitPrice);
    } else {
      map.set(code, {
        ...it,
        quantity,
        unitPrice,
        amount: calculateBillLineAmount(quantity, unitPrice),
      });
      order.push(code);
    }
  });
  return order.map(k => map.get(k)!);
};

/** 合并重复编码并返回被合并的编码列表（用于提示/高亮） */
const mergeWithDuplicateInfo = (items: BillItem[]): { merged: BillItem[]; dupCodes: string[] } => {
  const countMap = new Map<string, number>();
  items.forEach(it => {
    const code = (it.productCode || '').trim();
    if (code) countMap.set(code, (countMap.get(code) || 0) + 1);
  });
  const dupCodes = Array.from(countMap.entries()).filter(([, c]) => c > 1).map(([code]) => code);
  return { merged: mergeDuplicateItems(items), dupCodes };
};

interface BillItem { styleCode: string; productCode: string; color: string; spec: string; quantity: number; unitPrice: number; amount: number; productType?: string; unit?: string; }
interface BillRecord {
  key: string;
  outboundNo: string;
  prefix: string;
  supplier: string;
  date: string;
  items: BillItem[];
  images: string[];
  recorder: string;
  creator?: string;
  totalQty: number;
  totalAmount: number;
  reconcileResult: string;
  diffNote: string;
  supplierReconciler: string;
  purchaserReconciler: string;
  supplierImages: string[];
  purchaserImages: string[];
  createdAt: string;
  billLog?: string;
  auxDocNo?: string;
  linkedSupplierBillId?: string;
  billSource?: string; // 账单来源：手工新增 / 订单发货 / 退货登记 / 按供方入账
  docType?: 'outbound' | 'return'; // 单据类型：return=退货登记负数账单
  returnNo?: string;
  linkedOutboundNo?: string;
  returnReason?: string;
}

// 供应商候选排序：已合作优先，其余按合作流程推进程度
const SUP_STATUS_ORDER: Record<string, number> = { approved: 0, terminating: 1, pending: 2, terminated: 3 };
// 非「已合作」状态在候选列表中显式标注，避免误选未建立合作的供应商
const SUP_STATUS_TAG: Record<string, { text: string; color: string }> = {
  pending: { text: '待合作', color: 'orange' },
  terminating: { text: '解除中', color: 'gold' },
  terminated: { text: '已解除', color: 'default' },
};

/** 数量/金额区间判断：区间串格式「最小~最大」，留空一侧表示不限；退货负数按带符号比较 */
const numInRange = (raw: any, range: string): boolean => {
  const [minS = '', maxS = ''] = String(range || '').split('~');
  const hasMin = String(minS).trim() !== '';
  const hasMax = String(maxS).trim() !== '';
  if (!hasMin && !hasMax) return true;
  const n = Number(raw) || 0;
  const min = hasMin ? Number(minS) : null;
  const max = hasMax ? Number(maxS) : null;
  if (min !== null && Number.isFinite(min) && n < min) return false;
  if (max !== null && Number.isFinite(max) && n > max) return false;
  return true;
};

/** 区间搜索控件：两个数值输入框（最小/最大），输入数值即可，无步进按钮 */
const NumberRangeInput: React.FC<{
  value: string;
  label: string;
  onChange: (v: string) => void;
  onPressEnter?: () => void;
}> = ({ value, label, onChange, onPressEnter }) => {
  const [minS = '', maxS = ''] = String(value || '').split('~');
  const toNum = (t: string): number | null => {
    if (String(t).trim() === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  const emit = (a: number | null, b: number | null) => {
    const left = a === null || !Number.isFinite(a) ? '' : String(a);
    const right = b === null || !Number.isFinite(b) ? '' : String(b);
    onChange(!left && !right ? '' : `${left}~${right}`);
  };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }} title={`${label}区间：最小 ~ 最大（留空一侧表示不限）`}>
      <InputNumber size="small" controls={false} style={{ flex: 1, minWidth: 0 }} placeholder={`${label}最小`}
        value={toNum(minS)} onChange={v => emit(v == null ? null : Number(v), toNum(maxS))} onPressEnter={onPressEnter} />
      <span style={{ color: '#bfbfbf', flex: 'none' }}>~</span>
      <InputNumber size="small" controls={false} style={{ flex: 1, minWidth: 0 }} placeholder={`${label}最大`}
        value={toNum(maxS)} onChange={v => emit(toNum(minS), v == null ? null : Number(v))} onPressEnter={onPressEnter} />
    </div>
  );
};

const PurchaserBillPage: React.FC = () => {
  const [serverPurchaseTotals, setServerPurchaseTotals] = useState({
    totalAmount: 0,
    totalQty: 0,
    count: 0,
    voidedCount: 0,
  });
  const username = localStorage.getItem('username') || '';
  const getDataOwner = () => {
    const isSub = localStorage.getItem('isSubAccount') === 'true';
    if (isSub) return localStorage.getItem('parentAccount') || username;
    return username;
  };
  const storageKey = 'purchaser_bills_' + getDataOwner();
  const supplierStorageKey = 'purchaser_suppliers_' + getDataOwner();
  useEffect(() => {
    let alive = true;
    let loadSeq = 0;
    let scheduleTimer: number | null = null;
    const load = () => {
      const seq = ++loadSeq;
      void fetchAnalyticsSummary<{ totals: typeof serverPurchaseTotals }>('purchaser-bills')
        .then(data => {
          if (!alive || seq !== loadSeq || !data.totals) return;
          const next = data.totals;
          // 数值没变时保留旧 state 引用，避免全局轮询触发整张采购账单表无意义重绘。
          setServerPurchaseTotals(prev => (
            prev.totalAmount === next.totalAmount
            && prev.totalQty === next.totalQty
            && prev.count === next.count
            && prev.voidedCount === next.voidedCount
          ) ? prev : next);
        })
        .catch(() => { /* 保留上一份服务端结果 */ });
    };
    const scheduleLoad = () => {
      if (scheduleTimer !== null) window.clearTimeout(scheduleTimer);
      scheduleTimer = window.setTimeout(() => {
        scheduleTimer = null;
        load();
      }, 250);
    };
    load();
    window.addEventListener('sync-data-updated', scheduleLoad);
    const onVisibility = () => { if (document.visibilityState === 'visible') scheduleLoad(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      if (scheduleTimer !== null) window.clearTimeout(scheduleTimer);
      window.removeEventListener('sync-data-updated', scheduleLoad);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  // 退货登记弹窗开关（声明在此处：供应商候选 supplierOptions 需要以它作为重新取数的时机）
  const [returnVisible, setReturnVisible] = useState(false);

  // 字段显示控制
  const BILL_ALL_FIELDS = [
    { key: 'outboundNo', label: '出库单号' },
    { key: 'auxDocNo', label: '辅助单据号' },
    { key: 'date', label: '日期' },
    { key: 'createdAt', label: '创建时间' },
    { key: 'creator', label: '创建人' },
    { key: 'styleCode', label: '款式编号' },
    { key: 'productCode', label: '商品编码' },
    { key: 'qty', label: '数量' },
    { key: 'amount', label: '采购金额' },
    { key: 'supplier', label: '供应商' },
    { key: 'billSource', label: '账单来源' },
    { key: 'reconcileResult', label: '对账结果' },
    { key: 'diffNote', label: '差异说明' },
    { key: 'supplierReconciler', label: '供应商对账人' },
    { key: 'purchaserReconciler', label: '采购商对账人' },
    { key: 'supplierImages', label: '供应商图片' },
    { key: 'purchaserImages', label: '采购商图片' },
  ];
  const [billFieldOrder, setBillFieldOrder] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(`billFieldOrder_${getDataOwner()}`);
      if (saved) {
        const arr = JSON.parse(saved);
        if (Array.isArray(arr) && arr.length > 0) {
          // 迁移：补齐新增字段（如账单来源），剔除已废弃字段
          const known = arr.filter((k: string) => BILL_ALL_FIELDS.some(f => f.key === k));
          BILL_ALL_FIELDS.forEach(f => { if (!known.includes(f.key)) known.push(f.key); });
          return known;
        }
      }
    } catch { /* ignore */ }
    return BILL_ALL_FIELDS.map(f => f.key);
  });
  const [billFieldVisibility, setBillFieldVisibility] = useState<Record<string, boolean>>(() => {
    try {
      const saved = localStorage.getItem(`billFieldVisibility_${getDataOwner()}`);
      if (saved) {
        const obj = JSON.parse(saved);
        BILL_ALL_FIELDS.forEach(f => { if (typeof obj[f.key] !== 'boolean') obj[f.key] = true; });
        return obj;
      }
    } catch { /* ignore */ }
    const def: Record<string, boolean> = {};
    BILL_ALL_FIELDS.forEach(f => { def[f.key] = true; });
    return def;
  });
  const [billFieldConfigVisible, setBillFieldConfigVisible] = useState(false);
  // 导出字段设置弹窗（两种导出模式分别配置）
  const [billExportFieldVisible, setBillExportFieldVisible] = useState(false);
  const saveBillFieldConfig = (order: string[] = billFieldOrder, vis: Record<string, boolean> = billFieldVisibility) => {
    localStorage.setItem(`billFieldOrder_${getDataOwner()}`, JSON.stringify(order));
    localStorage.setItem(`billFieldVisibility_${getDataOwner()}`, JSON.stringify(vis));
  };

  // 列宽可拖拽调整
  const { wrapColumns } = useResizableColumns<BillRecord>(`colWidths_purchaserBill_${getDataOwner()}`);

  const [bills, setBills] = useState<BillRecord[]>([]);
  const billsSignatureRef = useRef<string>('[]');
  // 对账记录（判断供应商是否已发起对账）
  const [reconRecords, setReconRecords] = useState<any[]>([]);
  const reconRecordsSignatureRef = useRef<string>('[]');
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  // 采购账单列表每页显示数量（受控 + 按账号持久化；pageSize 传常量不配 onChange 会令 size changer 静默失效）
  const [billPageSize, setBillPageSize] = useState<number>(() => { try { return Number(localStorage.getItem(`purchaserBillPageSize_${getDataOwner()}`)) || 10; } catch { return 10; } });

  // 采购账单搜索（点击查询后生效）
  const emptyPSearch = { no: '', date: '', style: '', code: '', supplier: '', qty: '', amount: '', recon: '', source: '' };
  const [pSearch, setPSearch] = useState({ ...emptyPSearch });
  const [pSearchApplied, setPSearchApplied] = useState({ ...emptyPSearch });
  // 统计时间范围：与供应商平台“账单明细”同口径，按账单日期筛选，默认本月，改动后立即生效
  const [billRangeQuick, setBillRangeQuick] = useState<'thisMonth' | 'lastMonth' | 'halfYear' | 'year' | 'custom'>('thisMonth');
  const [billRange, setBillRange] = useState<[string, string]>(() => [
    dayjs().startOf('month').format('YYYY-MM-DD'),
    dayjs().endOf('month').format('YYYY-MM-DD'),
  ]);
  const applyBillRangeQuick = useCallback((key: 'thisMonth' | 'lastMonth' | 'halfYear' | 'year') => {
    const today = dayjs();
    let from: dayjs.Dayjs;
    let to: dayjs.Dayjs;
    if (key === 'thisMonth') { from = today.startOf('month'); to = today.endOf('month'); }
    else if (key === 'lastMonth') { from = today.subtract(1, 'month').startOf('month'); to = today.subtract(1, 'month').endOf('month'); }
    else if (key === 'halfYear') { from = today.subtract(6, 'month').startOf('day'); to = today.endOf('day'); }
    else { from = today.subtract(1, 'year').startOf('day'); to = today.endOf('day'); }
    setBillRangeQuick(key);
    setBillRange([from.format('YYYY-MM-DD'), to.format('YYYY-MM-DD')]);
  }, []);

  // 新建单据弹窗
  const [createVisible, setCreateVisible] = useState(false);
  const [outboundNo, setOutboundNo] = useState('');
  const [prefix, setPrefix] = useState('');
  const [supplier, setSupplier] = useState('');
  // 供应商身份凭证（账号/编号/编码）：两家独立公司同名时名称不足以定位，选供应商时一并记下
  // code = 本方供应商列表的供应商编码（全系统唯一）：未建立合作的供应商没有平台账号/编号，只能靠编码归属
  const [supCred, setSupCred] = useState<{ username: string; no: string; code: string }>({ username: '', no: '', code: '' });
  const [billDate, setBillDate] = useState(dayjs());
  const [items, setItems] = useState<BillItem[]>(emptyRows());
  // 新建弹窗：明细行勾选状态 + 批量填充
  const [checkedRows, setCheckedRows] = useState<Set<number>>(new Set());
  const [batchQty, setBatchQty] = useState<number | null>(null);
  const [batchPrice, setBatchPrice] = useState<number | null>(null);
  const [billImage, setBillImage] = useState('');
  // 新建弹窗：出库单号下拉候选（对账管理中供应商发起的对账单）
  const [createReconOptions, setCreateReconOptions] = useState<{ value: string; label: any }[]>([]);
  const loadCreateReconOptions = useCallback(() => {
    const owner = getDataOwner();
    let list: any[] = [];
    // 采购商平台独立对账库：本账号以采购商身份参与的记录（含供应商发起）
    try { list = loadRoleRecords('purchaser', owner); } catch { list = []; }
    const recs = (Array.isArray(list) ? list : []).filter((r: any) => !r.delisted && (r.initiator || 'supplier') === 'supplier' && r.docNo && (!r.customerUsername || r.customerUsername === owner));
    setCreateReconOptions(recs.map((r: any) => ({
      value: r.docNo,
      label: (
        <span>{r.docNo}<span style={{ color: '#8c8c8c', marginLeft: 8, fontSize: 11 }}>{r.supplierName || r.counterparty || ''}　¥{formatBillDecimal(r.ourAmount)}</span></span>
      ),
    })));
    return recs;
  }, [getDataOwner]);

  // 重复编码高亮（红色字体，保存后恢复）
  const [highlightCodes, setHighlightCodes] = useState<Set<string>>(new Set());
  const flashHighlight = useCallback((codes: string[]) => {
    if (codes.length === 0) return;
    setHighlightCodes(new Set(codes));
  }, []);

  // 供应商选择弹窗
  const [supplierPickVisible, setSupplierPickVisible] = useState(false);
  const [supplierPickSearch, setSupplierPickSearch] = useState('');
  // 图片上传弹窗
  const [imageUpVisible, setImageUpVisible] = useState(false);
  // 摄像头拍照弹窗
  const [cameraVisible, setCameraVisible] = useState(false);
  // 图片目标（新建/编辑）
  const [imageTarget, setImageTarget] = useState<'create' | 'edit'>('create');
  const [editImage, setEditImage] = useState('');
  // 供应商选择目标
  const [supplierPickTarget, setSupplierPickTarget] = useState<'create' | 'edit'>('create');
  // 编辑弹窗
  const [editVisible, setEditVisible] = useState(false);
  const [editKey, setEditKey] = useState('');
  // 当前编辑的是否为退货登记生成的负数账单（决定数量是否允许/归一为负数）
  const [editingReturnBill, setEditingReturnBill] = useState(false);
  const [eOutboundNo, setEOutboundNo] = useState('');
  const [ePrefix, setEPrefix] = useState('');
  const [eSupplier, setESupplier] = useState('');
  const [eSupCred, setESupCred] = useState<{ username: string; no: string; code: string }>({ username: '', no: '', code: '' });
  const [eDate, setEDate] = useState(dayjs());
  const [eItems, setEItems] = useState<BillItem[]>(emptyRows());
  // 编辑弹窗：明细行勾选状态 + 批量填充
  const [eCheckedRows, setECheckedRows] = useState<Set<number>>(new Set());
  const [eBatchQty, setEBatchQty] = useState<number | null>(null);
  const [eBatchPrice, setEBatchPrice] = useState<number | null>(null);

  // 详情弹窗
  const [detailVisible, setDetailVisible] = useState(false);
  const [detailBill, setDetailBill] = useState<BillRecord | null>(null);
  // 操作日志独立弹窗（入口统一放在操作列“更多”中）
  const [billLogVisible, setBillLogVisible] = useState(false);
  const [billLogRecord, setBillLogRecord] = useState<BillRecord | null>(null);
  // 详情弹窗货品明细视图：按商品编码（默认明细）/ 按款式编码（汇总）
  const [detailItemView, setDetailItemView] = useState<'productCode' | 'styleCode'>('productCode');
  // 货品明细弹窗（点击商品编码单元格打开）
  const [billItemDetailVisible, setBillItemDetailVisible] = useState(false);
  const [billItemDetail, setBillItemDetail] = useState<BillRecord | null>(null);
  // 款式编码数量明细弹窗（点击款式编号单元格打开）
  const [styleQtyDetailVisible, setStyleQtyDetailVisible] = useState(false);
  const [styleQtyDetail, setStyleQtyDetail] = useState<{ bill: BillRecord | null; entries: [string, number][] }>({ bill: null, entries: [] });

  // 采购明细显示控制
  const [billDisplayVisible, setBillDisplayVisible] = useState(false);
  const [billDisplay, setBillDisplay] = useState(() => {
    try {
      const saved = localStorage.getItem(`billItemDisplay_${username}`);
      if (saved) return { showUnit: true, ...JSON.parse(saved) };
    } catch { /* ignore */ }
    return { showStyleCode: true, showProductCode: true, showProductType: true, showUnit: true, showColor: false, showSpec: false, showQty: true, showPrice: true, showAmount: true };
  });

  // 添加商品弹窗（默认显示自己的成品，可切换供应商货品）
  const [addProductVisible, setAddProductVisible] = useState(false);
  const [addProductTarget, setAddProductTarget] = useState<'create' | 'edit'>('create');
  const [addProductTab, setAddProductTab] = useState<'own' | 'supplier' | 'raw'>('own');
  const ADD_PRODUCT_FIELDS = [
    { key: 'qty', label: '数量' },
    { key: 'productCode', label: '商品编码' },
    { key: 'shortName', label: '商品简称' },
    { key: 'styleCode', label: '款式编码' },
    { key: 'color', label: '颜色' },
    { key: 'spec', label: '规格' },
    { key: 'costPrice', label: '成本价' },
    { key: 'suggestedPrice', label: '基础售价' },
    { key: 'supplier', label: '供应商' },
    { key: 'brand', label: '品牌' },
    { key: 'productStatus', label: '商品状态' },
  ];
  const [addProductFieldConfigVisible, setAddProductFieldConfigVisible] = useState(false);
  const [addProductFieldOrder, setAddProductFieldOrder] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(`purchaserAddProductFieldOrder_${username}`) || '[]');
      const known = Array.isArray(saved) ? saved.filter((key: string) => ADD_PRODUCT_FIELDS.some(field => field.key === key)) : [];
      ADD_PRODUCT_FIELDS.forEach(field => { if (!known.includes(field.key)) known.push(field.key); });
      return known;
    } catch { return ADD_PRODUCT_FIELDS.map(field => field.key); }
  });
  const [addProductFieldVisibility, setAddProductFieldVisibility] = useState<Record<string, boolean>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(`purchaserAddProductFieldVisibility_${username}`) || '{}');
      const next: Record<string, boolean> = {};
      ADD_PRODUCT_FIELDS.forEach(field => { next[field.key] = saved?.[field.key] !== false; });
      return next;
    } catch {
      return Object.fromEntries(ADD_PRODUCT_FIELDS.map(field => [field.key, true]));
    }
  });
  const addProductColumns = useCallback((columns: any[]) => {
    const byKey = new Map(columns.map(column => [String(column.key || ''), column]));
    return addProductFieldOrder
      .filter(key => addProductFieldVisibility[key] !== false)
      .map(key => byKey.get(key))
      .filter(Boolean);
  }, [addProductFieldOrder, addProductFieldVisibility]);
  // 添加商品弹窗：勾选状态 & 数量
  const [addCheckedKeys, setAddCheckedKeys] = useState<Set<string>>(new Set());
  const [addQtyMap, setAddQtyMap] = useState<Record<string, number>>({});
  // 数量模版弹窗
  const [qtyTemplateVisible, setQtyTemplateVisible] = useState(false);
  const [qtyTemplateName, setQtyTemplateName] = useState('');
  const [qtyTemplateRows, setQtyTemplateRows] = useState<{ spec: string; qty: number }[]>([{ spec: '', qty: 0 }]);
  // 加载已保存的数量模版
  const [qtyTemplates, setQtyTemplates] = useState<{ name: string; rows: { spec: string; qty: number }[] }[]>(() => {
    try {
      const saved = localStorage.getItem(`billQtyTemplates_${username}`);
      if (saved) return JSON.parse(saved);
    } catch { /* ignore */ }
    return [];
  });

  // 拖拽排序状态
  const [dragTplIdx, setDragTplIdx] = useState<number | null>(null);

  /** 应用数量模版（共享逻辑：填充到当前明细行或添加商品弹窗） */
  const applyQtyTemplate = useCallback((t: { name: string; rows: { spec: string; qty: number }[] }) => {
    let filled = 0;
    if (addProductVisible && addCheckedKeys.size > 0) {
      const currentList = addProductTab === 'own' ? ownProducts : addProductTab === 'raw' ? rawProducts : supplierProducts;
      const newQtyMap = { ...addQtyMap };
      addCheckedKeys.forEach(k => {
        const prod = currentList.find((p: any) => p.key === k);
        if (!prod) return;
        const match = t.rows.find(r => r.spec && prod.spec && String(prod.spec).trim() === String(r.spec).trim());
        if (match) { newQtyMap[k] = match.qty; filled++; }
      });
      setAddQtyMap(newQtyMap);
    }
    if (!addProductVisible || addCheckedKeys.size === 0) {
      if (createVisible) {
        setItems(prev => prev.map(it => {
          const match = t.rows.find(r => r.spec && it.spec && String(it.spec).trim() === String(r.spec).trim());
          if (match) { filled++; const qty = normalizeEditableBillQuantity(match.qty, false); const amt = calculateBillLineAmount(qty, it.unitPrice); return { ...it, quantity: qty, amount: amt }; }
          return it;
        }));
      } else if (editKey) {
        // 退货单的模版数量同样按退货口径转负数
        setEItems(prev => prev.map(it => {
          const match = t.rows.find(r => r.spec && it.spec && String(it.spec).trim() === String(r.spec).trim());
          if (match) { filled++; const qty = normalizeEditableBillQuantity(match.qty, editingReturnBill); const amt = calculateBillLineAmount(qty, it.unitPrice); return { ...it, quantity: qty, amount: amt }; }
          return it;
        }));
      }
    }
    message.success(`已应用模版「${t.name}」，填充 ${filled} 条`);
  }, [addProductVisible, addCheckedKeys, addProductTab, addQtyMap, createVisible, editKey, editingReturnBill]);

  /** 模版拖拽排序 */
  const handleTplReorder = useCallback((fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) return;
    const arr = [...qtyTemplates];
    const [moved] = arr.splice(fromIdx, 1);
    arr.splice(toIdx, 0, moved);
    setQtyTemplates(arr);
    localStorage.setItem(`billQtyTemplates_${username}`, JSON.stringify(arr));
  }, [qtyTemplates, username]);

  /** 删除模版 */
  const removeQtyTemplate = useCallback((idx: number) => {
    const arr = qtyTemplates.filter((_, i) => i !== idx);
    setQtyTemplates(arr);
    localStorage.setItem(`billQtyTemplates_${username}`, JSON.stringify(arr));
  }, [qtyTemplates, username]);

  // 数量模版填充确认弹窗（点击模版后先确认倍数再填充）
  const [qtyFillVisible, setQtyFillVisible] = useState(false);
  const [qtyFillMultiplier, setQtyFillMultiplier] = useState<number>(1);
  const [qtyFillTemplate, setQtyFillTemplate] = useState<{ name: string; rows: { spec: string; qty: number }[] } | null>(null);
  const openQtyFill = useCallback((t: { name: string; rows: { spec: string; qty: number }[] }) => {
    setQtyFillTemplate(t); setQtyFillMultiplier(1); setQtyFillVisible(true);
  }, []);
  const confirmQtyFill = useCallback(() => {
    if (!qtyFillTemplate) return;
    const mult = qtyFillMultiplier || 1;
    applyQtyTemplate({ ...qtyFillTemplate, rows: qtyFillTemplate.rows.map(r => ({ ...r, qty: r.qty * mult })) });
    setQtyFillVisible(false);
  }, [qtyFillTemplate, qtyFillMultiplier, applyQtyTemplate]);

  /** 内联模版标签渲染（可拖拽排序，点击快速填充） */
  const renderInlineTemplates = () => {
    if (qtyTemplates.length === 0) return null;
    return (
      <>
        {qtyTemplates.map((t, i) => (
          <Tag
            key={`${t.name}-${i}`}
            color="blue"
            draggable
            onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; setDragTplIdx(i); }}
            onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
            onDrop={e => { e.preventDefault(); if (dragTplIdx !== null) handleTplReorder(dragTplIdx, i); setDragTplIdx(null); }}
            onDragEnd={() => setDragTplIdx(null)}
            style={{
              cursor: 'grab',
              opacity: dragTplIdx === i ? 0.4 : 1,
              userSelect: 'none',
              padding: '1px 6px',
              fontSize: 11,
              lineHeight: '20px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 2,
            }}
            onClick={() => openQtyFill(t)}
            onClose={(e: any) => { e.preventDefault(); e.stopPropagation(); removeQtyTemplate(i); }}
            closable
          >
            <MenuOutlined style={{ fontSize: 9, color: '#bbb', marginRight: 2 }} />
            {t.name}
          </Tag>
        ))}
      </>
    );
  };

  // 当前录入人显示名称
  const getRecorderName = () => {
    try {
      const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const u = users.find((x: any) => x.username === username);
      if (u) return u.contactPerson || u.companyName || username;
    } catch { /* ignore */ }
    return username;
  };

  // 合作供应商列表（已合作）+ 单号前缀（来自供应商列表/注册账号）
  // 按条目凭证定位账号（自带账号 > 编号 > 名称唯一命中）：绝不 find-first，
  // 否则两家同名公司会共用第一个账号的前缀（表现为两行前缀相同）
  const resolvePrefix = (name: string, entry?: any): string => {
    const owner = resolveSupplierOwnerOfEntry(entry || { supplierName: name });
    if (!owner) return '';
    try {
      const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const u = (Array.isArray(users) ? users : []).find((x: any) => String(x?.username || '') === owner);
      if (u?.orderPrefix) return String(u.orderPrefix);
    } catch { /* ignore */ }
    return '';
  };
  // 供应商编码：按名称在本方供应商列表中**唯一**命中时取其编码。
  // 同名多条时宁缺毋滥（返回 ''），绝不 find-first：挂错编码比不挂编码更难查（它会把账单归到别家）
  const resolveSupplierCodeByName = (name: string): string => {
    const nm = String(name || '').trim();
    if (!nm) return '';
    try {
      const list: any[] = JSON.parse(localStorage.getItem(supplierStorageKey) || '[]');
      const hits = (Array.isArray(list) ? list : []).filter((x: any) => String(x?.supplierName || '').trim() === nm && String(x?.supplierCode || '').trim());
      return hits.length === 1 ? String(hits[0].supplierCode).trim() : '';
    } catch { return ''; }
  };
  // 供应商候选：与「供应商 - 供应商列表」页严格同一口径（只取列表键中带合作状态的条目）
  // 商品导入自动创建的裸条目（仅 id/名称/简称，无 cooperationStatus）在列表页不显示，
  // 此处也不得混入选择弹窗；卡片状态只有供应商列表页加载时才会把 pending 升级为 approved，
  // 账单页直接读原始键会长期判空，因此这里同步套用审批自愈
  const supplierOptions = useMemo(() => {
    const out: { name: string; prefix: string; status: string; username: string; no: string; code: string }[] = [];
    const seen = new Set<string>();
    const seenNames = new Set<string>();
    let list: any[] = [];
    let apps: any[] = [];
    try { list = JSON.parse(localStorage.getItem(supplierStorageKey) || '[]'); } catch { /* ignore */ }
    try { apps = JSON.parse(localStorage.getItem('cooperation_applications') || '[]'); } catch { /* ignore */ }
    const owner = getDataOwner();
    // 本方采购商编号：列表项按账号分区，但存在子账号/换端读取时 username 口径不完备的情况，补一重编号等值判定
    const myPurchaserNo = myCompanyNo();
    (Array.isArray(list) ? list : []).forEach((s: any) => {
      if (!s) return;
      // 与供应商列表页同一过滤口径：无合作状态的条目（商品导入自动创建的裸名称）不进入候选
      const rawStatus = String(s.cooperationStatus || '').trim();
      if (!['approved', 'pending', 'terminating', 'terminated'].includes(rawStatus)) return;
      const name = String(s.supplierName || '').trim();
      if (!name) return;
      const un = String(s.supplierUsername || '').trim();
      const no = String(s.supplierNo || '').trim();
      const code = String(s.supplierCode || '').trim();
      // 去重键用身份凭证而非公司名：同名两家公司的两条卡片必须各自成项，否则第二家永远选不到
      // 未建立合作的同名供应商既无账号也无编号，靠供应商编码区分
      const dedupeKey = un || no || code || `n:${name}`;
      if (seen.has(dedupeKey)) return;
      let status = rawStatus;
      // 审批自愈：卡片仍为 pending，但存在已通过且未作废的合作申请 → 视为已合作（与供应商列表页判定一致）
      if (status === 'pending') {
        const ok = (Array.isArray(apps) ? apps : []).some((a: any) => a
          && (a.type || 'cooperation') === 'cooperation' && a.status === 'approved' && !a.superseded
          && ((String(a.purchaserUsername || '') === owner || String(a.purchaserUsername || '') === username)
            || (!!myPurchaserNo && purchaserNoOf(a) === myPurchaserNo))
          && appMatchesSupplierEntry(a, s));
        if (ok) status = 'approved';
      }
      if (status === 'rejected') return;
      seen.add(dedupeKey);
      seenNames.add(name);
      out.push({ name, prefix: String(s.orderPrefix || resolvePrefix(name, s) || ''), status, username: un, no, code });
    });
    out.sort((a, b) => (SUP_STATUS_ORDER[a.status] ?? 9) - (SUP_STATUS_ORDER[b.status] ?? 9));
    return out;
  }, [supplierStorageKey, username, createVisible, editVisible, supplierPickVisible, returnVisible]);

  // 展示名称按稳定的 supplierCode 回查当前供应商名称；历史快照未同步时也不会继续显示旧名。
  const supplierNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    try {
      const list: any[] = JSON.parse(localStorage.getItem(supplierStorageKey) || '[]');
      (Array.isArray(list) ? list : []).forEach((s: any) => {
        const code = String(s?.supplierCode || '').trim().toUpperCase();
        const name = String(s?.supplierName || '').trim();
        if (code && name) map.set(code, name);
      });
    } catch { /* ignore */ }
    return map;
  }, [supplierStorageKey, bills, createVisible, editVisible, supplierPickVisible]);

  // 搜索栏供应商下拉选项（账单中出现过的 + 已合作供应商）
  const supplierSearchOptions = useMemo(() => {
    const set = new Set<string>();
    bills.forEach(b => { if (b.supplier) set.add(b.supplier); });
    supplierOptions.forEach(o => { if (o.name) set.add(o.name); });
    return Array.from(set).map(n => ({ value: n, label: n }));
  }, [bills, supplierOptions]);

  // 加载供应商的成品产品列表（从供应商自己的账号读取；本地缺失时服务端兜底拉取，保证跨浏览器可见）
  const [supplierProducts, setSupplierProducts] = useState<any[]>([]);
  const [spLoading, setSpLoading] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const currentSupplier = addProductTarget === 'create' ? supplier : eSupplier;
    if (!currentSupplier) { setSupplierProducts([]); return; }
    // 凭证优先（选供应商时记下的账号），其次名称唯一命中；
    // 解析不到时不得回退 getDataOwner()（那会读到本账号自己的商品列表），也不得 find-first 读别家商品
    const cred = addProductTarget === 'create' ? supCred : eSupCred;
    const productOwner = cred.username || resolveSupplierOwnerOfEntry({ supplierName: currentSupplier });
    if (!productOwner) { setSupplierProducts([]); return; }
    setSpLoading(true);
    loadSupplierFinishedProducts(productOwner)
      .then(list => { if (!cancelled) setSupplierProducts(list); })
      .catch(() => { if (!cancelled) setSupplierProducts([]); })
      .finally(() => { if (!cancelled) setSpLoading(false); });
    return () => { cancelled = true; };
  }, [addProductVisible, addProductTab, supplier, eSupplier, addProductTarget, supCred, eSupCred]);

  // 供应商货品搜索状态（输入不触发，点击查询/回车才生效）
  const [spInputCode, setSpInputCode] = useState('');
  const [spInputStyleCode, setSpInputStyleCode] = useState('');
  const [spInputBrand, setSpInputBrand] = useState('');
  const [spInputPriceMin, setSpInputPriceMin] = useState('');
  const [spInputPriceMax, setSpInputPriceMax] = useState('');
  const [spInputStatus, setSpInputStatus] = useState<string>('');
  const [spAppliedCode, setSpAppliedCode] = useState('');
  const [spAppliedStyleCode, setSpAppliedStyleCode] = useState('');
  const [spAppliedBrand, setSpAppliedBrand] = useState('');
  const [spAppliedPriceMin, setSpAppliedPriceMin] = useState('');
  const [spAppliedPriceMax, setSpAppliedPriceMax] = useState('');
  const [spAppliedStatus, setSpAppliedStatus] = useState<string>('');
  const [spPage, setSpPage] = useState(1);
  const [spPageSize, setSpPageSize] = useState(20);

  const handleSpSearch = useCallback(() => {
    reloadAfterPull(reload); // 查询时先本地重载再拉服务端，跨端新增账单立即可见
    setSpAppliedCode(spInputCode); setSpAppliedStyleCode(spInputStyleCode);
    setSpAppliedBrand(spInputBrand); setSpAppliedPriceMin(spInputPriceMin);
    setSpAppliedPriceMax(spInputPriceMax); setSpAppliedStatus(spInputStatus);
    setSpPage(1);
  }, [spInputCode, spInputStyleCode, spInputBrand, spInputPriceMin, spInputPriceMax, spInputStatus]);

  const handleSpReset = useCallback(() => {
    setSpInputCode(''); setSpInputStyleCode(''); setSpInputBrand('');
    setSpInputPriceMin(''); setSpInputPriceMax(''); setSpInputStatus('');
    setSpAppliedCode(''); setSpAppliedStyleCode(''); setSpAppliedBrand('');
    setSpAppliedPriceMin(''); setSpAppliedPriceMax(''); setSpAppliedStatus('');
    setSpPage(1);
  }, []);

  const spFilteredData = useMemo(() => {
    let result = supplierProducts;
    if (spAppliedCode) { const kw = spAppliedCode.toLowerCase(); result = result.filter((r: any) => String(r.productCode || '').toLowerCase().includes(kw)); }
    if (spAppliedStyleCode) { const kw = spAppliedStyleCode.toLowerCase(); result = result.filter((r: any) => String(r.styleCode || '').toLowerCase().includes(kw)); }
    if (spAppliedBrand) { const kw = spAppliedBrand.toLowerCase(); result = result.filter((r: any) => String(r.brand || '').toLowerCase().includes(kw)); }
    if (spAppliedPriceMin) { const min = Number(spAppliedPriceMin); if (!isNaN(min)) result = result.filter((r: any) => Number(r.suggestedPrice) >= min); }
    if (spAppliedPriceMax) { const max = Number(spAppliedPriceMax); if (!isNaN(max)) result = result.filter((r: any) => Number(r.suggestedPrice) <= max); }
    if (spAppliedStatus) { result = result.filter((r: any) => r.productStatus === spAppliedStatus); }
    return result;
  }, [supplierProducts, spAppliedCode, spAppliedStyleCode, spAppliedBrand, spAppliedPriceMin, spAppliedPriceMax, spAppliedStatus]);

  // 供应商货品详情弹窗
  const [spDetailVisible, setSpDetailVisible] = useState(false);
  const [spDetailSupplier, setSpDetailSupplier] = useState('');
  const [spDetailData, setSpDetailData] = useState<any[]>([]);
  // 详情弹窗搜索
  const [spdInputCode, setSpdInputCode] = useState('');
  const [spdInputStyleCode, setSpdInputStyleCode] = useState('');
  const [spdInputBrand, setSpdInputBrand] = useState('');
  const [spdInputPriceMin, setSpdInputPriceMin] = useState('');
  const [spdInputPriceMax, setSpdInputPriceMax] = useState('');
  const [spdInputStatus, setSpdInputStatus] = useState<string>('');
  const [spdAppliedCode, setSpdAppliedCode] = useState('');
  const [spdAppliedStyleCode, setSpdAppliedStyleCode] = useState('');
  const [spdAppliedBrand, setSpdAppliedBrand] = useState('');
  const [spdAppliedPriceMin, setSpdAppliedPriceMin] = useState('');
  const [spdAppliedPriceMax, setSpdAppliedPriceMax] = useState('');
  const [spdAppliedStatus, setSpdAppliedStatus] = useState<string>('');
  const [spdPage, setSpdPage] = useState(1);
  const [spdPageSize, setSpdPageSize] = useState(20);

  const handleSpdSearch = useCallback(() => {
    reloadAfterPull(reload); // 查询时先本地重载再拉服务端，跨端新增账单立即可见
    setSpdAppliedCode(spdInputCode); setSpdAppliedStyleCode(spdInputStyleCode);
    setSpdAppliedBrand(spdInputBrand); setSpdAppliedPriceMin(spdInputPriceMin);
    setSpdAppliedPriceMax(spdInputPriceMax); setSpdAppliedStatus(spdInputStatus);
    setSpdPage(1);
  }, [spdInputCode, spdInputStyleCode, spdInputBrand, spdInputPriceMin, spdInputPriceMax, spdInputStatus]);

  const handleSpdReset = useCallback(() => {
    setSpdInputCode(''); setSpdInputStyleCode(''); setSpdInputBrand('');
    setSpdInputPriceMin(''); setSpdInputPriceMax(''); setSpdInputStatus('');
    setSpdAppliedCode(''); setSpdAppliedStyleCode(''); setSpdAppliedBrand('');
    setSpdAppliedPriceMin(''); setSpdAppliedPriceMax(''); setSpdAppliedStatus('');
    setSpdPage(1);
  }, []);

  const spdFilteredData = useMemo(() => {
    let result = spDetailData;
    if (spdAppliedCode) { const kw = spdAppliedCode.toLowerCase(); result = result.filter((r: any) => String(r.productCode || '').toLowerCase().includes(kw)); }
    if (spdAppliedStyleCode) { const kw = spdAppliedStyleCode.toLowerCase(); result = result.filter((r: any) => String(r.styleCode || '').toLowerCase().includes(kw)); }
    if (spdAppliedBrand) { const kw = spdAppliedBrand.toLowerCase(); result = result.filter((r: any) => String(r.brand || '').toLowerCase().includes(kw)); }
    if (spdAppliedPriceMin) { const min = Number(spdAppliedPriceMin); if (!isNaN(min)) result = result.filter((r: any) => Number(r.suggestedPrice) >= min); }
    if (spdAppliedPriceMax) { const max = Number(spdAppliedPriceMax); if (!isNaN(max)) result = result.filter((r: any) => Number(r.suggestedPrice) <= max); }
    if (spdAppliedStatus) { result = result.filter((r: any) => r.productStatus === spdAppliedStatus); }
    return result;
  }, [spDetailData, spdAppliedCode, spdAppliedStyleCode, spdAppliedBrand, spdAppliedPriceMin, spdAppliedPriceMax, spdAppliedStatus]);

  // 加载自己的成品/原材料列表：本地同步直读首帧即显；本地为空时不等启动 pull，
  // 直接经服务端数据集兜底拉取回填（修复弹窗打开先空白、过一会才出列表的加载滞后）
  const [ownProducts, setOwnProducts] = useState<any[]>([]);
  const [rawProducts, setRawProducts] = useState<any[]>([]);
  const [ownLoading, setOwnLoading] = useState(false);
  // 快速新增（成品/原材料）：添加商品弹窗内嵌套表单，落库到对应商品列表并跨端同步
  const [quickAddVisible, setQuickAddVisible] = useState(false);
  const [quickAddType, setQuickAddType] = useState<'成品' | '原材料'>('成品');
  const [qaStyle, setQaStyle] = useState('');
  const [qaCode, setQaCode] = useState('');
  const [qaSupplier, setQaSupplier] = useState('');
  const [qaCost, setQaCost] = useState<number | null>(null);
  const [qaUnit, setQaUnit] = useState('');
  const [ownListVersion, setOwnListVersion] = useState(0);
  useEffect(() => {
    if (!addProductVisible || addProductTab === 'supplier') return;
    let cancelled = false;
    const owner = getDataOwner();
    const split = (list: any[]) => {
      const arr = Array.isArray(list) ? list : [];
      setOwnProducts(arr.filter((p: any) => p.productType === '成品'));
      setRawProducts(arr.filter((p: any) => p.productType === '原材料'));
    };
    // 与账单明细添加商品弹窗同一加载逻辑：会话缓存/localStorage 同步直读首帧即显
    const local = readProductListSync(owner);
    if (local.length > 0) { split(local); return; }
    // 大表可能不在 localStorage（配额预算只写 IndexedDB 主存）：按时间戳取新者；
    // 仍空才服务端兜底拉取（loadSupplierProducts 内部会落地 IDB，下次打开本地快读）
    setOwnLoading(true);
    (async () => {
      let list = await loadProductListLatest(owner);
      if (!list || list.length === 0) list = await loadSupplierProducts(owner);
      if (!cancelled) split(list || []);
    })()
      .catch(() => { /* ignore */ })
      .finally(() => { if (!cancelled) setOwnLoading(false); });
    return () => { cancelled = true; };
  }, [addProductVisible, addProductTab, ownListVersion]);

  // 快速新增供应商候选：本采购商供应商列表（名称去重），允许手动输入新供应商
  const qaSupplierOptions = useMemo(() => {
    try {
      const list: any[] = JSON.parse(localStorage.getItem(`purchaser_suppliers_${getDataOwner()}`) || '[]');
      return Array.from(new Set((Array.isArray(list) ? list : []).map((s: any) => String(s?.supplierName || '').trim()).filter(Boolean))).map(n => ({ value: n }));
    } catch { return []; }
  }, [quickAddVisible]);

  /** 快速新增确认：查重后写入商品列表（成品/原材料按页签分流），
   * 写盘+主存+立即上传（记录级差分通道自动接管跨端同步），并即时刷新页签列表供勾选 */
  const handleQuickAddOk = useCallback(() => {
    const styleCode = qaStyle.trim();
    const productCode = qaCode.trim();
    const supplierName = qaSupplier.trim();
    const cost = Number(qaCost);
    if (!styleCode) { message.warning('请填写款式编码'); return; }
    if (!productCode) { message.warning('请填写商品编码'); return; }
    if (!supplierName) { message.warning('请选择或输入供应商'); return; }
    if (!(cost > 0)) { message.warning('请填写大于 0 的成本价'); return; }
    const owner = getDataOwner();
    const productKey = `pageData_basic-data_product-list_${owner}`;
    let list: any[] = [];
    try { list = readProductListSync(owner); } catch { list = []; }
    if ((Array.isArray(list) ? list : []).some((p: any) => String(p?.productCode || '').trim() === productCode)) {
      message.error(`商品编码 ${productCode} 已存在，不能重复新增`);
      return;
    }
    const now = new Date();
    const rec: Record<string, any> = {
      key: productCode,
      productCode,
      styleCode,
      name: productCode,
      shortName: '',
      supplierName,
      costPrice: cost,
      unit: qaUnit.trim(),
      productType: quickAddType,
      productStatus: '在售',
      ...(quickAddType === '成品' ? { level: '0' } : {}),
      creator: getCurrentUserDisplayName(),
      createdAt: now.toISOString().slice(0, 10),
      updatedAt: now.toISOString().slice(0, 10),
    };
    const next = [rec, ...(Array.isArray(list) ? list : [])];
    const json = JSON.stringify(next);
    try { safeSetItem(productKey, json); } catch { /* ignore */ }
    try { saveDataset(productKey, json); } catch { /* ignore */ }
    void flushDatasetUploadAsync(productKey, json).then(ok => {
      if (!ok) message.warning(`商品 ${productCode} 已保存在本机并进入补传队列，服务器尚未确认`, 6);
    });
    if (quickAddType === '成品') setOwnProducts(prev => [rec, ...prev.filter((p: any) => p.key !== rec.key)]);
    else setRawProducts(prev => [rec, ...prev.filter((p: any) => p.key !== rec.key)]);
    setOwnListVersion(v => v + 1);
    setQuickAddVisible(false);
    message.success(`商品 ${productCode} 已新增到${quickAddType}列表，可直接勾选带入账单`);
  }, [qaStyle, qaCode, qaSupplier, qaCost, qaUnit, quickAddType, getDataOwner]);

  // 本方商品主数据索引（新建单据弹窗「缺」标记 + 保存时自动新增商品的查重/分流依据）；
  // 快速新增/保存自动新增后 ownListVersion 递增触发重建
  const ownMasterMap = useMemo(() => {
    const m = new Map<string, any>();
    try {
      (readProductListSync(getDataOwner()) || []).forEach((p: any) => {
        const c = String(p?.productCode || '').trim();
        if (c) m.set(c, p);
      });
    } catch { /* ignore */ }
    return m;
  }, [createVisible, ownListVersion]);

  // 添加商品弹窗我的成品/原材料页签搜索（双态：输入不触发，回车/点查询才生效）
  const [apInputCode, setApInputCode] = useState('');
  const [apInputStyle, setApInputStyle] = useState('');
  const [apInputShort, setApInputShort] = useState('');
  const [apInputSupplier, setApInputSupplier] = useState('');
  const [apAppliedCode, setApAppliedCode] = useState('');
  const [apAppliedStyle, setApAppliedStyle] = useState('');
  const [apAppliedShort, setApAppliedShort] = useState('');
  const [apAppliedSupplier, setApAppliedSupplier] = useState('');
  const [apPage, setApPage] = useState(1);
  const [apPageSize, setApPageSize] = useState(10);
  const handleApSearch = useCallback(() => {
    setApAppliedCode(apInputCode); setApAppliedStyle(apInputStyle);
    setApAppliedShort(apInputShort); setApAppliedSupplier(apInputSupplier);
    setApPage(1);
  }, [apInputCode, apInputStyle, apInputShort, apInputSupplier]);
  const handleApReset = useCallback(() => {
    setApInputCode(''); setApInputStyle(''); setApInputShort(''); setApInputSupplier('');
    setApAppliedCode(''); setApAppliedStyle(''); setApAppliedShort(''); setApAppliedSupplier('');
    setApPage(1);
  }, []);
  const ownFiltered = useMemo(() => {
    let result = ownProducts;
    if (apAppliedCode) { const kw = apAppliedCode.toLowerCase(); result = result.filter((r: any) => String(r.productCode || '').toLowerCase().includes(kw)); }
    if (apAppliedStyle) { const kw = apAppliedStyle.toLowerCase(); result = result.filter((r: any) => String(r.styleCode || '').toLowerCase().includes(kw)); }
    if (apAppliedShort) { const kw = apAppliedShort.toLowerCase(); result = result.filter((r: any) => productStoredShortName(r).toLowerCase().includes(kw)); }
    if (apAppliedSupplier) { const kw = apAppliedSupplier.toLowerCase(); result = result.filter((r: any) => String(r.supplierName || '').toLowerCase().includes(kw)); }
    return result;
  }, [ownProducts, apAppliedCode, apAppliedStyle, apAppliedShort, apAppliedSupplier]);
  const rawFiltered = useMemo(() => {
    let result = rawProducts;
    if (apAppliedCode) { const kw = apAppliedCode.toLowerCase(); result = result.filter((r: any) => String(r.productCode || '').toLowerCase().includes(kw)); }
    if (apAppliedStyle) { const kw = apAppliedStyle.toLowerCase(); result = result.filter((r: any) => String(r.styleCode || '').toLowerCase().includes(kw)); }
    if (apAppliedShort) { const kw = apAppliedShort.toLowerCase(); result = result.filter((r: any) => productStoredShortName(r).toLowerCase().includes(kw)); }
    if (apAppliedSupplier) { const kw = apAppliedSupplier.toLowerCase(); result = result.filter((r: any) => String(r.supplierName || '').toLowerCase().includes(kw)); }
    return result;
  }, [rawProducts, apAppliedCode, apAppliedStyle, apAppliedShort, apAppliedSupplier]);

  /** 我的成品/原材料页签搜索栏（商品编码/款式编码/商品简称/供应商 四字段，回车或点查询生效） */
  const renderApSearchBar = () => (
    <div style={{ background: '#fafafa', border: '1px solid #f0f0f0', borderRadius: 8, padding: '10px 14px', marginBottom: 10 }}>
      <Row gutter={[10, 8]} align="middle">
        <Col xs={12} sm={5}>
          <Input placeholder="商品编码" value={apInputCode} onChange={e => setApInputCode(e.target.value)} onPressEnter={handleApSearch} allowClear size="small" />
        </Col>
        <Col xs={12} sm={5}>
          <Input placeholder="款式编码" value={apInputStyle} onChange={e => setApInputStyle(e.target.value)} onPressEnter={handleApSearch} allowClear size="small" />
        </Col>
        <Col xs={12} sm={5}>
          <Input placeholder="商品简称" value={apInputShort} onChange={e => setApInputShort(e.target.value)} onPressEnter={handleApSearch} allowClear size="small" />
        </Col>
        <Col xs={12} sm={5}>
          <Input placeholder="供应商" value={apInputSupplier} onChange={e => setApInputSupplier(e.target.value)} onPressEnter={handleApSearch} allowClear size="small" />
        </Col>
        <Col xs={12} sm={4}>
          <Space>
            <Button type="primary" size="small" icon={<SearchOutlined />} onClick={handleApSearch}>查询</Button>
            <Button size="small" icon={<ReloadOutlined />} onClick={handleApReset}>重置</Button>
          </Space>
        </Col>
      </Row>
    </div>
  );

  // 商品基础信息单位索引：商品编码 → 单位（采购明细「单位」列按商品编码带出基础信息里的单位）
  const productUnitMap = useMemo(() => {
    const map = new Map<string, string>();
    const put = (list: any[]) => {
      (Array.isArray(list) ? list : []).forEach((p: any) => {
        const code = String((p && p.productCode) || '').trim();
        const unit = String((p && p.unit) || '').trim();
        if (code && unit && !map.has(code)) map.set(code, unit);
      });
    };
    try {
      const owner = getDataOwner();
      loadProductMasterMap(owner).forEach((p: any) => {
        const code = String((p && p.productCode) || '').trim();
        const unit = String((p && p.unit) || '').trim();
        if (code && unit && !map.has(code)) map.set(code, unit);
      });
      // 兜底：同浏览器内其它账户/供应商商品表副本（采购商常按供应商商品编码制单）
      const prefix = 'pageData_basic-data_product-list_';
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(prefix) !== 0 || k.endsWith('_ts') || k === `${prefix}${owner}`) continue;
        try { put(JSON.parse(localStorage.getItem(k) || '[]')); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    put(supplierProducts);
    put(spDetailData);
    return map;
  }, [addProductVisible, addProductTab, supplierProducts, spDetailData]);

  /** 明细行缺单位时，按商品编码从商品基础信息回填 */
  const withUnitFromMaster = (it: BillItem): BillItem => {
    if (it.unit) return it;
    const unit = productUnitMap.get((it.productCode || '').trim()) || '';
    return unit ? { ...it, unit } : it;
  };

  /** 采购账单键权威提交（把供应商账单明细记录级通道的即时性移植到旧整键通道）：
   * 落盘 + IndexedDB 主存 + 立即上传（取消 800ms 防抖队列）并等服务端 ack。
   * 裸 localStorage.setItem 只进防抖上传、服务端落地不即时也不确认，多机场景
   * 表现为「新增/修改要刷新浏览器才同步到其他电脑」。 */
  const commitBills = useCallback((list: any[]) => {
    const json = JSON.stringify(list);
    try { safeSetItem(storageKey, json); } catch { /* ignore */ }
    try { saveDataset(storageKey, json); } catch { /* ignore */ }
    void flushDatasetUploadAsync(storageKey, json).then(ok => {
      if (!ok) message.warning('账单已保存在本机并进入补传队列，服务器尚未确认，请检查网络', 6);
    });
  }, [storageKey]);

  /** 只有账单内容真的变化时才更新 React 状态，避免同步事件触发无意义重绘。 */
  const applyBillsIfChanged = useCallback((next: BillRecord[]) => {
    const normalized = Array.isArray(next) ? next : [];
    const signature = JSON.stringify(normalized);
    if (signature === billsSignatureRef.current) return false;
    billsSignatureRef.current = signature;
    setBills(normalized);
    return true;
  }, []);

  /** 采购账单图片统一入图片空间；已是图片地址则直接复用。 */
  const uploadBillImageToSpace = useCallback(async (
    raw: string,
    recordKey: string,
    recordName: string,
    field = 'purchaserImages',
  ): Promise<string> => {
    const value = String(raw || '').trim();
    if (!value || !/^data:image\//i.test(value)) return value;
    const attached = await attachImageToRecord(value, {
      name: `采购账单图片-${recordName}`,
      tags: ['采购账单图片'],
      module: 'purchaser',
      moduleLabel: '采购商平台',
      childKey: 'bill',
      childLabel: '采购账单',
      recordKey,
      recordName,
      field,
      folder: '采购账单',
      public: false,
    });
    return attached.url;
  }, []);

  // 历史采购账单 Base64 图片自动迁移到图片空间（含 images/purchaserImages/supplierImages）。
  const billImageMigrationRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const isDataImage = (v: any): v is string => typeof v === 'string' && /^data:image\//i.test(v.trim());
    const pending = bills.filter((bill: any) => {
      const key = String(bill?.key || '');
      if (!key || billImageMigrationRef.current.has(key)) return false;
      return isDataImage(bill?.images?.[0])
        || (Array.isArray(bill?.images) && bill.images.some(isDataImage))
        || (Array.isArray(bill?.purchaserImages) && bill.purchaserImages.some(isDataImage))
        || (Array.isArray(bill?.supplierImages) && bill.supplierImages.some(isDataImage));
    });
    if (pending.length === 0) return;
    pending.forEach((bill: any) => billImageMigrationRef.current.add(String(bill.key)));
    (async () => {
      const patch = new Map<string, BillRecord>();
      let migrated = 0;
      let failed = 0;
      for (const bill of pending as any[]) {
        const key = String(bill.key || '');
        const recordName = String(bill.outboundNo || key);
        const uploaded = new Map<string, string>();
        const convertList = async (values: any, fieldName: string): Promise<string[]> => {
          if (!Array.isArray(values) || values.length === 0) return [];
          const out: string[] = [];
          for (let i = 0; i < values.length; i += 1) {
            const raw = values[i];
            if (!isDataImage(raw)) { out.push(String(raw || '')); continue; }
            const rawText = raw.trim();
            if (uploaded.has(rawText)) { out.push(uploaded.get(rawText)!); continue; }
            const url = await uploadBillImageToSpace(rawText, key, recordName, `${fieldName}[${i}]`);
            uploaded.set(rawText, url);
            migrated += 1;
            out.push(url);
          }
          return out;
        };
        try {
          const images = await convertList(bill.images, 'images');
          const purchaserImages = await convertList(bill.purchaserImages, 'purchaserImages');
          const supplierImages = await convertList(bill.supplierImages, 'supplierImages');
          const changed = JSON.stringify(images) !== JSON.stringify(bill.images || [])
            || JSON.stringify(purchaserImages) !== JSON.stringify(bill.purchaserImages || [])
            || JSON.stringify(supplierImages) !== JSON.stringify(bill.supplierImages || []);
          if (changed) {
            patch.set(key, {
              ...bill,
              ...(Array.isArray(bill.images) || images.length ? { images } : {}),
              ...(Array.isArray(bill.purchaserImages) || purchaserImages.length ? { purchaserImages } : {}),
              ...(Array.isArray(bill.supplierImages) || supplierImages.length ? { supplierImages } : {}),
            });
          }
        } catch {
          failed += 1;
        }
      }
      if (patch.size === 0) {
        if (failed > 0) message.warning(`有 ${failed} 张历史采购账单图片上传图片空间失败，下次打开页面会重试`);
        return;
      }
      const next = bills.map((bill: any) => patch.get(String(bill.key)) || bill);
      commitBills(next);
      applyBillsIfChanged(next);
      message.success(`已将 ${migrated} 张历史采购账单图片迁移到图片空间${failed ? `（${failed} 张失败）` : ''}`);
    })();
  }, [bills, commitBills, applyBillsIfChanged, uploadBillImageToSpace]);

  /** 本地镜像缺失时从 IndexedDB 主存补读一次。
   * localStorage 只是「尽力缓存」，存储配额清理会把采购账单这种大键整键删掉（主存与服务端不受影响），
   * 而本页取数是同步读镜像的，不补读就会直接显示「暂无采购账单」。 */
  const restoreBillsFromMainStorage = useCallback(async () => {
    try {
      const rec = await loadDataset(storageKey);
      if (!rec || !rec.json) return;
      const rows = JSON.parse(rec.json);
      if (!Array.isArray(rows) || rows.length === 0) return;
      applyBillsIfChanged(rows);
    } catch { /* 主存不可用时由服务端回灌兜底 */ }
  }, [storageKey, applyBillsIfChanged]);

  const reload = useCallback(() => {
    try {
      let list: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (!Array.isArray(list)) list = [];
      // 闭环自愈：供应商确认/按采方入账后对账记录已打完成墓碑，但采购账单可能仍停在“已发起对账”
      // （对方浏览器回写未覆盖本端 / 开放页签陈旧）。此处按完成墓碑把在途账单收敛到终态并落库。
      try {
        const all = loadAllReconRecordsUnion();
        const tombs = all.filter((t: any) => t && t.delisted === true && t.withdrawn !== true &&
          (String(t.supResult || '') !== '' || String(t.reconResult || '') === 'matched' || !!t.confirmedAt));
        const alive = all.filter((t: any) => t && !t.delisted);
        if (tombs.length) {
          let ch = false;
          list = list.map((b: any) => {
            const cur = String(b?.reconcileResult || '');
            if (RECON_DONE.includes(cur) || cur === '不相符') return b;
            const byKeyT = (x: any) => (x.matchedBillKey && x.matchedBillKey === b.key) || (x.orderNo && x.orderNo === b.key);
            const byDocT = (x: any) => !!x.docNo && !!b.outboundNo && String(x.docNo).trim() === String(b.outboundNo).trim();
            // 同号消歧：本账号下该出库单号重复时不用 docNo 回退（避免两张同号单都被收敛），仅认凭证
            const dupDoc = !!b.outboundNo && list.filter((y: any) => String(y?.outboundNo || '').trim() === String(b.outboundNo).trim()).length > 1;
            const hitT = (x: any) => byKeyT(x) || (!dupDoc && byDocT(x));
            // 新周期保护：仍存在存活对账记录（完成后重新发起）→ 不收敛
            if (alive.some(hitT)) return b;
            const t = tombs.find(hitT);
            if (!t) return b;
            ch = true;
            const nextResult = String(t.supResult || '') === '不相符' ? '不相符' : '已对账';
            return {
              ...b,
              reconcileResult: nextResult,
              diffNote: t.supDiff || b.diffNote || '',
              supplierReconciler: b.supplierReconciler || t.supPerson || '',
              purchaserReconciler: b.purchaserReconciler || t.purPerson || '',
              billLog: appendBillLogEntry(
                b.billLog,
                '系统同步对账结果',
                '系统',
                `根据已完成的对账记录，将对账结果由“${cur || '未对账'}”更新为“${nextResult}”${t.supPerson ? `，供应商对账人：${t.supPerson}` : ''}${t.purPerson ? `，采购商对账人：${t.purPerson}` : ''}`,
              ),
            };
          });
          if (ch) commitBills(list);
        }
      } catch { /* ignore */ }
      // 对账完成/已对账/按供方入账/确认无误：读取时统一套用不可变价格锁。
      let lockChanged = false;
      list = list.map((b: any) => {
        const locked = normalizeBillPriceLock(b, 'purchaser');
        if (locked !== b) lockChanged = true;
        return locked;
      });
      if (lockChanged) commitBills(list);
      // 历史账单补创建人与创建日志；已有日志的记录不重复追加。
      let metaChanged = false;
      list = list.map((b: any) => {
        let next = b;
        const auto = String(next.outboundNo || next.no || '').startsWith('MC-PUSH-')
          || next.orderSource === '采购商推送'
          || (!!next.orderId && !String(next.billSource || '').trim());
        const source = String(resolveBillSource(next) || (auto ? '订单发货' : '手工新增'));
        // 历史“按供方入账”账单补齐账单来源；前端显示/筛选/导出同样有兜底，不依赖这一步迁移。
        if (source === BILL_SOURCE_BY_SUPPLIER && next.billSource !== source) {
          next = { ...next, billSource: source };
          metaChanged = true;
        }
        const creator = String(next.creator || next.recorder || (source === '订单发货' ? '系统' : '')).trim();
        if (creator && next.creator !== creator) {
          next = { ...next, creator };
          metaChanged = true;
        }
        if (readBillLog(next).length === 0) {
          const action = source === '退货登记' ? '退货登记' : (source === '订单发货' ? '系统生成采购账单' : '创建账单');
          const detail = source === '订单发货'
            ? `采购商推送订单 ${next.orderId || ''} 发货后自动生成采购账单`
            : `${source}账单 ${next.outboundNo || next.key || ''}`;
          const withLog = ensureBillCreationLog(next, action, source === '订单发货' ? '系统' : creator, detail);
          if (withLog !== next) { next = withLog; metaChanged = true; }
        }
        return next;
      });
      if (metaChanged) commitBills(list);
      applyBillsIfChanged(list);
      if (list.length === 0) void restoreBillsFromMainStorage();
    } catch { applyBillsIfChanged([]); }
    try {
      const nextRecon = loadRoleRecords('purchaser', getDataOwner());
      const reconSignature = JSON.stringify(nextRecon);
      if (reconSignature !== reconRecordsSignatureRef.current) {
        reconRecordsSignatureRef.current = reconSignature;
        setReconRecords(nextRecon);
      }
    } catch {
      if (reconRecordsSignatureRef.current !== '[]') {
        reconRecordsSignatureRef.current = '[]';
        setReconRecords([]);
      }
    }
  }, [storageKey, restoreBillsFromMainStorage, commitBills, applyBillsIfChanged]);
  useEffect(() => { reload(); }, [reload]);
  // 开放页签实时收敛：同步完成（含自愈回写）或其他标签页写入本账单键时重载，避免显示陈旧对账结果
  useEffect(() => {
    let reloadTimer: number | null = null;
    const scheduleReload = () => {
      if (reloadTimer !== null) window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => {
        reloadTimer = null;
        reload();
      }, 120);
    };
    const onStorage = (e: StorageEvent) => { if (e.key === storageKey) scheduleReload(); };
    window.addEventListener('sync-data-updated', scheduleReload);
    window.addEventListener('storage', onStorage);
    return () => {
      if (reloadTimer !== null) window.clearTimeout(reloadTimer);
      window.removeEventListener('sync-data-updated', scheduleReload);
      window.removeEventListener('storage', onStorage);
    };
  }, [reload, storageKey]);

  // ==== 会计账薄联动：对账结果变更为终态时自动生成会计分录（借：原材料/自定义科目，贷：应付账款）====
  const [acctDebitSubject, setAcctDebitSubject] = useState<string>(() => {
    try { return localStorage.getItem(`purchbill_debit_subject_${getDataOwner()}`) || '原材料'; } catch { return '原材料'; }
  });
  const [acctSubjectModalVisible, setAcctSubjectModalVisible] = useState(false);
  const [acctSubjectDraft, setAcctSubjectDraft] = useState<string>('原材料');
  const [acctSubjectOptions, setAcctSubjectOptions] = useState<{ value: string; label: string }[]>([]);
  const acctMode = isAccountingMode(getDataOwner());
  // 记录上一次对账结果，仅状态发生变更时触发写入/删除（首次挂载只记录不写入）
  const prevReconRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const owner = getDataOwner();
    if (!isAccountingMode(owner)) { prevReconRef.current = {}; return; }
    const next: Record<string, string> = {};
    bills.forEach(b => { next[b.key] = String(b.reconcileResult || ''); });
    const prev = prevReconRef.current;
    if (Object.keys(prev).length > 0) {
      const IN = ['对账完成', '已对账', '按供方入账'];
      bills.forEach(b => {
        const cur = String(b.reconcileResult || '');
        const old = prev[b.key] || '';
        if (cur === old) return;
        const srcKey = `purchbill-recon-${b.key}`;
        if (IN.includes(cur) && !IN.includes(old)) {
          let debit = '原材料';
          try { debit = localStorage.getItem(`purchbill_debit_subject_${owner}`) || '原材料'; } catch { /* 兜底原材料 */ }
          const voucherNo = writeAutoEntries(owner, {
            sourceKey: srcKey,
            debitSubject: debit,
            creditSubject: '应付账款',
            amount: Number(b.totalAmount) || 0,
            summary: `采购供应商「${b.supplier || '-'}」原材料（单据${b.outboundNo || b.key}）对账结果：${cur === '已对账' ? '对账完成' : cur}`,
          });
          // 统计留痕：把自动生成的会计凭证号写入账单日志，建立“对账完成 → 会计凭证”审计链
          if (voucherNo) {
            try {
              const raw = JSON.parse(localStorage.getItem(storageKey) || '[]');
              if (Array.isArray(raw)) {
                const bi = raw.findIndex((x: any) => x.key === b.key);
                if (bi >= 0) {
                  raw[bi] = { ...raw[bi], billLog: appendBillLogEntry(raw[bi].billLog, '生成会计凭证', undefined, `对账完成自动生成会计凭证 ${voucherNo}（借：${debit}／贷：应付账款）`)};
                  commitBills(raw);
                }
              }
            } catch { /* ignore */ }
          }
        } else if (!IN.includes(cur) && IN.includes(old)) {
          removeAutoEntries(owner, srcKey);
        }
      });
    }
    prevReconRef.current = next;
  }, [bills, getDataOwner]);

  // 出库单号变更 → 自动识别前缀 + 自动匹配供应商（仅在本租户供应商列表中查找）
  const handleOutboundChange = (val: string) => {
    setOutboundNo(val);
    const p = String(val || '').split('-')[0] || '';
    setPrefix(p);
    // 仅在当前租户的已合作供应商列表中按单号前缀匹配
    const matched = supplierOptions.find(o => String(o.prefix || '') === String(p));
    if (matched) { setSupplier(matched.name); setSupCred({ username: matched.username, no: matched.no, code: matched.code }); }
  };

  // 明细行更新
  const updateItem = (idx: number, patch: Partial<BillItem>) => {
    setItems(prev => prev.map((it, i) => {
      if (i !== idx) return it;
      const next = { ...it, ...patch };
      if (patch.productCode !== undefined) next.unit = productUnitMap.get(String(patch.productCode || '').trim()) || '';
      if (patch.unitPrice !== undefined) next.unitPrice = normalizeBillUnitPrice(patch.unitPrice);
      next.amount = calculateBillLineAmount(next.quantity, next.unitPrice);
      return next;
    }));
  };

  const totalQty = useMemo(() => items.reduce((s, it) => s + (Number(it.quantity) || 0), 0), [items]);
  const totalAmount = useMemo(() => sumBillAmounts(items.map(it => it.amount)), [items]);

  const resetCreate = () => {
    setOutboundNo(''); setPrefix(''); setSupplier(''); setSupCred({ username: '', no: '', code: '' }); setBillDate(dayjs());
    setItems(emptyRows());
    setBillImage('');
  };

  // 保存单据
  const handleSave = async () => {
    if (!outboundNo.trim()) { message.warning('请填写出库单号'); return; }
    if (!String(supplier || '').trim()) { message.warning('请选择供应商'); return; }
    const noTrim = outboundNo.trim();
    // 供应商身份凭证：优先选供应商时记下的账号，其次名称唯一命中（同名两家公司时宁缺毋滥）
    const supOwner = supCred.username || resolveSupplierOwnerOfEntry({ supplierName: supplier });
    const supNoVal = supCred.no || noFromUsername(supOwner);
    // 供应商编码随账单落库：选供应商时记下的编码优先，其次按名称在本方列表唯一命中
    const supCodeVal = supCred.code || resolveSupplierCodeByName(supplier);
    // 收集同供应商 + 同出库单号的既有账单；真正的提醒/拦截放到保存提交前以弹窗展示。
    let duplicateRows: any[] = [];
    try {
      let existBills: any[] = [];
      try { const arr = JSON.parse(localStorage.getItem(storageKey) || '[]'); if (Array.isArray(arr)) existBills = arr; } catch { existBills = []; }
      duplicateRows = findDuplicateOutboundBills(existBills, noTrim, 'supplier', {
        code: supCodeVal,
        username: supOwner,
        no: supNoVal,
        name: supplier,
      });
    } catch { duplicateRows = []; }
    const validItems = mergeDuplicateItems(items.filter(hasData).map(withUnitFromMaster));
    // 商品编码不在商品列表的行：产品种类必选（保存时按它分流自动新增），未选则拦截
    const missingRows = validItems.filter(it => {
      const c = String(it.productCode || '').trim();
      return !!c && !ownMasterMap.has(c);
    });
    const noTypeRow = missingRows.find(it => !String(it.productType || '').trim());
    if (noTypeRow) {
      message.warning(`商品编码 ${noTypeRow.productCode} 不在商品列表中，请先选择产品种类（成品/半成品/原材料）`);
      return;
    }
    const persistNewBill = async () => {
    const newBillKey = `bill-${Date.now()}`;
    let storedBillImage = '';
    try {
      storedBillImage = await uploadBillImageToSpace(billImage, newBillKey, `采购账单 ${noTrim}`);
    } catch (err: any) {
      message.error(`采购账单图片上传图片空间失败：${String(err?.message || '请检查网络后重试')}`);
      return;
    }
    const savedTotalQty = validItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
    const savedTotalAmount = sumBillAmounts(validItems.map(it => it.amount));
    const rec: BillRecord = {
      key: newBillKey,
      outboundNo: noTrim,
      prefix,
      supplier,
      supplierUsername: supOwner,
      supplierNo: supNoVal,
      supplierCode: supCodeVal,
      date: billDate ? billDate.format('YYYY-MM-DD') : dayjs().format('YYYY-MM-DD'),
      items: validItems,
      images: storedBillImage ? [storedBillImage] : [],
      recorder: getRecorderName(),
      creator: getRecorderName() || getCurrentUserDisplayName(),
      totalQty: savedTotalQty,
      totalAmount: savedTotalAmount,
      reconcileResult: '',
      diffNote: '',
      supplierReconciler: '',
      purchaserReconciler: '',
      supplierImages: [],
      purchaserImages: storedBillImage ? [storedBillImage] : [],
      billSource: '手工新增',
      createdAt: new Date().toLocaleString('zh-CN'),
      billLog: appendBillLogEntry(
        undefined,
        '创建账单',
        getCurrentUserDisplayName(),
        `手工新增采购账单 ${outboundNo.trim()}，供应商：${supplier}，数量 ${savedTotalQty}，金额 ¥${formatBillDecimal(savedTotalAmount)}`,
      ),
    } as any;
    const all: BillRecord[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    const updated = [rec, ...all];
    commitBills(updated);
    // 保存单据时自动新增商品：编码不在商品列表的行按所选产品种类落库（供应商/款式编码/商品编码/
    // 产品种类/单位/单价）；已存在的编码不保存也不更新；成功后提示新增条数
    let addedProducts = 0;
    if (missingRows.length > 0) {
      const pOwner = getDataOwner();
      const productKey = `pageData_basic-data_product-list_${pOwner}`;
      let plist: any[] = [];
      try { plist = readProductListSync(pOwner); } catch { plist = []; }
      const existCodes = new Set((Array.isArray(plist) ? plist : []).map((p: any) => String(p?.productCode || '').trim()).filter(Boolean));
      const nowP = new Date();
      const additions: any[] = [];
      missingRows.forEach(it => {
        const code = String(it.productCode || '').trim();
        if (!code || existCodes.has(code)) return; // 已存在：不保存也不更新
        existCodes.add(code);
        additions.push({
          key: code,
          productCode: code,
          styleCode: String(it.styleCode || '').trim(),
          name: code,
          shortName: '',
          supplierName: String(supplier || '').trim(),
          costPrice: Number(it.unitPrice) || 0,
          unit: String(it.unit || '').trim(),
          productType: String(it.productType || '').trim(),
          productStatus: '在售',
          ...(String(it.productType || '').trim() === '成品' ? { level: '0' } : {}),
          creator: getRecorderName(),
          createdAt: nowP.toISOString().slice(0, 10),
          updatedAt: nowP.toISOString().slice(0, 10),
        });
      });
      if (additions.length > 0) {
        const pjson = JSON.stringify([...additions, ...(Array.isArray(plist) ? plist : [])]);
        try { safeSetItem(productKey, pjson); } catch { /* ignore */ }
        try { saveDataset(productKey, pjson); } catch { /* ignore */ }
        void flushDatasetUploadAsync(productKey, pjson).then(ok => {
          if (!ok) message.warning(`${additions.length} 条商品已保存在本机并进入补传队列，服务器尚未确认`, 6);
        });
        addedProducts = additions.length;
        setOwnListVersion(v => v + 1);
      }
    }
    // 供应商采购金额快照：单对象增量重算（避免列表全量遍历）
    refreshSupplierPurchase(getDataOwner(), [supplier]);
    reload();
    setCreateVisible(false);
    resetCreate();
    setHighlightCodes(new Set());
    message.success(addedProducts > 0 ? `采购账单已保存，并新增 ${addedProducts} 条商品` : '采购账单已保存');
    };

    if (duplicateRows.length > 0) {
      const doneBill = duplicateRows.find((b: any) =>
        RECON_DONE.includes(String(b?.reconcileResult || ''))
        || String(b?.reconcileResult || '') === RECON_CONFIRMED
        || String(b?.reconcileResult || '') === '不相符');
      if (doneBill) {
        Modal.warning({
          title: '无法重复新增',
          content: `出库单号 ${noTrim} 在供应商「${supplier}」下已存在且已进入对账流程或已完成对账，不能重复新增；如需再次对账请先在原账单撤回对账。`,
          centered: true,
        });
        return;
      }
      Modal.confirm({
        title: '出库单号重复提醒',
        content: (
          <div>
            <div>供应商「<strong>{supplier}</strong>」下已存在 <strong>{duplicateRows.length}</strong> 张出库单号为 <strong>{noTrim}</strong> 的账单。</div>
            <div style={{ marginTop: 8 }}>继续保存会产生同号账单，后续对账时需手动关联。是否仍要保存？</div>
          </div>
        ),
        okText: '继续保存',
        cancelText: '取消',
        centered: true,
        onOk: () => persistNewBill(),
      });
      return;
    }
    await persistNewBill();
  };

  // ============ 退货登记：负数退货账单 + 镜像同步供应商平台 + 库存出入库联动 ============
  // 对方（供应商）下拉：与「供应商 - 供应商列表」页严格同一口径，直接复用 supplierOptions
  // （只取带合作状态的条目并做审批自愈，已合作 / 终止中 / 待合作 / 已解除都可选）。
  // 不再读原始列表键全量条目，也不做「账单出现过的供应商补遗」——商品导入自动创建的裸名称条目
  // （无 cooperationStatus）在列表页不显示，这里同样不得出现。
  const returnCounterpartyOptions = useMemo(() => {
    if (!returnVisible) return [];
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { users = []; }
    const owner = getDataOwner();
    const out: { value: string; label: string }[] = [];
    const seen = new Set<string>();
    supplierOptions.forEach((s) => {
      const label = String(s.name || '').trim();
      if (!label) return;
      // 条目未自带账号时按公司名反查：注册表唯一命中，或同名多账号中命中本方绑定凭证者（防串户）
      let un = String(s.username || '').trim();
      if (!un) {
        const cands = (Array.isArray(users) ? users : []).filter((u: any) => String(u?.companyName || '').trim() === label);
        un = String((cands.length === 1 ? cands[0] : cands.find((c: any) => {
          try {
            const b: any[] = JSON.parse(localStorage.getItem('boundPurchasers_' + c.username) || '[]');
            return b.some((bp: any) => bp.purchaserUsername === owner);
          } catch { return false; }
        }))?.username || '');
      }
      // 去重只认账号凭证：同名两家不同公司各自成项（与 supplierOptions 的身份键口径一致）
      const value = optionValueOf(un, label);
      if (seen.has(value)) return;
      seen.add(value);
      // label 必须保持纯公司名：提交时 counterpartyName 直接取 label 落库
      out.push({ value, label });
    });
    return out;
  }, [returnVisible, supplierOptions]);
  const returnLinkedOptions = useMemo(() => bills.filter(b => (b as any).docType !== 'return' && b.outboundNo).map(b => ({
    value: b.outboundNo,
    label: `${b.outboundNo}（${b.supplier || '-'} ¥${formatBillDecimal(b.totalAmount)}）`,
    items: (b.items || []).map(it => ({ productCode: it.productCode, productName: (it as any).productName || '', color: it.color, spec: it.spec, quantity: it.quantity, unitPrice: it.unitPrice })),
  })), [bills]);

  /** 退货登记提交：本端负数账单 → 镜像供应商账单明细 → 库存联动（本端退货出库/供方退货仓入库） */
  const handleReturnRegister = (p: ReturnRegisterPayload) => {
    const owner = getDataOwner();
    const all: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (all.some(b => b.outboundNo === p.returnNo || (b as any).returnNo === p.returnNo)) { message.warning(`退货单 ${p.returnNo} 已登记，请勿重复提交`); return; }
    const now = new Date().toLocaleString('zh-CN');
    const operator = getCurrentUserDisplayName();
    const rec = buildPurchaserReturnBill(p, { operator, supplierName: p.counterpartyName, now, supplierUsername: p.counterpartyUsername },
      appendBillLogEntry(undefined, '退货登记', undefined, p.linkedOutboundNo ? `关联原出库单号 ${p.linkedOutboundNo}` : '')) as unknown as BillRecord;
    commitBills([rec, ...all]);
    // 不再即时镜像写供应商账单明细：退货与正常账单一致走对账管理流程，
    // 对方负数退货行由对账完成（completeRecon）时在本端自建（避免跨端整键覆盖擦除对方数据）
    // 库存联动：采购商侧退货出库 + 供应商侧退货仓入库
    writeReturnStockFlows(p, {
      supplierOwner: p.counterpartyUsername, purchaserOwner: owner, operator,
      supplierCompanyName: p.counterpartyName, purchaserCompanyName: getOwnCompanyName(owner),
    });
    refreshSupplierPurchase(owner, [p.counterpartyName]);
    reload();
    setReturnVisible(false);
    message.success(`退货单 ${p.returnNo} 已登记：负数退货账单已生成并同步至供应商平台`);
  };

  // 当前图片（新建/编辑）
  const currentImage = imageTarget === 'create' ? billImage : editImage;
  const setCurrentImage = (v: string) => { if (imageTarget === 'create') setBillImage(v); else setEditImage(v); };
  const openImageModal = (t: 'create' | 'edit') => { setImageTarget(t); setImageUpVisible(true); };

  // 图片上传（单张，校验类型/大小）
  const handleImageFile = (file: File) => {
    if (!file.type.startsWith('image/')) { message.error('请选择图片文件'); return; }
    if (file.size > 2 * 1024 * 1024) { message.error('图片不能超过 2MB'); return; }
    compressImageFile(file).then(dataUrl => setCurrentImage(dataUrl)).catch(() => message.error('图片处理失败'));
  };

  // 弹窗打开时监听粘贴图片
  useEffect(() => {
    if (!imageUpVisible) return;
    const onPaste = (e: Event) => {
      const cd = (e as any).clipboardData as DataTransfer | undefined;
      const arr = Array.from(cd?.items || []);
      for (const it of arr) if (it.type.startsWith('image/')) { const b = it.getAsFile(); if (b) { handleImageFile(b); break; } }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [imageUpVisible]);

  // 摄像头拍照
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const openCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      streamRef.current = stream;
      setCameraVisible(true);
      setTimeout(() => { if (videoRef.current) { videoRef.current.srcObject = stream; void videoRef.current.play(); } }, 0);
    } catch { message.error('无法访问摄像头，请检查权限'); }
  };
  const closeCamera = () => {
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    setCameraVisible(false);
  };
  const capturePhoto = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) { message.warning('摄像头未就绪'); return; }
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth; canvas.height = v.videoHeight;
    canvas.getContext('2d')?.drawImage(v, 0, 0);
    setCurrentImage(canvas.toDataURL('image/png'));
    closeCamera();
    message.success('已拍摄图片');
  };

  // ============ 编辑 ============
  const openEdit = (r: BillRecord) => {
    if (isPurchaseBillLocked(r)) {
      message.warning(`账单已为“${r.reconcileResult || '对账锁定'}”状态，无法修改`);
      return;
    }
    if (r.reconcileResult === '已发起对账' || matchPurchaserRecon(reconRecords, r, bills)) {
      message.warning('账单已发起对账，请先撤回对账后再修改');
      return;
    }
    const returnBill = isReturnBill(r);
    setEditingReturnBill(returnBill);
    setEditKey(r.key);
    setEOutboundNo(r.outboundNo); setEPrefix(r.prefix); setESupplier(r.supplier);
    setESupCred({ username: String((r as any).supplierUsername || ''), no: String((r as any).supplierNo || ''), code: String((r as any).supplierCode || '') });
    setEDate(r.date ? dayjs(r.date) : dayjs());
    setEItems(r.items && r.items.length
      ? r.items.map(x => ({ ...x, quantity: normalizeEditableBillQuantity(x.quantity, returnBill) }))
      : emptyRows());
    setECheckedRows(new Set()); setEBatchQty(null); setEBatchPrice(null);
    setEditImage(r.purchaserImages?.[0] || '');
    setEditVisible(true);
  };
  const handleEditOutboundChange = (val: string) => {
    setEOutboundNo(val);
    const p = String(val || '').split('-')[0] || '';
    setEPrefix(p);
    // 仅在当前租户的已合作供应商列表中按单号前缀匹配
    const matched = supplierOptions.find(o => String(o.prefix || '') === String(p));
    if (matched) { setESupplier(matched.name); setESupCred({ username: matched.username, no: matched.no, code: matched.code }); }
  };
  const updateEditItem = (idx: number, patch: Partial<BillItem>) => {
    setEItems(prev => prev.map((it, i) => {
      if (i !== idx) return it;
      const next = { ...it, ...patch };
      if (patch.productCode !== undefined) next.unit = productUnitMap.get(String(patch.productCode || '').trim()) || '';
      if (patch.quantity !== undefined) next.quantity = normalizeEditableBillQuantity(patch.quantity, editingReturnBill);
      if (patch.unitPrice !== undefined) next.unitPrice = normalizeBillUnitPrice(patch.unitPrice);
      next.amount = calculateBillLineAmount(next.quantity, next.unitPrice);
      return next;
    }));
  };
  const eTotalQty = useMemo(() => eItems.reduce((s, it) => s + (Number(it.quantity) || 0), 0), [eItems]);
  const eTotalAmount = useMemo(() => sumBillAmounts(eItems.map(it => calculateBillLineAmount(it.quantity, it.unitPrice))), [eItems]);
  const handleEditSave = async () => {
    if (!eOutboundNo.trim()) { message.warning('请填写出库单号'); return; }
    const all: BillRecord[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    const oldRec = all.find(b => b.key === editKey);
    if (oldRec && isPurchaseBillLocked(oldRec)) {
      message.warning(`账单已为“${oldRec.reconcileResult || '对账锁定'}”状态，无法修改`);
      return;
    }
    if (oldRec && (oldRec.reconcileResult === '已发起对账' || matchPurchaserRecon(reconRecords, oldRec, all))) {
      message.warning('账单已发起对账，请先撤回对账后再修改');
      return;
    }
    let storedEditImage = '';
    try {
      storedEditImage = await uploadBillImageToSpace(editImage, editKey, `采购账单 ${eOutboundNo.trim()}`);
    } catch (err: any) {
      message.error(`采购账单图片上传图片空间失败：${String(err?.message || '请检查网络后重试')}`);
      return;
    }
    const validItems = mergeDuplicateItems(eItems.filter(hasData).map(withUnitFromMaster).map(it => {
      const quantity = normalizeEditableBillQuantity(it.quantity, editingReturnBill);
      const unitPrice = normalizeBillUnitPrice(it.unitPrice);
      return { ...it, quantity, unitPrice, amount: calculateBillLineAmount(quantity, unitPrice) };
    }));
    const savedTotalQty = validItems.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
    const savedTotalAmount = sumBillAmounts(validItems.map(it => it.amount));
    const newFields: any = {
      outboundNo: eOutboundNo.trim(), prefix: ePrefix, supplier: eSupplier,
      date: eDate ? eDate.format('YYYY-MM-DD') : oldRec?.date,
      items: validItems, totalQty: savedTotalQty, totalAmount: savedTotalAmount,
      purchaserImages: storedEditImage ? [storedEditImage] : [],
    };
    const diffDetail = oldRec ? diffBillRecords(oldRec, newFields, PURCHASER_BILL_FIELD_MAP, ['key', 'images', 'purchaserImages', 'supplierImages']) : '';
    // 换供应商时重解析凭据：残留旧 supplierUsername 会被名称自愈（repairCounterpartyNames）
    // 按凭据把供应商名改写回旧账号公司名，表现为“编辑供应商刷新后回退”
    const supChanged = String(oldRec?.supplier || '').trim() !== String(eSupplier || '').trim();
    let supUsername = (oldRec as any)?.supplierUsername || '';
    let supNo = (oldRec as any)?.supplierNo || '';
    let supCode = (oldRec as any)?.supplierCode || '';
    if (supChanged) {
      // 选供应商时记下的凭证优先；名称/简称/编号只在唯一命中时认，
      // 同名两家公司时不得 find-first 把账单挂到别家账号上
      supUsername = eSupCred.username || ''; supNo = eSupCred.no || '';
      // 换供应商后旧编码必须作废：留着旧编码会把账单继续归到换前的供应商
      supCode = eSupCred.code || '';
      try {
        const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
        const nm = String(eSupplier || '').trim();
        if (!supUsername) {
          const hits = users.filter((x: any) => [x?.companyName, x?.companyShortName, x?.companyNo].some(v => String(v || '').trim() === nm));
          const u = hits.length === 1 ? hits[0] : null;
          if (u) { supUsername = u.username || ''; supNo = u.companyNo || ''; }
          else {
            // 已合作供应商镜像卡片：按名称反查卡片上的账号凭据（同名多卡片时不猜）
            const mirrors: any[] = JSON.parse(localStorage.getItem(supplierStorageKey) || '[]');
            const ms = Array.isArray(mirrors) ? mirrors.filter((x: any) => String(x?.supplierName || '').trim() === nm && x?.supplierUsername) : [];
            const m = ms.length === 1 ? ms[0] : null;
            if (m) {
              supUsername = String(m.supplierUsername);
              const mu = users.find((x: any) => x?.username === supUsername);
              supNo = m.supplierNo || mu?.companyNo || '';
            }
          }
        }
      } catch { /* ignore */ }
    }
    // 存量账单无编码时按当前供应商名唯一命中补上（只填空，不覆盖已有编码）
    if (!supCode) supCode = resolveSupplierCodeByName(eSupplier);
    const updated = all.map(b => b.key === editKey ? {
      ...b,
      outboundNo: eOutboundNo.trim(), prefix: ePrefix, supplier: eSupplier,
      date: eDate ? eDate.format('YYYY-MM-DD') : b.date,
      items: validItems, totalQty: savedTotalQty, totalAmount: savedTotalAmount,
      // 换供应商：凭据重解析 + 人工编辑标记（名称自愈跳过该行供应商名改写）
      ...(supChanged ? { supplierUsername: supUsername, supplierNo: supNo, _supEdited: true } : {}),
      supplierCode: supCode,
      _billEdited: true,
      // 对账相关字段保留原值，不在编辑弹窗中修改
      // reconcileResult / diffNote / supplierReconciler / purchaserReconciler 保持原值
      images: storedEditImage ? [storedEditImage] : [], purchaserImages: storedEditImage ? [storedEditImage] : [],
      ...(diffDetail ? { billLog: appendBillLogEntry((b as any).billLog, '编辑账单', getCurrentUserDisplayName(), diffDetail) } : {}),
    } : b);
    commitBills(updated); // 落盘+主存+立即上传并等服务端确认（账单明细记录级通道同口径）
    // 供应商采购金额快照：编辑可能改供应商/金额，新旧供应商均单对象重算
    refreshSupplierPurchase(getDataOwner(), Array.from(new Set([oldRec?.supplier, eSupplier].filter((s): s is string => !!s))));
    reload();
    setEditVisible(false); setEditingReturnBill(false);
    setECheckedRows(new Set()); setEBatchQty(null); setEBatchPrice(null);
    setHighlightCodes(new Set()); message.success('采购账单已更新');
  };
  const openDetail = (r: BillRecord) => { setDetailBill(r); setDetailItemView('productCode'); setDetailVisible(true); };

  // 搜索过滤后的账单列表（点击查询后按已应用的搜索条件过滤，最新创建的账单排在最上面）
  // 若仅按账单日期排序，同一天的多条会受存储/同步顺序影响，刚新增的不一定在首位，故以创建时间倒序为主
  const filteredBills = useMemo(() => bills.filter(b => {
    // 统计时间范围与供应商“账单明细”同口径：按账单日期筛选，范围变化立即生效。
    if (!isBillInDateRange((b as any).outboundDate || b.date, billRange)) return false;
    const s = pSearchApplied;
    if (s.no.trim() && !String(b.outboundNo || '').includes(s.no.trim())) return false;
    if (s.date.trim() && !String(b.date || '').includes(s.date.trim())) return false;
    if (s.style.trim()) {
      const styles = (b.items || []).map(i => i.styleCode).filter(Boolean).join(',');
      if (!styles.includes(s.style.trim())) return false;
    }
    if (s.code.trim()) {
      const codes = (b.items || []).map(i => i.productCode).filter(Boolean).join(',');
      if (!codes.includes(s.code.trim())) return false;
    }
    if (s.supplier.trim() && !String(b.supplier || '').includes(s.supplier.trim())) return false;
    if (s.recon === '已对账' && !RECON_DONE.includes(String(b.reconcileResult || ''))) return false;
    if (s.recon === '未对账' && RECON_DONE.includes(String(b.reconcileResult || ''))) return false;
    if (s.source) {
      // 存量账单无 billSource：与列渲染同口径回退（MC-PUSH-/采购商推送/订单id = 订单发货，其余手工新增）
      const auto = String(b.outboundNo || (b as any).no || '').startsWith('MC-PUSH-') || (b as any).orderSource === '采购商推送' || !!(b as any).orderId;
      const src = resolveBillSource(b) || (auto ? '订单发货' : '手工新增');
      if (src !== s.source) return false;
    }
    // 数量/金额：区间搜索（留空一侧不限制），替换原「文本包含」模糊匹配
    if (!numInRange(b.totalQty, s.qty)) return false;
    if (!numInRange(b.totalAmount, s.amount)) return false;
    return true;
  }).sort((a, b) => billCreatedMs(b) - billCreatedMs(a)), [bills, pSearchApplied, billRange]);

  const filteredPurchaseTotals = useMemo(
    () => summarizePurchaseBills(filteredBills),
    [filteredBills],
  );

  // 导出明细：按商品编码（逐行）/ 按款式编码（款式汇总，单价取平均价）
  const handleBillExport = useCallback((mode: 'product' | 'style') => {
    const rows: BillItemExportRow[] = [];
    const master = loadProductMasterMap(getDataOwner()); // 颜色/规格/名称回退源
    // 导出默认只包含有效账单；作废账单仍在页面保留，但不再进入导出和金额汇总。
    const exportableBills = filteredBills.filter(b => !(b as any).voided);
    const excludedVoidedCount = filteredBills.length - exportableBills.length;
    exportableBills.forEach(b => {
      (b.items || []).forEach(it => {
        const qty = Number(it.quantity) || 0;
        const price = Number(it.unitPrice) || 0;
        if (!qty && !price && !(Number(it.amount) || 0)) return;
        rows.push({
          billNo: b.outboundNo || '',
          date: b.date || '',
          counterparty: b.supplier || '',
          auxDocNo: b.auxDocNo || '',
          billSource: resolveBillSource(b),
          reconResult: b.reconcileResult || '',
          diffDesc: b.diffNote || '',
          supplierReconPerson: b.supplierReconciler || '',
          purchaserReconPerson: b.purchaserReconciler || '',
          totalCount: Number(b.totalQty) || 0,
          totalAmount: Number(b.totalAmount) || 0,
          styleCode: it.styleCode || String(it.productCode || '').split('-')[0] || '',
          productCode: it.productCode || '',
          ...resolveItemColorSpec(it, master),
          productType: it.productType || '',
          quantity: qty,
          price,
          amount: Number(it.amount) || calculateBillLineAmount(qty, price),
        });
      });
    });
    const n = downloadBillExportCsv(rows, mode, '采购账单', loadExportFieldCfg('purchaserBill_' + getDataOwner(), mode));
    if (!n) { message.warning('当前筛选下无可导出的明细数据'); return; }
    message.success(`已导出 ${n} 行（${mode === 'product' ? '按商品编码逐行' : '按款式编码汇总，单价为平均价'}）${excludedVoidedCount > 0 ? `，已排除 ${excludedVoidedCount} 条作废账单` : ''}`);
  }, [filteredBills]);

  /** 发起对账（单条/批量）：生成对账请求写入共享存储，供应商平台对账管理显示 */
  const initiateReconForBills = (list: BillRecord[]) => {
    const uname = localStorage.getItem('username') || '';
    const isSub = localStorage.getItem('isSubAccount') === 'true';
    const owner = isSub ? (localStorage.getItem('parentAccount') || uname) : uname;
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { /* ignore */ }
    const me = users.find((x: any) => x.username === owner);
    const myCompanyName = me?.companyName || me?.contactPerson || owner;
    let reconList: any[] = [];
    try { reconList = loadRoleRecords('purchaser', owner); } catch { reconList = []; }
    if (!Array.isArray(reconList)) reconList = [];
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    let added = 0;
    let skipped = 0;
    const initiatedKeys: string[] = [];
    list.forEach(b => {
      // 供应商为空时不能发起对账
      if (!b.supplier || !String(b.supplier).trim()) { skipped += 1; return; }
      // 已对账完成 / 供应商已发起对账 / 本方已确认无误 的账单不再发起（确认档需先撤回确认）
      if (RECON_DONE.includes(String(b.reconcileResult || '')) || canPurRevertConfirm(b) || matchSupplierRecon(reconList, b, bills)) { skipped += 1; return; }
      // 按凭证（本方账单 key）去重：同号重复的两张账单各自持有唯一 key，允许分别发起；
      // 不再按 docNo 去重，否则第二张同号单会被误判“已发起”而无法发起
      if (reconList.some((r: any) => r.source === 'bill' && r.initiator === 'purchaser' && (r.orderNo === b.key || (!!r.matchedBillKey && r.matchedBillKey === b.key)))) { skipped += 1; return; }
      // 供应商账号：账单凭证优先，其次名称唯一命中（同名两家公司时不得 find-first 把对账发给别家）
      const supUser = ((b as any).supplierUsername ? users.find((x: any) => x.username === (b as any).supplierUsername) : null)
        || findUserByNoOrUniqueName((b as any).supplierNo, b.supplier)
        || findUserByNoOrUniqueName('', resolveLatestCompanyName(b.supplier || '', ''));
      // 重新发起对账时恢复旧的关联状态（orderNo 使用之前关联的供应商账单ID）
      const orderNo = b.linkedSupplierBillId || b.key;
      const details = (b.items || []).filter(i => (i.productCode || i.styleCode || '').trim()).map((i, idx: number) => {
        const meta = resolveProductItemMeta(i);
        return {
          itemNo: meta.productCode || i.productCode || `ITEM-${idx + 1}`,
          styleCode: meta.styleCode,
          itemName: meta.productName,
          ourQty: 0,
          theirQty: Number(i.quantity) || 0,
          ourPrice: 0,
          theirPrice: Number(i.unitPrice) || 0,
          ourSubTotal: 0,
          theirSubTotal: calculateBillLineAmount(i.quantity, i.unitPrice),
          match: false,
        };
      });
      const styleCompare = buildReconStyleCompare(
        [],
        details.map(d => ({ styleCode: d.styleCode, qty: d.theirQty, price: d.theirPrice })),
      );
      reconList.unshift({
        key: `recon-pbill-${b.key}-${Date.now()}-${added}`,
        docNo: b.outboundNo,
        orderNo,
        reconType: 'customer',
        counterparty: b.supplier || '',
        counterpartyCode: supUser?.companyNo || supUser?.companyShortName || '',
        supplierUsername: supUser?.username || '',
        supplierName: b.supplier || '',
        customerUsername: owner,
        customerName: myCompanyName,
        initiator: 'purchaser',
        ourAmount: 0,
        theirAmount: Number(b.totalAmount) || 0,
        reconResult: 'pending',
        diffDesc: '等待供应商响应核对',
        date: today,
        ourEntryDate: '-',
        theirEntryDate: today,
        details,
        styleCompare,
        source: 'bill',
      });
      initiatedKeys.push(b.key);
      added += 1;
    });
    if (added === 0) { message.warning(skipped > 0 ? '所选账单已对账完成、已确认无误、供应商为空或供应商已发起对账，不能发起对账' : '没有可发起对账的账单'); return; }
    // 分平台库落库：同时写入本账号采购商库与供应商侧库（墓碑优先）
    upsertRecords(reconList);
    // 发起后账单对账结果置为"已发起对账" + 记录日志
    const allBills: BillRecord[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    commitBills(allBills.map(b => initiatedKeys.includes(b.key) ? {
      ...b,
      reconcileResult: '已发起对账',
      purchaserReconciler: getCurrentUserDisplayName(),
      billLog: appendBillLogEntry((b as any).billLog, '发起对账', undefined, `出库单号 ${b.outboundNo} 已发送至供应商对账管理`),
    } : b));
    reload();
    message.success(`已对 ${added} 条账单发起对账，对账请求已发送至供应商平台${skipped > 0 ? `，跳过 ${skipped} 条（已对账完成或供应商已发起对账）` : ''}`);
  };

  /** 撤回对账：本账单的采购商发起对账记录打墓碑（防旧端复活）并还原对账结果 */
  const withdrawRecon = (r: BillRecord) => {
    const uname0 = localStorage.getItem('username') || '';
    const owner0 = localStorage.getItem('isSubAccount') === 'true' ? (localStorage.getItem('parentAccount') || uname0) : uname0;
    let list: any[] = [];
    try { list = loadRoleAll('purchaser', owner0); } catch { list = []; }
    // 撤回校验：对方（供应商）已确认/完成的对账不可撤回，避免回滚对方已入账结果、造成状态不一致
    const matchedAlive = list.filter((x: any) => x.source === 'bill' && x.initiator === 'purchaser' && !x.delisted && matchPurchaserRecon([x], r, bills));
    const doneByCp = matchedAlive.find((x: any) => String(x.reconResult || '') === 'matched' || String(x.supResult || '').trim() !== '' || !!x.confirmedAt);
    if (doneByCp) {
      message.error('供应商已完成/确认该对账，无法撤回；请刷新后按对账完成结果处理');
      return;
    }
    const tombRecs: any[] = [];
    const remain = list.map((x: any) => {
      if (x.source === 'bill' && x.initiator === 'purchaser' && !x.delisted && matchPurchaserRecon([x], r, bills)) {
        const t = { ...x, delisted: true, delistedAt: new Date().toISOString(), withdrawn: true };
        tombRecs.push(t);
        return t;
      }
      return x;
    });
    upsertRecords(remain);
    const withdrawnAt = Date.now();
    // 闭环：供应商侧镜像状态回滚（“已发起对账”行还原待对账、清辅助单据号、补日志）
    tombRecs.forEach((m: any) => {
      const su = String(m.supplierUsername || '');
      if (!su) return;
      const rk = `pageData_customer_bill-detail_${su}`;
      let rows: any[] = [];
      try { rows = JSON.parse(localStorage.getItem(rk) || '[]'); } catch { return; }
      if (!Array.isArray(rows)) return;
      let ch = false;
      const nextRows = rows.map((row: any) => {
        const hit = (m.orderNo && row.id === m.orderNo) || (!!m.docNo && !!row.outboundNo && String(m.docNo).trim() === String(row.outboundNo).trim());
        if (!hit) return row;
        ch = true;
        // 采购商撤回后，供应商侧自动发起对账从本次撤回时间重新计时，避免立即被自动重发。
        const base: any = { ...row, lastReconWithdrawAt: withdrawnAt, _priceLock: null, _priceLockReleasedAt: withdrawnAt, auxDocNo: row.auxDocNo === m.docNo ? '' : row.auxDocNo };
        if (String(row.reconResult || '') === '已发起对账') { base.reconResult = '待对账'; base.diffDesc = ''; base.purchaserReconPerson = ''; base.supplierReconPerson = ''; }
        base.billLog = appendBillLogEntry(row.billLog, '撤回对账', undefined, '采购商撤回对账，供应商账单状态已还原');
        return base;
      });
      if (ch) { try { localStorage.setItem(rk, JSON.stringify(nextRows)); } catch { /* ignore */ } }
    });
    const all: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    // 撤回即取消对账请求：无条件还原为未对账（不再仅限“已发起对账”），
    // 避免陈旧终态值残留后被 reload/同步重建读回“对账完成”
    commitBills(all.map(b => b.key === r.key ? {
      ...b,
      _priceLock: null,
      _priceLockReleasedAt: withdrawnAt,
      reconcileResult: '',
      purchaserReconciler: '',
      diffNote: '',
      billLog: appendBillLogEntry(
        b.billLog,
        '撤回对账',
        getCurrentUserDisplayName(),
        `撤回采购账单 ${r.outboundNo || r.key} 的对账请求，状态恢复为未对账`,
      ),
    } : b));
    reload();
    message.success('已撤回对账请求');
  };

  /** 确认无误（采购商单方核对）：与供应商平台「账单明细」同口径——写行状态 + 账单日志，
   * 并把确认断言（purResult）打到存活对账记录上：供应商侧「撤回对账」早已有拦接
   * （“采购商已完成/确认该对账，无法撤回”），此前无人写入该字段，确认后才真正闭环 */
  const confirmBill = (r: BillRecord) => {
    const owner = getDataOwner();
    const displayName = getCurrentUserDisplayName();
    if (!canPurConfirm(r)) {
      if ((r as any).voided) message.warning('账单已作废，无法确认无误');
      else if (RECON_DONE.includes(r.reconcileResult)) message.warning(`账单当前对账结果为“${r.reconcileResult === '已对账' ? '对账完成' : r.reconcileResult}”，已是对账终态，无需重复确认`);
      else message.warning('该账单已确认无误，如需调整请先在「更多」里撤回确认');
      return;
    }
    Modal.confirm({
      title: '确认对账无误',
      content: `确定出库单 ${r.outboundNo || r.key}（供应商：${r.supplier || '—'}）金额 ¥${formatBillDecimal(r.totalAmount)} 已对账确认无误吗？`,
      okText: '确认无误', cancelText: '取消',
      onOk: () => {
        const now = new Date().toLocaleString('zh-CN');
        const all: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
        commitBills(all.map((b: any) => b.key === r.key ? {
          ...b,
          _priceLock: createBillPriceLock(b, RECON_CONFIRMED),
          reconcileResult: RECON_CONFIRMED,
          diffNote: '',
          purchaserReconciler: displayName,
          confirmTime: now,
          billLog: appendBillLogEntry((b as any).billLog, '确认无误', displayName, `出库单号 ${r.outboundNo} 采购商确认对账无误`),
        } : b));
        try {
          const recs = loadRoleAll('purchaser', owner);
          const ids = new Set(aliveReconOf(recs, r, all).map((x: any) => String(x.key)));
          if (ids.size) upsertRecords(recs.map((x: any) => (x && ids.has(String(x.key)))
            ? { ...x, purResult: RECON_CONFIRMED, purConfirmedBy: displayName, purConfirmedAt: now } : x));
        } catch { /* 对账记录不可用时行状态已落库，不阻断确认 */ }
        reload();
        message.success(`出库单 ${r.outboundNo || r.key} 已确认无误`);
      },
    });
  };

  /** 撤回确认：只抹掉本端的「确认无误」（对账单仍在流程里则回到已发起对账，从未发起则回到未对账） */
  const revertBillConfirm = (r: BillRecord) => {
    if (!canPurRevertConfirm(r)) {
      message.warning((r as any).voided ? '账单已作废，无需撤回确认' : `账单当前对账结果为“${r.reconcileResult || '未对账'}”，仅“确认无误”可撤回确认`);
      return;
    }
    const owner = getDataOwner();
    let recs: any[] = [];
    try { recs = loadRoleAll('purchaser', owner); } catch { recs = []; }
    const hasAlive = aliveReconOf(recs, r, bills).length > 0;
    const back = hasAlive ? '已发起对账' : '';
    Modal.confirm({
      title: '撤回确认',
      content: (
        <div>
          <div>{`确定撤回出库单 ${r.outboundNo || r.key} 的“确认无误”吗？`}</div>
          <div style={{ marginTop: 8, color: '#8c8c8c' }}>
            {hasAlive ? '对账单仍在流程中，账单恢复为“已发起对账”。' : '该账单未曾发起对账，恢复为“未对账”。'}
          </div>
        </div>
      ),
      okText: '确认撤回', cancelText: '取消',
      onOk: () => {
        const releasedAt = Date.now();
        const all: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
        commitBills(all.map((b: any) => b.key === r.key ? {
          ...b,
          _priceLock: null,
          _priceLockReleasedAt: releasedAt,
          reconcileResult: back,
          purchaserReconciler: back ? (b.purchaserReconciler || '') : '',
          confirmTime: '',
          billLog: appendBillLogEntry((b as any).billLog, '撤回确认', getCurrentUserDisplayName(), `出库单号 ${r.outboundNo} 采购商撤回确认`),
        } : b));
        // 同步抹掉确认断言，否则供应商侧仍会被 purResult 拦住撤回
        try {
          const list = loadRoleAll('purchaser', owner);
          const ids = new Set(aliveReconOf(list, r, all).map((x: any) => String(x.key)));
          if (ids.size) upsertRecords(list.map((x: any) => {
            if (!x || !ids.has(String(x.key))) return x;
            const c = { ...x }; delete c.purResult; delete c.purConfirmedBy; delete c.purConfirmedAt; return c;
          }));
        } catch { /* ignore */ }
        reload();
        message.success('已撤回确认');
      },
    });
  };

  // 作废/取消作废：不删除账单行，仅打/清 voided 标记，作废后该行不计入采购统计（数量/采购金额划线灰字）；
  // 同步镜像到供应商侧「客户管理-账单明细」对应行，保证两端统计口径一致。
  const voidBill = (r: BillRecord, next: boolean) => {
    const all: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    const nowIso = new Date().toISOString();
    commitBills(all.map((b: any) => b.key === r.key ? {
      ...b,
      ...(next ? { voided: true, voidedAt: nowIso } : { voided: false, voidedAt: '' }),
      billLog: appendBillLogEntry(
        b.billLog,
        next ? '作废账单' : '取消作废',
        getCurrentUserDisplayName(),
        next
          ? `采购账单 ${r.outboundNo || r.key} 已作废，不再计入采购统计`
          : `采购账单 ${r.outboundNo || r.key} 已取消作废，重新计入采购统计`,
      ),
    } : b));
    // 镜像供应商账单明细：按出库单号/订单号匹配同步行 voided 标记
    try {
      const su = String((r as any).supplierUsername || '');
      if (su) {
        const rk = `pageData_customer_bill-detail_${su}`;
        let rows: any[] = [];
        try { rows = JSON.parse(localStorage.getItem(rk) || '[]'); } catch { rows = []; }
        if (Array.isArray(rows)) {
          let ch = false;
          const nextRows = rows.map((row: any) => {
            const hit = (r.outboundNo && String(row.outboundNo || '').trim() === String(r.outboundNo).trim()) || (row.id && row.id === r.key);
            if (!hit) return row;
            ch = true;
            return { ...row, ...(next ? { voided: true, voidedAt: nowIso } : { voided: false, voidedAt: '' }) };
          });
          if (ch) localStorage.setItem(rk, JSON.stringify(nextRows));
        }
      }
    } catch { /* ignore */ }
    refreshSupplierPurchase(getDataOwner(), [r.supplier]);
    reload();
    message.success(next ? '已作废：该行保留但不再计入统计' : '已取消作废');
  };

  const columnMap: Record<string, any> = {
    outboundNo: { title: '出库单号', dataIndex: 'outboundNo', key: 'outboundNo', width: 150, align: 'center' as const, render: (t: string, r: BillRecord) => (<Space size={4}>{(r as any).docType === 'return' && <Tag color="red" style={{ marginRight: 0 }}>退货</Tag>}{(r as any).voided && <Tag style={{ marginRight: 0, color: '#999' }}>已作废</Tag>}<Text strong>{t}</Text><Button type="link" size="small" style={{ padding: 0, height: 'auto' }} icon={<EyeOutlined />} onClick={() => openDetail(r)}>详</Button></Space>) },
    auxDocNo: { title: '辅助单据号', dataIndex: 'auxDocNo', key: 'auxDocNo', width: 140, align: 'center' as const, render: (t: string) => t || '-' },
    date: { title: '日期', dataIndex: 'date', key: 'date', width: 110, align: 'center' as const },
    createdAt: { title: '创建时间', dataIndex: 'createdAt', key: 'createdAt', width: 170, align: 'center' as const,
      render: (_: any, r: BillRecord) => <Text type="secondary" style={{ fontSize: 12 }}>{formatBillCreatedAt(r)}</Text> },
    creator: { title: '创建人', dataIndex: 'creator', key: 'creator', width: 110, align: 'center' as const,
      render: (_: any, r: BillRecord) => r.creator || r.recorder || '-' },
    styleCode: { title: '款式编号', key: 'styleCode', width: 140, align: 'center' as const, render: (_: any, r: BillRecord) => {
      // 按款式编码汇总数量：8002*数量（存量明细缺 styleCode 时回退商品编码前缀）
      const qtyMap = new Map<string, number>();
      r.items.forEach(i => { const sc = String(i.styleCode || '').trim() || String(i.productCode || '').split('-')[0]; if (!sc) return; qtyMap.set(sc, (qtyMap.get(sc) || 0) + (Number(i.quantity) || 0)); });
      const entries = Array.from(qtyMap.entries());
      if (entries.length === 0) return '-';
      // 最多显示一行：首个款式汇总，多个款式时后面显示“多”标记；点击打开款式数量明细
      return (
        <div style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4, whiteSpace: 'nowrap', overflow: 'hidden' }}
          onClick={() => { setStyleQtyDetail({ bill: r, entries }); setStyleQtyDetailVisible(true); }}>
          <span style={{ fontSize: 12 }}>{entries[0][0]}*{entries[0][1]}</span>
          {entries.length > 1 && <span style={{ background: 'rgba(0,0,0,0.6)', color: '#fff', fontSize: 11, padding: '0 6px', borderRadius: 4, lineHeight: '18px', flexShrink: 0 }}>多</span>}
        </div>
      );
    } },
    productCode: { title: '商品编码', key: 'productCode', width: 160, align: 'center' as const, render: (_: any, r: BillRecord) => {
      const codes = r.items.map(i => i.productCode).filter(Boolean);
      if (codes.length === 0) return '-';
      // 最多显示一行：首个编码，多个编码时后面显示“多”标记；点击打开货品明细
      return (
        <div style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4, whiteSpace: 'nowrap', overflow: 'hidden' }}
          onClick={() => { setBillItemDetail(r); setBillItemDetailVisible(true); }}>
          <Tag color="blue" style={{ margin: 0, maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis' }}>{codes[0]}</Tag>
          {codes.length > 1 && <span style={{ background: 'rgba(0,0,0,0.6)', color: '#fff', fontSize: 11, padding: '0 6px', borderRadius: 4, lineHeight: '18px', flexShrink: 0 }}>多</span>}
        </div>
      );
    } },
    qty: { title: '数量', dataIndex: 'totalQty', key: 'qty', width: 80, align: 'center' as const, render: (v: any, r: any) => { const n = Number(v) || 0; if (r?.voided) return <Text style={{ color: '#999', textDecoration: 'line-through', fontWeight: 'bold' }}>{n}</Text>; return <Text style={{ color: n > 0 ? '#52c41a' : n < 0 ? '#ff4d4f' : undefined, fontWeight: 'bold' }}>{n}</Text>; } },
    amount: { title: '采购金额', dataIndex: 'totalAmount', key: 'amount', width: 110, align: 'center' as const, render: (v: any, r: any) => { const n = Number(v) || 0; const text = `¥${formatBillDecimal(n)}`; if (r?.voided) return <Text style={{ color: '#999', textDecoration: 'line-through', fontWeight: 'bold' }}>{text}</Text>; return <Text style={{ color: n > 0 ? '#52c41a' : n < 0 ? '#ff4d4f' : undefined, fontWeight: 'bold' }}>{text}</Text>; } },
    supplier: { title: '供应商', dataIndex: 'supplier', key: 'supplier', width: 140, align: 'center' as const, render: (t: string, r: any) => supplierNameByCode.get(String(r?.supplierCode || '').trim().toUpperCase()) || t || '-' },
    reconcileResult: { title: '对账结果', dataIndex: 'reconcileResult', key: 'reconcileResult', width: 90, align: 'center' as const, render: (t: string, r: BillRecord) => { const val = t || (matchPurchaserRecon(reconRecords, r, bills) ? '已发起对账' : ''); const displayVal = val === '已对账' ? '对账完成' : val; return val ? <Tag color={val === '已发起对账' ? 'blue' : val === '一致' || val === '已对账' || val === '对账完成' || val === '按供方入账' || val === RECON_CONFIRMED ? 'green' : val === '不相符' ? 'red' : 'orange'}>{displayVal}</Tag> : '-'; } },
    diffNote: { title: '差异说明', dataIndex: 'diffNote', key: 'diffNote', width: 120, align: 'center' as const, ellipsis: true, render: (t: string) => t || '-' },
    supplierReconciler: { title: '供应商对账人', dataIndex: 'supplierReconciler', key: 'supplierReconciler', width: 110, align: 'center' as const, render: (t: string) => t || '-' },
    purchaserReconciler: { title: '采购商对账人', dataIndex: 'purchaserReconciler', key: 'purchaserReconciler', width: 110, align: 'center' as const, render: (t: string) => t || '-' },
    supplierImages: { title: '供应商图片', dataIndex: 'supplierImages', key: 'supplierImages', width: 90, align: 'center' as const, render: (imgs: string[]) => { const urls = (imgs || []).map(absoluteImageUrl); return urls.length ? <Image.PreviewGroup items={urls}><Image src={urls[0]} width={36} height={36} style={{ objectFit: 'cover', borderRadius: 4 }} /></Image.PreviewGroup> : '-'; } },
    purchaserImages: { title: '采购商图片', dataIndex: 'purchaserImages', key: 'purchaserImages', width: 90, align: 'center' as const, render: (imgs: string[]) => { const urls = (imgs || []).map(absoluteImageUrl); return urls.length ? <Image.PreviewGroup items={urls}><Image src={urls[0]} width={36} height={36} style={{ objectFit: 'cover', borderRadius: 4 }} /></Image.PreviewGroup> : '-'; } },
    billSource: {
      title: '账单来源', dataIndex: 'billSource', key: 'billSource', width: 100, align: 'center' as const,
      render: (t: string, r: BillRecord) => {
        // 存量数据无来源字段：按出库单号前缀/推送标记回退判定（MC-PUSH- 或采购商推送订单生成 = 订单发货）
        const auto = String(r.outboundNo || (r as any).no || '').startsWith('MC-PUSH-') || (r as any).orderSource === '采购商推送' || !!(r as any).orderId;
        const src = resolveBillSource(r) || (auto ? '订单发货' : '手工新增');
        if (src === '退货登记') return <Tag color="red">{src}</Tag>;
        if (src === BILL_SOURCE_BY_SUPPLIER) return <Tag color="purple">{src}</Tag>;
        return <Tag color={src === '订单发货' ? 'blue' : 'green'}>{src}</Tag>;
      },
    },
  };
  const actionColumn = { title: '操作', key: 'action', width: 188, fixed: 'right' as const, align: 'center' as const, render: (_: any, r: BillRecord) => {
    // 已对账/对账完成/按供方入账的账单锁定：隐藏编辑与作废，仅可查看
    const locked = RECON_DONE.includes(r.reconcileResult);
    // 采购商已发起对账（状态标记或存在采购商发起记录）
    const initiated = r.reconcileResult === '已发起对账' || matchPurchaserRecon(reconRecords, r, bills);
    // 本端已确认无误：需先撤回确认才能编辑/作废/再次发起
    const confirmed = canPurRevertConfirm(r);
    // 对账完成/供应商已发起/本方已发起/已确认：移除"发起对账"按键
    const hideInitiate = locked || confirmed || initiated || matchSupplierRecon(reconRecords, r, bills);
    // 作废：已确认的行需先撤回确认；已作废的行始终保留「取消作废」入口，避免自锁
    const canVoid = !locked && !confirmed && ((r as any).voided || !initiated);
    // 布局与供应商平台「账单明细」一致：常驻「查看 + 确认」，其余按状态出现收进「更多」
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'nowrap', justifyContent: 'center' }}>
        <Tooltip title="查看该账单的货品明细">
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => openDetail(r)}
            style={{ color: PRIMARY, fontWeight: 500, paddingInline: 4 }}>查看</Button>
        </Tooltip>
        <Tooltip title={(r as any).voided ? '账单已作废，无法确认无误'
          : locked ? `账单已是“${r.reconcileResult}”终态，无需重复确认`
          : confirmed ? '已确认无误，如需编辑或再次发起请先在「更多」里撤回确认'
          : '确认该账单对账无误'}>
          <Button type="link" size="small" icon={<CheckCircleOutlined />} onClick={() => confirmBill(r)}
            style={{ color: '#52c41a', fontWeight: 500, paddingInline: 4 }}>确认</Button>
        </Tooltip>
        <Dropdown trigger={['click']} placement="bottomRight" menu={{
          items: [
            ...(!hideInitiate ? [{ key: 'initRecon', icon: <SwapOutlined style={{ color: '#722ed1' }} />, label: '发起对账' }] : []),
            ...(confirmed ? [{ key: 'revertConfirm', icon: <UndoOutlined style={{ color: '#eb2f96' }} />, label: '撤回确认' }] : []),
            ...(initiated && !locked ? [{ key: 'withdrawRecon', icon: <RollbackOutlined style={{ color: '#fa8c16' }} />, label: '撤回对账' }] : []),
            ...(!locked && !initiated && !confirmed ? [{ key: 'edit', icon: <EditOutlined style={{ color: '#faad14' }} />, label: '编辑' }] : []),
            { key: 'log', icon: <FileTextOutlined style={{ color: '#1677ff' }} />, label: '操作日志' },
            ...(canVoid ? [{ key: 'void', danger: !(r as any).voided, icon: (r as any).voided ? <RollbackOutlined /> : <StopOutlined />, label: (r as any).voided ? '取消作废' : '作废' }] : []),
          ],
          onClick: ({ key }) => {
            if (key === 'initRecon') initiateReconForBills([r]);
            else if (key === 'revertConfirm') revertBillConfirm(r);
            else if (key === 'withdrawRecon') withdrawRecon(r);
            else if (key === 'edit') openEdit(r);
            else if (key === 'log') { setBillLogRecord(r); setBillLogVisible(true); }
            else if (key === 'void') {
              Modal.confirm({
                title: (r as any).voided ? '确认取消作废' : '确认作废',
                content: (r as any).voided ? '取消作废后该行将重新计入统计，确定取消作废吗？' : '作废后该行保留但不再计入统计，确定作废吗？',
                okText: '确定', cancelText: '取消',
                okButtonProps: (r as any).voided ? undefined : { danger: true },
                onOk: () => voidBill(r, !(r as any).voided),
              });
            }
          },
        }}>
          <Tooltip title="发起对账 / 撤回确认 / 撤回对账 / 编辑 / 操作日志 / 作废">
            <Button type="link" size="small" icon={<MoreOutlined />} style={{ color: PRIMARY, paddingInline: 4, minWidth: 24 }} />
          </Tooltip>
        </Dropdown>
      </span>
    );
  } };
  const columns: ColumnsType<BillRecord> = wrapColumns([
    ...billFieldOrder.filter(k => billFieldVisibility[k] && columnMap[k]).map(k => columnMap[k]),
    actionColumn,
  ] as any);

  return (
    <div>
      {/* 头部 */}
      <Card bodyStyle={{ padding: '0 24px 24px' }}>
        {/* 搜索栏：按字段创建搜索框，点击查询后生效 */}
        <Row gutter={[8, 8]} style={{ padding: '16px 0 0' }} align="middle">
          <Col xs={12} sm={3}><Input size="small" allowClear placeholder="出库单号" value={pSearch.no} onChange={e => setPSearch(p => ({ ...p, no: e.target.value }))} /></Col>
          <Col xs={12} sm={2}><DatePicker size="small" style={{ width: '100%' }} allowClear placeholder="日期" value={pSearch.date ? dayjs(pSearch.date) : null} onChange={d => setPSearch(p => ({ ...p, date: d ? d.format('YYYY-MM-DD') : '' }))} /></Col>
          <Col xs={12} sm={2}><Input size="small" allowClear placeholder="款式编号" value={pSearch.style} onChange={e => setPSearch(p => ({ ...p, style: e.target.value }))} /></Col>
          <Col xs={12} sm={2}><Input size="small" allowClear placeholder="商品编码" value={pSearch.code} onChange={e => setPSearch(p => ({ ...p, code: e.target.value }))} /></Col>
          <Col xs={12} sm={2}>
            <Select size="small" style={{ width: '100%' }} allowClear showSearch placeholder="供应商"
              value={pSearch.supplier || undefined} options={supplierSearchOptions}
              onChange={v => setPSearch(p => ({ ...p, supplier: v || '' }))}
              filterOption={(input, opt) => String(opt?.label || '').includes(input)} />
          </Col>
          <Col xs={12} sm={3}><NumberRangeInput label="数量" value={pSearch.qty} onChange={v => setPSearch(p => ({ ...p, qty: v }))} onPressEnter={() => { reloadAfterPull(reload); setPSearchApplied({ ...pSearch }); }} /></Col>
          <Col xs={12} sm={3}><NumberRangeInput label="金额" value={pSearch.amount} onChange={v => setPSearch(p => ({ ...p, amount: v }))} onPressEnter={() => { reloadAfterPull(reload); setPSearchApplied({ ...pSearch }); }} /></Col>
          <Col xs={8} sm={2}>
            <Select size="small" style={{ width: '100%' }} allowClear placeholder="对账结果"
              value={pSearch.recon || undefined}
              options={[{ value: '已对账', label: '对账完成' }, { value: '未对账', label: '未对账' }]}
              onChange={v => setPSearch(p => ({ ...p, recon: v || '' }))} />
          </Col>
          <Col xs={8} sm={2}>
            <Select size="small" style={{ width: '100%' }} allowClear placeholder="账单来源"
              value={pSearch.source || undefined}
              options={[
                { value: '手工新增', label: '手工新增' },
                { value: '订单发货', label: '订单发货' },
                { value: '退货登记', label: '退货登记' },
                { value: BILL_SOURCE_BY_SUPPLIER, label: BILL_SOURCE_BY_SUPPLIER },
              ]}
              onChange={v => setPSearch(p => ({ ...p, source: v || '' }))} />
          </Col>
          <Col xs={8} sm={3}>
            <Space size={4}>
              <Button size="small" type="primary" icon={<SearchOutlined />} onClick={() => { reloadAfterPull(reload); setPSearchApplied({ ...pSearch }); }}>查询</Button>
              <Button size="small" icon={<ReloadOutlined />} onClick={() => {
                setPSearch({ ...emptyPSearch });
                setPSearchApplied({ ...emptyPSearch });
                applyBillRangeQuick('thisMonth');
              }}>重置</Button>
            </Space>
          </Col>
        </Row>
        {/* 统计时间范围：与供应商平台“账单明细”一致，筛选列表及下方采购金额合计 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 10 }}>
          <span style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}>统计时间范围：</span>
          {([
            ['thisMonth', '本月'],
            ['lastMonth', '上月'],
            ['halfYear', '最近半年'],
            ['year', '最近一年'],
          ] as const).map(([key, label]) => (
            <Button
              key={key}
              size="small"
              type={billRangeQuick === key ? 'primary' : 'default'}
              onClick={() => applyBillRangeQuick(key)}
            >
              {label}
            </Button>
          ))}
          <RangePicker
            size="small"
            style={{ width: 240 }}
            allowClear={false}
            format="YYYY-MM-DD"
            value={[dayjs(billRange[0]), dayjs(billRange[1])]}
            onChange={value => {
              if (value && value[0] && value[1]) {
                setBillRangeQuick('custom');
                setBillRange([
                  value[0].format('YYYY-MM-DD'),
                  value[1].format('YYYY-MM-DD'),
                ]);
              }
            }}
          />
          {billRangeQuick === 'custom' && <Tag color="blue">自定义区间</Tag>}
          <Text type="secondary" style={{ fontSize: 12 }}>
            按采购账单日期筛选，起止日期均包含
          </Text>
        </div>
        {/* 批量发起对账（靠左对齐）+ 新建单据/显示字段 */}
        <div style={{ padding: '10px 0 12px', display: 'flex', justifyContent: 'flex-start', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <Button type="primary" icon={<SwapOutlined />} style={{ color: '#fff' }} disabled={selectedRowKeys.length === 0}
            onClick={() => initiateReconForBills(bills.filter(b => selectedRowKeys.includes(b.key)))}>
            批量发起对账{selectedRowKeys.length > 0 ? ` (${selectedRowKeys.length})` : ''}
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => { resetCreate(); setCreateVisible(true); }}>新建单据</Button>
            <Button icon={<RollbackOutlined />} style={{ color: '#cf1322', borderColor: '#cf1322' }} onClick={() => setReturnVisible(true)}>退货登记</Button>
          <Button icon={<SettingOutlined />} onClick={() => setBillFieldConfigVisible(true)}>显示字段</Button>
          <Dropdown trigger={['click']} menu={{
            items: [
              { key: 'product', label: '按商品编码导出', icon: <FileExcelOutlined /> },
              { key: 'style', label: '按款式编码导出（汇总）', icon: <FileExcelOutlined /> },
            ],
            onClick: ({ key }) => handleBillExport(key as 'product' | 'style'),
          }}>
            <Button icon={<DownloadOutlined />}>导出</Button>
          </Dropdown>
          <Button icon={<SettingOutlined />} onClick={() => setBillExportFieldVisible(true)}>导出字段</Button>
          {acctMode && (
            <Button icon={<SettingOutlined />} onClick={() => { setAcctSubjectDraft(acctDebitSubject); setAcctSubjectOptions(loadSubjectOptions(getDataOwner())); setAcctSubjectModalVisible(true); }}>
              设置借方科目
            </Button>
          )}
          {acctMode && <Text style={{ fontSize: 12, color: '#8c8c8c' }}>当前借方科目：<Text strong style={{ color: PRIMARY }}>{acctDebitSubject}</Text></Text>}
        </div>
        <div style={{ marginBottom: 10, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 14px' }}>
          <span>
            筛选结果采购金额总和：
            <Text strong style={{ color: '#cf1322' }}>¥{formatBillDecimal(filteredPurchaseTotals.totalAmount)}</Text>
          </span>
          <span>有效单据 {filteredPurchaseTotals.count} 张</span>
          <span>采购数量 {filteredPurchaseTotals.totalQty}</span>
          {filteredPurchaseTotals.voidedCount > 0 && (
            <span>作废 {filteredPurchaseTotals.voidedCount} 张（未计入）</span>
          )}
          <span style={{ width: 1, height: 14, background: '#d9d9d9' }} />
          <span>
            服务端采购账单总额：
            <Text strong style={{ color: '#8c8c8c' }}>¥{formatBillDecimal(serverPurchaseTotals.totalAmount)}</Text>
          </span>
          <span>有效单据 {serverPurchaseTotals.count} 张</span>
          <span>采购数量 {serverPurchaseTotals.totalQty}</span>
          {serverPurchaseTotals.voidedCount > 0 && (
            <span>作废 {serverPurchaseTotals.voidedCount} 张（未计入）</span>
          )}
        </div>
        {acctMode && (
          <Alert type="info" showIcon style={{ marginBottom: 12 }}
            message="会计账薄已开启：采购账单对账结果变更为“对账完成 / 按供方入账”时，自动在会计分录中生成两条对应分录"
            description={<>处理逻辑：对账结果变更为上述终态时，自动新增 2 条会计分录（借：<Text strong>{acctDebitSubject}</Text>，贷：<Text strong>应付账款</Text>），金额=采购金额，摘要写明供应商名称与出库单号；对账结果变更为其他状态（如未对账/已发起对账）时，自动删除该账单已生成的分录。借方科目可通过"设置借方科目"按键修改（默认原材料）。</>}
          />
        )}
        <Table bordered columns={columns} dataSource={filteredBills} rowKey="key" scroll={{ x: 1400 }} size="middle"
          rowSelection={{ selectedRowKeys, onChange: keys => setSelectedRowKeys(keys) }}
          pagination={{ pageSize: billPageSize, showSizeChanger: true, pageSizeOptions: ['10', '20', '50', '100'], showTotal: t => `共 ${t} 条`, onChange: (_page, size) => { if (size && size !== billPageSize) { setBillPageSize(size); try { localStorage.setItem(`purchaserBillPageSize_${getDataOwner()}`, String(size)); } catch { /* ignore */ } } } }} locale={{ emptyText: '暂无采购账单，点击“新建单据”录入' }} />
      </Card>

      {/* 页面底部：账单来源与账单对账等功能说明 */}
      <div style={{ marginTop: 12, padding: '10px 14px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.9 }}>
        <div style={{ fontWeight: 600, color: '#1a2b45', marginBottom: 4 }}>账单来源与对账功能说明</div>
        <div>1、账单来源：<Tag color="green" style={{ marginRight: 4 }}>手工新增</Tag>本页「新建单据」由采购商手工录入的账单；<Tag color="red" style={{ marginRight: 4 }}>退货登记</Tag>采购商退货登记生成的负数账单。<Tag color="blue" style={{ marginRight: 4 }}>订单发货</Tag>仅用于标识历史版本自动生成的旧账单；新版已关闭供应商发货自动写入，采购商的采购账单只能由采购商自己新增。<Tag color="purple" style={{ marginRight: 4 }}>按供方入账</Tag>对账时按供应商账单明细确认入账的采购账单。</div>
        <div>2、账单对账：操作列默认只显示「查看」和「确认」，其余操作（发起对账 / 撤回确认 / 撤回对账 / 编辑 / 作废）按状态收进「更多」。勾选账单后点击「发起对账 / 批量发起对账」，账单发送至供应商平台对账管理，按出库单号自动匹配核对；发起后对账结果显示蓝色「已发起对账」标签，对账完成前可「撤回对账」；已对账完成/按供方入账、已确认无误或供应商已发起对账的账单不可重复发起。</div>
        <div>3、结果状态与联动：对账结果状态为 未对账、已发起对账、确认无误、对账完成、按供方入账、不相符，可用搜索栏「对账结果」筛选；「确认无误」是采购商单方核对（同时锁定该对账单，供应商侧不能再单方撤回），需先「撤回确认」才能编辑或再次发起，本身不生成会计分录；会计账薄开启时，对账结果变更为 对账完成/按供方入账 等终态自动生成 2 条会计分录，变更回其他状态时自动删除。未对账时可编辑数量和单价，进入对账终态后锁定；操作列「更多 → 操作日志」可查看创建、修改前后值、对账、撤回、作废及系统操作全过程。</div>
        <div>4、退货登记：点击「退货登记」生成负数退货账单（账单来源=<Tag color="red" style={{ marginRight: 4 }}>退货登记</Tag>，单号 RT- 前缀），自动镜像同步至供应商平台账单明细；库存联动：本侧退货出库、供应商侧退货仓入库；退货账单与正常账单走相同对账流程，对账完成后会计分录按负数冲抵。</div>
      </div>

      {/* 新建单据弹窗 */}
      <Modal title={<span style={{ color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />新建采购账单</span>}
        open={createVisible} onCancel={() => setCreateVisible(false)} onOk={handleSave}
        okText="保存单据" cancelText="取消" width={860} destroyOnClose>
        <Row gutter={16} style={{ marginBottom: 12 }}>
          <Col span={7}>
            <Text style={{ fontSize: 12 }}>出库单号 <span style={{ color: '#ff4d4f' }}>*</span></Text>
            <AutoComplete
              value={outboundNo}
              onChange={v => handleOutboundChange(v)}
              placeholder="如 100-20260105126（点击可选供应商对账单）"
              onFocus={() => loadCreateReconOptions()}
              onDropdownVisibleChange={open => { if (open) loadCreateReconOptions(); }}
              options={createReconOptions}
              filterOption={(input, option) => String((option as any)?.value || '').toLowerCase().includes(input.trim().toLowerCase())}
              onSelect={(v: string) => {
                handleOutboundChange(v);
                const recs = loadCreateReconOptions();
                const rec = recs.find((r: any) => r.docNo === v);
                if (!rec) return;
                const rows: BillItem[] = (rec.details || []).map((d: any) => ({
                  styleCode: d.styleCode || String(d.itemNo || '').split('-')[0],
                  productCode: d.itemNo || '',
                  color: '', spec: '',
                  quantity: Number(d.ourQty) || 0,
                  unitPrice: Number(d.ourPrice) || 0,
                  amount: calculateBillLineAmount(d.ourQty, d.ourPrice),
                }));
                if (rows.length > 0) {
                  setItems(rows.length >= 5 ? rows : [...rows, ...emptyRows().slice(rows.length)]);
                  setCheckedRows(new Set(rows.map((_, i) => i)));
                }
                if (rec.supplierName) setSupplier(rec.supplierName);
                message.success(`已填充供应商对账单「${v}」的 ${rows.length} 条明细`);
              }}
              style={{ width: '100%' }}
            />
          </Col>
          <Col span={5}>
            <Text style={{ fontSize: 12 }}>单号前缀</Text>
            <Input value={prefix} readOnly style={{ background: '#fafafa' }} placeholder="自动识别" />
          </Col>
          <Col span={6}>
            <Text style={{ fontSize: 12 }}>供应商 <span style={{ color: '#ff4d4f' }}>*</span></Text>
            <Input value={supplier} readOnly placeholder="点击选择供应商" onClick={() => { setSupplierPickTarget('create'); setSupplierPickSearch(''); setSupplierPickVisible(true); }}
              suffix={<TeamOutlined style={{ color: PRIMARY }} />} style={{ cursor: 'pointer' }} />
          </Col>
          <Col span={6}>
            <Text style={{ fontSize: 12 }}>日期</Text>
            <DatePicker value={billDate} onChange={d => setBillDate(d || dayjs())} style={{ width: '100%' }} />
          </Col>
        </Row>

        <div style={{ marginTop: 12 }}>
          <Table size="small" rowKey={(_, i) => String(i)} pagination={false}
            dataSource={items}
            columns={[
              { title: <Checkbox checked={items.length > 0 && checkedRows.size === items.length} indeterminate={checkedRows.size > 0 && checkedRows.size < items.length} onChange={e => { if (e.target.checked) setCheckedRows(new Set(items.map((_, i) => i))); else setCheckedRows(new Set()); }} />, key: 'ck', width: 36, align: 'center' as const, render: (_: any, __: any, i: number) => <Checkbox checked={checkedRows.has(i)} onChange={e => { const s = new Set(checkedRows); if (e.target.checked) s.add(i); else s.delete(i); setCheckedRows(s); }} /> },
              billDisplay.showStyleCode && { title: '款式编号', key: 's', width: 110, render: (_: any, __: any, i: number) => <Input size="small" value={items[i].styleCode} onChange={e => updateItem(i, { styleCode: e.target.value })} /> },
              billDisplay.showProductCode && { title: '商品编码', key: 'p', width: 140, render: (_: any, __: any, i: number) => {
                const code0 = String(items[i].productCode || '').trim();
                const missing0 = !!code0 && !ownMasterMap.has(code0);
                return (
                  <Space size={2} style={{ display: 'flex' }}>
                    <Input size="small" value={items[i].productCode} onChange={e => updateItem(i, { productCode: e.target.value })} style={highlightCodes.has(items[i].productCode) ? { color: '#f5222d', fontWeight: 600 } : undefined} />
                    {missing0 && (
                      <Tooltip title="该商品编码不在商品列表中：请选择产品种类，保存单据时自动新增到对应列表">
                        <Text style={{ color: '#ff4d4f', fontWeight: 700, cursor: 'help' }}>缺</Text>
                      </Tooltip>
                    )}
                  </Space>
                );
              } },
              billDisplay.showProductType && { title: '产品种类', key: 'pt', width: 90, render: (_: any, __: any, i: number) => {
                const code1 = String(items[i].productCode || '').trim();
                const missing1 = !!code1 && !ownMasterMap.has(code1);
                // 「缺」行产品种类必填：下拉选择成品/半成品/原材料，保存时按它分流自动新增
                if (missing1) {
                  return (
                    <Select size="small" style={{ width: '100%' }} placeholder="必选"
                      status={String(items[i].productType || '').trim() ? undefined : 'error'}
                      value={items[i].productType || undefined}
                      options={[{ value: '成品' }, { value: '半成品' }, { value: '原材料' }]}
                      onChange={v => updateItem(i, { productType: v })} />
                  );
                }
                return <Input size="small" value={items[i].productType || ''} onChange={e => updateItem(i, { productType: e.target.value })} />;
              } },
              billDisplay.showUnit && { title: '单位', key: 'un', width: 70, render: (_: any, __: any, i: number) => <Input size="small" placeholder="单位" value={items[i].unit || productUnitMap.get((items[i].productCode || '').trim()) || ''} onChange={e => updateItem(i, { unit: e.target.value })} /> },
              billDisplay.showColor && { title: '颜色', key: 'c', width: 80, render: (_: any, __: any, i: number) => <Input size="small" value={items[i].color} onChange={e => updateItem(i, { color: e.target.value })} /> },
              billDisplay.showSpec && { title: '规格', key: 'sp', width: 90, render: (_: any, __: any, i: number) => <Input size="small" value={items[i].spec} onChange={e => updateItem(i, { spec: e.target.value })} /> },
              billDisplay.showQty && { title: '数量', key: 'q', width: 80, render: (_: any, __: any, i: number) => <InputNumber size="small" controls={false} min={0} value={items[i].quantity} onChange={v => updateItem(i, { quantity: Number(v) || 0 })} style={{ width: '100%' }} /> },
              billDisplay.showPrice && { title: '单价', key: 'u', width: 100, render: (_: any, __: any, i: number) => <InputNumber<string | number> size="small" controls={false} min={0} precision={4} formatter={formatBillDecimalInput} parser={parseBillDecimalInput} value={items[i].unitPrice} onChange={v => updateItem(i, { unitPrice: v == null ? 0 : normalizeBillUnitPrice(v) })} style={{ width: '100%' }} /> },
              billDisplay.showAmount && { title: '金额', key: 'a', width: 100, render: (_: any, __: any, i: number) => <Text style={{ color: '#f5222d' }}>{formatBillDecimal(items[i].amount)}</Text> },
              { title: '', key: 'op', width: 40, render: (_: any, __: any, i: number) => <Button type="text" size="small" danger icon={<DeleteOutlined />} onClick={() => { setItems(prev => prev.length > 1 ? prev.filter((_, x) => x !== i) : prev); setCheckedRows(prev => { const s = new Set<number>(); prev.forEach(v => { if (v < i) s.add(v); else if (v > i) s.add(v - 1); }); return s; }); }} /> },
            ].filter(Boolean) as any}
          />
          {/* 批量填充 */}
          <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Text style={{ fontSize: 12, color: '#888' }}>勾选 {checkedRows.size} 行</Text>
            <Space size={4}>
              <Text style={{ fontSize: 12 }}>批量数量</Text>
              <InputNumber size="small" controls={false} min={0} placeholder="数量" value={batchQty ?? undefined} onChange={v => setBatchQty(v != null ? Number(v) : null)} style={{ width: 80 }} />
            </Space>
            <Space size={4}>
              <Text style={{ fontSize: 12 }}>批量单价</Text>
              <InputNumber<string | number> size="small" controls={false} min={0} precision={4} formatter={formatBillDecimalInput} parser={parseBillDecimalInput} placeholder="单价" value={batchPrice ?? undefined} onChange={v => setBatchPrice(v != null ? normalizeBillUnitPrice(v) : null)} style={{ width: 100 }} />
            </Space>
            <Button size="small" type="primary" disabled={checkedRows.size === 0 || (batchQty == null && batchPrice == null)} style={{ color: '#fff' }} onClick={() => {
              setItems(prev => prev.map((it, idx) => {
                if (!checkedRows.has(idx)) return it;
                const q = batchQty != null ? batchQty : it.quantity;
                const p = batchPrice != null ? batchPrice : it.unitPrice;
                const unitPrice = normalizeBillUnitPrice(p);
                return { ...it, quantity: q, unitPrice, amount: calculateBillLineAmount(q, unitPrice) };
              }));
              setBatchQty(null); setBatchPrice(null);
              message.success(`已填充 ${checkedRows.size} 行`);
            }}>填充</Button>
          </div>
          <Space style={{ marginTop: 8, flexWrap: 'wrap' }}>
            <Button size="small" icon={<PlusOutlined />} onClick={() => setItems(prev => [...prev, { styleCode: '', productCode: '', color: '', spec: '', quantity: 0, unitPrice: 0, amount: 0, productType: '' }])}>添加明细行</Button>
            <Button size="small" icon={<ShopOutlined />} onClick={() => { setAddProductTarget('create'); setAddProductTab('own'); handleApReset(); setAddProductVisible(true); }}>添加商品</Button>
            <Button size="small" icon={<SwapOutlined />} onClick={() => {
              const merged = mergeDuplicateItems(items.filter(hasData));
              if (merged.length < items.filter(hasData).length) {
                setItems([...merged, ...emptyRows().slice(0, Math.max(0, 5 - merged.length))]);
                setCheckedRows(new Set());
                message.success(`已汇总，合并重复商品编码，当前 ${merged.length} 行`);
              } else {
                message.info('没有重复的商品编码需要汇总');
              }
            }}>汇总</Button>
            <Button size="small" icon={<FileTextOutlined />} onClick={() => setQtyTemplateVisible(true)}>数量模版</Button>
            {renderInlineTemplates()}
            <a onClick={() => setBillDisplayVisible(true)} style={{ color: PRIMARY, fontSize: 12, fontWeight: 600, cursor: 'pointer', border: `1px solid ${PRIMARY}`, borderRadius: 3, padding: '0 3px', lineHeight: '18px', display: 'inline-flex', alignItems: 'center' }}>显</a>
          </Space>
        </div>

        {/* 图片上传 + 录入员 + 总数量 + 总金额 */}
        <div style={{ marginTop: 12, borderTop: '1px solid #f0f0f0', paddingTop: 12, display: 'flex', alignItems: 'center', gap: 16 }}>
          {/* 图片上传 - 左侧 */}
          <div
            onClick={() => openImageModal('create')}
            onPaste={(e) => { const cd = (e as any).clipboardData as DataTransfer | undefined; const arr = Array.from(cd?.items || []); for (const it of arr) if (it.type.startsWith('image/')) { const b = it.getAsFile(); if (b) { handleImageFile(b); break; } } }}
            tabIndex={0}
            style={{ width: 84, height: 84, minWidth: 84, border: '2px dashed #d9d9d9', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', overflow: 'hidden', background: '#fafafa' }}>
            {billImage ? (
              <img src={absoluteImageUrl(billImage)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            ) : (
              <div style={{ textAlign: 'center', color: '#999', fontSize: 12 }}>
                <PlusOutlined style={{ fontSize: 18, display: 'block', marginBottom: 2 }} />点击/粘贴
              </div>
            )}
          </div>
          {/* 录入员 */}
          <div><Text type="secondary">录入员：</Text><Text strong>{getRecorderName()}</Text></div>
          {/* 弹簧：将总数量/总金额推到右侧对齐表格列 */}
          <div style={{ flex: 1 }} />
          {/* 总数量 + 总金额 靠右对齐 */}
          <div style={{ display: 'flex', gap: 40, alignItems: 'center' }}>
            <div><Text type="secondary">总数量：</Text><Text strong style={{ color: PRIMARY }}>{totalQty}</Text></div>
            <div><Text type="secondary">总金额：</Text><Text strong style={{ color: '#f5222d' }}>¥{formatBillDecimal(totalAmount)}</Text></div>
          </div>
        </div>
      </Modal>

      {/* 供应商选择弹窗：从新建/编辑账单弹窗内打开，必须压在父弹窗之上（父弹窗为默认 1000） */}
      <Modal title="选择供应商" open={supplierPickVisible} onCancel={() => setSupplierPickVisible(false)} footer={null} width={420} zIndex={1200}>
        <Input.Search placeholder="搜索供应商名称/前缀" allowClear value={supplierPickSearch}
          onChange={(e) => setSupplierPickSearch(e.target.value)} style={{ marginBottom: 12 }} />
        {(() => {
          const kw = supplierPickSearch.trim().toLowerCase();
          const opts = kw ? supplierOptions.filter(o => o.name.toLowerCase().includes(kw) || String(o.prefix || '').toLowerCase().includes(kw)) : supplierOptions;
          if (opts.length === 0) {
            return <Empty description={supplierOptions.length === 0 ? '暂无可选供应商，请先在「供应商 - 供应商列表」添加或建立合作' : '无匹配供应商'} />;
          }
          return (
            <div style={{ maxHeight: 360, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {opts.map(o => (
                <Button key={`${o.username || o.no || o.code || o.name}|${o.prefix}`} block onClick={() => {
                  if (supplierPickTarget === 'create') { setSupplier(o.name); setSupCred({ username: o.username, no: o.no, code: o.code }); }
                  else { setESupplier(o.name); setESupCred({ username: o.username, no: o.no, code: o.code }); }
                  setSupplierPickVisible(false);
                }}
                  style={{ justifyContent: 'flex-start', textAlign: 'left' }}>
                  {o.name}
                  {o.prefix ? <Tag color="green" style={{ marginLeft: 8 }}>{o.prefix}</Tag> : null}
                  {/* 同名两家公司靠公司编号区分，否则用户无法判断选的是哪一家 */}
                  {o.no ? <Tag style={{ marginLeft: 4 }}>{o.no}</Tag> : null}
                  {/* 未建立合作的供应商没有公司编号，展示供应商编码供区分 */}
                  {!o.no && o.code ? <Tag color="geekblue" style={{ marginLeft: 4 }}>{o.code}</Tag> : null}
                  {SUP_STATUS_TAG[o.status] ? <Tag color={SUP_STATUS_TAG[o.status].color} style={{ marginLeft: 4 }}>{SUP_STATUS_TAG[o.status].text}</Tag> : null}
                </Button>
              ))}
            </div>
          );
        })()}
      </Modal>

      {/* 图片上传弹窗（单张，参考批量修改图片组件 + 拍照） */}
      <Modal title={<span style={{ color: PRIMARY }}><PictureOutlined style={{ marginRight: 8 }} />图片上传</span>}
        open={imageUpVisible} onCancel={() => setImageUpVisible(false)} width={480} destroyOnClose
        footer={[
          <Button key="camera" icon={<CameraOutlined />} onClick={openCamera}>拍照</Button>,
          <Button key="cancel" onClick={() => setImageUpVisible(false)}>取消</Button>,
          <Button key="ok" type="primary" onClick={() => setImageUpVisible(false)}>完成</Button>,
        ]}>
        <div style={{ textAlign: 'center', padding: '12px 0' }}>
          {currentImage && (
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
              <div style={{ position: 'relative', width: 72, height: 72 }}>
                <img src={absoluteImageUrl(currentImage)} alt="" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 6, border: '1px solid #eee', display: 'block' }} />
                <Button size="small" type="text" danger icon={<DeleteOutlined />}
                  style={{ position: 'absolute', top: -10, right: -10, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.25)', width: 22, height: 22, padding: 0 }}
                  onClick={() => setCurrentImage('')} />
              </div>
            </div>
          )}
          <Upload.Dragger accept="image/*" maxCount={1} showUploadList={false}
            beforeUpload={(file) => { handleImageFile(file); return false; }}
            style={{ padding: '20px 0' }}>
            <p style={{ fontSize: 48, color: PRIMARY, marginBottom: 8 }}><CameraOutlined /></p>
            <p style={{ fontSize: 14, color: '#1a2b45' }}>点击或拖拽图片到此区域</p>
            <p style={{ fontSize: 12, color: '#999' }}>支持 JPG、PNG、GIF 格式，最大 2MB</p>
            <p style={{ fontSize: 12, color: PRIMARY, marginTop: 8 }}><CopyOutlined style={{ marginRight: 4 }} />也可以直接 Ctrl+V 粘贴剪贴板图片</p>
          </Upload.Dragger>
          <div style={{ marginTop: 8, fontSize: 12, color: '#999' }}>仅可上传一张图片，重复上传将覆盖。</div>
        </div>
      </Modal>

      {/* 摄像头拍照弹窗 */}
      <Modal title={<span style={{ color: PRIMARY }}><CameraOutlined style={{ marginRight: 8 }} />摄像头拍照</span>}
        open={cameraVisible} onCancel={closeCamera} width={480} destroyOnClose
        footer={[
          <Button key="cancel" onClick={closeCamera}>取消</Button>,
          <Button key="shot" type="primary" icon={<CameraOutlined />} onClick={capturePhoto}>拍照</Button>,
        ]}>
        <div style={{ textAlign: 'center' }}>
          <video ref={videoRef} autoPlay playsInline style={{ width: '100%', maxWidth: 432, borderRadius: 8, background: '#000' }} />
        </div>
      </Modal>

      {/* 编辑采购账单弹窗 */}
      <Modal title={<span style={{ color: PRIMARY }}><EditOutlined style={{ marginRight: 8 }} />编辑采购账单</span>}
        open={editVisible} onCancel={() => {
          setEditVisible(false); setEditingReturnBill(false);
          setECheckedRows(new Set()); setEBatchQty(null); setEBatchPrice(null);
        }} onOk={handleEditSave}
        okText="保存修改" cancelText="取消" width={900} destroyOnClose>
        <Row gutter={16} style={{ marginBottom: 12 }}>
          <Col span={7}><Text style={{ fontSize: 12 }}>出库单号</Text><Input value={eOutboundNo} onChange={e => handleEditOutboundChange(e.target.value)} /></Col>
          <Col span={5}><Text style={{ fontSize: 12 }}>单号前缀</Text><Input value={ePrefix} readOnly style={{ background: '#fafafa' }} /></Col>
          <Col span={6}><Text style={{ fontSize: 12 }}>供应商</Text><Input value={eSupplier} readOnly onClick={() => { setSupplierPickTarget('edit'); setSupplierPickSearch(''); setSupplierPickVisible(true); }} suffix={<TeamOutlined style={{ color: PRIMARY }} />} style={{ cursor: 'pointer' }} /></Col>
          <Col span={6}><Text style={{ fontSize: 12 }}>日期</Text><DatePicker value={eDate} onChange={d => setEDate(d || dayjs())} style={{ width: '100%' }} /></Col>
        </Row>

        <div style={{ marginTop: 12 }}>
          <Table size="small" rowKey={(_, i) => String(i)} pagination={false} dataSource={eItems}
            columns={[
              { title: <Checkbox checked={eItems.length > 0 && eCheckedRows.size === eItems.length} indeterminate={eCheckedRows.size > 0 && eCheckedRows.size < eItems.length} onChange={e => { if (e.target.checked) setECheckedRows(new Set(eItems.map((_, i) => i))); else setECheckedRows(new Set()); }} />, key: 'ck', width: 36, align: 'center' as const, render: (_: any, __: any, i: number) => <Checkbox checked={eCheckedRows.has(i)} onChange={e => { const s = new Set(eCheckedRows); if (e.target.checked) s.add(i); else s.delete(i); setECheckedRows(s); }} /> },
              billDisplay.showStyleCode && { title: '款式编号', key: 's', width: 110, render: (_: any, __: any, i: number) => <Input size="small" value={eItems[i].styleCode} onChange={e => updateEditItem(i, { styleCode: e.target.value })} /> },
              billDisplay.showProductCode && { title: '商品编码', key: 'p', width: 120, render: (_: any, __: any, i: number) => <Input size="small" value={eItems[i].productCode} onChange={e => updateEditItem(i, { productCode: e.target.value })} style={highlightCodes.has(eItems[i].productCode) ? { color: '#f5222d', fontWeight: 600 } : undefined} /> },
              billDisplay.showProductType && { title: '产品种类', key: 'pt', width: 80, render: (_: any, __: any, i: number) => <Input size="small" value={eItems[i].productType || ''} onChange={e => updateEditItem(i, { productType: e.target.value })} /> },
              billDisplay.showUnit && { title: '单位', key: 'un', width: 70, render: (_: any, __: any, i: number) => <Input size="small" placeholder="单位" value={eItems[i].unit || productUnitMap.get((eItems[i].productCode || '').trim()) || ''} onChange={e => updateEditItem(i, { unit: e.target.value })} /> },
              billDisplay.showColor && { title: '颜色', key: 'c', width: 80, render: (_: any, __: any, i: number) => <Input size="small" value={eItems[i].color} onChange={e => updateEditItem(i, { color: e.target.value })} /> },
              billDisplay.showSpec && { title: '规格', key: 'sp', width: 90, render: (_: any, __: any, i: number) => <Input size="small" value={eItems[i].spec} onChange={e => updateEditItem(i, { spec: e.target.value })} /> },
              billDisplay.showQty && { title: '数量', key: 'q', width: 80, render: (_: any, __: any, i: number) => <InputNumber size="small" controls={false} min={editingReturnBill ? undefined : 0} value={eItems[i].quantity} onChange={v => updateEditItem(i, { quantity: normalizeEditableBillQuantity(v, editingReturnBill) })} style={{ width: '100%' }} /> },
              billDisplay.showPrice && { title: '单价', key: 'u', width: 100, render: (_: any, __: any, i: number) => <InputNumber<string | number> size="small" controls={false} min={0} precision={4} formatter={formatBillDecimalInput} parser={parseBillDecimalInput} value={eItems[i].unitPrice} onChange={v => updateEditItem(i, { unitPrice: v == null ? 0 : normalizeBillUnitPrice(v) })} style={{ width: '100%' }} /> },
              billDisplay.showAmount && { title: '金额', key: 'a', width: 100, render: (_: any, __: any, i: number) => <Text style={{ color: '#f5222d' }}>{formatBillDecimal(eItems[i].amount)}</Text> },
              { title: '', key: 'op', width: 40, render: (_: any, __: any, i: number) => <Button type="text" size="small" danger icon={<DeleteOutlined />} onClick={() => { setEItems(prev => prev.length > 1 ? prev.filter((_, x) => x !== i) : prev); setECheckedRows(prev => { const s = new Set<number>(); prev.forEach(v => { if (v < i) s.add(v); else if (v > i) s.add(v - 1); }); return s; }); }} /> },
            ].filter(Boolean) as any} />
          {/* 批量填充 */}
          <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Text style={{ fontSize: 12, color: '#888' }}>勾选 {eCheckedRows.size} 行</Text>
            <Space size={4}>
              <Text style={{ fontSize: 12 }}>批量数量</Text>
              <InputNumber size="small" controls={false} min={editingReturnBill ? undefined : 0} placeholder="数量" value={eBatchQty ?? undefined} onChange={v => setEBatchQty(v != null ? normalizeEditableBillQuantity(v, editingReturnBill) : null)} style={{ width: 80 }} />
            </Space>
            <Space size={4}>
              <Text style={{ fontSize: 12 }}>批量单价</Text>
              <InputNumber<string | number> size="small" controls={false} min={0} precision={4} formatter={formatBillDecimalInput} parser={parseBillDecimalInput} placeholder="单价" value={eBatchPrice ?? undefined} onChange={v => setEBatchPrice(v != null ? normalizeBillUnitPrice(v) : null)} style={{ width: 100 }} />
            </Space>
            <Button size="small" type="primary" disabled={eCheckedRows.size === 0 || (eBatchQty == null && eBatchPrice == null)} style={{ color: '#fff' }} onClick={() => {
              setEItems(prev => prev.map((it, idx) => {
                if (!eCheckedRows.has(idx)) return it;
                const q = eBatchQty != null ? normalizeEditableBillQuantity(eBatchQty, editingReturnBill) : it.quantity;
                const p = eBatchPrice != null ? eBatchPrice : it.unitPrice;
                const unitPrice = normalizeBillUnitPrice(p);
                return { ...it, quantity: q, unitPrice, amount: calculateBillLineAmount(q, unitPrice) };
              }));
              setEBatchQty(null); setEBatchPrice(null);
              message.success(`已填充 ${eCheckedRows.size} 行`);
            }}>填充</Button>
          </div>
          <Space style={{ marginTop: 8, flexWrap: 'wrap' }}>
            <Button size="small" icon={<PlusOutlined />} onClick={() => setEItems(prev => [...prev, { styleCode: '', productCode: '', color: '', spec: '', quantity: 0, unitPrice: 0, amount: 0, productType: '' }])}>添加明细行</Button>
            <Button size="small" icon={<ShopOutlined />} onClick={() => { setAddProductTarget('edit'); setAddProductTab('own'); handleApReset(); setAddProductVisible(true); }}>添加商品</Button>
            <Button size="small" icon={<SwapOutlined />} onClick={() => {
              const merged = mergeDuplicateItems(eItems.filter(hasData));
              if (merged.length < eItems.filter(hasData).length) {
                setEItems([...merged, ...emptyRows().slice(0, Math.max(0, 5 - merged.length))]);
                setECheckedRows(new Set());
                message.success(`已汇总，合并重复商品编码，当前 ${merged.length} 行`);
              } else {
                message.info('没有重复的商品编码需要汇总');
              }
            }}>汇总</Button>
            <Button size="small" icon={<FileTextOutlined />} onClick={() => setQtyTemplateVisible(true)}>数量模版</Button>
            {renderInlineTemplates()}
          </Space>
        </div>
        {/* 图片上传 - 移到货品明细下方 */}
        <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'flex-end' }}>
          <Button icon={<PictureOutlined />} onClick={() => openImageModal('edit')}>图片上传{editImage ? '（1）' : ''}</Button>
          {editImage && <img src={absoluteImageUrl(editImage)} alt="" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 4, border: '1px solid #eee' }} />}
        </div>
        <Row gutter={16} style={{ marginTop: 16, borderTop: '1px solid #f0f0f0', paddingTop: 12 }}>
          <Col span={8}><Text type="secondary">录入员：</Text><Text strong>{(bills.find(b => b.key === editKey)?.recorder) || getRecorderName()}</Text></Col>
          <Col span={8}><Text type="secondary">总数量：</Text><Text strong style={{ color: PRIMARY }}>{eTotalQty}</Text></Col>
          <Col span={8}><Text type="secondary">总金额：</Text><Text strong style={{ color: '#f5222d' }}>¥{formatBillDecimal(eTotalAmount)}</Text></Col>
        </Row>
      </Modal>

      {/* 采购账单详情弹窗 */}
      <Modal title={<span style={{ color: PRIMARY }}><EyeOutlined style={{ marginRight: 8 }} />采购账单详情{detailBill ? ` - ${detailBill.outboundNo}` : ''}</span>}
        open={detailVisible} onCancel={() => setDetailVisible(false)} footer={[<Button key="close" onClick={() => setDetailVisible(false)}>关闭</Button>]} width={1000}>
        {detailBill && (
          <div>
            <Descriptions column={2} bordered size="small" style={{ marginBottom: 12 }}>
              <Descriptions.Item label="出库单号">{detailBill.outboundNo}</Descriptions.Item>
              <Descriptions.Item label="单号前缀">{detailBill.prefix || '-'}</Descriptions.Item>
              <Descriptions.Item label="供应商">{detailBill.supplier || '-'}</Descriptions.Item>
              <Descriptions.Item label="日期">{detailBill.date}</Descriptions.Item>
              <Descriptions.Item label="对账结果">{detailBill.reconcileResult || '-'}</Descriptions.Item>
              <Descriptions.Item label="差异说明">{detailBill.diffNote || '-'}</Descriptions.Item>
              <Descriptions.Item label="供应商对账人">{detailBill.supplierReconciler || '-'}</Descriptions.Item>
              <Descriptions.Item label="采购商对账人">{detailBill.purchaserReconciler || '-'}</Descriptions.Item>
              <Descriptions.Item label="录入员">{detailBill.recorder}</Descriptions.Item>
              <Descriptions.Item label="创建人">{detailBill.creator || detailBill.recorder || '-'}</Descriptions.Item>
              <Descriptions.Item label="创建时间">{detailBill.createdAt}</Descriptions.Item>
              <Descriptions.Item label="总数量">{detailBill.totalQty}</Descriptions.Item>
              <Descriptions.Item label="采购金额"><Text style={{ color: '#f5222d' }}>¥{formatBillDecimal(detailBill.totalAmount)}</Text></Descriptions.Item>
            </Descriptions>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
              <Radio.Group size="small" value={detailItemView} onChange={e => setDetailItemView(e.target.value)} optionType="button" buttonStyle="solid">
                <Radio.Button value="productCode">按商品编码</Radio.Button>
                <Radio.Button value="styleCode">按款式编码</Radio.Button>
              </Radio.Group>
            </div>
            {detailItemView === 'productCode' ? (
              <Table size="small" rowKey={(_, i) => String(i)} pagination={false} bordered dataSource={detailBill.items}
                columns={[
                  { title: <div style={{ textAlign: 'center' }}>款式编号</div>, dataIndex: 'styleCode', key: 's', align: 'center' as const },
                  { title: <div style={{ textAlign: 'center' }}>商品编码</div>, dataIndex: 'productCode', key: 'p', align: 'center' as const },
                  { title: <div style={{ textAlign: 'center' }}>产品种类</div>, dataIndex: 'productType', key: 'pt', align: 'center' as const, render: (v: string) => v ? <Tag color={v === '原材料' ? 'orange' : 'blue'}>{v}</Tag> : '-' },
                  { title: <div style={{ textAlign: 'center' }}>数量</div>, dataIndex: 'quantity', key: 'q', align: 'center' as const },
                  { title: <div style={{ textAlign: 'center' }}>单价</div>, dataIndex: 'unitPrice', key: 'u', align: 'center' as const, render: (v: any) => formatBillDecimal(v) },
                  { title: <div style={{ textAlign: 'center' }}>金额</div>, dataIndex: 'amount', key: 'a', align: 'center' as const, render: (_: any, it: any) => <Text style={{ color: '#f5222d' }}>{formatBillDecimal(it.amount ?? calculateBillLineAmount(it.quantity, it.unitPrice))}</Text> },
                ] as any} />
            ) : (() => {
              // 按款式编码汇总：数量/金额求和，单价=金额/数量（平均价），并列出该款式包含的商品编码
              const styleOf = (it: any) => String(it?.styleCode || String(it?.productCode || '').split('-')[0] || '未知款式');
              const grouped = new Map<string, { styleCode: string; quantity: number; amount: number; codes: string[] }>();
              (detailBill.items || []).forEach((it: any) => {
                const sc = styleOf(it);
                const qty = Number(it.quantity) || 0;
                const amt = Number(it.amount) || calculateBillLineAmount(qty, it.unitPrice);
                const cur = grouped.get(sc);
                if (cur) {
                  cur.quantity += qty;
                  cur.amount += amt;
                  if (it.productCode && !cur.codes.includes(String(it.productCode))) cur.codes.push(String(it.productCode));
                } else {
                  grouped.set(sc, { styleCode: sc, quantity: qty, amount: amt, codes: it.productCode ? [String(it.productCode)] : [] });
                }
              });
              const styleRows = Array.from(grouped.values()).map((g, i) => ({
                ...g,
                key: `style-${i}`,
                price: g.quantity > 0 ? roundBillDecimal(g.amount / g.quantity) : 0,
              }));
              return (
                <Table size="small" rowKey="key" pagination={false} bordered dataSource={styleRows}
                  columns={[
                    { title: <div style={{ textAlign: 'center' }}>款式编码</div>, dataIndex: 'styleCode', key: 'sc', align: 'center' as const },
                    { title: <div style={{ textAlign: 'center' }}>包含商品</div>, dataIndex: 'codes', key: 'codes', align: 'center' as const, render: (codes: string[]) => (
                      <Tooltip title={codes.join('、')}><Text style={{ fontSize: 12 }}>{codes.length > 2 ? `${codes.slice(0, 2).join('、')}等${codes.length}项` : codes.join('、')}</Text></Tooltip>
                    ) },
                    { title: <div style={{ textAlign: 'center' }}>数量</div>, dataIndex: 'quantity', key: 'q', align: 'center' as const },
                    { title: <div style={{ textAlign: 'center' }}>单价</div>, dataIndex: 'price', key: 'u', align: 'center' as const, render: (v: number) => formatBillDecimal(v) },
                    { title: <div style={{ textAlign: 'center' }}>金额</div>, dataIndex: 'amount', key: 'a', align: 'center' as const, render: (v: number) => <Text style={{ color: '#f5222d' }}>{formatBillDecimal(v)}</Text> },
                  ] as any} />
              );
            })()}
            {/* 对账明细对比：当账单已关联对账记录时显示本方/对方商品数量、单价、金额对比 */}
            {(() => {
              const recon = aliveReconOf(reconRecords, detailBill, bills)[0];
              if (!recon || !Array.isArray(recon.details) || recon.details.length === 0) return null;
              return (
                <div style={{ marginTop: 16 }}>
                  <Text strong style={{ color: PRIMARY, fontSize: 14, marginBottom: 8, display: 'block' }}>对账明细对比</Text>
                  <Table size="small" rowKey={(_, i) => `recon-${i}`} pagination={false} bordered
                    dataSource={recon.details}
                    columns={[
                      { title: <div style={{ textAlign: 'center' }}>商品编码</div>, dataIndex: 'itemNo', key: 'code', align: 'center' as const, width: 120 },
                      { title: <div style={{ textAlign: 'center' }}>款式编码</div>, dataIndex: 'styleCode', key: 'style', align: 'center' as const, width: 80 },
                      { title: <div style={{ textAlign: 'center' }}>本方数量</div>, dataIndex: 'ourQty', key: 'oq', align: 'center' as const, width: 80, render: (v: number, row: any) => <Text style={{ color: v === row.theirQty ? undefined : '#f5222d' }}>{v}</Text> },
                      { title: <div style={{ textAlign: 'center' }}>对方数量</div>, dataIndex: 'theirQty', key: 'tq', align: 'center' as const, width: 80, render: (v: number, row: any) => <Text style={{ color: v === row.ourQty ? undefined : '#f5222d' }}>{v}</Text> },
                      { title: <div style={{ textAlign: 'center' }}>本方单价</div>, dataIndex: 'ourPrice', key: 'op', align: 'center' as const, width: 90, render: (v: number, row: any) => <Text style={{ color: roundBillDecimal(v) === roundBillDecimal(row.theirPrice) ? undefined : '#f5222d' }}>{formatBillDecimal(v)}</Text> },
                      { title: <div style={{ textAlign: 'center' }}>对方单价</div>, dataIndex: 'theirPrice', key: 'tp', align: 'center' as const, width: 90, render: (v: number, row: any) => <Text style={{ color: roundBillDecimal(v) === roundBillDecimal(row.ourPrice) ? undefined : '#f5222d' }}>{formatBillDecimal(v)}</Text> },
                      { title: <div style={{ textAlign: 'center' }}>本方金额</div>, dataIndex: 'ourSubTotal', key: 'os', align: 'center' as const, width: 100, render: (v: number) => <Text style={{ color: '#f5222d' }}>{formatBillDecimal(v)}</Text> },
                      { title: <div style={{ textAlign: 'center' }}>对方金额</div>, dataIndex: 'theirSubTotal', key: 'ts', align: 'center' as const, width: 100, render: (v: number) => <Text style={{ color: '#f5222d' }}>{formatBillDecimal(v)}</Text> },
                      { title: <div style={{ textAlign: 'center' }}>核对结果</div>, key: 'match', align: 'center' as const, width: 80, render: (_: any, row: any) => row.match ? <Tag color="green">一致</Tag> : <Tag color="red">不一致</Tag> },
                    ] as any} />
                </div>
              );
            })()}
            <Row gutter={16} style={{ marginTop: 12 }}>
              <Col span={24}>
                <Text type="secondary">采购商图片（仅自己可见）：</Text>
                {detailBill.purchaserImages?.length ? (
                  <Image.PreviewGroup items={detailBill.purchaserImages.map(absoluteImageUrl)}>
                    {detailBill.purchaserImages.map((s, i) => <Image key={i} src={absoluteImageUrl(s)} width={48} height={48} style={{ objectFit: 'cover', borderRadius: 4, marginRight: 4 }} />)}
                  </Image.PreviewGroup>
                ) : '-'}
              </Col>
            </Row>
            {/* 账单日志 */}
            {(() => {
              const logs = readBillLog(detailBill);
              if (logs.length === 0) return null;
              return (
                <Card size="small" style={{ marginTop: 16 }} title={<Space><ClockCircleOutlined /><span>账单日志</span></Space>}>
                  <div style={{ maxHeight: 240, overflowY: 'auto' }}>
                    {logs.map((log, i) => (
                      <div key={i} style={{ padding: '6px 8px', background: i % 2 === 0 ? '#fafafa' : '#fff', border: '1px solid #f0f0f0', borderRadius: 4, fontSize: 12, marginBottom: 4 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <Text style={{ color: billLogColor(log.action), fontWeight: 600 }}>{log.action}</Text>
                          <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>{resolveOperatorName(log.operator)}</Text>
                        </div>
                        {log.detail && <div style={{ color: '#595959', marginTop: 2, whiteSpace: 'pre-wrap' }}>{log.detail}</div>}
                        <div style={{ color: '#bfbfbf', fontSize: 11, marginTop: 2 }}>{log.time}</div>
                      </div>
                    ))}
                  </div>
                </Card>
              );
            })()}
          </div>
        )}
      </Modal>

      <BillLogModal
        open={billLogVisible}
        record={billLogRecord}
        title="采购账单操作日志"
        onClose={() => setBillLogVisible(false)}
      />

      {/* 采购明细显示控制弹窗 */}
      <Modal title="采购明细显示控制" open={billDisplayVisible}
        onOk={() => { setBillDisplayVisible(false); localStorage.setItem(`billItemDisplay_${username}`, JSON.stringify(billDisplay)); }}
        onCancel={() => setBillDisplayVisible(false)}
        okText="确定" cancelText="取消" width={320}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {[
            { key: 'showStyleCode', label: '款式编号' },
            { key: 'showProductCode', label: '商品编码' },
            { key: 'showProductType', label: '产品种类' },
            { key: 'showUnit', label: '单位' },
            { key: 'showColor', label: '颜色' },
            { key: 'showSpec', label: '规格' },
            { key: 'showQty', label: '数量' },
            { key: 'showPrice', label: '单价' },
            { key: 'showAmount', label: '金额' },
          ].map(item => (
            <Checkbox key={item.key} checked={(billDisplay as any)[item.key]}
              onChange={e => setBillDisplay((prev: any) => ({ ...prev, [item.key]: e.target.checked }))}>
              {item.label}
            </Checkbox>
          ))}
        </div>
      </Modal>

      {/* 快速新增商品（成品/原材料）：嵌套于添加商品弹窗之上，新增后写入对应商品列表并跨端同步 */}
      <Modal title={<span style={{ color: PRIMARY }}><PlusOutlined style={{ marginRight: 8 }} />快速新增{quickAddType}</span>}
        open={quickAddVisible} onCancel={() => setQuickAddVisible(false)} onOk={handleQuickAddOk}
        okText="新增" cancelText="取消" width={520} zIndex={1050} destroyOnClose>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: '#595959', marginBottom: 4 }}>款式编码 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <Input value={qaStyle} onChange={e => setQaStyle(e.target.value)} placeholder="如 018-2" />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#595959', marginBottom: 4 }}>商品编码 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <Input value={qaCode} onChange={e => setQaCode(e.target.value)} placeholder="如 018-2-黑色-36，全站唯一" />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#595959', marginBottom: 4 }}>供应商 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <AutoComplete value={qaSupplier} onChange={v => setQaSupplier(String(v || ''))} options={qaSupplierOptions}
              placeholder="选择或输入供应商名称" filterOption={(input, opt) => String(opt?.value || '').toLowerCase().includes(String(input || '').toLowerCase())} />
          </div>
          <Row gutter={12}>
            <Col span={12}>
              <div style={{ fontSize: 12, color: '#595959', marginBottom: 4 }}>成本价 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <InputNumber style={{ width: '100%' }} min={0} precision={2} value={qaCost} onChange={v => setQaCost(typeof v === 'number' ? v : null)} placeholder="0.00" />
            </Col>
            <Col span={12}>
              <div style={{ fontSize: 12, color: '#595959', marginBottom: 4 }}>单位</div>
              <Input value={qaUnit} onChange={e => setQaUnit(e.target.value)} placeholder="如 双 / 个 / kg" />
            </Col>
          </Row>
        </div>
      </Modal>

      {/* 添加商品弹窗（默认自己的成品，可切换供应商货品） */}
      <Modal title={<span style={{ color: PRIMARY }}><ShopOutlined style={{ marginRight: 8 }} />添加商品</span>}
        open={addProductVisible} onCancel={() => { setAddProductVisible(false); setAddCheckedKeys(new Set()); setAddQtyMap({}); handleSpReset(); }} footer={null} width={960} destroyOnClose
        centered styles={{ body: { height: 'min(640px, calc(100vh - 220px))', overflowY: 'auto', paddingRight: 8 } }}>
        {/* 标签切换：我的成品 / 供应商货品 / 数量模版 */}
        <div style={{ display: 'flex', gap: 4, marginBottom: 12, borderBottom: '1px solid #f0f0f0', paddingBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <Button type={addProductTab === 'own' ? 'primary' : 'default'} ghost={addProductTab === 'own'} onClick={() => { setAddProductTab('own'); setAddCheckedKeys(new Set()); setAddQtyMap({}); }}>
            我的成品
          </Button>
          <Button type={addProductTab === 'raw' ? 'primary' : 'default'} ghost={addProductTab === 'raw'} onClick={() => { setAddProductTab('raw'); setAddCheckedKeys(new Set()); setAddQtyMap({}); }}>
            原材料
          </Button>
          {(addProductTab === 'own' || addProductTab === 'raw') && (
            <Button icon={<PlusOutlined />} onClick={() => {
              setQuickAddType(addProductTab === 'own' ? '成品' : '原材料');
              setQaStyle(''); setQaCode(''); setQaSupplier(''); setQaCost(null); setQaUnit('');
              setQuickAddVisible(true);
            }}>快速新增</Button>
          )}
          <Button type={addProductTab === 'supplier' ? 'primary' : 'default'} ghost={addProductTab === 'supplier'}
            disabled={!(addProductTarget === 'create' ? supplier : eSupplier)}
            onClick={() => { setAddProductTab('supplier'); setAddCheckedKeys(new Set()); setAddQtyMap({}); handleSpReset(); }}>
            供应商货品{!(addProductTarget === 'create' ? supplier : eSupplier) ? '（请先选择供应商）' : ''}
          </Button>
          <Button icon={<FileTextOutlined />} onClick={() => setQtyTemplateVisible(true)}>数量模版</Button>
          <Button icon={<SettingOutlined />} onClick={() => setAddProductFieldConfigVisible(true)}>显示字段</Button>
          {renderInlineTemplates()}
          {addProductTab === 'supplier' && (addProductTarget === 'create' ? supplier : eSupplier) && (
            <Button icon={<EyeOutlined />} onClick={() => {
              const cs = addProductTarget === 'create' ? supplier : eSupplier;
              // 凭证优先，其次名称唯一命中；解析不到时不得回退本账号（会把自己的商品当成供应商货品展示）
              const cred = addProductTarget === 'create' ? supCred : eSupCred;
              const productOwner = cred.username || resolveSupplierOwnerOfEntry({ supplierName: cs });
              if (!productOwner) { message.warning('未能定位该供应商的账号（存在同名公司时需按公司编号区分），无法读取其货品'); return; }
              setSpDetailSupplier(cs);
              setSpDetailData([]);
              setSpDetailVisible(true);
              handleSpdReset();
              // 跨浏览器取数：本地优先，缺失时服务端数据集兜底
              void loadSupplierFinishedProducts(productOwner).then(list => setSpDetailData(list));
            }}>查看供应商全部货品</Button>
          )}
          {addCheckedKeys.size > 0 && (
            <Button type="primary" onClick={() => {
              const currentList = addProductTab === 'own' ? ownProducts : (addProductTab === 'raw' ? rawProducts : (addProductTab === 'supplier' ? spFilteredData : supplierProducts));
              const newItems: BillItem[] = [];
              addCheckedKeys.forEach(k => {
                const prod = currentList.find((p: any) => p.key === k);
                if (!prod) return;
                const qty = normalizeEditableBillQuantity(Number(addQtyMap[k]) || 1, addProductTarget === 'edit' && editingReturnBill);
                const price = (addProductTab === 'own' || addProductTab === 'raw')
                  ? (Number(prod.costPrice) || Number(prod.basePrice) || 0)
                  : (Number(prod.suggestedPrice) || Number(prod.basePrice) || 0);
                const pType = addProductTab === 'own' ? '成品' : addProductTab === 'raw' ? '原材料' : (prod.productType || '成品');
                const item: BillItem = { styleCode: prod.styleCode || '', productCode: prod.productCode || '', color: prod.color || '', spec: prod.spec || '', quantity: qty, unitPrice: price, amount: 0, productType: pType, unit: String((prod && prod.unit) || '') };
                item.unitPrice = normalizeBillUnitPrice(item.unitPrice);
                item.amount = calculateBillLineAmount(item.quantity, item.unitPrice);
                newItems.push(item);
              });
              if (newItems.length === 0) return;
              const currentItems = (addProductTarget === 'create' ? items : eItems).filter(hasData);
              const { merged, dupCodes } = mergeWithDuplicateInfo([...currentItems, ...newItems]);
              if (addProductTarget === 'create') setItems([...merged, ...emptyRows().slice(0, Math.max(0, 5 - merged.length))]);
              else setEItems([...merged, ...emptyRows().slice(0, Math.max(0, 5 - merged.length))]);
              if (dupCodes.length > 0) {
                Modal.warning({
                  title: '已存在相同商品编码，已汇总显示',
                  centered: true,
                  width: 420,
                  content: (
                    <div style={{ minHeight: 80, paddingTop: 8 }}>
                      <div style={{ marginBottom: 8, color: '#888' }}>以下商品编码已自动合并数量：</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {dupCodes.map(c => <Tag key={c} color="red">{c}</Tag>)}
                      </div>
                    </div>
                  ),
                  okText: '知道了',
                });
                flashHighlight(dupCodes);
              } else {
                message.success(`已添加 ${newItems.length} 件商品`);
              }
              setAddCheckedKeys(new Set()); setAddQtyMap({});
              setAddProductVisible(false);
            }}>批量添加选中 ({addCheckedKeys.size})</Button>
          )}
        </div>

        {/* 我的成品标签页 */}
        {addProductTab === 'own' && (() => {
          if (ownLoading && ownProducts.length === 0) return (
            <div style={{ padding: '40px 0', textAlign: 'center' }}>
              <Spin /><div style={{ marginTop: 8, fontSize: 12, color: '#8c8c8c' }}>加载成品数据…</div>
            </div>
          );
          if (ownProducts.length === 0) return <Empty description='暂无成品数据' />;
          return (
            <>
              {renderApSearchBar()}
              <Table size="small" rowKey="key" pagination={{
                current: apPage, pageSize: apPageSize, total: ownFiltered.length,
                showSizeChanger: true, pageSizeOptions: ['10', '20', '50', '100'],
                showTotal: (t: number) => `共 ${t} 件商品`,
                onChange: (p, s) => { setApPage(p); setApPageSize(s); },
              }}
                dataSource={ownFiltered}
              onRow={(r: any) => ({
                style: { cursor: 'pointer' },
                onClick: (e: any) => {
                  // 行内点击即选中/取消该行；输入框/复选框等交互控件不触发
                  if ((e.target as HTMLElement).closest('input, button, .ant-checkbox-wrapper')) return;
                  setAddCheckedKeys(prev => { const next = new Set(prev); if (next.has(r.key)) next.delete(r.key); else next.add(r.key); return next; });
                },
              })}
              rowSelection={{
                selectedRowKeys: Array.from(addCheckedKeys),
                onChange: (keys) => setAddCheckedKeys(new Set(keys as string[])),
              }}
              columns={addProductColumns([
                { title: '数量', key: 'qty', width: 80, render: (_: any, r: any) => (
                  <InputNumber size="small" controls={false} min={0} style={{ width: '100%' }}
                    disabled={!addCheckedKeys.has(r.key)}
                    value={addQtyMap[r.key] ?? (addCheckedKeys.has(r.key) ? 1 : '')}
                    onChange={v => setAddQtyMap(prev => ({ ...prev, [r.key]: Number(v) || 0 }))} />
                )},
                { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 110 },
                { title: '商品简称', dataIndex: 'shortName', key: 'shortName', width: 120, render: (_: string, r: any) => productStoredShortName(r) ? <Text strong>{productStoredShortName(r)}</Text> : '' },
                { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode', width: 90 },
                { title: '颜色', dataIndex: 'color', key: 'color', width: 60 },
                { title: '规格', dataIndex: 'spec', key: 'spec', width: 70 },
                { title: '成本价', dataIndex: 'costPrice', key: 'costPrice', width: 80, render: (v: number) => <Text style={{ color: '#f5222d' }}>¥{Number(v || 0).toFixed(2)}</Text> },
                { title: '供应商', dataIndex: 'supplierName', key: 'supplier', width: 100, render: (v: string) => v || '-' },
              ]) as any} />
            </>
          );
        })()}

        {/* 原材料标签页 */}
        {addProductTab === 'raw' && (() => {
          if (ownLoading && rawProducts.length === 0) return (
            <div style={{ padding: '40px 0', textAlign: 'center' }}>
              <Spin /><div style={{ marginTop: 8, fontSize: 12, color: '#8c8c8c' }}>加载原材料数据…</div>
            </div>
          );
          if (rawProducts.length === 0) return <Empty description='暂无原材料数据' />;
          return (
            <>
              {renderApSearchBar()}
              <Table size="small" rowKey="key" pagination={{
                current: apPage, pageSize: apPageSize, total: rawFiltered.length,
                showSizeChanger: true, pageSizeOptions: ['10', '20', '50', '100'],
                showTotal: (t: number) => `共 ${t} 件商品`,
                onChange: (p, s) => { setApPage(p); setApPageSize(s); },
              }}
                dataSource={rawFiltered}
              onRow={(r: any) => ({
                style: { cursor: 'pointer' },
                onClick: (e: any) => {
                  // 行内点击即选中/取消该行；输入框/复选框等交互控件不触发
                  if ((e.target as HTMLElement).closest('input, button, .ant-checkbox-wrapper')) return;
                  setAddCheckedKeys(prev => { const next = new Set(prev); if (next.has(r.key)) next.delete(r.key); else next.add(r.key); return next; });
                },
              })}
              rowSelection={{
                selectedRowKeys: Array.from(addCheckedKeys),
                onChange: (keys) => setAddCheckedKeys(new Set(keys as string[])),
              }}
              columns={addProductColumns([
                { title: '数量', key: 'qty', width: 80, render: (_: any, r: any) => (
                  <InputNumber size="small" controls={false} min={0} style={{ width: '100%' }}
                    disabled={!addCheckedKeys.has(r.key)}
                    value={addQtyMap[r.key] ?? (addCheckedKeys.has(r.key) ? 1 : '')}
                    onChange={v => setAddQtyMap(prev => ({ ...prev, [r.key]: Number(v) || 0 }))} />
                )},
                { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 110 },
                { title: '商品简称', dataIndex: 'shortName', key: 'shortName', width: 120, render: (_: string, r: any) => productStoredShortName(r) ? <Text strong>{productStoredShortName(r)}</Text> : '' },
                { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode', width: 90 },
                { title: '颜色', dataIndex: 'color', key: 'color', width: 60 },
                { title: '规格', dataIndex: 'spec', key: 'spec', width: 70 },
                { title: '成本价', dataIndex: 'costPrice', key: 'costPrice', width: 80, render: (v: number) => <Text style={{ color: '#f5222d' }}>¥{Number(v || 0).toFixed(2)}</Text> },
                { title: '供应商', dataIndex: 'supplierName', key: 'supplier', width: 100, render: (v: string) => v || '-' },
              ]) as any} />
            </>
          );
        })()}

        {/* 供应商货品标签页：搜索栏 + 表格 */}
        {addProductTab === 'supplier' && (() => {
          const cs = addProductTarget === 'create' ? supplier : eSupplier;
          if (!cs) return <Empty description='请先选择供应商' />;
          if (spLoading && supplierProducts.length === 0) return (
            <div style={{ padding: '40px 0', textAlign: 'center' }}>
              <Spin /><div style={{ marginTop: 8, fontSize: 12, color: '#8c8c8c' }}>加载供应商货品…</div>
            </div>
          );
          if (supplierProducts.length === 0) return <Empty description='该供应商暂无成品数据' />;
          return (
            <>
              {/* 搜索栏 */}
              <div style={{ background: '#fafafa', border: '1px solid #f0f0f0', borderRadius: 8, padding: '10px 14px', marginBottom: 10 }}>
                <Row gutter={[10, 8]} align="middle">
                  <Col xs={12} sm={5}>
                    <Input placeholder="商品编码" value={spInputCode} onChange={e => setSpInputCode(e.target.value)} onPressEnter={handleSpSearch} allowClear size="small" />
                  </Col>
                  <Col xs={12} sm={5}>
                    <Input placeholder="款式编码" value={spInputStyleCode} onChange={e => setSpInputStyleCode(e.target.value)} onPressEnter={handleSpSearch} allowClear size="small" />
                  </Col>
                  <Col xs={12} sm={4}>
                    <Input placeholder="品牌" value={spInputBrand} onChange={e => setSpInputBrand(e.target.value)} onPressEnter={handleSpSearch} allowClear size="small" />
                  </Col>
                  <Col xs={12} sm={6}>
                    <Space size={2} style={{ flexWrap: 'nowrap' }}>
                      <span style={{ color: '#666', fontSize: 12, whiteSpace: 'nowrap' }}>基础售价</span>
                      <Input placeholder="最低" value={spInputPriceMin} onChange={e => setSpInputPriceMin(e.target.value)} onPressEnter={handleSpSearch} allowClear size="small" style={{ width: 72 }} />
                      <span style={{ color: '#999' }}>~</span>
                      <Input placeholder="最高" value={spInputPriceMax} onChange={e => setSpInputPriceMax(e.target.value)} onPressEnter={handleSpSearch} allowClear size="small" style={{ width: 72 }} />
                    </Space>
                  </Col>
                  <Col xs={12} sm={4}>
                    <Select placeholder="商品状态" value={spInputStatus || undefined} onChange={v => setSpInputStatus(v || '')} allowClear size="small" style={{ width: '100%' }}>
                      <Select.Option value="在售">在售</Select.Option>
                      <Select.Option value="开发">开发</Select.Option>
                      <Select.Option value="预售">预售</Select.Option>
                      <Select.Option value="停产">停产</Select.Option>
                      <Select.Option value="下架">下架</Select.Option>
                    </Select>
                  </Col>
                  <Col xs={12} sm={4}>
                    <Space>
                      <Button type="primary" size="small" icon={<SearchOutlined />} onClick={handleSpSearch}>查询</Button>
                      <Button size="small" icon={<ReloadOutlined />} onClick={handleSpReset}>重置</Button>
                    </Space>
                  </Col>
                </Row>
              </div>
              <Table size="small" rowKey="key"
                dataSource={spFilteredData}
                onRow={(r: any) => ({
                  style: { cursor: 'pointer' },
                  onClick: (e: any) => {
                    // 行内点击即选中/取消该行；输入框/复选框等交互控件不触发
                    if ((e.target as HTMLElement).closest('input, button, .ant-checkbox-wrapper')) return;
                    setAddCheckedKeys(prev => { const next = new Set(prev); if (next.has(r.key)) next.delete(r.key); else next.add(r.key); return next; });
                  },
                })}
                pagination={{
                  current: spPage, pageSize: spPageSize, total: spFilteredData.length,
                  showSizeChanger: true, showQuickJumper: true, pageSizeOptions: ['10', '20', '50', '100'],
                  showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
                  onChange: (page, pageSize) => { setSpPage(page); setSpPageSize(pageSize); },
                }}
                rowSelection={{
                  selectedRowKeys: Array.from(addCheckedKeys),
                  onChange: (keys) => setAddCheckedKeys(new Set(keys as string[])),
                }}
                locale={{ emptyText: '暂无匹配的成品' }}
                columns={addProductColumns([
                  { title: '数量', key: 'qty', width: 80, render: (_: any, r: any) => (
                    <InputNumber size="small" controls={false} min={0} style={{ width: '100%' }}
                      disabled={!addCheckedKeys.has(r.key)}
                      value={addQtyMap[r.key] ?? (addCheckedKeys.has(r.key) ? 1 : '')}
                      onChange={v => setAddQtyMap(prev => ({ ...prev, [r.key]: Number(v) || 0 }))} />
                  )},
                  { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 110, render: (v: string) => v ? <Tag color="blue">{v}</Tag> : '-' },
                  { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode', width: 90 },
                  { title: '商品简称', dataIndex: 'shortName', key: 'shortName', width: 100, render: (_: string, r: any) => productStoredShortName(r) },
                  { title: '颜色', dataIndex: 'color', key: 'color', width: 60, render: (v: string) => v || '-' },
                  { title: '规格', dataIndex: 'spec', key: 'spec', width: 70, render: (v: string) => v || '-' },
                  { title: '品牌', dataIndex: 'brand', key: 'brand', width: 70, render: (v: string) => v || '-' },
                  { title: '基础售价', dataIndex: 'suggestedPrice', key: 'suggestedPrice', width: 90, align: 'right' as const,
                    render: (v: any) => { const n = Number(v); return n > 0 ? <Text strong style={{ color: '#52c41a' }}>¥{n.toFixed(2)}</Text> : '-'; } },
                  { title: '商品状态', dataIndex: 'productStatus', key: 'productStatus', width: 80,
                    render: (v: string) => {
                      const map: Record<string, { color: string; text: string }> = { '在售': { color: 'success', text: '在售' }, '开发': { color: 'cyan', text: '开发' }, '预售': { color: 'processing', text: '预售' }, '停产': { color: 'error', text: '停产' }, '下架': { color: 'default', text: '下架' } };
                      const c = map[v] || { color: 'default', text: v || '-' };
                      return <Tag color={c.color}>{c.text}</Tag>;
                    } },
                  { title: '供应商', key: 'supplier', width: 100, render: () => cs || '-' },
                ]) as any} />
            </>
          );
        })()}
      </Modal>

      {/* 数量模版弹窗 */}
      <Modal title={<span style={{ color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />数量模版</span>}
        open={qtyTemplateVisible} onCancel={() => setQtyTemplateVisible(false)} footer={null} width={520} zIndex={1100}>
        <div style={{ fontSize: 12, color: '#999', marginBottom: 12 }}>设置规格对应的数量模版，在添加商品时可快速填充</div>
        {/* 已保存的模版列表 */}
        {qtyTemplates.length > 0 && (
          <div style={{ marginBottom: 16 }}>
            <Text strong style={{ fontSize: 13 }}>已保存模版：</Text>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
              {qtyTemplates.map((t, i) => (
                <Tag key={i} closable color="blue"
                  onClose={(e: any) => { e.preventDefault(); removeQtyTemplate(i); }}
                  onClick={() => { openQtyFill(t); setQtyTemplateVisible(false); }}
                  style={{ cursor: 'pointer', padding: '2px 8px' }}>{t.name}</Tag>
              ))}
            </div>
          </div>
        )}
        {/* 新建模版 */}
        <div style={{ borderTop: '1px solid #f0f0f0', paddingTop: 12 }}>
          <Space style={{ marginBottom: 8 }}>
            <Text strong style={{ fontSize: 13 }}>新建模版：</Text>
            <Input size="small" placeholder="模版名称" value={qtyTemplateName} onChange={e => setQtyTemplateName(e.target.value)} style={{ width: 160 }} />
          </Space>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {qtyTemplateRows.map((row, i) => (
              <Space key={i} size={4}>
                <Input size="small" placeholder="规格" value={row.spec} onChange={e => { const arr = [...qtyTemplateRows]; arr[i] = { ...arr[i], spec: e.target.value }; setQtyTemplateRows(arr); }} style={{ width: 120 }} />
                <InputNumber size="small" controls={false} min={0} placeholder="数量" value={row.qty || undefined} onChange={v => { const arr = [...qtyTemplateRows]; arr[i] = { ...arr[i], qty: Number(v) || 0 }; setQtyTemplateRows(arr); }} style={{ width: 100 }} />
                <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => setQtyTemplateRows(prev => prev.length > 1 ? prev.filter((_, idx) => idx !== i) : prev)} />
              </Space>
            ))}
          </div>
          <Space style={{ marginTop: 8 }}>
            <Button size="small" icon={<PlusOutlined />} onClick={() => setQtyTemplateRows(prev => [...prev, { spec: '', qty: 0 }])}>添加行</Button>
            <Button size="small" type="primary" disabled={!qtyTemplateName.trim() || qtyTemplateRows.some(r => !r.spec.trim())}
              onClick={() => {
                const newT = { name: qtyTemplateName.trim(), rows: qtyTemplateRows.filter(r => r.spec.trim()) };
                const arr = [...qtyTemplates, newT];
                setQtyTemplates(arr);
                localStorage.setItem(`billQtyTemplates_${username}`, JSON.stringify(arr));
                setQtyTemplateName(''); setQtyTemplateRows([{ spec: '', qty: 0 }]);
                message.success(`模版「${newT.name}」已保存`);
              }}>保存模版</Button>
          </Space>
        </div>
      </Modal>

      {/* 数量模版填充确认弹窗 */}
      <Modal
        title={<span style={{ color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />填充确认</span>}
        open={qtyFillVisible}
        onCancel={() => setQtyFillVisible(false)}
        onOk={confirmQtyFill}
        okText="确认填充"
        cancelText="取消"
        width={420}
        centered
        zIndex={1200}
      >
        {qtyFillTemplate && (
          <div style={{ padding: '8px 0', minHeight: 120 }}>
            <div style={{ marginBottom: 12, fontSize: 14 }}>模版：<Text strong>{qtyFillTemplate.name}</Text></div>
            <div style={{ background: '#f5f5f5', borderRadius: 6, padding: '12px 16px', marginBottom: 16 }}>
              {qtyFillTemplate.rows.map((r, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0', fontSize: 13 }}>
                  <span>规格 {r.spec}</span>
                  <span>{r.qty} × <Text strong style={{ color: PRIMARY }}>{qtyFillMultiplier}</Text> = <Text strong style={{ color: '#f5222d' }}>{r.qty * (qtyFillMultiplier || 1)}</Text></span>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Text>填充倍数：</Text>
              <InputNumber size="small" min={1} precision={0} value={qtyFillMultiplier} onChange={v => setQtyFillMultiplier(Number(v) || 1)} style={{ width: 100 }} />
              <Text type="secondary" style={{ fontSize: 12 }}>（实际数量 = 模版数量 × 倍数）</Text>
            </div>
          </div>
        )}
      </Modal>

      {/* 添加商品弹窗字段显示控制（按账号持久化，与三个商品页签共用） */}
      <FieldConfigModal
        open={addProductFieldConfigVisible}
        fields={ADD_PRODUCT_FIELDS}
        order={addProductFieldOrder}
        visibility={addProductFieldVisibility}
        onCancel={() => setAddProductFieldConfigVisible(false)}
        onSave={(order, visibility) => {
          setAddProductFieldOrder(order);
          setAddProductFieldVisibility(visibility);
          try {
            localStorage.setItem(`purchaserAddProductFieldOrder_${username}`, JSON.stringify(order));
            localStorage.setItem(`purchaserAddProductFieldVisibility_${username}`, JSON.stringify(visibility));
          } catch { /* ignore */ }
          setAddProductFieldConfigVisible(false);
          message.success('商品字段显示设置已保存');
        }}
      />

      {/* 显示字段控制弹窗（统一卡片式+拖动排序） */}
      <FieldConfigModal
        open={billFieldConfigVisible}
        fields={BILL_ALL_FIELDS}
        order={billFieldOrder}
        visibility={billFieldVisibility}
        onCancel={() => setBillFieldConfigVisible(false)}
        onSave={(o, v) => { setBillFieldOrder(o); setBillFieldVisibility(v); saveBillFieldConfig(o, v); setBillFieldConfigVisible(false); message.success('已保存'); }}
      />

      {/* 设置借方默认科目弹窗（会计账薄模式） */}
      <Modal title="设置借方默认科目" open={acctSubjectModalVisible} width={420}
        onCancel={() => setAcctSubjectModalVisible(false)}
        onOk={() => {
          const val = (acctSubjectDraft || '').trim();
          if (!val) { message.warning('请选择借方科目'); return; }
          try { localStorage.setItem(`purchbill_debit_subject_${getDataOwner()}`, val); } catch { /* ignore */ }
          setAcctDebitSubject(val);
          setAcctSubjectModalVisible(false);
          message.success(`借方默认科目已设置为：${val}`);
        }}
        okText="保存" cancelText="取消" destroyOnClose>
        <div style={{ padding: '8px 0' }}>
          <Text style={{ fontSize: 12, color: '#8c8c8c', display: 'block', marginBottom: 8 }}>
            采购账单对账完成自动生成分录时使用的借方科目（贷方固定为应付账款），默认：原材料
          </Text>
          <Select style={{ width: '100%' }} showSearch value={acctSubjectDraft || undefined}
            placeholder="请选择借方科目" options={acctSubjectOptions} onChange={v => setAcctSubjectDraft(v)}
            filterOption={(input, opt) => String(opt?.label || '').includes(input)} />
        </div>
      </Modal>

      {/* 供应商货品详情弹窗（与供应商列表的货品弹窗一样的内容） */}
      <Modal
        title={<span><ShoppingCartOutlined style={{ marginRight: 8 }} />{spDetailSupplier} · 成品列表</span>}
        open={spDetailVisible}
        onCancel={() => { setSpDetailVisible(false); handleSpdReset(); }}
        footer={<div style={{ textAlign: 'right' }}><Button onClick={() => { setSpDetailVisible(false); handleSpdReset(); }}>关闭</Button></div>}
        width={960}
        destroyOnClose
      >
        {/* 搜索栏 */}
        <div style={{ background: '#fafafa', border: '1px solid #f0f0f0', borderRadius: 8, padding: '10px 14px', marginBottom: 10 }}>
          <Row gutter={[10, 8]} align="middle">
            <Col xs={12} sm={5}>
              <Input placeholder="商品编码" value={spdInputCode} onChange={e => setSpdInputCode(e.target.value)} onPressEnter={handleSpdSearch} allowClear size="small" />
            </Col>
            <Col xs={12} sm={5}>
              <Input placeholder="款式编码" value={spdInputStyleCode} onChange={e => setSpdInputStyleCode(e.target.value)} onPressEnter={handleSpdSearch} allowClear size="small" />
            </Col>
            <Col xs={12} sm={4}>
              <Input placeholder="品牌" value={spdInputBrand} onChange={e => setSpdInputBrand(e.target.value)} onPressEnter={handleSpdSearch} allowClear size="small" />
            </Col>
            <Col xs={12} sm={6}>
              <Space size={2} style={{ flexWrap: 'nowrap' }}>
                <span style={{ color: '#666', fontSize: 12, whiteSpace: 'nowrap' }}>基础售价</span>
                <Input placeholder="最低" value={spdInputPriceMin} onChange={e => setSpdInputPriceMin(e.target.value)} onPressEnter={handleSpdSearch} allowClear size="small" style={{ width: 72 }} />
                <span style={{ color: '#999' }}>~</span>
                <Input placeholder="最高" value={spdInputPriceMax} onChange={e => setSpdInputPriceMax(e.target.value)} onPressEnter={handleSpdSearch} allowClear size="small" style={{ width: 72 }} />
              </Space>
            </Col>
            <Col xs={12} sm={4}>
              <Select placeholder="商品状态" value={spdInputStatus || undefined} onChange={v => setSpdInputStatus(v || '')} allowClear size="small" style={{ width: '100%' }}>
                <Select.Option value="在售">在售</Select.Option>
                <Select.Option value="开发">开发</Select.Option>
                <Select.Option value="预售">预售</Select.Option>
                <Select.Option value="停产">停产</Select.Option>
                <Select.Option value="下架">下架</Select.Option>
              </Select>
            </Col>
            <Col xs={12} sm={4}>
              <Space>
                <Button type="primary" size="small" icon={<SearchOutlined />} onClick={handleSpdSearch}>查询</Button>
                <Button size="small" icon={<ReloadOutlined />} onClick={handleSpdReset}>重置</Button>
              </Space>
            </Col>
          </Row>
        </div>
        <Table
          bordered
          dataSource={spdFilteredData}
          rowKey={(r: any) => r.key || r.productCode || r.styleCode || Math.random().toString()}
          pagination={{
            current: spdPage, pageSize: spdPageSize, total: spdFilteredData.length,
            showSizeChanger: true, showQuickJumper: true, pageSizeOptions: ['10', '20', '50', '100'],
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
            onChange: (page, pageSize) => { setSpdPage(page); setSpdPageSize(pageSize); },
          }}
          size="small"
          locale={{ emptyText: <Text type="secondary">该供应商暂无匹配的成品</Text> }}
          columns={[
            { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 100,
              render: (v: string) => v ? <Tag color="blue">{v}</Tag> : '-' },
            { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode', width: 100 },
            { title: '商品简称', dataIndex: 'shortName', key: 'shortName', width: 120,
              render: (_: string, r: any) => productStoredShortName(r) || '-' },
            { title: '颜色', dataIndex: 'color', key: 'color', width: 80,
              render: (v: string) => v || '-' },
            { title: '规格', dataIndex: 'spec', key: 'spec', width: 100,
              render: (v: string) => v || '-' },
            { title: '品牌', dataIndex: 'brand', key: 'brand', width: 80,
              render: (v: string) => v || '-' },
            { title: '基础售价', dataIndex: 'suggestedPrice', key: 'suggestedPrice', width: 100, align: 'right' as const,
              render: (v: any) => { const n = Number(v); return n > 0 ? <Text strong style={{ color: '#52c41a' }}>¥{n.toFixed(2)}</Text> : '-'; } },
            { title: '商品状态', dataIndex: 'productStatus', key: 'productStatus', width: 90,
              render: (v: string) => {
                const map: Record<string, { color: string; text: string }> = {
                  '在售': { color: 'success', text: '在售' },
                  '开发': { color: 'cyan', text: '开发' },
                  '预售': { color: 'processing', text: '预售' },
                  '停产': { color: 'error', text: '停产' },
                  '下架': { color: 'default', text: '下架' },
                };
                const c = map[v] || { color: 'default', text: v || '-' };
                return <Tag color={c.color}>{c.text}</Tag>;
              }
            },
          ]}
        />
      </Modal>

      {/* 货品明细弹窗（点击商品编码单元格打开） */}
      <Modal
        title={<span><FileTextOutlined style={{ marginRight: 8 }} />货品明细{billItemDetail ? ` - ${billItemDetail.outboundNo}` : ''}</span>}
        open={billItemDetailVisible}
        onCancel={() => setBillItemDetailVisible(false)}
        footer={<Button onClick={() => setBillItemDetailVisible(false)}>关闭</Button>}
        width={760}
      >
        {billItemDetail && (
          <Table
            bordered
            size="small"
            dataSource={billItemDetail.items}
            rowKey={(_, i) => String(i)}
            pagination={billItemDetail.items.length > 10 ? { pageSize: 10, showTotal: (t: number) => `共 ${t} 条` } : false}
            columns={[
              { title: '序号', key: 'seq', width: 50, align: 'center' as const, render: (_: any, __: any, i: number) => i + 1 },
              { title: '款式编号', dataIndex: 'styleCode', key: 'styleCode', width: 100 },
              { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 130, render: (v: string) => v ? <Tag color="blue">{v}</Tag> : '-' },
              { title: '颜色', dataIndex: 'color', key: 'color', width: 70, render: (v: string) => v || '-' },
              { title: '规格', dataIndex: 'spec', key: 'spec', width: 70, render: (v: string) => v || '-' },
              { title: '数量', dataIndex: 'quantity', key: 'quantity', width: 70, align: 'right' as const },
              { title: '单价', dataIndex: 'unitPrice', key: 'unitPrice', width: 90, align: 'right' as const, render: (v: number) => <Text>¥{formatBillDecimal(v)}</Text> },
              { title: '金额', dataIndex: 'amount', key: 'amount', width: 100, align: 'right' as const, render: (_: number, it: any) => <Text style={{ color: '#f5222d' }}>¥{formatBillDecimal(it.amount ?? calculateBillLineAmount(it.quantity, it.unitPrice))}</Text> },
            ]}
          />
        )}
      </Modal>

      {/* 款式编码数量明细弹窗（点击款式编号单元格打开） */}
      <Modal
        title={<span><FileTextOutlined style={{ marginRight: 8 }} />款式编码数量明细{styleQtyDetail.bill ? ` - ${styleQtyDetail.bill.outboundNo}` : ''}</span>}
        open={styleQtyDetailVisible}
        onCancel={() => setStyleQtyDetailVisible(false)}
        footer={<Button onClick={() => setStyleQtyDetailVisible(false)}>关闭</Button>}
        width={420}
      >
        <Table
          bordered
          size="small"
          rowKey="styleCode"
          pagination={false}
          dataSource={styleQtyDetail.entries.map(([styleCode, qty]) => ({ styleCode, qty }))}
          columns={[
            { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode', align: 'center' as const },
            { title: '数量', dataIndex: 'qty', key: 'qty', align: 'center' as const },
          ]}
          summary={(data) => (
            <Table.Summary.Row>
              <Table.Summary.Cell index={0}><Text strong>合计</Text></Table.Summary.Cell>
              <Table.Summary.Cell index={1}><Text strong>{data.reduce((s, d) => s + d.qty, 0)}</Text></Table.Summary.Cell>
            </Table.Summary.Row>
          )}
        />
      </Modal>

      {/* 导出字段设置（按商品编码/按款式编码分别配置） */}
      <BillExportFieldModal open={billExportFieldVisible} scope={'purchaserBill_' + getDataOwner()} onClose={() => setBillExportFieldVisible(false)} />

      {/* 退货登记：负数退货账单 + 镜像供应商平台 + 库存联动 */}
      <ReturnRegisterModal open={returnVisible} onClose={() => setReturnVisible(false)} side="purchaser"
        counterpartyOptions={returnCounterpartyOptions} linkedBillOptions={returnLinkedOptions}
        onSubmit={handleReturnRegister} />
    </div>
  );
};

export default PurchaserBillPage;
