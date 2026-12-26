import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  Card, Row, Col, Typography, Table, Tag, Button, Space, Modal, Form, Input, InputNumber, Select, message, Badge, Tooltip, Tabs, Descriptions, Empty, Image, Radio, Alert, Checkbox,
} from 'antd';
import { useNavigate } from 'react-router-dom';
import {
  PlusOutlined,
  SearchOutlined,
  ReloadOutlined,
  ExportOutlined,
  EyeOutlined,
  EditOutlined,
  LinkOutlined,
  UserOutlined,
  CopyOutlined,
  InfoCircleOutlined,
  DisconnectOutlined,
  PictureOutlined,
  CloseCircleOutlined,
  DollarOutlined,
  QuestionCircleOutlined,
  WalletOutlined,
  HistoryOutlined,
  FileTextOutlined,
  CalendarOutlined,
  SettingOutlined,
  InboxOutlined,
  RollbackOutlined,
} from '@ant-design/icons';
import { Popconfirm } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { saveDataset } from '../utils/dataStore';
import AsOfDebtModal from '../components/AsOfDebtModal';
import EnterpriseCertModal, { CertBadge, fetchCertStatus, fetchCertBatch } from '../components/EnterpriseCertModal';
import FieldConfigModal from '../components/FieldConfigModal';
import type { CertInfo } from '../components/EnterpriseCertModal';
import { flushDatasetUploadAsync, pullDatasetsForKeys, reloadAfterPull } from '../utils/serverSync';
import { readLocalBankAccounts, loadBankAccountsAsync } from '../utils/bankAccountSource';
import { buildBankAccountOptions, filterBankAccountOption } from '../utils/bankAccountDisplay';
import { loadCustomerArchives, appendCustomerArchive, archiveMatchesParty, archiveActiveForParty, pruneArchivedBound, unarchiveParty, migrateTombsToArchive, customerArchiveKey } from '../utils/customerArchive';
import type { CustomerArchiveEntry } from '../utils/customerArchive';
import { flushCooperationUpload } from '../utils/cooperationApi';
import { flushCustomerUpload, hydrateCustomer } from '../utils/customerApi';
import {
  CUSTOMER_CODE_PREFIX, ensureEntityCodes, findSameNameEntry, genCustomerCode, resolveCustomerCode,
} from '../utils/entityCode';
import { subscribeRemoteDataset } from '../utils/remoteRefresh';
import { safeSetItem } from '../utils/storageQuota';
import { isAccountingMode, writeAutoEntries, loadSubjectOptions, subjectFilterOption } from '../utils/accountingBridge';
import { loadTenantUsers } from '../utils/tenantUsers';
import { getProvinceOptions, getCityOptions, getDistrictOptions, CHINA_REGIONS } from '../utils/regions';
import {
  loadCustomerSummary, ensureCustomerSummaryBuilt, incrementCustomerReceived,
  verifyCustomerSummary, verifyCustomerPurchase, repairCustomerSummaryBulk, scheduleCustomerRefresh, startIdlePatrol,
} from '../utils/paySummary';
import type { CustomerSummaryEntry } from '../utils/paySummary';
import { canFn, usePermTick } from '../utils/perm';
import { compressImageFile } from '../utils/imageCompress';
import { absoluteImageUrl } from '../utils/imageSpace';
import { getCurrentUserDisplayName } from '../utils/billLog';
import { cryptoRand } from '../utils/cooperationInvite';
import { createInviteRecord, findUnusedInviteForCustomer, findInviteRecord, buildCustomerInviteLink } from '../utils/inviteRegistry';
import type { InviteRecord } from '../utils/inviteRegistry';
import { startCooperationTermination, cancelCooperationTermination, TERMINATE_GRACE_MS } from '../utils/cooperationTerminate';
import { resolveLatestCompanyName, buildCredIndex } from '../utils/nameSync';
import { withCooperationCreds, myCompanyNo, purchaserNoOf, ensureCredsMigrated, noOfUser, isTargetSupplierApp, amTargetSupplier, noFromUsername, noFromCompanyName, findUserByNoOrUniqueName, ambiguousCompanyNames, uniqueCompanyRootByName } from '../utils/cooperationCred';
import { reconcileCooperationPairs, pruneInvalidCooperationRows } from '../utils/cooperationReconcile';
import { hydrateCooperation } from '../utils/cooperationApi';
import { dedupeBoundPurchasers } from '../utils/boundPurchaserDedupe';
import { copyText } from '../utils/clipboard';
import { loadSupplierReceiptInbox, markReceiptInboxHandled, inboxRowBelongsTo } from '../utils/supplierReceiptInbox';
import type { SupplierReceiptInboxRow } from '../utils/supplierReceiptInbox';
import { fetchAnalyticsSummary } from '../utils/analyticsApi';
import { claimedIdentitiesOf, pickUnlistedServerRows, resolveHeaderDebt, debtGapAmount } from '../utils/customerDebtReconcile';
import { revokeCustomerReceipt } from '../utils/customerReceiptRevoke';

const { Text } = Typography;
const { Option } = Select;

const PRIMARY = '#1e4a7e';
const COOPERATION_APPLICATIONS_KEY = 'cooperation_applications';

// 信用额度调整记录接口
interface CreditAdjustRecord {
  key: string;
  customerId: string;
  customerName: string;
  type: 'increase' | 'decrease';
  amount: number;
  date: string;
  remark?: string;
  operator?: string;
}

// 客户对账单记录（生成历史：用于本期区间起点计算与历史查看）
interface CustomerStatement {
  key: string;
  no: string;                 // 对账单编号
  customerId: string;
  customerName: string;
  createdAt: string;          // 生成时间
  periodFrom: string;         // 本期起点（上次生成时间，空=不限）
  periodTo: string;           // 本期终点（本次生成时间）
  cumulativeDebt: number;     // 累计欠款金额（应收欠款）
  openingDebt: number;        // 期初欠款 = 累计欠款 - 本期新增采购 + 本期新增收款
  newPurchaseAmount: number;  // 本期新增采购金额
  newPurchaseQty: number;     // 本期新增采购数量
  newReceiptAmount: number;   // 本期新增收款金额
  billCount: number;
  bills: { billNo: string; date: string; qty: number; amount: number }[];
  receipts: { receiptNo: string; date: string; amount: number }[];
  legalPerson: string;        // 法人代表（无则为空）
  contactPerson: string;
  contactPhone: string;
}

// 信用额度调整独立存储 key
const getCreditAdjustKey = () => 'credit_adjustments_' + getDataOwner();

// 从 localStorage 加载信用额度调整记录
const loadCreditAdjustments = (): CreditAdjustRecord[] => {
  try {
    const raw = localStorage.getItem(getCreditAdjustKey());
    return JSON.parse(raw || '[]');
  } catch { return []; }
};

// 保存信用额度调整记录（安全写入 + 等待服务端确认落库 + 回读校验）
const saveCreditAdjustments = async (records: CreditAdjustRecord[]) => {
  const key = getCreditAdjustKey();
  const json = JSON.stringify(records);
  // 使用 safeSetItem 保证写入成功（配额溢出时自动清理重试）
  safeSetItem(key, json);
  // 同步写入 _ts 时间戳，防止 pullAllDatasets 用服务端旧数据覆盖
  safeSetItem(`${key}_ts`, String(Date.now()));
  saveDataset(key, json);
  // 立即推送权威真表并等待完成（额度调整已迁 /api/customer/*；离线时 customerApi 重试队列补传）
  await flushCustomerUpload(key);
  // 回读校验：确认 localStorage 中的数据与写入一致
  try {
    const readback = localStorage.getItem(key);
    if (readback !== json) {
      console.warn('[credit_adjust] 回读校验不一致，重新写入');
      safeSetItem(key, json);
      safeSetItem(`${key}_ts`, String(Date.now()));
    }
  } catch { /* ignore */ }
};

// 客户信息接口
interface CustomerRecord {
  key: string;
  id: string;
  name: string;
  level: string;
  contact: string;
  phone: string;
  region: string;
  credit: number;
  baseCredit?: number; // 原始基础额度（表格数据源中保留，避免被有效额度覆盖后二次叠加）
  status: string;
  date: string;
  type: 'direct' | 'purchaser'; // 直接客户或已合作的采购商
  bindStatus?: string; // 合作状态
  bindDate?: string; // 合作日期（可选）
  terminateAt?: number; // 终止合作生效时间戳（宽限期到期自动完成）
  terminateBy?: string; // 终止发起方：supplier/purchaser
  salesman?: string; // 业务员
  totalPurchase?: number; // 采购总额(元)：账单明细商品总额合计自动统计
  receivedPayment?: number; // 已收货款(元)：仅手工登记收款合计
  dueAmount?: number; // 应收欠款(元)：服务端按同一主体计算
  orderOccupied?: number; // 订单占用(元)：未发货的采购商推送/余额支付订单金额合计
  remainingCredit?: number; // 剩余额度(元)：服务端统一公式计算
  purchaserUsername?: string; // 采购商账号用户名（用于查找企业信息）
  legalPerson?: string; // 法人代表
  wechatQr?: string; // 微信二维码
  businessAddress?: string; // 经营地址
  email?: string; // 电子邮箱
  province?: string; // 省
  city?: string; // 市
  district?: string; // 区
  detailAddress?: string; // 详细地址
  purchaserNo?: string; // 采购商编号（采购商公司编号）
  remark?: string; // 备注（公司简称等）
  serverGapRow?: boolean; // 服务端有挂账但本机无客户档案的「待核档案」占位行（只读，不参与任何写路径）
}

interface CustomerServerStats {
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
  occupyingOrders: {
    orderId: string;
    orderStatus: string;
    amount: number;
    orderSource: string;
    payMethod: string;
    createTime: string;
  }[];
}

interface CustomerCreditSummaryResponse {
  generatedAt: string;
  rows: CustomerServerStats[];
  archivedRows: CustomerServerStats[];
  totals: {
    purchaseAmount: number;
    receivedAmount: number;
    dueAmount: number;
    orderOccupied: number;
  };
}

// 服务端主体统计行 → 多路身份索引（身份键 > 档案 id > 账号 > 编号），主列表与归档页签共用
function indexCustomerStats(list: CustomerServerStats[]) {
  const byIdentity = new Map<string, CustomerServerStats>();
  const byId = new Map<string, CustomerServerStats>();
  const byUsername = new Map<string, CustomerServerStats>();
  const byNo = new Map<string, CustomerServerStats>();
  list.forEach((row) => {
    if (row.identity) byIdentity.set(row.identity, row);
    [...(row.customerIds || []), row.customerId].filter(Boolean).forEach(id => byId.set(String(id), row));
    [...(row.customerUsernames || []), row.customerUsername].filter(Boolean).forEach(username => byUsername.set(String(username), row));
    [...(row.customerNos || []), row.customerNo].filter(Boolean).forEach(no => byNo.set(String(no), row));
  });
  return { byIdentity, byId, byUsername, byNo };
}

// 绑定的采购商接口
interface BoundPurchaser {
  key: string;
  id: string;
  purchaserName: string;
  purchaserContact: string;
  purchaserPhone: string;
  bindDate: string;
  status: 'approved' | 'terminated' | 'terminating';
  customerId?: string; // 关联的直接客户ID（从邀约合作发起的）
  purchaserUsername?: string; // 采购商账号用户名（用于查找企业信息）
  purchaserNo?: string; // 采购商公司编号（同名公司时的唯一身份凭证）
  legalPerson?: string; // 法人代表
  wechatQr?: string; // 微信二维码
  businessAddress?: string; // 经营地址
  email?: string; // 电子邮箱
  province?: string; // 省
  city?: string; // 市
  district?: string; // 区
  detailAddress?: string; // 详细地址
  salesman?: string; // 业务员（无关联客户档案的采购商行独立存储）
  level?: string; // 客户等级（无关联客户档案的采购商行独立存储）
}

// 初始演示数据已下线：生产环境不预置任何测试客户，新客户一律由用户自行录入
const initialCustomers: CustomerRecord[] = [];

// 遗留演示数据 ID（用于一次性清理历史 localStorage 中残留的 mock 数据）
const LEGACY_DEMO_CUSTOMER_IDS = new Set(['CUST-10001', 'CUST-10002', 'CUST-10003', 'CUST-10004', 'CUST-10005']);
const LEGACY_DEMO_BOUND_IDS = new Set(['BIND-001']);
const LEGACY_DEMO_BOUND_NAMES = new Set(['东莞精工制造采购部']);

// 模拟已绑定的采购商数据（已下线）
const initialBoundPurchasers: BoundPurchaser[] = [];

// 数据归属账号：子账号使用主账号的 username，确保数据共享
const getDataOwner = () => {
  const isSub = localStorage.getItem('isSubAccount') === 'true';
  if (isSub) return localStorage.getItem('parentAccount') || localStorage.getItem('username') || '';
  return localStorage.getItem('username') || '';
};

// ============ 付款凭证上传组件（点击或 Ctrl+V 粘贴，自动压缩防止超出存储配额） ============
const ReceiptVoucherUpload: React.FC<{ value?: string; onChange?: (v: string) => void }> = ({ value, onChange }) => {
  const [previewVisible, setPreviewVisible] = useState(false);
  const readFile = (file: File) => {
    compressImageFile(file).then(compressed => {
      onChange?.(compressed);
    }).catch(() => message.error('图片处理失败'));
  };
  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) readFile(file);
        break;
      }
    }
  };
  return (
    <div onPaste={handlePaste} tabIndex={0} style={{ outline: 'none' }}>
      {value ? (
        <div style={{ position: 'relative', display: 'inline-block' }}>
          <img src={absoluteImageUrl(value)} alt="付款凭证" style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 6, border: '1px solid #d9d9d9', cursor: 'pointer' }}
            onClick={() => setPreviewVisible(true)} />
          <CloseCircleOutlined
            style={{ position: 'absolute', top: -6, right: -6, color: '#ff4d4f', fontSize: 16, cursor: 'pointer', background: '#fff', borderRadius: '50%' }}
            onClick={(e) => { e.stopPropagation(); onChange?.(''); }} />
          <Image src={absoluteImageUrl(value)} style={{ display: 'none' }} preview={{ visible: previewVisible, onVisibleChange: setPreviewVisible, src: absoluteImageUrl(value) }} />
        </div>
      ) : (
        <div
          onClick={() => {
            const input = document.createElement('input');
            input.type = 'file'; input.accept = 'image/*';
            input.onchange = () => { const f = input.files?.[0]; if (f) readFile(f); };
            input.click();
          }}
          style={{ width: 96, height: 96, border: '1px dashed #d9d9d9', borderRadius: 6, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', background: '#fafafa' }}
        >
          <PictureOutlined style={{ fontSize: 20, color: '#bbb' }} />
          <span style={{ fontSize: 10, color: '#bbb', marginTop: 4 }}>点击或Ctrl+V</span>
        </div>
      )}
    </div>
  );
};

/** 批量判定上下文：一次构建歧义名表与账号→编号表，避免嵌套循环里每行重新解析 registeredUsers */
interface PartyCtx { ambiguous?: Set<string>; noByUn?: Map<string, string> }

/**
 * 绑定行/申请记录 ↔ 客户档案 的同一采购商判定：账号等值 > 公司编号等值 > 名称全等且全库唯一主体命中。
 * 两家独立公司恰好同名时名称档不认：否则编辑/终止/删除其中一家会连带改到另一家的绑定行。
 */
const samePurchaserParty = (row: any, cust: any, ctx?: PartyCtx): boolean => {
  const noOfUn = (un: string) => (ctx?.noByUn ? (ctx.noByUn.get(un) || '') : noFromUsername(un));
  const ru = String(row?.purchaserUsername || '').trim();
  const cu = String(cust?.purchaserUsername || '').trim();
  if (ru && cu && ru === cu) return true;
  const rn = String(row?.purchaserNo || '').trim() || noOfUn(ru);
  const cn = String(cust?.purchaserNo || '').trim() || noOfUn(cu) || noFromCompanyName(cust?.name);
  if (rn && cn) return rn === cn;
  if (ru && cu) return false;
  const nm = String(cust?.name || cust?.purchaserCompanyName || '').trim();
  const rnm = String(row?.purchaserName || row?.purchaserCompanyName || '').trim();
  if (!nm || nm !== rnm) return false;
  return ctx?.ambiguous ? !ctx.ambiguous.has(nm) : !!uniqueCompanyRootByName(nm);
};

/** 归档判定上下文（与 partyCtx 同口径：歧义名表 + 账号→编号表，一次构建复用） */
const buildArchiveCtx = (): PartyCtx => {
  const ctx: PartyCtx = { ambiguous: ambiguousCompanyNames(), noByUn: new Map<string, string>() };
  try {
    const usAll: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    (Array.isArray(usAll) ? usAll : []).forEach((u: any) => { if (u?.username) ctx.noByUn!.set(String(u.username), noOfUser(u)); });
  } catch { /* ignore */ }
  return ctx;
};

/** 客户档案行是否命中归档册（直客行字段口径：name→purchaserName） */
const isArchivedCustomerRow = (c: any, archives: CustomerArchiveEntry[], ctx?: PartyCtx): boolean =>
  archives.some(a => archiveMatchesParty(a, { purchaserUsername: c?.purchaserUsername, purchaserNo: c?.purchaserNo, purchaserName: c?.name }, ctx));

/** 应收欠款金额（与表格「应收欠款(元)」列、页签统计同一口径：采购总额 - 已收货款，保留两位小数） */
const customerReceivableDebt = (r: { dueAmount?: number; totalPurchase?: number; receivedPayment?: number }): number =>
  r.dueAmount !== undefined
    ? Math.round((Number(r.dueAmount) || 0) * 100) / 100
    : Math.round(((Number(r.totalPurchase) || 0) - (Number(r.receivedPayment) || 0)) * 100) / 100;

