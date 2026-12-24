import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import {
  Card, Row, Col, Typography, Table, Input, Select, Button, AutoComplete,
  Space, Tag, message, Modal, Form, Descriptions, Dropdown,
  Popconfirm, Badge, Tooltip, Tabs, Steps, Divider, Alert, Result,
  InputNumber, DatePicker, Timeline, Popover, Checkbox, Upload, Image, Switch,
} from 'antd';
import { reloadAfterPull } from '../utils/serverSync';
import {
  SearchOutlined,
  ReloadOutlined,
  ExportOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  WarningOutlined,
  InfoCircleOutlined,
  SwapOutlined,
  FileTextOutlined,
  EyeOutlined,
  AuditOutlined,
  UserOutlined,
  ShopOutlined,
  DollarOutlined,
  DiffOutlined,
  CopyOutlined,
  SendOutlined,
  DownloadOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  ExclamationCircleOutlined,
  SyncOutlined,
  ClockCircleOutlined,
  LinkOutlined,
  MessageOutlined,
  SettingOutlined,
  PictureOutlined,
} from '@ant-design/icons';
import { useParams, useLocation } from 'react-router-dom';
import type { ColumnsType } from 'antd/es/table';
import { appendBillLogEntry } from '../utils/billLog';
import { compressImageFile } from '../utils/imageCompress';
import { resolveLatestCompanyName } from '../utils/nameSync';
import { upsertRecords, cacheRoleReconciliationMirror, setRegistryCache } from '../utils/reconStore';
import {
  fetchReconciliationList,
  fetchReconciliationChanges,
  flushReconciliationOutbox,
  hasPendingReconciliationKey,
  updatePendingReconciliationVersion,
  type ReconciliationRole,
} from '../utils/reconciliationApi';
import { REMOTE_UPDATE_EVENT } from '../utils/chatSocket';
import { productListKey, readProductListSync, loadProductListLatest } from '../utils/dataStore';
import { safeSetItem } from '../utils/storageQuota';
import { buildSupplierReturnRow, buildPurchaserReturnBill } from '../utils/returnRegister';
import { hydrateBusinessRecord } from '../utils/businessRecordApi';
import { buildProductMasterIndex, resolveProductItemMeta } from '../utils/productItemEnrichment';
import { buildReconStyleCompare } from '../utils/reconciliationStyle';
import { analyzeReconDiff, formatReconDiffIssue } from '../utils/reconciliationDiff';
import { loadSupplierProducts, resolveSupplierOwnerOfEntry } from '../utils/supplierProducts';
import { normalizeBillPriceLock } from '../utils/reconState';

const { Title, Text, Paragraph } = Typography;
const { Option } = Select;
const { TabPane } = Tabs;

const PRIMARY = '#1e4a7e';

/** 退货单判定（RT- 前缀单号） */
const isReturnDoc = (r: any): boolean => String(r?.docNo || '').trim().startsWith('RT-');

// 手动关联弹窗用：账单侧对账结果取值集合（采购账单 reconcileResult 与供应商账单明细 reconResult 的并集）
const LINK_RECON_GREEN = ['一致', '已对账', '对账完成', '确认无误', '按供方入账', '按采方入账'];
const LINK_RECON_RED = ['不一致', '不相符'];

const RECON_CACHE_PREFIX = 'recon_snapshot_v2_';

/** 稳定序列化：忽略页面临时版本字段，避免对象属性顺序变化被误判成记录变化。 */
function stableJson(value: any): string {
  const walk = (input: any): any => {
    if (Array.isArray(input)) return input.map(walk);
    if (!input || typeof input !== 'object') return input;
    const out: Record<string, any> = {};
    Object.keys(input).sort().forEach(key => {
      if (key === '_rowVersion' || key === '_localOnly') return;
      out[key] = walk(input[key]);
    });
    return out;
  };
  return JSON.stringify(walk(value));
}

