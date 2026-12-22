import React, { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import FieldConfigModal from '../components/FieldConfigModal';
import { API_BASE } from '../utils/apiBase';
import {
  Card, Table, Button, Space, Tag, message,
  Typography, Tooltip, Descriptions, Row, Col, Input, Select, Modal, Form, Image, Checkbox, InputNumber, Alert,
} from 'antd';
import {
  TeamOutlined,
  SearchOutlined,
  ReloadOutlined,
  EyeOutlined,
  PlusOutlined,
  EditOutlined,
  StopOutlined,
  DeleteOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
  LinkOutlined,
  CopyOutlined,
  InfoCircleOutlined,
  SettingOutlined,
  ShoppingCartOutlined,
  DollarOutlined,
  WalletOutlined,
  PictureOutlined,
  CalendarOutlined,
  RollbackOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { getProvinceOptions, getCityOptions, getDistrictOptions } from '../utils/regions';
import AsOfDebtModal from '../components/AsOfDebtModal';
import { CertBadge, fetchCertBatch } from '../components/EnterpriseCertModal';
import type { CertInfo } from '../components/EnterpriseCertModal';
import {
  recordSupplierPayment,
} from '../utils/paySummary';
import { writeProductList, loadProductListLatest } from '../utils/dataStore';
import { reloadAfterPull, declareShrink, flushDatasetUploadAsync } from '../utils/serverSync';
import { safeSetItem } from '../utils/storageQuota';
import { fetchCustomerShared } from '../utils/customerApi';
import {
  takePendingInvite, acceptCooperationInvite, rejectCooperationInvite, resolveUserByCompanyNo,
} from '../utils/cooperationInvite';
import {
  withCooperationCreds, appMatchesSupplierEntry, myCompanyNo, ensureCredsMigrated, findUserByNoOrUniqueName,
} from '../utils/cooperationCred';
import type { CooperationInvitePayload } from '../utils/cooperationInvite';
import { dedupePurchaserSuppliers } from '../utils/cooperationDedupe';
import {
  SUPPLIER_CODE_PREFIX, ensureEntityCodes, findSameNameEntry, genSupplierCode,
} from '../utils/entityCode';
import { pruneInvalidCooperationRows } from '../utils/cooperationReconcile';
import { hydrateCooperation } from '../utils/cooperationApi';
import { subscribeRemoteDataset } from '../utils/remoteRefresh';
import { loadSupplierFinishedProducts } from '../utils/supplierProducts';
import { findInviteRecord, markInviteUsed } from '../utils/inviteRegistry';
import { isAccountingMode, writeAutoEntries, loadSubjectOptions, subjectFilterOption } from '../utils/accountingBridge';
import { getCurrentUserDisplayName } from '../utils/billLog';
import { buildCredIndex } from '../utils/nameSync';
import { compressImageFile, recompressDataUrl } from '../utils/imageCompress';
import { pushPaidToSupplier } from '../utils/supplierReceiptInbox';
import { copyText } from '../utils/clipboard';
import { fetchAnalyticsSummary } from '../utils/analyticsApi';
import { buildBankAccountOptions, filterBankAccountOption } from '../utils/bankAccountDisplay';
import { loadBankAccountsAsync, readLocalBankAccounts } from '../utils/bankAccountSource';
import { renameSupplierReferences, repairSupplierReferenceSnapshots } from '../utils/supplierReferenceRepair';
import { revokeSupplierPayment } from '../utils/supplierPaymentRevoke';

const { Text, Title } = Typography;
const { Option } = Select;

const PRIMARY = '#1e4a7e';
const STORAGE_KEY_PREFIX = 'purchaser_suppliers_';
const COOPERATION_APPLICATIONS_KEY = 'cooperation_applications';
const TOKEN_STORAGE_KEY = 'cooperation_tokens';

interface SupplierPayStats {
  identity: string;
  supplierId: string;
  supplierIds: string[];
  supplierName: string;
  supplierNames: string[];
  supplierUsername: string;
  supplierUsernames: string[];
  supplierNo: string;
  supplierNos: string[];
  /** 供应商编码（服务端回传）：未建立合作的同名供应商在服务端以 c:<编码> 为身份，只能靠编码对上 */
  supplierCode: string;
  supplierCodes: string[];
  listed: boolean;
  purchaseAmount: number;
  paidAmount: number;
  dueAmount: number;
  paidCount: number;
  orderOccupied: number;
  baseCredit: number;
  creditAdjustment: number;
  effectiveCredit: number;
  remainingCredit: number;
  creditSource: string;
  paymentRecords: any[];
  occupyingOrders: {
    key: string;
    id: string;
    items: any[];
    totalAmount: number;
    pushTime: string;
  }[];
}

interface SupplierPaySummaryResponse {
  generatedAt: string;
  summary: SupplierPayStats[];
  totals: {
    purchaseAmount: number;
    paidAmount: number;
    dueAmount: number;
    orderOccupied: number;
    remainingCredit: number;
  };
}

interface SupplierEntry {
  id: string;
  supplierName: string;
  shortName: string;
  contactPerson: string;
  contactPhone: string;
  email: string;
  legalPerson?: string;
  wechatQr?: string;
  businessAddress?: string;
  cooperationStatus: 'pending' | 'approved' | 'rejected' | 'terminating' | 'terminated';
  addedDate: string;
  cooperationDate?: string;
  cooperationToken?: string;
  remark: string;
  terminateApplyDate?: string;
  province?: string;
  city?: string;
  district?: string;
  address?: string;
  supplierNo?: string;
  /** 供应商编码：本方列表内自动生成、全系统唯一（entity_codes 登记簿排重）。
   *  与 supplierNo（对方平台公司编号，只有已注册供应商才有）语义不同：
   *  未建立合作的供应商没有平台凭证，同名时账单/付款会互相串，编码就是它们的归属主键。
   *  业务写入一律随单落编码，匹配侧编码优先，编码不在本方列表的行不按名称并入。 */
  supplierCode?: string;
  orderPrefix?: string;
  accountName?: string;   // 收款账户名称
  bankName?: string;      // 开户银行
  branchName?: string;    // 支行名称
  bankAccountNo?: string; // 银行账户
  supplierUsername?: string; // 供应商账号（合作建立时落库）；公司名可能重名，跨账号匹配优先用账号
  supplierInitiated?: boolean; // 供应商主动发起合作标记（随同步键跨浏览器送达，待审核态依据）
  supplierInitiatedDate?: string;
}

const PurchaserSupplierList: React.FC = () => {
  const username = localStorage.getItem('username') || '';
  const isAdmin = localStorage.getItem('isSubAccount') !== 'true';
  // 数据归属账号：子账号使用主账号的 username，确保数据共享（与产品页面一致）
  const getDataOwner = () => {
    const isSub = localStorage.getItem('isSubAccount') === 'true';
    if (isSub) {
      return localStorage.getItem('parentAccount') || username;
    }
    return username;
  };
  const storageKey = STORAGE_KEY_PREFIX + getDataOwner();

  const [dataSource, setDataSource] = useState<SupplierEntry[]>([]);
  const [tableScrollY, setTableScrollY] = useState(360);
  const supplierTableHostRef = useRef<HTMLDivElement | null>(null);
  const [searchText, setSearchText] = useState('');
  // 分字段搜索（拆分原单一关键字框）：联系人/联系电话/银行账户/法人代表/省/市/区/供应商编号
  const [searchContact, setSearchContact] = useState('');
  const [searchPhone, setSearchPhone] = useState('');
  const [searchBank, setSearchBank] = useState('');
  const [searchLegal, setSearchLegal] = useState('');
  const [searchProvince, setSearchProvince] = useState('');
  const [searchCity, setSearchCity] = useState('');
  const [searchDistrict, setSearchDistrict] = useState('');
  const [searchSupplierNo, setSearchSupplierNo] = useState('');
  // 双态搜索：列表过滤只读「已应用态」，回车或「查询」按钮把草稿态同步为应用态，避免逐键实时过滤
  const emptyAppliedSearch = { name: '', contact: '', phone: '', bank: '', legal: '', province: '', city: '', district: '', no: '' };
  const [appliedSearch, setAppliedSearch] = useState(emptyAppliedSearch);
  const applySearch = useCallback(() => {
    setAppliedSearch({
      name: searchText.trim(), contact: searchContact.trim(), phone: searchPhone.trim(),
      bank: searchBank.trim(), legal: searchLegal.trim(), province: searchProvince.trim(),
      city: searchCity.trim(), district: searchDistrict.trim(), no: searchSupplierNo.trim(),
    });
  }, [searchText, searchContact, searchPhone, searchBank, searchLegal, searchProvince, searchCity, searchDistrict, searchSupplierNo]);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [detailVisible, setDetailVisible] = useState(false);
  const [detailSupplier, setDetailSupplier] = useState<SupplierEntry | null>(null);

  // 截止应付欠款查询：采购账单/付款台账按需加载（弹窗打开时才读）
  const [asOfOpen, setAsOfOpen] = useState(false);
  const asOfData = useMemo(() => {
    if (!asOfOpen) return { bills: [] as any[], pays: [] as any[] };
    const own = getDataOwner();
    let bills: any[] = []; let pays: any[] = [];
    try { const b = JSON.parse(localStorage.getItem(`purchaser_bills_${own}`) || '[]'); bills = Array.isArray(b) ? b : []; } catch { /* ignore */ }
    try { const p = JSON.parse(localStorage.getItem(`supplier_payments_${own}`) || '[]'); pays = Array.isArray(p) ? p : []; } catch { /* ignore */ }
    return { bills, pays };
  }, [asOfOpen]);

  // 新增供应商弹窗
  const [addModalVisible, setAddModalVisible] = useState(false);
  const [addForm] = Form.useForm();

  // 链接弹窗
  const [linkModalVisible, setLinkModalVisible] = useState(false);
  const [generatedLink, setGeneratedLink] = useState('');

  // 供应商邀约合作受理弹窗（邀约落地页写入待受理邀约后本页弹出）
  const [invitePayload, setInvitePayload] = useState<CooperationInvitePayload | null>(null);

  // 编辑供应商弹窗
  const [editModalVisible, setEditModalVisible] = useState(false);
  const [editForm] = Form.useForm();
  const [editingSupplier, setEditingSupplier] = useState<SupplierEntry | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const referenceRepairRanRef = useRef(false);

  // 终止合作确认弹窗
  const [terminateModalVisible, setTerminateModalVisible] = useState(false);
  const [terminateForm] = Form.useForm();
  const [terminatingSupplier, setTerminatingSupplier] = useState<SupplierEntry | null>(null);

  // 货品列表弹窗
  const [productListVisible, setProductListVisible] = useState(false);
  const [productListSupplier, setProductListSupplier] = useState<string>('');
  const [productListData, setProductListData] = useState<Record<string, any>[]>([]);

  // 货品列表弹窗 - 搜索状态（输入不触发，点击查询/回车才生效）
  const [plInputCode, setPlInputCode] = useState('');
  // 货品列表弹窗 - 勾选键（复制供应商货品用）
  const [plSelected, setPlSelected] = useState<React.Key[]>([]);
  // 采购、付款、授信、占用及明细统一由服务端统计接口计算返回。
  const [paySummaryRows, setPaySummaryRows] = useState<SupplierPayStats[]>([]);
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  // 付货款弹窗（付款金额 + 付款银行账户 + 付款截图）
  const [payModalVisible, setPayModalVisible] = useState(false);
  const [payTarget, setPayTarget] = useState<SupplierEntry | null>(null);
  const [payAmount, setPayAmount] = useState<number | null>(null);
  const [payBank, setPayBank] = useState<string>('');
  const [payShot, setPayShot] = useState<string>('');
  const [payDebit, setPayDebit] = useState<string>('应付账款');
  const [payCredit, setPayCredit] = useState<string>('银行存款');
  const payShotInputRef = useRef<HTMLInputElement | null>(null);
  // 申请付款弹窗（供应商货款 → 财务管理-付款申请）
  const [applyPayVisible, setApplyPayVisible] = useState(false);
  const [applyPayTarget, setApplyPayTarget] = useState<SupplierEntry | null>(null);
  const [applyPayAmount, setApplyPayAmount] = useState<number | null>(null);
  const [applyDebit, setApplyDebit] = useState<string>('应付账款');
  const [applyCredit, setApplyCredit] = useState<string>('银行存款');
  // 已付货款明细弹窗（付款台账）
  const [payDetailVisible, setPayDetailVisible] = useState(false);
  const [payDetailSupplier, setPayDetailSupplier] = useState<SupplierEntry | null>(null);
  const [revokePayTarget, setRevokePayTarget] = useState<any | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeSubmitting, setRevokeSubmitting] = useState(false);
  // 订单占用明细弹窗
  const [occVisible, setOccVisible] = useState(false);
  const [occSupplier, setOccSupplier] = useState<SupplierEntry | null>(null);
  const [plInputStyleCode, setPlInputStyleCode] = useState('');
  const [plInputBrand, setPlInputBrand] = useState('');
  const [plInputPriceMin, setPlInputPriceMin] = useState('');
  const [plInputPriceMax, setPlInputPriceMax] = useState('');
  const [plInputStatus, setPlInputStatus] = useState<string>('');
  // applied 状态（实际过滤用）
  const [plAppliedCode, setPlAppliedCode] = useState('');
  const [plAppliedStyleCode, setPlAppliedStyleCode] = useState('');
  const [plAppliedBrand, setPlAppliedBrand] = useState('');
  const [plAppliedPriceMin, setPlAppliedPriceMin] = useState('');
  const [plAppliedPriceMax, setPlAppliedPriceMax] = useState('');
  const [plAppliedStatus, setPlAppliedStatus] = useState<string>('');
  // 分页
  const [plPage, setPlPage] = useState(1);
  const [plPageSize, setPlPageSize] = useState(20);

  // 货品列表弹窗 - 查询
  const handlePlSearch = useCallback(() => {
    reloadAfterPull(() => reloadData()); // 查询时先本地重载再拉服务端，跨端新增数据立即可见
    setPlAppliedCode(plInputCode);
    setPlAppliedStyleCode(plInputStyleCode);
    setPlAppliedBrand(plInputBrand);
    setPlAppliedPriceMin(plInputPriceMin);
    setPlAppliedPriceMax(plInputPriceMax);
    setPlAppliedStatus(plInputStatus);
    setPlPage(1);
  }, [plInputCode, plInputStyleCode, plInputBrand, plInputPriceMin, plInputPriceMax, plInputStatus]);

  // 货品列表弹窗 - 重置
  const handlePlReset = useCallback(() => {
    setPlInputCode(''); setPlInputStyleCode(''); setPlInputBrand('');
    setPlInputPriceMin(''); setPlInputPriceMax(''); setPlInputStatus('');
    setPlAppliedCode(''); setPlAppliedStyleCode(''); setPlAppliedBrand('');
    setPlAppliedPriceMin(''); setPlAppliedPriceMax(''); setPlAppliedStatus('');
    setPlPage(1);
  }, []);

  // 货品列表弹窗 - 过滤后的数据
  const plFilteredData = useMemo(() => {
    let result = productListData;
    if (plAppliedCode) {
      const kw = plAppliedCode.toLowerCase();
      result = result.filter((r) => String(r.productCode || '').toLowerCase().includes(kw));
    }
    if (plAppliedStyleCode) {
      const kw = plAppliedStyleCode.toLowerCase();
      result = result.filter((r) => String(r.styleCode || '').toLowerCase().includes(kw));
    }
    if (plAppliedBrand) {
      const kw = plAppliedBrand.toLowerCase();
      result = result.filter((r) => String(r.brand || '').toLowerCase().includes(kw));
    }
    if (plAppliedPriceMin) {
      const min = Number(plAppliedPriceMin);
      if (!isNaN(min)) result = result.filter((r) => Number(r.suggestedPrice) >= min);
    }
    if (plAppliedPriceMax) {
      const max = Number(plAppliedPriceMax);
      if (!isNaN(max)) result = result.filter((r) => Number(r.suggestedPrice) <= max);
    }
    if (plAppliedStatus) {
      result = result.filter((r) => r.productStatus === plAppliedStatus);
    }
    return result;
  }, [productListData, plAppliedCode, plAppliedStyleCode, plAppliedBrand, plAppliedPriceMin, plAppliedPriceMax, plAppliedStatus]);

  // 显示字段控制
  const [fieldConfigVisible, setFieldConfigVisible] = useState(false);
  const ALL_FIELDS = [
    { key: 'supplierName', label: '供应商名称' },
    { key: 'supplierCode', label: '供应商编码' },
    { key: 'certStatus', label: '认证状态' },
    { key: 'supplierNo', label: '供应商编号' },
    { key: 'orderPrefix', label: '单号前缀' },
    { key: 'shortName', label: '简称' },
    { key: 'contactPerson', label: '联系人' },
    { key: 'contactPhone', label: '联系电话' },
    { key: 'email', label: '电子邮箱' },
    { key: 'accountName', label: '账户名称' },
    { key: 'bankName', label: '开户银行' },
    { key: 'branchName', label: '支行名称' },
    { key: 'bankAccountNo', label: '银行账户' },
    { key: 'legalPerson', label: '法人代表' },
    { key: 'wechatQr', label: '微信加好友二维码' },
    { key: 'province', label: '省' },
    { key: 'city', label: '市' },
    { key: 'district', label: '区' },
    { key: 'address', label: '详细地址' },
    { key: 'cooperationStatus', label: '合作状态' },
    { key: 'cooperationDate', label: '合作日期' },
    { key: 'creditLimit', label: '信用额度(元)' },
    { key: 'purchaseAmount', label: '采购金额(元)' },
    { key: 'paidAmount', label: '已付货款(元)' },
    { key: 'dueAmount', label: '应付欠款(元)' },
    { key: 'remainingCredit', label: '剩余额度(元)' },
    { key: 'orderOccupation', label: '订单占用' },
    { key: 'productList', label: '货品列表' },
    { key: 'remark', label: '备注' },
  ];
  const [fieldOrder, setFieldOrder] = useState<string[]>(() => {
    let base: string[] | null = null;
    try {
      const saved = localStorage.getItem(`supplierFieldOrder_${getDataOwner()}`);
      if (saved) {
        const arr = JSON.parse(saved);
        if (Array.isArray(arr) && arr.length > 0) base = arr;
      }
    } catch { /* ignore */ }
    const order = base || ALL_FIELDS.map(f => f.key);
    // 旧保存配置缺少新增金额字段：追加到末尾并默认显示
    ALL_FIELDS.forEach(f => { if (!order.includes(f.key)) order.push(f.key); });
    return order;
  });
  const [fieldVisibility, setFieldVisibility] = useState<Record<string, boolean>>(() => {
    const def: Record<string, boolean> = {};
    ALL_FIELDS.forEach(f => { def[f.key] = true; });
    try {
      const saved = localStorage.getItem(`supplierFieldVisibility_${getDataOwner()}`);
      if (saved) return { ...def, ...JSON.parse(saved) };
    } catch { /* ignore */ }
    return def;
  });
  const saveFieldConfig = (order: string[] = fieldOrder, vis: Record<string, boolean> = fieldVisibility) => {
    localStorage.setItem(`supplierFieldOrder_${getDataOwner()}`, JSON.stringify(order));
    localStorage.setItem(`supplierFieldVisibility_${getDataOwner()}`, JSON.stringify(vis));
  };

  // 从 registeredUsers 获取供应商注册信息（联系人/电话/邮箱/法人/地址等）
  // 按公司编号优先定位，名称仅在唯一命中时兜底：同名多账号时返回空对象（宁可不回填，
  // 也不能把另一家账号的联系人/银行账户写到本方供应商卡片上）
  const resolveSupplierProfile = (supplierNo: string, companyName: string): Partial<SupplierEntry> => {
    try {
      const u = findUserByNoOrUniqueName(supplierNo, companyName);
      if (!u) return {};
      const result: Partial<SupplierEntry> = {};
      if (u.contactPerson) result.contactPerson = u.contactPerson;
      if (u.phone) result.contactPhone = u.phone;
      if (u.email) result.email = u.email;
      if (u.legalPerson) result.legalPerson = u.legalPerson;
      if (u.province) result.province = u.province;
      if (u.city) result.city = u.city;
      if (u.district) result.district = u.district;
      // 详细地址：优先用 addressDetail，其次用 businessAddress
      const addr = u.addressDetail || u.businessAddress || '';
      if (addr) result.address = addr;
      if (u.accountName) result.accountName = u.accountName;
      if (u.bankName) result.bankName = u.bankName;
      if (u.branchName) result.branchName = u.branchName;
      if (u.bankAccountNo) result.bankAccountNo = u.bankAccountNo;
      return result;
    } catch { /* ignore */ }
    return {};
  };

  // 解除后若已重新建立合作（存在比终止申请更新的合作申请），历史终止申请不得再把状态回滚为 terminated
  const hasNewerCooperationApp = (apps: any[], s: SupplierEntry, termApp: any): boolean => {
    const tTs = Date.parse(String(termApp.approveDate || termApp.applyDate || '').replace(/-/g, '/')) || 0;
    return apps.some((c: any) =>
      (c.type || 'cooperation') === 'cooperation' && !c.superseded &&
      (c.status === 'approved' || c.status === 'pending') &&
      c.purchaserUsername === username &&
      (appMatchesSupplier(c, s)) &&
      ((Date.parse(String(c.approveDate || c.applyDate || '').replace(/-/g, '/')) || 0) > tTs));
  };

  // 申请记录 ↔ 本方供应商条目 的同一性判定：公司编号优先，条目 id 次之，名称全等仅作无凭证历史数据兜底
  // （同一公司名下多个供应商条目、或对方同名公司多账号时，只按名称匹配会认错申请）
  const appMatchesSupplier = (app: any, s: SupplierEntry): boolean => appMatchesSupplierEntry(app, s);

  // 加载并同步数据
  const reloadData = useCallback(() => {
    try {
      ensureCredsMigrated();
      const dataOwner = storageKey.slice(STORAGE_KEY_PREFIX.length);
      // 同源去重兜底：历史多写点+同步并集合并可能留下同供应商多 id 条目，加载时先合并
      dedupePurchaserSuppliers(dataOwner);
      // 自愈剪枝：自引用行与三无行（渲染即空白供应商行）先清掉，回写经钩子同步到服务端真表
      pruneInvalidCooperationRows(dataOwner);
      const data: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
      let hasChange = false;
      const updated = data.map((s) => {
        // 1. 同步合作审批状态（排除已作废的申请）
        if (s.cooperationStatus === 'pending') {
          const approvedApp = apps.find(
            (app) => {
              if (app.purchaserUsername !== username || app.type !== 'cooperation' || app.status !== 'approved' || app.superseded) return false;
              if (app.purchaserSupplierEntryId && app.purchaserSupplierEntryId === s.id) return true;
              return appMatchesSupplier(app, s);
            }
          );
          if (approvedApp) {
            hasChange = true;
            const profile = resolveSupplierProfile(
              String(approvedApp.targetSupplierNo || '').trim() || String((s as any).supplierNo || '').trim(),
              approvedApp.targetSupplierName || s.supplierName
            );
            return {
              ...s,
              ...profile,
              cooperationStatus: 'approved' as const,
              cooperationDate: approvedApp.applyDate?.split(' ')[0] || dayjs().format('YYYY-MM-DD'),
              supplierName: approvedApp.targetSupplierName || s.supplierName,
              statusTs: Date.now(),
              terminateAt: undefined,
              terminateBy: undefined,
            };
          }
        }
        // 1.5 自愈：已解除合作但存在比终止申请更新的已批准合作申请（如邀约链接受理后被历史终止申请回滚的残留）→ 恢复已合作
        if (s.cooperationStatus === 'terminated') {
          const termApp2 = apps.find((app: any) =>
            app.purchaserUsername === username &&
            (appMatchesSupplier(app, s)) &&
            app.type === 'terminate' && app.status === 'approved' && !app.superseded);
          const coopApp2 = apps.find((app: any) =>
            app.purchaserUsername === username &&
            (appMatchesSupplier(app, s)) &&
            (app.type || 'cooperation') === 'cooperation' && app.status === 'approved' && !app.superseded);
          const tTs2 = termApp2 ? (Date.parse(String(termApp2.approveDate || termApp2.applyDate || '').replace(/-/g, '/')) || 0) : 0;
          const cTs2 = coopApp2 ? (Date.parse(String(coopApp2.approveDate || coopApp2.applyDate || '').replace(/-/g, '/')) || 0) : 0;
          if (coopApp2 && cTs2 > tTs2) {
            hasChange = true;
            return { ...s, cooperationStatus: 'approved' as const, cooperationDate: (coopApp2.approveDate || coopApp2.applyDate || '').split(' ')[0] || s.cooperationDate, statusTs: Date.now(), terminateAt: undefined, terminateBy: undefined };
          }
        }
        // 2. 同步终止合作确认状态（采购商发起 → 供应商已同意，排除已作废的申请）
        if (s.cooperationStatus === 'terminating') {
          const terminateApp = apps.find(
            (app) =>
              app.purchaserUsername === username &&
              (appMatchesSupplier(app, s)) &&
              app.type === 'terminate' &&
              app.status === 'approved' &&
              !app.superseded
          );
          if (terminateApp && !hasNewerCooperationApp(apps, s, terminateApp)) {
            hasChange = true;
            return { ...s, cooperationStatus: 'terminated' as const, terminateApplyDate: undefined, statusTs: Date.now() };
          }
        }
        // 2.5 同步供应商发起的终止合作申请：已合作 → 终止待确认（与合作申请页口径一致，双向显示解除申请中）
        if (s.cooperationStatus === 'approved') {
          const supPendingTerm = apps.find((app: any) =>
            app.purchaserUsername === username &&
            (appMatchesSupplier(app, s)) &&
            app.type === 'terminate' && app.supplierInitiated === true && app.status === 'pending' && !app.superseded);
          if (supPendingTerm) {
            hasChange = true;
            return { ...s, cooperationStatus: 'terminating' as const, terminateApplyDate: supPendingTerm.applyDate, statusTs: Date.now() };
          }
        }
        // 3. 检测供应商发起的解除合作申请（排除已作废的申请）
        if (s.cooperationStatus === 'approved') {
          // 建立合作后自动获取供应商单号前缀
          if (!s.orderPrefix) {
            const p = resolveSupplierPrefix(s);
            if (p) { hasChange = true; return { ...s, orderPrefix: p }; }
          }
          // 建立合作后自动同步供应商最新注册信息（联系人/电话/地址等）
          const profile = resolveSupplierProfile(String((s as any).supplierNo || '').trim(), s.supplierName);
          const needSync = Object.keys(profile).some(k => {
            const key = k as keyof SupplierEntry;
            return profile[key] && !s[key];
          });
          if (needSync) {
            hasChange = true;
            // 只填充空白字段，不覆盖采购商手动编辑的内容
            const merged: Partial<SupplierEntry> = {};
            Object.keys(profile).forEach(k => {
              const key = k as keyof SupplierEntry;
              if (profile[key] && !s[key]) (merged as any)[key] = profile[key];
            });
            return { ...s, ...merged };
          }
          const supplierTerminateApp = apps.find(
            (app) =>
              app.purchaserUsername === username &&
              (appMatchesSupplier(app, s)) &&
              app.type === 'terminate' &&
              app.supplierInitiated === true &&
              app.status === 'approved' &&
              !app.superseded
          );
          if (supplierTerminateApp && !hasNewerCooperationApp(apps, s, supplierTerminateApp)) {
            hasChange = true;
            return { ...s, cooperationStatus: 'terminated' as const, statusTs: Date.now() };
          }
        }
        return s;
      });
      // 供应商编码存量回填（幂等）：旧条目无编码 → 自动发一个全系统不重复的编码，
      // 否则历史供应商在账单/付款归属上仍只能按名称匹配，同名供应商依旧互串
      const coded = ensureEntityCodes(updated, {
        kind: 'supplier',
        owner: getDataOwner(),
        prefix: SUPPLIER_CODE_PREFIX,
        codeOf: (s) => String(s?.supplierCode || ''),
        setCode: (s, code) => ({ ...s, supplierCode: code }),
        nameOf: (s) => String(s?.supplierName || ''),
      });
      if (coded.changed) hasChange = true;
      setDataSource(coded.list);
      if (hasChange) {
        localStorage.setItem(storageKey, JSON.stringify(coded.list));
      }
    } catch { /* ignore */ }
  }, [storageKey, username]);

  // 首次加载 & 跨标签页/切换回页面自动同步
  useEffect(() => {
    void hydrateCooperation(true).finally(reloadData);
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === storageKey || e.key === COOPERATION_APPLICATIONS_KEY || e.key === 'cooperation_tokens' || e.key === 'registeredUsers') {
        reloadData();
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void hydrateCooperation(true).finally(reloadData);
    };
    const handleCoopChange = () => reloadData();
    window.addEventListener('storage', handleStorageChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('cooperation-applications-changed', handleCoopChange);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('cooperation-applications-changed', handleCoopChange);
    };
  }, [reloadData]);
  useEffect(
    () => subscribeRemoteDataset(
      ['purchaser_suppliers_', 'boundPurchasers_', 'cooperation_applications'],
      () => { void hydrateCooperation(true).finally(reloadData); },
    ),
    [reloadData],
  );

  // 一次性自愈：历史上按编码关联但名称快照仍为旧名的账单/付款，加载后按当前编码补正。
  useEffect(() => {
    if (referenceRepairRanRef.current) return;
    referenceRepairRanRef.current = true;
    const owner = storageKey.slice(STORAGE_KEY_PREFIX.length);
    const timer = window.setTimeout(() => {
      void repairSupplierReferenceSnapshots(owner).then((result) => {
        if (result.billsUpdated || result.paymentsUpdated || result.paymentRequestsUpdated) {
          window.dispatchEvent(new Event('sync-data-updated'));
          reloadData();
        }
      }).catch(() => undefined);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [storageKey, reloadData]);

  // 挂载时受理待处理的合作邀约：弹窗显示邀约公司信息（同意/拒绝）
  useEffect(() => {
    const p = takePendingInvite();
    if (!p) return;
    try {
      const list: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const sup = resolveUserByCompanyNo(p.no);
      // 已合作判定只认凭证（编号/账号）：同名另一家公司的卡片不得被当成「已与该供应商合作」而拦掉邀约
      const done = !!sup && list.some((s: any) => (String(s.supplierNo || '') === String(p.no) || (s.supplierUsername && s.supplierUsername === sup.username)) && s.cooperationStatus === 'approved');
      if (done) { message.info('与该供应商已建立合作，无需重复处理邀约'); return; }
    } catch { /* ignore */ }
    setInvitePayload(p);
  }, []);

  // ========== 同意供应商邀约：立即建立合作 ==========
  const handleAcceptInvite = () => {
    if (!invitePayload) return;
    const code = (invitePayload as any).code as string | undefined;
    if (code) {
      const rec = findInviteRecord(code);
      if (rec?.usedAt) { message.error('该邀约链接已失效（一次性链接已被使用），请联系供应商重新生成'); setInvitePayload(null); return; }
    }
    // 已合作检测：命中已有 approved 条目时先弹窗提示（重复同意仅刷新合作时间，不新建关系）
    const supInfo = resolveUserByCompanyNo(invitePayload.no);
    let alreadyApproved = false;
    try {
      const list: any[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      alreadyApproved = !!supInfo && list.some((s: any) => (String(s.supplierNo || '') === String(invitePayload.no) || (s.supplierUsername && s.supplierUsername === supInfo.username)) && s.cooperationStatus === 'approved');
    } catch { /* ignore */ }
    const doAccept = () => {
    const res = acceptCooperationInvite(invitePayload, getDataOwner());
    if (!res.ok) { message.error(res.msg); return; }
    // 一次性邀约码：同意即消耗、链接立即失效；并把客户行标识回写供应商侧绑定采购商卡片（供其客户列表升级对应客户行）
    if (code) {
      let myCompany = getDataOwner();
      try { const us = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); myCompany = us.find((u: any) => u.username === getDataOwner())?.companyName || myCompany; } catch { /* ignore */ }
      markInviteUsed(code, getDataOwner(), myCompany, 'approved');
      try {
        const sup = resolveUserByCompanyNo(invitePayload.no);
        const cid = (invitePayload as any).customerId;
        const cname = (invitePayload as any).customerName;
        if (sup && cid) {
          const bKey = 'boundPurchasers_' + sup.username;
          const bound: any[] = JSON.parse(localStorage.getItem(bKey) || '[]');
          const next = bound.map((bp: any) => (bp.purchaserUsername === getDataOwner() ? { ...bp, customerId: cid, customerName: cname || '' } : bp));
          localStorage.setItem(bKey, JSON.stringify(next));
        }
      } catch { /* ignore */ }
    }
    setInvitePayload(null);
    reloadData();
    message.success(alreadyApproved ? `与「${supInfo?.companyName || invitePayload.no}」已是合作关系，本次同意仅刷新合作时间，未新建关系` : res.msg);
    };
    if (alreadyApproved) {
      Modal.confirm({
        title: '已建立合作关系',
        content: `检测到您与「${supInfo?.companyName || invitePayload.no}」已建立合作关系，重复同意不会新建关系，仅刷新合作时间。是否继续？`,
        okText: '继续',
        cancelText: '取消',
        centered: true,
        onOk: doAccept,
      });
      return;
    }
    doAccept();
  };

  // ========== 拒绝供应商邀约 ==========
  const handleRejectInvite = () => {
    if (!invitePayload) return;
    const code = (invitePayload as any).code as string | undefined;
    if (code) {
      const rec = findInviteRecord(code);
      if (rec?.usedAt) { message.error('该邀约链接已失效（一次性链接已被使用）'); setInvitePayload(null); return; }
    }
    const res = rejectCooperationInvite(invitePayload, getDataOwner());
    // 一次性邀约码：拒绝同样消耗链接
    if (code) {
      let myCompany = getDataOwner();
      try { const us = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); myCompany = us.find((u: any) => u.username === getDataOwner())?.companyName || myCompany; } catch { /* ignore */ }
      markInviteUsed(code, getDataOwner(), myCompany, 'rejected');
    }
    setInvitePayload(null);
    message.warning(res.msg);
  };

  // 邀约公司信息（按公司编号解析注册账号）
  const inviteSupplier = useMemo(() => (invitePayload ? resolveUserByCompanyNo(invitePayload.no) : null), [invitePayload]);

  // ========== 采购金额/已付货款/应付欠款：服务端统一统计 ==========
  const paySummarySeqRef = useRef(0);
  const reloadPaySummary = useCallback(async (): Promise<SupplierPaySummaryResponse | null> => {
    const seq = ++paySummarySeqRef.current;
    try {
      const data = await fetchAnalyticsSummary<SupplierPaySummaryResponse>('supplier-pay');
      if (seq === paySummarySeqRef.current) setPaySummaryRows(Array.isArray(data.summary) ? data.summary : []);
      return data;
    } catch (error: any) {
      // 网络失败保留上一份服务端结果，不能用本地缓存或 0 替代。
      console.warn('[supplier-pay] 服务端统计加载失败:', error?.message || error);
      return null;
    }
  }, []);
  const resolvePayStats = useCallback((entry: SupplierEntry | null | undefined, rows: SupplierPayStats[]): SupplierPayStats | undefined => {
    if (!entry) return undefined;
    const idx = buildCredIndex();
    const code = String(entry.supplierCode || '').trim();
    const identity = idx.identity({
      username: entry.supplierUsername,
      no: entry.supplierNo,
      name: entry.supplierName,
    });
    // 编码优先：未建立合作的同名供应商在双方都只能解析出 n:名称 身份，
    // 按身份/名称匹配会把两家的金额归到同一条；编码全系统唯一，对上就是同一家
    return (code ? rows.find(row => row.supplierCode === code || row.supplierCodes?.includes(code)) : undefined)
      || rows.find(row => !!identity && row.identity === identity)
      || rows.find(row => !!entry.id && (row.supplierId === entry.id || row.supplierIds?.includes(entry.id)))
      || rows.find(row => !!entry.supplierUsername && (
        row.supplierUsername === entry.supplierUsername
        || row.supplierUsernames?.includes(String(entry.supplierUsername))
      ))
      || rows.find(row => !!entry.supplierNo && (
        row.supplierNo === entry.supplierNo
        || row.supplierNos?.includes(String(entry.supplierNo))
      ));
  }, []);
  const supplierPayStatsOf = useCallback(
    (entry: SupplierEntry | null | undefined) => resolvePayStats(entry, paySummaryRows),
    [paySummaryRows, resolvePayStats],
  );
  const reloadBankAccounts = useCallback(() => {
    const owner = getDataOwner();
    setBankAccounts(readLocalBankAccounts(owner));
    void loadBankAccountsAsync(owner).then(list => {
      if (Array.isArray(list)) setBankAccounts(list);
    }).catch(() => { /* 保留本地候选 */ });
  }, []);
  // 供应商认证状态批量查询（按 supplierUsername 查）
  const [supCertMap, setSupCertMap] = useState<Record<string, CertInfo>>({});
  useEffect(() => {
    let alive = true;
    const usernames = dataSource
      .map(s => String(s.supplierUsername || '').trim())
      .filter(Boolean);
    if (!usernames.length) { setSupCertMap({}); return; }
    fetchCertBatch(usernames).then(m => { if (alive) setSupCertMap(m); });
    return () => { alive = false; };
  }, [dataSource]);
  useEffect(() => {
    void reloadPaySummary();
    reloadBankAccounts();
    const handlePayStorage = (e: StorageEvent) => {
      const k = e.key || '';
      if (k.includes('supplier_pay_summary_') || k.includes('supplier_payments_') || k.includes('purchaser_bills_')) void reloadPaySummary();
      if (k.includes('pageData_finance_bank-account_')) reloadBankAccounts();
    };
    const handlePayVisibility = () => { if (document.visibilityState === 'visible') void reloadPaySummary(); };
    const handleServerStatsRefresh = () => { void reloadPaySummary(); };
    const timer = window.setInterval(() => { void reloadPaySummary(); }, 30_000);
    window.addEventListener('storage', handlePayStorage);
    window.addEventListener('sync-data-updated', handleServerStatsRefresh);
    window.addEventListener('customer-hydrated', handleServerStatsRefresh);
    window.addEventListener('cooperation-applications-changed', handleServerStatsRefresh);
    document.addEventListener('visibilitychange', handlePayVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('storage', handlePayStorage);
      window.removeEventListener('sync-data-updated', handleServerStatsRefresh);
      window.removeEventListener('customer-hydrated', handleServerStatsRefresh);
      window.removeEventListener('cooperation-applications-changed', handleServerStatsRefresh);
      document.removeEventListener('visibilitychange', handlePayVisibility);
    };
  }, [reloadPaySummary, reloadBankAccounts]);

  // 付货款截图：点击选文件 / 弹窗内粘贴
  const handlePayShotFile = (file: File) => {
    if (!file.type.startsWith('image/')) { message.error('请选择图片文件'); return; }
    if (file.size > 2 * 1024 * 1024) { message.error('图片不能超过 2MB'); return; }
    compressImageFile(file).then(dataUrl => setPayShot(dataUrl)).catch(() => message.error('图片处理失败'));
  };
  useEffect(() => {
    if (!payModalVisible) return;
    const onPaste = (e: Event) => {
      const cd = (e as any).clipboardData as DataTransfer | undefined;
      const arr = Array.from(cd?.items || []);
      for (const it of arr) if (it.type.startsWith('image/')) { const b = it.getAsFile(); if (b) { handlePayShotFile(b); break; } }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [payModalVisible]);

  // 付货款保存：原子写入（台账追加 + 快照增量 + 银行账户出账明细，异常整体回滚）
  const handlePaySubmit = async () => {
    if (!payTarget) return;
    if (payAmount === null || !(payAmount > 0)) { message.warning('请输入大于 0 的付款金额'); return; }
    if (!payBank) { message.warning('请选择付款银行账户'); return; }
    // 下拉 value 存账户 key（同户名多账户时按户名反查会 find-first 落到另一个账户）
    const payAcc = bankAccounts.find((b: any) => String(b.key || '') === payBank);
    const payBankName = String(payAcc?.name || payAcc?.shortName || '');
    if (!payAcc) { message.error('未找到付款银行账户'); return; }
    const payStamp = Date.now();
    const inboxPaymentKey = `direct-${payTarget.id || payTarget.supplierName}-${payStamp}`;
    const autoEntrySourceKey = `sup-goods-pay-${payTarget.supplierName}-${payStamp}`;
    let operator = username;
    try {
      const u = (JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[]).find(x => x.username === username);
      if (u?.displayName || u?.contactPerson || u?.name) operator = u.displayName || u.contactPerson || u.name;
    } catch { /* ignore */ }
    const res = await recordSupplierPayment({
      owner: getDataOwner(), supplierName: payTarget.supplierName, amountYuan: payAmount,
      // 供应商凭证随台账留存：同名独立账号存在时只存名称会在服务端归不进目录主体
      supplierUsername: payTarget.supplierUsername || '', supplierNo: payTarget.supplierNo || '',
      // 供应商编码随台账留存：未建立合作（无平台凭证）的同名供应商靠编码区分归属
      supplierCode: payTarget.supplierCode || '',
      bankAccount: payBankName, bankAccountKey: payBank, screenshot: payShot, operator,
      receiptInboxPaymentKey: inboxPaymentKey,
      autoEntrySourceKey,
      debitSubject: payDebit || '应付账款',
      creditSubject: payCredit || '银行存款',
    });
    if (!res.ok) { message.error(res.msg || '付款写入失败'); return; }
    // 付款成功：同步投递到供应商「客户基础信息-客户列表-新增收款」待登记（与收/付申请支付链路同一口径）
    const shotRaw = payShot;
    const paidTarget = payTarget;
    const paidAmount = payAmount;
    const paidBank = payBankName;
    void (async () => {
      let shot = shotRaw;
      try { if (shot) shot = await recompressDataUrl(shot, 1400, 0.78, 300000); } catch { /* 压缩失败用原图兜底 */ }
      await pushPaidToSupplier({
        purchaserOwner: getDataOwner(),
        supplierName: paidTarget.supplierName,
        supplierUsername: paidTarget.supplierUsername,
        paymentKey: inboxPaymentKey,
        requestNo: '',
        amount: paidAmount,
        paidAt: new Date().toLocaleString('zh-CN'),
        payAccount: paidBank,
        screenshot: shot,
      });
    })().catch(() => { /* 待登记投递失败不影响本方付款/记账结果 */ });
    // 会计账薄版本：自动生成借贷两条会计分录（摘要含供应商名称）
    if (isAccountingMode(getDataOwner())) {
      writeAutoEntries(getDataOwner(), {
        sourceKey: autoEntrySourceKey,
        debitSubject: payDebit || '应付账款',
        creditSubject: payCredit || '银行存款',
        amount: payAmount,
        summary: `支付${payTarget.supplierName}货款（应付账款）`,
        date: dayjs().format('YYYY-MM-DD'),
      });
    }
    setPayModalVisible(false);
    window.setTimeout(() => { void reloadPaySummary(); }, 800);
    message.success(`已向供应商「${payTarget.supplierName}」付款 ¥${Number(payAmount).toFixed(2)}，已写入银行账户明细与已付货款明细`);
  };

  // 管理员撤销已付货款：二次确认后联动作废银行流水、记账、台账与付款申请。
  const handleRevokePayment = async () => {
    if (!revokePayTarget) return;
    if (!isAdmin) { message.warning('请联系管理员撤销'); return; }
    if (revokeSubmitting) return;
    const owner = getDataOwner();
    setRevokeSubmitting(true);
    try {
      const result = await revokeSupplierPayment({
        owner,
        paymentKey: String(revokePayTarget.key || ''),
        reason: revokeReason.trim(),
        operator: getCurrentUserDisplayName(),
      });
      if (!result.ok) {
        message.error(result.msg || '撤销支付失败，请稍后重试');
        return;
      }
      message.success('支付已撤销，银行流水、日常记账、会计分录、付款台账已回退，原付款申请已移入「已撤销」');
      setRevokePayTarget(null);
      setRevokeReason('');
      await reloadPaySummary();
      try {
        window.dispatchEvent(new Event('sync-data-updated'));
        window.dispatchEvent(new CustomEvent('payment-requests-updated', {
          detail: { owner, key: `payment_requests_${owner}` },
        }));
      } catch { /* ignore */ }
    } catch (err: any) {
      message.error(err?.message || '撤销支付失败，请稍后重试');
    } finally {
      setRevokeSubmitting(false);
    }
  };

  // ========== 申请付款（供应商货款 → 财务管理-付款申请） ==========
  const handleApplyPaySubmit = () => {
    if (!applyPayTarget) return;
    if (applyPayAmount === null || !(applyPayAmount > 0)) { message.warning('请输入大于 0 的请求付款金额'); return; }
    if (!applyPayTarget.accountName || !applyPayTarget.bankAccountNo) { message.warning('供应商银行账户信息不完整，请先在编辑中补充'); return; }
    const owner = getDataOwner();
    const storeKey = `payment_requests_${owner}`;
    let list: any[] = [];
    try { list = JSON.parse(localStorage.getItem(storeKey) || '[]'); } catch { list = []; }
    const prefix = `FK${dayjs().format('YYYYMMDD')}`;
    const seqs = list.filter((r: any) => (r.requestNo || '').startsWith(prefix)).map((r: any) => parseInt(String(r.requestNo).slice(-3), 10) || 0);
    let applicantName = username;
    try {
      const u = (JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[]).find(x => x.username === username);
      if (u?.displayName || u?.contactPerson || u?.name) applicantName = u.displayName || u.contactPerson || u.name;
    } catch { /* ignore */ }
    const rec = {
      key: `payreq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      requestNo: `${prefix}${String((seqs.length ? Math.max(...seqs) : 0) + 1).padStart(3, '0')}`,
      amount: Number(applyPayAmount),
      category: '应付账款-采购支出',
      description: `供应商货款-${applyPayTarget.supplierName}`,
      recvType: 'bank',
      recvAccountName: applyPayTarget.accountName,
      recvBankName: applyPayTarget.bankName || '',
      recvBranchName: applyPayTarget.branchName || '',
      recvBankAccount: applyPayTarget.bankAccountNo || '',
      source: 'supplier',
      supplierName: applyPayTarget.supplierName,
      // 供应商账号/编号随单落库：支付成功后据此写台账凭证与投递待登记（公司名重名/改名也能对上）
      supplierUsername: applyPayTarget.supplierUsername || '',
      supplierNo: applyPayTarget.supplierNo || '',
      // 供应商编码随单落库：未建立合作的同名供应商靠编码区分，支付后写入台账同一编码
      supplierCode: applyPayTarget.supplierCode || '',
      debitSubject: applyDebit || '应付账款',
      creditSubject: applyCredit || '银行存款',
      status: 'pending_review',
      applicant: username,
      applicantName,
      applyDate: dayjs().format('YYYY-MM-DD'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    localStorage.setItem(storeKey, JSON.stringify([rec, ...list]));
    setApplyPayVisible(false); setApplyPayTarget(null); setApplyPayAmount(null);
    message.success('付款申请已提交至「财务管理-收/付申请」，等待财务审核');
  };

  // 复制供应商货品：勾选的供应商成品写入本租户产品列表；供应商基础售价 → 本租户成本价；商品编码重复则跳过
  const handleCopySupplierProducts = async () => {
    const selSet = new Set(plSelected.map(String));
    const selected = productListData.filter(p => selSet.has(String(p.key || p.productCode)));
    if (!selected.length) { message.warning('请先勾选要复制的供应商货品'); return; }
    const owner = getDataOwner();
    const mine = await loadProductListLatest(owner);
    const existCodes = new Set(mine.map(p => String(p.productCode || '').trim()).filter(Boolean));
    let added = 0; let skipped = 0;
    const now = new Date().toISOString();
    const creator = getCurrentUserDisplayName();
    const additions: Record<string, any>[] = [];
    selected.forEach(p => {
      const code = String(p.productCode || '').trim();
      if (!code || existCodes.has(code)) { skipped += 1; return; }
      existCodes.add(code);
      additions.push({
        key: `pd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${added}`,
        productCode: code,
        styleCode: p.styleCode || '',
        shortName: p.shortName || '',
        productType: '成品',
        color: p.color || '',
        spec: p.spec || '',
        brand: p.brand || '',
        // 供应商基础售价写入本租户成本价
        costPrice: Number(p.suggestedPrice) || 0,
        suggestedPrice: 0,
        productStatus: p.productStatus || '在售',
        image: p.image || '',
        supplierName: productListSupplier,
        creator,
        createdAt: now,
      });
      added += 1;
    });
    if (!additions.length) { message.warning(`勾选的 ${skipped} 条货品在本商品列表中已存在（商品编码重复），未复制`); return; }
    writeProductList(owner, [...additions, ...mine]);
    setPlSelected([]);
    message.success(`已复制 ${added} 条供应商货品到本商品列表（基础售价已写入成本价）${skipped ? `，跳过重复编码 ${skipped} 条` : ''}`);
  };

  // 显示所有供应商（含待合作）
  const supplierList = useMemo(() => {
    return dataSource.filter(
      (s) => ['approved', 'pending', 'terminating', 'terminated'].includes(s.cooperationStatus)
    );
  }, [dataSource]);

  // 我司主体凭证（账号 > 公司编号 > 注册全称）：子账号登录时数据归属主账号，身份键必须取主账号
  // （取代旧的 myCompanyName 全局变量：只按注册全称全等匹配，无法处理对方档案名与我司注册名不一致）
  const myParty = useMemo(() => {
    const owner = getDataOwner();
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { users = []; }
    const me = users.find((u: any) => u.username === owner) || users.find((u: any) => u.username === username);
    const name = String(me?.companyName || username || '');
    const no = String(me?.companyNo || me?.companyShortName || '');
    const idx = buildCredIndex();
    return { name, no, id: idx.identity({ username: owner, no, name }) || idx.identity({ username, no, name }) };
  }, [username]);

  // 我司主体判定器：凭证（账号/公司编号）优先，名称全等与改名链兜底。
  // 供应商侧客户档案名常与采购商注册全称不一致（手工建档敲错、对方改名后档案未刷新），
  // 只按名称全等匹配会静默取不到额度而显示 0，故一律先比身份键
  // loose=true 时再放开「名称互为前缀」的宽松判定：供应商手工建档的我司档案既无账号也无编号、
  // 名称又与注册全称有出入时，这是唯一能把额度认回来的通道；
  // 限制短名≥8字且尾差≤6字，避免把不同主体误认成我司
  const makeMyPartyMatcher = useCallback(() => {
    const idx = buildCredIndex();
    const mine = myParty.id;
    const myName = String(myParty.name || '').trim();
    const looseName = (nm: string): boolean => {
      if (!myName || !nm || nm === myName) return false;
      const [short, long] = nm.length <= myName.length ? [nm, myName] : [myName, nm];
      return short.length >= 8 && long.startsWith(short) && long.length - short.length <= 6;
    };
    return (p: { username?: any; no?: any; name?: any }, loose = false): boolean => {
      const rid = idx.identity({ username: p?.username, no: p?.no, name: p?.name });
      if (mine && rid === mine) return true;
      const nm = String(p?.name || '').trim();
      if (!nm) return false;
      if (myName && nm === myName) return true;
      if (mine && idx.identityOfName(nm) === mine) return true;
      return loose && looseName(nm);
    };
  }, [myParty]);

  // 解析供应商账号 owner：优先条目自带账号 → 其次在同名候选账号中按业务关系消歧 → 名称唯一主体兜底
  // 消歧信号（公司名可能重名，必须用账号/业务数据定位；名称一律走主体身份键，允许对方档案名与注册名不一致）：
  //   ① credit_adjustments_<账号> 含我司的调整记录（已跨浏览器同步，最可靠）
  //   ② boundPurchasers_<账号> 绑定了我司（同浏览器）
  //   ③ customers_<账号> 含我司档案（同浏览器）
  const resolveSupplierOwner = useCallback((supplierName: string, entry?: any): string => {
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { users = []; }
    if (entry?.supplierUsername && users.some((u: any) => u.username === entry.supplierUsername)) return entry.supplierUsername;
    const cands = users.filter((u: any) => (u.companyName || '') === supplierName);
    const same = makeMyPartyMatcher();
    for (const c of cands) {
      try {
        const adjs: any[] = JSON.parse(localStorage.getItem('credit_adjustments_' + c.username) || '[]');
        if (Array.isArray(adjs) && adjs.some((r: any) => same({ name: r.customerName }, true))) return c.username;
      } catch { /* ignore */ }
      try {
        const bps: any[] = JSON.parse(localStorage.getItem('boundPurchasers_' + c.username) || '[]');
        if (Array.isArray(bps) && bps.some((b: any) => same({ username: b.purchaserUsername, no: b.purchaserNo, name: b.purchaserName }, true))) return c.username;
      } catch { /* ignore */ }
      try {
        const custs: any[] = JSON.parse(localStorage.getItem('customers_' + c.username) || '[]');
        if (Array.isArray(custs) && custs.some((cc: any) => same({ name: cc.name }, true))) return c.username;
      } catch { /* ignore */ }
    }
    // 业务信号全落空时只放行「全库唯一主体」：两家独立公司同名时返回空，
    // 绝不 find-first 拿另一家公司的额度/客户档案顶上（宁缺毋滥）
    const idx = buildCredIndex();
    const uniq = idx.credOfName(supplierName);
    if (uniq) return String(uniq.username);
    const sid = idx.identityOfName(supplierName);
    return sid.startsWith('u:') ? sid.slice(2) : '';
  }, [username, makeMyPartyMatcher]);

  // 供应商发布的有效信用额度（published_credit_<供应商账号>，跨浏览器从服务端拉取）
  const [publishedCredit, setPublishedCredit] = useState<Record<string, number>>({});
  const creditRefreshInFlightRef = useRef(false);
  const creditRefreshPendingRef = useRef(false);
  // 服务器是该值的唯一权威源：列表数据变化、同步事件、页面重新可见、以及 30s 心跳都要重拉。
  // 此前只在 dataSource 变化时拉一次，页面保活不卸载时供应商增/减额度后本端永远显示旧值，
  // 表现为“服务器上有新额度、界面不更新”
  const refreshPublishedCredit = useCallback(() => {
    const apiBase = API_BASE;
    const owners = dataSource.map((s) => ({ id: s.id, name: s.supplierName, entry: s }));
    if (!owners.length) { setPublishedCredit({}); return; }
    if (creditRefreshInFlightRef.current) {
      creditRefreshPendingRef.current = true;
      return;
    }
    creditRefreshInFlightRef.current = true;
    const abortController = new AbortController();
    const abortTimer = setTimeout(() => abortController.abort(), 15000);
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { users = []; }
    if (!Array.isArray(users)) users = [];
    const credIdx = buildCredIndex();
    Promise.all(owners.map(async ({ id, name, entry }) => {
      // 候选账号：条目自带账号优先 → 供应商编号命中 → 名称唯一主体命中。
      // 名称档不得「同名全收」逐个试探：两家独立公司同名时会把别家账号给我的额度认成这家给的
      const cands: any[] = [];
      const push = (u: any) => { if (u && !cands.some((c: any) => c.username === u.username)) cands.push(u); };
      if (entry?.supplierUsername) push(users.find((x: any) => x.username === entry.supplierUsername));
      const supNo = String(entry?.supplierNo || '').trim();
      if (supNo) users.forEach((u: any) => { if (String(u.companyNo || u.companyShortName || '').trim() === supNo) push(u); });
      const byName = credIdx.credOfName(name);
      if (byName) push(users.find((x: any) => x.username === byName.username));
      // 改名链：我方档案里存的是供应商旧名时，companyName 全等命不中，按身份键再补一次（歧义时为 n: 前缀，不放行）
      const sid = credIdx.identityOfName(name);
      if (sid.startsWith('u:')) push(users.find((x: any) => x.username === sid.slice(2)));
      // 逐个拉取发布额度，选「含我司记录」的那个账号（跨浏览器权威消歧）
      // 匹配走主体身份键（账号/公司编号优先，名称与改名链兜底）：供应商档案里的我司名称
      // 可能与我司注册全称不一致（只按名称全等会永远匹配不上 → 额度静默显示 0）
      const same = makeMyPartyMatcher();
      // 服务端对 SHARED 键（published_credit_）要求登录：必须带 JWT。
      // 此前这里是裸 fetch，拿到 401 后被下方 continue 静默吞掉，
      // 额度永远走不到发布值、只能回退本地复刻（跨浏览器读不到供应商私有键）→ 恒显示 0
      let auth: Record<string, string> = {};
      try { const t = localStorage.getItem('token'); if (t) auth = { Authorization: `Bearer ${t}` }; } catch { /* ignore */ }
      for (const c of cands) {
        try {
          const res = await fetch(`${apiBase}/sync/dataset?key=published_credit_${c.username}`, {
            headers: auth,
            signal: abortController.signal,
          });
          if (!res.ok) continue;
          const data = await res.json();
          const rows: any[] = JSON.parse(data?.json || '[]');
          const list = Array.isArray(rows) ? rows : [];
          // 先严格（账号/编号/名称全等/改名链），全落空再宽松（名称互为前缀）：
          // 老版本发布的数据不带凭证，只能靠名称认回来
          const row = list.find((r: any) => same({ username: r.customerUsername, no: r.customerNo, name: r.customerName }))
            || list.find((r: any) => same({ username: r.customerUsername, no: r.customerNo, name: r.customerName }, true));
          if (row) return { id, value: Number(row.effective) || 0 };
        } catch { /* ignore */ }
      }
      // 发布键读不到（供应商端上传失败/旧版本未发布）时的服务器权威兜底：
      // boundPurchasers_<供应商> 走 /api/cooperation 跨租户读，credit_adjustments_<供应商> 已迁
      // /api/customer 权威真表走 /shared 跨租户读，按供应商端同公式 base + 调整净额 现算，
      // 保证“服务器有数据界面就有数据”，不再依赖本浏览器 localStorage 里根本不存在的对方私有键
      const readDataset = async (k: string): Promise<any[]> => {
        try {
          if (k.startsWith('boundPurchasers_')) {
            const owner = k.slice('boundPurchasers_'.length);
            const rb = await fetch(`${apiBase}/cooperation/bound-purchasers?owner=${encodeURIComponent(owner)}`, { headers: auth });
            if (!rb.ok) return [];
            const db = await rb.json();
            const arrb = db?.data?.list;
            return Array.isArray(arrb) ? arrb : [];
          }
          // 额度调整已退出全局同步（dataset_store 旧副本可能陈旧），改读权威真表共享快照
          if (k.startsWith('credit_adjustments_')) {
            const owner = k.slice('credit_adjustments_'.length);
            const shared = await fetchCustomerShared(owner);
            return shared.creditAdjustments;
          }
          const r = await fetch(`${apiBase}/sync/dataset?key=${encodeURIComponent(k)}`, {
            headers: auth,
            signal: abortController.signal,
          });
          if (!r.ok) return [];
          const d = await r.json();
          const arr = JSON.parse(d?.json || '[]');
          return Array.isArray(arr) ? arr : [];
        } catch { return []; }
      };
      for (const c of cands) {
        const bps = await readDataset(`boundPurchasers_${c.username}`);
        const bp = bps.find((b: any) => same({ username: b.purchaserUsername, no: b.purchaserNo, name: b.purchaserName }))
          || bps.find((b: any) => same({ username: b.purchaserUsername, no: b.purchaserNo, name: b.purchaserName }, true));
        if (!bp) continue;
        const adjs = await readDataset(`credit_adjustments_${c.username}`);
        const adjName = String(bp.purchaserName || '');
        const net = adjs
          .filter((r: any) => (bp.id && r.customerId === bp.id) || (adjName && r.customerName === adjName))
          .reduce((s: number, r: any) => s + (r.type === 'increase' ? r.amount : -r.amount), 0);
        const base = bp.credit !== undefined && bp.credit !== null ? Number(bp.credit) || 0 : 0;
        return { id, value: Math.round((base + net) * 100) / 100 };
      }
      return { id, value: undefined as number | undefined };
    })).then((results) => {
      const m: Record<string, number> = {};
      results.forEach((r) => { if (r.value !== undefined) m[r.id] = r.value; });
      // 值没变时返回旧引用，避免 30s 心跳引发无意义的重渲染与下游 memo 重算
      setPublishedCredit((prev) => {
        const ks = Object.keys(m);
        const unchanged = ks.length === Object.keys(prev).length && ks.every((k) => prev[k] === m[k]);
        return unchanged ? prev : m;
      });
    }).catch(() => {
      // 网络失败保持原值，下一轮心跳或同步事件再试。
    }).finally(() => {
      clearTimeout(abortTimer);
      creditRefreshInFlightRef.current = false;
      if (creditRefreshPendingRef.current) {
        creditRefreshPendingRef.current = false;
        setTimeout(refreshPublishedCredit, 250);
      }
    });
  }, [dataSource, makeMyPartyMatcher]);

  // 信用额度(元)：直接采用服务端按双方主体凭证计算的有效额度。
  const supplierCreditMap = useMemo(() => {
    const map: Record<string, number> = {};
    dataSource.forEach((s) => {
      const stats = supplierPayStatsOf(s);
      if (stats) map[s.id] = stats.effectiveCredit;
    });
    return map;
  }, [dataSource, supplierPayStatsOf]);

  // 订单占用金额：直接采用服务端按供应商主体计算的结果。
  const orderOccupationMap = useMemo(() => {
    const map: Record<string, number> = {};
    dataSource.forEach((supplier) => {
      const stats = supplierPayStatsOf(supplier);
      if (stats) map[supplier.id] = stats.orderOccupied;
    });
    return map;
  }, [dataSource, supplierPayStatsOf]);

  // 获取指定供应商的占用订单明细：按条目凭证定位账号；同名歧义时不退回名称匹配（会把两家公司的订单混列）
  const getOccupationOrders = useCallback((entry: SupplierEntry | null) => {
    return supplierPayStatsOf(entry)?.occupyingOrders || [];
  }, [supplierPayStatsOf]);

  // 统计卡与列表行使用同一套可见供应商 + 同一套服务端统计匹配结果：
  // 隐藏/合并残留的旧目录行不能再被计入总额，否则会与小程序列表合计不一致。
  const payTotals = useMemo(() => {
    return supplierList.reduce(
      (totals, supplier) => {
        const row = supplierPayStatsOf(supplier);
        return {
          purchase: Math.round((totals.purchase + (Number(row?.purchaseAmount) || 0)) * 100) / 100,
          paid: Math.round((totals.paid + (Number(row?.paidAmount) || 0)) * 100) / 100,
          due: Math.round((totals.due + (Number(row?.dueAmount) || 0)) * 100) / 100,
        };
      },
      { purchase: 0, paid: 0, due: 0 },
    );
  }, [supplierList, supplierPayStatsOf]);

  // 统计数据
  const stats = useMemo(() => {
    const approved = supplierList.filter((s) => s.cooperationStatus === 'approved').length;
    const pending = supplierList.filter((s) => s.cooperationStatus === 'pending').length;
    const terminating = supplierList.filter((s) => s.cooperationStatus === 'terminating').length;
    const terminated = supplierList.filter((s) => s.cooperationStatus === 'terminated').length;
    return { total: supplierList.length, approved, pending, terminating, terminated };
  }, [supplierList]);

  // 筛选数据
  const filteredData = useMemo(() => {
    let result = supplierList;
    if (statusFilter !== 'all') {
      result = result.filter((s) => s.cooperationStatus === statusFilter);
    }
    // 安全模糊匹配：画像字段可能为 undefined，统一转字符串且忽略大小写，
    // 避免直接 .includes 抛 TypeError 触发全局 ErrorBoundary（“页面资源加载失败”）
    const has = (val: any, kw: string) => !kw || String(val ?? '').toLowerCase().includes(kw.toLowerCase());
    const kwName = appliedSearch.name;
    const kwContact = appliedSearch.contact;
    const kwPhone = appliedSearch.phone;
    const kwBank = appliedSearch.bank;
    const kwLegal = appliedSearch.legal;
    const kwProv = appliedSearch.province;
    const kwCity = appliedSearch.city;
    const kwDist = appliedSearch.district;
    const kwNo = appliedSearch.no;
    if (kwName || kwContact || kwPhone || kwBank || kwLegal || kwProv || kwCity || kwDist || kwNo) {
      result = result.filter((s) =>
        (!kwName || has(s.supplierName, kwName) || has(s.shortName, kwName)) &&
        has(s.contactPerson, kwContact) &&
        has(s.contactPhone, kwPhone) &&
        (has(s.bankAccountNo, kwBank) || has(s.accountName, kwBank) || has(s.bankName, kwBank) || has(s.branchName, kwBank)) &&
        has(s.legalPerson, kwLegal) &&
        has(s.province, kwProv) &&
        has(s.city, kwCity) &&
        has(s.district, kwDist) &&
        has(s.supplierNo, kwNo)
      );
    }
    return result;
  }, [supplierList, statusFilter, appliedSearch]);

  // 供应商列表占满内容区剩余高度：只让表格表体纵向滚动，页面外层不出现纵向滚动条。
  const measureSupplierTable = useCallback(() => {
    const host = supplierTableHostRef.current;
    if (!host) return;
    const header = host.querySelector('.ant-table-header') as HTMLElement | null;
    const pagination = host.querySelector('.ant-pagination') as HTMLElement | null;
    const headerH = header?.offsetHeight || 48;
    const paginationH = pagination?.offsetHeight || 44;
    const next = Math.max(160, Math.floor(host.clientHeight - headerH - paginationH - 8));
    setTableScrollY(prev => Math.abs(prev - next) > 1 ? next : prev);
  }, []);

  useLayoutEffect(() => {
    measureSupplierTable();
    const host = supplierTableHostRef.current;
    const observer = typeof ResizeObserver !== 'undefined' && host
      ? new ResizeObserver(() => measureSupplierTable())
      : null;
    if (observer && host) observer.observe(host);
    const onResize = () => measureSupplierTable();
    window.addEventListener('resize', onResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [measureSupplierTable]);

  useEffect(() => {
    const timer = setTimeout(measureSupplierTable, 50);
    return () => clearTimeout(timer);
  }, [filteredData.length, tableScrollY, measureSupplierTable]);

  // 查看详情
  const handleViewDetail = (record: SupplierEntry) => {
    setDetailSupplier(record);
    setDetailVisible(true);
  };

  // 生成随机 token
  const generateToken = (): string => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let token = '';
    for (let i = 0; i < 32; i++) {
      token += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return token;
  };

  // 新增供应商弹窗：省市区级联选项（预设省市区数据）
  const addProvince = Form.useWatch('province', addForm);
  const addCity = Form.useWatch('city', addForm);

  // 编辑供应商弹窗：省市区级联选项
  const editProvince = Form.useWatch('province', editForm);
  const editCity = Form.useWatch('city', editForm);

  // 供应商身份解析统一口径：条目自带账号 > 公司编号 > 名称唯一命中。
  // 同名两家公司时名称档解析为空（宁缺毋滥），绝不 find-first 拿另一家公司的编号/前缀/商品/二维码顶上。
  const supplierUserOf = (entry: any): any | null => {
    const un = String(entry?.supplierUsername || '').trim();
    if (un) {
      try {
        const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
        const hit = (Array.isArray(users) ? users : []).find((u: any) => String(u?.username || '') === un);
        if (hit) return hit;
      } catch { /* ignore */ }
    }
    return findUserByNoOrUniqueName(entry?.supplierNo, entry?.supplierName);
  };

  // 供应商编号：条目自带编号优先，其次解析对应供应商注册账号的公司编号（老账号回退公司英文简称）
  const resolveSupplierNo = (entry: any): string => {
    const direct = String(entry?.supplierNo || '').trim();
    if (direct) return direct;
    const u = supplierUserOf(entry);
    return String(u?.companyNo || u?.companyShortName || '');
  };

  // 单号前缀：解析对应供应商注册账号的订单号前缀（建立合作后获取）
  const resolveSupplierPrefix = (entry: any): string => String(supplierUserOf(entry)?.orderPrefix || '');

  // 微信加好友二维码：实时从供应商注册账号获取（按条目凭证定位，同名歧义时不显示别家二维码）
  const resolveSupplierWechatQr = (entry: any): string => String(supplierUserOf(entry)?.wechatQr || '');

  // 解析供应商注册账号的 username（用于读取供应商自己的数据）
  const resolveSupplierUsername = (entry: any): string => {
    const un = String(entry?.supplierUsername || '').trim();
    if (un) return un;
    const u = supplierUserOf(entry);
    return u?.username ? String(u.username) : '';
  };

  // 供应商货品计数跨浏览器取数：本地优先、缺失时服务端数据集兜底（避免生产环境计数恒 0）
  // 计数键用条目 id 而非公司名：同名两家公司的两条卡片不得共享同一个计数
  const [spProductCounts, setSpProductCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    let cancelled = false;
    const entries = dataSource.filter(e => e && e.supplierName);
    if (entries.length === 0) return;
    Promise.all(entries.map(async e => {
      const owner = resolveSupplierUsername(e);
      if (!owner) return null;
      const list = await loadSupplierFinishedProducts(owner);
      return { id: e.id, count: list.length };
    })).then(res => {
      if (cancelled) return;
      const map: Record<string, number> = {};
      res.forEach(r => { if (r) map[r.id] = r.count; });
      setSpProductCounts(prev => ({ ...prev, ...map }));
    }).catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [dataSource]);

  // 填写供应商编号 → 向对应供应商账号发起合作申请（新增/编辑窗口共用）
  // 合作申请存在全局共享键里，因此必须同时把双方公司编号写入记录（targetSupplierNo/purchaserNo），
  // 读取侧才能按编号等值判定归属；只凭公司名称会让同名公司的多个账号互相看到并可批准同一份申请。
  const sendCooperationByNo = (entryId: string, noRaw: string): 'none' | 'notfound' | 'exists' | 'sent' => {
    const no = String(noRaw || '').trim();
    if (!no) return 'none';
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const supplierUser = users.find((u: any) => String(u.companyNo || '') === no || String(u.companyShortName || '') === no);
    if (!supplierUser) return 'notfound';
    const currentUser = users.find((u: any) => u.username === username);
    const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
    // 同一对方判定：条目 id / 供应商编号 / 历史名称全等
    const samePeer = (a: any) => a.purchaserUsername === username
      && (a.purchaserSupplierEntryId === entryId || a.targetSupplierId === entryId
        || (String(a.targetSupplierNo || '').trim() ? String(a.targetSupplierNo).trim() === no : a.targetSupplierName === supplierUser.companyName));
    // 在途申请仅指 pending；历史 approved（含已解除合作后遗留）不算在途，下方统一作废后重新发起
    const exists = apps.some((a: any) => (a.type || 'cooperation') === 'cooperation' && !a.superseded && a.status === 'pending' && samePeer(a));
    if (exists) return 'exists';
    // 作废旧的已批准合作申请（曾解除合作后重新申请）
    apps.forEach((a: any) => {
      if ((a.type || 'cooperation') === 'cooperation' && a.status === 'approved' && samePeer(a)) a.superseded = true;
    });
    const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
    apps.push(withCooperationCreds({
      applicationId: `COOP-NO-${Date.now()}`,
      purchaserUsername: username,
      purchaserCompanyName: currentUser?.companyName || username,
      purchaserCompanyId: currentUser?.companyId || '',
      purchaserContact: currentUser?.contactPerson || '',
      purchaserPhone: currentUser?.phone || '',
      targetSupplierName: supplierUser.companyName || '',
      targetSupplierNo: no,
      targetSupplierId: supplierUser.companyId || supplierUser.username,
      purchaserSupplierEntryId: entryId,
      canDirectApprove: false,
      applyDate: now,
      status: 'pending',
      remark: `采购商「${currentUser?.companyName || username}」通过供应商编号 ${no} 申请合作`,
      type: 'cooperation',
      supplierInitiated: false,
    }, { supplierNo: no, purchaserNo: myCompanyNo() }));
    localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(apps));
    window.dispatchEvent(new Event('cooperation-applications-changed'));
    return 'sent';
  };

  // 新增供应商（与编辑窗口同一界面/功能：填写供应商编号可申请合作，不再生成邀约链接）
  const handleAddSupplier = () => {
    addForm.validateFields().then((values) => {
      const existing: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const wantName = String(values.supplierName || '').trim();
      // 同名不同主体允许并存：新增时立即生成唯一 supplierCode，后续账单/付款按编码归属。
      // 供应商编号查重：编号已在供应商列表中存在则不允许保存
      const sno = String(values.supplierNo || '').trim();
      if (sno) {
        const dup = existing.find((s) => (String(s.supplierNo || '').trim() || resolveSupplierNo(s)) === sno);
        if (dup) {
          message.error(`供应商编号 ${sno} 已存在（供应商：${dup.supplierName}），不能重复保存`);
          return;
        }
      }
      const newSupplier: SupplierEntry = {
        id: `SP-${Date.now()}`,
        // 供应商编码：新增即自动发号，全系统不重复（登记簿 + 本列表现有编码双重排重）
        supplierCode: genSupplierCode(getDataOwner(), wantName, existing.map((s) => String(s?.supplierCode || ''))),
        supplierName: values.supplierName,
        shortName: values.shortName || '',
        contactPerson: values.contactPerson || '',
        contactPhone: values.contactPhone || '',
        email: values.email || '',
        province: values.province || '',
        city: values.city || '',
        district: values.district || '',
        address: values.address || '',
        supplierNo: values.supplierNo || '',
        cooperationStatus: 'pending',
        addedDate: dayjs().format('YYYY-MM-DD HH:mm:ss'),
        remark: values.remark || '',
      };

      // 保存到 purchaser_suppliers_xxx
      const allData: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const updated = [newSupplier, ...allData];
      localStorage.setItem(storageKey, JSON.stringify(updated));
      reloadData();

      // 已解除合作的条目重新置为待合作（编号申请场景）
      const res = sendCooperationByNo(newSupplier.id, values.supplierNo);
      if (res === 'sent') {
        message.success(`供应商「${values.supplierName}」已添加，合作申请已发送，等待供应商确认`);
      } else if (res === 'notfound') {
        message.warning(`供应商「${values.supplierName}」已添加，但未找到编号对应的供应商账号，未发起合作申请`);
      } else if (res === 'exists') {
        message.success(`供应商「${values.supplierName}」已添加（该供应商的合作申请已存在，等待确认）`);
      } else {
        message.success(`供应商「${values.supplierName}」已添加`);
      }
      setAddModalVisible(false);
      addForm.resetFields();
    });
  };

  // 复制链接
  const copyLink = () => {
    copyText(generatedLink).then(
      ok => (ok ? message.success('链接已复制到剪贴板') : message.error('复制失败，请手动复制'))
    );
  };

  // ========== 编辑供应商 ==========
  const handleEdit = (record: SupplierEntry) => {
    setEditingSupplier(record);
    editForm.setFieldsValue({
      supplierName: record.supplierName,
      shortName: record.shortName,
      contactPerson: record.contactPerson,
      contactPhone: record.contactPhone,
      email: record.email,
      province: record.province || undefined,
      city: record.city || undefined,
      district: record.district || undefined,
      address: record.address || '',
      supplierNo: record.supplierNo || resolveSupplierNo(record) || '',
      remark: record.remark,
      accountName: record.accountName || '',
      bankName: record.bankName || '',
      branchName: record.branchName || '',
      bankAccountNo: record.bankAccountNo || '',
    });
    setEditModalVisible(true);
  };

  const handleEditSubmit = async () => {
    let values: any;
    try { values = await editForm.validateFields(); } catch { return; }
    if (!editingSupplier || editSaving) return;
    setEditSaving(true);
    try {
      const dataOwner = storageKey.slice(STORAGE_KEY_PREFIX.length);
      // 先修复同编码重复 id，再校验，避免隐藏旧行把正常编辑拦住。
      dedupePurchaserSuppliers(dataOwner);
      let allData: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const coded = ensureEntityCodes(allData, {
        kind: 'supplier', owner: dataOwner, prefix: SUPPLIER_CODE_PREFIX,
        codeOf: (s) => String(s?.supplierCode || ''),
        setCode: (s, code) => ({ ...s, supplierCode: code }),
        nameOf: (s) => String(s?.supplierName || ''),
      });
      if (coded.changed) {
        allData = coded.list;
        safeSetItem(storageKey, JSON.stringify(allData));
      }
      const editName = String(values.supplierName || '').trim();
      const currentCode = String(allData.find(s => s.id === editingSupplier.id)?.supplierCode || editingSupplier.supplierCode || '').trim();
      const sameNameOther = findSameNameEntry(
        allData, editName, (s) => String(s?.supplierName || ''), editingSupplier.id, (s) => String(s?.id || ''),
      );
      // 同名允许并存的前提是编码不同；同编码重复行直接合并清理，不再拦截保存。
      let duplicateIds: string[] = [];
      if (sameNameOther) {
        const otherCode = String(sameNameOther.supplierCode || '').trim();
        if (currentCode && otherCode && currentCode === otherCode) {
          duplicateIds = [String(sameNameOther.id)];
          allData = allData.filter(s => String(s.id) !== String(sameNameOther.id));
        } else if (!currentCode || !otherCode) {
          message.error('供应商编码缺失，无法确认同名记录是否为同一供应商，请刷新后重试');
          return;
        }
        // 不同编码是同名但不同主体，允许保存。
      }
      // 供应商编号查重：排除自身后编号已存在则不允许保存
      const snoEdit = String(values.supplierNo || '').trim();
      if (snoEdit) {
        const dup = allData.find((s) => s.id !== editingSupplier.id && (String(s.supplierNo || '').trim() || resolveSupplierNo(s)) === snoEdit);
        if (dup) {
          message.error(`供应商编号 ${snoEdit} 已存在（供应商：${dup.supplierName}），不能重复保存`);
          return;
        }
      }
      const original = allData.find(s => s.id === editingSupplier.id) || editingSupplier;
      const oldName = String(original.supplierName || '').trim();
      const oldNameUnique = !allData.some(s => s.id !== original.id && String(s.supplierName || '').trim() === oldName);
      const updated = allData.map((s) =>
        (s.id === editingSupplier.id || (!!currentCode && String(s.supplierCode || '').trim().toUpperCase() === currentCode.toUpperCase()))
          ? { ...s, ...values, supplierCode: currentCode }
          : s
      );
      const updatedJson = JSON.stringify(updated);
      if (duplicateIds.length) declareShrink(storageKey, duplicateIds);
      safeSetItem(storageKey, updatedJson);
      await flushDatasetUploadAsync(storageKey, updatedJson).catch(() => false);

      let renameResult = null;
      if (oldName !== editName) {
        renameResult = await renameSupplierReferences(dataOwner, {
          code: currentCode,
          username: original.supplierUsername,
          no: original.supplierNo,
          oldName,
          newName: editName,
          oldNameUnique,
        });
        window.dispatchEvent(new Event('sync-data-updated'));
      }
      setEditModalVisible(false);
      editForm.resetFields();
      reloadData();
      // 填写了供应商编号 → 向对应供应商账号发起合作申请
      const res = sendCooperationByNo(editingSupplier.id, values.supplierNo);
      const syncNote = renameResult && renameResult.billsUpdated > 0
        ? `，已同步 ${renameResult.billsUpdated} 张采购账单`
        : '';
      if (res === 'sent') {
        // 已解除合作的条目重新置为待合作
        if (editingSupplier.cooperationStatus === 'terminated') {
          const all2: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
          safeSetItem(storageKey, JSON.stringify(all2.map((s) => (s.id === editingSupplier.id ? { ...s, cooperationStatus: 'pending' as const, statusTs: Date.now() } : s))));
          reloadData();
        }
        message.success(`供应商信息已更新${syncNote}，合作申请已发送，等待供应商确认`);
      } else if (res === 'notfound') {
        message.warning(`供应商信息已更新${syncNote}，但未找到编号对应的供应商账号，未发起合作申请`);
      } else if (res === 'exists') {
        message.success(`供应商信息已更新${syncNote}（该供应商的合作申请已存在，等待确认）`);
      } else {
        message.success(`供应商信息已更新${syncNote}`);
      }
    } catch (err: any) {
      message.error(err?.message || '供应商信息保存失败');
    } finally {
      setEditSaving(false);
    }
  };

  // ========== 终止合作（采购商发起，需供应商同意）==========
  // 查找供应商对应的在途终止合作申请（双向：采购商发起/供应商发起）
  const pendingTerminateAppOf = useCallback((s: SupplierEntry): any => {
    try {
      const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
      return apps.find((app: any) =>
        app.type === 'terminate' && app.status === 'pending' && !app.superseded &&
        app.purchaserUsername === username &&
        (appMatchesSupplier(app, s))) || null;
    } catch { return null; }
  }, [username]);

  // 撤回终止合作申请（采购商发起方）：申请置 rejected + 本侧条目回退已合作
  const handleWithdrawTerminate = (record: SupplierEntry) => {
    Modal.confirm({
      title: '撤回终止申请',
      content: `确定撤回与供应商「${record.supplierName}」的终止合作申请吗？撤回后双方恢复为已合作状态。`,
      okText: '确认撤回',
      cancelText: '取消',
      onOk: () => {
        const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
        const updated = apps.map((a: any) => (
          a.type === 'terminate' && a.status === 'pending' && !a.superseded && a.supplierInitiated !== true &&
          a.purchaserUsername === username &&
          (appMatchesSupplier(a, record))
            ? { ...a, status: 'rejected', remark: `发起方撤回：${a.remark || ''}` }
            : a
        ));
        localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(updated));
        const allData: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
        const up = allData.map(s => (s.id === record.id ? { ...s, cooperationStatus: 'approved' as const, terminateApplyDate: undefined, statusTs: Date.now() } : s));
        localStorage.setItem(storageKey, JSON.stringify(up));
        reloadData();
        window.dispatchEvent(new Event('cooperation-applications-changed'));
        message.success('已撤回终止合作申请，合作关系恢复为已合作');
      },
    });
  };

  const handleTerminate = async (record: SupplierEntry) => {
    // 终止条件：应付欠款（采购金额-已付货款）必须为 0 才可发起；
    // 由服务器按账号/编号解析同一主体，同名供应商不会互相混账。
    const data = await reloadPaySummary();
    const stats = resolvePayStats(record, data?.summary || []);
    if (!data || !stats) {
      message.error('无法从服务器核算该供应商的应付欠款，请稍后重试或在编辑中补全供应商编号');
      return;
    }
    const due0 = Number(stats.dueAmount) || 0;
    if (Math.abs(due0) > 0.001) {
      message.error(`供应商「${record.supplierName}」应付欠款 ¥${due0.toFixed(2)} 未结清，应付欠款为 0 时才可发起终止合作`);
      return;
    }
    setTerminatingSupplier(record);
    terminateForm.setFieldsValue({ supplierName: record.supplierName });
    setTerminateModalVisible(true);
  };

  const handleTerminateSubmit = () => {
    terminateForm.validateFields().then(async () => {
      if (!terminatingSupplier) return;
      // 终止条件二次校验：应付欠款必须为 0（同样按条目凭证计算，不读名称聚合快照）
      const latest = await reloadPaySummary();
      const latestStats = resolvePayStats(terminatingSupplier, latest?.summary || []);
      if (!latest || !latestStats) {
        message.error('无法从服务器核算该供应商的应付欠款，请刷新数据后再提交');
        return;
      }
      const due = Number(latestStats.dueAmount) || 0;
      if (Math.abs(due) > 0.001) {
        message.error(`供应商「${terminatingSupplier.supplierName}」应付欠款 ¥${due.toFixed(2)} 未结清，应付欠款为 0 时才可发起终止合作`);
        return;
      }
      const now = dayjs().format('YYYY-MM-DD HH:mm:ss');

      // 1. 在 cooperation_applications 中创建终止申请
      const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
      // 作废旧的终止申请，避免 reloadData 误匹配
      apps.forEach((app) => {
        if (
          app.purchaserUsername === username &&
          (appMatchesSupplier(app, terminatingSupplier)) &&
          app.type === 'terminate' &&
          app.status === 'approved'
        ) {
          app.superseded = true;
        }
      });
      apps.push({
        applicationId: `TERM-${Date.now()}`,
        purchaserUsername: username,
        purchaserCompanyName: (() => {
          const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          const u = users.find((x: any) => x.username === username);
          return u?.companyName || username;
        })(),
        purchaserCompanyId: '',
        purchaserContact: '',
        purchaserPhone: '',
        targetSupplierName: terminatingSupplier.supplierName,
        targetSupplierNo: String((terminatingSupplier as any).supplierNo || '').trim(),
        purchaserNo: myCompanyNo(),
        targetSupplierId: terminatingSupplier.id,
        purchaserSupplierEntryId: terminatingSupplier.id,
        canDirectApprove: false,
        applyDate: now,
        status: 'pending',
        remark: `采购商申请终止与供应商「${terminatingSupplier.supplierName}」的合作`,
        type: 'terminate' as const,
        supplierInitiated: false,
      });
      localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(apps));

      // 2. 更新供应商状态为 terminating
      const allData: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
      const updated = allData.map((s) =>
        s.id === terminatingSupplier.id
          ? { ...s, cooperationStatus: 'terminating' as const, terminateApplyDate: now, statusTs: Date.now() }
          : s
      );
      localStorage.setItem(storageKey, JSON.stringify(updated));

      setTerminateModalVisible(false);
      terminateForm.resetFields();
      window.dispatchEvent(new Event('cooperation-applications-changed'));
      reloadData();
      message.success('终止合作申请已发送，等待供应商确认');
    });
  };

  // ========== 删除供应商（仅已解除合作可删除）==========
  const handleDelete = (record: SupplierEntry) => {
    Modal.confirm({
      title: '确认删除供应商',
      content: `确定删除供应商「${record.supplierName}」吗？删除后数据将无法恢复。`,
      okText: '确认删除',
      okType: 'danger',
      cancelText: '取消',
      onOk: () => {
        // 防误删保护：对方（供应商账号）客户列表中已存在与本公司的订单历史时禁止删除，
        // 否则供应商端客户基础信息会同步失去该客户
        try {
          const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          // 同名多家供应商时按名称 find-first 会静默认错主体：账号优先，其次编号/唯一名称解析
          const supUser = users.find((u: any) => !!record.supplierUsername && u.username === record.supplierUsername)
            || findUserByNoOrUniqueName(record.supplierNo, record.supplierName);
          const me = users.find((u: any) => u.username === (localStorage.getItem('username') || ''));
          const myCompany = me?.companyName || '';
          if (supUser && myCompany) {
            const orders: any[] = JSON.parse(localStorage.getItem(`pageData_sales_order-manage_${supUser.username}`) || '[]');
            // 订单归属按身份键判定（账号 > 编号 > 唯一名称），同名客户不再误命中
            const idx = buildCredIndex();
            const myKey = idx.identity({ username: me?.username, no: me?.companyNo || me?.companyShortName, name: myCompany });
            const hasMyOrders = orders.some((o: any) => idx.identity({ username: o?.customerUsername, no: o?.customerNo, name: o?.customerName }) === myKey);
            if (hasMyOrders) {
              message.error(`供应商「${record.supplierName}」已存在与本公司的订单记录，禁止删除（如需停止合作请使用“终止合作”）`);
              return;
            }
          }
        } catch { /* ignore */ }
        const allData: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
        const updated = allData.filter((s) => s.id !== record.id);
        // 供应商键已纳入服务端「永不缩水键」防擦除：合法删除必须随上传申报 removedIds，否则服务端会并集复活
        declareShrink(storageKey, [String(record.id)]);
        localStorage.setItem(storageKey, JSON.stringify(updated));
        reloadData();
        message.success(`供应商「${record.supplierName}」已删除`);
      },
    });
  };

  // ========== 邀约合作：弹窗提示（向供应商索要公司编号，填入供应商编号即可申请合作）==========
  const handleInviteCooperation = (record: SupplierEntry) => {
    Modal.info({
      title: '邀约合作说明',
      width: 520,
      okText: '知道了',
      content: (
        <div style={{ fontSize: 13, lineHeight: '24px' }}>
          <p>可向供应商「{record.supplierName}」索要其<Text strong>公司编号</Text>，在本供应商的编辑窗口中填写到<Text strong>「供应商编号」</Text>字段，保存后将自动向该供应商发起合作申请。</p>
          <p>供应商在供应商平台「客户管理-合作申请」中点击<Text strong>「同意合作」</Text>后，即可建立合作，供应商将自动添加到供应商列表中。</p>
        </div>
      ),
    });
  };

  // ========== 重新发起合作（已解除合作的供应商）==========
  const handleReInitiateCooperation = (record: SupplierEntry) => {
    const token = generateToken();
    const currentUser = (() => {
      const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      return users.find((u: any) => u.username === username);
    })();
    const now = dayjs().format('YYYY-MM-DD HH:mm:ss');

    // 0. 作废旧的合作申请记录，避免 reloadData 误匹配
    const existingApps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
    existingApps.forEach((app) => {
      if (
        app.purchaserUsername === username &&
        (appMatchesSupplier(app, record)) &&
        app.type === 'cooperation' &&
        app.status === 'approved'
      ) {
        app.superseded = true;
      }
    });
    localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(existingApps));

    // 1. 生成新的合作令牌
    const cooperationTokens: any[] = JSON.parse(localStorage.getItem(TOKEN_STORAGE_KEY) || '[]');
    cooperationTokens.push({
      token,
      purchaserName: username,
      purchaserCompany: currentUser?.companyName || username,
      purchaserContact: currentUser?.contactPerson || '',
      purchaserPhone: currentUser?.phone || '',
      supplierName: record.supplierName,
      supplierId: record.id,
      purchaserSupplierEntryId: record.id,
      status: 'pending',
      createdAt: now,
    });
    localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(cooperationTokens));
    // 单令牌单独成键并上云（供应商异机确认必读）；不写则 /cooperation-confirm 链接跨浏览器取不到数据
    safeSetItem(`cooperation_token_${token}`, JSON.stringify(cooperationTokens[cooperationTokens.length - 1]));

    // 2. 更新供应商状态为 pending
    const allData: SupplierEntry[] = JSON.parse(localStorage.getItem(storageKey) || '[]');
    const updated = allData.map((s) =>
      s.id === record.id
        ? { ...s, cooperationStatus: 'pending' as const, cooperationToken: token, terminateAt: undefined, terminateBy: undefined, statusTs: Date.now() }
        : s
    );
    localStorage.setItem(storageKey, JSON.stringify(updated));

    // 3. 自动同步合作申请到供应商端（曾经合作过的供应商无需通过链接确认）
    const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
    apps.push({
      applicationId: `COOP-REINIT-${Date.now()}`,
      purchaserUsername: username,
      purchaserCompanyName: currentUser?.companyName || username,
      purchaserCompanyId: '',
      purchaserContact: currentUser?.contactPerson || '',
      purchaserPhone: currentUser?.phone || '',
      targetSupplierName: record.supplierName,
      targetSupplierNo: String((record as any).supplierNo || '').trim(),
      purchaserNo: myCompanyNo(),
      targetSupplierId: record.id,
      purchaserSupplierEntryId: record.id,
      canDirectApprove: false,
      applyDate: now,
      status: 'pending',
      remark: `采购商「${currentUser?.companyName || username}」申请重新建立合作`,
      type: 'cooperation',
      supplierInitiated: false,
    });
    localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(apps));
    window.dispatchEvent(new Event('cooperation-applications-changed'));

    // 4. 显示合作链接（作为备用方式）
    const link = `${window.location.origin}/cooperation-confirm/${token}`;
    setGeneratedLink(link);
    setLinkModalVisible(true);
    reloadData();
    message.success(`已向供应商「${record.supplierName}」发起合作邀请`);
  };

  // 状态配置
  const statusConfig: Record<string, { color: string; text: string; icon: React.ReactNode }> = {
    approved: { color: 'success', text: '已合作', icon: <CheckCircleOutlined /> },
    pending: { color: 'processing', text: '待合作', icon: <ClockCircleOutlined /> },
    terminating: { color: 'warning', text: '解除申请中', icon: <ExclamationCircleOutlined /> },
    terminated: { color: 'default', text: '已解除合作', icon: <ClockCircleOutlined /> },
  };

  // 表格列定义（按 key 索引，支持动态显示/排序）
  const columnMap: Record<string, any> = {
    supplierName: { title: '供应商名称', dataIndex: 'supplierName', key: 'supplierName', width: 220, render: (text: string, record: SupplierEntry) => {
      const un = String(record.supplierUsername || '').trim();
      const certInfo = un ? supCertMap[un] : undefined;
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <Text strong>{text}</Text>
          {certInfo !== undefined && <CertBadge info={certInfo} />}
        </div>
      );
    } },
    supplierCode: { title: '供应商编码', key: 'supplierCode', width: 130, render: (_: any, record: SupplierEntry) => {
      const code = String(record.supplierCode || '').trim();
      return code
        ? <Tooltip title="系统自动生成的唯一编码：账单、付款、收付申请等数据按它归属，同名供应商之间不会互串"><Tag color="geekblue">{code}</Tag></Tooltip>
        : <Text type="secondary">-</Text>;
    } },
    certStatus: { title: '认证状态', key: 'certStatus', width: 100, render: (_: any, record: SupplierEntry) => {
      const un = String(record.supplierUsername || '').trim();
      const certInfo = un ? supCertMap[un] : undefined;
      return certInfo !== undefined ? <CertBadge info={certInfo} /> : <Tag style={{ fontSize: 11 }}>未认证</Tag>;
    } },
    supplierNo: { title: '供应商编号', key: 'supplierNo', width: 110, render: (_: any, record: SupplierEntry) => { const no = resolveSupplierNo(record); return no ? <Tag color="blue">{no}</Tag> : '-'; } },
    orderPrefix: { title: '单号前缀', key: 'orderPrefix', width: 90, render: (_: any, record: SupplierEntry) => { const p = record.orderPrefix || resolveSupplierPrefix(record); return p ? <Tag color="green">{p}</Tag> : '-'; } },
    shortName: { title: '简称', dataIndex: 'shortName', key: 'shortName', width: 100, render: (text: string) => text || '-' },
    contactPerson: { title: '联系人', dataIndex: 'contactPerson', key: 'contactPerson', width: 100 },
    contactPhone: { title: '联系电话', dataIndex: 'contactPhone', key: 'contactPhone', width: 130 },
    email: { title: '电子邮箱', dataIndex: 'email', key: 'email', width: 160, render: (text: string) => text || '-' },
    legalPerson: { title: '法人代表', dataIndex: 'legalPerson', key: 'legalPerson', width: 100, render: (text: string) => text || '-' },
    wechatQr: { title: '微信加好友二维码', key: 'wechatQr', width: 90, align: 'center' as const, render: (_: any, record: SupplierEntry) => { const qr = record.wechatQr || resolveSupplierWechatQr(record); return qr ? <Image src={qr} alt="微信加好友二维码" width={40} height={40} style={{ objectFit: 'contain', borderRadius: 4, cursor: 'pointer' }} preview={{ mask: '查看' }} /> : <Text type="secondary">-</Text>; } },
    province: { title: '省', dataIndex: 'province', key: 'province', width: 80, render: (text: string) => text || '-' },
    city: { title: '市', dataIndex: 'city', key: 'city', width: 80, render: (text: string) => text || '-' },
    district: { title: '区', dataIndex: 'district', key: 'district', width: 80, render: (text: string) => text || '-' },
    address: { title: '详细地址', dataIndex: 'address', key: 'address', width: 160, ellipsis: true, render: (text: string) => text ? <Tooltip title={text}><Text ellipsis>{text}</Text></Tooltip> : '-' },
    cooperationStatus: { title: <Tooltip title="当前与该供应商的合作状态：待合作/已合作/已终止等"><span>合作状态 <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, dataIndex: 'cooperationStatus', key: 'cooperationStatus', width: 140, render: (status: string) => { const conf = statusConfig[status] || { color: 'default', text: status, icon: null }; return <Tag icon={conf.icon} color={conf.color}>{conf.text}</Tag>; } },
    cooperationDate: { title: '合作日期', dataIndex: 'cooperationDate', key: 'cooperationDate', width: 120, render: (text: string) => text || '-' },
    // 信用额度 = 供应商端为我司设置的有效信用额度（含供应商调整）
    creditLimit: { title: <Tooltip title="供应商为我司设置的有效信用额度，含供应商侧额度调整，跨账号只读复刻"><span>信用额度(元) <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'creditLimit', width: 120, align: 'right' as const,
      sorter: (a: SupplierEntry, b: SupplierEntry) => (supplierPayStatsOf(a)?.effectiveCredit || 0) - (supplierPayStatsOf(b)?.effectiveCredit || 0),
      render: (_: any, record: SupplierEntry) => { const v = supplierPayStatsOf(record)?.effectiveCredit ?? supplierCreditMap[record.id] ?? 0; return <Text strong style={{ color: '#1890ff' }}>¥{v.toFixed(2)}</Text>; } },
    // 采购金额 = 服务端按供应商主体统计的采购账单总额
    purchaseAmount: { title: <Tooltip title="采购账单中该供应商的采购总额累计，数据来源于采购账单明细"><span>采购金额(元) <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'purchaseAmount', width: 120, align: 'right' as const,
      sorter: (a: SupplierEntry, b: SupplierEntry) => (supplierPayStatsOf(a)?.purchaseAmount || 0) - (supplierPayStatsOf(b)?.purchaseAmount || 0),
      render: (_: any, record: SupplierEntry) => { const v = supplierPayStatsOf(record)?.purchaseAmount || 0; return <Text strong>¥{v.toFixed(2)}</Text>; } },
    // 已付货款 = 服务端付款台账累计；点击明细查看同源付款记录
    paidAmount: { title: <Tooltip title="已通过付款台账支付给该供应商的累计金额，点击明细可查看付款记录"><span>已付货款(元) <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'paidAmount', width: 140, align: 'right' as const,
      sorter: (a: SupplierEntry, b: SupplierEntry) => (supplierPayStatsOf(a)?.paidAmount || 0) - (supplierPayStatsOf(b)?.paidAmount || 0),
      render: (_: any, record: SupplierEntry) => { const v = supplierPayStatsOf(record)?.paidAmount || 0; return (
        <Space size={4}>
          <Text style={{ color: '#52c41a' }}>¥{v.toFixed(2)}</Text>
          <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 12 }}
            onClick={() => { setPayDetailSupplier(record); setPayDetailVisible(true); }}>明细</Button>
        </Space> ); } },
    // 应付欠款 = 服务端返回的采购金额 - 已付货款
    dueAmount: { title: <Tooltip title="采购金额 - 已付货款，正数表示尚需支付，负数表示已超额付款"><span>应付欠款(元) <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'dueAmount', width: 120, align: 'right' as const,
      sorter: (a: SupplierEntry, b: SupplierEntry) => (supplierPayStatsOf(a)?.dueAmount || 0) - (supplierPayStatsOf(b)?.dueAmount || 0),
      render: (_: any, record: SupplierEntry) => { const due = supplierPayStatsOf(record)?.dueAmount || 0; return <Text strong style={{ color: due > 0 ? '#f5222d' : '#52c41a' }}>¥{due.toFixed(2)}</Text>; } },
    // 剩余额度 = 信用额度 + 已付货款 - 采购金额 - 订单占用（负值红色）
    remainingCredit: { title: <Tooltip title="信用额度 + 已付货款 - 采购金额 - 订单占用，即当前可用信用余额，负值表示超额"><span>剩余额度(元) <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'remainingCredit', width: 120, align: 'right' as const,
      sorter: (a: SupplierEntry, b: SupplierEntry) => (supplierPayStatsOf(a)?.remainingCredit || 0) - (supplierPayStatsOf(b)?.remainingCredit || 0),
      render: (_: any, record: SupplierEntry) => { const rem = supplierPayStatsOf(record)?.remainingCredit || 0; return <Text strong style={{ color: rem < 0 ? '#f5222d' : '#52c41a' }}>¥{rem.toFixed(2)}</Text>; } },
    // 订单占用 = 已推送未发货订单总额（点击显示明细）
    orderOccupation: { title: <Tooltip title="已推送给供应商但尚未发货的订单占用金额，点击可查看详情。发货后自动释放"><span>订单占用 <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'orderOccupation', width: 120, align: 'right' as const,
      sorter: (a: SupplierEntry, b: SupplierEntry) => (supplierPayStatsOf(a)?.orderOccupied || 0) - (supplierPayStatsOf(b)?.orderOccupied || 0),
      render: (_: any, record: SupplierEntry) => { const occ = supplierPayStatsOf(record)?.orderOccupied || 0; if (occ <= 0) return <Text style={{ color: '#999' }}>¥0.00</Text>; return <a style={{ color: '#1890ff', fontWeight: 600 }} onClick={() => { setOccSupplier(record); setOccVisible(true); }}>¥{occ.toFixed(2)}</a>; } },
    productList: { title: <Tooltip title="该供应商发布的成品商品数量，点击查看完整商品列表"><span>货品列表 <InfoCircleOutlined style={{ color: '#bbb', fontSize: 12 }} /></span></Tooltip>, key: 'productList', width: 100, align: 'center' as const,
      render: (_: any, record: SupplierEntry) => {
        // 计数取跨浏览器取数结果（本地优先/服务端兜底），未取到前显示「查看」；按条目 id 取，同名两行不共享
        const count = spProductCounts[record.id] ?? 0;
        return (
          <Button type="link" size="small" icon={<ShoppingCartOutlined />}
            onClick={() => {
              // 按条目凭证定位供应商账号；解析不到时不得回退 getDataOwner()（那会读到本账号自己的商品列表）
              const productOwner = resolveSupplierUsername(record);
              setProductListSupplier(record.supplierName);
              setProductListData([]);
              setPlSelected([]);
              setProductListVisible(true);
              if (!productOwner) {
                message.warning('未能定位该供应商的注册账号（可能存在同名公司），请在编辑窗口按公司编号确认后重试');
                return;
              }
              // 跨浏览器取数：本地优先，缺失时服务端数据集兜底
              void loadSupplierFinishedProducts(productOwner).then(list => setProductListData(list));
            }}>
            {count > 0 ? <Tag color="blue">{count}</Tag> : '查看'}
          </Button>
        );
      }
    },
    accountName: { title: '账户名称', dataIndex: 'accountName', key: 'accountName', width: 140, render: (t: string) => t || '-' },
    bankName: { title: '开户银行', dataIndex: 'bankName', key: 'bankName', width: 140, render: (t: string) => t || '-' },
    branchName: { title: '支行名称', dataIndex: 'branchName', key: 'branchName', width: 120, render: (t: string) => t || '-' },
    bankAccountNo: { title: '银行账户', dataIndex: 'bankAccountNo', key: 'bankAccountNo', width: 180, render: (t: string) => t ? <span style={{ fontFamily: 'monospace', fontSize: 11 }}>{t}</span> : '-' },
    remark: { title: '备注', dataIndex: 'remark', key: 'remark', width: 160, ellipsis: true, render: (text: string) => text ? <Tooltip title={text}><Text ellipsis>{text}</Text></Tooltip> : '-' },
  };

  // 操作列（始终固定在末尾）
  const actionColumn: any = {
    title: '操作', key: 'action', width: 240, fixed: 'right',
    render: (_: any, record: SupplierEntry) => {
      const isApproved = record.cooperationStatus === 'approved';
      const isTerminated = record.cooperationStatus === 'terminated';
      const isPending = record.cooperationStatus === 'pending';
      return (
        <Space size="small" wrap>
          <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => handleViewDetail(record)}>查看</Button>
          {(isApproved || isPending) && (
            <Button type="link" size="small" icon={<EditOutlined />} onClick={() => handleEdit(record)}>编辑</Button>
          )}
          <Button type="link" size="small" style={{ color: '#1890ff' }} icon={<DollarOutlined />}
            onClick={() => { setApplyPayTarget(record); setApplyPayAmount(null); setApplyDebit('应付账款'); setApplyCredit('银行存款'); setApplyPayVisible(true); }}>申请付款</Button>
          {!isApproved && (isPending && record.supplierInitiated === true ? (
            <Tag color="processing">供应商申请待审核</Tag>
          ) : (
            <Button type="link" size="small" style={{ color: '#52c41a' }} icon={<LinkOutlined />} onClick={() => handleInviteCooperation(record)}>邀约合作</Button>
          ))}
          {isApproved && <Button type="link" size="small" danger icon={<StopOutlined />} onClick={() => handleTerminate(record)}>终止合作</Button>}
          {(() => {
            const termApp = pendingTerminateAppOf(record);
            const inTerminate = record.cooperationStatus === 'terminating' || !!termApp;
            if (!inTerminate) return null;
            return (
              <>
                <Button type="link" size="small" disabled icon={<StopOutlined />}>解除申请中</Button>
                {termApp && termApp.supplierInitiated !== true && (
                  <Button type="link" size="small" style={{ color: '#faad14' }} onClick={() => handleWithdrawTerminate(record)}>撤回终止申请</Button>
                )}
              </>
            );
          })()}
          {isTerminated && (
            <>
              <Button type="link" size="small" style={{ color: '#52c41a' }} icon={<LinkOutlined />} onClick={() => handleReInitiateCooperation(record)}>发起合作</Button>
              <Button type="link" size="small" danger icon={<DeleteOutlined />} onClick={() => handleDelete(record)}>删除</Button>
            </>
          )}
        </Space>
      );
    },
  };

  // 根据显示字段控制和排序构建最终列
  const columns: ColumnsType<SupplierEntry> = [
    ...fieldOrder.filter(k => fieldVisibility[k] && columnMap[k]).map(k => columnMap[k]),
    actionColumn,
  ];

  return (
    <div style={{
      padding: 0,
      height: '100%',
      minHeight: 0,
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
    }}>
      {/* 页面头部 */}
      <div style={{
        background: `linear-gradient(135deg, ${PRIMARY} 0%, #2d6bc4 100%)`,
        color: '#fff',
        padding: '20px 28px',
        borderRadius: 12,
        marginBottom: 12,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{
            width: 44, height: 44, borderRadius: 10,
            background: 'rgba(255,255,255,0.15)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <TeamOutlined style={{ fontSize: 22, color: '#fff' }} />
          </div>
          <div>
            <Title level={4} style={{ color: '#fff', margin: 0, fontSize: 18 }}>供应商列表</Title>
            <Text style={{ color: 'rgba(255,255,255,0.7)', fontSize: 12 }}>
              查看所有已建立合作关系的供应商信息，合作申请通过后供应商将出现在此列表中
            </Text>
          </div>
        </div>
        <Space>
          <Button ghost icon={<CalendarOutlined />} onClick={() => setAsOfOpen(true)}>
            截止应付欠款
          </Button>
          <Button ghost icon={<ReloadOutlined />} onClick={() => { reloadData(); message.success('已刷新'); }}>
            刷新
          </Button>
          <Button
            ghost
            type="primary"
            icon={<PlusOutlined />}
            style={{ color: '#fff' }}
            onClick={() => {
              addForm.resetFields();
              setAddModalVisible(true);
            }}
          >
            新增供应商
          </Button>
        </Space>
      </div>

      {/* 统计卡片（单行紧凑布局，行高约为原一半）：供应商总数 + 采购金额/已付金额/欠款总额（供应商列表对应字段总和） */}
      <Row gutter={[12, 12]} style={{ marginBottom: 12, flexShrink: 0 }}>
        <Col xs={12} sm={6} lg={6}>
          <Card size="small" hoverable bodyStyle={{ padding: '4px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><TeamOutlined style={{ fontSize: 13, marginRight: 4 }} />供应商总数</span>
              <Text strong style={{ color: PRIMARY, fontSize: 16 }}>{stats.total}</Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={6} lg={6}>
          <Card size="small" hoverable bodyStyle={{ padding: '4px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><DollarOutlined style={{ fontSize: 13, marginRight: 4 }} />采购金额(元)</span>
              <Text strong style={{ color: PRIMARY, fontSize: 16 }}>{payTotals.purchase.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={6} lg={6}>
          <Card size="small" hoverable bodyStyle={{ padding: '4px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><DollarOutlined style={{ fontSize: 13, marginRight: 4 }} />已付金额(元)</span>
              <Text strong style={{ color: '#52c41a', fontSize: 16 }}>{payTotals.paid.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
            </div>
          </Card>
        </Col>
        <Col xs={12} sm={6} lg={6}>
          <Card size="small" hoverable bodyStyle={{ padding: '4px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: '#8c8c8c', whiteSpace: 'nowrap' }}><DollarOutlined style={{ fontSize: 13, marginRight: 4 }} />欠款总额(元)</span>
              <Text strong style={{ color: payTotals.due > 0 ? '#f5222d' : '#52c41a', fontSize: 16 }}>{payTotals.due.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
            </div>
          </Card>
        </Col>
      </Row>

      {/* 搜索与筛选 */}
      <Card style={{ marginBottom: 12, flexShrink: 0 }} bodyStyle={{ padding: '12px 24px' }}>
        <Row gutter={[16, 12]} align="middle">
          <Col xs={12} sm={3} md={2}>
            <Input
              placeholder="供应商名称/简称"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onPressEnter={applySearch}
              allowClear
            />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="联系人" value={searchContact} onChange={(e) => setSearchContact(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="联系电话" value={searchPhone} onChange={(e) => setSearchPhone(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="银行账户" value={searchBank} onChange={(e) => setSearchBank(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="法人代表" value={searchLegal} onChange={(e) => setSearchLegal(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="省" value={searchProvince} onChange={(e) => setSearchProvince(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="市" value={searchCity} onChange={(e) => setSearchCity(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="区" value={searchDistrict} onChange={(e) => setSearchDistrict(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Input placeholder="供应商编号" value={searchSupplierNo} onChange={(e) => setSearchSupplierNo(e.target.value)} onPressEnter={applySearch} allowClear />
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Select
              value={statusFilter}
              onChange={setStatusFilter}
              style={{ width: '100%' }}
            >
              <Option value="all">全部状态</Option>
              <Option value="approved">已合作</Option>
              <Option value="pending">待合作</Option>
              <Option value="terminating">解除申请中</Option>
              <Option value="terminated">已解除合作</Option>
            </Select>
          </Col>
          <Col xs={12} sm={3} md={2}>
            <Space size={4}>
              <Button type="primary" icon={<SearchOutlined />} onClick={applySearch}>查询</Button>
              <Button icon={<ReloadOutlined />} onClick={() => { setSearchText(''); setSearchContact(''); setSearchPhone(''); setSearchBank(''); setSearchLegal(''); setSearchProvince(''); setSearchCity(''); setSearchDistrict(''); setSearchSupplierNo(''); setAppliedSearch(emptyAppliedSearch); setStatusFilter('all'); }}>
                重置
              </Button>
            </Space>
          </Col>
          <Col flex="auto" style={{ textAlign: 'right' }}>
            <Button icon={<SettingOutlined />} onClick={() => setFieldConfigVisible(true)}>显示字段</Button>
          </Col>
        </Row>
      </Card>

      {/* 数据表格 */}
      <Card
        style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
        bodyStyle={{ padding: '0 24px 8px', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        <div ref={supplierTableHostRef} style={{ flex: 1, minHeight: 0 }}>
          <Table
            className="purchaser-supplier-table"
            columns={columns}
            dataSource={filteredData}
            rowKey="id"
            bordered
            scroll={{ x: 1200, y: tableScrollY }}
            size="middle"
            pagination={{
              showSizeChanger: true,
              showQuickJumper: true,
              showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
              pageSizeOptions: ['10', '20', '50'],
              defaultPageSize: 20,
            }}
            locale={{ emptyText: '暂无已合作的供应商，请先在"合作申请"页面完成合作' }}
          />
        </div>
      </Card>

      {/* 详情弹窗 */}
      <Modal
        title={<span><EyeOutlined style={{ marginRight: 8 }} />供应商详情</span>}
        open={detailVisible}
        onCancel={() => setDetailVisible(false)}
        footer={<Button onClick={() => setDetailVisible(false)}>关闭</Button>}
        width={560}
      >
        {detailSupplier && (
          <Descriptions column={2} bordered size="small" style={{ marginTop: 16 }}>
            <Descriptions.Item label="供应商名称" span={2}>{detailSupplier.supplierName}</Descriptions.Item>
            <Descriptions.Item label="供应商编号">{resolveSupplierNo(detailSupplier) || '-'}</Descriptions.Item>
            <Descriptions.Item label="简称">{detailSupplier.shortName || '-'}</Descriptions.Item>
            <Descriptions.Item label="法人代表">{detailSupplier.legalPerson || '-'}</Descriptions.Item>
            <Descriptions.Item label="联系人">{detailSupplier.contactPerson || '-'}</Descriptions.Item>
            <Descriptions.Item label="联系电话">{detailSupplier.contactPhone || '-'}</Descriptions.Item>
            <Descriptions.Item label="电子邮箱" span={2}>{detailSupplier.email || '-'}</Descriptions.Item>
            <Descriptions.Item label="客户地址" span={2}>{[detailSupplier.province, detailSupplier.city, detailSupplier.district].filter(Boolean).join('') || '-'}</Descriptions.Item>
            <Descriptions.Item label="详细地址" span={2}>{detailSupplier.address || '-'}</Descriptions.Item>
            <Descriptions.Item label="微信加好友二维码" span={2}>
              {detailSupplier.wechatQr || resolveSupplierWechatQr(detailSupplier) ? (
                <img src={detailSupplier.wechatQr || resolveSupplierWechatQr(detailSupplier)} alt="微信加好友二维码" style={{ maxWidth: 120, maxHeight: 120, borderRadius: 6, border: '1px solid #eee' }} />
              ) : '-'}
            </Descriptions.Item>
            <Descriptions.Item label="合作状态">
              {(() => {
                const conf = statusConfig[detailSupplier.cooperationStatus];
                return conf ? <Tag icon={conf.icon} color={conf.color}>{conf.text}</Tag> : detailSupplier.cooperationStatus;
              })()}
            </Descriptions.Item>
            <Descriptions.Item label="合作日期">{detailSupplier.cooperationDate || '-'}</Descriptions.Item>
            <Descriptions.Item label="添加日期" span={2}>{detailSupplier.addedDate}</Descriptions.Item>
            {detailSupplier.remark && (
              <Descriptions.Item label="备注" span={2}>{detailSupplier.remark}</Descriptions.Item>
            )}
          </Descriptions>
        )}
      </Modal>

      {/* 新增供应商弹窗（与新增商品时供应商旁「新建」弹窗同一组件样式，省市区使用预设数据下拉） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><PlusOutlined style={{ marginRight: 8 }} />新增供应商</span>}
        open={addModalVisible}
        onCancel={() => { setAddModalVisible(false); addForm.resetFields(); }}
        onOk={handleAddSupplier}
        okText="确认添加"
        cancelText="取消"
        width={600}
        destroyOnClose
      >
        <Form autoComplete="off" form={addForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item
            name="supplierName"
            label="供应商名称"
            rules={[{ required: true, message: '请输入供应商名称' }]}
          >
            <Input placeholder="请输入供应商企业名称" />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="supplierNo"
                label={
                  <span>
                    供应商编号&nbsp;
                    <Tooltip title="填写供应商编号可以申请合作">
                      <InfoCircleOutlined style={{ color: '#faad14' }} />
                    </Tooltip>
                  </span>
                }
              >
                <Input placeholder="供应商公司编号（选填）" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="shortName" label="简称">
                <Input placeholder="供应商简称（选填）" />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="contactPerson" label="联系人">
                <Input placeholder="联系人姓名" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="contactPhone" label="联系电话">
                <Input placeholder="联系电话" />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="email" label="电子邮箱">
            <Input placeholder="电子邮箱（选填）" />
          </Form.Item>
          <Row gutter={16}>
            <Col span={8}>
              <Form.Item name="province" label="省">
                <Select placeholder="省" allowClear showSearch options={getProvinceOptions()}
                  onChange={() => addForm.setFieldsValue({ city: undefined, district: undefined })} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="city" label="市">
                <Select placeholder="市" allowClear showSearch options={getCityOptions(addProvince)}
                  onChange={() => addForm.setFieldsValue({ district: undefined })} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="district" label="区">
                <Select placeholder="区/县" allowClear showSearch options={getDistrictOptions(addProvince, addCity)} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="address" label="详细地址">
            <Input.TextArea placeholder="详细地址（选填）" rows={2} />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="accountName" label="账户名称">
                <Input placeholder="收款账户名称（公司名/姓名）" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="bankName" label="开户银行">
                <Input placeholder="如：中国工商银行" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="branchName" label="支行名称">
                <Input placeholder="如：城东支行" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="bankAccountNo" label="银行账户">
                <Input placeholder="银行卡号" />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="remark" label="备注">
            <Input.TextArea placeholder="备注信息（选填）" rows={2} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 编辑供应商弹窗（与新增供应商窗口一致） */}
      <Modal
        title={<span><EditOutlined style={{ marginRight: 8 }} />编辑供应商</span>}
        open={editModalVisible}
        onCancel={() => { setEditModalVisible(false); editForm.resetFields(); }}
        onOk={handleEditSubmit}
        okText="保存"
        cancelText="取消"
        confirmLoading={editSaving}
        width={600}
        destroyOnClose
      >
        <Form autoComplete="off" form={editForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item
            name="supplierName"
            label="供应商名称"
            rules={[{ required: true, message: '请输入供应商名称' }]}
          >
            <Input placeholder="请输入供应商企业名称" disabled={editingSupplier?.cooperationStatus === 'approved'} />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="supplierNo"
                label={
                  <span>
                    供应商编号&nbsp;
                    <Tooltip title="填写供应商编号可以申请合作">
                      <InfoCircleOutlined style={{ color: '#faad14' }} />
                    </Tooltip>
                  </span>
                }
              >
                <Input placeholder="供应商公司编号（选填）" disabled={editingSupplier?.cooperationStatus === 'approved'} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="shortName" label="简称">
                <Input placeholder="供应商简称（选填）" />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="contactPerson" label="联系人">
                <Input placeholder="联系人姓名" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="contactPhone" label="联系电话">
                <Input placeholder="联系电话" />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="email" label="电子邮箱">
            <Input placeholder="电子邮箱（选填）" />
          </Form.Item>
          <Row gutter={16}>
            <Col span={8}>
              <Form.Item name="province" label="省">
                <Select placeholder="省" allowClear showSearch options={getProvinceOptions()}
                  onChange={() => editForm.setFieldsValue({ city: undefined, district: undefined })} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="city" label="市">
                <Select placeholder="市" allowClear showSearch options={getCityOptions(editProvince)}
                  onChange={() => editForm.setFieldsValue({ district: undefined })} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="district" label="区">
                <Select placeholder="区/县" allowClear showSearch options={getDistrictOptions(editProvince, editCity)} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="address" label="详细地址">
            <Input.TextArea placeholder="详细地址（选填）" rows={2} />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="accountName" label="账户名称" extra="默认同步供应商企业信息中维护的银行信息；手动修改后停止自动同步">
                <Input placeholder="收款账户名称（公司名/姓名）" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="bankName" label="开户银行">
                <Input placeholder="如：中国工商银行" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="branchName" label="支行名称">
                <Input placeholder="如：城东支行" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="bankAccountNo" label="银行账户">
                <Input placeholder="银行卡号" />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="remark" label="备注">
            <Input.TextArea placeholder="备注信息（选填）" rows={2} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 终止合作确认弹窗 */}
      <Modal
        title={
          <Space>
            <StopOutlined style={{ color: '#ff4d4f' }} />
            <span>申请终止合作</span>
          </Space>
        }
        open={terminateModalVisible}
        onCancel={() => { setTerminateModalVisible(false); terminateForm.resetFields(); }}
        onOk={handleTerminateSubmit}
        okText="确认发送申请"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        width={480}
      >
        <div style={{
          padding: '12px 16px', background: '#fff2e8',
          border: '1px solid #ffbb96', borderRadius: 6, marginBottom: 16, marginTop: 8,
        }}>
          终止合作需要供应商确认后方可生效。生效后供应商信息将保留，但双方数据联动将终止。
        </div>
        <Form autoComplete="off" form={terminateForm} layout="vertical">
          <Form.Item name="supplierName" label="终止对象">
            <Input disabled />
          </Form.Item>
        </Form>
      </Modal>

      {/* 合作链接弹窗 */}
      <Modal
        title={
          <Space>
            <LinkOutlined style={{ color: '#1890ff' }} />
            <span>合作邀约链接</span>
          </Space>
        }
        open={linkModalVisible}
        onCancel={() => setLinkModalVisible(false)}
        footer={[
          <Button key="close" onClick={() => setLinkModalVisible(false)}>关闭</Button>,
          <Button
            key="copy"
            type="primary"
            icon={<CopyOutlined />}
            onClick={copyLink}
            style={{ border: 'none', background: 'linear-gradient(135deg, #1890ff 0%, #096dd9 100%)' }}
          >
            复制链接
          </Button>,
        ]}
        width={560}
      >
        <div style={{
          padding: '12px 16px', background: '#e6f7ff',
          border: '1px solid #91d5ff', borderRadius: 6, marginBottom: 16, marginTop: 8,
        }}>
          将该链接发送给供应商，供应商打开链接确认后即可建立合作关系。
          合作成功后供应商将自动出现在此列表中。
        </div>
        <div style={{
          padding: '16px 20px', background: '#fafafa',
          border: '1px solid #d9d9d9', borderRadius: 8,
          wordBreak: 'break-all', fontSize: 13,
          fontFamily: 'monospace', color: '#1890ff',
        }}>
          {generatedLink}
        </div>
      </Modal>

      {/* 显示字段控制弹窗（统一卡片式+拖动排序） */}
      <FieldConfigModal
        open={fieldConfigVisible}
        fields={ALL_FIELDS}
        order={fieldOrder}
        visibility={fieldVisibility}
        onCancel={() => setFieldConfigVisible(false)}
        onSave={(o, v) => { setFieldOrder(o); setFieldVisibility(v); saveFieldConfig(o, v); setFieldConfigVisible(false); message.success('已保存'); }}
      />

      {/* 货品列表弹窗 */}
      <Modal
        title={<span><ShoppingCartOutlined style={{ marginRight: 8 }} />{productListSupplier} - 成品列表</span>}
        open={productListVisible}
        onCancel={() => { setProductListVisible(false); handlePlReset(); }}
        footer={<div style={{ textAlign: 'right' }}><Button onClick={() => { setProductListVisible(false); handlePlReset(); }}>关闭</Button></div>}
        width={960}
        destroyOnClose
      >
        {/* 搜索栏 */}
        <div style={{ background: '#fafafa', border: '1px solid #f0f0f0', borderRadius: 8, padding: '12px 16px', marginBottom: 12 }}>
          <Row gutter={[12, 10]} align="middle">
            <Col xs={12} sm={6}>
              <Input
                placeholder="商品编码"
                value={plInputCode}
                onChange={(e) => setPlInputCode(e.target.value)}
                onPressEnter={handlePlSearch}
                allowClear
                size="small"
              />
            </Col>
            <Col xs={12} sm={6}>
              <Input
                placeholder="款式编码"
                value={plInputStyleCode}
                onChange={(e) => setPlInputStyleCode(e.target.value)}
                onPressEnter={handlePlSearch}
                allowClear
                size="small"
              />
            </Col>
            <Col xs={12} sm={5}>
              <Input
                placeholder="品牌"
                value={plInputBrand}
                onChange={(e) => setPlInputBrand(e.target.value)}
                onPressEnter={handlePlSearch}
                allowClear
                size="small"
              />
            </Col>
            <Col xs={12} sm={7}>
              <Space size={2} style={{ flexWrap: 'nowrap' }}>
                <span style={{ color: '#666', fontSize: 12, whiteSpace: 'nowrap' }}>基础售价</span>
                <Input
                  placeholder="最低"
                  value={plInputPriceMin}
                  onChange={(e) => setPlInputPriceMin(e.target.value)}
                  onPressEnter={handlePlSearch}
                  allowClear
                  size="small"
                  style={{ width: 72 }}
                />
                <span style={{ color: '#999' }}>~</span>
                <Input
                  placeholder="最高"
                  value={plInputPriceMax}
                  onChange={(e) => setPlInputPriceMax(e.target.value)}
                  onPressEnter={handlePlSearch}
                  allowClear
                  size="small"
                  style={{ width: 72 }}
                />
              </Space>
            </Col>
            <Col xs={12} sm={6}>
              <Select
                placeholder="商品状态"
                value={plInputStatus || undefined}
                onChange={(v) => setPlInputStatus(v || '')}
                allowClear
                size="small"
                style={{ width: '100%' }}
              >
                <Select.Option value="在售">在售</Select.Option>
                <Select.Option value="开发">开发</Select.Option>
                <Select.Option value="预售">预售</Select.Option>
                <Select.Option value="停产">停产</Select.Option>
                <Select.Option value="下架">下架</Select.Option>
              </Select>
            </Col>
            <Col xs={12} sm={6}>
              <Space>
                <Button type="primary" size="small" icon={<SearchOutlined />} onClick={handlePlSearch}>查询</Button>
                <Button size="small" icon={<ReloadOutlined />} onClick={handlePlReset}>重置</Button>
                <Button type="primary" size="small" icon={<CopyOutlined />} disabled={plSelected.length === 0}
                  style={{ color: '#fff' }}
                  onClick={handleCopySupplierProducts}>复制供应商货品{plSelected.length ? `(${plSelected.length})` : ''}</Button>
              </Space>
            </Col>
          </Row>
        </div>
        <Table
          bordered
          dataSource={plFilteredData}
          rowKey={(r) => r.key || r.productCode || r.styleCode || Math.random().toString()}
          rowSelection={{ selectedRowKeys: plSelected, onChange: (keys) => setPlSelected(keys) }}
          pagination={{
            current: plPage,
            pageSize: plPageSize,
            total: plFilteredData.length,
            showSizeChanger: true,
            showQuickJumper: true,
            pageSizeOptions: ['10', '20', '50', '100'],
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
            onChange: (page, pageSize) => { setPlPage(page); setPlPageSize(pageSize); },
          }}
          size="small"
          locale={{ emptyText: <Text type="secondary">该供应商暂无匹配的成品</Text> }}
          columns={[
            { title: '商品编码', dataIndex: 'productCode', key: 'productCode', width: 100,
              render: (v: string) => v ? <Tag color="blue">{v}</Tag> : '-' },
            { title: '款式编码', dataIndex: 'styleCode', key: 'styleCode', width: 100 },
            { title: '商品简称', dataIndex: 'shortName', key: 'shortName', width: 120,
              render: (v: string) => v || '-' },
            { title: '颜色', dataIndex: 'color', key: 'color', width: 80,
              render: (v: string) => v || '-' },
            { title: '规格', dataIndex: 'spec', key: 'spec', width: 100,
              render: (v: string) => v || '-' },
            { title: '品牌', dataIndex: 'brand', key: 'brand', width: 80,
              render: (v: string) => v || '-' },
            { title: '基础售价', dataIndex: 'suggestedPrice', key: 'suggestedPrice', width: 100, align: 'right' as const,
              render: (v: any) => {
                const n = Number(v);
                return n && !Number.isNaN(n) ? <Text strong style={{ color: '#52c41a' }}>¥{n.toFixed(2)}</Text> : '-';
              } },
            { title: '商品状态', dataIndex: 'productStatus', key: 'productStatus', width: 90,
              render: (v: string) => {
                const map: Record<string, { color: string; text: string }> = {
                  '在售': { color: 'success', text: '在售' },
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

      {/* 付货款弹窗：付款金额 + 付款银行账户 + 付款截图（点击/粘贴） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />付货款{payTarget ? ` - ${payTarget.supplierName}` : ''}</span>}
        open={payModalVisible}
        onCancel={() => setPayModalVisible(false)}
        onOk={handlePaySubmit}
        okText="确认付款"
        cancelText="取消"
        width={780}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>付款金额（元）*</Text>
            <InputNumber style={{ width: '100%' }} min={0.01} precision={2} addonBefore="¥" placeholder="请输入付款金额"
              value={payAmount} onChange={(v) => setPayAmount(v === null ? null : Number(v))} />
          </div>
          <div>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>付款银行账户 *</Text>
            <Select showSearch style={{ width: '100%' }} placeholder="选择付款银行账户（输入可检索）" value={payBank || undefined}
              onChange={(v) => setPayBank(v)} filterOption={filterBankAccountOption}
              options={buildBankAccountOptions(bankAccounts, bank => String(bank.key || ''))}
            />
          </div>
          {isAccountingMode(getDataOwner()) && (
            <div>
              <div style={{ display: 'flex', gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <Text strong style={{ display: 'block', marginBottom: 6 }}>借方科目</Text>
                  <Select showSearch style={{ width: '100%' }} value={payDebit} onChange={v => setPayDebit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
                </div>
                <div style={{ flex: 1 }}>
                  <Text strong style={{ display: 'block', marginBottom: 6 }}>贷方科目</Text>
                  <Select showSearch style={{ width: '100%' }} value={payCredit} onChange={v => setPayCredit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
                </div>
              </div>
              <div style={{ marginTop: 8, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>
                说明与处理逻辑：确认付款后系统按借/贷科目自动在「会计账薄-会计分录」生成 2 条分录（借：{payDebit}、贷：{payCredit}，金额同付款金额），并在付款账户的银行明细中新增一条支出明细；摘要自动写明应付账款对应的供应商名称。借/贷科目均可手动修改。仅「会计账薄」开关开启时生效。
              </div>
            </div>
          )}
          <div>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>付款截图（点击选择或粘贴）</Text>
            <input ref={payShotInputRef} type="file" accept="image/*" style={{ display: 'none' }}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) handlePayShotFile(f); e.target.value = ''; }} />
            {payShot ? (
              <div style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={payShot} width={120} height={90} style={{ objectFit: 'cover', borderRadius: 4 }} />
                <Button size="small" danger style={{ position: 'absolute', top: -10, right: -10 }} onClick={() => setPayShot('')}>删除</Button>
              </div>
            ) : (
              <div onClick={() => payShotInputRef.current?.click()}
                style={{ border: '1px dashed #d9d9d9', borderRadius: 6, padding: '18px 0', textAlign: 'center', color: '#8c8c8c', cursor: 'pointer' }}>
                <PictureOutlined style={{ marginRight: 6 }} />点击选择图片或粘贴截图
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* 申请付款弹窗（供应商货款 → 财务管理-付款申请） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />申请付款{applyPayTarget ? ` - ${applyPayTarget.supplierName}` : ''}</span>}
        open={applyPayVisible}
        onCancel={() => { setApplyPayVisible(false); setApplyPayTarget(null); setApplyPayAmount(null); }}
        onOk={handleApplyPaySubmit}
        okText="提交申请"
        cancelText="取消"
        width={520}
      >
        {applyPayTarget && (
          <div>
            <Descriptions column={1} size="small" bordered style={{ marginBottom: 12 }}>
              <Descriptions.Item label="账户名称">{applyPayTarget.accountName || '—'}</Descriptions.Item>
              <Descriptions.Item label="开户银行">{applyPayTarget.bankName || '—'}</Descriptions.Item>
              <Descriptions.Item label="支行名称">{applyPayTarget.branchName || '—'}</Descriptions.Item>
              <Descriptions.Item label="银行账户">{applyPayTarget.bankAccountNo ? <span style={{ fontFamily: 'monospace' }}>{applyPayTarget.bankAccountNo}</span> : '—'}</Descriptions.Item>
            </Descriptions>
            {(!applyPayTarget.accountName || !applyPayTarget.bankAccountNo) && (
              <div style={{ marginBottom: 12, padding: '6px 10px', background: '#fffbe6', border: '1px solid #ffe58f', borderRadius: 4, fontSize: 12, color: '#874d00' }}>供应商银行账户信息不完整，请先点击「编辑」补充后再申请</div>
            )}
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>请求付款金额 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <InputNumber style={{ width: '100%' }} min={0} precision={2} prefix="¥" placeholder="请输入请求付款金额"
              value={applyPayAmount} onChange={v => setApplyPayAmount(v === null ? null : v)} />
            {isAccountingMode(getDataOwner()) && (
              <>
                <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
                  <div style={{ flex: 1 }}>
                    <Text strong style={{ display: 'block', marginBottom: 6 }}>借方科目</Text>
                    <Select showSearch style={{ width: '100%' }} value={applyDebit} onChange={v => setApplyDebit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <Text strong style={{ display: 'block', marginBottom: 6 }}>贷方科目</Text>
                    <Select showSearch style={{ width: '100%' }} value={applyCredit} onChange={v => setApplyCredit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
                  </div>
                </div>
                <div style={{ marginTop: 8, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>
                  说明与处理逻辑：借/贷科目随申请单保存（默认借：应付账款、贷：银行存款），待审核通过且出纳支付后，系统按此科目在「会计账薄-会计分录」生成 2 条分录（摘要写明供应商名称），并在付款账户的银行明细中新增一条支出明细。科目均可手动修改。仅「会计账薄」开关开启时生效。
                </div>
              </>
            )}
            <div style={{ marginTop: 12, fontSize: 11, color: '#999' }}>提交后进入「财务管理-收/付申请」待审核；出纳支付后写入银行明细、日常记账与已付货款明细</div>
          </div>
        )}
      </Modal>

      {/* 已付货款明细弹窗：付款台账 + 重算修复 */}
      <Modal
        title={<span style={{ color: PRIMARY }}><WalletOutlined style={{ marginRight: 8 }} />已付货款明细{payDetailSupplier ? ` - ${payDetailSupplier.supplierName}` : ''}</span>}
        open={payDetailVisible}
        onCancel={() => { setPayDetailVisible(false); setPayDetailSupplier(null); }}
        footer={[
          <Button key="repair" icon={<ReloadOutlined />} onClick={() => { void (async () => { await reloadPaySummary(); message.success('已从服务端重新加载采购付款统计'); })(); }}>刷新统计</Button>,
          <Button key="close" type="primary" onClick={() => { setPayDetailVisible(false); setPayDetailSupplier(null); }}>关闭</Button>,
        ]}
        width={860}
      >
        <Table
          bordered
          size="small"
          rowKey={(r: any) => r.key}
          dataSource={supplierPayStatsOf(payDetailSupplier)?.paymentRecords || []}
          pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
          locale={{ emptyText: '暂无付款记录' }}
          columns={[
            { title: '付款日期', dataIndex: 'payDate', key: 'payDate', width: 150, align: 'center' as const },
            { title: '付款金额(元)', dataIndex: 'amount', key: 'amount', width: 110, align: 'right' as const, render: (v: number) => <Text strong style={{ color: '#f5222d' }}>¥{Number(v || 0).toFixed(2)}</Text> },
            { title: '付款账户', dataIndex: 'bankAccount', key: 'bankAccount', width: 200, align: 'center' as const,
              render: (t: string, r: any) => {
                if (!t) return '-';
                // 账户名称 + 开户银行 + 脱敏银行账号（前后各留 4 位）；优先读台账留存值，回退实时回查银行账户
                const acc = bankAccounts.find((b: any) => (b.name || b.shortName || '') === t);
                const bank = r.bankName || acc?.bankName || '';
                const branch = !r.bankName && acc?.branchName ? `(${acc.branchName})` : '';
                const no = String(r.bankAccountNo || acc?.bankAccountNo || '').replace(/\s/g, '');
                const masked = no.length <= 8 ? no : `${no.slice(0, 4)} **** **** ${no.slice(-4)}`;
                return (
                  <div style={{ lineHeight: '18px' }}>
                    <div><Text strong>{t}</Text></div>
                    {(bank || masked) && <div style={{ color: '#8c8c8c', fontSize: 12 }}>{bank}{branch}{masked ? ` ${masked}` : ''}</div>}
                  </div>
                );
              } },
            { title: '操作人', dataIndex: 'operator', key: 'operator', width: 90, align: 'center' as const, render: (t: string) => t || '-' },
            { title: '付款截图', dataIndex: 'screenshot', key: 'screenshot', width: 90, align: 'center' as const, render: (t: string) => t ? <Image src={t} width={36} height={36} style={{ objectFit: 'cover', borderRadius: 4 }} /> : '-' },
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
                    setRevokePayTarget(r); setRevokeReason('');
                  }}
                >撤销支付</Button>
              ),
            },
          ]}
        />
      </Modal>

      {/* 撤销支付二次确认：仅主账号管理员可操作，联动回退所有关联账目 */}
      <Modal
        title={<span style={{ color: '#cf1322' }}><RollbackOutlined style={{ marginRight: 8 }} />确认撤销支付</span>}
        open={!!revokePayTarget}
        onCancel={() => { if (!revokeSubmitting) { setRevokePayTarget(null); setRevokeReason(''); } }}
        onOk={() => { void handleRevokePayment(); }}
        okText="确认撤销支付"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: revokeSubmitting }}
        cancelButtonProps={{ disabled: revokeSubmitting }}
        maskClosable={!revokeSubmitting}
        width={560}
        destroyOnClose
      >
        {revokePayTarget && (
          <>
            <Alert
              type="warning"
              showIcon
              message="撤销后其他账目会一起回退，请确认这是误操作记录"
              description="银行出账流水会作废并恢复账户余额；日常记账凭证会作废；会计分录会生成反向冲红分录；供应商已付货款台账会移出统计；原付款申请会标记为“已撤销”并移出待支付队列。原操作记录会保留作废痕迹，不会物理删除。如需重新付款，请在收/付申请的“已撤销”页签中显式恢复。"
              style={{ marginBottom: 14 }}
            />
            <Descriptions bordered column={1} size="small" labelStyle={{ width: 110, fontWeight: 600 }}>
              <Descriptions.Item label="供应商">{payDetailSupplier?.supplierName || revokePayTarget.supplierName || '—'}</Descriptions.Item>
              <Descriptions.Item label="付款金额">
                <Text strong type="danger">¥{Number(revokePayTarget.amount || 0).toFixed(2)}</Text>
              </Descriptions.Item>
              <Descriptions.Item label="付款时间">{revokePayTarget.payDate || revokePayTarget.createdAt || '—'}</Descriptions.Item>
              <Descriptions.Item label="付款账户">{revokePayTarget.bankAccount || '—'}</Descriptions.Item>
              {revokePayTarget.requestNo && <Descriptions.Item label="付款申请">{revokePayTarget.requestNo}</Descriptions.Item>}
            </Descriptions>
            <div style={{ marginTop: 14 }}>
              <Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>撤销原因（选填，会记录到作废痕迹中）</Text>
              <Input.TextArea
                rows={3}
                value={revokeReason}
                onChange={e => setRevokeReason(e.target.value)}
                placeholder="例如：误选了旧付款申请，实际应支付另一张申请"
                maxLength={200}
                showCount
              />
            </div>
          </>
        )}
      </Modal>

      {/* 订单占用明细弹窗：显示该供应商所有已推送未发货订单 */}
      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />订单占用明细{occSupplier ? ` - ${occSupplier.supplierName}` : ''}</span>}
        open={occVisible}
        onCancel={() => setOccVisible(false)}
        footer={<Button key="close" type="primary" onClick={() => setOccVisible(false)}>关闭</Button>}
        width={780}
      >
        <Table
          bordered
          size="small"
          rowKey={(r: any) => r.key}
          dataSource={getOccupationOrders(occSupplier)}
          pagination={false}
          locale={{ emptyText: '暂无占用订单' }}
          columns={[
            { title: '订单编号', dataIndex: 'id', key: 'id', width: 160, align: 'center' as const },
            { title: '货品明细', key: 'detail', width: 280, render: (_: any, r: any) => (
              <Text ellipsis style={{ maxWidth: 260 }}>{(r.items || []).map((x: any) => `${x.shortName}${x.color ? '-' + x.color : ''}${x.spec ? '-' + x.spec : ''}×${x.quantity}`).join('，')}</Text>
            ) },
            { title: '订单金额', dataIndex: 'totalAmount', key: 'totalAmount', width: 120, align: 'right' as const,
              render: (v: number) => <Text strong style={{ color: '#f5222d' }}>¥{Number(v || 0).toFixed(2)}</Text> },
            { title: '推送时间', dataIndex: 'pushTime', key: 'pushTime', width: 160, align: 'center' as const },
          ]}
          summary={(data) => {
            const arr = Array.from(data);
            const total = arr.reduce((sum: number, r: any) => sum + (Number(r.totalAmount) || 0), 0);
            return <Table.Summary.Row><Table.Summary.Cell index={0} colSpan={2} align="right"><Text strong>占用合计</Text></Table.Summary.Cell><Table.Summary.Cell index={2} align="right"><Text strong style={{ color: '#f5222d' }}>¥{total.toFixed(2)}</Text></Table.Summary.Cell><Table.Summary.Cell index={3}><Text type="secondary">{arr.length} 笔</Text></Table.Summary.Cell></Table.Summary.Row>;
          }}
        />
      </Modal>

      {/* 截止应付欠款查询：账单截止日+付款截止日双时间筛选，旧欠残留/时点余额双模式 */}
      <AsOfDebtModal
        open={asOfOpen}
        onClose={() => setAsOfOpen(false)}
        title="截止应付欠款查询"
        nameLabel="供应商"
        debtLabel="截止应付欠款(元)"
        billLabel="采购账单"
        payLabel="付款"
        names={dataSource.map(s => s.supplierName)}
        bills={{
          list: asOfData.bills,
          name: (b: any) => String(b?.supplier || b?.supplierName || '').trim(),
          date: (b: any) => String(b?.date || b?.createTime || ''),
          amount: (b: any) => Number(b?.totalAmount) || 0,
          no: (b: any) => b?.outboundNo || b?.no || '',
        }}
        pays={{
          list: asOfData.pays,
          name: (p: any) => String(p?.supplierName || '').trim(),
          date: (p: any) => String(p?.payDate || p?.createdAt || ''),
          amount: (p: any) => Number(p?.amount) || 0,
          no: (p: any) => p?.key || '',
        }}
      />

      {/* 供应商邀约合作受理弹窗：显示邀约公司信息，同意后立即建立合作 */}
      <Modal
        title={<span><TeamOutlined style={{ marginRight: 8, color: '#1890ff' }} />供应商合作邀约</span>}
        open={!!invitePayload}
        onCancel={() => setInvitePayload(null)}
        footer={[
          <Button key="reject" danger onClick={handleRejectInvite}>拒绝</Button>,
          <Button key="accept" type="primary" icon={<CheckCircleOutlined />} onClick={handleAcceptInvite}>
            同意合作
          </Button>,
        ]}
        width={560}
      >
        {invitePayload && (
          <Space direction="vertical" size={12} style={{ width: '100%', marginTop: 8 }}>
            <Descriptions column={1} bordered size="small">
              <Descriptions.Item label="公司名称">{inviteSupplier?.companyName || '（未找到对应注册账号）'}</Descriptions.Item>
              <Descriptions.Item label="公司编号">{invitePayload.no}</Descriptions.Item>
              <Descriptions.Item label="联系人">{inviteSupplier?.contactPerson || '-'}</Descriptions.Item>
              <Descriptions.Item label="联系电话">{inviteSupplier?.phone || '-'}</Descriptions.Item>
              {invitePayload.bind === 1 && (
                <Descriptions.Item label="合作负责人">合作建立后绑定供应商负责人「{invitePayload.salesmanName || invitePayload.salesman}」</Descriptions.Item>
              )}
            </Descriptions>
            <Alert
              type="info"
              showIcon
              message="同意后将与该供应商立即建立合作关系并加入供应商列表；如列表中已有相同公司编号/名称的供应商，将自动更新该条目。"
            />
          </Space>
        )}
      </Modal>
    </div>
  );
};

export default PurchaserSupplierList;