// 从 localStorage 读取当前登录供应商的真实绑定数据（按数据归属账号隔离）
export const loadBoundPurchasersFromStorage = (): BoundPurchaser[] => {
  // 同一采购商被不同写点以不同 id 重复落行（供应商审批 BIND-<时间戳> / 派生补入 BIND-<账号后6位>）时先归并自愈：
  // 只显示一行，并申报被合并行的删除，避免服务端并集把旧行复活
  dedupeBoundPurchasers(getDataOwner());
  // 自愈剪枝：自引用行（自己绑自己）与三无行先清掉，否则历史脏行经 hydrate 镜像回流后恒显为客户
  pruneInvalidCooperationRows(getDataOwner());
  let bound: BoundPurchaser[] = [];
  try {
    const storageKey = 'boundPurchasers_' + getDataOwner();
    const data = localStorage.getItem(storageKey);
    if (data) {
      const parsed = JSON.parse(data) as BoundPurchaser[];
      if (Array.isArray(parsed)) bound = parsed.filter(b => !LEGACY_DEMO_BOUND_IDS.has(b.id) && !LEGACY_DEMO_BOUND_NAMES.has(b.purchaserName));
    }
  } catch { /* ignore */ }
  // 终止态单调守卫快照：解除合作不可逆，防派生链路（镜像/申请数据在他端缺失或滞后）
  // 把已终止/解除中降级回已合作（主/子账号与跨浏览器状态分叉的根因之一）
  const storedTermStatus = new Map<string, string>();
  bound.forEach((b: any) => {
    const k = b?.purchaserUsername || b?.purchaserName || '';
    if (k && (b.status === 'terminated' || b.status === 'terminating')) storedTermStatus.set(k, b.status);
  });
  // 派生前回状态快照：供末尾回写比对（派生结果必须落库上传，否则子账号/他端永远读到旧存储态）
  const storedStatusSnap = new Map<string, string>();
  bound.forEach((b: any) => { storedStatusSnap.set(String(b?.purchaserUsername || b?.purchaserName || ''), String(b?.status || '')); });
  // 名称歧义表与账号→编号表：本函数要遍历所有租户键 × 所有条目，一次构建供后续凭证判定复用
  const partyCtx: PartyCtx = { ambiguous: ambiguousCompanyNames(), noByUn: new Map<string, string>() };
  try {
    const usAll: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    (Array.isArray(usAll) ? usAll : []).forEach((u: any) => { if (u?.username) partyCtx.noByUn!.set(String(u.username), noOfUser(u)); });
  } catch { /* ignore */ }
  // 归档登记册：派生兜底跳过已归档主体 + 剪枝复活回流行（详见 utils/customerArchive）；存量删除墓碑首载迁移
  migrateTombsToArchive(getDataOwner());
  const archives = loadCustomerArchives(getDataOwner());
  // 兜底合并：已批准的合作申请（防止个别批准路径未回写 boundPurchasers 导致客户缺失）
  try {
    const owner = getDataOwner();
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { /* ignore */ }
    const me = users.find((u: any) => u.username === owner);
    const myCompany = me?.companyName || owner;
    // 供应商侧归属判定统一用「编号等值」，名称只作为解析不到编号时的兜底（同名多账号时不再互相串数据）
    const amSupplier = (a: any) => isTargetSupplierApp(a, { owner, company: myCompany, no: noOfUser(me) });
    const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
    if (Array.isArray(apps)) {
      const tsOfApp = (a: any) => Date.parse(String(a.approveDate || a.applyDate || '').replace(/-/g, '/')) || 0;
      const samePurchaserOf = (c: any, t: any) => samePurchaserParty(c, t, partyCtx);
      const approvedTerminateApps = apps.filter((a: any) => a.type === 'terminate' && a.status === 'approved' && amSupplier(a));
      const coopAppsOfMine = apps.filter((a: any) => (a.type || 'cooperation') === 'cooperation' && !a.superseded && (a.status === 'approved' || a.status === 'pending') && amSupplier(a));
      // 已批准解除申请对应的采购商：解除后若存在更新的合作申请（重新合作），该终止申请不得再回滚状态
      // 按凭证而非名称集合判定：同名两家采购商时，一家解除不得把另一家也置为已终止
      const effectiveTerminateApps = approvedTerminateApps
        .filter((t: any) => !coopAppsOfMine.some((c: any) => samePurchaserOf(c, t) && tsOfApp(c) > tsOfApp(t)));
      // 已有绑定记录同步解除状态
      bound = bound.map((bp: any) =>
        effectiveTerminateApps.some((t: any) => samePurchaserParty(bp, t, partyCtx)) && bp.status !== 'terminated' ? { ...bp, status: 'terminated' } : bp
      );
      // 自愈：条目为已解除但存在更新的已批准合作申请（历史回滚残留）→ 内存恢复已合作；存储由 reconcile 收敛落盘
      bound = bound.map((bp: any) => {
        if (bp.status !== 'terminated') return bp;
        const tTs = Math.max(0, ...approvedTerminateApps.filter((t: any) => samePurchaserParty(bp, t, partyCtx)).map(tsOfApp));
        const newer = coopAppsOfMine.find((c: any) => c.status === 'approved' && samePurchaserParty(bp, c, partyCtx) && tsOfApp(c) > tTs);
        return newer ? { ...bp, status: 'approved', terminateAt: undefined, terminateBy: undefined } : bp;
      });
      apps.forEach((a: any) => {
        if ((a.type || 'cooperation') !== 'cooperation' || a.status !== 'approved' || a.superseded) return;
        if (!amSupplier(a)) return;
        // 自引用申请（历史同名 find-first 把合作目标认成发起方自己）：派生绑定客户会让「自己」出现在自己客户列表
        if (String(a.purchaserUsername || '').trim() === owner) return;
        // 采购商无任何凭证的申请无法归属到主体，跳过派生
        if (!String(a.purchaserUsername || '').trim() && !purchaserNoOf(a)) return;
        const name = a.purchaserCompanyName || a.purchaserUsername;
        if (!name) return;
        // 归档命中：已批准申请不得把已归档客户补回（无时间戳让位，解除仅恢复/批准写点两条显式出口）
        if (archiveActiveForParty(archives, { purchaserUsername: a.purchaserUsername, purchaserNo: purchaserNoOf(a) || partyCtx.noByUn!.get(String(a.purchaserUsername || '')) || '', purchaserName: name }, partyCtx)) return;
        const exists = bound.some((bp: any) => samePurchaserParty(bp, a, partyCtx));
        if (exists) return;
        bound = [...bound, {
          key: `bp-app-${a.applicationId || name}`,
          id: a.customerId || `BIND-${String(a.applicationId || name).slice(-6)}`,
          purchaserName: name,
          purchaserContact: a.purchaserContact || '',
          purchaserPhone: a.purchaserPhone || '',
          bindDate: String(a.approveDate || a.applyDate || '').slice(0, 10),
          status: effectiveTerminateApps.some((t: any) => samePurchaserOf(a, t)) ? 'terminated' : 'approved',
          purchaserUsername: a.purchaserUsername || '',
          purchaserNo: purchaserNoOf(a) || partyCtx.noByUn!.get(String(a.purchaserUsername || '')) || '',
          salesman: a.salesmanName || '',
          province: (users.find((u: any) => u.username === a.purchaserUsername) as any)?.province || '',
          city: (users.find((u: any) => u.username === a.purchaserUsername) as any)?.city || '',
          district: (users.find((u: any) => u.username === a.purchaserUsername) as any)?.district || '',
          detailAddress: (users.find((u: any) => u.username === a.purchaserUsername) as any)?.detailAddress || '',
        } as BoundPurchaser];
      });
    }
  } catch { /* ignore */ }
  // 采购商发起的终止申请（旧双向确认模式）：供应商侧不再手动确认，
  // 按 7 天宽限期进入 terminating 并到期自动完成；申请被撤回/拒绝时回退已合作
  try {
    const ownerT = getDataOwner();
    let myCompanyT = ownerT;
    let myNoT = '';
    try {
      const usT = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const meT = usT.find((u: any) => u.username === ownerT);
      myCompanyT = meT?.companyName || ownerT;
      myNoT = noOfUser(meT);
    } catch { /* ignore */ }
    const appsT: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
    // 原写法里 !a.targetSupplierName 就放行，相当于任何未填目标供应商的终止单都会当成发给本公司的；
    // 改为先按供应商编号等值判定，解析不出编号才退回公司名全等
    const amSupplierT = (a: any) => isTargetSupplierApp(a, { owner: ownerT, company: myCompanyT, no: myNoT });
    const pendingOf = (bp: any) => appsT.find((a: any) =>
      a.type === 'terminate' && a.status === 'pending' && !a.superseded && a.supplierInitiated !== true &&
      (a.purchaserCompanyName === bp.purchaserName || (bp.purchaserUsername && a.purchaserUsername === bp.purchaserUsername)) &&
      amSupplierT(a));
    let chT = false;
    bound = bound.map((bp: any) => {
      if (bp.status === 'approved') {
        const app = pendingOf(bp);
        if (app) {
          chT = true;
          const applyTs = Date.parse(String(app.applyDate || '').replace(/-/g, '/')) || Date.now();
          return { ...bp, status: 'terminating', terminateAt: Number(app.terminateAt || 0) || (applyTs + TERMINATE_GRACE_MS), terminateBy: 'purchaser' };
        }
      } else if (bp.status === 'terminating' && bp.terminateBy === 'purchaser') {
        const app = pendingOf(bp);
        if (app) {
          if (!bp.terminateAt) {
            const applyTs = Date.parse(String(app.applyDate || '').replace(/-/g, '/')) || Date.now();
            chT = true;
            return { ...bp, terminateAt: Number(app.terminateAt || 0) || (applyTs + TERMINATE_GRACE_MS) };
          }
          return bp;
        }
        chT = true;
        return { ...bp, status: 'approved', terminateAt: undefined, terminateBy: undefined, statusTs: Date.now() };
      }
      return bp;
    });
    if (chT) localStorage.setItem('boundPurchasers_' + ownerT, JSON.stringify(bound));
  } catch { /* ignore */ }
  // 终止宽限期到期自动完成终止（本侧键落盘），并同步批准对应终止申请供对方现有逻辑同步完成
  try {
    const nowTs = Date.now();
    const expired = bound.filter((bp: any) => bp.status === 'terminating' && bp.terminateAt && nowTs >= Number(bp.terminateAt));
    if (expired.length > 0) {
      bound = bound.map((bp: any) => (
        bp.status === 'terminating' && bp.terminateAt && nowTs >= Number(bp.terminateAt)
          ? { ...bp, status: 'terminated', statusTs: nowTs } : bp
      ));
      localStorage.setItem('boundPurchasers_' + getDataOwner(), JSON.stringify(bound));
      try {
        const appsF: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
        let chF = false;
        const upF = appsF.map((a: any) => {
          if (a.type !== 'terminate' || a.status !== 'pending' || a.superseded) return a;
          const hit = expired.some((bp: any) => a.purchaserCompanyName === bp.purchaserName || (bp.purchaserUsername && a.purchaserUsername === bp.purchaserUsername));
          if (!hit) return a;
          chF = true;
          return { ...a, status: 'approved', approveDate: new Date().toISOString() };
        });
        if (chF) localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(upF));
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  // 终止态单调守卫：存储态已终止/解除中的记录不得被派生链路降级回已合作
  if (storedTermStatus.size > 0) {
    bound = bound.map((b: any) => {
      const k = b?.purchaserUsername || b?.purchaserName || '';
      const st = storedTermStatus.get(k);
      if (st && b.status === 'approved') return { ...b, status: st as BoundPurchaser['status'] };
      return b;
    });
  }
  // 归档剪枝：剔除他端派生/水合复活回流的 bound 行，回写后由 doPush 差集申报 removedKeys 跨端收敛
  const pruneRes = pruneArchivedBound(bound, archives, partyCtx);
  bound = pruneRes.list;
  // 派生结果回写落库：镜像/合作申请派生出的状态（如已解除合作）与新增记录必须持久化并上传，
  // 否则子账号/其他浏览器拉取的仍是旧存储态 approved（主账号显示已解除、子账号显示已合作的根因）
  try {
    const keyOf = (b: any) => String(b?.purchaserUsername || b?.purchaserName || '');
    const changed = bound.some((b: any) => {
      const k = keyOf(b);
      const st = String(b?.status || '');
      return storedStatusSnap.has(k) ? storedStatusSnap.get(k) !== st : true;
    });
    if (changed || pruneRes.removedKeys.length > 0) localStorage.setItem('boundPurchasers_' + getDataOwner(), JSON.stringify(bound));
  } catch { /* ignore */ }
  if (bound.length > 0) return bound;
  return initialBoundPurchasers; // 无真实数据时用 demo
};

// 采购商发起的终止合作申请是否在途（双向同步显示“解除申请中”）
const hasPendingPurchaserTerminate = (bp: any): boolean => {
  try {
    const apps: any[] = JSON.parse(localStorage.getItem('cooperation_applications') || '[]');
    // 必须同时限定“这条终止单确实是发给本供应商的”，否则别的供应商发起的终止会让本方客户列表误显示解除中
    return apps.some((a: any) =>
      a.type === 'terminate' && a.status === 'pending' && !a.superseded && a.supplierInitiated !== true &&
      amTargetSupplier(a) &&
      (a.purchaserCompanyName === bp.purchaserName || (bp.purchaserUsername && a.purchaserUsername === bp.purchaserUsername)));
  } catch { return false; }
};

// 解析采购商注册账号（企业信息真源）：采购商后台「企业信息」维护的详细地址/经营地址
// 存于 registeredUsers.addressDetail / businessAddress，供应商侧须关联读取，否则详情与列表地址为空
const findPurchaserAccount = (bp: any): any => {
  try {
    const un = String(bp?.purchaserUsername || '').trim();
    if (un) {
      const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const byUser = users.find((x: any) => String(x?.username || '') === un);
      if (byUser) return byUser;
    }
    // 无账号或账号已不在注册表：按编号 > 名称唯一命中解析，同名多账号时返回 null
    // （旧写法按 companyName find-first，会把同名另一家的企业信息当成本客户的）
    return findUserByNoOrUniqueName(bp?.purchaserNo, bp?.purchaserName);
  } catch { return null; }
};

// 合并直接客户和已绑定采购商（与客户列表页展示逻辑保持一致）
export const loadAllCustomersFromStorage = (): CustomerRecord[] => {
  // 归档全出口过滤：已归档主体两源均排除（编号查重等消费方同口径）
  migrateTombsToArchive(getDataOwner());
  const archives = loadCustomerArchives(getDataOwner());
  const actx = buildArchiveCtx();
  const customers = loadCustomersFromStorage().filter(c => !isArchivedCustomerRow(c, archives, actx));
  const boundPurchasers = loadBoundPurchasersFromStorage();
  const associatedCustomerIds = new Set(
    boundPurchasers.map(bp => resolveLinkedDirectCustomer(bp, customers)?.id).filter(Boolean) as string[]
  );
  const directCustomers = customers.filter(c => !associatedCustomerIds.has(c.id));
  const purchaserCustomers: CustomerRecord[] = boundPurchasers.map((bp, i) => {
    const linkedDirect = resolveLinkedDirectCustomer(bp, customers);
    const pAcc = findPurchaserAccount(bp);
    const isTerminated = bp.status === 'terminated';
    const isTerminating = bp.status === 'terminating' || hasPendingPurchaserTerminate(bp);
    // 名称以注册账号为真源（改名后即使合作镜像/客户档案快照仍旧名，列表也显示最新公司全称）
    const rowName = resolveLatestCompanyName(bp.purchaserName, bp.purchaserUsername);
    return {
      key: bp.key || bp.id || `purchaser-key-${i}`,
      id: linkedDirect?.id || bp.id,
      name: rowName,
      level: (bp as any).level || linkedDirect?.level || 'B',
      contact: bp.purchaserContact || linkedDirect?.contact || '',
      phone: bp.purchaserPhone || linkedDirect?.phone || '',
      region: linkedDirect?.region || '-',
      credit: (bp as any).credit !== undefined && (bp as any).credit !== null ? (bp as any).credit : (linkedDirect?.credit || 0),
      status: isTerminated ? 'terminated' : isTerminating ? 'terminating' : 'completed',
      date: bp.bindDate,
      type: 'purchaser' as const,
      bindStatus: isTerminated ? '已解除合作' : isTerminating ? '终止中' : '已合作',
      bindDate: bp.bindDate,
      terminateAt: (bp as any).terminateAt,
      terminateBy: (bp as any).terminateBy,
      purchaserNo: linkedDirect?.purchaserNo || (bp as any).purchaserNo || '',
      salesman: (bp as any).salesman || linkedDirect?.salesman || '',
      purchaserUsername: bp.purchaserUsername || '',
      legalPerson: bp.legalPerson || '',
      wechatQr: bp.wechatQr || '',
      businessAddress: pAcc?.businessAddress || bp.businessAddress || '',
      email: bp.email || '',
      province: bp.province || linkedDirect?.province || '',
      city: bp.city || linkedDirect?.city || '',
      district: bp.district || linkedDirect?.district || '',
      detailAddress: pAcc?.addressDetail || pAcc?.detailAddress || bp.detailAddress || linkedDirect?.detailAddress || '',
    };
  });
  return [...directCustomers, ...purchaserCustomers];
};

// 采购商编号：优先记录值，其次按账号/客户名称解析（名称同名多账号时返回空，不 find-first 认错主体）
const resolvePurchaserNo = (record: CustomerRecord): string => {
  if (record.purchaserNo) return record.purchaserNo;
  return noFromUsername((record as any).purchaserUsername) || noFromCompanyName(record.name);
};

// 解析绑定采购商关联的直接客户档案：customerId 直连 > 采购商编号命中 > 同名命中
// （客户列表已存在对应采购商编号的直接客户时，合作建立后应更新该客户而非新建重复行）
const resolveLinkedDirectCustomer = (bp: any, customers: CustomerRecord[]): CustomerRecord | null => {
  if (bp.customerId) {
    const hit = customers.find(c => c.id === bp.customerId);
    if (hit) return hit;
  }
  const pname = String(bp.purchaserName || '').trim();
  if (!pname) return null;
  let no = '';
  try {
    // 账号优先，名称仅在唯一命中时兜底：同名多账号时不猜编号，避免把客户行关联到另一家
    no = noFromUsername(bp.purchaserUsername) || noFromCompanyName(pname);
  } catch { /* ignore */ }
  if (no) {
    const byNo = customers.find(c => String((c as any).purchaserNo || '').trim() === no);
    if (byNo) return byNo;
  }
  return customers.find(c => String(c.name || '').trim() === pname) || null;
};

// 直接客户 localStorage 持久化 key（按数据归属账号隔离）
const getCustomersStorageKey = () => 'customers_' + getDataOwner();

// 从 localStorage 加载直接客户数据，无数据时用初始模拟数据
export const loadCustomersFromStorage = (): CustomerRecord[] => {
  try {
    const data = localStorage.getItem(getCustomersStorageKey());
    if (data) {
      const parsed = JSON.parse(data) as CustomerRecord[];
      if (parsed.length > 0) return parsed.filter(c => !LEGACY_DEMO_CUSTOMER_IDS.has(c.id));
    }
  } catch { /* ignore */ }
  return initialCustomers;
};

// 显示客户详情弹窗（客户列表页“查看”按钮复用组件）
export const showCustomerDetail = (record: CustomerRecord) => {
  // 从账号信息（右上角）查找该企业的企业信息，记录字段作为备用
  let accountInfo: any = null;
  try {
    const registeredUsers = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const name = (record.name || '').trim();
    // 1. 确定采购商账号用户名：优先用记录中的 purchaserUsername，
    //    旧记录没有则通过合作申请记录（cooperation_applications）反查采购商用户名
    let purchaserUsername = record.purchaserUsername || '';
    if (!purchaserUsername && record.type === 'purchaser') {
      try {
        const apps = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
        // 先按采购商编号等值找，找不到再按名称找且要求唯一命中：
        // 同名多账号时旧写法会拿到另一家的 purchaserUsername，进而展示别家的法人与地址
        const myNo = String((record as any).purchaserNo || '').trim();
        const byNo = myNo ? apps.filter((a: any) => purchaserNoOf(a) === myNo) : [];
        const byName = apps.filter((a: any) =>
          (a.purchaserCompanyName || '').trim() === name || (a.purchaserName || '').trim() === name
        );
        const hits = byNo.length ? byNo : byName;
        const matchedApp = hits.length === 1 ? hits[0] : null;
        purchaserUsername = matchedApp?.purchaserUsername || '';
      } catch { /* ignore */ }
    }
    // 2. 账号精确命中 > 编号唯一命中 > 公司名称/用户名唯一命中 > 邮箱唯一命中（任何一档歧义就不回填，不 find-first）
    const uniq = (pred: (u: any) => boolean): any => {
      const hit = registeredUsers.filter(pred);
      return hit.length === 1 ? hit[0] : null;
    };
    const pno = String((record as any).purchaserNo || '').trim();
    accountInfo = (purchaserUsername ? registeredUsers.find((u: any) => u.username === purchaserUsername) : null)
      || uniq((u: any) => !!pno && (String(u.companyNo || '').trim() === pno || noOfUser(u) === pno))
      || uniq((u: any) => !!name && ((u.companyName || '').trim() === name || (u.username || '').trim() === name))
      || uniq((u: any) => !!record.email && !!u.email && u.email === record.email)
      || null;
  } catch { /* ignore */ }
  const legalPerson = accountInfo?.legalPerson || record.legalPerson || '';
  const wechatQr = accountInfo?.wechatQr || record.wechatQr || '';
  const businessAddress = accountInfo?.businessAddress || record.businessAddress || '';
  // 详细地址关联采购商后台「企业信息」维护的 addressDetail（注册字段 detailAddress 兼容）
  const detailAddress = accountInfo?.addressDetail || accountInfo?.detailAddress || record.detailAddress || '';
  const email = accountInfo?.email || record.email || '';
  const contactPerson = record.contact || accountInfo?.contactPerson || '';
  const contactPhone = record.phone || accountInfo?.phone || '';
  Modal.info({
    title: '客户详情',
    content: (
      <Descriptions column={2} bordered size="small" style={{ marginTop: 16 }}>
        <Descriptions.Item label="客户编码">{record.id}</Descriptions.Item>
        <Descriptions.Item label="客户类型">
          <Tag color={record.type === 'direct' ? 'blue' : 'green'}>
            {record.type === 'direct' ? '直接客户' : '已绑定采购商'}
          </Tag>
        </Descriptions.Item>
        <Descriptions.Item label="客户名称" span={2}>{record.name}</Descriptions.Item>
        <Descriptions.Item label="备注" span={2}>{record.remark || '-'}</Descriptions.Item>
        <Descriptions.Item label="采购商编号">{resolvePurchaserNo(record) || '-'}</Descriptions.Item>
        <Descriptions.Item label="法人代表">{legalPerson || '-'}</Descriptions.Item>
        <Descriptions.Item label="联系人">{contactPerson || '-'}</Descriptions.Item>
        <Descriptions.Item label="联系电话">{contactPhone || '-'}</Descriptions.Item>
        <Descriptions.Item label="电子邮箱">{email || '-'}</Descriptions.Item>
        <Descriptions.Item label="经营地址" span={2}>{businessAddress || '-'}</Descriptions.Item>
        <Descriptions.Item label="客户地址" span={2}>{[record.province, record.city, record.district].filter(Boolean).join('') || '-'}</Descriptions.Item>
        <Descriptions.Item label="详细地址" span={2}>{detailAddress || '-'}</Descriptions.Item>
        <Descriptions.Item label="微信二维码" span={2}>
          {wechatQr ? (
            <img src={wechatQr} alt="微信二维码" style={{ maxWidth: 120, maxHeight: 120, borderRadius: 6, border: '1px solid #eee' }} />
          ) : '-'}
        </Descriptions.Item>
        <Descriptions.Item label="所在地区">{record.region}</Descriptions.Item>
        <Descriptions.Item label="信用额度">{Number(record.credit) || 0}元</Descriptions.Item>
        <Descriptions.Item label="采购总额">{record.totalPurchase === undefined ? '加载中' : `${Number(record.totalPurchase) || 0}元`}</Descriptions.Item>
        <Descriptions.Item label="已收货款">{record.receivedPayment === undefined ? '加载中' : `${Number(record.receivedPayment) || 0}元`}</Descriptions.Item>
        <Descriptions.Item label="应收欠款">
          <Text strong style={{ color: customerReceivableDebt(record) > 0 ? '#ff4d4f' : '#52c41a' }}>
            {customerReceivableDebt(record)}元
          </Text>
        </Descriptions.Item>
        <Descriptions.Item label="剩余额度">
          <Text strong style={{ color: (Number(record.remainingCredit) || 0) < 0 ? '#ff4d4f' : '#52c41a' }}>
            {record.remainingCredit === undefined ? '加载中' : `${Number(record.remainingCredit) || 0}元`}
          </Text>
        </Descriptions.Item>
        <Descriptions.Item label="客户等级">
          <Tag color={record.level === 'vip' ? 'gold' : record.level === 'A' ? 'blue' : 'green'}>
            {record.level.toUpperCase()}
          </Tag>
        </Descriptions.Item>
        <Descriptions.Item label="状态">
          <Badge status="success" text="合作中" />
        </Descriptions.Item>
        {record.bindDate && (
          <Descriptions.Item label="绑定日期" span={2}>{record.bindDate}</Descriptions.Item>
        )}
      </Descriptions>
    ),
    width: 600,
  });
};

const CUSTOMER_FIELD_DEFS = [
  { key: 'id', label: '客户编码' },
  { key: 'name', label: '客户名称' },
  { key: 'remark', label: '备注' },
  { key: 'purchaserNo', label: '采购商编号' },
  { key: 'type', label: '客户类型' },
  { key: 'level', label: '客户等级' },
  { key: 'contact', label: '联系人' },
  { key: 'phone', label: '联系电话' },
  { key: 'region', label: '所在地区' },
  { key: 'customerAddress', label: '客户地址' },
  { key: 'detailAddress', label: '详细地址' },
  { key: 'credit', label: '信用额度(元)' },
  { key: 'totalPurchase', label: '采购总额(元)' },
  { key: 'receivedPayment', label: '已收货款(元)' },
  { key: 'receivableDebt', label: '应收欠款(元)' },
  { key: 'remainingCredit', label: '剩余额度(元)' },
  { key: 'orderOccupied', label: '订单占用(元)' },
  { key: 'salesman', label: '业务员' },
  { key: 'status', label: '状态' },
  { key: 'date', label: '创建日期' },
];
const CUSTOMER_FIELD_KEYS = CUSTOMER_FIELD_DEFS.map(field => field.key);
const customerFieldStorageKeys = (owner: string) => ({
  order: `customerFieldOrder_${owner}`,
  visibility: `customerFieldVisibility_${owner}`,
});
const normalizeCustomerFieldConfig = (
  rawOrder?: string | null,
  rawVisibility?: string | null,
): { order: string[]; visibility: Record<string, boolean> } => {
  let savedOrder: any = null;
  let savedVisibility: any = null;
  try { savedOrder = rawOrder ? JSON.parse(rawOrder) : null; } catch { savedOrder = null; }
  try { savedVisibility = rawVisibility ? JSON.parse(rawVisibility) : null; } catch { savedVisibility = null; }
  const known = new Set(CUSTOMER_FIELD_KEYS);
  const order = Array.isArray(savedOrder)
    ? savedOrder.map(String).filter((key: string) => known.has(key))
    : [...CUSTOMER_FIELD_KEYS];
  CUSTOMER_FIELD_KEYS.forEach((key) => { if (!order.includes(key)) order.push(key); });
  const visibility: Record<string, boolean> = {};
  CUSTOMER_FIELD_KEYS.forEach((key) => { visibility[key] = true; });
  if (savedVisibility && typeof savedVisibility === 'object' && !Array.isArray(savedVisibility)) {
    CUSTOMER_FIELD_KEYS.forEach((key) => {
      if (typeof savedVisibility[key] === 'boolean') visibility[key] = savedVisibility[key];
    });
  }
  return { order, visibility };
};
const readCustomerFieldConfig = (owner: string) => {
  const keys = customerFieldStorageKeys(owner);
  let orderRaw: string | null = null;
  let visibilityRaw: string | null = null;
  try {
    orderRaw = localStorage.getItem(keys.order);
    visibilityRaw = localStorage.getItem(keys.visibility);
  } catch { /* ignore */ }
  return normalizeCustomerFieldConfig(orderRaw, visibilityRaw);
};

const CustomerInfo: React.FC = () => {
  const [customers, setCustomers] = useState<CustomerRecord[]>(loadCustomersFromStorage);
  // 客户档案已迁服务端真表：水合完成/远端更新后必须把镜像重新载入 React 状态，
  // 否则首次挂载读到空本地缓存后，页面会把服务端全部直接客户误判成「待核档案」占位行。
  const reloadCustomersFromMirror = useCallback(() => {
    const next = loadCustomersFromStorage();
    setCustomers(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, []);
  const [boundPurchasers, setBoundPurchasers] = useState<BoundPurchaser[]>(loadBoundPurchasersFromStorage);
  // 归档登记册 state（「已归档客户」页签数据源；首载迁移存量删除墓碑）
  const [archives, setArchives] = useState<CustomerArchiveEntry[]>(() => {
    migrateTombsToArchive(getDataOwner());
    return loadCustomerArchives(getDataOwner());
  });
  const reloadArchives = useCallback(() => {
    migrateTombsToArchive(getDataOwner());
    setArchives(loadCustomerArchives(getDataOwner()));
  }, []);
  const [searchText, setSearchText] = useState('');
  const [searchInput, setSearchInput] = useState('');  // 输入框即时值（回车/查询后才应用到 searchText）
  const [codeSearchText, setCodeSearchText] = useState('');  // 客户编号搜索
  const [codeSearchInput, setCodeSearchInput] = useState('');  // 客户编号输入即时值
  const [addressSearchText, setAddressSearchText] = useState('');  // 客户地址搜索
  const [addressSearchInput, setAddressSearchInput] = useState('');  // 客户地址输入即时值
  const [levelFilter, setLevelFilter] = useState<string>('');
  const [typeFilter, setTypeFilter] = useState<string>('');
  const [salesmanFilter, setSalesmanFilter] = useState<string>('');  // 独立业务员筛选
  const [salesmanPickVisible, setSalesmanPickVisible] = useState(false);  // 业务员选择弹窗
  const [activeTab, setActiveTab] = useState('all');
  const navigate = useNavigate();
  const isAdmin = localStorage.getItem('isSubAccount') !== 'true';

  // 表格体动态高度
  const tableCardRef = useRef<HTMLDivElement>(null);
  const [tableBodyHeight, setTableBodyHeight] = useState<number>(() => Math.max(window.innerHeight - 640, 300));
  useEffect(() => {
    const calcHeight = () => {
      if (tableCardRef.current) {
        const card = tableCardRef.current;
        const cardRect = card.getBoundingClientRect();
        const header = card.querySelector('.ant-table-header');
        const pagination = card.querySelector('.ant-pagination');
        const headerH = header ? (header as HTMLElement).offsetHeight : 0;
        const paginationH = pagination ? (pagination as HTMLElement).offsetHeight : 0;
        const h = cardRect.height - headerH - paginationH - 48; // 48px for card body padding
        if (h > 150 && Math.abs(h - tableBodyHeight) > 5) setTableBodyHeight(h);
      }
    };
    const timer = setTimeout(calcHeight, 150);
    const ro = new ResizeObserver(calcHeight);
    if (tableCardRef.current) ro.observe(tableCardRef.current);
    window.addEventListener('resize', calcHeight);
    return () => { clearTimeout(timer); ro.disconnect(); window.removeEventListener('resize', calcHeight); };
  }, [tableBodyHeight]);

  // 新增/编辑客户共用弹窗（editingCustomer 非空时为编辑模式）
  const [addModalVisible, setAddModalVisible] = useState(false);
  const [addForm] = Form.useForm();
  const [editingCustomer, setEditingCustomer] = useState<CustomerRecord | null>(null);

  // 业务员选择弹窗（账号管理-账号列表）
  const [salesmanSelectVisible, setSalesmanSelectVisible] = useState(false);
  const [salesmanTarget, setSalesmanTarget] = useState<{ mode: 'inline' | 'form'; customerId?: string; customerName?: string }>({ mode: 'inline' });

  // 邀约合作弹窗（生成邀约链接：仅携带公司编号，可勾选绑定负责人）
  const [inviteModalVisible, setInviteModalVisible] = useState(false);
  const [inviteBind, setInviteBind] = useState(false);
  // 客户行级一次性邀约：目标客户+邀约码（空目标=工具栏通用链接）
  const [inviteTarget, setInviteTarget] = useState<{ id: string; name: string; code: string } | null>(null);
  const [inviteRegistryTick, setInviteRegistryTick] = useState(0);
  const inviteCompanyNo = useMemo(() => {
    try {
      const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      return String(users.find((u: any) => u.username === getDataOwner())?.companyNo || '');
    } catch { return ''; }
  }, []);
  const [inviteLink, setInviteLink] = useState('');
  useEffect(() => {
    if (!inviteModalVisible || !inviteCompanyNo) { setInviteLink(''); return; }
    let alive = true;
    (async () => {
      try {
        const base = {
          v: 1,
          no: inviteCompanyNo,
          bind: inviteBind ? 1 : 0,
          salesman: localStorage.getItem('username') || '',
          salesmanName: getCurrentUserDisplayName(),
          ts: Date.now(),
          r: cryptoRand(4),
        };
        // 邀约链接统一服务端签名签发（P1 加固：无签 token 可凭公司编号伪造）；
        // 客户行级邀约携带一次性邀约码，通用链接按产品语义不带码可复用
        const link = inviteTarget
          ? await buildCustomerInviteLink({ ...base, code: inviteTarget.code, customerId: inviteTarget.id, customerName: inviteTarget.name } as any)
          : await buildCustomerInviteLink(base as any);
        if (alive) setInviteLink(link);
      } catch { if (alive) setInviteLink(''); }
    })();
    return () => { alive = false; };
  }, [inviteModalVisible, inviteBind, inviteCompanyNo, inviteTarget]);
  // 邀约码使用状态（登记簿同步落地后实时展示失效）
  const inviteUsed = useMemo<InviteRecord | null>(
    () => (inviteTarget ? findInviteRecord(inviteTarget.code) : null),
    // eslint-disable-next-line
    [inviteTarget, inviteRegistryTick, inviteModalVisible]
  );
  useEffect(() => {
    const bump = () => setInviteRegistryTick(t => t + 1);
    window.addEventListener('sync-data-updated', bump);
    window.addEventListener('storage', bump);
    return () => { window.removeEventListener('sync-data-updated', bump); window.removeEventListener('storage', bump); };
  }, []);

  // 财务列/额度/占用/明细全部以服务端统计接口为准；本地只保留客户资料编辑缓存。
  const [customerServerStats, setCustomerServerStats] = useState<CustomerServerStats[]>([]);
  const [customerArchivedStats, setCustomerArchivedStats] = useState<CustomerServerStats[]>([]);
  // 服务端在册主体应收欠款合计（totals.dueAmount）：与老板看板「客户欠款总和」取自同一份服务端结果，
  // 顶部总额优先用它，避开「本机列表行集小于服务端主体集」时两边少算
  const [customerServerDueTotal, setCustomerServerDueTotal] = useState<number | null>(null);
  const customerStatsSeqRef = useRef(0);
  const reloadCustomerServerStats = useCallback(async (): Promise<CustomerCreditSummaryResponse | null> => {
    const seq = ++customerStatsSeqRef.current;
    try {
      const data = await fetchAnalyticsSummary<CustomerCreditSummaryResponse>('customer-credit');
      if (seq === customerStatsSeqRef.current) {
        setCustomerServerStats(Array.isArray(data.rows) ? data.rows : []);
        setCustomerArchivedStats(Array.isArray(data.archivedRows) ? data.archivedRows : []);
        const srvDue = Number(data.totals?.dueAmount);
        setCustomerServerDueTotal(Number.isFinite(srvDue) ? srvDue : null);
      }
      return data;
    } catch (error: any) {
      // 网络失败保留上一份服务端结果，不能用 0 覆盖，避免页面金额闪跳。
      console.warn('[customer-credit] 服务端统计加载失败:', error?.message || error);
      return null;
    }
  }, []);
  const customerStatsIndex = useMemo(() => indexCustomerStats(customerServerStats), [customerServerStats]);
  const customerStatsOf = useCallback((party: { id?: any; purchaserUsername?: any; purchaserNo?: any; name?: any } | null | undefined) => {
    if (!party) return undefined;
    const idx = buildCredIndex();
    const identity = idx.identity({
      username: party.purchaserUsername,
      no: party.purchaserNo,
      name: party.name,
    });
    return (identity ? customerStatsIndex.byIdentity.get(identity) : undefined)
      || (party.id ? customerStatsIndex.byId.get(String(party.id)) : undefined)
      || (party.purchaserUsername ? customerStatsIndex.byUsername.get(String(party.purchaserUsername)) : undefined)
      || (party.purchaserNo ? customerStatsIndex.byNo.get(String(party.purchaserNo)) : undefined);
  }, [customerStatsIndex]);
  // 已归档客户页签查数索引：归档分区与在册分区同批现算，归档写点推到服务端的瞬间
  // 窗口内主体仍只在 rows，合入两个列表避免该列短暂归零
  const archivedStatsIndex = useMemo(
    () => indexCustomerStats([...customerServerStats, ...customerArchivedStats]),
    [customerServerStats, customerArchivedStats],
  );
  // 归档登记册的 id 是归档条目号（非客户档案 id），只按身份键/账号/编号匹配
  const archivedStatsOf = useCallback((party: { purchaserUsername?: any; purchaserNo?: any; name?: any } | null | undefined) => {
    if (!party) return undefined;
    const identity = buildCredIndex().identity({
      username: party.purchaserUsername,
      no: party.purchaserNo,
      name: party.name,
    });
    return (identity ? archivedStatsIndex.byIdentity.get(identity) : undefined)
      || (party.purchaserUsername ? archivedStatsIndex.byUsername.get(String(party.purchaserUsername)) : undefined)
      || (party.purchaserNo ? archivedStatsIndex.byNo.get(String(party.purchaserNo)) : undefined);
  }, [archivedStatsIndex]);

  useEffect(() => {
    void reloadCustomerServerStats();
    const timer = window.setInterval(() => { void reloadCustomerServerStats(); }, 30_000);
    const refresh = () => { void reloadCustomerServerStats(); };
    const onStorage = (event: StorageEvent) => {
      const key = event.key || '';
      if (
        key.includes('customerReceipts_')
        || key.includes('customer_bill-detail_')
        || key.includes('sales_order-manage_')
        || key.startsWith('customers_')
        || key.startsWith('credit_adjustments_')
      ) refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const onCustomerHydrated = () => {
      reloadCustomersFromMirror();
      refresh();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('sync-data-updated', refresh);
    window.addEventListener('customer-hydrated', onCustomerHydrated);
    window.addEventListener('customer-receipts-updated', refresh);
    window.addEventListener('order-data-updated', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('sync-data-updated', refresh);
      window.removeEventListener('customer-hydrated', onCustomerHydrated);
      window.removeEventListener('customer-receipts-updated', refresh);
      window.removeEventListener('order-data-updated', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [reloadCustomerServerStats, reloadCustomersFromMirror]);

  const watchCredit = Form.useWatch('credit', addForm);
  const watchTotalPurchase = Form.useWatch('totalPurchase', addForm);
  const watchReceivedPayment = Form.useWatch('receivedPayment', addForm);
  const watchName = Form.useWatch('name', addForm);
  // 弹窗内订单占用：与列表一样读取服务端主体统计。
  const watchOrderOccupied = customerStatsOf({ name: watchName })?.orderOccupied;
  // 省市区级联（预设中国省市区数据）
  const watchProvince = Form.useWatch('province', addForm);
  const watchCity = Form.useWatch('city', addForm);

  // 解除合作弹窗
  const [terminateModalVisible, setTerminateModalVisible] = useState(false);
  const [terminatingCustomer, setTerminatingCustomer] = useState<CustomerRecord | null>(null);

  // 客户收款明细（新增收款登记，持久化到 localStorage）
  const [customerReceipts, setCustomerReceipts] = useState<any[]>(() => {
    try { return JSON.parse(localStorage.getItem('customerReceipts_' + getDataOwner()) || '[]'); } catch { return []; }
  });
  // 从落盘重载收款台账：保活的收/付申请页收款确认后写台账但同文档不发 storage 事件，
  // 明细弹窗读本 state，不重载则停留挂载时旧值（弹窗空白），刷新浏览器后才可见
  const reloadCustomerReceipts = useCallback(() => {
    try { setCustomerReceipts(JSON.parse(localStorage.getItem('customerReceipts_' + getDataOwner()) || '[]')); } catch { /* ignore */ }
  }, [getDataOwner]);
  // 客户对账单：生成历史与查看弹窗
  const [stmtList, setStmtList] = useState<CustomerStatement[]>(() => {
    try { const l = JSON.parse(localStorage.getItem('customer_statements_' + getDataOwner()) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
  });

  // 截止应收欠款查询：账单明细按需加载 + 客户ID→名称映射（收款台账归属用）
  const [asOfOpen, setAsOfOpen] = useState(false);
  const asOfBills = useMemo<any[]>(() => {
    if (!asOfOpen) return [];
    try { const l = JSON.parse(localStorage.getItem(`pageData_customer_bill-detail_${getDataOwner()}`) || '[]'); return (Array.isArray(l) ? l : []).filter((b: any) => !b?.voided); } catch { return []; }
  }, [asOfOpen]);
  const asOfIdName = useMemo(() => {
    const m: Record<string, string> = {};
    customers.forEach((c: any) => { m[c.id] = c.name; });
    return m;
  }, [customers]);
  // 截止查询弹窗的名称归一索引：账单行/台账行与客户档案均按当前展示名对齐，避免改名后同一客户拆成两项
  const asOfIdx = useMemo(() => buildCredIndex(), [asOfOpen, customers]);

  // 对账单企业认证徽章：按客户名称查对应租户账号的认证状态
  const [stmtCert, setStmtCert] = useState<CertInfo | null>(null);
  const [stmtView, setStmtView] = useState<CustomerStatement | null>(null);
  useEffect(() => {
    let alive = true;
    if (!stmtView) { setStmtCert(null); return; }
    const rec = allCustomers.find((c: any) => c.name === stmtView.customerName);
    const un = (rec as any)?.purchaserUsername || '';
    if (!un) { setStmtCert(null); return; }
    fetchCertStatus(un).then(s => { if (alive) setStmtCert(s); });
    return () => { alive = false; };
  }, [stmtView]);
  const [receiptModalVisible, setReceiptModalVisible] = useState(false);
  const [receiptCustomer, setReceiptCustomer] = useState<CustomerRecord | null>(null);
  const [receiptAmount, setReceiptAmount] = useState<number | null>(null);
  const [receiptBankKey, setReceiptBankKey] = useState('');
  // 采购商已通过「收/付申请」支付、带待登记的款项（金额可一键回填收款金额）
  const [receiptInboxRows, setReceiptInboxRows] = useState<SupplierReceiptInboxRow[]>([]);
  const [receiptInboxLoading, setReceiptInboxLoading] = useState(false);
  const receiptInboxSeq = useRef(0);   // 切换客户时丢弃上一位客户的异步结果
  const [receiptDetailVisible, setReceiptDetailVisible] = useState(false);
  const [receiptDetailCustomer, setReceiptDetailCustomer] = useState<CustomerRecord | null>(null);
  const [receiptDetailSearch, setReceiptDetailSearch] = useState('');  // 收款明细弹窗搜索关键字
  const [revokeReceiptTarget, setRevokeReceiptTarget] = useState<any | null>(null);
  const [revokeReceiptReason, setRevokeReceiptReason] = useState('');
  const [revokeReceiptSubmitting, setRevokeReceiptSubmitting] = useState(false);

  // 客户编码存量回填（幂等）：缺编码或编码重复的直接客户自动补发一个全系统不重复的编码。
  // 已有且不重复的编码一律保留：编码已随账单/收款落库，改号会让历史行失去归属
  useEffect(() => {
    try {
      const key = getCustomersStorageKey();
      const list = loadCustomersFromStorage();
      if (!list.length) return;
      const res = ensureEntityCodes(list, {
        kind: 'customer',
        owner: getDataOwner(),
        prefix: CUSTOMER_CODE_PREFIX,
        codeOf: (c) => String(c?.id || ''),
        setCode: (c, code) => ({ ...c, id: code }),
        nameOf: (c) => String(c?.name || ''),
      });
      if (!res.changed) return;
      const json = JSON.stringify(res.list);
      localStorage.setItem(key, json);
      saveDataset(key, json);
      setCustomers(res.list);
    } catch { /* ignore */ }
  }, []);

  // 存量收款明细一次性回填编号（SK-YYYYMMDD-序号，互不重复）
  useEffect(() => {
    try {
      const key = 'customerReceipts_' + getDataOwner();
      const list: any[] = JSON.parse(localStorage.getItem(key) || '[]');
      if (!Array.isArray(list) || list.length === 0 || !list.some(r => !r.receiptNo)) return;
      const seen = new Set<string>(list.map((r: any) => r.receiptNo).filter(Boolean));
      const final = list.map((r: any, i: number) => {
        if (r.receiptNo) return r;
        const d = String(r.date || '').slice(0, 10).replace(/-/g, '') || dayjs().format('YYYYMMDD');
        let no = `SK-${d}-${String(i + 1).padStart(3, '0')}`;
        while (seen.has(no)) no = `${no}B`;
        seen.add(no);
        return { ...r, receiptNo: no };
      });
      localStorage.setItem(key, JSON.stringify(final));
      setCustomerReceipts(final);
    } catch { /* ignore */ }
  }, []);

  // 信用额度调整
  const [creditAdjustments, setCreditAdjustments] = useState<CreditAdjustRecord[]>(loadCreditAdjustments);
  const [creditAdjustModalVisible, setCreditAdjustModalVisible] = useState(false);
  const [creditAdjustCustomer, setCreditAdjustCustomer] = useState<CustomerRecord | null>(null);
  const [creditAdjustForm] = Form.useForm();
  const [creditAdjustType, setCreditAdjustType] = useState<'increase' | 'decrease'>('increase');
  // 响应式监听调整金额：getFieldValue 不触发重渲染，会导致「调整后有效额度」预览不随输入更新
  const watchAdjustAmount = Form.useWatch('amount', creditAdjustForm);
  // 额度明细弹窗
  const [creditHistoryVisible, setCreditHistoryVisible] = useState(false);
  const [creditHistoryCustomer, setCreditHistoryCustomer] = useState<CustomerRecord | null>(null);
  // 订单占用明细弹窗
  const [occupiedDetailVisible, setOccupiedDetailVisible] = useState(false);
  const [occupiedDetailCustomer, setOccupiedDetailCustomer] = useState<CustomerRecord | null>(null);

  // 页面挂载时从服务端权威真表水合（额度调整已迁 /api/customer/*，本地为只读镜像）
  useEffect(() => {
    hydrateCustomer().then((ok) => {
      if (ok) {
        reloadCustomersFromMirror();
        setCreditAdjustments(loadCreditAdjustments());
      }
    });
    // 定时自检：每 30 秒水合权威快照并重载额度调整（customerApi 另有 45s 全局收敛）
    const selfCheckInterval = setInterval(() => {
      hydrateCustomer().then((ok) => {
        if (ok) {
          reloadCustomersFromMirror();
          setCreditAdjustments(loadCreditAdjustments());
        }
      });
    }, 30000);
    return () => clearInterval(selfCheckInterval);
  }, [reloadCustomersFromMirror]);

  // 数据刷新触发器：递增时强制 useMemo 重新计算（包括采购总额等从 localStorage 读取的字段）
  const [dataRefreshKey, setDataRefreshKey] = useState(0);
  // 采购总额/已收货款：增量聚合快照（列表 O(1) 读取，不再每次渲染全量遍历订单/收款台账）
  const [custSummary, setCustSummary] = useState<Record<string, CustomerSummaryEntry>>({});
  const idNameMapRef = useRef<Record<string, string>>({});
  const custNamesRef = useRef<string[]>([]);

  // 获取当前登录供应商的 storage key
  const getStorageKey = () => 'boundPurchasers_' + (localStorage.getItem('username') || '');

  // 从 localStorage 同步已绑定采购商到客户列表（使用合并加载器：存储 + 合作申请兜底 + 采购商侧供应商列表兜底）
  const syncBoundPurchasers = useCallback(() => {
    setBoundPurchasers(loadBoundPurchasersFromStorage());
  }, []);

  // 首次进入页面同步数据（先做合作状态闭环对账，保证与对方后台显示一致）
  useEffect(() => {
    void hydrateCooperation(true).finally(() => {
      reconcileCooperationPairs();
      syncBoundPurchasers();
    });
  }, [syncBoundPurchasers]);

  // 快照涉及的全部客户名（客户档案 + 合作采购商 + 快照已有条目）
  const getAllCustNames = useCallback((): string[] => Array.from(new Set([
    ...Object.values(idNameMapRef.current),
    ...Object.keys(loadCustomerSummary(getDataOwner())),
  ])), [getDataOwner]);

  // 跨标签页监听：当其他标签页写入当前供应商的 boundPurchasers 时自动刷新
  useEffect(() => {
    const storageKey = getStorageKey();
    const customersKey = getCustomersStorageKey();
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === storageKey && e.newValue) {
        syncBoundPurchasers();
      }
      // 其他标签页更新了客户档案镜像（水合/新增/编辑/归档恢复）：同步重载 React 列表状态
      if (e.key === customersKey && e.newValue) {
        reloadCustomersFromMirror();
      }
      // 账单明细或订单数据变更时，触发重新计算
      if (e.key?.includes('bill-detail') || e.key?.includes('order-manage')) {
        setDataRefreshKey(k => k + 1);
      }
      // 跨标签页订单/账单明细变更：合并后一次重算全部客户采购总额快照（150ms 防抖，避免逐事件全表扫描）
      if (e.key?.includes('order-manage') || e.key?.includes('bill-detail')) {
        scheduleCustomerRefresh(getDataOwner(), getAllCustNames(), () => setCustSummary(loadCustomerSummary(getDataOwner())));
      }
      // 收款台账/快照跨页签变更：重载快照与台账 state
      if (e.key?.includes('customerReceipts_') || e.key?.includes('customer_pay_summary_')) {
        setCustSummary(loadCustomerSummary(getDataOwner()));
      }
      if (e.key?.includes('customerReceipts_')) reloadCustomerReceipts();
      // 信用额度调整跨页签变更：重载调整记录
      if (e.key?.startsWith('credit_adjustments_')) {
        setCreditAdjustments(loadCreditAdjustments());
      }
      // 归档登记册跨页签变更：重载归档页签与客户列表（他端归档/恢复即时收敛）
      if (e.key?.startsWith('customer_archive_')) {
        reloadArchives();
        syncBoundPurchasers();
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void hydrateCooperation(true).finally(syncBoundPurchasers);
        setDataRefreshKey(k => k + 1);
        // 页面重新可见时水合权威快照并重载额度调整
        hydrateCustomer().then((ok) => {
          if (ok) {
            reloadCustomersFromMirror();
            setCreditAdjustments(loadCreditAdjustments());
          }
        });
      }
    };
    const handleBoundChange = () => syncBoundPurchasers();
    window.addEventListener('storage', handleStorageChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('bound-purchasers-changed', handleBoundChange);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('bound-purchasers-changed', handleBoundChange);
    };
  }, [syncBoundPurchasers, reloadCustomerReceipts, getAllCustNames, reloadArchives, reloadCustomersFromMirror]);

  // 监听自定义事件：当在绑定管理页面确认解绑后，自动刷新客户列表
  useEffect(() => {
    const handleUnbindSuccess = () => {
      syncBoundPurchasers();
    };
    window.addEventListener('supplier-unbind-success', handleUnbindSuccess);
    // 监听服务器同步和订单数据变更，触发采购总额重新计算
    const handleSyncOrUpdate = () => {
      setDataRefreshKey(k => k + 1);
      // 客户档案水合/远端更新会派发 sync-data-updated；列表 state 必须以镜像为准同步刷新
      reloadCustomersFromMirror();
      // 同步落地可能带来他端归档/恢复：重载归档册与绑定镜像
      reloadArchives();
      syncBoundPurchasers();
      // 服务端 pull 落地后收款台账可能已更新：同步重载台账 state（否则明细弹窗空白）
      reloadCustomerReceipts();
      // 同文档写入不发原生 storage 事件：pull 落地的订单/账单必须显式重算，
      // 否则新设备采购总额停在 0，只能等空闲巡检逐个（20s/个）修正
      scheduleCustomerRefresh(getDataOwner(), getAllCustNames(), () => setCustSummary(loadCustomerSummary(getDataOwner())));
      // 同步落地可能已更新额度调整/欠款汇总镜像：直接从镜像重载
      setCreditAdjustments(loadCreditAdjustments());
      setCustSummary(loadCustomerSummary(getDataOwner()));
    };
    window.addEventListener('sync-data-updated', handleSyncOrUpdate);
    return () => {
      window.removeEventListener('supplier-unbind-success', handleUnbindSuccess);
      window.removeEventListener('sync-data-updated', handleSyncOrUpdate);
    };
  }, [syncBoundPurchasers, reloadCustomerReceipts, getAllCustNames, reloadArchives, reloadCustomersFromMirror]);

  useEffect(
    () => subscribeRemoteDataset(
      ['customers_', 'customer_archive_', 'credit_adjustments_', 'customer_pay_summary_'],
      () => {
        void hydrateCustomer().then((ok) => {
          if (ok) {
            reloadCustomersFromMirror();
            setCreditAdjustments(loadCreditAdjustments());
          }
          setDataRefreshKey(k => k + 1);
          reloadArchives();
          syncBoundPurchasers();
          reloadCustomerReceipts();
          setCustSummary(loadCustomerSummary(getDataOwner()));
        });
      },
    ),
    [syncBoundPurchasers, reloadCustomerReceipts, getAllCustNames, reloadArchives, reloadCustomersFromMirror],
  );
  useEffect(
    () => subscribeRemoteDataset(
      ['purchaser_suppliers_', 'boundPurchasers_', 'cooperation_applications'],
      () => {
        void hydrateCooperation(true).finally(() => {
          syncBoundPurchasers();
          setDataRefreshKey(k => k + 1);
        });
      },
    ),
    [syncBoundPurchasers],
  );

  // 收款确认同文档广播（收/付申请确认/订单分期入账）：重载台账 state 与已收货款快照
  useEffect(() => {
    const handleReceiptsUpdated = () => {
      reloadCustomerReceipts();
      setCustSummary(loadCustomerSummary(getDataOwner()));
    };
    window.addEventListener('customer-receipts-updated', handleReceiptsUpdated);
    return () => window.removeEventListener('customer-receipts-updated', handleReceiptsUpdated);
  }, [reloadCustomerReceipts, getDataOwner]);
  // 明细弹窗打开即从落盘重载：兜底未派发事件的写入点，杜绝空白弹窗
  useEffect(() => {
    if (receiptDetailVisible) reloadCustomerReceipts();
  }, [receiptDetailVisible, reloadCustomerReceipts]);

  // 同文档 keep-alive 实例不发 storage 事件：发货/账单重建派发 order-data-updated 时重算采购总额快照
  useEffect(() => {
    const handleOrderUpdated = () => {
      scheduleCustomerRefresh(getDataOwner(), getAllCustNames(), () => setCustSummary(loadCustomerSummary(getDataOwner())));
    };
    window.addEventListener('order-data-updated', handleOrderUpdated);
    return () => window.removeEventListener('order-data-updated', handleOrderUpdated);
  }, [getAllCustNames]);

  // 快照维护：客户ID→名称映射 + 一次性迁移构建 + 快照加载；空闲分片巡检防漂移
  useEffect(() => {
    const m: Record<string, string> = {};
    customers.forEach(c => { m[c.id] = c.name; });
    boundPurchasers.forEach(bp => { if (bp.id) m[bp.id] = bp.purchaserName; });
    idNameMapRef.current = m;
    // 挂载即全量自愈（新鲜读：LS 与 IDB 主存取较新者）：源表缓存缺失窗口不再算 0 覆写快照，
    // 立即修复历史遗留的 0 污染快照（空闲巡检逐个轮转太慢，用户会先看到跳动）
    void (async () => {
      try {
        await ensureCustomerSummaryBuilt(getDataOwner(), m);
        const names = Array.from(new Set([...Object.values(m), ...Object.keys(loadCustomerSummary(getDataOwner()))]));
        if (names.length) await repairCustomerSummaryBulk(getDataOwner(), names, m);
      } catch { /* ignore */ }
      setCustSummary(loadCustomerSummary(getDataOwner()));
    })();
  }, [customers, boundPurchasers]);
  useEffect(() => {
    custNamesRef.current = Array.from(new Set([...Object.values(idNameMapRef.current), ...Object.keys(custSummary)]));
  }, [custSummary, customers, boundPurchasers]);
  useEffect(() => {
    // 空闲分片巡检：每次浏览器空闲校验一个客户的采购总额/已收货款快照，不一致自动修复
    const stopPatrol = startIdlePatrol({
      getNames: () => custNamesRef.current,
      verify: (name) => {
        void (async () => {
          const f1 = await verifyCustomerPurchase(getDataOwner(), [name]);
          const f2 = verifyCustomerSummary(getDataOwner(), [name], idNameMapRef.current);
          if (f1.length || f2.length) setCustSummary(loadCustomerSummary(getDataOwner()));
        })();
      },
    });
    return stopPatrol;
  }, []);

  // 合并客户和已绑定采购商的数据（用于显示）
  // 如果采购商关联了 customerId（从直接客户邀约合作），则更新该直接客户为合作采购商类型
  const allCustomers = useMemo<CustomerRecord[]>(() => {
    // 归档全出口过滤：已归档主体两源均排除（搜索/导出/应收欠款总额自动联动）
    const actx = buildArchiveCtx();

    // 收集所有已绑定采购商关联的直接客户档案（customerId 直连/采购商编号/同名匹配）
    const associatedCustomerIds = new Set(
      boundPurchasers.map(bp => resolveLinkedDirectCustomer(bp, customers)?.id).filter(Boolean) as string[]
    );

    // 本机行已认领的服务端主体身份集：用于把「服务端有挂账、本机无档案」的主体单独补出来，
    // 已认领的主体不补，保证一个主体只上一行、金额不重复累加
    const claimedStats: CustomerServerStats[] = [];

    // 直接客户列表：过滤掉已升级为合作采购商的条目；采购总额/已收货款按账单明细自动统计；信用额度从独立数据库计算
    const directCustomers = customers
      .filter(c => !associatedCustomerIds.has(c.id) && !isArchivedCustomerRow(c, archives, actx))
      .map((c) => {
        const stats = customerStatsOf(c);
        if (stats) claimedStats.push(stats);
        return {
          ...c,
          baseCredit: stats?.baseCredit ?? (Number(c.credit) || 0),
          credit: stats?.effectiveCredit ?? 0,
          totalPurchase: stats?.purchaseAmount,
          receivedPayment: stats?.receivedAmount,
          dueAmount: stats?.dueAmount,
          remainingCredit: stats?.remainingCredit,
          orderOccupied: stats?.orderOccupied,
        };
      });

    // 合作采购商列表：优先使用采购商真实信息，若关联了直接客户则补充地区/等级等字段
    const purchaserCustomers: CustomerRecord[] = boundPurchasers
      .filter(bp => !archives.some(a => archiveMatchesParty(a, bp, actx)))
      .map((bp, i) => {
      const linkedDirect = resolveLinkedDirectCustomer(bp, customers);
      const pAcc = findPurchaserAccount(bp);
      const isTerminated = bp.status === 'terminated';
      const isTerminating = bp.status === 'terminating' || hasPendingPurchaserTerminate(bp);
      const rowName = resolveLatestCompanyName(bp.purchaserName, bp.purchaserUsername);
      const stats = customerStatsOf({
        id: bp.id,
        purchaserUsername: bp.purchaserUsername,
        purchaserNo: bp.purchaserNo || linkedDirect?.purchaserNo,
        name: bp.purchaserName,
      });
      if (stats) claimedStats.push(stats);
      return {
        key: bp.key || bp.id || `purchaser-key-${i}`,
        id: linkedDirect?.id || bp.id,
        name: rowName,
        level: (bp as any).level || linkedDirect?.level || 'B',
        contact: bp.purchaserContact || linkedDirect?.contact || '',
        phone: bp.purchaserPhone || linkedDirect?.phone || '',
        region: (bp as any).region || linkedDirect?.region || '-',
        baseCredit: stats?.baseCredit ?? ((bp as any).credit !== undefined && (bp as any).credit !== null ? Number((bp as any).credit) || 0 : (Number(linkedDirect?.credit) || 0)),
        credit: stats?.effectiveCredit ?? 0,
        status: isTerminated ? 'terminated' : isTerminating ? 'terminating' : 'completed',
        date: bp.bindDate,
        type: 'purchaser' as const,
        bindStatus: isTerminated ? '已解除合作' : isTerminating ? '终止中' : '已合作',
        bindDate: bp.bindDate,
        terminateAt: (bp as any).terminateAt,
        terminateBy: (bp as any).terminateBy,
        purchaserNo: linkedDirect?.purchaserNo || (bp as any).purchaserNo || '',
        salesman: (bp as any).salesman || linkedDirect?.salesman || '',
        purchaserUsername: bp.purchaserUsername || '',
        remark: (bp as any).remark || linkedDirect?.remark || '',
        legalPerson: bp.legalPerson || '',
        wechatQr: bp.wechatQr || '',
        businessAddress: pAcc?.businessAddress || bp.businessAddress || '',
        email: bp.email || '',
        province: bp.province || linkedDirect?.province || '',
        city: bp.city || linkedDirect?.city || '',
        district: bp.district || linkedDirect?.district || '',
        detailAddress: pAcc?.addressDetail || pAcc?.detailAddress || bp.detailAddress || linkedDirect?.detailAddress || '',
        totalPurchase: stats?.purchaseAmount,
        receivedPayment: stats?.receivedAmount,
        dueAmount: stats?.dueAmount,
        remainingCredit: stats?.remainingCredit,
        orderOccupied: stats?.orderOccupied,
      };
    });
    // 服务端在册、但本机两源都认领不到的主体（其他设备/账号新增、绑定行被本机剪枝、镜像滞后）：
    // 补成只读「待核档案」行，使顶部总额与老板看板一致且差额可逐项对上，不再静默少算
    const serverGapRows: CustomerRecord[] = pickUnlistedServerRows(customerServerStats, claimedIdentitiesOf(claimedStats)).map((row, i) => ({
      key: `server-gap-${row.identity || i}`,
      id: String(row.customerId || `待核-${row.identity || i}`),
      name: String(row.customerName || row.customerUsername || row.customerId || '未命名主体'),
      level: '',
      contact: '',
      phone: '',
      region: '-',
      credit: Number(row.effectiveCredit) || 0,
      baseCredit: Number(row.baseCredit) || 0,
      status: 'pending',
      date: '',
      type: 'direct' as const,
      salesman: '',
      remark: '服务端有挂账，本机无客户资料，待核对',
      purchaserUsername: String(row.customerUsername || ''),
      purchaserNo: String(row.customerNo || ''),
      totalPurchase: Number(row.purchaseAmount) || 0,
      receivedPayment: Number(row.receivedAmount) || 0,
      dueAmount: Number(row.dueAmount) || 0,
      remainingCredit: row.remainingCredit,
      orderOccupied: row.orderOccupied,
      serverGapRow: true,
    }));
    return [...directCustomers, ...purchaserCustomers, ...serverGapRows];
  }, [customers, boundPurchasers, archives, dataRefreshKey, customerServerStats, customerStatsIndex, customerStatsOf]);

  // 待核档案行数（服务端挂账但本机无资料），供顶部提示与排查使用
  const serverGapRowCount = useMemo(() => allCustomers.filter(c => c.serverGapRow).length, [allCustomers]);

  // 客户认证状态批量查询（按 purchaserUsername 查）
  const [custCertMap, setCustCertMap] = useState<Record<string, CertInfo>>({});
  useEffect(() => {
    let alive = true;
    const usernames = allCustomers
      .map(c => String((c as any).purchaserUsername || '').trim())
      .filter(Boolean);
    if (!usernames.length) { setCustCertMap({}); return; }
    fetchCertBatch(usernames).then(m => { if (alive) setCustCertMap(m); });
    return () => { alive = false; };
  }, [allCustomers]);

  // 已认证租户保护：编辑弹窗中的客户若已完成企业认证，公司名称不可被供应商修改
  // （认证名称是企业身份真源，供应商侧改名会造成名称快照与认证主体分叉）
  const editingCertified = useMemo(() => {
    if (!editingCustomer) return false;
    const un = String((editingCustomer as any).purchaserUsername || '').trim();
    return !!un && custCertMap[un]?.status === 'certified';
  }, [editingCustomer, custCertMap]);

  // 发布本供应商展示的有效信用额度到同步键 published_credit_<owner>，
  // 供采购商跨浏览器只读（直接取本页「信用额度」列已算好的 credit 值，两端由构造保证一致；
  // 旧实现此处另用 (c.id, c.name) 重算，而列用 (bp.id, bp.purchaserName)，调整记录命中集不同会算出两个数）
  // 除名称外必须同时发布主体凭证（账号/公司编号）：采购商注册全称与我方客户档案名可能不一致
  // （手工建档时敲错/对方已改名而档案未刷新），只按名称匹配会静默取不到额度而显示 0
  useEffect(() => {
    const owner = getDataOwner();
    const idx = buildCredIndex();
    const rows = allCustomers.filter((c: CustomerRecord) => !c.serverGapRow).map((c: CustomerRecord) => {
      const anyC = c as any;
      const cred = idx.credOfName(String(c.name || '').trim());
      return {
        // 稳定 id：服务端对 baseTs 过期的写入会走记录级并集，行无 key/id 时合并会退化为整键替换，
        // 带上 id 后任何合并路径都能按行对齐，不会残留旧额度行
        id: c.id,
        customerId: c.id,
        customerName: c.name,
        customerUsername: String(anyC.purchaserUsername || cred?.username || '').trim(),
        customerNo: String(anyC.purchaserNo || cred?.companyNo || '').trim(),
        effective: Number(c.credit) || 0,
      };
    });
    const key = `published_credit_${owner}`;
    const json = JSON.stringify(rows);
    safeSetItem(key, json);
    safeSetItem(`${key}_ts`, String(Date.now()));
    // 服务端是该值的唯一权威源。页面只发起一次上传，失败后由持久化队列统一收敛；
    // 403 等永久拒绝不会在这里反复重试。
    flushDatasetUploadAsync(key, json)
      .then((ok) => {
        if (!ok) console.warn('[published_credit] 额度发布未成功，已交给持久化队列处理', key);
        return ok;
      })
      .catch(() => { /* ignore */ });
  }, [allCustomers, creditAdjustments]);

  // 筛选数据
  const filteredData = useMemo(() => {
    return allCustomers.filter(item => {
      // 待核档案只服务「全部客户」页签的总额对账，不进直接/已绑定分页以免混淆归属
      if (item.serverGapRow && activeTab !== 'all') return false;
      const matchSearch = !searchText ||
        item.name.includes(searchText) ||
        item.contact.includes(searchText) ||
        (item.remark || '').includes(searchText);
      
      const matchCode = !codeSearchText || item.id.toLowerCase().includes(codeSearchText.toLowerCase());
      const matchAddress = !addressSearchText ||
        (item.region || '').includes(addressSearchText) ||
        (item.detailAddress || '').includes(addressSearchText);
      
      const matchLevel = !levelFilter || item.level === levelFilter;
      const matchType = !typeFilter || item.type === typeFilter;
      const matchSalesman = !salesmanFilter || (item.salesman || '') === salesmanFilter;
      
      // Tab筛选
      if (activeTab === 'direct' && item.type !== 'direct') return false;
      if (activeTab === 'purchaser' && item.type !== 'purchaser') return false;
      
      return matchSearch && matchCode && matchAddress && matchLevel && matchType && matchSalesman;
    });
  }, [allCustomers, searchText, codeSearchText, addressSearchText, levelFilter, typeFilter, salesmanFilter, activeTab]);

  // 业务员字段中已存在的业务员去重清单（供筛选弹窗选择）
  const salesmanOptions = useMemo(() => Array.from(new Set(allCustomers.map(c => c.salesman || '').filter(Boolean))), [allCustomers]);

  // 应收欠款总额：上屏行合计（筛选后）与顶部取数分开算——
  // 未筛选时取服务端在册主体合计（与老板看板同值），筛选生效或服务端未到位时退回上屏行合计
  const listedDebtSum = useMemo(
    () => Math.round(filteredData.reduce((sum, customer) => sum + customerReceivableDebt(customer), 0) * 100) / 100,
    [filteredData],
  );
  const isFilterActive = activeTab !== 'all'
    || !!(searchText || codeSearchText || addressSearchText || levelFilter || typeFilter || salesmanFilter);
  const totalDebt = useMemo(
    () => resolveHeaderDebt({
      filtersActive: isFilterActive,
      serverDueAmount: customerServerDueTotal,
      listedSum: listedDebtSum,
    }),
    [isFilterActive, customerServerDueTotal, listedDebtSum],
  );
  // 顶部总额与本页已上屏行金额的差（待核档案补行后应趋近 0，仅用于定位取不到数的情境）
  const headerDebtGap = useMemo(() => debtGapAmount(totalDebt, listedDebtSum), [totalDebt, listedDebtSum]);

  // 解除合作处理
  const handleTerminateCooperation = (record: CustomerRecord) => {
    // 终止条件：应收欠款（采购总额-已收货款）必须为 0 才可发起
    const debt = customerReceivableDebt(record);
    if (Math.abs(debt) > 0.001) {
      message.error(`客户「${record.name}」应收欠款 ¥${debt.toFixed(2)} 未结清，应收欠款为 0 时才可发起终止合作`);
      return;
    }
    setTerminatingCustomer(record);
    setTerminateModalVisible(true);
  };

  const confirmTerminateCooperation = () => {
    if (!terminatingCustomer) return;
    // 终止条件二次校验：应收欠款必须为 0
    const debt0 = customerReceivableDebt(terminatingCustomer);
    if (Math.abs(debt0) > 0.001) {
      message.error(`客户「${terminatingCustomer.name}」应收欠款 ¥${debt0.toFixed(2)} 未结清，应收欠款为 0 时才可发起终止合作`);
      return;
    }
    const storageKey = getStorageKey();
    const supplierUsername = localStorage.getItem('username') || '';
    const registeredUsers = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const currentSupplier = registeredUsers.find((u: any) => u.username === supplierUsername);

    // 1. 查找该采购商的登录用户名（记录优先，其次合作申请记录反查）
    ensureCredsMigrated();
    const apps: any[] = JSON.parse(
      localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]'
    );
    const cooperationApp = apps.find(
      (app: any) =>
        app.type === 'cooperation' &&
        app.status === 'approved' &&
        amTargetSupplier(app) &&
        (app.purchaserCompanyName === terminatingCustomer.name || app.purchaserUsername === terminatingCustomer.purchaserUsername || app.purchaserUsername === terminatingCustomer.id)
    );
    const purchaserUsername = terminatingCustomer.purchaserUsername || cooperationApp?.purchaserUsername || '';

    // 2. 单方发起终止：双方存储置 terminating + 7 天宽限期（到期自动完成终止，无需对方确认）
    const terminateAt = startCooperationTermination({
      initiator: 'supplier',
      supplierUsername,
      purchaserUsername,
      supplierCompany: currentSupplier?.companyName || supplierUsername,
      purchaserCompany: terminatingCustomer.name,
    });

    // 3. 终止申请记录（pending，供应商发起）：宽限期到期后本侧自动批准，对方现有逻辑同步完成终止
    try {
      const updatedApps = apps.map((a: any) => (
        a.type === 'terminate' && a.status === 'pending' && !a.superseded &&
        amTargetSupplier(a) &&
        samePurchaserParty(a, terminatingCustomer)
          ? { ...a, superseded: true } : a
      ));
      updatedApps.push(withCooperationCreds({
        applicationId: `TERM-${Date.now()}`,
        purchaserUsername,
        purchaserCompanyName: terminatingCustomer.name,
        targetSupplierName: currentSupplier?.companyName || supplierUsername,
        targetSupplierNo: myCompanyNo(),
        supplierUsername,
        targetSupplierId: supplierUsername,
        applyDate: dayjs().format('YYYY-MM-DD HH:mm:ss'),
        status: 'pending',
        terminateAt,
        type: 'terminate' as const,
        supplierInitiated: true,
        remark: `供应商「${currentSupplier?.companyName || supplierUsername}」发起终止与采购商「${terminatingCustomer.name}」的合作，7 天宽限后自动完成`,
      }, { supplierNo: myCompanyNo(), purchaserNo: resolvePurchaserNo(terminatingCustomer) }));
      localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(updatedApps));
    } catch { /* ignore */ }

    // 4. 刷新本侧绑定状态
    try {
      const boundData: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const updated = boundData.map((bp) =>
        samePurchaserParty(bp, terminatingCustomer)
          ? { ...bp, status: 'terminating' as const, terminateAt, terminateBy: 'supplier' }
          : bp
      );
      localStorage.setItem(storageKey, JSON.stringify(updated));
      setBoundPurchasers(updated);
    } catch { /* ignore */ }

    // 触发自定义事件，通知合作申请页面刷新
    window.dispatchEvent(new Event('cooperation-applications-changed'));

    setTerminateModalVisible(false);
    setTerminatingCustomer(null);
    message.success(`已发起终止合作，采购商侧已显示终止中，将于 ${dayjs(terminateAt).format('YYYY-MM-DD')} 自动完成终止`);
  };

  // 撤回解除合作申请（供应商发起方）：申请置 rejected + 本侧 boundPurchasers 回退已合作
  const handleWithdrawTerminate = (record: CustomerRecord) => {
    Modal.confirm({
      title: '撤回解除申请',
      content: `确定撤回与采购商「${record.name}」的终止合作申请吗？撤回后双方恢复为已合作状态。`,
      okText: '确认撤回',
      cancelText: '取消',
      onOk: () => {
        const supplierUsername = localStorage.getItem('username') || '';
        let supplierCompany = supplierUsername;
        try {
          const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          supplierCompany = users.find((u: any) => u.username === supplierUsername)?.companyName || supplierUsername;
        } catch { /* ignore */ }
        // 双方存储回退已合作并清除终止字段
        cancelCooperationTermination({
          initiator: 'supplier',
          supplierUsername,
          purchaserUsername: record.purchaserUsername || '',
          supplierCompany,
          purchaserCompany: record.name,
        });
        // 作废旧的在途终止申请
        try {
          const apps: any[] = JSON.parse(localStorage.getItem('cooperation_applications') || '[]');
          const updated = apps.map((a: any) => (
            a.type === 'terminate' && a.status === 'pending' && !a.superseded &&
            (a.purchaserCompanyName === record.name || (record.purchaserUsername && a.purchaserUsername === record.purchaserUsername))
              ? { ...a, status: 'rejected', superseded: true, remark: `发起方撤回：${a.remark || ''}` }
              : a
          ));
          localStorage.setItem('cooperation_applications', JSON.stringify(updated));
        } catch { /* ignore */ }
        syncBoundPurchasers();
        window.dispatchEvent(new Event('cooperation-applications-changed'));
        message.success('已撤回终止合作，合作关系恢复为已合作');
      },
    });
  };

  // PERM_V2 功能点执行点（客户基础信息页）
  const permTick = usePermTick();
  const fnOk = (a: string) => canFn('supplier', 'customer/customer-info', a);

  // 归档客户（替代删除语义）：移入「已归档客户」页签，不毁数据不断关系，可随时恢复；
  // 无合作存续/应收欠款/订单历史拦截（归档不毁数据，历史账单归属不变）
  const handleArchiveCustomer = (record: CustomerRecord) => {
    if (!fnOk('delete')) { message.warning('无归档权限'); return; }
    const owner = getDataOwner();
    const archivedBy = getCurrentUserDisplayName();
    if (record.type === 'purchaser') {
      // 已绑定的采购商：从 boundPurchasers 镜像移除并推送收敛真表
      const storageKey = getStorageKey();
      let boundRow: any = null;
      try {
        const boundData = localStorage.getItem(storageKey);
        const list: any[] = boundData ? JSON.parse(boundData) : [];
        if (Array.isArray(list)) {
          // 同一采购商判定走凭证：同名两家公司时归档其中一家不得连带归档另一家的绑定行
          const isTargetRow = (bp: any) => samePurchaserParty(bp, record) || (!!record.id && bp.customerId === record.id);
          boundRow = list.find(isTargetRow) || null;
          const filtered = list.filter((bp) => !isTargetRow(bp));
          localStorage.setItem(storageKey, JSON.stringify(filtered));
          setBoundPurchasers(filtered);
          // 立即推送：钩子防抖 800ms 内刷新/关页会丢删除申报，服务端真表同收敛
          void flushCooperationUpload(storageKey);
        }
      } catch { /* ignore */ }
      // 关联直客档案按凭证匹配连带移除（修复旧删除分支按 record.id 等值匹配可能漏删档案的缺陷）；
      // 档案存 snapshot 供恢复回写
      const linked = resolveLinkedDirectCustomer({ customerId: record.id, purchaserName: record.name, purchaserUsername: record.purchaserUsername, purchaserNo: resolvePurchaserNo(record) }, customers);
      // 归档登记不依赖 bound 键是否已在本地落盘（大表可能仅存 IndexedDB），漏登记即等于没归档
      appendCustomerArchive(owner, {
        username: record.purchaserUsername, no: resolvePurchaserNo(record), name: record.name, archivedBy,
        snapshot: { boundRow: boundRow || undefined, directProfile: linked || undefined },
      });
      if (linked) {
        const restCustomers = customers.filter((c) => c.id !== linked.id);
        setCustomers(restCustomers);
        localStorage.setItem(getCustomersStorageKey(), JSON.stringify(restCustomers));
      }
    } else {
      // 直接客户：登记归档（档案存 snapshot）并从 customers 移除
      appendCustomerArchive(owner, {
        username: record.purchaserUsername || '', no: resolvePurchaserNo(record), name: record.name, archivedBy,
        snapshot: { directProfile: record },
      });
      const updated = customers.filter((c) => c.id !== record.id);
      setCustomers(updated);
      localStorage.setItem(getCustomersStorageKey(), JSON.stringify(updated));
    }
    reloadArchives();
    setDataRefreshKey(k => k + 1);
    message.success(`客户「${record.name}」已归档，可在「已归档客户」页签随时恢复`);
  };

  // 待核档案（服务端有挂账、本机无客户资料）的归档出口：这类主体本机没有档案行可移，
  // 只登记归档条目并立即推送，服务端现算即把它移出在册口径，欠款不再计入客户欠款总和。
  // 不受正常行「应收欠款为 0 才给归档入口」的守卫限制：该守卫是防止把仍有未结账款的真实客户
  // 移出列表，而待核档案本身就是无法核对归属的脏主体，不给出口即等于总额永久虚高
  const handleArchiveServerGap = (record: CustomerRecord) => {
    if (!fnOk('delete')) { message.warning('无归档权限'); return; }
    const owner = getDataOwner();
    appendCustomerArchive(owner, {
      username: record.purchaserUsername || '', no: record.purchaserNo || '', name: record.name,
      archivedBy: getCurrentUserDisplayName(),
    });
    reloadArchives();
    setDataRefreshKey(k => k + 1);
    // 归档册必须当场上服务端，否则防抖窗口内的下一轮现算仍会把它算进欠款总额
    const archiveKey = customerArchiveKey(owner);
    void flushDatasetUploadAsync(archiveKey, localStorage.getItem(archiveKey) || '[]')
      .then((ok) => {
        if (!ok) console.warn('[customer_archive] 归档上传未成功，已交给持久化队列处理', archiveKey);
        return reloadCustomerServerStats();
      });
    message.success(`主体「${record.name}」已归档，其挂账不再计入客户欠款总和，可在「已归档客户」页签随时恢复`);
  };

  // 恢复归档客户：解除归档 + snapshot 回写（bound 行写镜像并立即推送；直客档案写回 customers_）；
  // 若服务端首注门禁拒写，兜底派生会在归档解除后自愈重建
  const handleRestoreArchived = (entry: CustomerArchiveEntry) => {
    if (!fnOk('delete')) { message.warning('无操作权限'); return; }
    const owner = getDataOwner();
    const removed = unarchiveParty(owner, { id: entry.id, username: entry.username, no: entry.no, name: entry.name });
    if (!removed) { message.warning('该归档记录已不存在'); reloadArchives(); return; }
    const boundRow = entry.snapshot?.boundRow;
    if (boundRow) {
      const storageKey = getStorageKey();
      try {
        const list: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
        if (Array.isArray(list) && !list.some((bp: any) => samePurchaserParty(bp, boundRow))) {
          list.unshift(boundRow);
          localStorage.setItem(storageKey, JSON.stringify(list));
          void flushCooperationUpload(storageKey);
        }
      } catch { /* ignore */ }
    }
    const directProfile = entry.snapshot?.directProfile;
    if (directProfile?.id) {
      try {
        const list = loadCustomersFromStorage();
        if (!list.some((c) => c.id === directProfile.id)) {
          const next = [directProfile as CustomerRecord, ...list];
          setCustomers(next);
          localStorage.setItem(getCustomersStorageKey(), JSON.stringify(next));
        }
      } catch { /* ignore */ }
    }
    syncBoundPurchasers();
    reloadArchives();
    setDataRefreshKey(k => k + 1);
    message.success(`客户「${entry.name}」已恢复到客户列表`);
  };

  // 已归档客户查看：复用现有查看抽屉（只读），档案优先取归档 snapshot
  const handleViewArchived = (row: { entry: CustomerArchiveEntry; name: string; no: string; originType: 'direct' | 'purchaser' }) => {
    const e = row.entry;
    const bp = e.snapshot?.boundRow;
    const dp = e.snapshot?.directProfile;
    const rec: CustomerRecord = {
      key: e.id,
      id: dp?.id || bp?.id || e.id,
      name: row.name,
      level: dp?.level || bp?.level || 'B',
      contact: bp?.purchaserContact || dp?.contact || '',
      phone: bp?.purchaserPhone || dp?.phone || '',
      region: dp?.region || '-',
      credit: Number(dp?.credit) || 0,
      status: 'completed',
      date: bp?.bindDate || dp?.date || '',
      type: row.originType,
      bindStatus: row.originType === 'purchaser' ? (bp?.status === 'terminated' ? '已解除合作' : bp?.status === 'terminating' ? '终止中' : '已合作') : undefined,
      purchaserUsername: e.username || dp?.purchaserUsername || '',
      purchaserNo: row.no,
      salesman: bp?.salesman || dp?.salesman || '',
      legalPerson: bp?.legalPerson || dp?.legalPerson || '',
      businessAddress: bp?.businessAddress || dp?.businessAddress || '',
      email: bp?.email || dp?.email || '',
      province: bp?.province || dp?.province || '',
      city: bp?.city || dp?.city || '',
      district: bp?.district || dp?.district || '',
      detailAddress: bp?.detailAddress || dp?.detailAddress || '',
      remark: dp?.remark || '',
    };
    showCustomerDetail(rec);
  };

  // 已归档客户页签数据：归档册 join 实时状态/欠款（状态取采购商侧供应商镜像，不受供应商侧归档剪枝影响）
  const archivedRows = useMemo(() => {
    const owner = getDataOwner();
    let myNo = '';
    let myCompany = '';
    try {
      const us: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const me = us.find((u: any) => u.username === owner);
      myNo = noOfUser(me);
      myCompany = me?.companyName || '';
    } catch { /* ignore */ }
    return archives.map((entry) => {
      const bp = entry.snapshot?.boundRow;
      const dp = entry.snapshot?.directProfile;
      const name = resolveLatestCompanyName(entry.name || bp?.purchaserName || dp?.name || '', entry.username);
      // 当前合作状态：优先读采购商侧供应商镜像（后台继续仲裁的实时结果），兜底归档时快照
      let status = String(bp?.status || '');
      if (entry.username) {
        try {
          const ps: any[] = JSON.parse(localStorage.getItem('purchaser_suppliers_' + entry.username) || '[]');
          const hit = ps.find((s: any) => {
            const sUn = String(s.supplierUsername || '').trim();
            if (sUn) return sUn === owner;
            const sNo = String(s.supplierNo || '').trim();
            if (myNo && sNo) return sNo === myNo;
            return !!myCompany && String(s.supplierName || '').trim() === myCompany;
          });
          if (hit?.cooperationStatus) status = String(hit.cooperationStatus);
        } catch { /* ignore */ }
      }
      const originType: 'direct' | 'purchaser' = (entry.username || bp) ? 'purchaser' : 'direct';
      const statusText = originType === 'direct' ? '—' : status === 'approved' ? '已合作' : status === 'terminating' ? '终止中' : status === 'terminated' ? '已解除合作' : '—';
      // 应收欠款与主列表同源：取服务端按主体身份现算的欠款（作废账单不计、预收多付照实冲减），
      // 不再吃各端上传的按名称派生旧快照（归档/改名残留行会让该列虚高）
      const stats = archivedStatsOf({
        purchaserUsername: entry.username || dp?.purchaserUsername || bp?.purchaserUsername,
        purchaserNo: entry.no || dp?.purchaserNo || bp?.purchaserNo,
        name: entry.name || bp?.purchaserName || dp?.name || dp?.customerName,
      });
      const debt = Math.round(Number(stats?.dueAmount || 0) * 100) / 100;
      return { entry, name, no: entry.no || dp?.purchaserNo || bp?.purchaserNo || '', originType, statusText, debt };
    });
  }, [archives, archivedStatsOf, dataRefreshKey]);

  // 已归档客户页签列
  const archivedColumns: ColumnsType<typeof archivedRows[number]> = [
    { title: '名称', dataIndex: 'name', key: 'name', width: 220, render: (v: string) => <Text strong>{v}</Text> },
    { title: '编号', dataIndex: 'no', key: 'no', width: 120, render: (v: string) => v || '—' },
    {
      title: '原类型', dataIndex: 'originType', key: 'originType', width: 120,
      render: (v: string) => v === 'purchaser' ? <Tag color="blue">合作采购商</Tag> : <Tag>直接客户</Tag>,
    },
    {
      title: '当前合作状态', dataIndex: 'statusText', key: 'statusText', width: 130,
      render: (v: string) => v === '已合作' ? <Badge status="success" text={v} /> : v === '终止中' ? <Badge status="processing" text={v} /> : v === '已解除合作' ? <Badge status="warning" text={v} /> : <Text type="secondary">{v}</Text>,
    },
    {
      title: '应收欠款(元)', dataIndex: 'debt', key: 'debt', width: 130,
      render: (v: number) => <Text style={{ color: v > 0 ? '#ff4d4f' : '#52c41a' }}>¥{v.toFixed(2)}</Text>,
    },
    { title: '归档时间', key: 'archivedAt', width: 150, render: (_, r) => dayjs(r.entry.archivedAt).format('YYYY-MM-DD HH:mm') },
    { title: '归档人', key: 'archivedBy', width: 130, render: (_, r) => r.entry.archivedBy || (r.entry.origin === 'delete-migrate' ? '历史删除迁移' : '—') },
    {
      title: '操作', key: 'action', width: 150, fixed: 'right',
      render: (_, r) => (
        <Space size={0}>
          <Popconfirm
            title="恢复该客户？"
            description="恢复后回到客户列表，合作状态继续随后台实时仲裁。"
            onConfirm={() => handleRestoreArchived(r.entry)}
            okText="确定"
            cancelText="取消"
          >
            <Button type="link" size="small" icon={<ReloadOutlined />}>恢复</Button>
          </Popconfirm>
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => handleViewArchived(r)}>查看</Button>
        </Space>
      ),
    },
  ];

  // 本公司名称（对账单标题：本公司名称+对账单）
  const ourCompanyName = useMemo(() => {
    try {
      const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const u = users.find((x: any) => x.username === getDataOwner());
      return u?.companyName || localStorage.getItem('companyName') || getDataOwner();
    } catch { return localStorage.getItem('companyName') || getDataOwner(); }
  }, [getDataOwner]);

  const loadStatements = useCallback((): CustomerStatement[] => {
    try { const l = JSON.parse(localStorage.getItem('customer_statements_' + getDataOwner()) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
  }, [getDataOwner]);

  // 生成对账单：本期区间=（上次生成日期, 今天]（按账单/收款日期归集，首次不限起点）
  const handleGenStatement = (record: CustomerRecord) => {
    const owner = getDataOwner();
    const list = loadStatements();
    const mine = list.filter(s => s.customerId === record.id || s.customerName === record.name);
    const prev = mine.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
    const createdAt = new Date().toISOString();
    const today = dayjs().format('YYYY-MM-DD');
    const periodFromDate = prev ? dayjs(prev.createdAt).format('YYYY-MM-DD') : '';
    let billsAll: any[] = [];
    try { billsAll = JSON.parse(localStorage.getItem(`pageData_customer_bill-detail_${owner}`) || '[]'); } catch { /* ignore */ }
    const bills = billsAll
      .filter((b: any) => !b.voided)
      .filter((b: any) => (b.customerName || b.customer || '') === record.name)
      .filter((b: any) => {
        const d = String(b.outboundDate || b.date || '');
        if (!d || d > today) return false;
        return !periodFromDate || d > periodFromDate;
      })
      .map((b: any) => ({ billNo: b.outboundNo || b.id || '', date: String(b.outboundDate || b.date || ''), qty: Number(b.totalCount) || 0, amount: Number(b.totalAmount) || 0 }));
    const newPurchaseAmount = Math.round(bills.reduce((s: number, b: any) => s + (Number(b.amount) || 0), 0) * 100) / 100;
    const newPurchaseQty = bills.reduce((s: number, b: any) => s + (Number(b.qty) || 0), 0);
    const receipts = customerReceipts
      .filter((r: any) => !r?.voided)
      .filter((r: any) => ((r.customerId && r.customerId === record.id) || (r.customerName || '') === record.name))
      .filter((r: any) => {
        const d = String(r.date || '');
        if (!d || d > today) return false;
        return !periodFromDate || d > periodFromDate;
      })
      .map((r: any) => ({ receiptNo: r.receiptNo || '-', date: String(r.date || ''), amount: Number(r.amount) || 0 }));
    const newReceiptAmount = Math.round(receipts.reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0) * 100) / 100;
    const cumulativeDebt = Math.round(((Number(record.totalPurchase) || 0) - (Number(record.receivedPayment) || 0)) * 100) / 100;
    const openingDebt = Math.round((cumulativeDebt - newPurchaseAmount + newReceiptAmount) * 100) / 100;
    const seq = mine.filter(s => dayjs(s.createdAt).format('YYYY-MM-DD') === today).length + 1;
    const stmt: CustomerStatement = {
      key: `stmt-${Date.now()}`,
      no: `DZ-${record.id}-${dayjs().format('YYYYMMDD')}-${String(seq).padStart(2, '0')}`,
      customerId: record.id,
      customerName: record.name,
      createdAt,
      periodFrom: prev?.createdAt || '',
      periodTo: createdAt,
      cumulativeDebt,
      openingDebt,
      newPurchaseAmount,
      newPurchaseQty,
      newReceiptAmount,
      billCount: bills.length,
      bills,
      receipts,
      legalPerson: record.legalPerson || '',
      contactPerson: record.contact || '',
      contactPhone: record.phone || '',
    };
    const next = [...list, stmt];
    if (!safeSetItem(`customer_statements_${owner}`, JSON.stringify(next))) {
      message.error('对账单保存失败（可能存储空间不足），请清理后重试');
      return;
    }
    setStmtList(next);
    setStmtView(stmt);
    message.success(`对账单 ${stmt.no} 已生成，可截图发送沟通群确认`);
  };

  // 填写采购商编号 → 供应商主动发起合作申请，并在采购商平台生成待合作供应商条目
  const sendCooperationToPurchaserByNo = (noRaw: string): 'none' | 'notfound' | 'exists' | 'sent' => {
    const no = String(noRaw || '').trim();
    if (!no) return 'none';
    const myUsername = localStorage.getItem('username') || '';
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const purchaserUser = users.find((u: any) => String(u.companyNo || '') === no || String(u.companyShortName || '') === no);
    if (!purchaserUser) return 'notfound';
    const currentUser = users.find((u: any) => u.username === myUsername);
    const supplierCompany = currentUser?.companyName || myUsername;
    // 补凭证必须在 parse 之前：先改库再读，否则拿到的副本不含新字段，回写时会把已迁移的凭证一并抹掉
    ensureCredsMigrated();
    const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
    // 在途申请仅指 pending；历史 approved（含已解除合作后遗留）不算在途，下方统一作废后重新发起
    // 同一对方判定凭证优先：采购商编号（或账号）+ 本方供应商编号；无编号的历史记录才按名称全等兜底
    const myNo = myCompanyNo() || noOfUser(currentUser);
    // 名称档只在全库唯一主体命中时放行：两家独立公司同名时不得认领/复用别家的申请与条目
    const myNameUnique = !!uniqueCompanyRootByName(supplierCompany);
    const sameSupplierSide = (a: any): boolean => {
      const appNo = String(a.targetSupplierNo || '').trim();
      if (myNo && appNo) return appNo === myNo;
      const an = String(a.targetSupplierName || '').trim();
      return !!an && an === String(supplierCompany || '').trim() && myNameUnique;
    };
    const samePeerApp = (a: any) => (a.type || 'cooperation') === 'cooperation' && !a.superseded
      && (a.purchaserUsername === purchaserUser.username || purchaserNoOf(a) === String(no))
      && sameSupplierSide(a);
    const exists = apps.some((a: any) => samePeerApp(a) && a.status === 'pending');
    if (exists) return 'exists';
    // 作废旧的已批准合作申请
    apps.forEach((a: any) => {
      if (samePeerApp(a) && a.status === 'approved') a.superseded = true;
    });
    // 采购商平台供应商列表条目（待合作），已存在则复用
    const pKey = 'purchaser_suppliers_' + purchaserUser.username;
    let list: any[] = [];
    try { list = JSON.parse(localStorage.getItem(pKey) || '[]'); } catch { /* ignore */ }
    // 条目定位：编号/账号等值优先，名称档只在全库唯一主体命中时才认
    // （原写法会把同名另一家公司的条目认领过来并改写其 supplierUsername = 劫持别家合作关系）
    const sameSupplierEntry = (s: any): boolean => {
      const sNo = String(s?.supplierNo || '').trim() || noFromUsername(s?.supplierUsername);
      if (myNo && sNo) return sNo === myNo;
      if (String(s?.supplierUsername || '').trim() === myUsername) return true;
      return String(s?.supplierName || '').trim() === String(supplierCompany || '').trim() && myNameUnique;
    };
    let entry = list.find(sameSupplierEntry);
    const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
    if (!entry) {
      entry = {
        id: `SP-${Date.now()}`,
        supplierName: supplierCompany,
        shortName: '',
        contactPerson: currentUser?.contactPerson || '',
        contactPhone: currentUser?.phone || '',
        email: currentUser?.email || '',
        cooperationStatus: 'pending',
        addedDate: now,
        remark: '供应商通过采购商编号申请合作',
        // 供应商主动发起标记：随 purchaser_suppliers_ 同步键跨浏览器送达，采购商侧据此显示待审核
        supplierInitiated: true,
        supplierNo: myNo,
        supplierUsername: myUsername,
        supplierInitiatedDate: now,
      };
      list.unshift(entry);
    } else {
      // 复用已有条目：拒绝/终止后重新申请回退待确认，并刷新供应商主动发起标记
      // （cooperation_applications 不参与跨浏览器同步，标记必须落在条目上）
      const idx = list.findIndex(sameSupplierEntry);
      entry = {
        ...entry,
        cooperationStatus: entry.cooperationStatus === 'rejected' || entry.cooperationStatus === 'terminated' ? 'pending' : entry.cooperationStatus,
        supplierInitiated: true,
        supplierNo: myNo || entry.supplierNo || '',
        supplierUsername: myUsername,
        supplierInitiatedDate: now,
        // 跨账号代写对方键：状态变更必须带事件时间，服务端才能据 statusTs 分辨陈旧副本并重拦截旧状态回写
        statusTs: Date.now(),
      };
      list[idx] = entry;
    }
    localStorage.setItem(pKey, JSON.stringify(list));
    apps.push(withCooperationCreds({
      applicationId: `COOP-PNO-${Date.now()}`,
      purchaserUsername: purchaserUser.username,
      purchaserCompanyName: purchaserUser.companyName || '',
      purchaserCompanyId: purchaserUser.companyId || '',
      purchaserContact: purchaserUser.contactPerson || '',
      purchaserPhone: purchaserUser.phone || '',
      targetSupplierName: supplierCompany,
      targetSupplierNo: myNo,
      targetSupplierId: entry.id,
      supplierUsername: myUsername,
      canDirectApprove: false,
      applyDate: now,
      status: 'pending',
      remark: `供应商「${supplierCompany}」通过采购商编号 ${no} 申请合作`,
      type: 'cooperation',
      supplierInitiated: true,
    }, { supplierNo: myNo, purchaserNo: no }));
    localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(apps));
    window.dispatchEvent(new Event('cooperation-applications-changed'));
    return 'sent';
  };

  // 新增/编辑客户（共用同一窗口：editingCustomer 非空时保存修改，否则新建）
  const handleAddCustomer = () => {
    if (!fnOk(editingCustomer ? 'edit' : 'add')) { message.warning(editingCustomer ? '无编辑权限' : '无新增权限'); return; }
    // 已认证租户：拦截公司名称篡改（输入框已禁用，此处为兼容绕过/历史焦点的双保险）
    if (editingCustomer && editingCertified) {
      const nm = String(addForm.getFieldValue('name') || '').trim();
      if (nm && nm !== String(editingCustomer.name || '').trim()) { message.warning('该客户已完成企业认证，公司名称不可修改'); return; }
    }
    addForm.validateFields().then((values) => {
      // 采购商编号查重：编号已在客户列表中存在（直接客户+已绑定采购商，排除编辑自身）则不允许保存
      const pno = String(values.purchaserNo || '').trim();
      if (pno) {
        const dup = loadAllCustomersFromStorage().find((c) => c.id !== (editingCustomer?.id || '') && resolvePurchaserNo(c) === pno);
        if (dup) {
          message.error(`采购商编号 ${pno} 已存在（客户：${dup.name}），不能重复保存`);
          return;
        }
      }
      // 同名拦截：客户列表已存在同名客户（直接客户 + 已绑定采购商，排除编辑自身）则不允许保存。
      // 同名是数据串号的根源：两条同名客户无法分辨账单/收款到底属于哪一条
      const wantCustName = String(values.name || '').trim();
      if (wantCustName) {
        const dupName = findSameNameEntry(
          loadAllCustomersFromStorage(),
          wantCustName,
          (c: any) => String(c?.name || ''),
          editingCustomer?.id || '',
          (c: any) => String(c?.id || ''),
        );
        if (dupName) {
          message.error(`客户列表中已存在同名客户「${wantCustName}」（客户编码 ${(dupName as any).id}），不能重复保存`);
          return;
        }
      }
      if (editingCustomer) {
        const updatedCredit = values.credit !== undefined && values.credit !== '' && values.credit !== null
          ? Number(values.credit)
          : (editingCustomer.credit ?? 0);
        const buildUpdates = (old: any) => {
          const newProvince = values.province !== undefined ? values.province : (old.province || '');
          const newCity = values.city !== undefined ? values.city : (old.city || '');
          const newDistrict = values.district !== undefined ? values.district : (old.district || '');
          // 自动同步 region = 省+市+区，确保所在地区列与地址下拉框一致
          const autoRegion = [newProvince, newCity, newDistrict].filter(Boolean).join('') || old.region || '';
          return {
            ...old,
            name: values.name !== undefined && values.name !== '' ? values.name : old.name,
            level: values.level !== undefined && values.level !== '' ? values.level : old.level,
            contact: values.contact !== undefined && values.contact !== '' ? values.contact : old.contact,
            phone: values.phone !== undefined && values.phone !== '' ? values.phone : old.phone,
            region: autoRegion,
            credit: updatedCredit,
            salesman: values.salesman !== undefined && values.salesman !== '' ? values.salesman : old.salesman,
            province: newProvince,
            city: newCity,
            district: newDistrict,
            detailAddress: values.detailAddress !== undefined ? values.detailAddress : (old.detailAddress || ''),
            purchaserNo: values.purchaserNo !== undefined ? values.purchaserNo : (old.purchaserNo || ''),
            remark: values.remark !== undefined ? values.remark : (old.remark || ''),
          };
        };
        // 1. 尝试在直接客户列表中按 id 或 name 匹配并更新
        let found = false;
        let updated = customers.map((c) => {
          if (c.id === editingCustomer.id || c.name === editingCustomer.name) {
            found = true;
            return buildUpdates(c);
          }
          return c;
        });
        // 如果直接客户列表未匹配，从 localStorage 重新加载并尝试
        if (!found) {
          try {
            const stored: any[] = JSON.parse(localStorage.getItem(getCustomersStorageKey()) || '[]');
            const idx = stored.findIndex((c: any) => c.id === editingCustomer.id || c.name === editingCustomer.name);
            if (idx >= 0) {
              stored[idx] = buildUpdates(stored[idx]);
              localStorage.setItem(getCustomersStorageKey(), JSON.stringify(stored));
              updated = stored;
              found = true;
            }
          } catch { /* ignore */ }
        }
        setCustomers(updated);
        const custJson = JSON.stringify(updated);
        localStorage.setItem(getCustomersStorageKey(), custJson);
        saveDataset(getCustomersStorageKey(), custJson);
        // 2. 采购商客户：同步更新 boundPurchasers（按 id 或 name 匹配）
        if (editingCustomer.type === 'purchaser' || !found) {
          const bpKey = 'boundPurchasers_' + getDataOwner();
          try {
            const bound: any[] = JSON.parse(localStorage.getItem(bpKey) || '[]');
            let bpFound = false;
            const updatedBound = bound.map((bp: any) => {
              if (bp.id === editingCustomer.id || samePurchaserParty(bp, editingCustomer)) {
                bpFound = true;
                return {
                  ...bp,
                  purchaserName: values.name !== undefined && values.name !== '' ? values.name : bp.purchaserName,
                  purchaserContact: values.contact !== undefined && values.contact !== '' ? values.contact : bp.purchaserContact,
                  purchaserPhone: values.phone !== undefined && values.phone !== '' ? values.phone : bp.purchaserPhone,
                  province: values.province !== undefined ? values.province : (bp.province || ''),
                  city: values.city !== undefined ? values.city : (bp.city || ''),
                  district: values.district !== undefined ? values.district : (bp.district || ''),
                  detailAddress: values.detailAddress !== undefined ? values.detailAddress : (bp.detailAddress || ''),
                  credit: updatedCredit,
                  region: [values.province !== undefined ? values.province : (bp.province || ''), values.city !== undefined ? values.city : (bp.city || ''), values.district !== undefined ? values.district : (bp.district || '')].filter(Boolean).join('') || bp.region || '',
                  remark: values.remark !== undefined ? values.remark : (bp.remark || ''),
                };
              }
              return bp;
            });
            if (bpFound) {
              const bpJson = JSON.stringify(updatedBound);
              localStorage.setItem(bpKey, bpJson);
              saveDataset(bpKey, bpJson);
              setBoundPurchasers(updatedBound);
            } else {
              // localStorage 中未找到匹配记录（可能是兜底创建的内存条目），将编辑数据写入主存储
              const newProvince = values.province !== undefined ? values.province : '';
              const newCity = values.city !== undefined ? values.city : '';
              const newDistrict = values.district !== undefined ? values.district : '';
              const newBpEntry = {
                key: `bp-edit-${editingCustomer.id}`,
                id: editingCustomer.id,
                purchaserName: values.name !== undefined && values.name !== '' ? values.name : editingCustomer.name,
                purchaserContact: values.contact !== undefined && values.contact !== '' ? values.contact : (editingCustomer.contact || ''),
                purchaserPhone: values.phone !== undefined && values.phone !== '' ? values.phone : (editingCustomer.phone || ''),
                bindDate: editingCustomer.bindDate || '',
                status: 'approved' as const,
                purchaserUsername: (editingCustomer as any).purchaserUsername || '',
                remark: values.remark !== undefined ? values.remark : ((editingCustomer as any).remark || ''),
                province: newProvince,
                city: newCity,
                district: newDistrict,
                detailAddress: values.detailAddress !== undefined ? values.detailAddress : '',
                credit: updatedCredit,
                region: [newProvince, newCity, newDistrict].filter(Boolean).join(''),
              };
              bound.push(newBpEntry);
              const bpJson = JSON.stringify(bound);
              localStorage.setItem(bpKey, bpJson);
              saveDataset(bpKey, bpJson);
              syncBoundPurchasers();
            }
          } catch { /* ignore */ }
        }
        // 编辑完成后强制重新加载采购商数据，确保地址等字段同步
        if (editingCustomer.type === 'purchaser') syncBoundPurchasers();
        setAddModalVisible(false);
        addForm.resetFields();
        setEditingCustomer(null);
        // 仅当采购商编号有变更时才发送合作申请
        const oldPno = editingCustomer.purchaserNo || resolvePurchaserNo(editingCustomer) || '';
        const newPno = String(values.purchaserNo || '').trim();
        if (newPno && newPno !== oldPno) {
          const resE = sendCooperationToPurchaserByNo(newPno);
          message.success(resE === 'sent' ? '客户信息已更新，合作申请已发送，等待采购商确认' : resE === 'notfound' ? '客户信息已更新，但未找到编号对应的采购商账号，未发起合作申请' : resE === 'exists' ? '客户信息已更新（该采购商的合作申请已存在，等待确认）' : '客户信息已更新');
        } else {
          message.success('客户信息已更新');
        }
        return;
      }
      const newCustomer: CustomerRecord = {
        key: `direct-${Date.now()}`,
        // 客户编码：新增即自动发号（随机、全系统不重复），账单/收款等数据按它归属，同名客户不互串
        id: genCustomerCode(getDataOwner(), wantCustName, loadAllCustomersFromStorage().map((c) => String(c?.id || ''))),
        name: values.name,
        level: values.level || 'B',
        contact: values.contact || '',
        phone: values.phone || '',
        region: [values.province, values.city, values.district].filter(Boolean).join('') || values.region || '',
        credit: values.credit !== undefined && values.credit !== '' && values.credit !== null ? Number(values.credit) : 0,
        status: 'completed',
        date: dayjs().format('YYYY-MM-DD'),
        type: 'direct',
        salesman: values.salesman || '',
        province: values.province || '',
        city: values.city || '',
        district: values.district || '',
        detailAddress: values.detailAddress || '',
        purchaserNo: values.purchaserNo || '',
        remark: values.remark || '',
      };
      setCustomers((prev) => {
        const updated = [newCustomer, ...prev];
        localStorage.setItem(getCustomersStorageKey(), JSON.stringify(updated));
        return updated;
      });
      setAddModalVisible(false);
      addForm.resetFields();
      const resA = sendCooperationToPurchaserByNo(values.purchaserNo);
      message.success(resA === 'sent' ? `客户「${values.name}」已添加，合作申请已发送，等待采购商确认` : resA === 'notfound' ? `客户「${values.name}」已添加，但未找到编号对应的采购商账号，未发起合作申请` : resA === 'exists' ? `客户「${values.name}」已添加（该采购商的合作申请已存在，等待确认）` : `客户「${values.name}」已添加，可以点击"邀约合作"按钮邀请采购商合作`);
    });
  };

  // 选择业务员（账号管理-账号列表，显示名称）
  const handlePickSalesman = (displayName: string) => {
    if (salesmanTarget.mode === 'form') {
      addForm.setFieldsValue({ salesman: displayName });
    } else if (salesmanTarget.customerId) {
      const tid = salesmanTarget.customerId;
      const tname = salesmanTarget.customerName || '';
      // 采购商行的业务员实际存于其关联的直接客户档案；无关联时回退按名称匹配
      const linkedId = boundPurchasers.find(b => b.id === tid)?.customerId || '';
      // 名称档只在全库唯一主体命中时放行：同名两家客户时不得把业务员写到另一家头上
      const tnameAmbiguous = ambiguousCompanyNames().has(tname);
      let hit = false;
      const updated = customers.map((c) => {
        if (c.id === tid || (linkedId && c.id === linkedId) || (tname && !tnameAmbiguous && c.name === tname)) {
          hit = true;
          return { ...c, salesman: displayName };
        }
        return c;
      });
      if (hit) {
        setCustomers(updated);
        localStorage.setItem(getCustomersStorageKey(), JSON.stringify(updated));
        message.success(`业务员已更新为：${displayName}`);
      } else {
        // 无关联/同名客户档案：业务员独立存于绑定采购商记录
        const bpKey = 'boundPurchasers_' + getDataOwner();
        let bpHit = false;
        try {
          const arr: BoundPurchaser[] = JSON.parse(localStorage.getItem(bpKey) || '[]');
          const upd = arr.map(b => {
            if (b.id === tid || (tname && !tnameAmbiguous && b.purchaserName === tname)) { bpHit = true; return { ...b, salesman: displayName }; }
            return b;
          });
          if (bpHit) {
            localStorage.setItem(bpKey, JSON.stringify(upd));
            setBoundPurchasers(upd);
          }
        } catch { /* ignore */ }
        if (bpHit) message.success(`业务员已更新为：${displayName}`);
        else message.warning('未找到匹配的客户档案，业务员未保存');
      }
    }
    setSalesmanSelectVisible(false);
  };

  // 客户等级行内下拉修改（直接客户写客户档案；采购商行写关联档案或绑定记录）
  const handleChangeLevel = (record: CustomerRecord, v: string) => {
    const tid = record.id;
    const tname = record.name || '';
    const linkedId = boundPurchasers.find(b => b.id === tid)?.customerId || '';
    // 名称档只在全库唯一主体命中时放行（同名两家客户不得互相改等级）
    const tnameAmbiguous = ambiguousCompanyNames().has(tname);
    let hit = false;
    const updated = customers.map((c) => {
      if (c.id === tid || (linkedId && c.id === linkedId) || (tname && !tnameAmbiguous && c.name === tname)) {
        hit = true;
        return { ...c, level: v };
      }
      return c;
    });
    const label = v === 'vip' ? 'VIP' : `${v}级`;
    if (hit) {
      setCustomers(updated);
      localStorage.setItem(getCustomersStorageKey(), JSON.stringify(updated));
      message.success(`客户等级已更新为：${label}`);
      return;
    }
    const bpKey = 'boundPurchasers_' + getDataOwner();
    let bpHit = false;
    try {
      const arr: BoundPurchaser[] = JSON.parse(localStorage.getItem(bpKey) || '[]');
      const upd = arr.map(b => {
        if (b.id === tid || samePurchaserParty(b, record)) { bpHit = true; return { ...b, level: v }; }
        return b;
      });
      if (bpHit) {
        localStorage.setItem(bpKey, JSON.stringify(upd));
        setBoundPurchasers(upd);
      }
    } catch { /* ignore */ }
    if (bpHit) message.success(`客户等级已更新为：${label}`);
    else message.warning('未找到匹配的客户档案，等级未保存');
  };

  // 导出当前列表（CSV，带 BOM 保证 Excel 中文不乱码）
  const handleExport = () => {
    if (!fnOk('export')) { message.warning('无导出权限'); return; }
    if (filteredData.length === 0) { message.warning('当前列表无数据可导出'); return; }
    const levelText = (v: string) => (v === 'vip' ? 'VIP' : v ? `${v}级` : '');
    const headers = ['客户编码', '客户名称', '备注', '采购商编号', '客户类型', '客户等级', '联系人', '联系电话', '所在地区', '客户地址', '详细地址', '信用额度(元)', '采购总额(元)', '已收货款(元)', '应收欠款(元)', '剩余额度(元)', '订单占用(元)', '业务员', '状态', '创建日期'];
    const rows = filteredData.map(c => {
      const debt = customerReceivableDebt(c);
      const rem = Number(c.remainingCredit) || 0;
      return [
        c.id, c.name, c.remark || '-', c.purchaserNo || '-',
        c.type === 'direct' ? (c.serverGapRow ? '待核档案' : '直接客户') : '已合作采购商',
        levelText(c.level), c.contact, c.phone, c.region,
        [c.province, c.city, c.district].filter(Boolean).join(''),
        c.detailAddress,
        Number(c.credit) || 0, Number(c.totalPurchase) || 0, Number(c.receivedPayment) || 0, debt, rem,
        Number(c.orderOccupied) || 0,
        c.salesman || '',
        c.serverGapRow ? '待核档案' : (c.type === 'direct' ? '合作中' : (c.bindStatus || '已合作')),
        c.date,
      ];
    });
    const csv = [headers, ...rows].map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `客户基础信息_${dayjs().format('YYYYMMDD_HHmmss')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    message.success(`已导出 ${filteredData.length} 条客户记录`);
  };

  // 打开编辑弹窗（复用新增客户窗口，预填客户数据）
  const openEditModal = (record: CustomerRecord) => {
    if (!fnOk('edit')) { message.warning('无编辑权限'); return; }
    setEditingCustomer(record);
    addForm.resetFields();
    // 自动从 region 字段解析省市区（当 province/city/district 未单独存储时）
    let autoProvince = record.province || '';
    let autoCity = record.city || '';
    let autoDistrict = record.district || '';
    if (!autoProvince && record.region) {
      // 从 region 字符串中匹配省市区
      for (const prov of Object.keys(CHINA_REGIONS)) {
        if (record.region.startsWith(prov)) {
          autoProvince = prov;
          const cities = CHINA_REGIONS[prov];
          for (const city of Object.keys(cities)) {
            if (record.region.includes(city)) {
              autoCity = city;
              const districts = cities[city];
              for (const dist of districts) {
                if (record.region.includes(dist)) {
                  autoDistrict = dist;
                  break;
                }
              }
              break;
            }
          }
          break;
        }
      }
    }
    addForm.setFieldsValue({
      name: record.name,
      level: record.level,
      contact: record.contact,
      phone: record.phone,
      region: record.region,
      credit: record.credit,
      totalPurchase: record.totalPurchase || 0,
      receivedPayment: record.receivedPayment || 0,
      salesman: record.salesman || '',
      province: autoProvince,
      city: autoCity,
      district: autoDistrict,
      detailAddress: record.detailAddress || '',
      purchaserNo: record.purchaserNo || resolvePurchaserNo(record) || '',
      remark: record.remark || '',
    });
    setAddModalVisible(true);
  };

  // 邀约合作：客户行级一次性邀约链接（采购商同意后建立合作并自动更新本客户，链接随即失效）
  const handleInviteCooperation = (record: CustomerRecord) => {
    if (!inviteCompanyNo) { message.warning('当前账户未设置公司编号，无法生成邀约链接'); return; }
    let rec = findUnusedInviteForCustomer(getDataOwner(), record.id);
    if (!rec) rec = createInviteRecord(getDataOwner(), record.id, record.name);
    setInviteTarget({ id: record.id, name: record.name, code: rec.code });
    setInviteBind(false);
    setInviteModalVisible(true);
  };

  // 重新生成客户邀约链接（旧码作废，签发新的一次性邀约码）
  const handleRegenerateInvite = () => {
    if (!inviteTarget) return;
    const rec = createInviteRecord(getDataOwner(), inviteTarget.id, inviteTarget.name);
    setInviteTarget({ id: inviteTarget.id, name: inviteTarget.name, code: rec.code });
    setInviteRegistryTick(t => t + 1);
    message.success('已生成新邀约链接，旧链接已作废');
  };

  // 复制邀约链接
  const copyInviteLink = () => {
    copyText(inviteLink).then(
      ok => (ok ? message.success('链接已复制到剪贴板') : message.error('复制失败，请手动复制'))
    );
  };

  // 生成随机token
  const generateToken = (): string => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let token = '';
    for (let i = 0; i < 32; i++) {
      token += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return token;
  };

  // 查看详情
  const handleView = (record: CustomerRecord) => {
    showCustomerDetail(record);
  };

  // 收款银行账户数据源：本地缓存优先，缓存为空回源服务器数据库并回填（避免未开过银行账户页时下拉为空）
  const [bankAcctList, setBankAcctList] = useState<any[]>(() => readLocalBankAccounts(getDataOwner()));
  const refreshBankAccounts = useCallback(() => {
    loadBankAccountsAsync(getDataOwner()).then(list => setBankAcctList(list)).catch(() => { /* ignore */ });
  }, []);
  useEffect(() => { refreshBankAccounts(); }, [refreshBankAccounts]);

  // 收款账户下拉选项（财务管理-银行账户列表）：账户名称 + 银行账号尾号后4位 + 开户银行 + 账户类型；
  // 不显示账户余额（收款登记只需识别账户，余额属资金敏感信息不在下拉暴露）
  const getBankAccountOptions = () => {
    const usable = bankAcctList.filter((bank: any) => bank?.status !== 'disabled');
    return buildBankAccountOptions(usable, bank => String(bank.key || '')).map((option, index) => ({
      ...option,
      bank: usable[index],
    }));
  };

  // 采购商已支付待登记：打开「新增收款」时加载（本地即时 + 服务端补齐，换电脑/换浏览器也能看到）
  const loadReceiptInbox = useCallback(async (customer: CustomerRecord | null) => {
    const seq = ++receiptInboxSeq.current;
    if (!customer) { setReceiptInboxRows([]); return; }
    setReceiptInboxLoading(true);
    try {
      const rows = await loadSupplierReceiptInbox(getDataOwner());
      if (seq !== receiptInboxSeq.current) return;   // 已切到其他客户，丢弃本次结果
      setReceiptInboxRows(rows.filter(r => inboxRowBelongsTo(r, customer)));
    } catch {
      if (seq === receiptInboxSeq.current) setReceiptInboxRows([]);
    } finally {
      if (seq === receiptInboxSeq.current) setReceiptInboxLoading(false);
    }
  }, []);

  // 快速填充：把该笔付款金额填入收款金额，并立即清除这条待登记（避免下次重复登记）
  const handleQuickFillReceiptInbox = (row: SupplierReceiptInboxRow) => {
    setReceiptAmount(Number(row.amount) || null);
    setReceiptInboxRows(prev => prev.filter(r => r.key !== row.key));
    void markReceiptInboxHandled(getDataOwner(), [row.key], 'fill');
    message.success(`已填入收款金额 ¥${(Number(row.amount) || 0).toFixed(2)}，该条待登记已清除`);
  };

  // 删除待登记：仅隐去该条（打墓碑，防止服务端合并后复活）
  const handleDeleteReceiptInbox = (row: SupplierReceiptInboxRow) => {
    setReceiptInboxRows(prev => prev.filter(r => r.key !== row.key));
    void markReceiptInboxHandled(getDataOwner(), [row.key], 'delete');
    message.success('已删除该条待登记记录');
  };

  // 新增收款：创建待确认记录到收/付申请-收款确认
  const handleSaveReceipt = () => {
    if (!receiptCustomer) return;
    if (!(receiptAmount && receiptAmount > 0)) { message.warning('请输入大于0的收款金额'); return; }
    const owner = getDataOwner();
    const prKey = `payment_requests_${owner}`;
    let prList: any[] = [];
    try { prList = JSON.parse(localStorage.getItem(prKey) || '[]'); } catch { prList = []; }
    const skPrefix = `SK${dayjs().format('YYYYMMDD')}`;
    const seqs = prList.filter((r: any) => r.requestNo?.startsWith(skPrefix)).map((r: any) => parseInt(String(r.requestNo).slice(-3), 10) || 0);
    const requestNo = `${skPrefix}${String((seqs.length ? Math.max(...seqs) : 0) + 1).padStart(3, '0')}`;
    const rec = {
      key: `recvreq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      requestNo,
      amount: Number(receiptAmount),
      category: '收款',
      description: `客户${receiptCustomer.name}收款`,
      recvType: 'bank',
      recvAccountName: receiptCustomer.name,
      source: 'manual',
      status: 'pending_confirm',
      recordType: 'receipt',
      payerName: receiptCustomer.name,
      customerId: receiptCustomer.id || '',
      // 客户编码随单落库：确认收款后写入收款台账时直接沿用，同名客户不会归错
      customerCode: resolveCustomerCode(owner, receiptCustomer.name, receiptCustomer.id),
      recvBankKey: receiptBankKey || undefined,
      applicant: localStorage.getItem('username') || '',
      applicantName: (() => { try { const un = localStorage.getItem('username') || ''; const u = (JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[]).find((x: any) => x.username === un); return u?.displayName || u?.contactPerson || u?.name || un || '—'; } catch { return '—'; } })(),
      applyDate: dayjs().format('YYYY-MM-DD'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    prList.unshift(rec);
    try { localStorage.setItem(prKey, JSON.stringify(prList)); } catch { /* ignore */ }
    setReceiptModalVisible(false);
    setReceiptAmount(null);
    setReceiptBankKey('');
    setReceiptInboxRows([]);
    setReceiptCustomer(null);
    message.success('收款已提交到「收/付申请 - 收款确认」，确认到账后将自动写入银行明细、已收货款及记账');
  };

  // 管理员撤销已收货款：二次确认后联动作废银行收入流水、记账、台账并恢复收款确认单
  const handleRevokeReceipt = async () => {
    if (!revokeReceiptTarget) return;
    if (!isAdmin) { message.warning('请联系管理员撤销'); return; }
    if (revokeReceiptSubmitting) return;
    const owner = getDataOwner();
    setRevokeReceiptSubmitting(true);
    try {
      const result = await revokeCustomerReceipt({
        owner,
        receiptKey: String(revokeReceiptTarget.key || ''),
        reason: revokeReceiptReason.trim(),
        operator: getCurrentUserDisplayName(),
      });
      if (!result.ok) {
        message.error(result.msg || '撤销收款失败，请稍后重试');
        return;
      }
      message.success('收款已撤销，银行流水、日常记账、会计分录、客户已收货款台账和收款确认已联动处理');
      setRevokeReceiptTarget(null);
      setRevokeReceiptReason('');
      reloadCustomerReceipts();
      await reloadCustomerServerStats();
      try {
        setCustSummary(loadCustomerSummary(owner));
        window.dispatchEvent(new CustomEvent('customer-receipts-updated', { detail: { owner, key: `customerReceipts_${owner}` } }));
        window.dispatchEvent(new Event('sync-data-updated'));
      } catch { /* ignore */ }
    } catch (err: any) {
      message.error(err?.message || '撤销收款失败，请稍后重试');
    } finally {
      setRevokeReceiptSubmitting(false);
    }
  };
  
  // 信用额度调整：保存后更新客户信用额度
  const handleCreditAdjust = () => {
    creditAdjustForm.validateFields().then((values) => {
      if (!creditAdjustCustomer) return;
      const amount = Number(values.amount) || 0;
      if (amount <= 0) { message.warning('请输入大于0的金额'); return; }

      // 当前有效额度直接使用服务端统计结果；本地调整台账只负责追加本次操作记录。
      const currentCredit = Number(creditAdjustCustomer.credit) || 0;
      const newCredit = creditAdjustType === 'increase'
        ? Math.round((currentCredit + amount) * 100) / 100
        : Math.round((currentCredit - amount) * 100) / 100;

      // 获取当前操作人
      const username = localStorage.getItem('username') || '';

      // 追加调整记录到独立数据库
      const newRecord: CreditAdjustRecord = {
        key: `CA-${Date.now()}`,
        customerId: creditAdjustCustomer.id,
        customerName: creditAdjustCustomer.name,
        type: creditAdjustType,
        amount,
        date: dayjs().format('YYYY-MM-DD HH:mm:ss'),
        remark: values.remark || '',
        operator: username,
      };
      const updatedRecords = [...creditAdjustments, newRecord];
      setCreditAdjustments(updatedRecords);
      saveCreditAdjustments(updatedRecords);

      setCreditAdjustModalVisible(false);
      creditAdjustForm.resetFields();
      setCreditAdjustCustomer(null);
      setCreditAdjustType('increase');
      message.success(`信用额度已${creditAdjustType === 'increase' ? '增加' : '削减'}，新额度：¥${newCredit}`);
    });
  };
  
  // 列标题 + "?"功能说明图标
  const headerWithTip = (label: string, tip: string) => (
    <span>
      {label}
      <Tooltip title={tip}>
        <QuestionCircleOutlined style={{ marginLeft: 4, color: '#8c8c8c', cursor: 'help' }} />
      </Tooltip>
    </span>
  );
  
  // 等级颜色映射
  const levelColorMap: Record<string, string> = {
    vip: 'gold',
    A: 'blue',
    B: 'green',
    C: 'default',
  };

  // 表格列定义
  // 显示字段控制
  const [fieldConfigVisible, setFieldConfigVisible] = useState(false);
  const ALL_FIELDS = CUSTOMER_FIELD_DEFS;
  const initialFieldConfigRef = useRef<{ owner: string; order: string[]; visibility: Record<string, boolean> } | null>(null);
  if (!initialFieldConfigRef.current || initialFieldConfigRef.current.owner !== getDataOwner()) {
    const initial = readCustomerFieldConfig(getDataOwner());
    initialFieldConfigRef.current = { owner: getDataOwner(), ...initial };
  }
  const [fieldOrder, setFieldOrder] = useState<string[]>(initialFieldConfigRef.current.order);
  const [fieldVisibility, setFieldVisibility] = useState<Record<string, boolean>>(initialFieldConfigRef.current.visibility);

  const applyFieldConfigFromLocal = useCallback(() => {
    const owner = getDataOwner();
    const next = readCustomerFieldConfig(owner);
    setFieldOrder(prev => (JSON.stringify(prev) === JSON.stringify(next.order) ? prev : next.order));
    setFieldVisibility(prev => (JSON.stringify(prev) === JSON.stringify(next.visibility) ? prev : next.visibility));
  }, []);

  // 字段显隐/顺序与服务器保持一致：进入页面先拉服务器配置，其他电脑修改后在窗口聚焦、同步轮询或跨标签 storage 事件时即时刷新。
  useEffect(() => {
    const owner = getDataOwner();
    const keys = customerFieldStorageKeys(owner);
    const keyList = [keys.order, keys.visibility];
    let alive = true;
    const pullAndApply = () => {
      void pullDatasetsForKeys(keyList).then(() => { if (alive) applyFieldConfigFromLocal(); }).catch(() => {});
    };
    applyFieldConfigFromLocal();
    pullAndApply();
    const onStorage = (event: StorageEvent) => {
      if (!event.key || keyList.includes(event.key)) applyFieldConfigFromLocal();
    };
    const onSyncUpdated = () => applyFieldConfigFromLocal();
    const onFocus = () => pullAndApply();
    const onVisibility = () => { if (document.visibilityState === 'visible') pullAndApply(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('sync-data-updated', onSyncUpdated);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('sync-data-updated', onSyncUpdated);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [applyFieldConfigFromLocal]);

  const saveFieldConfig = useCallback(async (
    order: string[] = fieldOrder,
    vis: Record<string, boolean> = fieldVisibility,
  ): Promise<boolean> => {
    const owner = getDataOwner();
    const keys = customerFieldStorageKeys(owner);
    const orderJson = JSON.stringify(order);
    const visibilityJson = JSON.stringify(vis);
    safeSetItem(keys.order, orderJson);
    safeSetItem(keys.visibility, visibilityJson);
    try {
      saveDataset(keys.order, orderJson);
      saveDataset(keys.visibility, visibilityJson);
    } catch { /* 上传链路仍可送达 */ }
    const [orderOk, visibilityOk] = await Promise.all([
      flushDatasetUploadAsync(keys.order, orderJson).catch(() => false),
      flushDatasetUploadAsync(keys.visibility, visibilityJson).catch(() => false),
    ]);
    return orderOk && visibilityOk;
  }, [fieldOrder, fieldVisibility]);

  const columns: ColumnsType<CustomerRecord> = [
    { title: '客户编码', dataIndex: 'id', key: 'id', width: 120 },
        {
          title: '客户名称', dataIndex: 'name', key: 'name', width: 220,
          render: (text: string, record: CustomerRecord) => {
            const un = String((record as any).purchaserUsername || '').trim();
            const certInfo = un ? custCertMap[un] : undefined;
            return (
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                <span>{text}</span>
                {record.serverGapRow && <Tag color="orange">待核档案</Tag>}
                {certInfo !== undefined && <CertBadge info={certInfo} />}
                {record.type === 'direct' && !record.serverGapRow && (
                  <Tooltip title="发送合作申请给该客户">
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, fontSize: 12, color: '#1890ff', height: 'auto' }}
                      onClick={() => handleInviteCooperation(record)}
                    >
                      邀约
                    </Button>
                  </Tooltip>
                )}
              </div>
            );
          },
        },
        {
          title: '备注', dataIndex: 'remark', key: 'remark', width: 120, ellipsis: true,
          render: (text: string) => text ? <Tooltip title={text}><span>{text}</span></Tooltip> : '-',
        },
    {
      title: '采购商编号',
      key: 'purchaserNo',
      width: 110,
      render: (_: unknown, record: CustomerRecord) => {
        const no = resolvePurchaserNo(record);
        return no ? <Tag color="blue">{no}</Tag> : '-';
      },
    },
    {
      title: '客户类型',
      dataIndex: 'type',
      key: 'type',
      width: 120,
      render: (type: string, record) => {
        if (type === 'direct') {
          return <Tag color="blue">直接客户</Tag>;
        }
        if (record.bindStatus === '已解除合作') {
          return <Tag color="orange">合作过</Tag>;
        }
        if (record.bindStatus === '终止中') {
          return <Tag color="orange">终止中</Tag>;
        }
        return <Tag color="green">已合作采购商</Tag>;
      },
    },
    {
      title: '客户等级',
      dataIndex: 'level',
      key: 'level',
      width: 100,
      render: (level: string, record: CustomerRecord) => record.serverGapRow ? (
        <span style={{ color: '#bbb' }}>—</span>
      ) : (
        <Select
          size="small"
          bordered={false}
          value={level || undefined}
          placeholder="—"
          style={{ width: '100%' }}
          popupMatchSelectWidth={false}
          onChange={v => handleChangeLevel(record, v)}
          options={['vip', 'A', 'B', 'C'].map(v => ({
            value: v,
            label: <Tag color={levelColorMap[v] || 'default'} style={{ marginRight: 0 }}>{v === 'vip' ? 'VIP' : v}</Tag>,
          }))}
        />
      ),
    },
    { title: '联系人', dataIndex: 'contact', key: 'contact', width: 100 },
    { title: '联系电话', dataIndex: 'phone', key: 'phone', width: 130 },
    {
      title: '所在地区', dataIndex: 'region', key: 'region', width: 100,
      render: (_: unknown, record: CustomerRecord) => {
        if (record.city) return record.city;
        const region = record.region || '';
        if (!region) return '-';
        for (const prov of Object.keys(CHINA_REGIONS)) {
          if (region.startsWith(prov)) {
            for (const city of Object.keys(CHINA_REGIONS[prov])) {
              if (region.includes(city)) return city;
            }
          }
        }
        return region;
      },
    },
    {
      title: '客户地址', key: 'customerAddress', width: 160, ellipsis: true,
      render: (_: unknown, record: CustomerRecord) => {
        const addr = [record.province, record.city, record.district].filter(Boolean).join('');
        return addr ? <Tooltip title={addr}><Text ellipsis style={{ maxWidth: 140 }}>{addr}</Text></Tooltip> : '-';
      },
    },
    {
      title: '详细地址', dataIndex: 'detailAddress', key: 'detailAddress', width: 180, ellipsis: true,
      render: (text: string) => text ? <Tooltip title={text}><Text ellipsis style={{ maxWidth: 160 }}>{text}</Text></Tooltip> : '-',
    },
        {
          title: headerWithTip('信用额度(元)', '有效额度 = 基础额度 + 增加调整 - 削减调整，点击额度数字可查看调整明细'),
          dataIndex: 'credit', key: 'credit', width: 150, align: 'right',
          sorter: (a: CustomerRecord, b: CustomerRecord) =>
            (Number(a.credit) || 0) - (Number(b.credit) || 0),
          render: (v: number, record: CustomerRecord) => {
            const effective = Number(v) || 0;
            if (record.serverGapRow) {
              // 待核档案本机没有额度调整记录，额度只按服务端现算值展示，不开放调整入口
              return <Tooltip title="该主体在本机没有客户档案，额度以服务端统计为准"><span style={{ fontWeight: 600 }}>{effective}</span></Tooltip>;
            }
            return (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4 }}>
              <Tooltip title="点击查看额度调整明细">
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0, fontSize: 13, fontWeight: 600, color: '#722ed1', height: 'auto' }}
                  onClick={() => { setCreditHistoryCustomer(record); setCreditHistoryVisible(true); }}
                >
                  {effective}
                </Button>
              </Tooltip>
              <Tooltip title="增加或削减该客户的信用额度">
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0, fontSize: 12, color: '#722ed1', height: 'auto' }}
                  icon={<WalletOutlined />}
                  onClick={() => {
                    setCreditAdjustCustomer(record);
                    creditAdjustForm.resetFields();
                    setCreditAdjustType('increase');
                    setCreditAdjustModalVisible(true);
                  }}
                >
                  调整额度
                </Button>
              </Tooltip>
            </div>
            );
          },
        },
    {
      title: headerWithTip('采购总额(元)', '按客户名称自动汇总：只统计账单明细中该客户的金额合计（含手工新增行与退货负数行）；未生成账单的订单不计入，其在途金额请看「订单占用」列'),
      dataIndex: 'totalPurchase', key: 'totalPurchase', width: 120, align: 'right',
      sorter: (a: CustomerRecord, b: CustomerRecord) => (Number(a.totalPurchase) || 0) - (Number(b.totalPurchase) || 0),
      render: (v: number) => (Number(v) || 0),
    },
    {
      title: headerWithTip('已收货款(元)', '该客户手工登记的收款合计；点击列内“明细”可查看收款记录'), dataIndex: 'receivedPayment', key: 'receivedPayment', width: 140, align: 'right',
      sorter: (a: CustomerRecord, b: CustomerRecord) => (Number(a.receivedPayment) || 0) - (Number(b.receivedPayment) || 0),
      render: (v: number, record: CustomerRecord) => (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4 }}>
          <span>{Number(v) || 0}</span>
          {!record.serverGapRow && (
            <Button type="link" size="small" style={{ padding: 0, fontSize: 12, height: 'auto' }}
              onClick={() => { setReceiptDetailCustomer(record); setReceiptDetailSearch(''); setReceiptDetailVisible(true); }}>明细</Button>
          )}
        </div>
      ),
    },
    {
      title: headerWithTip('应收欠款(元)', '应收欠款 = 采购总额 - 已收货款；大于 0 显示红色，小于等于 0 显示绿色'), key: 'receivableDebt', width: 120, align: 'right',
      sorter: (a: CustomerRecord, b: CustomerRecord) => customerReceivableDebt(a) - customerReceivableDebt(b),
      render: (_: unknown, record: CustomerRecord) => {
        const debt = customerReceivableDebt(record);
        return <Text strong style={{ color: debt > 0 ? '#ff4d4f' : '#52c41a' }}>{debt}</Text>;
      },
    },
    {
      title: headerWithTip('剩余额度(元)', '剩余额度 = 信用额度 + 已收货款 - 采购金额 - 订单占用；为负数（红色）时表示超出可用额度'), key: 'remainingCredit', width: 120, align: 'right',
      sorter: (a: CustomerRecord, b: CustomerRecord) => (Number(a.remainingCredit) || 0) - (Number(b.remainingCredit) || 0),
      render: (_: unknown, record: CustomerRecord) => {
        if (record.remainingCredit === undefined || record.remainingCredit === null) {
          return <Tooltip title="正在从服务器加载统计"><span style={{ color: '#bbb' }}>—</span></Tooltip>;
        }
        const rem = Number(record.remainingCredit) || 0;
        return <Text strong style={{ color: rem < 0 ? '#ff4d4f' : '#52c41a' }}>{rem}</Text>;
      },
    },
    {
      title: headerWithTip('订单占用(元)', '未发货完成的余额支付订单金额合计（已取消订单一律不占用）：包含采购商推送与订单管理手工新增选余额支付的未发货订单；点击可查看占用订单明细；“—”表示订单资料尚未同步到本机，此时不按 0 计算'),
      dataIndex: 'orderOccupied', key: 'orderOccupied', width: 120, align: 'right',
      sorter: (a: CustomerRecord, b: CustomerRecord) => {
        const valueOf = (record: CustomerRecord) => record.orderOccupied === undefined || record.orderOccupied === null
          ? Number.NEGATIVE_INFINITY
          : Number(record.orderOccupied) || 0;
        return valueOf(a) - valueOf(b);
      },
      render: (v: number | undefined, record: CustomerRecord) => {
        // 未加载（undefined）与“无占用”（0）必须可区分，否则同一个客户会出现“一会有一会没”的漂移观感
        if (v === undefined || v === null) {
          return <Tooltip title="订单资料尚未同步到本机，稍后会自动刷新"><span style={{ color: '#bbb' }}>—</span></Tooltip>;
        }
        if (record.serverGapRow) {
          return <span style={{ fontWeight: 600, color: (Number(v) || 0) > 0 ? '#fa8c16' : '#999' }}>{Number(v) || 0}</span>;
        }
        return (
          <Tooltip title="点击查看占用订单明细">
            <Button type="link" size="small"
              style={{ padding: 0, fontSize: 13, fontWeight: 600, color: (Number(v) || 0) > 0 ? '#fa8c16' : '#999', height: 'auto' }}
              onClick={() => { setOccupiedDetailCustomer(record); setOccupiedDetailVisible(true); }}>
              {Number(v) || 0}
            </Button>
          </Tooltip>
        );
      },
    },
    {
      title: '业务员',
      dataIndex: 'salesman',
      key: 'salesman',
      width: 120,
      render: (text: string, record: CustomerRecord) => record.serverGapRow ? (
        <span style={{ color: '#bbb' }}>—</span>
      ) : (
        <Input
          size="small"
          value={text || ''}
          placeholder="选择业务员"
          readOnly
          style={{ width: 100, fontSize: 12, cursor: 'pointer' }}
          onClick={() => { setSalesmanTarget({ mode: 'inline', customerId: record.id, customerName: record.name }); setSalesmanSelectVisible(true); }}
        />
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 120,
      render: (_: string, record) => {
        if (record.serverGapRow) return <Badge status="default" text="待核档案" />;
        if (record.type === 'purchaser') {
          if (record.bindStatus === '已解除合作') return <Badge status="warning" text="已解除合作" />;
          if (record.bindStatus === '终止中' || record.bindStatus === '解除合作申请中') {
            return <Badge status="processing" text={`终止中${record.terminateAt ? `（${dayjs(record.terminateAt).format('YYYY-MM-DD')}自动完成）` : ''}`} />;
          }
          return <Badge status="success" text="已合作" />;
        }
        return <Badge status="success" text="合作中" />;
      },
    },
    { title: '创建日期', dataIndex: 'date', key: 'date', width: 110 },
    {
      title: '操作',
      key: 'action',
      width: 220,
      fixed: 'right',
      render: (_, record) => {
        if (record.serverGapRow) {
          // 待核档案是服务端挂账主体的只读占位行：没有本机客户档案 id，编辑/收款/合作任一动作
          // 都会写到一个并不存在的对象上，因此只开放「归档」这一个清出口
          return (
            <Space size={0}>
              <Tooltip title="该欠款主体在本机还没有客户档案：先核对主体归属，确属本公司客户请在「新增客户」里建档即可并入正常行；确认是脏数据可归档，归档后不再计入客户欠款总和">
                <span style={{ color: '#999', fontSize: 12 }}>待核对主体</span>
              </Tooltip>
              {fnOk('delete') && (
                <Popconfirm
                  title="确定归档该待核主体？"
                  description="归档后该主体的挂账不再计入客户欠款总和（账单本身不删除），可在「已归档客户」页签随时恢复。"
                  okText="确定"
                  cancelText="取消"
                  onConfirm={() => handleArchiveServerGap(record)}
                >
                  <Button type="link" size="small" icon={<InboxOutlined />}>
                    归档
                  </Button>
                </Popconfirm>
              )}
            </Space>
          );
        }
        return (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '0 2px' }}>
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => handleView(record)}>
            查看
          </Button>
          <Button type="link" size="small" icon={<EditOutlined />} onClick={() => openEditModal(record)}>
            编辑
          </Button>
          <Button type="link" size="small" icon={<DollarOutlined />} style={{ color: '#52c41a' }}
            onClick={() => { setReceiptCustomer(record); setReceiptAmount(null); setReceiptBankKey(''); setReceiptInboxRows([]); setReceiptModalVisible(true); refreshBankAccounts(); void loadReceiptInbox(record); }}>
            新增收款
          </Button>
          <Button type="link" size="small" onClick={() => navigate(`/customer/price-strategy?customer=${encodeURIComponent(record.id)}`)}>
            价格策略
          </Button>
          <Tooltip title="查看该客户的历史对账单">
            <Button type="link" size="small" icon={<FileTextOutlined />} style={{ color: '#722ed1' }} onClick={() => {
              const mine = stmtList.filter(s => s.customerId === record.id || s.customerName === record.name);
              if (!mine.length) {
                // 无历史对账单：构造空对账单占位对象，弹窗内可通过「生成对账单」按键生成
                setStmtView({
                  key: `draft-${record.id}-${Date.now()}`,
                  no: '',
                  customerId: record.id,
                  customerName: record.name,
                  createdAt: new Date().toISOString(),
                  periodFrom: '',
                  periodTo: dayjs().format('YYYY-MM-DD'),
                  cumulativeDebt: (Number(record.totalPurchase) || 0) - (Number(record.receivedPayment) || 0),
                  openingDebt: 0,
                  newPurchaseAmount: 0,
                  newPurchaseQty: 0,
                  newReceiptAmount: 0,
                  billCount: 0,
                  bills: [],
                  receipts: [],
                  legalPerson: record.legalPerson || '',
                  contactPerson: record.contact || '',
                  contactPhone: record.phone || '',
                });
                return;
              }
              const latest = mine.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
              setStmtView(latest);
            }}>
              查看对账单
            </Button>
          </Tooltip>
          {record.type === 'purchaser' && record.bindStatus === '已合作' && (
            <Button
              type="link"
              size="small"
              danger
              icon={<DisconnectOutlined />}
              onClick={() => handleTerminateCooperation(record)}
            >
              解除合作
            </Button>
          )}
          {record.type === 'purchaser' && (record.bindStatus === '终止中' || record.bindStatus === '解除合作申请中') && (
            <>
              <Button type="link" size="small" disabled icon={<DisconnectOutlined />}>终止中</Button>
              {!hasPendingPurchaserTerminate(record) && record.terminateBy !== 'purchaser' && (
                <Button type="link" size="small" style={{ color: '#faad14' }} onClick={() => handleWithdrawTerminate(record)}>撤回终止</Button>
              )}
            </>
          )}
          {record.type === 'purchaser' && record.bindStatus === '已解除合作' && (
            <Button
              type="link"
              size="small"
              style={{ color: '#1890ff' }}
              icon={<LinkOutlined />}
              onClick={() => handleInviteCooperation(record)}
            >
              重新合作
            </Button>
          )}
          {/* 归档：不毁数据不断关系，无合作存续/订单历史拦截（替代删除语义，不再复活）；
              应收欠款不为 0 时隐藏归档入口，避免把仍有未结账款的客户移出列表 */}
          {customerReceivableDebt(record) === 0 && (
            <Popconfirm
              title="确定归档该客户？"
              description="归档后移入「已归档客户」，不在客户列表显示；合作关系与历史账单不受影响，可随时恢复。"
              onConfirm={() => handleArchiveCustomer(record)}
              okText="确定"
              cancelText="取消"
            >
              <Button type="link" size="small" icon={<InboxOutlined />}>
                归档
              </Button>
            </Popconfirm>
          )}
        </div>
        );
      },
    },
  ];

  // 根据显示字段控制和排序构建最终列（操作列恒显固定最右）
  const visibleColumns: ColumnsType<CustomerRecord> = [
    ...fieldOrder.filter(k => fieldVisibility[k] !== false).map(k => columns.find(c => c.key === k)).filter(Boolean),
    columns[columns.length - 1],
  ] as ColumnsType<CustomerRecord>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}>
      {/* Tabs筛选 */}
      <Card style={{ marginBottom: 16 }} bodyStyle={{ padding: '8px 24px 6px' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 32, flexWrap: 'wrap' }}>
          <Tabs
            className="ci-tabs-compact"
            activeKey={activeTab}
            onChange={setActiveTab}
            style={{ marginBottom: 0 }}
            items={[
              { key: 'all', label: `全部客户 (${allCustomers.length})` },
              { key: 'direct', label: `直接客户 (${customers.length})` },
              { key: 'purchaser', label: `已绑定采购商 (${boundPurchasers.length})` },
              { key: 'archived', label: (<span>已归档客户 <Badge count={archives.length} size="small" offset={[2, -2]} /></span>) },
            ]}
          />
          <div style={{ fontSize: 13, minWidth: 210 }}>
            <div style={{ height: 34, display: 'flex', alignItems: 'center' }}>
              应收欠款总额：
              <Text strong style={{ color: totalDebt > 0 ? '#ff4d4f' : '#52c41a', fontSize: 16 }}>
                ¥{totalDebt.toFixed(2)}
              </Text>
            </div>
            {/* 未筛选时总额直接取服务端在册主体合计（与老板看板同源）；
                本机无档案但服务端有挂账的主体以「待核档案」行显式列出，不再静默少算 */}
            <div style={{ fontSize: 12, color: isFilterActive ? '#999' : (serverGapRowCount > 0 || Math.abs(headerDebtGap) > 0.005 ? '#fa8c16' : '#bbb') }}>
              {isFilterActive ? '当前为筛选结果合计'
                : serverGapRowCount > 0 ? `含 ${serverGapRowCount} 个待核档案（本机暂无客户资料）`
                : Math.abs(headerDebtGap) > 0.005 ? `另有 ¥${headerDebtGap.toFixed(2)} 挂账主体未上屏` : '与老板看板客户欠款同源'}
            </div>
          </div>
        </div>
      </Card>

      {/* 搜索筛选 */}
      <Card style={{ marginBottom: 16 }} bodyStyle={{ padding: '16px 24px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px 16px', alignItems: 'center' }}>
            <Input
              placeholder="客户编号"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              value={codeSearchInput}
              onChange={e => setCodeSearchInput(e.target.value)}
              onPressEnter={() => setCodeSearchText(codeSearchInput.trim())}
              allowClear
              onClear={() => { setCodeSearchInput(''); setCodeSearchText(''); }}
              style={{ width: 170 }}
            />
            <Input
              placeholder="名称/联系人/备注"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              onPressEnter={() => setSearchText(searchInput.trim())}
              allowClear
              onClear={() => { setSearchInput(''); setSearchText(''); }}
              style={{ width: 200 }}
            />
            <Input
              placeholder="客户地址"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              value={addressSearchInput}
              onChange={e => setAddressSearchInput(e.target.value)}
              onPressEnter={() => setAddressSearchText(addressSearchInput.trim())}
              allowClear
              onClear={() => { setAddressSearchInput(''); setAddressSearchText(''); }}
              style={{ width: 170 }}
            />
            <Input
              placeholder="业务员"
              readOnly
              value={salesmanFilter}
              suffix={salesmanFilter ? <CloseCircleOutlined style={{ color: '#bfbfbf' }} onClick={(e) => { e.stopPropagation(); setSalesmanFilter(''); }} /> : <UserOutlined style={{ color: '#bfbfbf' }} />}
              onClick={() => setSalesmanPickVisible(true)}
              style={{ width: 150, cursor: 'pointer' }}
            />
            <Select
              placeholder="客户等级"
              value={levelFilter || undefined}
              onChange={v => setLevelFilter(v || '')}
              allowClear
              style={{ width: 120 }}
            >
              <Option value="vip">VIP</Option>
              <Option value="A">A级</Option>
              <Option value="B">B级</Option>
              <Option value="C">C级</Option>
            </Select>
            <Select
              placeholder="客户类型"
              value={typeFilter || undefined}
              onChange={v => setTypeFilter(v || '')}
              allowClear
              style={{ width: 140 }}
            >
              <Option value="direct">直接客户</Option>
              <Option value="purchaser">已绑定采购商</Option>
            </Select>
            <Space size={8} wrap>
              <Button type="primary" icon={<SearchOutlined />} onClick={() => {
                              // 查询统一契约：先本地重载（含额度调整），再异步拉服务端后二次重载，跨端新增数据立即可见
                              const reload = () => {
                                setCustomers(loadCustomersFromStorage());
                                syncBoundPurchasers();
                                reloadArchives();
                                setCustSummary(loadCustomerSummary(getDataOwner()));
                                setCreditAdjustments(loadCreditAdjustments());
                                setDataRefreshKey(k => k + 1);
                              };
                              void hydrateCustomer();
                              reloadAfterPull(reload);
                              setSearchText(searchInput.trim()); setCodeSearchText(codeSearchInput.trim()); setAddressSearchText(addressSearchInput.trim());
                            }}>查询</Button>
              <Button icon={<ReloadOutlined />} onClick={() => { setSearchInput(''); setSearchText(''); setCodeSearchInput(''); setCodeSearchText(''); setAddressSearchInput(''); setAddressSearchText(''); setLevelFilter(''); setTypeFilter(''); setSalesmanFilter(''); }}>
                重置
              </Button>
              <Button icon={<ExportOutlined />} onClick={handleExport} hidden={!fnOk('export')}>导出</Button>
              <Button icon={<CalendarOutlined />} onClick={() => setAsOfOpen(true)}>截止应收欠款</Button>
              <Button
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => {
                  setEditingCustomer(null);
                  addForm.resetFields();
                  setAddModalVisible(true);
                }}
              >
                新增客户
              </Button>
              <Button icon={<LinkOutlined />} style={{ color: '#fff', borderColor: '#ff4d4f', background: '#ff4d4f' }} onClick={() => { setInviteTarget(null); setInviteBind(false); setInviteModalVisible(true); }}>
                邀约合作
              </Button>
              <Button icon={<SettingOutlined />} onClick={() => setFieldConfigVisible(true)}>显示字段</Button>
            </Space>
        </div>
      </Card>

      {/* 数据表格 */}
      <Card ref={tableCardRef} bodyStyle={{ padding: '0 24px 24px', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }} style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {activeTab === 'archived' ? (
          <Table
            bordered
            columns={archivedColumns}
            dataSource={archivedRows}
            rowKey={(r) => r.entry.id}
            scroll={{ x: 1100, y: tableBodyHeight }}
            size="middle"
            pagination={{
              showSizeChanger: true,
              showQuickJumper: true,
              showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
              pageSizeOptions: ['10', '20', '50'],
              defaultPageSize: 20,
            }}
            locale={{ emptyText: '暂无已归档客户' }}
          />
        ) : (
        <Table
          bordered
          columns={visibleColumns}
          dataSource={filteredData}
          scroll={{ x: 1400, y: tableBodyHeight }}
          size="middle"
          pagination={{
            showSizeChanger: true,
            showQuickJumper: true,
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
            pageSizeOptions: ['10', '20', '50'],
            defaultPageSize: 20,
          }}
          locale={{ emptyText: '暂无客户数据' }}
        />
        )}
      </Card>

      {/* 邀约合作弹窗（生成邀约链接：仅携带公司编号，可勾选绑定负责人；客户行级为一次性链接） */}
      <Modal
        title={<span><LinkOutlined style={{ marginRight: 8, color: '#1890ff' }} />邀约采购商合作{inviteTarget ? ` — 客户「${inviteTarget.name}」` : ''}</span>}
        open={inviteModalVisible}
        onCancel={() => setInviteModalVisible(false)}
        footer={[
          <Button key="close" onClick={() => setInviteModalVisible(false)}>关闭</Button>,
          inviteTarget ? (
            <Button key="regen" icon={<ReloadOutlined />} onClick={handleRegenerateInvite}>重新生成链接</Button>
          ) : null,
          <Button
            key="copy"
            type="primary"
            icon={<CopyOutlined />}
            disabled={!inviteLink || !!inviteUsed?.usedAt}
            onClick={() => {
              copyText(inviteLink).then(ok => (ok
                ? message.success('邀约链接已复制到剪贴板')
                : message.error('复制失败，请手动复制')));
            }}
          >
            复制链接
          </Button>,
        ]}
        width={560}
      >
        <Space direction="vertical" size={12} style={{ width: '100%', marginTop: 8 }}>
          <Checkbox checked={inviteBind} onChange={(e) => setInviteBind(e.target.checked)}>
            绑定负责人（勾选后合作建立时默认绑定本账户「{getCurrentUserDisplayName()}」）
          </Checkbox>
          <Alert
            type="info"
            showIcon
            message={
              inviteLink
                ? `链接仅携带本公司编号「${inviteCompanyNo}」，不携带公司账户；采购商打开后进入供应商列表页，确认邀约信息并点击「同意合作」即立即建立合作${inviteTarget ? '，客户列表中该客户自动更新为合作采购商' : ''}。`
                : '当前账户未设置公司编号，无法生成邀约链接，请先在注册信息中完善公司编号'
            }
          />
          {inviteTarget && (
            <Alert
              type={inviteUsed?.usedAt ? 'warning' : 'success'}
              showIcon
              message={
                inviteUsed?.usedAt
                  ? `链接已失效：${inviteUsed.usedAt} 采购商「${inviteUsed.usedByCompany || inviteUsed.usedBy}」已使用该链接（${inviteUsed.usedResult === 'approved' ? '已建立合作' : '已拒绝合作'}）；一次性链接需点击「重新生成链接」后再次邀约`
                  : '本链接为一次性邀约链接：采购商点击「同意合作」或「拒绝」后链接自动失效，不可重复使用'
              }
            />
          )}
          <Input.TextArea readOnly value={inviteUsed?.usedAt ? '' : inviteLink} rows={3} style={{ fontSize: 12 }} />
        </Space>
      </Modal>

      {/* 新增/编辑客户共用弹窗 */}
      <Modal
        title={<span>{editingCustomer ? <EditOutlined style={{ marginRight: 8 }} /> : <PlusOutlined style={{ marginRight: 8 }} />}{editingCustomer ? `编辑客户 — ${editingCustomer.name}` : '新增客户'}</span>}
        open={addModalVisible}
        onCancel={() => { setAddModalVisible(false); addForm.resetFields(); setEditingCustomer(null); }}
        onOk={handleAddCustomer}
        okText={editingCustomer ? '保存修改' : '确认添加'}
        cancelText="取消"
        width={560}
      >
        <Form form={addForm} layout="vertical" style={{ marginTop: 16 }} autoComplete="off">
          <Form.Item
            name="name"
            label="客户名称"
            rules={[{ required: true, message: '请输入客户名称' }]}
            extra={editingCertified ? '该客户已完成企业认证，公司名称不可修改' : undefined}
          >
            <Input placeholder="请输入客户企业名称" autoComplete="off" disabled={editingCertified} />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="purchaserNo"
                label={
                  <span>
                    采购商编号&nbsp;
                    <Tooltip title="填写采购商编号可以申请合作">
                      <InfoCircleOutlined style={{ color: '#faad14' }} />
                    </Tooltip>
                  </span>
                }
              >
                <Input placeholder="采购商公司编号（选填）" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="level" label="客户等级" initialValue="B">
                <Select>
                  <Option value="vip">VIP</Option>
                  <Option value="A">A级</Option>
                  <Option value="B">B级</Option>
                  <Option value="C">C级</Option>
                </Select>
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="remark" label="备注" extra="可填写公司简称等备注信息">
            <Input placeholder="公司简称或其他备注（选填）" />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="contact" label="联系人">
                <Input placeholder="联系人姓名" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="phone" label="联系电话">
                <Input placeholder="联系电话" />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="region" label="所在地区">
                <Input placeholder="所在地区" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="credit" label="信用额度(元)" extra="信用额度请通过操作列的“新增额度”按钮调整">
                <Input type="number" placeholder="信用额度" disabled style={{ color: '#000' }} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="totalPurchase" label="采购总额(元)" extra="自动统计：账单明细中该客户商品总额合计">
                <Input disabled placeholder="自动统计" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="receivedPayment" label="已收货款(元)" extra="自动统计：手工登记收款合计">
                <Input disabled placeholder="自动统计" />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item label="应收欠款(元)">
                <Input disabled value={String(Math.round(((Number(watchTotalPurchase) || 0) - (Number(watchReceivedPayment) || 0)) * 100) / 100)} style={{ color: (Number(watchTotalPurchase) || 0) - (Number(watchReceivedPayment) || 0) > 0 ? '#ff4d4f' : '#52c41a', fontWeight: 600 }} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item label="剩余额度(元)">
                <Input disabled value={String(Math.round(((Number(watchCredit) || 0) + (Number(watchReceivedPayment) || 0) - (Number(watchTotalPurchase) || 0) - (Number(watchOrderOccupied) || 0)) * 100) / 100)} style={{ color: (Number(watchCredit) || 0) + (Number(watchReceivedPayment) || 0) - (Number(watchTotalPurchase) || 0) - (Number(watchOrderOccupied) || 0) < 0 ? '#ff4d4f' : '#52c41a', fontWeight: 600 }} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={8}>
              <Form.Item name="province" label="省">
                <Select placeholder="省份" allowClear showSearch options={getProvinceOptions()}
                  onChange={() => addForm.setFieldsValue({ city: undefined, district: undefined })} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="city" label="市">
                <Select placeholder="城市" allowClear showSearch options={getCityOptions(watchProvince)}
                  onChange={() => addForm.setFieldsValue({ district: undefined })} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="district" label="区">
                <Select placeholder="区/县" allowClear showSearch options={getDistrictOptions(watchProvince, watchCity)} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="detailAddress" label="详细地址">
            <Input placeholder="街道、楼牌号等详细地址" />
          </Form.Item>
          <Form.Item name="salesman" label="业务员">
            <Input placeholder="点击选择业务员（账号列表）" readOnly style={{ cursor: 'pointer' }}
              onClick={() => { setSalesmanTarget({ mode: 'form' }); setSalesmanSelectVisible(true); }} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 业务员选择弹窗（账号管理-账号列表） */}
      <Modal
        title={<span><UserOutlined style={{ marginRight: 8 }} />选择业务员 — 账号列表</span>}
        open={salesmanSelectVisible}
        onCancel={() => setSalesmanSelectVisible(false)}
        footer={null}
        width={440}
        destroyOnClose
      >
        {(() => {
          // 租户隔离：仅显示本公司成员账号（主账号 + 归属子账号），不混入其他租户
          const users = loadTenantUsers();
          if (users.length === 0) return <Empty description="本公司暂无成员账号，请先在账号管理-账号列表中添加子账号" />;
          return (
            <div style={{ maxHeight: 380, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {users.map((u: any) => {
                const displayName = u.contactPerson || u.companyName || u.username;
                return (
                  <div
                    key={u.username}
                    onClick={() => handlePickSalesman(displayName)}
                    style={{ padding: '8px 12px', border: '1px solid #e8e8e8', borderRadius: 6, cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#fff' }}
                  >
                    <Text strong style={{ fontSize: 13 }}>{displayName}</Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>账号：{u.username}</Text>
                  </div>
                );
              })}
            </div>
          );
        })()}
      </Modal>

      {/* 业务员筛选选择弹窗（仅列出现有业务员字段中已存在的业务员） */}
      <Modal
        title="选择业务员"
        open={salesmanPickVisible}
        onCancel={() => setSalesmanPickVisible(false)}
        footer={null}
        width={360}
        destroyOnClose
      >
        {salesmanOptions.length === 0 ? (
          <Empty description="暂无业务员记录" />
        ) : (
          <div style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {salesmanOptions.map(n => (
              <div
                key={n}
                onClick={() => { setSalesmanFilter(n); setSalesmanPickVisible(false); }}
                style={{ padding: '8px 12px', border: '1px solid #e8e8e8', borderRadius: 6, cursor: 'pointer', background: salesmanFilter === n ? '#e6f4ff' : '#fff' }}
              >
                <Text strong style={{ fontSize: 13 }}>{n}</Text>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* 解除合作确认弹窗 */}
      <Modal
        title={<span><DisconnectOutlined style={{ marginRight: 8, color: '#ff4d4f' }} />解除合作确认</span>}
        open={terminateModalVisible}
        onCancel={() => { setTerminateModalVisible(false); setTerminatingCustomer(null); }}
        onOk={confirmTerminateCooperation}
        okText="确认解除"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        width={420}
      >
        <p style={{ fontSize: 15, margin: '16px 0 8px' }}>
          确定要解除与 <strong>「{terminatingCustomer?.name}」</strong> 的合作关系吗？
        </p>
        <p style={{ color: '#999', fontSize: 13 }}>解除后该采购商将从客户列表中移除，历史合作记录不受影响。</p>
      </Modal>

      {/* 新增收款弹窗 */}
      <Modal
        title={<span><DollarOutlined style={{ marginRight: 8, color: '#52c41a' }} />新增收款{receiptCustomer ? ` — ${receiptCustomer.name}` : ''}</span>}
        open={receiptModalVisible}
        onCancel={() => { setReceiptModalVisible(false); setReceiptAmount(null); setReceiptBankKey(''); setReceiptInboxRows([]); setReceiptInboxLoading(false); setReceiptCustomer(null); receiptInboxSeq.current++; }}
        onOk={handleSaveReceipt}
        okText="提交"
        cancelText="取消"
        width={720}
        destroyOnClose
      >
        {/* 采购商已支付待登记：来源「财务管理-收/付申请」中已支付成功的供应商货款 */}
        {receiptInboxLoading && (
          <div style={{ marginTop: 10, fontSize: 12, color: '#8c9bab' }}>正在获取采购商付款记录…</div>
        )}
        {receiptInboxRows.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <Alert type="success" showIcon style={{ marginBottom: 8, padding: '5px 10px' }}
              message={<span style={{ fontSize: 12 }}>采购商已通过「收/付申请」付款，可点「快速填充」把金额填入下方收款金额并自动清除该条（清除后不会再出现，避免重复登记）</span>} />
            <Table<SupplierReceiptInboxRow>
              bordered size="small" rowKey="key" pagination={false}
              dataSource={receiptInboxRows}
              scroll={{ x: 620, y: 200 }}
              columns={[
                {
                  title: '付款时间', dataIndex: 'paidAt', key: 'paidAt', width: 160,
                  render: (v: string) => <span style={{ fontSize: 12 }}>{v || '—'}</span>,
                },
                {
                  title: '金额(元)', dataIndex: 'amount', key: 'amount', width: 110, align: 'right',
                  render: (v: number) => <Text strong style={{ color: '#ff4d4f' }}>¥{(Number(v) || 0).toFixed(2)}</Text>,
                },
                {
                  title: '图片', dataIndex: 'screenshot', key: 'screenshot', width: 92, align: 'center',
                  render: (v: string) => (v
                    ? <Image src={absoluteImageUrl(v)} width={52} height={40} style={{ objectFit: 'cover', borderRadius: 4 }} preview={{ mask: '点击放大' }} />
                    : <Text type="secondary" style={{ fontSize: 12 }}>无</Text>),
                },
                {
                  title: '操作', key: 'action', width: 150,
                  render: (_: unknown, row: SupplierReceiptInboxRow) => (
                    <Space size={2}>
                      <Button type="link" size="small" style={{ padding: 0, color: '#52c41a' }}
                        onClick={() => handleQuickFillReceiptInbox(row)}>快速填充</Button>
                      <Popconfirm title="确认删除该条待登记记录？" okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
                        onConfirm={() => handleDeleteReceiptInbox(row)}>
                        <Button type="link" size="small" danger style={{ padding: 0 }}>删除</Button>
                      </Popconfirm>
                    </Space>
                  ),
                },
              ]} />
          </div>
        )}
        <div style={{ marginTop: 16, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ width: 210 }}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款金额(元) <span style={{ color: '#ff4d4f' }}>*</span></div>
            <InputNumber style={{ width: '100%' }} min={0} precision={2} prefix="¥" placeholder="请输入收款金额"
              value={receiptAmount} onChange={v => setReceiptAmount(v === null ? null : v)} />
          </div>
          <div style={{ flex: 1, minWidth: 260 }}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款银行账户</div>
            <Select style={{ width: '100%' }} value={receiptBankKey || undefined} placeholder="选择收款入账银行账户" allowClear
              showSearch filterOption={filterBankAccountOption}
              onChange={v => setReceiptBankKey(v || '')}
              options={getBankAccountOptions().filter(o => o.bank?.status !== 'disabled')} />
          </div>
        </div>
        <div style={{ marginTop: 16, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>
          提交后收款记录将出现在「财务管理 - 收/付申请 - 收款确认」中，确认到账后将自动写入银行明细、客户已收货款及记账凭证。
        </div>
      </Modal>

      {/* 信用额度调整弹窗 */}
      <Modal
        title={<span><WalletOutlined style={{ marginRight: 8, color: '#722ed1' }} />调整信用额度{creditAdjustCustomer ? ` — ${creditAdjustCustomer.name}` : ''}</span>}
        open={creditAdjustModalVisible}
        onCancel={() => { setCreditAdjustModalVisible(false); creditAdjustForm.resetFields(); setCreditAdjustCustomer(null); }}
        onOk={handleCreditAdjust}
        okText="确认"
        cancelText="取消"
        width={440}
        destroyOnClose
      >
        <div style={{ marginTop: 16, marginBottom: 16, padding: '12px 16px', background: '#f6f6f6', borderRadius: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <div>
              <Text style={{ fontSize: 13 }}>基础额度：</Text>
              <Text style={{ fontSize: 14 }}>¥{creditAdjustCustomer ? (Number(creditAdjustCustomer.baseCredit) || 0) : 0}</Text>
            </div>
            <div>
              <Text style={{ fontSize: 13 }}>有效额度：</Text>
              <Text strong style={{ fontSize: 16, color: '#722ed1' }}>¥{creditAdjustCustomer ? (Number(creditAdjustCustomer.credit) || 0) : 0}</Text>
            </div>
          </div>
        </div>
        <Form autoComplete="off" form={creditAdjustForm} layout="vertical">
          <Form.Item label="操作类型" style={{ marginBottom: 12 }}>
            <Radio.Group
              value={creditAdjustType}
              onChange={e => setCreditAdjustType(e.target.value)}
              optionType="button"
              buttonStyle="solid"
            >
              <Radio.Button value="increase" style={{ color: creditAdjustType === 'increase' ? '#fff' : '#52c41a', borderColor: creditAdjustType === 'increase' ? '#52c41a' : '#d9d9d9', background: creditAdjustType === 'increase' ? '#52c41a' : '#fff' }}>增加额度</Radio.Button>
              <Radio.Button value="decrease" style={{ color: creditAdjustType === 'decrease' ? '#fff' : '#ff4d4f', borderColor: creditAdjustType === 'decrease' ? '#ff4d4f' : '#d9d9d9', background: creditAdjustType === 'decrease' ? '#ff4d4f' : '#fff' }}>削减额度</Radio.Button>
            </Radio.Group>
          </Form.Item>
          <Form.Item name="amount" label="调整金额(元)" rules={[{ required: true, message: '请输入调整金额' }]}>
            <InputNumber style={{ width: '100%' }} min={0.01} precision={2} prefix="¥" placeholder="请输入调整金额" />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} placeholder="调整原因（选填）" maxLength={100} />
          </Form.Item>
          <div style={{ padding: '8px 12px', background: '#fafafa', borderRadius: 6, fontSize: 12, color: '#888' }}>
            {creditAdjustType === 'increase'
              ? `调整后有效额度：¥${Math.round(((creditAdjustCustomer ? (Number(creditAdjustCustomer.credit) || 0) : 0) + (Number(watchAdjustAmount) || 0)) * 100) / 100}`
              : `调整后有效额度：¥${Math.round(((creditAdjustCustomer ? (Number(creditAdjustCustomer.credit) || 0) : 0) - (Number(watchAdjustAmount) || 0)) * 100) / 100}`
            }
          </div>
        </Form>
      </Modal>

      {/* 额度调整明细弹窗 */}
      <Modal
        title={<span><HistoryOutlined style={{ marginRight: 8, color: '#722ed1' }} />额度调整明细{creditHistoryCustomer ? ` — ${creditHistoryCustomer.name}` : ''}</span>}
        open={creditHistoryVisible}
        onCancel={() => { setCreditHistoryVisible(false); setCreditHistoryCustomer(null); }}
        footer={[<Button key="close" onClick={() => { setCreditHistoryVisible(false); setCreditHistoryCustomer(null); }}>关闭</Button>]}
        width={680}
        destroyOnClose
      >
        {creditHistoryCustomer && (() => {
          const baseCredit = Number(creditHistoryCustomer.baseCredit) || 0;
          const effective = Number(creditHistoryCustomer.credit) || 0;
          const records = creditAdjustments
            .filter(r => r.customerId === creditHistoryCustomer.id || r.customerName === creditHistoryCustomer.name)
            .sort((a, b) => b.date.localeCompare(a.date));
          return (
            <>
              <div style={{ display: 'flex', gap: 24, marginBottom: 16, padding: '12px 16px', background: '#f6f6f6', borderRadius: 8 }}>
                <div><Text style={{ fontSize: 13 }}>基础额度：</Text><Text strong>¥{baseCredit}</Text></div>
                <div><Text style={{ fontSize: 13 }}>调整净额：</Text><Text strong style={{ color: effective - baseCredit >= 0 ? '#52c41a' : '#ff4d4f' }}>{effective - baseCredit >= 0 ? '+' : ''}{Math.round((effective - baseCredit) * 100) / 100}</Text></div>
                <div><Text style={{ fontSize: 13 }}>有效额度：</Text><Text strong style={{ fontSize: 16, color: '#722ed1' }}>¥{effective}</Text></div>
              </div>
              <Table
                bordered
                size="small"
                dataSource={records}
                rowKey="key"
                pagination={false}
                locale={{ emptyText: <Empty description="暂无调整记录" /> }}
                columns={[
                  { title: '时间', dataIndex: 'date', width: 160 },
                  { title: '类型', dataIndex: 'type', width: 80, align: 'center', render: (v: string) => <Tag color={v === 'increase' ? 'green' : 'red'}>{v === 'increase' ? '增加' : '削减'}</Tag> },
                  { title: '金额', dataIndex: 'amount', width: 100, align: 'right', render: (v: number, r: CreditAdjustRecord) => <Text strong style={{ color: r.type === 'increase' ? '#52c41a' : '#ff4d4f' }}>{r.type === 'increase' ? '+' : '-'}{v}</Text> },
                  { title: '操作人', dataIndex: 'operator', width: 100, render: (v: string) => v || '-' },
                  { title: '备注', dataIndex: 'remark', ellipsis: true, render: (v: string) => v || '-' },
                ]}
              />
            </>
          );
        })()}
      </Modal>

      {/* 订单占用明细弹窗 */}
      <Modal
        title={<span>订单占用明细{occupiedDetailCustomer ? ` — ${occupiedDetailCustomer.name}` : ''}</span>}
        open={occupiedDetailVisible}
        onCancel={() => { setOccupiedDetailVisible(false); setOccupiedDetailCustomer(null); }}
        footer={[<Button key="close" onClick={() => { setOccupiedDetailVisible(false); setOccupiedDetailCustomer(null); }}>关闭</Button>]}
        width={780}
        destroyOnClose
      >
        {occupiedDetailCustomer && (() => {
          const rows = customerStatsOf(occupiedDetailCustomer)?.occupyingOrders || [];
          const total = Math.round(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0) * 100) / 100;
          return (
            <>
              <div style={{ display: 'flex', gap: 24, marginBottom: 16, padding: '12px 16px', background: '#f6f6f6', borderRadius: 8 }}>
                <div><Text style={{ fontSize: 13 }}>占用订单数：</Text><Text strong>{rows.length}</Text></div>
                <div><Text style={{ fontSize: 13 }}>占用金额合计：</Text><Text strong style={{ fontSize: 16, color: '#fa8c16' }}>¥{total}</Text></div>
              </div>
              <Table
                bordered
                size="small"
                dataSource={rows}
                rowKey="orderId"
                pagination={false}
                locale={{ emptyText: <Empty description="暂无占用订单" /> }}
                columns={[
                  { title: '订单编号', dataIndex: 'orderId', width: 160 },
                  { title: '订单状态', dataIndex: 'orderStatus', width: 110, align: 'center', render: (v: string) => <Tag color="orange">{v}</Tag> },
                  { title: '订单来源', dataIndex: 'orderSource', width: 110, align: 'center', render: (v: string) => <Tag color={v === '采购商推送' ? 'blue' : 'green'}>{v}</Tag> },
                  { title: '付款方式', dataIndex: 'payMethod', width: 100, align: 'center', render: (v: string) => v || '-' },
                  { title: '占用金额(元)', dataIndex: 'amount', width: 120, align: 'right', render: (v: number) => <Text strong style={{ color: '#fa8c16' }}>{Number(v) || 0}</Text> },
                  { title: '创建时间', dataIndex: 'createTime', ellipsis: true, render: (v: string) => v || '-' },
                ]}
              />
            </>
          );
        })()}
      </Modal>

      {/* 已收货款-收款明细弹窗 */}
      <Modal
        title={<span>收款明细{receiptDetailCustomer ? ` — ${receiptDetailCustomer.name}` : ''}</span>}
        open={receiptDetailVisible}
        onCancel={() => { setReceiptDetailVisible(false); setReceiptDetailCustomer(null); setReceiptDetailSearch(''); setRevokeReceiptTarget(null); setRevokeReceiptReason(''); }}
        footer={[<Button key="close" onClick={() => { setReceiptDetailVisible(false); setReceiptDetailCustomer(null); setReceiptDetailSearch(''); setRevokeReceiptTarget(null); setRevokeReceiptReason(''); }}>关闭</Button>]}
        width={900}
      >
        {(() => {
          const cust = receiptDetailCustomer;
          if (!cust) return null;
          // 明细与列表总金额同来自服务端统计响应，避免缓存缺失时出现“总额有、明细空”。
          const rows: any[] = (customerStatsOf(cust)?.receiptRecords || []).map((r: any) => ({
            key: r.key,
            no: r.receiptNo || '-',
            date: r.date,
            amount: Number(r.amount) || 0,
            account: r.account || '-',
            voucher: r.voucher || '',
            source: r.source || '手工登记',
          }));
          const total = rows.reduce((s, r) => s + r.amount, 0);
          // 按日期降序排列（最新记录在前）
          rows.sort((a, b) => {
            const da = dayjs(a.date).isValid() ? dayjs(a.date).valueOf() : 0;
            const db = dayjs(b.date).isValid() ? dayjs(b.date).valueOf() : 0;
            return db - da;
          });
          const kw = receiptDetailSearch.trim();
          const shown = kw ? rows.filter(r => [r.no, r.date, r.account, r.source, String(r.amount)].some(f => String(f || '').includes(kw))) : rows;
          const shownTotal = shown.reduce((s, r) => s + r.amount, 0);
          return (
            <>
              <Input
                placeholder="搜索编号/日期/收款账户/来源/金额"
                prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
                value={receiptDetailSearch}
                onChange={e => setReceiptDetailSearch(e.target.value)}
                allowClear
                style={{ marginBottom: 12 }}
              />
              <Table
                size="small"
                dataSource={shown}
                pagination={false}
                scroll={{ x: 820 }}
                columns={[
                  { title: '编号', dataIndex: 'no', key: 'no', width: 150 },
                  { title: '日期', dataIndex: 'date', key: 'date', width: 160 },
                  { title: '收款金额(元)', dataIndex: 'amount', key: 'amount', width: 120, align: 'right', render: (v: number) => <Text strong style={{ color: '#52c41a' }}>¥{(Number(v) || 0).toFixed(2)}</Text> },
                  { title: '收款账户', dataIndex: 'account', key: 'account', width: 150 },
                  { title: '付款凭证', dataIndex: 'voucher', key: 'voucher', width: 90, render: (v: string) => v ? <Image src={absoluteImageUrl(v)} width={40} height={40} style={{ objectFit: 'cover', borderRadius: 4 }} preview={{ mask: '查看' }} /> : '-' },
                  { title: '来源', dataIndex: 'source', key: 'source' },
                  {
                    title: '操作', key: 'actions', width: 110, align: 'center' as const,
                    render: (_: any, r: any) => (
                      <Button
                        type="link"
                        size="small"
                        danger
                        icon={<RollbackOutlined />}
                        onClick={() => {
                          if (!isAdmin) { message.warning('请联系管理员撤销'); return; }
                          setRevokeReceiptTarget(r);
                          setRevokeReceiptReason('');
                        }}
                      >撤销支付</Button>
                    ),
                  },
                ]}
                locale={{ emptyText: '暂无收款记录' }}
              />
              <div style={{ textAlign: 'right', marginTop: 12 }}>
                <Text strong>合计：¥{(kw ? shownTotal : total).toFixed(2)}</Text>
                {kw ? <Text type="secondary" style={{ marginLeft: 8 }}>（筛选 {shown.length}/{rows.length} 条）</Text> : null}
              </div>
            </>
          );
        })()}
      </Modal>

      {/* 撤销已收货款二次确认：仅主账号管理员可操作，联动回退所有关联账目 */}
      <Modal
        title={<span style={{ color: '#cf1322' }}><RollbackOutlined style={{ marginRight: 8 }} />确认撤销支付（已收货款）</span>}
        open={!!revokeReceiptTarget}
        onCancel={() => { if (!revokeReceiptSubmitting) { setRevokeReceiptTarget(null); setRevokeReceiptReason(''); } }}
        onOk={() => { void handleRevokeReceipt(); }}
        okText="确认撤销支付"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: revokeReceiptSubmitting }}
        cancelButtonProps={{ disabled: revokeReceiptSubmitting }}
        maskClosable={!revokeReceiptSubmitting}
        width={560}
        destroyOnClose
      >
        {revokeReceiptTarget && (
          <>
            <Alert
              type="warning"
              showIcon
              message="撤销后其他账目会一起回退，请确认这是误操作记录"
              description="银行入账流水会作废并扣回账户余额；日常记账原收入凭证会作废；会计分录会生成反向冲红分录；客户已收货款台账会移出统计，关联的收款确认单恢复为“待确认”。原操作记录会保留作废痕迹，不会物理删除。"
              style={{ marginBottom: 14 }}
            />
            <Descriptions bordered column={1} size="small" labelStyle={{ width: 110, fontWeight: 600 }}>
              <Descriptions.Item label="客户">{receiptDetailCustomer?.name || '—'}</Descriptions.Item>
              <Descriptions.Item label="收款编号">{revokeReceiptTarget.no || '—'}</Descriptions.Item>
              <Descriptions.Item label="收款金额">
                <Text strong type="danger">¥{Number(revokeReceiptTarget.amount || 0).toFixed(2)}</Text>
              </Descriptions.Item>
              <Descriptions.Item label="收款时间">{revokeReceiptTarget.date || '—'}</Descriptions.Item>
              <Descriptions.Item label="收款账户">{revokeReceiptTarget.account || '—'}</Descriptions.Item>
            </Descriptions>
            <div style={{ marginTop: 14 }}>
              <Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>撤销原因（选填，会记录到作废痕迹中）</Text>
              <Input.TextArea
                rows={3}
                value={revokeReceiptReason}
                onChange={e => setRevokeReceiptReason(e.target.value)}
                placeholder="例如：误确认了未到账的收款记录"
              />
            </div>
          </>
        )}
      </Modal>

      {/* 客户对账单查看弹窗（生成后自动打开；可切换历史对账单） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />{ourCompanyName}对账单</span>}
        open={!!stmtView}
        onCancel={() => setStmtView(null)}
        footer={[<Button key="close" onClick={() => setStmtView(null)}>关闭</Button>]}
        width={860}
        centered
      >
        {stmtView && (() => {
          const hist = stmtList
            .filter(s => s.customerId === stmtView.customerId || s.customerName === stmtView.customerName)
            .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
          return (
            <div>
              {hist.length > 1 ? (
                <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>历史对账单：</Text>
                  <Select size="small" style={{ width: 340 }} value={stmtView.key}
                    onChange={v => { const t = hist.find(x => x.key === v); if (t) setStmtView(t); }}>
                    {hist.map(h => <Option key={h.key} value={h.key}>{h.no}（{dayjs(h.createdAt).format('YYYY-MM-DD HH:mm')}）</Option>)}
                  </Select>
                  <Button size="small" icon={<FileTextOutlined />} style={{ color: '#fff', borderColor: '#722ed1', background: '#722ed1' }}
                    onClick={() => {
                      const rec = allCustomers.find((c: any) => c.id === stmtView.customerId || c.name === stmtView.customerName);
                      if (rec) handleGenStatement(rec);
                    }}>
                    生成对账单
                  </Button>
                </div>
              ) : (
                <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Button size="small" icon={<FileTextOutlined />} style={{ color: '#fff', borderColor: '#722ed1', background: '#722ed1' }}
                    onClick={() => {
                      const rec = allCustomers.find((c: any) => c.id === stmtView.customerId || c.name === stmtView.customerName);
                      if (rec) handleGenStatement(rec);
                    }}>
                    生成对账单
                  </Button>
                  {!stmtView.no && <Text type="secondary" style={{ fontSize: 12 }}>该客户暂无对账单，点击上方按键生成第一期</Text>}
                </div>
              )}
              <Descriptions column={2} size="small" bordered style={{ marginBottom: 12 }}>
                <Descriptions.Item label="对账单编号">{stmtView.no || <Text type="secondary">暂未生成</Text>}</Descriptions.Item>
                <Descriptions.Item label="生成时间">{stmtView.no ? dayjs(stmtView.createdAt).format('YYYY-MM-DD HH:mm') : <Text type="secondary">—</Text>}</Descriptions.Item>
                <Descriptions.Item label="客户公司名称" span={2}>{stmtView.customerName}<CertBadge info={stmtCert} /></Descriptions.Item>
                <Descriptions.Item label="法人代表">{stmtView.legalPerson || ''}</Descriptions.Item>
                <Descriptions.Item label="联系人/电话">{[stmtView.contactPerson, stmtView.contactPhone].filter(Boolean).join(' / ')}</Descriptions.Item>
                <Descriptions.Item label="对账期间" span={2}>
                  {stmtView.periodFrom ? `${dayjs(stmtView.periodFrom).format('YYYY-MM-DD')} ～ ${dayjs(stmtView.periodTo).format('YYYY-MM-DD')}` : `不限 ～ ${dayjs(stmtView.periodTo).format('YYYY-MM-DD')}`}
                  <Text type="secondary" style={{ fontSize: 11, marginLeft: 8 }}>（按账单/收款日期归集）</Text>
                </Descriptions.Item>
                <Descriptions.Item label="累计欠款金额">
                  <Text strong style={{ color: stmtView.cumulativeDebt > 0 ? '#ff4d4f' : '#52c41a', fontSize: 16 }}>¥{stmtView.cumulativeDebt.toFixed(2)}</Text>
                </Descriptions.Item>
                <Descriptions.Item label="期初欠款金额">¥{stmtView.openingDebt.toFixed(2)}</Descriptions.Item>
                <Descriptions.Item label="本期新增采购金额">¥{stmtView.newPurchaseAmount.toFixed(2)}</Descriptions.Item>
                <Descriptions.Item label="本期新增采购数量">{stmtView.newPurchaseQty}</Descriptions.Item>
                <Descriptions.Item label="本期新增收款金额">¥{stmtView.newReceiptAmount.toFixed(2)}</Descriptions.Item>
                <Descriptions.Item label="本期账单笔数">{stmtView.billCount} 笔</Descriptions.Item>
              </Descriptions>
              <Text strong style={{ fontSize: 13 }}>本期采购账单明细</Text>
              <Table size="small" bordered rowKey={(r: any) => r.billNo} style={{ marginTop: 6, marginBottom: 12 }}
                columns={[
                  { title: '出库单号', dataIndex: 'billNo', key: 'billNo' },
                  { title: '日期', dataIndex: 'date', key: 'date', width: 110 },
                  { title: '商品总数量', dataIndex: 'qty', key: 'qty', width: 100, align: 'right' as const },
                  { title: '商品总额', dataIndex: 'amount', key: 'amount', width: 120, align: 'right' as const, render: (v: number) => `¥${(Number(v) || 0).toFixed(2)}` },
                ]}
                dataSource={stmtView.bills}
                pagination={false}
                scroll={{ y: 220 }}
                locale={{ emptyText: '本期无新增采购账单' }}
              />
              <Text strong style={{ fontSize: 13 }}>本期收款明细</Text>
              <Table size="small" bordered rowKey={(r: any) => r.receiptNo} style={{ marginTop: 6, marginBottom: 12 }}
                columns={[
                  { title: '收款单号', dataIndex: 'receiptNo', key: 'receiptNo' },
                  { title: '日期', dataIndex: 'date', key: 'date', width: 110 },
                  { title: '金额', dataIndex: 'amount', key: 'amount', width: 120, align: 'right' as const, render: (v: number) => `¥${(Number(v) || 0).toFixed(2)}` },
                ]}
                dataSource={stmtView.receipts}
                pagination={false}
                scroll={{ y: 160 }}
                locale={{ emptyText: '本期无新增收款' }}
              />
              <div style={{ background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, padding: '8px 12px', fontSize: 12, color: '#5a6d85', lineHeight: 1.9 }}>
                请客户核对以上对账信息（累计欠款 = 期初欠款 + 本期新增采购 − 本期新增收款）；无误请在沟通群或以文字回复确认，如有异议请于收到对账单 7 日内联系调整。
              </div>
              <Alert type="info" showIcon icon={<PictureOutlined />} style={{ marginTop: 12 }}
                message="可截图本对账单发送到沟通群（或客户个人）进行文字确认"
                description="客户文字确认无误后完成账单闭环；建议将确认截图与对账单一并归档，以免产生法律纠纷。" />
            </div>
          );
        })()}
      </Modal>

      {/* 截止应收欠款查询：账单截止日+收款截止日双时间筛选，旧欠残留/时点余额双模式 */}
      <AsOfDebtModal
        open={asOfOpen}
        onClose={() => setAsOfOpen(false)}
        title="截止应收欠款查询"
        nameLabel="客户"
        debtLabel="截止应收欠款(元)"
        billLabel="账单"
        payLabel="收款"
        names={Array.from(new Set(allCustomers.map((c: any) => asOfIdx.currentNameOf(String(c.name || '')) || String(c.name || '')).filter(Boolean)))}
        bills={{
          list: asOfBills,
          name: (b: any) => asOfIdx.currentNameOf(String(b?.customerName || b?.customer || '').trim()),
          date: (b: any) => String(b?.outboundDate || b?.date || ''),
          amount: (b: any) => Number(b?.totalAmount) || 0,
          no: (b: any) => b?.outboundNo || b?.id || '',
        }}
        pays={{
          list: customerReceipts.filter((r: any) => !r?.voided),
          name: (r: any) => asOfIdx.currentNameOf(String(r?.customerId ? (asOfIdName[r.customerId] || r?.customerName || '') : (r?.customerName || '')).trim()),
          date: (r: any) => String(r?.date || ''),
          amount: (r: any) => Number(r?.amount) || 0,
          no: (r: any) => r?.receiptNo || '',
        }}
      />

      {/* 显示字段控制弹窗（统一卡片式+拖动排序） */}
      <FieldConfigModal
        open={fieldConfigVisible}
        fields={ALL_FIELDS}
        order={fieldOrder}
        visibility={fieldVisibility}
        onCancel={() => setFieldConfigVisible(false)}
        onSave={(o, v) => {
          setFieldOrder(o);
          setFieldVisibility(v);
          setFieldConfigVisible(false);
          void saveFieldConfig(o, v).then((ok) => {
            if (ok) message.success('显示字段与排序已保存并同步到服务器');
            else message.warning('已保存到本机，服务器同步暂未确认，将自动重试');
          });
        }}
      />
    </div>
  );
};

export default CustomerInfo;