function readReconCache(role: string, owner: string): { list: any[]; updatedAt: number } | null {
  try {
    const raw = localStorage.getItem(`${RECON_CACHE_PREFIX}${role}_${owner}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.list)) return null;
    return { list: parsed.list, updatedAt: Number(parsed.updatedAt) || 0 };
  } catch { return null; }
}

function writeReconCache(role: string, owner: string, list: any[], updatedAt: number): void {
  try {
    safeSetItem(`${RECON_CACHE_PREFIX}${role}_${owner}`, JSON.stringify({ list, updatedAt }));
  } catch { /* 配额不足时保持内存态 */ }
}

/** 手动关联弹窗：把账单的对账结果渲染成带色标记（空/待对账视为待对账） */
const linkReconTagOf = (v: any) => {
  const s = String(v ?? '').trim();
  if (!s || s === '待对账' || s === '未对账') return <Text type="secondary">待对账</Text>;
  if (s === '已发起对账') return <Tag color="processing" style={{ fontWeight: 500 }}>已发起对账</Tag>;
  if (LINK_RECON_RED.includes(s)) return <Tag color="error" style={{ fontWeight: 500 }}>{s}</Tag>;
  if (LINK_RECON_GREEN.includes(s)) return <Tag color="success" style={{ fontWeight: 500 }}>{s}</Tag>;
  return <Tag>{s}</Tag>;
};

/** 由对账记录明细构造退货登记 payload（取本侧数量/单价，缺失回退对侧），供对账完成时补建本端负数退货单 */
const returnPayloadFromRecord = (r: any, side: 'supplier' | 'purchaser'): any => {
  const ds = Array.isArray(r?.details) ? r.details : [];
  if (!ds.length) return null;
  const items = ds.map((d: any) => {
    const ownQ = side === 'supplier' ? (Number(d.ourQty) || 0) : (Number(d.theirQty) || 0);
    const ownP = side === 'supplier' ? (Number(d.ourPrice) || 0) : (Number(d.theirPrice) || 0);
    const opQ = side === 'supplier' ? (Number(d.theirQty) || 0) : (Number(d.ourQty) || 0);
    const opP = side === 'supplier' ? (Number(d.theirPrice) || 0) : (Number(d.ourPrice) || 0);
    return { productCode: d.itemNo || '', productName: d.itemName || '', color: '', spec: '', quantity: Math.abs(ownQ || opQ), unitPrice: Math.abs(ownP || opP) };
  });
  const totalQty = items.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0);
  const totalAmount = Math.round(items.reduce((s: number, it: any) => s + (Number(it.quantity) || 0) * (Number(it.unitPrice) || 0), 0) * 100) / 100;
  return { returnNo: String(r.docNo || '').trim(), items, totalQty, totalAmount, date: String(r.date || '').slice(0, 10), linkedOutboundNo: r.linkedOutboundNo || '', reason: r.returnReason || '' };
};

// ==================== 类型定义 ====================

/** 对账类型 */
type ReconType = 'customer' | 'supplier';

/** 对账结果 */
type ReconResult = 'pending' | 'matched' | 'detail_diff' | 'amount_diff';

/** 对账明细项 */
interface ReconDetailItem {
  itemNo: string;       // 货号（商品编码）
  styleCode?: string;   // 款式编码
  itemName: string;     // 货品名称（货品简称）
  ourQty: number;       // 本方数量
  theirQty: number;     // 对方数量
  ourPrice: number;     // 本方单价
  theirPrice: number;   // 对方单价
  ourSubTotal: number;  // 本方小计
  theirSubTotal: number;// 对方小计
  match: boolean;       // 明细是否一致
}

/** 对账记录 */
interface ReconRecord {
  key: string;
  docNo: string;              // 单据编号
  reconType: ReconType;       // 对账类型
  counterparty: string;       // 对方名称（客户/供应商）
  counterpartyCode: string;   // 对方编码
  ourAmount: number;          // 本方金额
  theirAmount: number;        // 对方金额
  reconResult: ReconResult;   // 对账结果
  diffDesc: string;           // 差异说明
  date: string;               // 对账日期
  details: ReconDetailItem[]; // 明细
  ourEntryDate: string;       // 本方录入日期
  theirEntryDate: string;     // 对方入账日期
  confirmedBy?: string;       // 确认人
  confirmedAt?: string;       // 确认时间
  supplierUsername?: string;  // 供应商账号（发起方）
  supplierName?: string;      // 供应商公司名称
  customerUsername?: string;  // 采购商账号
  delisted?: boolean;         // 完成墓碑：对账完成后记录不再展示且不可被旧端并集合并复活
  delistedAt?: string;        // 墓碑时间
  styleCompare?: {
    styleCode: string;
    ourQty: number;
    theirQty: number;
    ourPrice?: number;
    theirPrice?: number;
  }[];
  matchedBillKey?: string;    // 已关联的采购账单 key
  orderNo?: string;           // 供应商账单明细行 id
  initiator?: 'supplier' | 'purchaser'; // 发起人：供应商 / 采购商
  customerName?: string;      // 采购商公司名称
  customerNo?: string;        // 采购商公司编号（改名不影响的对账凭证）
  source?: 'bill' | 'entry';  // 来源：账单明细发起 / 手动录入
}

/** 对方反馈条目（全局共享，供应商/采购商完全同步） */
interface FeedbackEntry {
  id: string;
  side: 'supplier' | 'purchaser';
  author: string;
  reasons: string[];
  note: string;
  images: string[];
  time: string;
}

const FEEDBACK_KEY = 'recon_feedback';
const MISMATCH_REASONS = ['金额不一致', '款式数量不相等', '商品编码不一致', '单价不一致', '缺少明细项', '重复入账', '其他'];
// 反馈线程隔离键：出库单号会在不同对手方之间重复，recon_feedback 又是全局同步键，
// 仅按 docNo 存储会让「同号跨供应商/采购商」的反馈串到同一线程（跨租户串读）。
// 改用「单号 + 供方 + 采方」组合键；双端保存的是同一条记录、字段一致，故两侧算出
// 同一 tid，既能共享同一反馈线程又互不串扰。
const feedbackThreadId = (r: any): string => {
  if (!r) return '';
  const sup = String(r.supplierUsername || r.supplierName || '').trim();
  const cus = String(r.customerUsername || r.customerName || '').trim();
  return [String(r.docNo || '').trim(), sup, cus].join('|');
};
const loadFeedbackThread = (tid: string): FeedbackEntry[] => {
  try { const m = JSON.parse(localStorage.getItem(FEEDBACK_KEY) || '{}'); return Array.isArray(m[tid]) ? m[tid] : []; } catch { return []; }
};
const saveFeedbackThread = (tid: string, entries: FeedbackEntry[]) => {
  try { const m = JSON.parse(localStorage.getItem(FEEDBACK_KEY) || '{}'); m[tid] = entries; localStorage.setItem(FEEDBACK_KEY, JSON.stringify(m)); } catch { /* ignore */ }
};
const getFeedbackSeen = (side: string, tid: string): string => {
  try { const m = JSON.parse(localStorage.getItem('recon_feedback_seen_' + side) || '{}'); return m[tid] || ''; } catch { return ''; }
};
const setFeedbackSeen = (side: string, tid: string) => {
  try { const m = JSON.parse(localStorage.getItem('recon_feedback_seen_' + side) || '{}'); m[tid] = new Date().toISOString(); localStorage.setItem('recon_feedback_seen_' + side, JSON.stringify(m)); } catch { /* ignore */ }
};

// ==================== 模拟数据 ====================

const initialReconData: ReconRecord[] = [];

// ==================== 辅助函数 ====================

const reconTypeLabel: Record<ReconType, string> = { customer: '客户对账', supplier: '供应商对账' };
const reconTypeColor: Record<ReconType, string> = { customer: 'blue', supplier: 'purple' };

const reconResultLabel: Record<ReconResult, string> = {
  pending: '对方未入账',
  matched: '金额一致',
  detail_diff: '金额一致/明细不一致',
  amount_diff: '金额不一致',
};
const reconResultColor: Record<ReconResult, string> = {
  pending: 'default',
  matched: 'green',
  detail_diff: 'orange',
  amount_diff: 'red',
};
const reconResultIcon: Record<ReconResult, React.ReactNode> = {
  pending: <ClockCircleOutlined />,
  matched: <CheckCircleOutlined />,
  detail_diff: <WarningOutlined />,
  amount_diff: <CloseCircleOutlined />,
};

/** 执行对账比对：以单据编号为基准，比对金额和明细 */
function performReconciliation(ourAmount: number, theirAmount: number, details: ReconDetailItem[]): {
  reconResult: ReconResult;
  diffDesc: string;
} {
  if (theirAmount === 0) {
    return { reconResult: 'pending', diffDesc: '对方尚未入账，等待确认' };
  }
  const analysis = analyzeReconDiff({ ourAmount, theirAmount, details });
  if (analysis.amountEqual && analysis.detailsEqual) {
    return { reconResult: 'matched', diffDesc: '' };
  }
  if (analysis.amountEqual) {
    return { reconResult: 'detail_diff', diffDesc: analysis.summary };
  }
  return {
    reconResult: 'amount_diff',
    diffDesc: analysis.summary,
  };
}

// ==================== 组件 ====================

const ReconciliationManage: React.FC = () => {
  const { moduleKey = 'finance', childKey = 'reconciliation' } = useParams<{ moduleKey: string; childKey: string }>();
  const location = useLocation();
  // 采购商平台与供应商平台共用本页面，按路由区分角色
  const isPurchaser = location.pathname.startsWith('/purchaser');
  // 视角标签：记录中 ourX 存供应商（发起方）数据；采购商平台“本方”=采购商、“对方”=供应商，故标签互换
  const lblOur = isPurchaser ? '对方' : '本方';
  const lblTheir = isPurchaser ? '本方' : '对方';
  // 未入账提示随视角：our* 存供应商金额、their* 存采购商金额；供应商平台本方=供应商，采购商平台本方=采购商
  const zeroOurField = isPurchaser ? '对方未入账' : '本方未入账';
  const zeroTheirField = isPurchaser ? '本方未入账' : '对方未入账';
  // pending 未入账方随发起方：采购商发起→供应商未入账；供应商发起→采购商未入账
  const pendingLabel = useCallback((r: ReconRecord) => (r.initiator === 'purchaser' ? (isPurchaser ? '对方未入账' : '本方未入账') : (isPurchaser ? '本方未入账' : '对方未入账')), [isPurchaser]);
  // 待入账标签随视角：供应商平台未入账方为采购商（对方）；采购商平台未入账方为采购商自己（本方）
  const resultLabel = useMemo<Record<ReconResult, string>>(
    () => ({ ...reconResultLabel, pending: isPurchaser ? '本方未入账' : '对方未入账' }),
    [isPurchaser],
  );

  // 注册账号表新鲜读：registeredUsers 是数百 KB 大键，localStorage 仅是缓存，被预算淘汰后
  // 同步直读拿到空表 → 我方公司名为空 → 角色过滤（本行是否属于本公司）大面积失配，
  // 列表条数随缓存有无跳动（67/16/2 跳动的剩余根因）。改 LS 与 IDB 主存取较新者 + 变更事件重载
  const [registryUsers, setRegistryUsers] = useState<any[]>(() => {
    try { const u = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); return Array.isArray(u) ? u : []; } catch { return []; }
  });
  const registrySigRef = useRef(stableJson(registryUsers));
  const applyRegistryUsers = useCallback((parsed: any[]) => {
    const next = Array.isArray(parsed) ? parsed : [];
    const sig = stableJson(next);
    if (sig === registrySigRef.current) return;
    registrySigRef.current = sig;
    setRegistryUsers(next);
    setRegistryCache(next);
  }, []);
  useEffect(() => {
    const applyLocalRegistry = () => {
      try {
        const parsed = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
        if (Array.isArray(parsed)) applyRegistryUsers(parsed);
      } catch { /* ignore */ }
    };
    // 启动同步已负责拉取 registeredUsers；这里只消费已落盘缓存，
    // 权限变化由 perm-changed/storage 事件触发，不再对每个同步事件重复下载 630KB 注册表。
    applyLocalRegistry();
    const onStorage = (e: StorageEvent) => { if (e.key === 'registeredUsers') applyLocalRegistry(); };
    const onPerm = () => applyLocalRegistry();
    window.addEventListener('storage', onStorage);
    window.addEventListener('perm-changed', onPerm);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('perm-changed', onPerm);
    };
  }, [applyRegistryUsers]);

  // 当前登录账号名称（对账操作人，回写采购账单的采购商对账人字段）
  const operatorName = useMemo(() => {
    const uname = localStorage.getItem('username') || '';
    const u = registryUsers.find((x: any) => x.username === uname);
    return u?.contactPerson || u?.companyName || uname;
  }, [registryUsers]);

  const getOwner = useCallback(() => {
    const u = localStorage.getItem('username') || '';
    const isSub = localStorage.getItem('isSubAccount') === 'true';
    return isSub ? (localStorage.getItem('parentAccount') || u) : u;
  }, []);

  // 供应商侧对账明细以本方商品主数据为准回填款式/名称/规格；先从记录表水合，避免仅依赖旧缓存。
  const [productMaster, setProductMaster] = useState<Map<string, any>>(() => buildProductMasterIndex(readProductListSync(getOwner())));
  useEffect(() => {
    if (isPurchaser) return;
    let alive = true;
    const owner = getOwner();
    const reloadProductMaster = () => {
      if (alive) setProductMaster(buildProductMasterIndex(readProductListSync(owner)));
    };
    reloadProductMaster();
    void loadProductListLatest(owner)
      .then(list => { if (alive) setProductMaster(buildProductMasterIndex(list)); })
      .catch(() => {});
    void hydrateBusinessRecord(productListKey(owner))
      .then(reloadProductMaster)
      .catch(() => { /* 离线时继续使用本机缓存 */ });
    const onStorage = (e: StorageEvent) => {
      if (e.key === productListKey(owner)) reloadProductMaster();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      alive = false;
      window.removeEventListener('storage', onStorage);
    };
  }, [isPurchaser, getOwner]);

  // 供应商对账人取值规则：优先记录上供方发起/对账人姓名；系统自动发起或存量缺失时回退供应商法人→主账号姓名
  const resolveSupplierPerson = useCallback((r: any): string => {
    if (r?.supplierReconPerson) return String(r.supplierReconPerson);
    const u = registryUsers.find((x: any) => (r?.supplierUsername && x.username === r.supplierUsername) || (r?.supplierName && x.companyName === r.supplierName));
    if (u) return u.legalPerson || u.contactPerson || '';
    return '';
  }, [registryUsers]);

  // 实时同步开关（按平台+账号存储）：关闭时本方为响应方的对账记录仅本地保留，
  // 待本方对账完成或提交账目不符反馈后再同步给对方
  const realTimeSyncKey = `recon_realtime_sync_${isPurchaser ? 'purchaser' : 'supplier'}_${getOwner()}`;
  const [realTimeSync, setRealTimeSync] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem(`recon_realtime_sync_${isPurchaser ? 'purchaser' : 'supplier'}_${getOwner()}`);
      return v === null ? true : v === '1';
    } catch { return true; }
  });
  const releasedSyncKeys = useRef<Set<string>>(new Set());
  const releaseSync = useCallback((key: string) => { releasedSyncKeys.current.add(key); }, []);

  // 自动对账开关（按平台+账号存储）：开启后对账结果完全一致（金额一致且明细全部一致）的单据自动完成对账，
  // 并在双方账单写明“自动核对（金额与明细完全一致）”；关闭则仍需人工确认
  const autoReconKey = `recon_auto_${isPurchaser ? 'purchaser' : 'supplier'}_${getOwner()}`;
  const [autoRecon, setAutoRecon] = useState<boolean>(() => {
    try { return localStorage.getItem(`recon_auto_${isPurchaser ? 'purchaser' : 'supplier'}_${getOwner()}`) === '1'; } catch { return false; }
  });

  // 采购账单读写与定位（先按已关联 key，再按单据编号）
  const loadBills = useCallback((): any[] => {
    try { const l = JSON.parse(localStorage.getItem('purchaser_bills_' + getOwner()) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
  }, [getOwner]);
  const saveBills = useCallback((list: any[]) => {
    localStorage.setItem('purchaser_bills_' + getOwner(), JSON.stringify(list));
  }, [getOwner]);
  const findBillIndex = useCallback((bills: any[], r: ReconRecord) => {
    const cpOk = (b: any) =>
      (!String(r.supplierName || '').trim() || String(b.supplier || '').trim() === String(r.supplierName || '').trim() || (!!r.supplierUsername && b.supplierUsername === r.supplierUsername));
    // 1) 凭证精确匹配（matchedBillKey）优先
    if (r.matchedBillKey) { const i = bills.findIndex(b => b.key === r.matchedBillKey && cpOk(b)); if (i >= 0) return i; }
    // 2) 单号回退：仅当该单号在候选中唯一时才回写；同号重复时放弃，避免误写另一张
    if (r.docNo) {
      const hits = bills.map((b, i) => ({ b, i })).filter(e => !!e.b.outboundNo && String(e.b.outboundNo).trim() === String(r.docNo || '').trim() && cpOk(e.b));
      if (hits.length === 1) return hits[0].i;
    }
    return -1;
  }, []);

  /** 对账完成：回传供应商账单明细“对账完成” + 采购商账单“已对账” + 双方对账管理自动移除该笔对账 */
  const completeRecon = useCallback((r: ReconRecord, action?: string, operatorName?: string) => {
    releaseSync(r.key);
    // 根据动作生成供应商侧/采购商侧差异说明
    const supDiff = action === 'entryByPurchaser' ? '本方未入账，按采方入账'
      : action === 'entryBySupplier' ? '按供方入账，采购商已确认'
      : action === 'mismatch' ? '账单不相符'
      : action === 'auto' ? '自动核对（金额与明细完全一致）'
      : '金额一致，双方对账完成';
    const purDiff = action === 'entryBySupplier' ? '按供方入账'
      : action === 'entryByPurchaser' ? '供应商按采方入账'
      : action === 'mismatch' ? '账单不相符'
      : action === 'auto' ? '自动核对（金额与明细完全一致）'
      : '金额一致，双方对账完成';
    // 日志动作标签
    const logAction = action === 'entryByPurchaser' ? '按采方入账'
      : action === 'entryBySupplier' ? '按供方入账'
      : action === 'mismatch' ? '账目不符'
      : action === 'confirmSupplier' ? '确认对账'
      : action === 'confirm' ? '确认对账'
      : action === 'auto' ? '自动核对'
      : '对账完成';
    const logDetail = supDiff;
    // 对账人：系统定时发起显示 '--'，否则显示操作人
    const isAuto = r.source === 'bill' && !action;
    const isReturn = isReturnDoc(r);
    const reconcilerDisplay = isAuto ? '--' : (operatorName || '--');
    const supReconPerson = (action === 'entryByPurchaser' || action === 'confirmSupplier' || action === 'auto') ? reconcilerDisplay : '';
    const purReconPerson = (action === 'confirm' || action === 'entryBySupplier' || action === 'mismatch' || action === 'auto') ? reconcilerDisplay : '';
    // 更新供应商账单明细
    try {
      // 凭证兜底：存量/改名记录缺账号时按公司名/编号反查注册账号，避免回写静默跳过形成死锁
      const users0: any[] = (() => { try { return JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { return []; } })();
      const byCo = (n: any): any => {
        const t = String(n || '').trim();
        return t ? users0.find((u: any) => u && (String(u.companyName || '').trim() === t || String(u.companyShortName || '').trim() === t || String(u.companyNo || '').trim() === t)) || null : null;
      };
      const supOwner = r.supplierUsername || byCo(r.supplierName)?.username || '';
      if (supOwner) {
        const key = `pageData_customer_bill-detail_${supOwner}`;
        const rows: any[] = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(rows)) {
          const cpOkRow = (x: any) =>
            (!String(r.customerName || '').trim() || String(x.customerName || '').trim() === String(r.customerName || '').trim() || (!!r.customerUsername && x.customerUsername === r.customerUsername) || (!!r.customerNo && x.customerNo === r.customerNo));
          // 1) 凭证精确匹配（orderNo=供应商行 id）优先；2) 单号回退仅当唯一，同号重复时放弃
          // 退货单：orderNo 即供应商行 id 本身（登记时同源），不再叠加对方校验——退货行对方字段为 counterpartyUsername
          // 且名称快照易漂移，叠加校验会匹配不上导致回写落空、供应商行停留待对账
          let idx = -1;
          if (r.orderNo) idx = rows.findIndex(x => x.id === r.orderNo && (isReturn || cpOkRow(x)));
          // 凭证级兜底：orderNo 即供应商行 id，名称/凭据漂移不得阻断终态回写（否则对方行停留在途态被自愈降级）
          if (idx < 0 && r.orderNo) idx = rows.findIndex(x => x.id === r.orderNo);
          if (idx < 0 && r.docNo) {
            const hits = rows.map((x, i) => ({ x, i })).filter(e => !!e.x.outboundNo && String(e.x.outboundNo).trim() === String(r.docNo || '').trim() && (isReturn || cpOkRow(e.x)));
            if (hits.length === 1) idx = hits[0].i;
          }
          if (idx >= 0) {
            const supResult = action === 'entryByPurchaser' ? '按采方入账' : (action === 'mismatch' ? '不相符' : '对账完成');
            const supRow = {
              ...rows[idx],
              reconResult: supResult,
              diffDesc: supDiff,
              // 闭环：账单总额对齐最终确认的对账金额（按采方=theirAmount，其余=ourAmount；不相符保留差异）
              totalAmount: action === 'mismatch' ? rows[idx].totalAmount : (Number(action === 'entryByPurchaser' ? r.theirAmount : r.ourAmount) || rows[idx].totalAmount),
              supplierReconPerson: supReconPerson || rows[idx].supplierReconPerson || '',
              purchaserReconPerson: purReconPerson || rows[idx].purchaserReconPerson || '',
              billLog: appendBillLogEntry(rows[idx].billLog, logAction, operatorName, logDetail),
            };
            rows[idx] = normalizeBillPriceLock(supRow, 'supplier');
            localStorage.setItem(key, JSON.stringify(rows));
          } else if (isReturn && action === 'entryBySupplier' && supOwner === getOwner() && !rows.some((x: any) => x.id === r.docNo || String(x.outboundNo || '').trim() === String(r.docNo || '').trim())) {
            // 退货单：仅「按供方入账」完成且本端拥有该键时才补建负数退货行；
            // 跨端缺单不在非归属端建陈旧副本（会污染同步合并），由归属端凭完成墓碑自愈回写
            const payload = returnPayloadFromRecord(r, 'supplier');
            if (payload) {
              rows.unshift(buildSupplierReturnRow(payload, {
                customerName: String(r.customerName || ''),
                counterpartyUsername: String(r.customerUsername || ''),
                now: new Date().toLocaleString('zh-CN'),
                operator: operatorName || '系统',
              }) as any);
              localStorage.setItem(key, JSON.stringify(rows));
            }
          }
        }
      }
    } catch { /* ignore */ }
    // 更新采购商账单对账结果
    try {
      const users1: any[] = (() => { try { return JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { return []; } })();
      const byCo1 = (n: any): any => {
        const t = String(n || '').trim();
        return t ? users1.find((u: any) => u && (String(u.companyName || '').trim() === t || String(u.companyShortName || '').trim() === t || String(u.companyNo || '').trim() === t)) || null : null;
      };
      const purOwner = r.customerUsername || byCo1(r.customerName)?.username || (r.customerNo ? byCo1(r.customerNo)?.username : '') || '';
      if (purOwner) {
        const key = `purchaser_bills_${purOwner}`;
        const bills: any[] = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(bills)) {
          const idx = findBillIndex(bills, r);
          if (idx >= 0) {
            const cur = bills[idx].reconcileResult || '';
            const update: any = { diffNote: purDiff };
            if (!['按供方入账', '不相符'].includes(cur)) {
              update.reconcileResult = '已对账';
            }
            if (purReconPerson) update.purchaserReconciler = purReconPerson;
            if (supReconPerson) update.supplierReconciler = supReconPerson;
            // 供应商对账人人名规则兜底：空或为公司名时替换为供方发起人/法人→主账号姓名
            const supPerson = resolveSupplierPerson(r);
            if (supPerson && (!bills[idx].supplierReconciler || bills[idx].supplierReconciler === r.supplierName)) update.supplierReconciler = supPerson;
            update.billLog = appendBillLogEntry(bills[idx].billLog, logAction, operatorName, logDetail);
            bills[idx] = normalizeBillPriceLock({ ...bills[idx], ...update }, 'purchaser');
            localStorage.setItem(key, JSON.stringify(bills));
          } else if (isReturn && action === 'entryBySupplier' && purOwner === getOwner() && !bills.some((b: any) => b.key === `bill-${r.docNo}` || String(b.outboundNo || '').trim() === String(r.docNo || '').trim())) {
            // 退货单：仅「按供方入账」完成且本端拥有该键时才补建负数退货账单（发起对账/登记/确认对账/按采方入账/不相符均不建单）
            const payload = returnPayloadFromRecord(r, 'purchaser');
            if (payload) {
              bills.unshift(buildPurchaserReturnBill(payload, { operator: operatorName || '', supplierName: String(r.supplierName || ''), now: new Date().toLocaleString('zh-CN'), supplierUsername: String(r.supplierUsername || '') }) as any);
              localStorage.setItem(key, JSON.stringify(bills));
            }
          }
        }
      }
    } catch { /* ignore */ }
    setDataSource(prev => prev.filter(x => x.key !== r.key));
    // 墓碑：完成记录以 delisted 形式留在共享存储（服务端合并保护墓碑），旧端 PUT 的存活版本会被强制降级，杜绝复活；
    // 墓碑携带供应商侧回写断言（supResult/supDiff/双方对账人），使任一端（含供应商浏览器）自愈时能精确回写账单明细行
    const todayStr = new Date().toISOString().slice(0, 10);
    const tomb = {
      ...r,
      delisted: true,
      delistedAt: new Date().toISOString(),
      reconResult: 'matched',
      theirEntryDate: !r.theirEntryDate || r.theirEntryDate === '-' ? todayStr : r.theirEntryDate,
      ourEntryDate: !r.ourEntryDate || r.ourEntryDate === '-' ? todayStr : r.ourEntryDate,
      confirmedBy: operatorName || r.confirmedBy,
      confirmedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      supResult: action === 'entryByPurchaser' ? '按采方入账' : (action === 'mismatch' ? '不相符' : '对账完成'),
      supDiff,
      supPerson: supReconPerson,
      purPerson: purReconPerson,
    } as ReconRecord;
    // 记录级真表立即写墓碑；其它端收到 reconciliation_record:* 后按增量删除该行。
    upsertRecords([tomb]);
  }, [resolveSupplierPerson, findBillIndex, getOwner]);

  // ==================== 对方反馈 / 账单不符弹窗 / 明细显示字段 状态 ====================
  const mySide: 'supplier' | 'purchaser' = isPurchaser ? 'purchaser' : 'supplier';
  const [feedbackVisible, setFeedbackVisible] = useState(false);
  const [feedbackEntries, setFeedbackEntries] = useState<FeedbackEntry[]>([]);
  const [feedbackReasons, setFeedbackReasons] = useState<string[]>([]);
  const [feedbackNote, setFeedbackNote] = useState('');
  const [feedbackImage, setFeedbackImage] = useState('');
  const [feedbackTick, setFeedbackTick] = useState(0);
  const [mismatchVisible, setMismatchVisible] = useState(false);
  const [mismatchRecord, setMismatchRecord] = useState<ReconRecord | null>(null);
  const [mismatchReasons, setMismatchReasons] = useState<string[]>([]);
  const [mismatchNote, setMismatchNote] = useState('');
  const [mismatchImage, setMismatchImage] = useState('');
  const [detailFields, setDetailFields] = useState<Record<string, boolean>>({
    itemNo: true, productCode: true, itemName: true, ourQty: true, theirQty: true,
    ourPrice: true, theirPrice: true, ourSubTotal: true, theirSubTotal: true,
  });

  // 跨标签页同步对方反馈（effect 移至 selectedRecord 声明之后）

  // 记录级真表：首次只拉当前角色的存活记录，后续按 since 增量同步；
  // 旧 recon_db_* 整库不再由前端读取或上传（服务端负责一次性迁移）。
  const reconRole: ReconciliationRole = isPurchaser ? 'purchaser' : 'supplier';
  const [dataSource, setDataSource] = useState<ReconRecord[]>(() => {
    try {
      const cache = readReconCache(reconRole, getOwner());
      return Array.isArray(cache?.list) ? cache!.list.filter(r => r && r.key && !r.delisted) : initialReconData;
    } catch { return initialReconData; }
  });
  const dataSourceRef = useRef<ReconRecord[]>(dataSource);
  dataSourceRef.current = dataSource;
  const reconBaselineRef = useRef<Map<string, { sig: string; version: number }>>(new Map());
  const reconPendingSigRef = useRef<Map<string, string>>(new Map());
  const reconSinceRef = useRef(0);
  const reconHydratedRef = useRef(false);
  const [reconHydrated, setReconHydrated] = useState(false);
  const [offlineCache, setOfflineCache] = useState(false);
  const offlineWarnAtRef = useRef(0);

  // 自动对账：开关开启时对“完全一致”单据自动完成（completeRecon 会移除记录并回写账单，dataSource 收敛后 effect 自然终止）
  useEffect(() => {
    if (!autoRecon || !reconHydrated) return;
    // 退货单不参与自动核对自动完成：对方退货单为镜像/补建副本，自匹配恒成立，须由采购商人工确认或按供方入账
    const targets = dataSource.filter(r => r.reconResult === 'matched' && !isReturnDoc(r));
    if (!targets.length) return;
    targets.forEach(r => completeRecon(r, 'auto', '系统自动核对'));
  }, [autoRecon, reconHydrated, dataSource, completeRecon]);

  const commitReconSnapshot = useCallback((records: any[], updatedAt: number) => {
    const owner = getOwner();
    const live = (Array.isArray(records) ? records : [])
      .filter(r => r && r.key && r.delisted !== true)
      .map(r => ({ ...r }));
    const baseline = new Map<string, { sig: string; version: number }>();
    live.forEach(r => {
      baseline.set(String(r.key), {
        sig: stableJson(r),
        version: Number((r as any)._rowVersion) || 0,
      });
    });
    reconBaselineRef.current = baseline;
    reconSinceRef.current = Math.max(0, Number(updatedAt) || 0);
    dataSourceRef.current = live;
    setDataSource(live);
    writeReconCache(reconRole, owner, live, reconSinceRef.current);
    cacheRoleReconciliationMirror(reconRole, owner, live);
    reconHydratedRef.current = true;
    setReconHydrated(true);
  }, [getOwner, reconRole]);

  const loadReconciliationFromServer = useCallback(async (showError = true): Promise<boolean> => {
    reconHydratedRef.current = false;
    setReconHydrated(false);
    await flushReconciliationOutbox();
    try {
      const data = await fetchReconciliationList(reconRole);
      commitReconSnapshot(data.list, data.updatedAt);
      setOfflineCache(false);
      return true;
    } catch (error: any) {
      console.warn('[reconciliation] 记录级加载失败:', error?.message || error);
      const cache = readReconCache(reconRole, getOwner());
      if (cache) commitReconSnapshot(cache.list, cache.updatedAt);
      else commitReconSnapshot([], 0);
      setOfflineCache(true);
      if (showError && Date.now() - offlineWarnAtRef.current > 60000) {
        offlineWarnAtRef.current = Date.now();
        message.warning('对账数据服务暂时不可用，当前使用本机缓存，恢复后会自动同步');
      }
      return false;
    }
  }, [commitReconSnapshot, getOwner, reconRole]);

  const pullReconciliationChanges = useCallback(async () => {
    if (!reconHydratedRef.current) return;
    try {
      const data = await fetchReconciliationChanges(reconRole, reconSinceRef.current);
      const current = dataSourceRef.current;
      const map = new Map(current.map(record => [record.key, record]));
      let changed = false;
      data.list.forEach(record => {
        if (!record?.key || record.delisted) return;
        if (hasPendingReconciliationKey(record.key)) return;
        const key = String(record.key);
        const prev = map.get(key);
        const version = Number(record._rowVersion) || 0;
        const next = prev && stableJson(prev) === stableJson(record)
          ? (Number((prev as any)._rowVersion) !== version ? { ...prev, _rowVersion: version } : prev)
          : { ...record };
        reconBaselineRef.current.set(key, { sig: stableJson(next), version });
        if (next !== prev) {
          map.set(key, next as ReconRecord);
          changed = true;
        }
      });
      data.deletes.forEach(key => {
        if (hasPendingReconciliationKey(key)) return;
        if (map.delete(key)) changed = true;
        reconBaselineRef.current.delete(key);
        reconPendingSigRef.current.delete(key);
      });
      reconSinceRef.current = Math.max(reconSinceRef.current, Number(data.updatedAt) || 0);
      if (changed) {
        const next = Array.from(map.values());
        dataSourceRef.current = next;
        setDataSource(next);
        const owner = getOwner();
        writeReconCache(reconRole, owner, next, reconSinceRef.current);
        cacheRoleReconciliationMirror(reconRole, owner, next);
      }
    } catch (error: any) {
      console.warn('[reconciliation] 增量同步失败:', error?.message || error);
    }
  }, [getOwner, reconRole]);

  useEffect(() => {
    void loadReconciliationFromServer();
  }, [loadReconciliationFromServer]);

  // 对账页依赖的账单已改走记录级接口，由 SyncGate 的 hydrateBusinessRecordsForPath 拉到本地镜像；
  // 镜像更新后只递增一个轻量 tick，让自动核对 effect 重新跑一次，不再订阅全站 sync-data-updated。
  const [billsRefreshTick, setBillsRefreshTick] = useState(0);
  useEffect(() => {
    let timer: any = null;
    const bump = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; setBillsRefreshTick(tick => tick + 1); }, 80);
    };
    const onStorage = (e: StorageEvent) => {
      const key = String(e.key || '');
      if (key.includes('customer_bill-detail_') || key.startsWith('purchaser_bills_')) bump();
    };
    window.addEventListener('bizdata-hydrated', bump);
    window.addEventListener('storage', onStorage);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('bizdata-hydrated', bump);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // 其它浏览器/另一端完成或修改对账记录时，只增量拉变化，不再整库下载。
  useEffect(() => {
    let timer: any = null;
    const onRemote = (e: Event) => {
      const key = String((e as CustomEvent)?.detail?.key || '');
      const legacyKey = key.startsWith('recon_db_') || key === 'recon_records';
      if (!key.startsWith('reconciliation_record:') && !legacyKey) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (legacyKey) void loadReconciliationFromServer(false);
        else void pullReconciliationChanges();
      }, 160);
    };
    window.addEventListener(REMOTE_UPDATE_EVENT, onRemote);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener(REMOTE_UPDATE_EVENT, onRemote);
    };
  }, [pullReconciliationChanges, loadReconciliationFromServer]);

  // 断线恢复或长时间后台回来时做一次增量兜底（15 秒冷却），不整库重拉。
  useEffect(() => {
    let lastAt = 0;
    const wake = () => {
      const now = Date.now();
      if (now - lastAt < 15000) return;
      lastAt = now;
      if (!reconHydratedRef.current) void loadReconciliationFromServer(false);
      else void pullReconciliationChanges();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') wake(); };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadReconciliationFromServer, pullReconciliationChanges]);

  // 记录级写入结果：只把版本号补回当前记录；若本地又有更新编辑，则推进 outbox 版本等待下一次保存。
  useEffect(() => {
    const updateList = (mutate: (map: Map<string, ReconRecord>) => boolean) => {
      const map = new Map(dataSourceRef.current.map(record => [record.key, record]));
      if (!mutate(map)) return;
      const next = Array.from(map.values());
      dataSourceRef.current = next;
      setDataSource(next);
      const owner = getOwner();
      writeReconCache(reconRole, owner, next, reconSinceRef.current);
      cacheRoleReconciliationMirror(reconRole, owner, next);
    };
    const onSaved = (e: Event) => {
      const applied = Array.isArray((e as CustomEvent)?.detail?.applied) ? (e as CustomEvent).detail.applied : [];
      if (applied.length === 0) return;
      updateList(map => {
        let changed = false;
        applied.forEach((item: any) => {
          const key = String(item?.key || '');
          const record = item?.record;
          const version = Number(item?.updatedAt) || 0;
          if (!key || !record) return;
          const savedSig = stableJson(record);
          reconBaselineRef.current.set(key, { sig: savedSig, version });
          reconSinceRef.current = Math.max(reconSinceRef.current, version);
          const local = map.get(key);
          if (!local) {
            reconPendingSigRef.current.delete(key);
            return;
          }
          const localSig = stableJson(local);
          if (localSig === savedSig) {
            reconPendingSigRef.current.delete(key);
            if (Number((local as any)._rowVersion) !== version) {
              map.set(key, { ...local, _rowVersion: version } as ReconRecord);
              changed = true;
            }
          } else {
            reconPendingSigRef.current.set(key, localSig);
            updatePendingReconciliationVersion(key, version);
            map.set(key, { ...local, _rowVersion: version } as ReconRecord);
            changed = true;
          }
        });
        return changed;
      });
    };
    const onConflict = (e: Event) => {
      const conflicts = Array.isArray((e as CustomEvent)?.detail?.conflicts) ? (e as CustomEvent).detail.conflicts : [];
      if (conflicts.length === 0) return;
      updateList(map => {
        let changed = false;
        conflicts.forEach((item: any) => {
          const key = String(item?.key || '');
          if (!key) return;
          reconPendingSigRef.current.delete(key);
          const current = item?.current;
          if (current && !current.delisted) {
            map.set(key, { ...current, key });
            reconBaselineRef.current.set(key, { sig: stableJson(current), version: Number(current._rowVersion) || 0 });
          } else {
            map.delete(key);
            reconBaselineRef.current.delete(key);
          }
          changed = true;
        });
        return changed;
      });
      message.warning('对账记录已被其他设备修改，当前内容已更新为服务器最新版本');
    };
    const onRejected = (e: Event) => {
      const rejected = Array.isArray((e as CustomEvent)?.detail?.rejected) ? (e as CustomEvent).detail.rejected : [];
      if (rejected.length === 0) return;
      rejected.forEach((item: any) => { if (item?.key) reconPendingSigRef.current.delete(String(item.key)); });
      message.error(rejected[0]?.reason || '对账记录保存被拒绝');
    };
    let syncWarnAt = 0;
    const onSyncError = () => {
      if (Date.now() - syncWarnAt < 15000) return;
      syncWarnAt = Date.now();
      message.warning('对账记录暂未同步到服务器，已进入自动重试队列');
    };
    window.addEventListener('reconciliation-saved', onSaved);
    window.addEventListener('reconciliation-conflict', onConflict);
    window.addEventListener('reconciliation-rejected', onRejected);
    window.addEventListener('reconciliation-sync-error', onSyncError);
    return () => {
      window.removeEventListener('reconciliation-saved', onSaved);
      window.removeEventListener('reconciliation-conflict', onConflict);
      window.removeEventListener('reconciliation-rejected', onRejected);
      window.removeEventListener('reconciliation-sync-error', onSyncError);
    };
  }, [getOwner, reconRole]);

  // 仅对真正变化的记录做单条/小批量写回；初次服务端快照不会反向再次上传。
  useEffect(() => {
    if (!reconHydratedRef.current) return;
    const gated = (r: ReconRecord) => (isPurchaser
      ? (r.initiator || 'supplier') === 'supplier'
      : r.initiator === 'purchaser');
    const changed: ReconRecord[] = [];
    dataSource.forEach(record => {
      if (!record?.key) return;
      if (!realTimeSync && gated(record) && !releasedSyncKeys.current.has(record.key)) return;
      const sig = stableJson(record);
      const baseline = reconBaselineRef.current.get(record.key);
      const pendingSig = reconPendingSigRef.current.get(record.key);
      if ((!baseline || baseline.sig !== sig) && pendingSig !== sig) {
        changed.push(record);
        reconPendingSigRef.current.set(record.key, sig);
      }
    });
    if (changed.length > 0) upsertRecords(changed);
  }, [dataSource, realTimeSync, reconHydrated, isPurchaser]);
  const [activeTab, setActiveTab] = useState<string>('all');
  const [searchText, setSearchText] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [resultFilter, setResultFilter] = useState<string>('');
  // 对方名称搜索（供应商平台=客户名称，采购商平台=供应商名称）：点击下拉候选列表，输入模糊检索
  const [cpFilter, setCpFilter] = useState('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);

  // 详情抽屉
  const [detailVisible, setDetailVisible] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<ReconRecord | null>(null);

  // 跨标签页同步对方反馈
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FEEDBACK_KEY) {
        if (feedbackVisible && selectedRecord) setFeedbackEntries(loadFeedbackThread(feedbackThreadId(selectedRecord)));
        setFeedbackTick(t => t + 1);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [feedbackVisible, selectedRecord]);

  // 剪切板粘贴图片 effect 移至 readImageFile 定义之后

  // 录入单据模态框
  const [entryVisible, setEntryVisible] = useState(false);
  const [entryForm] = Form.useForm();
  const [entryType, setEntryType] = useState<ReconType>('customer');

  // 手动对账
  const [manualReconVisible, setManualReconVisible] = useState(false);
  const [manualReconRecord, setManualReconRecord] = useState<ReconRecord | null>(null);

  // 手动关联采购账单（采购商平台：自动匹配不到时手动选择）
  const [linkVisible, setLinkVisible] = useState(false);
  const [linkRecord, setLinkRecord] = useState<ReconRecord | null>(null);
  const [linkBills, setLinkBills] = useState<any[]>([]);
  const [linkPick, setLinkPick] = useState<string>('');
  const emptyLinkSearch = { no: '', supplier: '', date: '', qty: '', amount: '' };
  const [linkSearch, setLinkSearch] = useState({ ...emptyLinkSearch });
  const [linkSearchApplied, setLinkSearchApplied] = useState({ ...emptyLinkSearch });

  // 当前账号可见的对账记录：以凭证（账号 → 公司编号）优先，名称（含改名链归一）兜底。
  // 改名/重复账号/快照滞后时不会再出现「供应商发来的对账单搜不到」
  const myProfile = useMemo(() => {
    const owner = getOwner();
    const u = registryUsers.find((x: any) => x.username === owner);
    return { username: owner, name: String(u?.companyName || '').trim(), no: String(u?.companyNo || '').trim() };
  }, [getOwner, registryUsers]);
  const myCompanyName = myProfile.name;
  const latestNameOf = useCallback((n?: string) => resolveLatestCompanyName(String(n || ''), ''), []);

  const isMineAsSupplier = useCallback((r: ReconRecord) => {
    // 注册表不可用窗口（大键缓存被淘汰）：分平台库键本身已蕴含角色归属
    // （recon_db_supplier_<owner> 内每行必以本公司为供方），此时不再按名称过滤以免大面积失配跳动
    if (!myProfile.name && !myProfile.no) return true;
    if (r.supplierUsername && r.supplierUsername === myProfile.username) return true;
    if (myProfile.name && !!r.supplierName && latestNameOf(r.supplierName) === latestNameOf(myProfile.name)) return true;
    if (!r.supplierUsername && myProfile.name && !!r.counterparty && latestNameOf(r.counterparty) === latestNameOf(myProfile.name)) return true;
    return false;
  }, [myProfile.username, myProfile.name, myProfile.no, latestNameOf]);

  const isMineAsPurchaser = useCallback((r: ReconRecord) => {
    if (!myProfile.name && !myProfile.no) return true; // 同上：库键归属即角色归属
    if (r.customerUsername && r.customerUsername === myProfile.username) return true;
    if (r.customerNo && myProfile.no && String(r.customerNo).trim() === myProfile.no) return true;
    if (myProfile.name && !!r.customerName && latestNameOf(r.customerName) === latestNameOf(myProfile.name)) return true;
    if (!r.customerUsername && !r.customerNo && myProfile.name && !!r.counterparty && latestNameOf(r.counterparty) === latestNameOf(myProfile.name)) return true;
    return false;
  }, [myProfile.username, myProfile.no, myProfile.name, latestNameOf]);

  // 采购商侧对账同样按供应商真实商品档案回填，历史记录无需依赖供应商先打开页面。
  const [supplierProductMasters, setSupplierProductMasters] = useState<Record<string, Map<string, any>>>({});
  const loadingSupplierProductsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isPurchaser) return;
    const owners = new Set<string>();
    dataSource.forEach(r => {
      if (!r || !isMineAsPurchaser(r) || r.source !== 'bill') return;
      const supplierOwner = String(r.supplierUsername || '').trim() || resolveSupplierOwnerOfEntry(r);
      if (supplierOwner) owners.add(supplierOwner);
    });
    owners.forEach(supplierOwner => {
      if (supplierProductMasters[supplierOwner] || loadingSupplierProductsRef.current.has(supplierOwner)) return;
      loadingSupplierProductsRef.current.add(supplierOwner);
      void loadSupplierProducts(supplierOwner)
        .then(list => {
          if (Array.isArray(list) && list.length > 0) {
            setSupplierProductMasters(prev => ({
              ...prev,
              [supplierOwner]: buildProductMasterIndex(list),
            }));
          }
        })
        .catch(() => { /* 无权读取/离线时继续使用对账记录自带字段 */ })
        .finally(() => {
          loadingSupplierProductsRef.current.delete(supplierOwner);
        });
    });
  }, [isPurchaser, dataSource, isMineAsPurchaser, registryUsers, supplierProductMasters]);

  const roleData = useMemo(() => dataSource.filter(r => (isPurchaser ? isMineAsPurchaser(r) : isMineAsSupplier(r))), [dataSource, isPurchaser, isMineAsPurchaser, isMineAsSupplier]);

  // 反馈数据只在记录/反馈变更时解析一次，表格渲染不再逐行读取 localStorage。
  const feedbackInfoMap = useMemo(() => {
    const out = new Map<string, { count: number; unseen: number }>();
    let threads: Record<string, FeedbackEntry[]> = {};
    let seenMap: Record<string, string> = {};
    try { threads = JSON.parse(localStorage.getItem(FEEDBACK_KEY) || '{}') || {}; } catch { threads = {}; }
    try { seenMap = JSON.parse(localStorage.getItem('recon_feedback_seen_' + mySide) || '{}') || {}; } catch { seenMap = {}; }
    roleData.forEach(record => {
      const tid = feedbackThreadId(record);
      const entries = Array.isArray(threads[tid]) ? threads[tid] : [];
      const seen = seenMap[tid] || '';
      const unseen = entries.filter(entry => entry.side !== mySide && entry.time > seen).length;
      out.set(record.key, { count: entries.length, unseen });
    });
    return out;
  }, [roleData, mySide, feedbackTick]);

  const diffAnalysisMap = useMemo(() => {
    const out = new Map<string, ReturnType<typeof analyzeReconDiff>>();
    roleData.forEach(record => {
      if (record.reconResult === 'pending') return;
      out.set(record.key, analyzeReconDiff({
        ourAmount: record.ourAmount,
        theirAmount: record.theirAmount,
        details: record.details,
        styleCompare: record.styleCompare,
      }));
    });
    return out;
  }, [roleData]);

  // 对方名称取值口径（与表格「对方名称」列一致）：采购商平台对方=供应商；供应商平台对方=客户（采购商发起的请求显示采购商公司）
  const cpNameOf = useCallback((r: ReconRecord) => String(
    (isPurchaser ? (r.supplierName || r.counterparty) : (r.initiator === 'purchaser' ? (r.customerName || r.counterparty) : r.counterparty)) || ''
  ).trim(), [isPurchaser]);
  // 搜索框下拉候选：本方全部对账记录的对方名称去重
  const cpOptions = useMemo(() => {
    const set = new Set<string>();
    roleData.forEach(r => { const n = cpNameOf(r); if (n) set.add(n); });
    return Array.from(set).map(n => ({ value: n }));
  }, [roleData, cpNameOf]);

  // 异常单据口径：对方反馈字段有信息（对方提交过反馈/不符原因），与「对方反馈」列计数同源
  const hasFeedbackInfo = useCallback((r: ReconRecord) => (feedbackInfoMap.get(r.key)?.count || 0) > 0, [feedbackInfoMap]);

  // ==================== 统计 ====================
  // 口径（与业务确认）：「已对账一致」= 金额一致的记录（含明细不一致者，与「明细差异」同时计数）；
  // 「对账完成率」= 已出对账结论（完全一致/明细差异/金额差异）÷ 全部单据，未入账/未匹配不计入分子。
  const stats = useMemo(() => {
    const total = roleData.length;
    const pending = roleData.filter(r => r.reconResult === 'pending').length;
    const fullMatched = roleData.filter(r => r.reconResult === 'matched').length;
    const detailDiff = roleData.filter(r => r.reconResult === 'detail_diff').length;
    const amountDiff = roleData.filter(r => r.reconResult === 'amount_diff').length;
    const matched = fullMatched + detailDiff; // 金额一致即计入
    const concluded = fullMatched + detailDiff + amountDiff; // 已出结论即完成
    const rate = total > 0 ? Math.round((concluded / total) * 100) : 0;
    return { total, pending, matched, detailDiff, amountDiff, rate };
  }, [roleData]);

  // ==================== 筛选 ====================
  const filteredData = useMemo(() => {
    // 角色过滤后的数据为基准（与统计/标签计数同口径）
    let data = roleData;
    // 客户对账→采购商发起；供应商对账→供应商发起（双平台统一按 initiator 区分）
    if (activeTab === 'customer') data = data.filter(r => (r.initiator || 'supplier') === 'purchaser');
    if (activeTab === 'supplier') data = data.filter(r => (r.initiator || 'supplier') !== 'purchaser');
    if (activeTab === 'pending') data = data.filter(r => r.reconResult === 'pending');
    if (activeTab === 'abnormal') data = data.filter(r => hasFeedbackInfo(r));

    return data.filter(item => {
      // 单据编号独立搜索框：仅按单据编号匹配（对方名称由独立搜索框负责）
      const matchSearch = !searchText ||
        item.docNo.toLowerCase().includes(searchText.toLowerCase());
      const matchType = !typeFilter || (typeFilter === 'customer' ? (item.initiator || 'supplier') === 'purchaser' : (item.initiator || 'supplier') !== 'purchaser');
      const matchResult = !resultFilter || item.reconResult === resultFilter;
      const cpKw = cpFilter.trim();
      const matchCp = !cpKw || cpNameOf(item).includes(cpKw);
      return matchSearch && matchType && matchResult && matchCp;
    });
  }, [roleData, activeTab, searchText, typeFilter, resultFilter, cpFilter, cpNameOf, hasFeedbackInfo]);

  // 采购商平台：按单据编号自动匹配采购账单，核对明细与总金额（款式编码汇总核对数量）
  useEffect(() => {
    if (!isPurchaser) return;
    const owner = getOwner();
    let bills: any[] = [];
    try { bills = JSON.parse(localStorage.getItem('purchaser_bills_' + owner) || '[]'); } catch { /* ignore */ }
    if (!Array.isArray(bills)) bills = [];
    const billsByKey = new Map<string, any>();
    const billsByDoc = new Map<string, any[]>();
    const billsByAux = new Map<string, any[]>();
    bills.forEach((bill: any) => {
      if (!bill) return;
      if (bill.key) billsByKey.set(String(bill.key), bill);
      const docNo = String(bill.outboundNo || '').trim();
      if (docNo) {
        if (!billsByDoc.has(docNo)) billsByDoc.set(docNo, []);
        billsByDoc.get(docNo)!.push(bill);
      }
      const auxNo = String(bill.auxDocNo || '').trim();
      if (auxNo) {
        if (!billsByAux.has(auxNo)) billsByAux.set(auxNo, []);
        billsByAux.get(auxNo)!.push(bill);
      }
    });
    const billUpdates = new Map<string, { reconcileResult: string; diffNote: string; auxDocNo?: string }>();
    let changed = false;
    // 逐键更新映射：最终用函数式 setDataSource 应用，避免同提交内自动对账删除的记录被直接值覆盖复活
    const updMap = new Map<string, ReconRecord>();
    dataSource.forEach(r => {
      // 归属判定与列表同口径（账号/公司编号/名称含改名链归一），改名或重复账号不影响自动核对
      if (!isMineAsPurchaser(r) || r.source !== 'bill') return r;
      // 采购商发起的对账请求：供方数据未回填前不参与本方自动核对
      if (r.initiator === 'purchaser' && (Number(r.ourAmount) || 0) === 0) return r;
      // 对方校验：采购账单的供应商须与本对账记录的供应商一致，避免同号跨供应商误匹配（凭证优先：账号一致即通过，名称快照改名滞后不影响）
      const cpSupplier = String(r.supplierName || (r.initiator === 'purchaser' ? r.counterparty : '') || '').trim();
      const sameCp = (b: any) => !cpSupplier || String(b.supplier || '').trim() === cpSupplier || latestNameOf(b.supplier || '') === latestNameOf(cpSupplier) || (!!r.supplierUsername && b.supplierUsername === r.supplierUsername);
      // 匹配采购账单：凭证优先（采购商发起时 orderNo 即本方账单 key；其次 matchedBillKey），
      // 单号/辅助单号回退仅当同号唯一；重复时不链（留待手动关联），避免两张同号单误链同一张
      const byOrderNo = r.orderNo ? billsByKey.get(String(r.orderNo)) : undefined;
      const byMatchedKey = r.matchedBillKey ? billsByKey.get(String(r.matchedBillKey)) : undefined;
      const byCredential = (byOrderNo && sameCp(byOrderNo) ? byOrderNo : undefined)
        || (byMatchedKey && sameCp(byMatchedKey) ? byMatchedKey : undefined);
      const docKey = String(r.docNo || '').trim();
      const docHits = docKey ? (billsByDoc.get(docKey) || []).filter(sameCp) : [];
      const auxHits = docKey ? (billsByAux.get(docKey) || []).filter(sameCp) : [];
      const bill = byCredential
        || (docHits.length === 1 ? docHits[0] : undefined)
        || (auxHits.length === 1 ? auxHits[0] : undefined);
      const supplierOwner = String(r.supplierUsername || '').trim() || resolveSupplierOwnerOfEntry(r);
      const supplierMaster = supplierOwner ? supplierProductMasters[supplierOwner] : undefined;
      if (!bill) {
        const details = (r.details || []).map(d => {
          const meta = resolveProductItemMeta({
            ...d,
            productCode: d.itemNo || '',
            styleCode: d.styleCode || '',
            shortName: d.itemName || '',
          }, supplierMaster);
          return { ...d, styleCode: meta.styleCode, itemName: meta.productName };
        });
        const upd: ReconRecord = { ...r, customerUsername: r.customerUsername || owner, matchedBillKey: undefined, theirAmount: 0, theirEntryDate: '-', details, reconResult: 'pending', diffDesc: '未匹配到采购账单，可手动关联单据' };
        if (stableJson(upd) !== stableJson(r)) { changed = true; updMap.set(r.key, upd); return upd; }
        return r;
      }
      const billItems: any[] = Array.isArray(bill.items) ? bill.items : [];
      const theirAmount = Number(bill.totalAmount) || billItems.reduce((s, it) => s + (Number(it.quantity) || 0) * (Number(it.unitPrice) || 0), 0);
      // 商品级明细核对
      const theirByCode = new Map<string, { qty: number; price: number; styleCode: string; productName: string }>();
      billItems.forEach(it => {
        const code = String(it.productCode || '').trim() || String(it.styleCode || '').trim();
        if (!code) return;
        const meta = resolveProductItemMeta({
          ...it,
          productCode: code,
          styleCode: it.styleCode || '',
          shortName: it.productName || it.shortName || '',
        }, supplierMaster);
        const cur = theirByCode.get(code) || {
          qty: 0,
          price: Number(it.unitPrice ?? it.price) || 0,
          styleCode: meta.styleCode,
          productName: meta.productName,
        };
        cur.qty += Number(it.quantity) || 0;
        if (!cur.styleCode) cur.styleCode = meta.styleCode;
        if (!cur.productName) cur.productName = meta.productName;
        theirByCode.set(code, cur);
      });
      const details: ReconDetailItem[] = (r.details || []).map(d => {
        const t = theirByCode.get(d.itemNo);
        const theirQty = t?.qty || 0;
        const theirPrice = t?.price || 0;
        const existingName = String(d.itemName || '').trim();
        const sourceName = existingName && existingName !== d.itemNo ? existingName : (t?.productName || '');
        const meta = resolveProductItemMeta({
          productCode: d.itemNo,
          styleCode: d.styleCode || t?.styleCode || '',
          shortName: sourceName,
        }, supplierMaster);
        return {
          ...d,
          styleCode: meta.styleCode,
          itemName: meta.productName,
          theirQty,
          theirPrice,
          theirSubTotal: theirQty * theirPrice,
          match: theirQty === d.ourQty && theirPrice === d.ourPrice,
        };
      });
      theirByCode.forEach((t, code) => {
        if (!(r.details || []).some(d => d.itemNo === code)) {
          details.push({
            itemNo: code,
            itemName: t.productName,
            styleCode: t.styleCode,
            ourQty: 0,
            theirQty: t.qty,
            ourPrice: 0,
            theirPrice: t.price,
            ourSubTotal: 0,
            theirSubTotal: t.qty * t.price,
            match: false,
          });
        }
      });
      // 款式编码汇总核对：双方按款式汇总数量与加权平均单价
      const styleCompare = buildReconStyleCompare(
        details.map(d => ({ styleCode: d.styleCode || '', qty: d.ourQty, price: d.ourPrice })),
        details.map(d => ({ styleCode: d.styleCode || '', qty: d.theirQty, price: d.theirPrice })),
      );
      const analysis = analyzeReconDiff({
        ourAmount: Number(r.ourAmount) || 0,
        theirAmount,
        details,
        styleCompare,
      });
      const reconResult: ReconResult = analysis.amountEqual && analysis.detailsEqual
        ? 'matched'
        : (analysis.amountEqual ? 'detail_diff' : 'amount_diff');
      const diffDesc = analysis.summary;
      const upd: ReconRecord = { ...r, customerUsername: r.customerUsername || owner, matchedBillKey: bill.key, theirAmount, theirEntryDate: bill.date || '-', details, styleCompare, reconResult, diffDesc };
      const finalStates = ['已对账', '按供方入账', '不相符', '已发起对账'];
      if (bill.key && !finalStates.includes(String(bill.reconcileResult || ''))) {
        const billPatch = {
          reconcileResult: reconResult === 'matched' ? '一致' : '不一致',
          diffNote: diffDesc,
          auxDocNo: r.docNo || '',
        };
        const nextBill = { ...bill, ...billPatch };
        if (stableJson(nextBill) !== stableJson(bill)) billUpdates.set(bill.key, billPatch);
      }
      if (stableJson(upd) !== stableJson(r)) { changed = true; updMap.set(r.key, upd); return upd; }
      return r;
    });
    // 核对结果回写采购账单（对账结果/差异说明）；终态（已对账/按供方入账/不相符）不被自动核对覆盖
    if (billUpdates.size > 0) {
      try {
        const nextBills = bills.map(b => {
          if (!billUpdates.has(b.key)) return b;
          return { ...b, ...billUpdates.get(b.key) };
        });
        localStorage.setItem('purchaser_bills_' + owner, JSON.stringify(nextBills));
      } catch { /* ignore */ }
    }
    if (changed) setDataSource(prev => {
      let any = false;
      const next = prev.map(x => {
        const upd = updMap.get(x.key);
        if (!upd || stableJson(upd) === stableJson(x)) return x;
        any = true;
        return upd;
      });
      return any ? next : prev;
    });
  }, [isPurchaser, dataSource, getOwner, myCompanyName, isMineAsPurchaser, supplierProductMasters, billsRefreshTick]);

  // 供应商平台：按账单凭据回填本方数据并核验；同时修正历史记录里按编码前缀误判的款式/名称
  useEffect(() => {
    if (isPurchaser) return;
    const owner = getOwner();
    let rows: any[] = [];
    try { rows = JSON.parse(localStorage.getItem(`pageData_customer_bill-detail_${owner}`) || '[]'); } catch { /* ignore */ }
    if (!Array.isArray(rows)) rows = [];
    const rowsById = new Map<string, any>();
    const rowsByOutbound = new Map<string, any[]>();
    const rowsByAux = new Map<string, any[]>();
    rows.forEach((row: any) => {
      if (!row) return;
      if (row.id) rowsById.set(String(row.id), row);
      const outboundNo = String(row.outboundNo || '').trim();
      if (outboundNo) {
        if (!rowsByOutbound.has(outboundNo)) rowsByOutbound.set(outboundNo, []);
        rowsByOutbound.get(outboundNo)!.push(row);
      }
      const auxNo = String(row.auxDocNo || '').trim();
      if (auxNo) {
        if (!rowsByAux.has(auxNo)) rowsByAux.set(auxNo, []);
        rowsByAux.get(auxNo)!.push(row);
      }
    });
    const rowUpdates = new Map<string, { auxDocNo: string }>();
    let changed = false;
    // 逐键更新映射：函数式应用，保留同提交内自动对账的删除结果
    const updMap = new Map<string, ReconRecord>();
    dataSource.forEach(r => {
      if (r.source !== 'bill' || !isMineAsSupplier(r)) return r;
      // 对方校验：供应商账单明细的采购商须与本对账记录的采购商一致，避免同号跨采购商误匹配
      // （凭证优先：账号/公司编号一致即通过，名称按改名链归一后比较）
      const cpCustomer = String(r.customerName || '').trim();
      const sameCp = (x: any) => !cpCustomer
        || latestNameOf(x.customerName || '') === latestNameOf(cpCustomer)
        || (!!r.customerUsername && x.customerUsername === r.customerUsername)
        || (!!r.customerNo && x.customerNo === r.customerNo);
      // 匹配供应商账单明细：凭证优先 orderNo/id 精确；单号/辅助单号回退仅当同号唯一，
      // 重复时不链（留待手动关联），避免两张同号行误链同一行
      const byIdRaw = r.orderNo ? rowsById.get(String(r.orderNo)) : undefined;
      const byId = byIdRaw && sameCp(byIdRaw) ? byIdRaw : undefined;
      const docKey = String(r.docNo || '').trim();
      const docHits = docKey ? (rowsByOutbound.get(docKey) || []).filter(sameCp) : [];
      const auxHits = docKey ? (rowsByAux.get(docKey) || []).filter(sameCp) : [];
      const row = byId
        || (docHits.length === 1 ? docHits[0] : undefined)
        || (auxHits.length === 1 ? auxHits[0] : undefined);
      if (!row) return r;
      const rowItems: any[] = (Array.isArray(row.items) ? row.items : []).map((it: any) => {
        const meta = resolveProductItemMeta({
          ...it,
          productCode: it.productCode || it.code || '',
          shortName: it.productName || it.shortName || '',
        }, productMaster);
        return {
          ...it,
          productCode: meta.productCode,
          styleCode: meta.styleCode,
          productName: meta.productName,
          shortName: meta.productName,
          color: meta.color,
          spec: meta.spec,
          unit: meta.unit,
        };
      });
      const ourByCode = new Map<string, { qty: number; price: number; styleCode: string; productName: string }>();
      rowItems.forEach(it => {
        const code = String(it.productCode || '').trim() || String(it.styleCode || '').trim();
        if (!code) return;
        const cur = ourByCode.get(code) || {
          qty: 0,
          price: Number(it.price ?? it.unitPrice) || 0,
          styleCode: String(it.styleCode || ''),
          productName: String(it.productName || ''),
        };
        cur.qty += Number(it.quantity) || 0;
        if (!cur.styleCode) cur.styleCode = String(it.styleCode || '');
        if (!cur.productName) cur.productName = String(it.productName || '');
        ourByCode.set(code, cur);
      });
      const details: ReconDetailItem[] = (r.details || []).map(d => {
        const o = ourByCode.get(d.itemNo);
        const ourQty = o?.qty || 0;
        const ourPrice = o?.price || 0;
        const meta = resolveProductItemMeta({
          ...d,
          productCode: d.itemNo || '',
          styleCode: d.styleCode || o?.styleCode || '',
          shortName: o?.productName || d.itemName || '',
        }, productMaster);
        return {
          ...d,
          styleCode: meta.styleCode,
          itemName: meta.productName,
          ourQty,
          ourPrice,
          ourSubTotal: ourQty * ourPrice,
          match: ourQty === d.theirQty && ourPrice === d.theirPrice,
        };
      });
      ourByCode.forEach((o, code) => {
        if (!(r.details || []).some(d => d.itemNo === code)) {
          details.push({
            itemNo: code,
            styleCode: o.styleCode,
            itemName: o.productName,
            ourQty: o.qty,
            theirQty: 0,
            ourPrice: o.price,
            theirPrice: 0,
            ourSubTotal: o.qty * o.price,
            theirSubTotal: 0,
            match: false,
          });
        }
      });
      const ourAmount = Math.round((Number(row.totalAmount) || rowItems.reduce((s: number, it: any) => s + (Number(it.quantity) || 0) * (Number(it.price ?? it.unitPrice) || 0), 0)) * 100) / 100;
      const styleCompare = buildReconStyleCompare(
        details.map(d => ({ styleCode: d.styleCode || '', qty: d.ourQty, price: d.ourPrice })),
        details.map(d => ({ styleCode: d.styleCode || '', qty: d.theirQty, price: d.theirPrice })),
      );
      const analysis = analyzeReconDiff({
        ourAmount,
        theirAmount: Number(r.theirAmount) || 0,
        details,
        styleCompare,
      });
      const reconResult: ReconResult = analysis.amountEqual && analysis.detailsEqual
        ? 'matched'
        : (analysis.amountEqual ? 'detail_diff' : 'amount_diff');
      const diffDesc = analysis.summary;
      const upd: ReconRecord = { ...r, orderNo: row.id || r.orderNo, ourAmount, ourEntryDate: row.outboundDate || r.ourEntryDate, details, styleCompare, reconResult, diffDesc };
      if (String(row.auxDocNo || '').trim() !== String(r.docNo || '').trim()) {
        rowUpdates.set(row.id || row.key, { auxDocNo: r.docNo || '' });
      }
      if (stableJson(upd) !== stableJson(r)) { changed = true; updMap.set(r.key, upd); return upd; }
      return r;
    });
    // 辅助单据号回写供应商账单明细
    if (rowUpdates.size > 0) {
      try {
        localStorage.setItem(`pageData_customer_bill-detail_${owner}`, JSON.stringify(rows.map(row => {
          const upd = rowUpdates.get(row.id || row.key);
          return upd ? { ...row, ...upd } : row;
        })));
      } catch { /* ignore */ }
    }
    if (changed) setDataSource(prev => {
      let any = false;
      const next = prev.map(x => {
        const upd = updMap.get(x.key);
        if (!upd || stableJson(upd) === stableJson(x)) return x;
        any = true;
        return upd;
      });
      return any ? next : prev;
    });
  }, [isPurchaser, dataSource, getOwner, isMineAsSupplier, latestNameOf, productMaster, billsRefreshTick]);

  // ==================== 操作函数 ====================

  /** 查看详情 */
  const handleView = useCallback((record: ReconRecord) => {
    setSelectedRecord(record);
    setDetailVisible(true);
  }, []);

  // 自动核对/主数据回填会更新 dataSource；弹窗已打开时同步最新记录，避免继续显示旧的款式和名称。
  useEffect(() => {
    if (!detailVisible || !selectedRecord) return;
    const latest = dataSource.find(r => r.key === selectedRecord.key);
    if (latest && latest !== selectedRecord) setSelectedRecord(latest);
  }, [dataSource, detailVisible, selectedRecord]);

  /** 采购商：确认入账（仅金额一致可确认；确认后采购账单对账结果→已对账） */
  const handleConfirmEntry = useCallback((r: ReconRecord) => {
    const analysis = analyzeReconDiff({
      ourAmount: r.ourAmount,
      theirAmount: r.theirAmount,
      details: r.details,
      styleCompare: r.styleCompare,
    });
    // 特例：总额、数量、货号都一致，仅行级明细（如单价）不同。
    // 金额相等说明整体已核对平衡，允许查看具体差异后人工确认完整对账。
    const canConfirmDetailOnly = r.reconResult === 'detail_diff' && analysis.canConfirmComplete;
    if (r.reconResult !== 'matched' && !canConfirmDetailOnly) {
      // 拦截弹窗：「知道了」左侧提供「查看明细」直达明细弹窗（内含按供方账单入账/账单不符操作）
      let inst: ReturnType<typeof Modal.warning> | null = null;
      inst = Modal.warning({
        title: '无法确认入账',
        content: `当前对账结果为“${resultLabel[r.reconResult]}”，仅“金额一致”的单据可确认无误；存在差异时请在查看明细中使用“按供方账单入账”或标记“账单不符”。`,
        centered: true,
        width: 400,
        footer: (
          <div style={{ textAlign: 'right' }}>
            <Button style={{ marginRight: 8 }} onClick={() => { inst?.destroy(); handleView(r); }}>查看明细</Button>
            <Button type="primary" onClick={() => inst?.destroy()}>知道了</Button>
          </div>
        ),
      });
      return;
    }
    const finishEntryConfirm = () => {
      const bills = loadBills();
      const idx = findBillIndex(bills, r);
      if (idx >= 0) {
        bills[idx] = normalizeBillPriceLock({
          ...bills[idx], reconcileResult: '已对账', diffNote: '', purchaserReconciler: operatorName,
        }, 'purchaser');
        saveBills(bills);
      }
      const now = new Date();
      const nowStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      setDataSource(prev => prev.map(x => (x.key === r.key ? { ...x, confirmedBy: operatorName, confirmedAt: nowStr } : x)));
      completeRecon(r, 'confirm', operatorName);
      message.success(`单据 ${r.docNo} 已完成对账，采购账单对账结果更新为"已对账"`);
    };
    if (canConfirmDetailOnly) {
      const ourLabel = isPurchaser ? '供应商' : '本方';
      const theirLabel = isPurchaser ? '采购商' : '对方';
      Modal.confirm({
        title: '确认完整对账',
        width: 560,
        centered: true,
        content: (
          <div>
            <p>单据 <strong>{r.docNo}</strong> 的金额、数量、货号一致，但以下明细不一致：</p>
            <ul style={{ paddingLeft: 18, margin: '8px 0', color: '#cf1322' }}>
              {analysis.issues.map((issue, index) => (
                <li key={`${issue.kind}-${issue.kind === 'styleQty' ? issue.styleCode : issue.itemNo}-${index}`}>
                  {formatReconDiffIssue(issue, { ourLabel, theirLabel })}
                </li>
              ))}
            </ul>
            <p style={{ marginBottom: 0 }}>是否确认完整对账？确认后该单据将标记为已完成对账。</p>
          </div>
        ),
        okText: '确定对账',
        cancelText: '取消',
        onOk: finishEntryConfirm,
      });
      return;
    }
    Modal.confirm({
      title: '确认入账',
      content: '是否确认无误完成对账？',
      okText: '确认',
      cancelText: '取消',
      onOk: finishEntryConfirm,
    });
  }, [resultLabel, loadBills, saveBills, findBillIndex, operatorName, completeRecon, handleView, isPurchaser]);

  /** 采购商：账单不符 → 打开账目不符弹窗（原因选项+自定义+备注+图片） */
  const handleBillMismatch = useCallback((r: ReconRecord) => {
    setMismatchRecord(r);
    setMismatchReasons([]);
    setMismatchNote('');
    setMismatchImage('');
    setMismatchVisible(true);
  }, []);

  /** 账目不符弹窗提交：标记不相符 + 原因写入对方反馈（供应商同步可见） */
  const handleMismatchSubmit = useCallback(() => {
    if (!mismatchRecord) return;
    if (mismatchReasons.length === 0 && !mismatchNote.trim()) { message.warning('请选择不符原因或填写备注说明'); return; }
    const r = mismatchRecord;
    releaseSync(r.key);
    const bills = loadBills();
    const idx = findBillIndex(bills, r);
    const diffText = [mismatchReasons.join('、'), mismatchNote.trim()].filter(Boolean).join('：') || '账单不符';
    if (idx >= 0) {
      bills[idx] = { ...bills[idx], reconcileResult: '不相符', diffNote: diffText, purchaserReconciler: operatorName };
      saveBills(bills);
    }
    // 同步供应商账单明细差异说明与对账人
    try {
      const supOwner = r.supplierUsername || '';
      if (supOwner) {
        const key = `pageData_customer_bill-detail_${supOwner}`;
        const rows: any[] = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(rows)) {
          const sIdx = rows.findIndex(x => (!!r.orderNo && x.id === r.orderNo) || (!!x.outboundNo && String(x.outboundNo).trim() === String(r.docNo || '').trim()));
          if (sIdx >= 0) {
            rows[sIdx] = { ...rows[sIdx], reconResult: '不相符', diffDesc: diffText, purchaserReconPerson: operatorName };
            localStorage.setItem(key, JSON.stringify(rows));
          }
        }
      }
    } catch { /* ignore */ }
    const entries = loadFeedbackThread(feedbackThreadId(r));
    entries.push({ id: `fb-${Date.now()}`, side: 'purchaser', author: operatorName, reasons: mismatchReasons, note: mismatchNote.trim(), images: mismatchImage ? [mismatchImage] : [], time: new Date().toISOString() });
    saveFeedbackThread(feedbackThreadId(r), entries);
    setMismatchVisible(false);
    setFeedbackTick(t => t + 1);
    message.success(`单据 ${r.docNo} 已标记为"不相符"，不符原因已反馈给供应商`);
  }, [mismatchRecord, mismatchReasons, mismatchNote, mismatchImage, loadBills, saveBills, findBillIndex, operatorName]);

  // ==================== 对方反馈 ====================
  const readImageFile = useCallback((file: File, setter: (v: string) => void) => {
    compressImageFile(file).then(dataUrl => setter(dataUrl)).catch(() => message.error('图片处理失败'));
  }, []);

  // 剪切板粘贴图片：对方反馈/账目不符弹窗打开时 Ctrl+V 直接粘贴截图
  useEffect(() => {
    if (!feedbackVisible && !mismatchVisible) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.startsWith('image/')) {
          const file = items[i].getAsFile();
          if (file) {
            e.preventDefault();
            readImageFile(file, feedbackVisible ? setFeedbackImage : setMismatchImage);
            message.success('已粘贴剪切板图片');
          }
          break;
        }
      }
    };
    window.addEventListener('paste', onPaste as EventListener);
    return () => window.removeEventListener('paste', onPaste as EventListener);
  }, [feedbackVisible, mismatchVisible, readImageFile]);

  const openFeedback = useCallback((r: ReconRecord) => {
    // 同步选中记录：弹窗标题/提交按钮依赖 selectedRecord（表格列入口未经过查看明细）
    setSelectedRecord(r);
    setFeedbackEntries(loadFeedbackThread(feedbackThreadId(r)));
    setFeedbackReasons([]);
    setFeedbackNote('');
    setFeedbackImage('');
    setFeedbackVisible(true);
    setFeedbackSeen(mySide, feedbackThreadId(r));
    setFeedbackTick(t => t + 1);
  }, [mySide]);

  const submitFeedback = useCallback((r: ReconRecord) => {
    if (feedbackReasons.length === 0 && !feedbackNote.trim() && !feedbackImage) { message.warning('请填写反馈内容（原因/备注/图片任一）'); return; }
    releaseSync(r.key);
    const entries = loadFeedbackThread(feedbackThreadId(r));
    entries.push({ id: `fb-${Date.now()}`, side: mySide, author: operatorName, reasons: feedbackReasons, note: feedbackNote.trim(), images: feedbackImage ? [feedbackImage] : [], time: new Date().toISOString() });
    saveFeedbackThread(feedbackThreadId(r), entries);
    setFeedbackEntries(entries);
    setFeedbackReasons([]);
    setFeedbackNote('');
    setFeedbackImage('');
    setFeedbackSeen(mySide, feedbackThreadId(r));
    setFeedbackTick(t => t + 1);
    message.success('反馈已提交，对方平台同步可见');
  }, [feedbackReasons, feedbackNote, feedbackImage, mySide, operatorName]);

  /** 采购商：按供方账单入账（不一致→用供方明细覆盖采购账单明细；本方未入账→自动新增采购账单） */
  const handleEntryBySupplier = useCallback((r: ReconRecord) => {
    const supItems = (r.details || [])
      .filter(d => (Number(d.ourQty) || 0) > 0 || (Number(d.ourPrice) || 0) > 0)
      .map(d => ({
        styleCode: String(d.itemNo || '').split('-')[0],
        productCode: d.itemNo || '',
        color: '',
        spec: '',
        quantity: Number(d.ourQty) || 0,
        unitPrice: Number(d.ourPrice) || 0,
        amount: Number(d.ourSubTotal) || 0,
      }));
    if (supItems.length === 0) {
      // 采购商发起且对方未入账时，提示联系供应商关联账单
      if (r.initiator === 'purchaser' && r.reconResult === 'pending') {
        Modal.warning({
          title: '未查询到供应商账单',
          content: (
            <div style={{ height: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
              <span style={{ fontSize: 14, lineHeight: '24px' }}>未查询到供应商账单，请联系供应商关联账单后再操作。</span>
            </div>
          ),
          centered: true,
          width: 400,
          okText: '知道了',
        });
      } else {
        message.warning('供方账单中没有可入账的明细');
      }
      return;
    }
    const totalQty = supItems.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0);
    const bills = loadBills();
    const idx = findBillIndex(bills, r);
    if (idx >= 0) {
      const curSupRec = bills[idx].supplierReconciler || '';
      bills[idx] = normalizeBillPriceLock({
        ...bills[idx],
        items: supItems,
        totalQty,
        totalAmount: r.ourAmount,
        reconcileResult: '按供方入账',
        diffNote: '按供方入账',
        purchaserReconciler: operatorName,
        supplierReconciler: (curSupRec && curSupRec !== r.supplierName) ? curSupRec : (resolveSupplierPerson(r) || curSupRec),
        _priceLock: null,
      }, 'purchaser');
      saveBills(bills);
      completeRecon(r, 'entryBySupplier', operatorName);
      message.success(`已按供方账单入账：采购账单 ${bills[idx].outboundNo || r.docNo} 的商品明细与金额已更新`);
    } else {
      const newBill: any = {
        key: `bill-recon-${Date.now()}`,
        outboundNo: r.docNo,
        prefix: '',
        supplier: r.supplierName || r.counterparty,
        date: new Date().toISOString().slice(0, 10),
        items: supItems,
        images: [],
        purchaserImages: [],
        recorder: operatorName,
        totalQty,
        totalAmount: r.ourAmount,
        reconcileResult: '按供方入账',
        diffNote: '',
        supplierReconciler: resolveSupplierPerson(r),
        purchaserReconciler: operatorName,
        supplierImages: [],
      };
      bills.push(normalizeBillPriceLock(newBill, 'purchaser'));
      saveBills(bills);
      setDataSource(prev => prev.map(x => (x.key === r.key ? { ...x, matchedBillKey: newBill.key } : x)));
      completeRecon(r, 'entryBySupplier', operatorName);
      message.success(`已按供方账单入账：采购账单 ${r.docNo} 已新增`);
    }
  }, [loadBills, saveBills, findBillIndex, operatorName, completeRecon, resolveSupplierPerson]);

  /** 录入新单据 */
  const handleEntry = useCallback((type: ReconType) => {
    setEntryType(type);
    entryForm.resetFields();
    setEntryVisible(true);
  }, [entryForm]);

  const handleEntryConfirm = useCallback(() => {
    entryForm.validateFields().then(values => {
      const now = new Date().toISOString().split('T')[0];
      const newKey = String(Date.now());

      // 构建明细
      const details: ReconDetailItem[] = (values.items || []).map((item: any, idx: number) => ({
        itemNo: item.itemNo || `ITEM-${idx + 1}`,
        itemName: item.itemName || '',
        ourQty: item.ourQty || 0,
        theirQty: 0,
        ourPrice: item.ourPrice || 0,
        theirPrice: 0,
        ourSubTotal: (item.ourQty || 0) * (item.ourPrice || 0),
        theirSubTotal: 0,
        match: false,
      }));

      const ourAmount = details.reduce((sum, d) => sum + d.ourSubTotal, 0);
      const docPrefix = entryType === 'customer' ? 'SO' : 'PO';
      const docNum = String(Math.floor(Math.random() * 9000) + 1000);

      const newRecord: ReconRecord = {
        key: newKey,
        docNo: `${docPrefix}-${now.replace(/-/g, '')}-${docNum}`,
        reconType: entryType,
        counterparty: values.counterparty,
        counterpartyCode: entryType === 'customer' ? `CUST-${docNum}` : `SUPP-${docNum}`,
        initiator: mySide,
        ourAmount,
        theirAmount: 0,
        reconResult: 'pending',
        diffDesc: '等待对方入账',
        date: now,
        ourEntryDate: now,
        theirEntryDate: '-',
        details,
        source: 'entry',
        ...(entryType === 'customer' ? { supplierUsername: getOwner() } : { customerUsername: getOwner() }),
      };

      setDataSource(prev => [newRecord, ...prev]);
      message.success(`单据 ${newRecord.docNo} 已录入，等待${entryType === 'customer' ? '客户' : '供应商'}确认入账`);
      setEntryVisible(false);
      entryForm.resetFields();
    });
  }, [entryForm, entryType, getOwner]);

  /** 模拟客户/供应商入账 */
  const handleSimulateEntry = useCallback((record: ReconRecord) => {
    if (record.theirAmount > 0) {
      message.warning('该单据对方已入账，无需重复操作');
      return;
    }

    Modal.confirm({
      title: `模拟${record.reconType === 'customer' ? '客户' : '供应商'}入账`,
      icon: <SwapOutlined style={{ color: PRIMARY }} />,
      content: (
        <div>
          <p>将模拟 <strong>{record.counterparty}</strong> 对单据 <strong>{record.docNo}</strong> 进行入账操作。</p>
          <p>系统将自动以单据编号 <strong>{record.docNo}</strong> 进行金额比对。</p>
          <p style={{ color: '#666', fontSize: 13 }}>
            入账金额将参考本单金额（¥{record.ourAmount.toLocaleString()}），
            模拟场景下可能产生金额一致、金额差异、或明细差异三种结果。
          </p>
        </div>
      ),
      okText: '确认入账',
      cancelText: '取消',
      width: 520,
      onOk: () => {
        // 模拟：80%概率金额一致，10%金额差异，10%明细差异
        const rand = Math.random();
        let theirAmount: number;
        let updatedDetails: ReconDetailItem[];

        if (rand < 0.7) {
          // 金额完全一致
          theirAmount = record.ourAmount;
          updatedDetails = record.details.map(d => ({
            ...d,
            theirQty: d.ourQty,
            theirPrice: d.ourPrice,
            theirSubTotal: d.ourSubTotal,
            match: true,
          }));
        } else if (rand < 0.85) {
          // 金额一致但明细不一致
          theirAmount = record.ourAmount;
          updatedDetails = record.details.map((d, i) => {
            if (i === record.details.length - 1) {
              const newQty = Math.max(1, d.ourQty - Math.floor(Math.random() * 5));
              return { ...d, theirQty: newQty, theirSubTotal: newQty * d.ourPrice, match: false };
            }
            return { ...d, theirQty: d.ourQty, theirPrice: d.ourPrice, theirSubTotal: d.ourSubTotal, match: true };
          });
        } else {
          // 金额不一致
          const variance = Math.floor(record.ourAmount * (0.02 + Math.random() * 0.08));
          theirAmount = record.ourAmount - variance;
          updatedDetails = record.details.map((d, i) => {
            if (i === 0) {
              const newPrice = Math.floor(d.ourPrice * 0.95);
              return { ...d, theirPrice: newPrice, theirSubTotal: d.ourQty * newPrice, match: false };
            }
            return { ...d, theirQty: d.ourQty, theirPrice: d.ourPrice, theirSubTotal: d.ourSubTotal, match: true };
          });
        }
        const analysis = analyzeReconDiff({ ourAmount: record.ourAmount, theirAmount, details: updatedDetails });
        const reconResult: ReconResult = analysis.amountEqual && analysis.detailsEqual
          ? 'matched'
          : (analysis.amountEqual ? 'detail_diff' : 'amount_diff');
        const diffDesc = analysis.summary;

        const now = new Date().toISOString();
        setDataSource(prev => prev.map(item =>
          item.key === record.key
            ? {
                ...item,
                theirAmount,
                details: updatedDetails,
                reconResult,
                diffDesc,
                theirEntryDate: now.split('T')[0],
                confirmedBy: reconResult === 'matched' ? '系统自动' : undefined,
                confirmedAt: reconResult === 'matched' ? now.replace('T', ' ').substring(0, 16) : undefined,
              }
            : item
        ));

        if (reconResult === 'matched') {
          message.success(`单据 ${record.docNo} 对账完成：金额一致，已自动确认入账`);
        } else if (reconResult === 'detail_diff') {
          message.warning(`单据 ${record.docNo}：金额一致，但明细不一致，请查看详情`);
        } else {
          message.error(`单据 ${record.docNo}：金额不一致，差异${Math.abs(record.ourAmount - theirAmount).toLocaleString()}元`);
        }
      },
    });
  }, []);

  /** 手动对账 */
  const handleManualRecon = useCallback((record: ReconRecord) => {
    setManualReconRecord(record);
    setManualReconVisible(true);
  }, []);

  /** 供应商：确认对账（仅金额一致可确认；确认后供应商账单明细→对账完成并移除对账记录） */
  const handleConfirmRecon = useCallback((r: ReconRecord) => {
    const analysis = analyzeReconDiff({
      ourAmount: r.ourAmount,
      theirAmount: r.theirAmount,
      details: r.details,
      styleCompare: r.styleCompare,
    });
    const canConfirmDetailOnly = r.reconResult === 'detail_diff' && analysis.canConfirmComplete;
    if (r.reconResult !== 'matched' && !canConfirmDetailOnly) {
      Modal.warning({
        title: '无法确认对账',
        content: `当前对账结果为“${r.reconResult === 'pending' ? pendingLabel(r) : reconResultLabel[r.reconResult]}”，仅“金额一致”的单据可确认无误；存在差异时请在查看明细中使用“按采购商账单入账”或标记“账目不符”。`,
        centered: true,
        width: 400,
      });
      return;
    }
    const finishSupplierConfirm = () => {
      completeRecon(r, 'confirmSupplier', operatorName);
      message.success(`单据 ${r.docNo} 已确认对账，供应商账单明细更新为"对账完成"`);
    };
    if (canConfirmDetailOnly) {
      const ourLabel = isPurchaser ? '供应商' : '本方';
      const theirLabel = isPurchaser ? '采购商' : '对方';
      Modal.confirm({
        title: '确认完整对账',
        width: 560,
        centered: true,
        content: (
          <div>
            <p>单据 <strong>{r.docNo}</strong> 的金额、数量、货号一致，但以下明细不一致：</p>
            <ul style={{ paddingLeft: 18, margin: '8px 0', color: '#cf1322' }}>
              {analysis.issues.map((issue, index) => (
                <li key={`${issue.kind}-${issue.kind === 'styleQty' ? issue.styleCode : issue.itemNo}-${index}`}>
                  {formatReconDiffIssue(issue, { ourLabel, theirLabel })}
                </li>
              ))}
            </ul>
            <p style={{ marginBottom: 0 }}>是否确认完整对账？确认后该单据将标记为对账完成。</p>
          </div>
        ),
        okText: '确定对账',
        cancelText: '取消',
        onOk: finishSupplierConfirm,
      });
      return;
    }
    Modal.confirm({
      title: '确认对账',
      content: `确认单据 ${r.docNo} 与采购商账单金额（¥${(Number(r.theirAmount) || 0).toLocaleString()}）一致无误？确认后供应商账单明细将标记“对账完成”，并移除本条对账记录。`,
      okText: '确认对账',
      cancelText: '取消',
      centered: true,
      onOk: finishSupplierConfirm,
    });
  }, [completeRecon, pendingLabel, isPurchaser, operatorName]);

  /** 供应商：按采购商账单入账（账目不一致/本方无账单时：按采购商账单数据更新或新增供应商账单明细，并标记“按采方入账”） */
  const handleEntryByPurchaser = useCallback((r: ReconRecord) => {
    Modal.confirm({
      title: '按采购商账单入账',
      content: `将按采购商账单（金额 ¥${(Number(r.theirAmount) || 0).toLocaleString()}）更新或新增供应商账单明细，对账结果标记为“按采方入账”。`,
      okText: '确认入账',
      cancelText: '取消',
      centered: true,
      onOk: () => {
        const owner = getOwner();
        const key = `pageData_customer_bill-detail_${owner}`;
        const items = (r.details || []).filter(d => String(d.itemNo || '').trim()).map(d => ({
          productCode: d.itemNo,
          styleCode: d.styleCode || String(d.itemNo || '').split('-')[0],
          quantity: Number(d.theirQty) || 0,
          price: Number(d.theirPrice) || 0,
        }));
        const totalQty = items.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0);
        const now = new Date();
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        // 先完成对账（移除记录），再回写供应商账单明细为“按采方入账”
        completeRecon(r, 'entryByPurchaser', operatorName);
        // 同步更新采购商账单对账结果为“对账完成”
        try {
          const purOwner = r.customerUsername || '';
          if (purOwner) {
            const purKey = `purchaser_bills_${purOwner}`;
            const purBills: any[] = JSON.parse(localStorage.getItem(purKey) || '[]');
            if (Array.isArray(purBills)) {
              const purIdx = purBills.findIndex(b =>
                (r.matchedBillKey && b.key === r.matchedBillKey) ||
                (b.outboundNo && String(b.outboundNo).trim() === String(r.docNo || '').trim())
              );
              if (purIdx >= 0) {
                purBills[purIdx] = normalizeBillPriceLock({
                  ...purBills[purIdx], reconcileResult: '对账完成', diffNote: '供应商按采方入账', purchaserReconciler: operatorName,
                }, 'purchaser');
                localStorage.setItem(purKey, JSON.stringify(purBills));
              }
            }
          }
        } catch { /* ignore */ }
        try {
          let rows: any[] = JSON.parse(localStorage.getItem(key) || '[]');
          if (!Array.isArray(rows)) rows = [];
          const idx = rows.findIndex(x => (!!r.orderNo && x.id === r.orderNo) || (!!x.outboundNo && String(x.outboundNo).trim() === String(r.docNo || '').trim()));
          if (idx >= 0) {
            rows[idx] = normalizeBillPriceLock({
              ...rows[idx], items, totalQty,
              totalCount: totalQty,
              productDetail: items.map((i: any) => `${i.productCode || ''}×${i.quantity}`).join('，'),
              totalAmount: Number(r.theirAmount) || 0,
              reconResult: '按采方入账', diffDesc: '本方未入账，按采方入账',
              supplierReconPerson: operatorName,
              purchaserReconPerson: operatorName,
              _priceLock: null,
            }, 'supplier');
          } else {
            rows.unshift(normalizeBillPriceLock({
              id: `SD-${Math.floor(10000000 + Math.random() * 89999999)}`,
              key: `SD-${Date.now()}`,
              _manual: true,
              outboundNo: r.docNo,
              outboundDate: today,
              date: today,
              createdAt: today,
              customerName: r.customerName || r.counterparty || '',
              items,
              totalCount: totalQty,
              productDetail: items.map((i: any) => `${i.productCode || ''}×${i.quantity}`).join('，'),
              totalAmount: Number(r.theirAmount) || 0,
              paidAmount: 0,
              receivableAmount: Number(r.theirAmount) || 0,
              reconResult: '按采方入账',
              diffDesc: '本方未入账，按采方入账',
              supplierReconPerson: operatorName,
              purchaserReconPerson: operatorName,
              confirmTime: '',
              _priceLock: null,
            }, 'supplier'));
          }
          localStorage.setItem(key, JSON.stringify(rows));
        } catch { /* ignore */ }
        setDetailVisible(false);
        message.success('已按采购商账单入账：供应商账单明细已更新/新增并标记“按采方入账”');
      },
    });
  }, [getOwner, completeRecon]);

  /** 打开手动关联单据弹窗（采购商平台：选择采购账单；供应商平台：选择未完成对账的供应商账单） */
  const handleOpenLink = useCallback((record: ReconRecord) => {
    let bills: any[] = [];
    if (isPurchaser) {
      try { bills = JSON.parse(localStorage.getItem('purchaser_bills_' + getOwner()) || '[]'); } catch { /* ignore */ }
      if (!Array.isArray(bills)) bills = [];
      // 手动关联候选限制：仅对账结果为空/待对账的账单可关联（在途/终态单不得被他单占用）；
      // 本记录已关联/发起源单保留可选（重新关联场景）；已被其他存活记录关联的单排除
      const selfLink = String(record.matchedBillKey || '');
      const otherLinked = new Set<string>();
      dataSource.forEach((x: any) => { if (!x || x.key === record.key || x.delisted) return; const t = String(x.matchedBillKey || ''); if (t) otherLinked.add(t); });
      bills = bills.filter((b: any) => {
        const id = String(b.key || '');
        if (id && id === selfLink) return true;
        if (otherLinked.has(id)) return false;
        const res = String(b.reconcileResult || '').trim();
        return res === '' || res === '待对账';
      });
      // 对方校验：仅显示供应商与本对账记录一致的采购账单，避免手动关联到其它供应商的账单
      // 放宽口径：凭证（supplierUsername）优先 + 名称含改名链归一，避免改名后正确账单被过滤掉无法关联
      const cpSupplier = String(record.supplierName || (record.initiator === 'purchaser' ? record.counterparty : '') || '').trim();
      const cpSupUser = String(record.supplierUsername || '').trim();
      if (cpSupplier || cpSupUser) bills = bills.filter(b =>
        (!!cpSupUser && String(b.supplierUsername || '').trim() === cpSupUser) ||
        (!!cpSupplier && (String(b.supplier || '').trim() === cpSupplier || latestNameOf(b.supplier || '') === latestNameOf(cpSupplier))));
    } else {
      try { bills = JSON.parse(localStorage.getItem(`pageData_customer_bill-detail_${getOwner()}`) || '[]'); } catch { /* ignore */ }
      if (!Array.isArray(bills)) bills = [];
      // 手动关联候选限制：仅对账结果为空/待对账的供应商账单行可关联；本记录发起源行(orderNo)保留可选；被他单占用行排除
      const selfLink = String(record.orderNo || '');
      const otherLinked = new Set<string>();
      dataSource.forEach((x: any) => { if (!x || x.key === record.key || x.delisted) return; const t = String(x.orderNo || ''); if (t) otherLinked.add(t); });
      bills = bills.filter((b: any) => {
        const id = String(b.id || '');
        if (id && id === selfLink) return true;
        if (otherLinked.has(id)) return false;
        const res = String(b.reconResult || '').trim();
        return res === '' || res === '待对账';
      });
      // 对方校验：仅显示采购商与本对账记录一致的供应商账单明细，避免手动关联到其它采购商的账单
      // 放宽口径：凭证（customerUsername）优先 + 名称含改名链归一，避免改名后正确账单被过滤掉无法关联
      const cpCustomer = String(record.customerName || '').trim();
      const cpCusUser = String(record.customerUsername || '').trim();
      if (cpCustomer || cpCusUser) bills = bills.filter(b =>
        (!!cpCusUser && String(b.customerUsername || '').trim() === cpCusUser) ||
        (!!cpCustomer && (String(b.customerName || '').trim() === cpCustomer || latestNameOf(b.customerName || '') === latestNameOf(cpCustomer))));
    }
    setLinkBills(bills);
    setLinkSearch({ ...emptyLinkSearch });
    setLinkSearchApplied({ ...emptyLinkSearch });
    setLinkPick(record.matchedBillKey || record.orderNo || '');
    setLinkRecord(record);
    setLinkVisible(true);
  }, [getOwner, isPurchaser, latestNameOf, dataSource]);

  // 手动关联弹窗：按字段搜索过滤（点击查询后生效）
  const linkQtyOf = (b: any) => Number(b.totalQty) || (Array.isArray(b.items) ? b.items.reduce((s: number, it: any) => s + (Number(it.quantity) || 0), 0) : 0);
  const linkFilteredBills = useMemo(() => linkBills.filter(b => {
    const s = linkSearchApplied;
    if (s.no.trim() && !String(b.outboundNo || '').includes(s.no.trim()) && !String(b.id || '').includes(s.no.trim())) return false;
    if (s.supplier.trim() && !String(b.supplier || b.customerName || '').includes(s.supplier.trim())) return false;
    if (s.date.trim() && !String(b.date || '').includes(s.date.trim())) return false;
    if (s.qty.trim() && !String(linkQtyOf(b)).includes(s.qty.trim())) return false;
    if (s.amount.trim() && !String(Number(b.totalAmount) || 0).includes(s.amount.trim()) && !(Number(b.totalAmount) || 0).toFixed(2).includes(s.amount.trim())) return false;
    return true;
  }), [linkBills, linkSearchApplied]);

  /** 确认手动关联：关联后自动核对明细与总金额，并填充辅助单据号 */
  const handleLinkConfirm = useCallback(() => {
    if (!linkRecord || !linkPick) { message.warning(isPurchaser ? '请选择要关联的采购账单' : '请选择要关联的供应商账单'); return; }
    // 不调用 releaseSync，而是直接更新快照：关联变更保留，但后续自动核对结果仍受实时同步开关控制
    const updatedRecord = isPurchaser ? { ...linkRecord, matchedBillKey: linkPick } : { ...linkRecord, orderNo: linkPick };
    setDataSource(prev => prev.map(r => (r.key === linkRecord.key ? updatedRecord : r)));
    // 填充辅助单据号（重新关联时清除旧单号，写入新单号）
    try {
      if (isPurchaser) {
        // 采购商关联：将供应商单据编号写入采购账单的辅助单据号
        const owner = getOwner();
        const key = `purchaser_bills_${owner}`;
        const bills: any[] = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(bills)) {
          // 重新关联时：清除旧关联账单的辅助单据号
          const oldMatchedKey = linkRecord.matchedBillKey;
          if (oldMatchedKey && oldMatchedKey !== linkPick) {
            const oldIdx = bills.findIndex(b => b.key === oldMatchedKey);
            if (oldIdx >= 0) {
              bills[oldIdx] = { ...bills[oldIdx], auxDocNo: '' };
            }
          }
          // 写入新关联账单的辅助单据号，并存储供应商账单ID用于重新发起时恢复
          const idx = bills.findIndex(b => b.key === linkPick);
          if (idx >= 0) {
            bills[idx] = { ...bills[idx], auxDocNo: linkRecord.docNo || '', linkedSupplierBillId: linkRecord.orderNo || '', billLog: appendBillLogEntry(bills[idx].billLog, '关联对账', operatorName, `手动关联供应商单据 ${linkRecord.docNo || ''}`) };
            localStorage.setItem(key, JSON.stringify(bills));
          }
        }
      } else {
        // 供应商关联：将采购商单据编号写入供应商账单明细的辅助单据号
        const owner = getOwner();
        const key = `pageData_customer_bill-detail_${owner}`;
        const rows: any[] = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(rows)) {
          // 重新关联时：清除旧关联账单的辅助单据号
          const oldLinkedId = linkRecord.orderNo;
          if (oldLinkedId && oldLinkedId !== linkPick) {
            const oldIdx = rows.findIndex(x => x.id === oldLinkedId);
            if (oldIdx >= 0) {
              rows[oldIdx] = { ...rows[oldIdx], auxDocNo: '' };
            }
          }
          // 写入新关联账单的辅助单据号，并存储采购商账单key用于重新发起时恢复
          const idx = rows.findIndex(x => x.id === linkPick);
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], auxDocNo: linkRecord.docNo || '', matchedPurchaserBillKey: linkRecord.matchedBillKey || '', billLog: appendBillLogEntry(rows[idx].billLog, '关联对账', operatorName, `手动关联采购账单 ${linkRecord.docNo || ''}`) };
            localStorage.setItem(key, JSON.stringify(rows));
          }
        }
      }
    } catch { /* ignore */ }
    setLinkVisible(false);
    message.success('已关联单据，系统正在自动核对明细与总金额');
  }, [linkRecord, linkPick, isPurchaser, getOwner, operatorName]);

  /** 导出 */
  const handleExport = useCallback(() => {
    const headers = ['单据编号', '对账类型', '对方名称', `${lblOur}金额`, `${lblTheir}金额`, '对账结果', '差异说明', '本方录入', '对方入账', '确认人', '确认时间'];
    const rows = filteredData.map(item => [
      item.docNo,
      reconTypeLabel[item.reconType],
      item.counterparty,
      item.ourAmount,
      item.theirAmount,
      item.reconResult === 'pending' ? pendingLabel(item) : resultLabel[item.reconResult],
      item.diffDesc,
      item.ourEntryDate,
      item.theirEntryDate,
      item.confirmedBy || '-',
      item.confirmedAt || '-',
    ]);
    const csvContent = '\uFEFF' + [headers, ...rows].map(row => row.join(',')).join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = '对账管理_导出.csv';
    link.click();
    URL.revokeObjectURL(url);
    message.success('导出成功');
  }, [filteredData, lblOur, lblTheir, resultLabel]);

  /** 重置 */
  const handleReset = useCallback(() => {
    setSearchText('');
    setTypeFilter('');
    setResultFilter('');
    setCpFilter('');
  }, []);

  // ==================== 表体贴底：动态测量纵向滚动高度，分页始终紧贴窗口底部 ====================
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const [tableScrollY, setTableScrollY] = useState<number>(360);
  const measureTableHeight = useCallback(() => {
    const wrap = tableWrapRef.current;
    if (!wrap) return;
    // 保活隐藏（display:none）时 rect 全 0，不测量避免把高度写坏
    if (!wrap.getBoundingClientRect().width) return;
    // 底边锚点：优先标签页容器，其次 Content 底边减去其内边距（禁用 innerHeight 直测，会因容器 padding 偏高裁切分页）
    const pane = wrap.closest('.ant-tabs-tabpane') as HTMLElement | null;
    const content = wrap.closest('.ant-layout-content') as HTMLElement | null;
    const bottom = pane ? pane.getBoundingClientRect().bottom
      : content ? content.getBoundingClientRect().bottom - (parseFloat(getComputedStyle(content).paddingBottom) || 0)
      : window.innerHeight;
    const thead = wrap.querySelector('.ant-table-thead');
    const bodyTop = thead ? thead.getBoundingClientRect().bottom : wrap.getBoundingClientRect().top + 60;
    // 52 ≈ 分页 32 + 边框 4 + 安全余量 16（与项目贴底惯例一致）
    setTableScrollY(Math.max(200, Math.floor(bottom - bodyTop - 52)));
  }, []);
  useEffect(() => {
    measureTableHeight();
    const t1 = setTimeout(measureTableHeight, 350);  // 首帧表格渲染完成后重测
    const t2 = setTimeout(measureTableHeight, 1200); // 数据拉取渲染完成后重测
    window.addEventListener('resize', measureTableHeight);
    window.addEventListener('focus', measureTableHeight); // 保活页切回时重测
    return () => { clearTimeout(t1); clearTimeout(t2); window.removeEventListener('resize', measureTableHeight); window.removeEventListener('focus', measureTableHeight); };
  }, [measureTableHeight]);
  // 行数少时撑满表体（min=max），使分页仍落在窗口底部
  useEffect(() => {
    const body = tableWrapRef.current?.querySelector('.ant-table-body') as HTMLElement | null;
    if (body) body.style.minHeight = `${tableScrollY}px`;
  }, [tableScrollY, filteredData.length]);

  // ==================== 表格列 ====================
  const columns = useMemo<ColumnsType<ReconRecord>>(() => [
    { title: '单据编号', dataIndex: 'docNo', key: 'docNo', width: 160, fixed: 'left' },
    {
      title: '对账类型', dataIndex: 'reconType', key: 'reconType', width: 100,
      render: (v: ReconType) => <Tag color={reconTypeColor[v]}>{reconTypeLabel[v]}</Tag>,
    },
    {
      title: '对方名称', dataIndex: 'counterparty', key: 'counterparty', width: 160,
      render: (v: string, r: ReconRecord) => {
        // 采购商平台对方=供应商；供应商平台对方=客户（采购商发起的请求显示采购商公司）
        const name = isPurchaser ? (r.supplierName || v) : (r.initiator === 'purchaser' ? (r.customerName || v) : v);
        return (
          <Space>
            {isPurchaser ? <ShopOutlined /> : <UserOutlined />}
            <span>{name}</span>
          </Space>
        );
      },
    },
    {
      // 发起方：供应商 / 采购商
      title: '发起方', key: 'initiator', width: 90, align: 'center',
      render: (_: unknown, r: ReconRecord) => {
        const ini = r.initiator || (r.source === 'bill' ? 'supplier' : '');
        return ini ? <Tag color={ini === 'supplier' ? 'gold' : 'blue'}>{ini === 'supplier' ? '供应商' : '采购商'}</Tag> : <Text type="secondary">-</Text>;
      },
    },
    {
      title: `${lblOur}金额`, dataIndex: 'ourAmount', key: 'ourAmount', width: 120, align: 'right',
      render: (v: number, r: ReconRecord) => (
        v === 0
          ? (r.initiator === 'purchaser' ? <span /> : <Text type="secondary">{zeroOurField}</Text>)
          : <Text style={{ fontFamily: 'monospace', fontSize: 16, color: v > 0 ? '#52c41a' : '#ff4d4f' }}>¥{v.toLocaleString()}</Text>
      ),
    },
    {
      title: `${lblTheir}金额`, dataIndex: 'theirAmount', key: 'theirAmount', width: 120, align: 'right',
      render: (v: number, r: ReconRecord) => (
        v === 0
          ? (r.initiator === 'supplier' ? <span /> : <Text type="secondary">{zeroTheirField}</Text>)
          : <Text style={{ fontFamily: 'monospace', fontSize: 16, color: v > 0 ? '#52c41a' : '#ff4d4f' }}>
              ¥{v.toLocaleString()}
            </Text>
      ),
    },
    {
      title: '对账结果', dataIndex: 'reconResult', key: 'reconResult', width: 180,
      render: (v: ReconResult, r: ReconRecord) => {
        const isPurple = !isPurchaser && v === 'pending' && r.initiator === 'purchaser';
        return (
          <Tag color={isPurple ? 'purple' : reconResultColor[v]} icon={reconResultIcon[v]}>
            {v === 'pending' ? pendingLabel(r) : resultLabel[v]}
          </Tag>
        );
      },
    },
    {
      title: '差异说明', dataIndex: 'diffDesc', key: 'diffDesc', width: 200, ellipsis: true,
      render: (v: string, r: ReconRecord) => {
        if (r.reconResult === 'pending') {
          return v ? <Text type="secondary">{v}</Text> : <Text type="secondary">-</Text>;
        }
        const analysis = diffAnalysisMap.get(r.key);
        const text = analysis?.summary || (r.reconResult === 'matched' ? '' : (v || ''));
        if (!text) return <Text type="secondary">-</Text>;
        const specialConfirm = r.reconResult === 'detail_diff' && !!analysis?.canConfirmComplete;
        const detailLines = (analysis?.issues || []).map(issue => formatReconDiffIssue(issue));
        return (
          <Tooltip title={<span style={{ whiteSpace: 'pre-wrap' }}>{[text].concat(detailLines).join('\n')}</span>}>
            {/* 特殊“仅明细不一致”用橙色提示可人工确认；其余不一致全部红色 */}
            <Text type={specialConfirm ? 'warning' : 'danger'}>{text}</Text>
          </Tooltip>
        );
      },
    },
    {
      // 对方反馈独立列（差异说明右侧）：显示反馈条数，对方新增内容数量闪烁提示
      title: '对方反馈', key: 'feedback', width: 110, align: 'center',
      render: (_: unknown, record: ReconRecord) => {
        const stat = feedbackInfoMap.get(record.key);
        const count = stat?.count || 0;
        const unseen = stat?.unseen || 0;
        return (
          <Badge count={unseen} className={unseen > 0 ? 'recon-badge-blink' : ''}>
            <Button type="link" size="small" icon={<MessageOutlined />} onClick={() => openFeedback(record)}>
              {count > 0 ? `${count}条` : '查看'}
            </Button>
          </Badge>
        );
      },
    },
    { title: '本方录入', dataIndex: 'ourEntryDate', key: 'ourEntryDate', width: 100 },
    { title: '对方入账', dataIndex: 'theirEntryDate', key: 'theirEntryDate', width: 100 },
    {
      title: '操作', key: 'action', width: 220, fixed: 'right',
      render: (_, record) => (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, max-content)', columnGap: 8, rowGap: 4, justifyContent: 'start' }}>
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => handleView(record)}>
            查看明细
          </Button>
          {/* 采购商平台：确认入账 / 账单不符 */}
          {isPurchaser && (
            <Button type="link" size="small" icon={<SafetyCertificateOutlined />} style={{ color: '#52c41a' }} onClick={() => handleConfirmEntry(record)}>
              确认入账
            </Button>
          )}
          {isPurchaser && record.initiator !== 'purchaser' && (
            <Button type="link" size="small" icon={<ExclamationCircleOutlined />} danger onClick={() => handleBillMismatch(record)}>
              账单不符
            </Button>
          )}
          {/* 采购商平台：供应商发起的对账未自动匹配到单据时，可手动关联（采购商发起的不需要） */}
          {isPurchaser && record.source === 'bill' && !record.matchedBillKey && record.initiator !== 'purchaser' && (
            <Button type="link" size="small" icon={<LinkOutlined />} onClick={() => handleOpenLink(record)}>
              手动关联
            </Button>
          )}
          {/* 采购商平台：已手动关联后显示“重新关联”按键，可重新选择其他账单 */}
          {isPurchaser && record.source === 'bill' && record.matchedBillKey && record.initiator !== 'purchaser' && (
            <Button type="link" size="small" icon={<SwapOutlined />} style={{ color: '#1677ff' }} onClick={() => handleOpenLink(record)}>
              重新关联
            </Button>
          )}
          {/* 供应商平台：采购商发起的对账→确认对账 */}
          {!isPurchaser && record.initiator === 'purchaser' && (
            <Button type="link" size="small" icon={<SafetyCertificateOutlined />} style={{ color: '#52c41a' }} onClick={() => handleConfirmRecon(record)}>
              确认对账
            </Button>
          )}
          {/* 供应商平台：采购商发起的对账未关联供应商账单时，可手动关联 */}
          {!isPurchaser && record.initiator === 'purchaser' && !record.orderNo && (
            <Button type="link" size="small" icon={<LinkOutlined />} onClick={() => handleOpenLink(record)}>
              手动关联
            </Button>
          )}
          {/* 供应商平台：已手动关联后显示“重新关联”按键 */}
          {!isPurchaser && record.initiator === 'purchaser' && record.orderNo && (
            <Button type="link" size="small" icon={<SwapOutlined />} style={{ color: '#1677ff' }} onClick={() => handleOpenLink(record)}>
              重新关联
            </Button>
          )}
          {/* 供应商平台：采购商发起的对账→账目不符（对方反馈弹窗） */}
          {!isPurchaser && record.initiator === 'purchaser' && (
            <Button type="link" size="small" icon={<ExclamationCircleOutlined />} danger onClick={() => openFeedback(record)}>
              账目不符
            </Button>
          )}
          {record.confirmedBy && (
            <Tag color="green" style={{ marginLeft: 8 }}>已确认</Tag>
          )}
        </div>
      ),
    },
  ], [
    isPurchaser, lblOur, lblTheir, zeroOurField, zeroTheirField, pendingLabel, resultLabel,
    diffAnalysisMap, feedbackInfoMap, handleView, handleConfirmEntry, handleBillMismatch,
    handleOpenLink, handleConfirmRecon, openFeedback,
  ]);

  // ==================== 明细对账表格列 ====================
  const ourBg = '#e6f7ff'; // 本方列蓝色底色
  const theirBg = '#fff0f6'; // 对方列浅粉色底色
  // 弹窗明细实时用商品主数据校验字段（供应商侧有主数据；采购商侧保留供应商传来的正确值）。
  const selectedDetails = useMemo<ReconDetailItem[]>(() => {
    const source = Array.isArray(selectedRecord?.details) ? selectedRecord!.details : [];
    const selectedSupplierOwner = selectedRecord
      ? (String(selectedRecord.supplierUsername || '').trim() || resolveSupplierOwnerOfEntry(selectedRecord))
      : '';
    const master = isPurchaser
      ? (selectedSupplierOwner ? supplierProductMasters[selectedSupplierOwner] : undefined)
      : productMaster;
    return source.map(d => {
      const meta = resolveProductItemMeta({
        ...d,
        productCode: d.itemNo || '',
        styleCode: d.styleCode || '',
        shortName: d.itemName || '',
      }, master);
      return { ...d, styleCode: meta.styleCode, itemName: meta.productName };
    });
  }, [selectedRecord, isPurchaser, productMaster, supplierProductMasters]);
  const selectedStyleCompare = useMemo(() => buildReconStyleCompare(
    selectedDetails.map(d => ({ styleCode: d.styleCode || '', qty: d.ourQty, price: d.ourPrice })),
    selectedDetails.map(d => ({ styleCode: d.styleCode || '', qty: d.theirQty, price: d.theirPrice })),
  ), [selectedDetails]);
  const selectedDiffAnalysis = useMemo(() => selectedRecord
    ? analyzeReconDiff({
      ourAmount: selectedRecord.ourAmount,
      theirAmount: selectedRecord.theirAmount,
      details: selectedDetails,
      styleCompare: selectedStyleCompare,
    })
    : null, [selectedRecord, selectedDetails, selectedStyleCompare]);
  const detailColumns: ColumnsType<ReconDetailItem> = [
    { title: '货号', dataIndex: 'itemNo', key: 'itemNo', width: 120, align: 'center', render: (_v: string, d: ReconDetailItem) => <Text style={{ fontFamily: 'monospace' }}>{d.styleCode || String(d.itemNo || '').split('-')[0]}</Text> },
    { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 120, align: 'center', render: (_v: unknown, d: ReconDetailItem) => <Text style={{ fontFamily: 'monospace' }}>{d.itemNo}</Text> },
    { title: '货品名称', dataIndex: 'itemName', key: 'itemName', width: 130, align: 'center', render: (v: string) => v || '' },
    {
      title: `${lblOur}数量`, dataIndex: 'ourQty', key: 'ourQty', width: 90, align: 'center',
      onCell: () => ({ style: { background: ourBg } }),
      render: (v: number) => <Text style={{ fontFamily: 'monospace' }}>{v}</Text>,
    },
    {
      title: `${lblTheir}数量`, dataIndex: 'theirQty', key: 'theirQty', width: 90, align: 'center',
      onCell: () => ({ style: { background: theirBg } }),
      render: (v: number, r: ReconDetailItem) => (
        <Text
          style={{
            fontFamily: 'monospace',
            color: v === r.ourQty ? undefined : '#ff4d4f',
            fontWeight: v === r.ourQty ? undefined : 'bold',
          }}
        >
          {v}
        </Text>
      ),
    },
    {
      title: `${lblOur}单价`, dataIndex: 'ourPrice', key: 'ourPrice', width: 100, align: 'center',
      onCell: () => ({ style: { background: ourBg } }),
      render: (v: number) => <Text style={{ fontFamily: 'monospace' }}>¥{v.toLocaleString()}</Text>,
    },
    {
      title: `${lblTheir}单价`, dataIndex: 'theirPrice', key: 'theirPrice', width: 100, align: 'center',
      onCell: () => ({ style: { background: theirBg } }),
      render: (v: number, r: ReconDetailItem) => (
        <Text
          style={{
            fontFamily: 'monospace',
            color: v === r.ourPrice ? undefined : '#ff4d4f',
            fontWeight: v === r.ourPrice ? undefined : 'bold',
          }}
        >
          {`¥${v.toLocaleString()}`}
        </Text>
      ),
    },
    {
      title: `${lblOur}小计`, dataIndex: 'ourSubTotal', key: 'ourSubTotal', width: 110, align: 'center',
      onCell: () => ({ style: { background: ourBg } }),
      render: (v: number) => <Text style={{ fontFamily: 'monospace' }}>¥{v.toLocaleString()}</Text>,
    },
    {
      title: `${lblTheir}小计`, dataIndex: 'theirSubTotal', key: 'theirSubTotal', width: 110, align: 'center',
      onCell: () => ({ style: { background: theirBg } }),
      render: (v: number, r: ReconDetailItem) => (
        <Text
          style={{
            fontFamily: 'monospace',
            color: v === r.ourSubTotal ? '#52c41a' : '#ff4d4f',
            fontWeight: v === r.ourSubTotal ? undefined : 'bold',
          }}
        >
          {`¥${v.toLocaleString()}`}
        </Text>
      ),
    },
    {
      title: '明细结果', dataIndex: 'match', key: 'match', width: 100, align: 'center',
      render: (v: boolean, _: ReconDetailItem) => {
        if (selectedRecord?.reconResult === 'pending') return <Tag>待入账</Tag>;
        return v
          ? <Tag color="green" icon={<CheckCircleOutlined />}>一致</Tag>
          : <Tag color="red" icon={<CloseCircleOutlined />}>不一致</Tag>;
      },
    },
  ];
  const selectedDiffText = selectedRecord
    ? (selectedRecord.reconResult === 'pending'
      ? selectedRecord.diffDesc
      : (selectedDiffAnalysis?.summary || selectedRecord.diffDesc))
    : '';
  const selectedDiffCanConfirm = selectedRecord?.reconResult === 'detail_diff'
    && !!selectedDiffAnalysis?.canConfirmComplete;

  return (
    <div>
      {/* 对账流程说明（紧凑行高：卡片内边距与 Steps 图标/标题/描述均压缩，避免顶部占用过高） */}
      <style>{`
        .recon-compact-flow .ant-steps-item-icon { width: 20px !important; height: 20px !important; margin-right: 6px !important; }
        .recon-compact-flow .ant-steps-item-icon .ant-steps-icon { font-size: 13px !important; }
        .recon-compact-flow .ant-steps-item-title { font-size: 13px !important; line-height: 20px !important; }
        .recon-compact-flow .ant-steps-item-description { font-size: 11px !important; line-height: 15px !important; }
        .recon-compact-flow .ant-steps-item-tail { top: 10px !important; }
      `}</style>
      <Card className="recon-compact-flow" style={{ marginBottom: 12 }} bodyStyle={{ padding: '6px 16px' }}>
        <Row align="middle" gutter={16}>
          <Col flex="auto">
            <Steps
              size="small"
              current={-1}
              items={[
                {
                  title: '录入单据',
                  description: '录入销售/采购单据',
                  icon: <FileTextOutlined />,
                },
                {
                  title: '对方入账',
                  description: '客户/供应商确认入账',
                  icon: <SwapOutlined />,
                },
                {
                  title: '自动比对',
                  description: '按单据编号比对金额',
                  icon: <DiffOutlined />,
                },
                {
                  title: '结果确认',
                  description: '确认或处理差异',
                  icon: <AuditOutlined />,
                },
              ]}
            />
          </Col>
          <Col>
            <div style={{
              background: '#f6ffed', borderRadius: 6, padding: '4px 12px',
              border: '1px solid #b7eb8f', lineHeight: 1.5,
            }}>
              <InfoCircleOutlined style={{ color: '#52c41a', marginRight: 6 }} />
              <Text style={{ color: '#389e0d', fontSize: 12 }}>
                对账规则：优先按单据编号匹配，比对同一单据金额是否一致。
                <br />金额一致时继续核对数量、货号和单价；数量和货号一致、仅明细单价不一致时可人工确认完整对账，其余差异按具体原因提示。
              </Text>
            </div>
          </Col>
        </Row>
      </Card>

      {/* 统计卡片（自绘单行 flex：antd Statistic 双行结构压不到 60px 以下，单行实测约 33px） */}
      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col xs={12} sm={4}>
          <Card size="small" bodyStyle={{ padding: '4px 12px' }} hoverable onClick={() => setActiveTab('all')}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><ClockCircleOutlined style={{ marginRight: 4 }} />待对账单据</Text>
              <Text strong style={{ fontSize: 16, color: '#8c8c8c', whiteSpace: 'nowrap' }}>{stats.pending}<Text style={{ fontSize: 12, color: '#999', fontWeight: 400 }}> 张</Text></Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={5}>
          <Card size="small" bodyStyle={{ padding: '4px 12px' }} hoverable onClick={() => setActiveTab('all')}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><CheckCircleOutlined style={{ marginRight: 4, color: '#52c41a' }} />已对账一致</Text>
              <Text strong style={{ fontSize: 16, color: '#52c41a', whiteSpace: 'nowrap' }}>{stats.matched}<Text style={{ fontSize: 12, color: '#999', fontWeight: 400 }}> 张</Text></Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={5}>
          <Card size="small" bodyStyle={{ padding: '4px 12px' }} hoverable onClick={() => setActiveTab('abnormal')}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><WarningOutlined style={{ marginRight: 4, color: '#faad14' }} />明细差异</Text>
              <Text strong style={{ fontSize: 16, color: '#faad14', whiteSpace: 'nowrap' }}>{stats.detailDiff}<Text style={{ fontSize: 12, color: '#999', fontWeight: 400 }}> 张</Text></Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={5}>
          <Card size="small" bodyStyle={{ padding: '4px 12px' }} hoverable onClick={() => setActiveTab('abnormal')}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><CloseCircleOutlined style={{ marginRight: 4, color: '#ff4d4f' }} />金额差异</Text>
              <Text strong style={{ fontSize: 16, color: '#ff4d4f', whiteSpace: 'nowrap' }}>{stats.amountDiff}<Text style={{ fontSize: 12, color: '#999', fontWeight: 400 }}> 张</Text></Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={5}>
          <Card size="small" bodyStyle={{ padding: '4px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><SafetyCertificateOutlined style={{ marginRight: 4, color: PRIMARY }} />对账完成率</Text>
              <Text strong style={{ fontSize: 16, color: PRIMARY, whiteSpace: 'nowrap' }}>{stats.rate}%</Text>
            </div>
          </Card>
        </Col>
      </Row>

      {/* 离线缓存提示：服务端为主加载回退本地缓存时展示 */}
      {offlineCache && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="服务器连接失败，当前显示离线缓存（数据可能不完整或不是最新）；网络恢复后将自动切回服务端数据。"
        />
      )}
      {/* 分类 Tab */}
      <Card style={{ marginBottom: 16 }} bodyStyle={{ padding: '0 24px' }}>
        <Tabs
          activeKey={activeTab}
          onChange={key => {
            setActiveTab(key);
            setTypeFilter('');
            setResultFilter('');
          }}
          style={{ marginBottom: -16 }}
          items={[
            { key: 'all', label: <Space><FileTextOutlined />全部 ({roleData.length})</Space> },
            { key: 'customer', label: <Space><UserOutlined />{isPurchaser ? '我方对账' : '客户对账'} ({roleData.filter(r => (r.initiator || 'supplier') === 'purchaser').length})</Space> },
            { key: 'supplier', label: <Space><ShopOutlined />供应商对账 ({roleData.filter(r => (r.initiator || 'supplier') !== 'purchaser').length})</Space> },
            { key: 'pending', label: <Space><ClockCircleOutlined />待入账 ({stats.pending})</Space> },
            { key: 'abnormal', label: <Space><WarningOutlined />异常单据 ({roleData.filter(r => hasFeedbackInfo(r)).length})</Space> },
          ]}
        />
      </Card>

      {/* 搜索筛选 */}
      <Card style={{ marginBottom: 16 }} bodyStyle={{ padding: '16px 24px' }}>
        <Row gutter={[16, 12]} align="middle">
          <Col xs={12} sm={3}>
            {/* 单据编号独立搜索框（宽度减半）：不再与对方名称合并搜索 */}
            <Input
              placeholder="搜索单据编号"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              value={searchText}
              onChange={e => setSearchText(e.target.value)}
              allowClear
            />
          </Col>
          <Col xs={12} sm={4}>
            {/* 对方名称搜索：点击即下拉候选列表（供应商平台=客户，采购商平台=供应商），输入时模糊过滤候选并即时筛选 */}
            <AutoComplete
              placeholder={isPurchaser ? '供应商名称' : '客户名称'}
              value={cpFilter}
              onChange={v => setCpFilter(v || '')}
              options={cpOptions}
              filterOption={(input, option) => String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())}
              allowClear
              style={{ width: '100%' }}
            />
          </Col>
          <Col xs={12} sm={3}>
            <Select
              placeholder="对账类型"
              value={typeFilter || undefined}
              onChange={v => setTypeFilter(v || '')}
              allowClear
              style={{ width: '100%' }}
            >
              <Option value="customer">{isPurchaser ? '我方对账' : '客户对账'}</Option>
              <Option value="supplier">供应商对账</Option>
            </Select>
          </Col>
          <Col xs={12} sm={3}>
            <Select
              placeholder="对账结果"
              value={resultFilter || undefined}
              onChange={v => setResultFilter(v || '')}
              allowClear
              style={{ width: '100%' }}
            >
              <Option value="matched">金额一致</Option>
              <Option value="detail_diff">金额一致/明细不一致</Option>
              <Option value="amount_diff">金额不一致</Option>
              <Option value="pending">{resultLabel.pending}</Option>
            </Select>
          </Col>
          <Col xs={24} sm={11}>
            {/* 自动对账/实时同步/导出报表移至查询、重置按键右侧（原独立一行工具条） */}
            <Space wrap>
              <Button type="primary" icon={<SearchOutlined />} onClick={() => {
                // 查询 = 记录级真表重新拉取（先补传 outbox，避免本地修改未提交就被服务端旧版覆盖）
                void loadReconciliationFromServer();
              }}>查询</Button>
              <Button icon={<ReloadOutlined />} onClick={handleReset}>重置</Button>
              <Tooltip title="功能说明：开启后，对账结果完全一致（金额一致且明细全部一致）的单据将自动完成对账，并在双方账单写明“自动核对（金额与明细完全一致）”；关闭后仍需人工确认入账/确认对账。">
                <Space size={4} style={{ marginRight: 4, cursor: 'pointer' }}>
                  <Text style={{ fontSize: 13 }}>自动对账</Text>
                  <Switch size="small" checked={autoRecon}
                    onChange={v => {
                      setAutoRecon(v);
                      try { localStorage.setItem(autoReconKey, v ? '1' : '0'); } catch { /* ignore */ }
                      message.success(v ? '自动对账已开启：完全一致的单据将自动完成并在账单写明自动核对' : '自动对账已关闭：完全一致单据仍需人工确认');
                    }} />
                </Space>
              </Tooltip>
              <Tooltip title="功能说明：开启后，对方推送过来的账单（发起方为对方）的对账情况将实时同步给对方；关闭后，仅在本方对账完成或提交账目不符反馈后，才将本方对账情况同步给对方。">
                <Space size={4} style={{ marginRight: 4, cursor: 'pointer' }}>
                  <Text style={{ fontSize: 13 }}>实时同步</Text>
                  <Switch size="small" checked={realTimeSync}
                    onChange={v => {
                      setRealTimeSync(v);
                      try { localStorage.setItem(realTimeSyncKey, v ? '1' : '0'); } catch { /* ignore */ }
                      message.success(v ? '实时同步已开启：对方推送账单的对账情况将实时同步给对方' : '实时同步已关闭：仅本方对账完成或提交账目不符反馈后同步给对方');
                    }} />
                </Space>
              </Tooltip>
              <Button icon={<ExportOutlined />} onClick={handleExport}>导出报表</Button>
              <Dropdown menu={{
                items: [
                  { key: 'customer', icon: <UserOutlined />, label: '录入客户单据' },
                  { key: 'supplier', icon: <ShopOutlined />, label: '录入供应商单据' },
                ],
                onClick: ({ key }) => handleEntry(key as ReconType),
              }}>
                <Button type="primary" icon={<FileTextOutlined />}>录入新单据</Button>
              </Dropdown>
            </Space>
          </Col>
        </Row>
      </Card>

      {/* 数据表格（表体纵向滚动，分页紧贴窗口底部） */}
      <div ref={tableWrapRef}>
      <Card bodyStyle={{ padding: '0 24px 24px' }}>
        <Table
          rowSelection={{
            selectedRowKeys,
            onChange: keys => setSelectedRowKeys(keys),
          }}
          columns={columns}
          dataSource={filteredData}
          scroll={{ x: 1400, y: tableScrollY }}
          size="middle"
          pagination={{
            showSizeChanger: true,
            showQuickJumper: true,
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
            pageSizeOptions: ['10', '20', '50'],
            defaultPageSize: 20,
          }}
          locale={{ emptyText: '暂无对账数据' }}
        />
      </Card>
      </div>

      {/* ============ 明细详情弹窗（屏幕居中显示，加宽） ============ */}
      <Modal
        title={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 32 }}>
            <Space>
              <FileTextOutlined style={{ color: PRIMARY }} />
              <span>对账明细</span>
            </Space>
            {selectedRecord && (
              <Space>
                {/* 对方反馈（供应商/采购商完全同步；对方新增内容数量闪烁提示） */}
                <Badge count={feedbackInfoMap.get(selectedRecord.key)?.unseen || 0} className={(feedbackInfoMap.get(selectedRecord.key)?.unseen || 0) > 0 ? 'recon-badge-blink' : ''}>
                  <Button icon={<MessageOutlined />} onClick={() => openFeedback(selectedRecord)}>对方反馈</Button>
                </Badge>
                {/* 采购商：对账结果存在不一致/未入账时，可按供方账单入账 */}
                {isPurchaser && ['detail_diff', 'amount_diff', 'pending'].includes(selectedRecord.reconResult) && (
                  <Button
                    type="primary"
                    icon={<DownloadOutlined />}
                    onClick={() => { handleEntryBySupplier(selectedRecord); setDetailVisible(false); }}
                  >
                    按供方账单入账
                  </Button>
                )}
                {/* 供应商：采购商发起的对账→确认对账 / 按采购商账单入账 */}
                {!isPurchaser && selectedRecord.initiator === 'purchaser' && (
                  <Button icon={<SafetyCertificateOutlined />} style={{ color: '#52c41a' }} onClick={() => handleConfirmRecon(selectedRecord)}>
                    确认对账
                  </Button>
                )}
                {!isPurchaser && selectedRecord.initiator === 'purchaser' && ['detail_diff', 'amount_diff', 'pending'].includes(selectedRecord.reconResult) && (
                  <Button type="primary" icon={<DownloadOutlined />} onClick={() => handleEntryByPurchaser(selectedRecord)}>
                    按采购商账单入账
                  </Button>
                )}
              </Space>
            )}
          </div>
        }
        open={detailVisible}
        onCancel={() => setDetailVisible(false)}
        width={1100}
        centered
        footer={null}
        destroyOnClose
        bodyStyle={{ maxHeight: '72vh', overflowY: 'auto' }}
      >
        {selectedRecord && (
          <>
            {/* 对账概要 */}
            <Card size="small" style={{ marginBottom: 16 }} title={
              <Space>
                <FileTextOutlined />
                <span>对账概要</span>
              </Space>
            }>
              <Descriptions column={2} size="small" bordered>
                {(() => {
                  // 确定本方/对方单据编号
                  const docNo = selectedRecord.docNo || '';
                  const isSupplierInitiated = selectedRecord.initiator === 'supplier';
                  let ourDocNo = '';
                  let theirDocNo = '';
                  if (isPurchaser) {
                    // 采购商平台：本方=采购商，对方=供应商
                    if (isSupplierInitiated) {
                      theirDocNo = docNo; // 供应商发起，docNo是供应商单据编号
                      // 查找本方（采购商）单据编号
                      try {
                        const owner = getOwner();
                        const bills = JSON.parse(localStorage.getItem(`purchaser_bills_${owner}`) || '[]');
                        const bill = bills.find((b: any) => b.key === selectedRecord.matchedBillKey);
                        if (bill) ourDocNo = bill.outboundNo || '';
                      } catch { /* ignore */ }
                    } else {
                      ourDocNo = docNo; // 采购商发起，docNo是采购商单据编号
                      // 查找对方（供应商）单据编号
                      try {
                        const supOwner = selectedRecord.supplierUsername || '';
                        if (supOwner) {
                          const rows = JSON.parse(localStorage.getItem(`pageData_customer_bill-detail_${supOwner}`) || '[]');
                          const row = rows.find((x: any) => x.id === selectedRecord.orderNo);
                          if (row) theirDocNo = row.outboundNo || row.id || '';
                        }
                      } catch { /* ignore */ }
                    }
                  } else {
                    // 供应商平台：本方=供应商，对方=采购商
                    if (isSupplierInitiated) {
                      ourDocNo = docNo; // 供应商发起，docNo是供应商单据编号
                      // 查找对方（采购商）单据编号
                      try {
                        const purOwner = selectedRecord.customerUsername || '';
                        if (purOwner && selectedRecord.matchedBillKey) {
                          const bills = JSON.parse(localStorage.getItem(`purchaser_bills_${purOwner}`) || '[]');
                          const bill = bills.find((b: any) => b.key === selectedRecord.matchedBillKey);
                          if (bill) theirDocNo = bill.outboundNo || '';
                        }
                      } catch { /* ignore */ }
                    } else {
                      theirDocNo = docNo; // 采购商发起，docNo是采购商单据编号
                      // 查找本方（供应商）单据编号
                      try {
                        const owner = getOwner();
                        const rows = JSON.parse(localStorage.getItem(`pageData_customer_bill-detail_${owner}`) || '[]');
                        const row = rows.find((x: any) => x.id === selectedRecord.orderNo);
                        if (row) ourDocNo = row.outboundNo || row.id || '';
                      } catch { /* ignore */ }
                    }
                  }
                  return (
                    <>
                      <Descriptions.Item label="本方单据编号">
                        <Text strong>{ourDocNo || '-'}</Text>
                      </Descriptions.Item>
                      <Descriptions.Item label="对方单据编号">
                        <Text strong>{theirDocNo || '-'}</Text>
                      </Descriptions.Item>
                    </>
                  );
                })()}
                <Descriptions.Item label="对账类型">
                  <Tag color={reconTypeColor[selectedRecord.reconType]}>
                    {reconTypeLabel[selectedRecord.reconType]}
                  </Tag>
                </Descriptions.Item>
                <Descriptions.Item label="对方名称">{cpNameOf(selectedRecord)}</Descriptions.Item>
                <Descriptions.Item label={`${lblOur}金额`}>
                  <Text strong style={{ fontFamily: 'monospace', color: selectedRecord.ourAmount === 0 ? '#999' : PRIMARY }}>
                    {selectedRecord.ourAmount === 0 ? zeroOurField : `¥${selectedRecord.ourAmount.toLocaleString()}`}
                  </Text>
                </Descriptions.Item>
                <Descriptions.Item label={`${lblTheir}金额`}>
                  <Text strong style={{
                    fontFamily: 'monospace',
                    color: selectedRecord.theirAmount === 0 ? '#999'
                      : selectedRecord.theirAmount === selectedRecord.ourAmount ? '#52c41a' : '#ff4d4f',
                  }}>
                    {selectedRecord.theirAmount === 0 ? zeroTheirField : `¥${selectedRecord.theirAmount.toLocaleString()}`}
                  </Text>
                </Descriptions.Item>
                {selectedDiffText && (
                  <Descriptions.Item label="差异说明" span={2}>
                    <Text type={selectedRecord.reconResult === 'pending'
                      ? 'secondary'
                      : (selectedDiffCanConfirm ? 'warning' : 'danger')}>
                      {selectedDiffText}
                    </Text>
                  </Descriptions.Item>
                )}
                <Descriptions.Item label="对账结果" span={2}>
                  {(() => {
                    const isPurple = !isPurchaser && selectedRecord.reconResult === 'pending' && selectedRecord.initiator === 'purchaser';
                    return (
                      <Tag color={isPurple ? 'purple' : reconResultColor[selectedRecord.reconResult]} icon={reconResultIcon[selectedRecord.reconResult]}>
                        {selectedRecord.reconResult === 'pending' ? pendingLabel(selectedRecord) : resultLabel[selectedRecord.reconResult]}
                      </Tag>
                    );
                  })()}
                  {selectedRecord.confirmedBy && (
                    <Tag color="green" style={{ marginLeft: 8 }}>已确认</Tag>
                  )}
                </Descriptions.Item>
                <Descriptions.Item label="本方录入">{selectedRecord.ourEntryDate}</Descriptions.Item>
                <Descriptions.Item label="对方入账">
                  {selectedRecord.theirEntryDate === '-' ? <Text type="secondary">未入账</Text> : selectedRecord.theirEntryDate}
                </Descriptions.Item>
                {selectedRecord.confirmedBy && (
                  <>
                    <Descriptions.Item label="确认人">{selectedRecord.confirmedBy}</Descriptions.Item>
                    <Descriptions.Item label="确认时间">{selectedRecord.confirmedAt}</Descriptions.Item>
                  </>
                )}
              </Descriptions>
            </Card>

            {/* 金额对比 */}
            {selectedRecord.reconResult !== 'pending' && (
              <Card size="small" style={{ marginBottom: 16 }}>
                <Row gutter={24} justify="center" align="middle">
                  <Col style={{ textAlign: 'center' }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>{lblOur}金额</Text>
                    <div>
                      <Text strong style={{ fontSize: 20, fontFamily: 'monospace', color: selectedRecord.ourAmount === 0 ? '#999' : PRIMARY }}>
                        {selectedRecord.ourAmount === 0 ? zeroOurField : `¥${selectedRecord.ourAmount.toLocaleString()}`}
                      </Text>
                    </div>
                  </Col>
                  <Col>
                    {selectedRecord.ourAmount === selectedRecord.theirAmount
                      ? <CheckCircleOutlined style={{ fontSize: 28, color: '#52c41a' }} />
                      : <CloseCircleOutlined style={{ fontSize: 28, color: '#ff4d4f' }} />
                    }
                  </Col>
                  <Col style={{ textAlign: 'center' }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>{lblTheir}金额</Text>
                    <div>
                      <Text strong style={{
                        fontSize: 20, fontFamily: 'monospace',
                        color: selectedRecord.ourAmount === selectedRecord.theirAmount ? '#52c41a' : '#ff4d4f',
                      }}>
                        ¥{selectedRecord.theirAmount.toLocaleString()}
                      </Text>
                    </div>
                  </Col>
                </Row>
                {selectedRecord.ourAmount !== selectedRecord.theirAmount && (
                  <div style={{ textAlign: 'center', marginTop: 12 }}>
                    <Tag color="red" style={{ fontSize: 13, padding: '4px 12px' }}>
                      差额：¥{Math.abs(selectedRecord.ourAmount - selectedRecord.theirAmount).toLocaleString()}
                    </Tag>
                  </div>
                )}
              </Card>
            )}

            {/* 明细比对表 */}
            <Card size="small" title={
              <Space>
                <DiffOutlined />
                <span>明细比对</span>
                {selectedRecord.reconResult === 'detail_diff' && (
                  <Tag color={selectedDiffCanConfirm ? 'orange' : 'red'}>
                    {selectedDiffAnalysis?.summary || '金额一致，明细不一致'}
                  </Tag>
                )}
              </Space>
            }>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
                <Popover
                  trigger="click"
                  title="显示字段"
                  content={
                    <div style={{ width: 180 }}>
                      {([
                        { key: 'itemNo', label: '货号' },
                        { key: 'productCode', label: '商品编码' },
                        { key: 'itemName', label: '货品名称' },
                        { key: 'ourQty', label: `${lblOur}数量` },
                        { key: 'theirQty', label: `${lblTheir}数量` },
                        { key: 'ourPrice', label: `${lblOur}单价` },
                        { key: 'theirPrice', label: `${lblTheir}单价` },
                        { key: 'ourSubTotal', label: `${lblOur}小计` },
                        { key: 'theirSubTotal', label: `${lblTheir}小计` },
                      ] as { key: string; label: string }[]).map(f => (
                        <div key={f.key} style={{ padding: '2px 0' }}>
                          <Checkbox
                            checked={detailFields[f.key] !== false}
                            onChange={e => setDetailFields(prev => ({ ...prev, [f.key]: e.target.checked }))}
                          >
                            {f.label}
                          </Checkbox>
                        </div>
                      ))}
                    </div>
                  }
                >
                  <Button size="small" icon={<SettingOutlined />}>显示字段</Button>
                </Popover>
              </div>
              <Table
                bordered
                columns={detailColumns.filter(c => detailFields[String(c.key)] !== false)}
                dataSource={selectedDetails}
                rowKey="itemNo"
                size="small"
                scroll={{ x: 800 }}
                pagination={false}
                summary={() => {
                  const ourTotal = selectedDetails.reduce((s, d) => s + d.ourSubTotal, 0);
                  const theirTotal = selectedDetails.reduce((s, d) => s + d.theirSubTotal, 0);
                  return (
                    <Table.Summary fixed>
                      <Table.Summary.Row style={{ fontWeight: 'bold' }}>
                        <Table.Summary.Cell index={0} colSpan={3} align="center">合计</Table.Summary.Cell>
                        <Table.Summary.Cell index={3} align="center">
                          <div style={{ background: ourBg, padding: '4px 8px' }}>
                            <Text strong style={{ fontFamily: 'monospace' }}>{selectedDetails.reduce((s, d) => s + d.ourQty, 0)}</Text>
                          </div>
                        </Table.Summary.Cell>
                        <Table.Summary.Cell index={4} align="center">
                          <div style={{ background: theirBg, padding: '4px 8px' }}>
                            <Text strong style={{ fontFamily: 'monospace' }}>{selectedDetails.reduce((s, d) => s + d.theirQty, 0)}</Text>
                          </div>
                        </Table.Summary.Cell>
                        <Table.Summary.Cell index={5} align="center">
                          <div style={{ background: ourBg, padding: '4px 8px' }}>-</div>
                        </Table.Summary.Cell>
                        <Table.Summary.Cell index={6} align="center">
                          <div style={{ background: theirBg, padding: '4px 8px' }}>-</div>
                        </Table.Summary.Cell>
                        <Table.Summary.Cell index={7} align="center">
                          <div style={{ background: ourBg, padding: '4px 8px' }}>
                            <Text strong style={{ fontFamily: 'monospace' }}>¥{ourTotal.toLocaleString()}</Text>
                          </div>
                        </Table.Summary.Cell>
                        <Table.Summary.Cell index={8} align="center">
                          <div style={{ background: theirBg, padding: '4px 8px' }}>
                            <Text strong style={{
                              fontFamily: 'monospace',
                              color: ourTotal === theirTotal ? '#52c41a' : '#ff4d4f',
                            }}>
                              {`¥${theirTotal.toLocaleString()}`}
                            </Text>
                          </div>
                        </Table.Summary.Cell>
                        <Table.Summary.Cell index={9} align="center">
                          {selectedRecord.reconResult === 'matched' || (ourTotal === theirTotal && selectedRecord.reconResult !== 'pending')
                            ? <Tag color="green">一致</Tag>
                            : selectedRecord.reconResult === 'pending'
                              ? <Tag>待入账</Tag>
                              : <Tag color="red">差额¥{Math.abs(ourTotal - theirTotal).toLocaleString()}</Tag>
                          }
                        </Table.Summary.Cell>
                      </Table.Summary.Row>
                    </Table.Summary>
                  );
                }}
              />
            </Card>

            {/* 款式编码汇总核对：双方按款式汇总数量与单价比对 */}
            {selectedStyleCompare.length > 0 && (
              <Card size="small" style={{ marginTop: 16 }} title={
                <Space>
                  <DiffOutlined />
                  <span>款式编码汇总核对</span>
                  {selectedStyleCompare.some(s => s.ourQty !== s.theirQty)
                    ? <Tag color="red">款式数量不相等</Tag>
                    : selectedStyleCompare.some(s => s.ourPrice !== s.theirPrice)
                      ? <Tag color={selectedDiffCanConfirm ? 'orange' : 'red'}>款式单价不一致</Tag>
                      : selectedRecord.reconResult !== 'pending' ? <Tag color="green">数量及单价一致</Tag> : null}
                </Space>
              }>
                <Table
                  size="small"
                  pagination={false}
                  rowKey="styleCode"
                  dataSource={selectedStyleCompare}
                  columns={[
                    { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode' },
                    {
                      title: '供应商数量', dataIndex: 'ourQty', key: 'ourQty', align: 'right' as const,
                      render: (v: number) => <Text style={{ fontFamily: 'monospace' }}>{v}</Text>,
                    },
                    {
                      title: '供应商单价', dataIndex: 'ourPrice', key: 'ourPrice', align: 'right' as const,
                      render: (v: number) => <Text style={{ fontFamily: 'monospace' }}>¥{Number(v || 0).toFixed(2)}</Text>,
                    },
                    {
                      title: isPurchaser ? '本方数量' : '采购商数量', dataIndex: 'theirQty', key: 'theirQty', align: 'right' as const,
                      render: (v: number, s: any) => (
                        <Text style={{
                          fontFamily: 'monospace',
                          color: selectedRecord.reconResult === 'pending' ? undefined : v === s.ourQty ? '#52c41a' : '#ff4d4f',
                          fontWeight: v === s.ourQty ? undefined : 'bold',
                        }}>
                          {selectedRecord.reconResult === 'pending' ? '-' : v}
                        </Text>
                      ),
                    },
                    {
                      title: isPurchaser ? '本方单价' : '采购商单价', dataIndex: 'theirPrice', key: 'theirPrice', align: 'right' as const,
                      render: (v: number, s: any) => (
                        <Text style={{
                          fontFamily: 'monospace',
                          color: selectedRecord.reconResult === 'pending' ? undefined : v === s.ourPrice ? '#52c41a' : '#ff4d4f',
                          fontWeight: v === s.ourPrice ? undefined : 'bold',
                        }}>
                          ¥{Number(v || 0).toFixed(2)}
                        </Text>
                      ),
                    },
                    {
                      title: '核对结果', key: 'res', align: 'center' as const,
                      render: (_: any, s: any) => (
                        selectedRecord.reconResult === 'pending'
                          ? <Tag>待入账</Tag>
                          : s.ourQty !== s.theirQty
                            ? <Tag color="red" icon={<CloseCircleOutlined />}>数量不一致</Tag>
                            : s.ourPrice !== s.theirPrice
                              ? <Tag color="red" icon={<CloseCircleOutlined />}>单价不一致</Tag>
                              : <Tag color="green" icon={<CheckCircleOutlined />}>一致</Tag>
                      ),
                    },
                  ]}
                />
              </Card>
            )}

            {/* 差异项高亮提示 */}
            {selectedRecord.reconResult === 'detail_diff' && selectedDiffAnalysis && (
              <Alert
                type={selectedDiffCanConfirm ? 'warning' : 'error'}
                message={selectedDiffAnalysis.summary || '金额一致，明细不一致'}
                description={(
                  <div style={{ color: selectedDiffCanConfirm ? '#ad6800' : '#cf1322' }}>
                    <div>单据总金额一致，但明细存在以下差异：</div>
                    {selectedDiffAnalysis.issues.length > 0 && (
                      <ul style={{ paddingLeft: 18, margin: '6px 0 0', color: '#cf1322' }}>
                        {selectedDiffAnalysis.issues.map((issue, index) => (
                          <li key={`${issue.kind}-${issue.kind === 'styleQty' ? issue.styleCode : issue.itemNo}-${index}`}>
                            {formatReconDiffIssue(issue, { ourLabel: lblOur, theirLabel: lblTheir })}
                          </li>
                        ))}
                      </ul>
                    )}
                    {selectedDiffCanConfirm && (
                      <div style={{ marginTop: 6 }}>数量和货号一致、仅明细不一致，可在操作列点击“确认入账”，核对以上差异后确认完整对账。</div>
                    )}
                  </div>
                )}
                style={{ marginTop: 16 }}
                showIcon
                icon={<ExclamationCircleOutlined />}
              />
            )}
            {selectedRecord.reconResult === 'amount_diff' && selectedDiffAnalysis && (
              <Alert
                type="error"
                message="金额不一致"
                description={(
                  <div style={{ color: '#cf1322' }}>
                    <div>单据总金额存在差异，差额为 ${selectedDiffAnalysis.amountDiff.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 元，需人工核查并处理。</div>
                    {selectedDiffAnalysis.issues.length > 0 && (
                      <ul style={{ paddingLeft: 18, margin: '6px 0 0', color: '#cf1322' }}>
                        {selectedDiffAnalysis.issues.map((issue, index) => (
                          <li key={`${issue.kind}-${issue.kind === 'styleQty' ? issue.styleCode : issue.itemNo}-${index}`}>
                            {formatReconDiffIssue(issue, { ourLabel: lblOur, theirLabel: lblTheir })}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                style={{ marginTop: 16 }}
                showIcon
                icon={<ExclamationCircleOutlined />}
              />
            )}
            {selectedRecord.reconResult === 'pending' && (
              <Alert
                type="info"
                message="等待对方入账"
                description={`单据已录入系统，等待${selectedRecord.reconType === 'customer' ? '客户' : '供应商'} ${selectedRecord.counterparty} 确认并入账。入账后将自动按单据编号 ${selectedRecord.docNo} 进行金额比对。`}
                style={{ marginTop: 16 }}
                showIcon
                icon={<ClockCircleOutlined />}
              />
            )}
          </>
        )}
      </Modal>

      {/* 闪烁提示样式：对方新增反馈时徽标闪烁 */}
      <style>{'@keyframes reconBadgeBlink{0%,100%{opacity:1}50%{opacity:.15}} .recon-badge-blink .ant-badge-count{animation:reconBadgeBlink 1s infinite;}'}</style>

      {/* ============ 对方反馈弹窗（供应商/采购商完全同步） ============ */}
      <Modal
        title={
          <Space>
            <MessageOutlined style={{ color: PRIMARY }} />
            <span>对方反馈{selectedRecord ? `（单据 ${selectedRecord.docNo}）` : ''}</span>
          </Space>
        }
        open={feedbackVisible}
        onCancel={() => setFeedbackVisible(false)}
        footer={
          <Space>
            <Button onClick={() => setFeedbackVisible(false)}>关闭</Button>
            <Button type="primary" icon={<SendOutlined />} onClick={() => selectedRecord && submitFeedback(selectedRecord)}>提交反馈</Button>
          </Space>
        }
        width={760}
      >
        <div style={{ maxHeight: 340, overflow: 'auto', marginBottom: 12 }}>
          {feedbackEntries.length === 0 && <Text type="secondary">暂无反馈内容</Text>}
          {feedbackEntries.map(e => (
            <Card
              key={e.id}
              size="small"
              style={{ marginBottom: 8 }}
              title={
                <Space>
                  <Tag color={e.side === 'supplier' ? 'gold' : 'blue'}>{e.side === 'supplier' ? '供应商' : '采购商'}</Tag>
                  <Text strong>{e.author}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>{e.time.replace('T', ' ').substring(0, 16)}</Text>
                </Space>
              }
            >
              {e.reasons.length > 0 && (
                <div style={{ marginBottom: 4 }}>{e.reasons.map(rs => <Tag key={rs} color="red">{rs}</Tag>)}</div>
              )}
              {e.note && <Paragraph style={{ marginBottom: 4, whiteSpace: 'pre-wrap' }}>{e.note}</Paragraph>}
              {e.images.length > 0 && (
                <Image.PreviewGroup items={e.images}>
                  <Space>{e.images.map((im, i) => <Image key={i} src={im} width={64} height={64} style={{ objectFit: 'cover', borderRadius: 4 }} />)}</Space>
                </Image.PreviewGroup>
              )}
            </Card>
          ))}
        </div>
        <Divider style={{ margin: '8px 0' }} />
        <div style={{ marginBottom: 8 }}>
          <Text type="secondary">原因选项（可自定义添加，输入后回车）：</Text>
          <Select
            mode="tags"
            style={{ width: '100%' }}
            placeholder="选择或输入自定义原因"
            value={feedbackReasons}
            onChange={setFeedbackReasons}
            options={MISMATCH_REASONS.map(r => ({ label: r, value: r }))}
          />
        </div>
        <Input.TextArea rows={2} placeholder="备注文字说明" value={feedbackNote} onChange={e => setFeedbackNote(e.target.value)} style={{ marginBottom: 8 }} />
        <Space>
          <Upload accept="image/*" showUploadList={false} beforeUpload={f => { readImageFile(f, setFeedbackImage); return false; }}>
            <Button icon={<PictureOutlined />}>上传图片</Button>
          </Upload>
          <Text type="secondary" style={{ fontSize: 12 }}>支持 Ctrl+V 粘贴剪切板图片</Text>
          {feedbackImage && <Image src={feedbackImage} width={48} height={48} style={{ objectFit: 'cover', borderRadius: 4 }} />}
          {feedbackImage && <Button size="small" danger onClick={() => setFeedbackImage('')}>移除图片</Button>}
        </Space>
      </Modal>

      {/* ============ 账目不符弹窗（采购商：账单不符按键） ============ */}
      <Modal
        title={
          <Space>
            <ExclamationCircleOutlined style={{ color: '#ff4d4f' }} />
            <span>账目不符{mismatchRecord ? `（单据 ${mismatchRecord.docNo}）` : ''}</span>
          </Space>
        }
        open={mismatchVisible}
        onCancel={() => setMismatchVisible(false)}
        onOk={handleMismatchSubmit}
        okText="确认标记不符"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        width={640}
      >
        <Alert type="error" showIcon style={{ marginBottom: 12 }} message="标记后采购账单对账结果更新为“不相符”，以下原因与说明将同步反馈给供应商" />
        <div style={{ marginBottom: 8 }}>
          <Text type="secondary">具体原因（可多选，可自定义添加，输入后回车）：</Text>
          <Select
            mode="tags"
            style={{ width: '100%' }}
            placeholder="选择或输入自定义原因"
            value={mismatchReasons}
            onChange={setMismatchReasons}
            options={MISMATCH_REASONS.map(r => ({ label: r, value: r }))}
          />
        </div>
        <Input.TextArea rows={3} placeholder="备注文字说明" value={mismatchNote} onChange={e => setMismatchNote(e.target.value)} style={{ marginBottom: 8 }} />
        <Space>
          <Upload accept="image/*" showUploadList={false} beforeUpload={f => { readImageFile(f, setMismatchImage); return false; }}>
            <Button icon={<PictureOutlined />}>上传图片</Button>
          </Upload>
          <Text type="secondary" style={{ fontSize: 12 }}>支持 Ctrl+V 粘贴剪切板图片</Text>
          {mismatchImage && <Image src={mismatchImage} width={48} height={48} style={{ objectFit: 'cover', borderRadius: 4 }} />}
          {mismatchImage && <Button size="small" danger onClick={() => setMismatchImage('')}>移除图片</Button>}
        </Space>
      </Modal>

      {/* ============ 录入单据模态框 ============ */}
      <Modal
        title={
          <Space>
            <FileTextOutlined style={{ color: PRIMARY }} />
            <span>录入{entryType === 'customer' ? '客户' : '供应商'}单据</span>
          </Space>
        }
        open={entryVisible}
        onCancel={() => { setEntryVisible(false); entryForm.resetFields(); }}
        onOk={handleEntryConfirm}
        okText="录入单据"
        cancelText="取消"
        width={700}
      >
        <div style={{
          background: '#e6f7ff', border: '1px solid #91d5ff', borderRadius: 8,
          padding: '10px 16px', marginBottom: 20, marginTop: 8,
        }}>
          <InfoCircleOutlined style={{ color: '#1890ff', marginRight: 8 }} />
          <Text style={{ color: '#0050b3', fontSize: 13 }}>
            录入后单据状态为"等待对方入账"。{entryType === 'customer' ? '客户' : '供应商'}确认入账后，系统将自动以单据编号进行金额比对。
          </Text>
        </div>

        <Form autoComplete="off" form={entryForm} layout="vertical">
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="counterparty"
                label={entryType === 'customer' ? '选择客户' : '选择供应商'}
                rules={[{ required: true, message: `请选择${entryType === 'customer' ? '客户' : '供应商'}` }]}
              >
                <Select
                  placeholder={`请选择${entryType === 'customer' ? '客户' : '供应商'}`}
                  showSearch
                  optionFilterProp="children"
                >
                  {entryType === 'customer' ? (
                    <>
                      <Option value="华东科技有限公司">华东科技有限公司</Option>
                      <Option value="南方精密制造">南方精密制造</Option>
                      <Option value="西部电子股份">西部电子股份</Option>
                      <Option value="中联重科股份">中联重科股份</Option>
                      <Option value="长三角贸易集团">长三角贸易集团</Option>
                      <Option value="北京智能装备">北京智能装备</Option>
                      <Option value="深圳创新科技">深圳创新科技</Option>
                    </>
                  ) : (
                    <>
                      <Option value="北方钢铁集团">北方钢铁集团</Option>
                      <Option value="东南新材料公司">东南新材料公司</Option>
                      <Option value="华北机电设备">华北机电设备</Option>
                      <Option value="宝钢股份">宝钢股份</Option>
                      <Option value="西南铝业">西南铝业</Option>
                      <Option value="SKF中国">SKF中国</Option>
                      <Option value="西门子">西门子</Option>
                    </>
                  )}
                </Select>
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item
                name="entryDate"
                label="单据日期"
                rules={[{ required: true, message: '请选择日期' }]}
                initialValue={new Date().toISOString().split('T')[0]}
              >
                <Input readOnly placeholder={new Date().toISOString().split('T')[0]} />
              </Form.Item>
            </Col>
          </Row>

          {/* 明细列表 */}
          <Form.Item label="单据明细" required>
            <Form.List name="items" initialValue={[{ itemNo: '', itemName: '', ourQty: 0, ourPrice: 0 }]}>
              {(fields, { add, remove }) => (
                <>
                  {fields.map(({ key, name, ...rest }, index) => (
                    <Row key={key} gutter={8} align="middle" style={{ marginBottom: 8 }}>
                      <Col span={4}>
                        <Form.Item
                          {...rest}
                          name={[name, 'itemNo']}
                          rules={[{ required: true, message: '货号' }]}
                          noStyle
                        >
                          <Input placeholder="货号" size="small" />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          {...rest}
                          name={[name, 'itemName']}
                          rules={[{ required: true, message: '名称' }]}
                          noStyle
                        >
                          <Input placeholder="货品名称" size="small" />
                        </Form.Item>
                      </Col>
                      <Col span={4}>
                        <Form.Item
                          {...rest}
                          name={[name, 'ourQty']}
                          rules={[{ required: true, message: '数量' }]}
                          noStyle
                        >
                          <InputNumber placeholder="数量" min={1} size="small" style={{ width: '100%' }} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          {...rest}
                          name={[name, 'ourPrice']}
                          rules={[{ required: true, message: '单价' }]}
                          noStyle
                        >
                          <InputNumber placeholder="单价" min={0} size="small" style={{ width: '100%' }} prefix="¥" />
                        </Form.Item>
                      </Col>
                      <Col span={4}>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          小计：¥{(
                            (entryForm.getFieldValue(['items', name, 'ourQty']) || 0) *
                            (entryForm.getFieldValue(['items', name, 'ourPrice']) || 0)
                          ).toLocaleString()}
                        </Text>
                      </Col>
                      <Col span={2}>
                        {fields.length > 1 && (
                          <Button type="link" danger size="small" onClick={() => remove(name)}>删除</Button>
                        )}
                      </Col>
                    </Row>
                  ))}
                  <Button type="dashed" onClick={() => add({ itemNo: '', itemName: '', ourQty: 0, ourPrice: 0 })} block size="small">
                    + 添加明细行
                  </Button>
                </>
              )}
            </Form.List>
          </Form.Item>

          <Divider />
          <div style={{ textAlign: 'right' }}>
            <Text type="secondary">单据总金额：</Text>
            <Text strong style={{ fontSize: 18, fontFamily: 'monospace', color: PRIMARY }}>
              ¥{(
                (entryForm.getFieldValue('items') || []).reduce(
                  (sum: number, item: any) => sum + ((item?.ourQty || 0) * (item?.ourPrice || 0)), 0
                )
              ).toLocaleString()}
            </Text>
          </div>
        </Form>
      </Modal>

      {/* ============ 手动关联单据弹窗（采购商平台） ============ */}
      <Modal
        title={
          <Space>
            <LinkOutlined style={{ color: PRIMARY }} />
            <span>{isPurchaser ? '手动关联采购账单' : '手动关联供应商账单'}</span>
          </Space>
        }
        open={linkVisible}
        onCancel={() => setLinkVisible(false)}
        onOk={handleLinkConfirm}
        okText="确认关联"
        cancelText="取消"
        width={880}
      >
        <div style={{
          background: '#e6f7ff', border: '1px solid #91d5ff', borderRadius: 8,
          padding: '10px 16px', marginBottom: 12, marginTop: 8,
        }}>
          <InfoCircleOutlined style={{ color: '#1890ff', marginRight: 8 }} />
          <Text style={{ color: '#0050b3', fontSize: 13 }}>
            {isPurchaser
              ? `未按单据编号「${linkRecord?.docNo}」自动匹配到采购账单，请手动选择要关联的账单，关联后系统将自动核对明细与总金额（款式编码汇总核对数量）。`
              : `采购商发起的对账未匹配到供应商账单，请手动选择未完成对账的账单进行关联，关联后系统将自动核对明细与总金额。`}
          </Text>
        </div>
        <Row gutter={8} style={{ marginBottom: 10 }}>
          <Col span={5}>
            <Input size="small" allowClear placeholder={isPurchaser ? '单据编号' : '出库单号/单据编号'} value={linkSearch.no} onChange={e => setLinkSearch(p => ({ ...p, no: e.target.value }))} />
          </Col>
          <Col span={4}>
            <Input size="small" allowClear placeholder={isPurchaser ? '供应商' : '采购商'} value={linkSearch.supplier} onChange={e => setLinkSearch(p => ({ ...p, supplier: e.target.value }))} />
          </Col>
          <Col span={4}>
            <Input size="small" allowClear placeholder="日期" value={linkSearch.date} onChange={e => setLinkSearch(p => ({ ...p, date: e.target.value }))} />
          </Col>
          <Col span={3}>
            <Input size="small" allowClear placeholder="数量" value={linkSearch.qty} onChange={e => setLinkSearch(p => ({ ...p, qty: e.target.value }))} />
          </Col>
          <Col span={4}>
            <Input size="small" allowClear placeholder="金额" value={linkSearch.amount} onChange={e => setLinkSearch(p => ({ ...p, amount: e.target.value }))} />
          </Col>
          <Col span={4}>
            <Space size={4}>
              <Button size="small" type="primary" icon={<SearchOutlined />} onClick={() => { reloadAfterPull(() => { void loadReconciliationFromServer(false); }); setLinkSearchApplied({ ...linkSearch }); }}>查询</Button>
              <Button size="small" icon={<ReloadOutlined />} onClick={() => { setLinkSearch({ ...emptyLinkSearch }); setLinkSearchApplied({ ...emptyLinkSearch }); setLinkPick(''); }}>重置</Button>
            </Space>
          </Col>
        </Row>
        <Table
          bordered
          size="small"
          rowKey={isPurchaser ? 'key' : 'id'}
          dataSource={linkFilteredBills}
          pagination={false}
          scroll={{ y: 320 }}
          rowSelection={{
            type: 'radio',
            selectedRowKeys: linkPick ? [linkPick] : [],
            onChange: keys => setLinkPick(String(keys[0] || '')),
          }}
          columns={isPurchaser ? [
            { title: '单据编号', dataIndex: 'outboundNo', key: 'outboundNo', width: 130 },
            { title: '供应商', dataIndex: 'supplier', key: 'supplier', width: 140, render: (v: string) => v || '-' },
            { title: '日期', dataIndex: 'date', key: 'date', width: 110 },
            { title: '数量', dataIndex: 'totalQty', key: 'totalQty', width: 70, align: 'right' as const },
            {
              title: '采购金额', dataIndex: 'totalAmount', key: 'totalAmount', width: 110, align: 'right' as const,
              render: (v: number) => `¥${(Number(v) || 0).toFixed(2)}`,
            },
            {
              title: '对账结果', key: 'reconcileResult', width: 100, align: 'center' as const,
              render: (_: any, b: any) => linkReconTagOf(b.reconcileResult),
            },
            {
              title: '关联状态', key: 'linkStatus', width: 90,
              render: (_: any, b: any) => {
                const linked = dataSource.some(r => r.matchedBillKey === b.key);
                return linked ? <Tag color="red" style={{ fontWeight: 500 }}>已关联</Tag> : <Text type="secondary">未关联</Text>;
              },
            },
          ] : [
            { title: '出库单号', dataIndex: 'outboundNo', key: 'outboundNo', width: 130 },
            { title: '单据编号', dataIndex: 'id', key: 'id', width: 110 },
            { title: '日期', dataIndex: 'date', key: 'date', width: 100 },
            { title: '数量', key: 'qty', width: 70, align: 'right' as const, render: (_: any, b: any) => linkQtyOf(b) },
            {
              title: '金额', dataIndex: 'totalAmount', key: 'totalAmount', width: 100, align: 'right' as const,
              render: (v: number) => `¥${(Number(v) || 0).toFixed(2)}`,
            },
            {
              title: '对账结果', key: 'reconResult', width: 100, align: 'center' as const,
              render: (_: any, b: any) => linkReconTagOf(b.reconResult),
            },
            {
              title: '关联状态', key: 'linkStatus', width: 90,
              render: (_: any, b: any) => {
                const linked = dataSource.some(r => r.orderNo === b.id);
                return linked ? <Tag color="red" style={{ fontWeight: 500 }}>已关联</Tag> : <Text type="secondary">未关联</Text>;
              },
            },
          ]}
          locale={{ emptyText: '暂无采购账单' }}
        />
      </Modal>
    </div>
  );
};

export default ReconciliationManage;
