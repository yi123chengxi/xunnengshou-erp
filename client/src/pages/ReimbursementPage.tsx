import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Card, Table, Button, Space, message, Typography, Modal, Input, InputNumber, DatePicker,
  Row, Col, Select, Tag, Statistic, Empty, Image, Tabs, Badge, Popconfirm, Tooltip, Progress,
} from 'antd';
import {
  PlusOutlined, DeleteOutlined, EditOutlined, CheckOutlined, CloseOutlined,
  DollarOutlined, PictureOutlined, SnippetsOutlined,
  FileTextOutlined, SearchOutlined, MergeCellsOutlined,
  ClockCircleOutlined, CheckCircleOutlined, ExclamationCircleOutlined,
  DownloadOutlined, EyeOutlined, PrinterOutlined, WalletOutlined, SettingOutlined, RedoOutlined,
  BarChartOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { safeSetItem } from '../utils/storageQuota';
import { declareShrink } from '../utils/shrinkRegistry';
import { flushDatasetUpload } from '../utils/serverSync';
import { hydrateGenericRecord, syncGenericRecordChanges } from '../utils/genericRecordApi';
import { readFreshDataset } from '../utils/dataStore';
import { compressImageFile } from '../utils/imageCompress';
import { absoluteImageUrl, prepareImageDataUrl, uploadImage } from '../utils/imageSpace';
import { isReceivingQrDataUrl, isReceivingQrImageValue, storeReceivingQrSnapshot } from '../utils/receivingAccountImage';
import type { ReceivingQrSnapshot } from '../utils/receivingAccountImage';
import { fetchReimbursementReceivingImage } from '../utils/reimbursementReceivingImage';
import { readClipboardImage, imageFileFromPasteEvent, clipboardImageFailureText } from '../utils/clipboard';
import { getSessionOwner } from '../utils/dataOwner';
import { isAccountingMode, pushBankTransaction, voidBankTransactions, writeAutoEntries, loadSubjectOptions, subjectFilterOption } from '../utils/accountingBridge';
import { escapeHtml, safeImageUrl } from '../utils/printSafe';
import { nextDailyVoucherNo } from '../utils/dailyVoucherNo';
import { fetchAnalyticsSources } from '../utils/analyticsApi';
import { buildBankAccountOptions, filterBankAccountOption } from '../utils/bankAccountDisplay';
import { loadBankAccountsAsync, readLocalBankAccounts } from '../utils/bankAccountSource';
import { reimByCreatedDesc, reimByCreatedAsc } from '../utils/reimbursementSort';
import { reconcilePaidReimbursementsFromBank, reimbursementPaymentSourceKey } from '../utils/reimbursementPayment';

const { Text, Title } = Typography;
const PRIMARY = '#1e4a7e';
const EChartsLite = React.lazy(() => import('../components/EChartsLite'));
const chartMoney = (value: number) => Math.abs(value) >= 10000 ? `${(value / 10000).toFixed(1)}万` : String(Math.round(value));

// 记账凭证表格单元格样式
const voucherTdHead: React.CSSProperties = {
  border: '1px solid #e8e8e8', padding: '8px 12px', background: '#f5f7fa',
  fontWeight: 600, fontSize: 13, color: '#5a6d85', width: 100, whiteSpace: 'nowrap',
};
const voucherTd: React.CSSProperties = {
  border: '1px solid #e8e8e8', padding: '8px 12px', fontSize: 13,
};

// 报销分类
const EXPENSE_CATEGORIES = [
  '差旅费', '交通费', '餐饮费', '办公用品', '通讯费', '招待费', '培训费', '维修费', '其他费用',
].map(v => ({ label: v, value: v }));

// 报销主分类（审核通过时选择，写入日常记账的分类字段）
const MAIN_EXPENSE_CATEGORIES = [
  '销售费用', '管理费用', '财务费用',
].map(v => ({ label: v, value: v }));

// 状态标签颜色
const STATUS_MAP: Record<string, { color: string; text: string }> = {
  pending_review: { color: 'orange', text: '待审核' },
  approved: { color: 'blue', text: '已通过' },
  rejected: { color: 'red', text: '已拒绝' },
  pending_payment: { color: 'cyan', text: '待支付' },
  paid: { color: 'green', text: '已支付' },
  cancelled: { color: 'default', text: '已取消' },
};

// 数据所有者：子账号必须归到企业主账号（与 serverSync / 服务端 syncGuard 同口径）。
// 不能退化成「自己的用户名」——那会让同一个企业的报销单分散在各账号独立键里，
// 表现为「主账号/负责人/其他子账号都看不到别人申请的单」。
const getDataOwner = (): string => getSessionOwner();

const parseArray = <T,>(raw: string | null | undefined): T[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

// 本人垫付收款账户：每个子账号独立账户库（存储键按当前登录账号区分）
const getRecvAccountKey = (): string => `receiving_accounts_${localStorage.getItem('username') || getDataOwner() || 'admin'}`;
// 合并本浏览器所有账号的收款账户库（审核/查看其他子账号单据时解析展示用）
const loadAllReceivingAccounts = (): any[] => {
  const out: any[] = []; const seen = new Set<string>();
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith('receiving_accounts_')) continue;
    try {
      (JSON.parse(localStorage.getItem(k) || '[]') as any[]).forEach(r => { if (r && r.key && !seen.has(r.key)) { seen.add(r.key); out.push(r); } });
    } catch { /* ignore */ }
  }
  return out;
};

// 当前用户名
const getCurrentUser = (): string => localStorage.getItem('username') || '';

// 显示姓名
const getDisplayName = (username?: string): string => {
  const name = username || getCurrentUser();
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const u = users.find((x: any) => x.username === name);
    if (u?.displayName || u?.contactPerson || u?.name) return u.displayName || u.contactPerson || u.name;
  } catch { /* ignore */ }
  return name;
};

// 获取当前用户的分组名称（部门）
// 从账号管理的 accounts_<owner> 存储中读取当前用户的 group 字段
const getCurrentGroup = (): string => {
  try {
    const username = getCurrentUser();
    const owner = getDataOwner();
    const accounts = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]');
    const acc = accounts.find((a: any) => a.username === username);
    return acc?.group || '';
  } catch { /* ignore */ }
  return '';
};

// 报销单接口
interface ReimbursementRecord {
  key: string;
  reimbursementNo: string;    // 报销编号（自动生成，如 BX20261004001）
  title: string;              // 报销标题
  category: string;           // 费用分类
  amount: number;             // 报销金额
  description: string;        // 费用说明
  applicant: string;          // 申请人用户名
  applicantName: string;      // 申请人姓名
  department?: string;        // 部门（子账号分组名称）
  applyDate: string;          // 申请日期
  status: string;             // 状态
  receipts: string[];         // 发票/收据图片
  // 审核信息
  financeReviewer?: string;
  financeReviewDate?: string;
  financeComment?: string;
  mainCategory?: string;      // 审核时选择的主分类（销售费用/管理费用/财务费用）
  // 支付信息
  payDate?: string;
  payBankAccount?: string;
  payBankKey?: string;
  payBankName?: string;
  payScreenshots?: string[];  // 支付截图
  payBatchKey?: string;       // 关联支付批次
  payOperator?: string;       // 支付操作人
  payRemark?: string;
  // 来源信息
  source?: string;            // 来源标识：'daily_book' 表示日常记账自动生成
  sourceBookKey?: string;     // 关联的日常记账记录key
  receivingAccount?: string;  // 收款账户（支付宝/银行账户/收款码）
  // 收款账户快照：审核/支付端在另一浏览器或账户库已删时仍能展示账户信息
  receivingAccountName?: string;
  receivingAccountNo?: string;
  receivingAccountType?: string;
  receivingAccountBank?: string;
  receivingAccountImage?: string;
  receivingAccountImageId?: string;
  createdAt: string;
  updatedAt: string;
}

// 生成报销编号：BX + 日期 + 序号
const generateReimbursementNo = (list: ReimbursementRecord[]): string => {
  const now = dayjs();
  const prefix = `BX${now.format('YYYYMMDD')}`;
  // 找出当天已有的报销单，计算下一个序号
  const todayNos = list
    .filter(r => r.reimbursementNo && r.reimbursementNo.startsWith(prefix))
    .map(r => {
      const seq = parseInt(r.reimbursementNo.slice(-3), 10);
      return isNaN(seq) ? 0 : seq;
    });
  const nextSeq = todayNos.length > 0 ? Math.max(...todayNos) + 1 : 1;
  return `${prefix}${String(nextSeq).padStart(3, '0')}`;
};

// 支付批次接口
interface PaymentBatch {
  key: string;
  applicant: string;
  applicantName: string;
  totalAmount: number;
  recordKeys: string[];
  bankAccount: string;
  bankName: string;
  screenshots: string[];
  payDate: string;
  operator: string;
  remark: string;
}

/**
 * 收款码展示/补查：
 * - 优先显示报销单快照或本地账户库图片；
 * - 新/旧 Base64 图片自动搬到图片空间；
 * - 历史单据没有快照时，从服务端按申请人账户库补查一次。
 */
const ReceivingCodeImage: React.FC<{
  record: ReimbursementRecord;
  sourceImage?: string;
  sourceImageId?: string;
  accountName?: string;
  size?: number;
  onResolved: (
    record: ReimbursementRecord,
    snapshot: ReceivingQrSnapshot,
    meta?: { type?: string; name?: string; account?: string; bankName?: string },
  ) => void;
}> = ({ record, sourceImage = '', sourceImageId = '', accountName = '', size = 52, onResolved }) => {
  const [failed, setFailed] = useState(false);
  const [fetching, setFetching] = useState(!sourceImage);
  const resolvedRef = useRef(false);
  const runKeyRef = useRef('');

  useEffect(() => {
    const runKey = `${record.key}|${sourceImage}|${sourceImageId}`;
    if (runKeyRef.current === runKey) return;
    runKeyRef.current = runKey;
    if (resolvedRef.current && sourceImage) return;
    let alive = true;
    const run = async () => {
      let image = String(sourceImage || '').trim();
      let imageId = String(sourceImageId || '').trim();
      let meta: { type?: string; name?: string; account?: string; bankName?: string } | undefined;
      try {
        if (!image) {
          const remote = await fetchReimbursementReceivingImage(record.key);
          if (!remote?.image) {
            if (alive) { setFailed(true); setFetching(false); }
            return;
          }
          if (remote.type && remote.type !== '收款码') {
            if (alive) { setFailed(true); setFetching(false); }
            return;
          }
          meta = { type: remote.type, name: remote.name, account: remote.account, bankName: remote.bankName };
          image = remote.image;
          imageId = remote.imageId || '';
        }
        const stored = await storeReceivingQrSnapshot({
          image,
          imageId,
          accountKey: record.receivingAccount,
          accountName: accountName || record.receivingAccountName || record.applicantName,
          recordKey: record.key,
          recordName: record.title,
        });
        if (!stored.image) {
          if (alive) { setFailed(true); setFetching(false); }
          return;
        }
        if (alive && stored.image && !resolvedRef.current) {
          resolvedRef.current = true;
          onResolved(record, stored, meta);
        }
        if (alive) setFetching(false);
      } catch {
        if (alive) { setFailed(!sourceImage); setFetching(false); }
      }
    };
    void run();
    return () => { alive = false; };
  }, [record.key, record.title, record.receivingAccount, record.receivingAccountName, record.applicantName, sourceImage, sourceImageId, accountName, onResolved]);

  if (sourceImage) {
    return (
      <Image
        src={absoluteImageUrl(sourceImage)}
        width={size}
        height={size}
        style={{ objectFit: 'cover', borderRadius: 6, marginTop: 4, border: '1px solid #eee' }}
        preview={{ mask: '查看' }}
      />
    );
  }
  if (fetching) return <span style={{ display: 'block', fontSize: 11, color: '#999', marginTop: 3 }}>收款码加载中…</span>;
  return failed ? <span style={{ display: 'block', fontSize: 11, color: '#faad14', marginTop: 3 }}>收款码图片暂不可用</span> : null;
};

/** 报销管理页面：申请→审核→支付全流程 */
const ReimbursementPage: React.FC = () => {
  const [records, setRecords] = useState<ReimbursementRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(true);
  const [analyticsServerRecords, setAnalyticsServerRecords] = useState<ReimbursementRecord[]>([]);
  const [payments, setPayments] = useState<PaymentBatch[]>([]);
  const recordsRef = useRef<ReimbursementRecord[]>([]);
  const paymentsRef = useRef<PaymentBatch[]>([]);
  const hydrateInFlightRef = useRef<Promise<void> | null>(null);
  const hydrateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paymentBusyRef = useRef(false);
  const hydrationDoneRef = useRef(false);
  const legacyImageAttemptedRef = useRef<Set<string>>(new Set());
  const legacyImageMigrationRef = useRef(false);
  const [activeTab, setActiveTab] = useState(() => {
    const tab = new URLSearchParams(window.location.search).get('tab');
    return tab === 'review' || tab === 'payment' ? tab : 'my';
  });
  const [searchInput, setSearchInput] = useState('');
  const [searchApplied, setSearchApplied] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [dateRange, setDateRange] = useState<[dayjs.Dayjs | null, dayjs.Dayjs | null] | null>(null);
  const [dateRangeApplied, setDateRangeApplied] = useState<[string, string] | null>(null);
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  // 收款账户（与日常记账-本人垫付共用当前登录账号的独立账户库 receiving_accounts_<username>）
  const [receivingAccounts, setReceivingAccounts] = useState<any[]>([]);
  // 本浏览器全部账号收款账户合并列表（审核/查看其他子账号报销单时解析展示）
  const [allRecvAccounts, setAllRecvAccounts] = useState<any[]>([]);
  // 新增收款账户弹窗（与日常记账-本人垫付共用当前账号独立账户库）
  const [recvModalVisible, setRecvModalVisible] = useState(false);
  const [recvFormType, setRecvFormType] = useState<'支付宝' | '银行账户' | '收款码'>('支付宝');
  const [recvFormName, setRecvFormName] = useState('');
  const [recvFormAccount, setRecvFormAccount] = useState('');
  const [recvFormBank, setRecvFormBank] = useState('');
  const [recvFormImage, setRecvFormImage] = useState('');
  const [recvSaving, setRecvSaving] = useState(false);
  // 历史报销单没有收款码快照时，按单据 key 缓存服务端/本地补查到的图片
  const [resolvedRecvImages, setResolvedRecvImages] = useState<Record<string, { image: string; imageId?: string }>>({});
  const receivingAccountOptions = useMemo(() => receivingAccounts.map((r: any) => ({
    // 账号后紧跟账户类型（支付宝/银行账户/收款码），避免同名不同类账户混淆；银行名仍殿后
    label: `${r.type === '支付宝' ? '🟢' : r.type === '银行账户' ? '🏦' : '📱'} ${r.name} ${r.account} (${r.type})${r.bankName ? ` (${r.bankName})` : ''}`,
    value: r.key,
  })), [receivingAccounts]);

  // 新增/编辑弹窗
  const [applyVisible, setApplyVisible] = useState(false);
  const [editRecord, setEditRecord] = useState<ReimbursementRecord | null>(null);
  const [formTitle, setFormTitle] = useState('');
  const [formCategory, setFormCategory] = useState('');
  const [formAmount, setFormAmount] = useState<number | undefined>(undefined);
  const [formDescription, setFormDescription] = useState('');
  const [formReceipts, setFormReceipts] = useState<string[]>([]);
  const [formReceivingAccount, setFormReceivingAccount] = useState('');  // 收款账户

  // 审核弹窗
  const [reviewVisible, setReviewVisible] = useState(false);
  const [reviewRecord, setReviewRecord] = useState<ReimbursementRecord | null>(null);
  const [reviewAction, setReviewAction] = useState<'approve' | 'reject'>('approve');
  const [reviewComment, setReviewComment] = useState('');
  const [reviewMainCategory, setReviewMainCategory] = useState('');
  const [reviewDebit, setReviewDebit] = useState('');
  const [reviewCredit, setReviewCredit] = useState('银行存款');

  // 支付弹窗（单笔）
  const [payVisible, setPayVisible] = useState(false);
  const [payRecord, setPayRecord] = useState<ReimbursementRecord | null>(null);
  const [payBankKey, setPayBankKey] = useState('');
  const [payScreenshots, setPayScreenshots] = useState<string[]>([]);
  const [payRemark, setPayRemark] = useState('');

  // 合并支付弹窗
  const [batchPayVisible, setBatchPayVisible] = useState(false);
  const [batchApplicant, setBatchApplicant] = useState('');
  const [batchRecords, setBatchRecords] = useState<ReimbursementRecord[]>([]);
  const [batchBankKey, setBatchBankKey] = useState('');
  const [batchScreenshots, setBatchScreenshots] = useState<string[]>([]);
  const [batchRemark, setBatchRemark] = useState('');
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<string[]>([]);

  // 待支付表格内复选框勾选状态（按申请人分组）
  const [payCheckKeys, setPayCheckKeys] = useState<Record<string, string[]>>({});

  // 负责人设置（与收/付申请同逻辑）：待审核/待支付标签页
  const [tabManagers, setTabManagers] = useState<Record<string, string[]>>({ review: [], payment: [] });
  const [managerModalTab, setManagerModalTab] = useState<string | null>(null);
  const [managerSelectedUsers, setManagerSelectedUsers] = useState<string[]>([]);
  const managersKey = `reimbursement_managers_${getDataOwner()}`;
  const isAdmin = localStorage.getItem('isSubAccount') !== 'true';

  // 记账凭证弹窗
  const [voucherVisible, setVoucherVisible] = useState(false);
  const [voucherRecord, setVoucherRecord] = useState<ReimbursementRecord | null>(null);

  // 每页条数受控状态（修复 showSizeChanger 无效）
  const [pageSizeMy, setPageSizeMy] = useState(15);
  const [pageSizeReview, setPageSizeReview] = useState(15);
  const [pageSizePaid, setPageSizePaid] = useState(15);
  // 表格体滚动高度（动态测量，使横向滚动条固定在窗口底部）
  const [tableScrollY, setTableScrollY] = useState<number | string>('calc(100vh - 360px)');
  const tableWrapRef = useRef<HTMLDivElement>(null);

  const storageKey = `reimbursement_${getDataOwner()}`;
  const paymentKey = `reimbursement_payments_${getDataOwner()}`;

  useEffect(() => { recordsRef.current = records; }, [records]);
  useEffect(() => { paymentsRef.current = payments; }, [payments]);

  const loadLocalCache = useCallback(async () => {
    const [recordJson, paymentJson] = await Promise.all([
      readFreshDataset(storageKey),
      readFreshDataset(paymentKey),
    ]);
    if (recordJson !== null) {
      const rows = parseArray<ReimbursementRecord>(recordJson);
      recordsRef.current = rows;
      setRecords(rows);
    }
    if (paymentJson !== null) {
      const rows = parseArray<PaymentBatch>(paymentJson);
      paymentsRef.current = rows;
      setPayments(rows);
    }
    try {
      const mgrs = JSON.parse(localStorage.getItem(`reimbursement_managers_${getDataOwner()}`) || '{}');
      setTabManagers({ review: mgrs.review || [], payment: mgrs.payment || [] });
    } catch { /* ignore */ }
  }, [storageKey, paymentKey]);

  /**
   * 页面只把服务端记录快照放进 React/IndexedDB；localStorage 仅作能装下时的缓存。
   * 这样即使整表含历史图片超过 5MB，也不会再把页面清空或弹“本地存储空间不足”。
   */
  const hydrateFromServer = useCallback(async (showLoading = false, force = true): Promise<void> => {
    if (paymentBusyRef.current) return;
    if (hydrateInFlightRef.current) return hydrateInFlightRef.current;
    if (showLoading) setRecordsLoading(true);
    const task = (async () => {
      try {
        const [recordSnapshot, paymentSnapshot] = await Promise.all([
          hydrateGenericRecord(storageKey, force),
          hydrateGenericRecord(paymentKey, force),
        ]);
        let nextRecords = Array.isArray(recordSnapshot.list) ? recordSnapshot.list as ReimbursementRecord[] : [];
        const nextPayments = Array.isArray(paymentSnapshot.list) ? paymentSnapshot.list as PaymentBatch[] : [];

        // 历史修复：银行流水已经存在，但报销状态仍是 approved/pending_payment。
        // 只按来源键、支出方向和完全一致金额匹配，避免误把其他款项当成本报销。
        if (nextRecords.some(r => ['approved', 'pending_payment'].includes(String(r.status || '')))) {
          try {
            const bankKey = `pageData_finance_bank-account_${getDataOwner()}`;
            const bankSnapshot = await hydrateGenericRecord(bankKey, false);
            const repaired = reconcilePaidReimbursementsFromBank(nextRecords, bankSnapshot.list);
            if (repaired.upserts.length > 0) {
              const saved = await syncGenericRecordChanges(storageKey, { upserts: repaired.upserts });
              if (saved.ok) {
                nextRecords = repaired.records;
                message.info(`已根据银行流水恢复 ${saved.written} 笔报销的已支付状态`);
              }
            }
          } catch { /* 支付对账失败不影响正常查看 */ }
        }

        recordsRef.current = nextRecords;
        paymentsRef.current = nextPayments;
        setRecords(nextRecords);
        setPayments(nextPayments);
        hydrationDoneRef.current = true;
      } catch {
        // 断网时仍从 IndexedDB/localStorage 新鲜副本展示，不清空当前表格。
        await loadLocalCache();
        message.warning('报销数据暂时无法连接服务器，当前显示本机缓存');
      } finally {
        setRecordsLoading(false);
      }
    })().finally(() => {
      if (hydrateInFlightRef.current === task) hydrateInFlightRef.current = null;
    });
    hydrateInFlightRef.current = task;
    return task;
  }, [storageKey, paymentKey, loadLocalCache]);

  const scheduleHydrate = useCallback(() => {
    if (paymentBusyRef.current) return;
    if (hydrateTimerRef.current) clearTimeout(hydrateTimerRef.current);
    hydrateTimerRef.current = setTimeout(() => {
      hydrateTimerRef.current = null;
      void hydrateFromServer(false, false);
    }, 350);
  }, [hydrateFromServer]);

  useEffect(() => {
    void loadLocalCache().then(() => hydrateFromServer(true, true));
    const onVisible = () => { if (document.visibilityState === 'visible') scheduleHydrate(); };
    window.addEventListener('sync-data-updated', scheduleHydrate);
    window.addEventListener('focus', scheduleHydrate);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (hydrateTimerRef.current) clearTimeout(hydrateTimerRef.current);
      window.removeEventListener('sync-data-updated', scheduleHydrate);
      window.removeEventListener('focus', scheduleHydrate);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadLocalCache, hydrateFromServer, scheduleHydrate]);
  useEffect(() => {
    if (activeTab !== 'analytics') return;
    void fetchAnalyticsSources<{ reimbursements: ReimbursementRecord[] }>(['reimbursements'])
      .then(data => setAnalyticsServerRecords(data.reimbursements || []))
      .catch(() => { /* 保留上一次服务端统计结果 */ });
  }, [activeTab]);

  // 计算表格体滚动高度：使横向滚动条固定在窗口底部
  const calcTableScrollY = useCallback(() => {
    if (!tableWrapRef.current) return;
    const bodies = Array.from(tableWrapRef.current.querySelectorAll('.ant-table-body')) as HTMLElement[];
    bodies.forEach(body => {
      body.style.minHeight = '';
      body.style.height = '';
    });
    // Tabs 会保留其它标签页的 DOM；必须只测量当前激活页，否则会拿到隐藏表格的 0 高度。
    const activePane = tableWrapRef.current.querySelector('.ant-tabs-tabpane-active');
    const tableBody = (activePane?.querySelector('.ant-table-body')
      || tableWrapRef.current.querySelector('.ant-table-body')) as HTMLElement | null;
    if (!tableBody) return;
    const rect = tableBody.getBoundingClientRect();
    // 分页器、卡片底部内边距和页面底部留白都计入，避免最下方分页被窗口裁切。
    const paginationH = 96;
    const y = Math.max(140, Math.floor(window.innerHeight - rect.top - paginationH));
    setTableScrollY(prev => (typeof prev === 'number' && Math.abs(prev - y) <= 1 ? prev : y));
    tableBody.style.height = `${y}px`;
    tableBody.style.minHeight = `${y}px`;
  }, [activeTab]);
  useEffect(() => {
    const t1 = setTimeout(calcTableScrollY, 200);
    const t2 = setTimeout(calcTableScrollY, 600);
    const onResize = () => setTimeout(calcTableScrollY, 50);
    window.addEventListener('resize', onResize);
    return () => { clearTimeout(t1); clearTimeout(t2); window.removeEventListener('resize', onResize); };
  }, [calcTableScrollY]);

  // 已报销清单数据加载、分页尺寸或窗口变化后重新铺满剩余高度，确保分页条贴住窗口底部。
  useEffect(() => {
    if (activeTab !== 'paid') return;
    const run = () => requestAnimationFrame(calcTableScrollY);
    run();
    const t1 = window.setTimeout(run, 120);
    const t2 = window.setTimeout(run, 500);
    window.addEventListener('resize', run);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.removeEventListener('resize', run);
    };
  }, [activeTab, recordsLoading, records.length, pageSizePaid, calcTableScrollY]);

  /** 只提交本次变化的报销行；不再序列化并整表覆盖浏览器缓存。 */
  const saveRecords = useCallback(async (list: ReimbursementRecord[], deletedKeys?: string[]): Promise<boolean> => {
    const previous = new Map(recordsRef.current.map(row => [String(row.key), row]));
    const nextIds = new Set(list.map(row => String(row.key)));
    const upserts = list.filter(row => {
      const old = previous.get(String(row.key));
      return !old || JSON.stringify(old) !== JSON.stringify(row);
    });
    const deletes = Array.from(new Set([
      ...(deletedKeys || []),
      ...recordsRef.current.map(row => String(row.key)).filter(key => key && !nextIds.has(key)),
    ]));
    if (upserts.length === 0 && deletes.length === 0) {
      recordsRef.current = list;
      setRecords(list);
      return true;
    }
    const result = await syncGenericRecordChanges(storageKey, { upserts, deletes });
    if (!result.ok) {
      message.error(`报销保存失败：${result.reason || '服务器未确认'}`);
      return false;
    }
    recordsRef.current = list;
    setRecords(list);
    return true;
  }, [storageKey]);

  const savePayments = useCallback(async (list: PaymentBatch[], deletedKeys?: string[]): Promise<boolean> => {
    const previous = new Map(paymentsRef.current.map(row => [String(row.key), row]));
    const nextIds = new Set(list.map(row => String(row.key)));
    const upserts = list.filter(row => {
      const old = previous.get(String(row.key));
      return !old || JSON.stringify(old) !== JSON.stringify(row);
    });
    const deletes = Array.from(new Set([
      ...(deletedKeys || []),
      ...paymentsRef.current.map(row => String(row.key)).filter(key => key && !nextIds.has(key)),
    ]));
    if (upserts.length === 0 && deletes.length === 0) {
      paymentsRef.current = list;
      setPayments(list);
      return true;
    }
    const result = await syncGenericRecordChanges(paymentKey, { upserts, deletes });
    if (!result.ok) {
      message.error(`支付批次保存失败：${result.reason || '服务器未确认'}`);
      return false;
    }
    paymentsRef.current = list;
    setPayments(list);
    return true;
  }, [paymentKey]);

  /**
   * 新图片先上传图片空间，记录内只存 URL；旧 base64 图片也会在提交时自动转换。
   * 上传失败时拒绝提交，避免把数 MB 的图片再次写进报销记录和本地缓存。
   */
  const persistImagesToCloud = useCallback(async (
    images: string[],
    recordKey: string,
    recordName: string,
    field: string,
  ): Promise<string[]> => {
    const out: string[] = [];
    for (let index = 0; index < images.length; index += 1) {
      const image = String(images[index] || '');
      if (!image) continue;
      if (!/^data:image\//i.test(image)) {
        out.push(image);
        continue;
      }
      const prepared = await prepareImageDataUrl(image);
      const asset = await uploadImage({
        ...prepared,
        name: `${recordName || recordKey}-${field}-${index + 1}`,
        tags: ['报销'],
        public: false,
        ref: {
          module: 'finance',
          moduleLabel: '财务管理-报销',
          childKey: 'reimbursement',
          childLabel: '报销管理',
          recordKey,
          recordName,
          field: `${field}[${index + 1}]`,
        },
      });
      out.push(asset.url);
    }
    return out;
  }, []);

  /**
   * 把历史报销单里的 base64 图片逐批搬到图片空间，记录只保留 URL。
   * 每次最多处理 6 条，失败的本会话不重复轰炸；下次刷新继续迁移。
   */
  const migrateLegacyImages = useCallback(async () => {
    if (legacyImageMigrationRef.current || paymentBusyRef.current) return;
    const candidates = recordsRef.current
      .filter(record => {
        if (!record?.key || legacyImageAttemptedRef.current.has(record.key)) return false;
        return [...(record.receipts || []), ...(record.payScreenshots || [])]
          .some(image => /^data:image\//i.test(String(image || '')));
      })
      .slice(0, 6);
    if (candidates.length === 0) return;

    legacyImageMigrationRef.current = true;
    candidates.forEach(record => legacyImageAttemptedRef.current.add(record.key));
    const patches: ReimbursementRecord[] = [];
    try {
      for (const record of candidates) {
        try {
          const [receipts, payScreenshots] = await Promise.all([
            persistImagesToCloud(record.receipts || [], record.key, record.title, 'receipts'),
            persistImagesToCloud(record.payScreenshots || [], record.key, record.title, 'payScreenshots'),
          ]);
          // 上传期间其他补图任务可能已更新同一条记录；以最新内存行做底，避免互相覆盖快照字段。
          const latest = recordsRef.current.find(item => item.key === record.key) || record;
          patches.push({ ...latest, receipts, payScreenshots, updatedAt: new Date().toISOString() });
        } catch { /* 单条失败下次刷新重试 */ }
      }
      if (patches.length === 0) return;
      const saved = await syncGenericRecordChanges(storageKey, { upserts: patches });
      if (!saved.ok) {
        patches.forEach(record => legacyImageAttemptedRef.current.delete(record.key));
        return;
      }
      const patchMap = new Map(patches.map(record => [record.key, record]));
      const next = recordsRef.current.map(record => patchMap.get(record.key) || record);
      recordsRef.current = next;
      setRecords(next);
      message.info(`已把 ${patches.length} 笔报销的历史图片迁移到图片空间`);
    } finally {
      legacyImageMigrationRef.current = false;
    }
  }, [persistImagesToCloud, storageKey]);

  useEffect(() => {
    if (recordsLoading || !hydrationDoneRef.current) return;
    const timer = setTimeout(() => { void migrateLegacyImages(); }, 1200);
    return () => clearTimeout(timer);
  }, [records, recordsLoading, migrateLegacyImages]);

  const loadBankAccounts = useCallback(() => {
    const owner = getDataOwner();
    setBankAccounts(readLocalBankAccounts(owner));
    void loadBankAccountsAsync(owner).then(list => {
      if (Array.isArray(list)) setBankAccounts(list);
    }).catch(() => { /* 保留本地候选 */ });
  }, []);
  const loadReceivingAccounts = useCallback(() => {
    try { setReceivingAccounts(JSON.parse(localStorage.getItem(getRecvAccountKey()) || '[]')); } catch { setReceivingAccounts([]); }
    setAllRecvAccounts(loadAllReceivingAccounts());
  }, []);

  // 新增收款账户（报销弹窗入口）：保存写入当前账号独立账户库并自动选中
  const openRecvAddModal = useCallback(() => {
    setRecvFormType('支付宝'); setRecvFormName(''); setRecvFormAccount(''); setRecvFormBank(''); setRecvFormImage('');
    setRecvModalVisible(true);
  }, []);
  const handleSaveRecvAccount = useCallback(async () => {
    if (recvSaving) return;
    if (!recvFormName.trim()) { message.warning('请输入账户名称'); return; }
    if (recvFormType === '收款码' && !recvFormImage) { message.warning('请上传收款码图片'); return; }
    if (recvFormType !== '收款码' && !recvFormAccount.trim()) { message.warning('请输入账号'); return; }
    setRecvSaving(true);
    try {
      const accountKey = `ra-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let qr = { image: '', imageId: '' };
      if (recvFormType === '收款码') {
        qr = await storeReceivingQrSnapshot({
          image: recvFormImage,
          accountKey,
          accountName: recvFormName.trim(),
          recordKey: accountKey,
          recordName: recvFormName.trim(),
        });
        if (!qr.image) throw new Error('收款码图片保存失败');
      }
      const item: any = {
        key: accountKey,
        type: recvFormType,
        name: recvFormName.trim(),
        account: recvFormType === '收款码' ? (recvFormAccount.trim() || recvFormName.trim()) : recvFormAccount.trim(),
        bankName: recvFormType === '银行账户' ? recvFormBank.trim() : undefined,
        image: recvFormType === '收款码' ? qr.image : undefined,
        imageId: recvFormType === '收款码' ? qr.imageId || undefined : undefined,
      };
      const updated = [...receivingAccounts, item];
      setReceivingAccounts(updated);
      setAllRecvAccounts(prev => [...prev, item]);
      safeSetItem(getRecvAccountKey(), JSON.stringify(updated));
      // 立即上传（与报销单同口径）：只靠 800ms 防抖上传钩子，用户新增后立刻刷新/切页时，
      // 这条新账户还没到服务端，随后拉取可能用服务端旧副本覆盖本地——表现为「新增的收款账户丢失」
      flushDatasetUpload(getRecvAccountKey(), JSON.stringify(updated));
      setFormReceivingAccount(item.key);
      setRecvModalVisible(false);
      message.success('已新增收款账户并自动选中');
    } catch (err: any) {
      message.error(err?.message || '收款码上传失败，请检查网络后重试');
    } finally {
      setRecvSaving(false);
    }
  }, [recvSaving, recvFormName, recvFormType, recvFormAccount, recvFormBank, recvFormImage, receivingAccounts]);
  // 收款码粘贴：按钮走 Clipboard API；http 部署下读取被浏览器禁用时，
  // 提示改用下方区域的 Ctrl+V（paste 事件路径不受安全上下文限制）
  const handleRecvPasteImage = useCallback(async () => {
    const res = await readClipboardImage();
    if (!res.ok) { message.warning(clipboardImageFailureText(res.reason)); return; }
    try {
      setRecvFormImage(await compressImageFile(res.blob));
      message.success('已从剪切板粘贴图片');
    } catch {
      message.error('图片处理失败，请重新截图后再试');
    }
  }, []);

  // 元素级 onPaste 兜底：paste 事件里的 clipboardData 不受安全上下文限制，
  // 是 http:// 部署下唯一能拿到截图的路径；只在剪贴板确实含图片时阻止默认行为，
  // 避免影响同一区域里输入框粘贴文字
  const pasteImageTo = useCallback((e: React.ClipboardEvent, onComplete: (url: string) => void) => {
    const file = imageFileFromPasteEvent(e);
    if (!file) return;
    e.preventDefault();
    void compressImageFile(file).then(onComplete).catch(() => message.error('图片处理失败'));
  }, []);
  useEffect(() => { loadBankAccounts(); loadReceivingAccounts(); }, [loadBankAccounts, loadReceivingAccounts]);

  // 银行账户下拉
  const bankAccountOptions = useMemo(() => {
    const usable = bankAccounts.filter((b: any) => b.status !== '冻结' && b.status !== 'disabled');
    return buildBankAccountOptions(usable, bank => String(bank.key || ''));
  }, [bankAccounts]);

  // 当前用户
  const currentUser = getCurrentUser();

  // 获取本租户用户列表（主账号 + 子账号，过滤掉其他租户）
  const allUserOptions = useMemo(() => {
    try {
      const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const owner = getDataOwner();
      const resolveOwner = (u: any): string => {
        if (!u.isSubAccount || !u.parentAccount) return u.username;
        const visited = new Set<string>();
        let cur = u.parentAccount;
        while (cur && !visited.has(cur)) {
          visited.add(cur);
          const parent = users.find((x: any) => x.username === cur);
          if (!parent || !parent.isSubAccount) return cur;
          cur = parent.parentAccount || '';
        }
        return cur || u.username;
      };
      return users
        .filter((u: any) => resolveOwner(u) === owner || u.username === owner)
        .map((u: any) => ({
          value: u.username,
          label: `${u.displayName || u.contactPerson || u.name || u.username} (${u.username})`,
        }));
    } catch { return []; }
  }, []);

  // ========== 负责人权限（与收/付申请同口径）==========
  const isTabManager = useCallback((tab: 'review' | 'payment'): boolean => {
    if (isAdmin) return true; // 管理员始终可操作
    // 负责人名单里可能残留已删除/不属于本企业的账号：这类条目不算「已设置负责人」，
    // 否则名单非空却没人匹配，所有子账号都会被挡在空态提示上（看起来就是「看不到待审核记录」）
    const raw = tabManagers[tab] || [];
    const members = new Set(allUserOptions.map(o => String(o.value)));
    const mgrs = members.size === 0 ? raw : raw.filter(un => members.has(String(un)));
    if (mgrs.length === 0) return true; // 未设置负责人（或名单全失效）时，所有人都可操作
    return mgrs.includes(currentUser);
  }, [tabManagers, currentUser, isAdmin, allUserOptions]);

  const saveManagers = useCallback((tab: string, users: string[]) => {
    const updated = { ...tabManagers, [tab]: users };
    setTabManagers(updated);
    safeSetItem(managersKey, JSON.stringify(updated));
    message.success('负责人已保存');
  }, [tabManagers, managersKey]);

  // 获取负责人显示名称
  const getManagerDisplayNames = useCallback((tab: string): string => {
    const mgrs = tabManagers[tab] || [];
    if (mgrs.length === 0) return '未设置';
    try {
      const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      return mgrs.map((un: string) => {
        const u = users.find((x: any) => x.username === un);
        return u?.displayName || u?.contactPerson || u?.name || un;
      }).join('、');
    } catch { return mgrs.join('、'); }
  }, [tabManagers]);

  // 解析申请人的部门（优先取记录中的 department，否则动态查 accounts_<owner>）
  const resolveDept = useCallback((r: ReimbursementRecord): string => {
    if (r.department) return r.department;
    try {
      const owner = getDataOwner();
      const accounts = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]');
      const acc = accounts.find((a: any) => a.username === r.applicant);
      return acc?.group || '';
    } catch { /* ignore */ }
    return '';
  }, []);

  // 解析报销单的收款账户（手动申请取 receivingAccount；日常记账垫付来源回溯源单 advanceRecvAccount）
  const resolveRecvAccount = useCallback((r: ReimbursementRecord): any | null => {
    let key = r.receivingAccount || '';
    if (!key && r.source === 'daily_book' && r.sourceBookKey) {
      try {
        const books: any[] = JSON.parse(localStorage.getItem(`daily_bookkeeping_${getDataOwner()}`) || '[]');
        key = books.find((b: any) => b.key === r.sourceBookKey)?.advanceRecvAccount || '';
      } catch { /* ignore */ }
    }
    if (!key) return null;
    return receivingAccounts.find((x: any) => x.key === key) || allRecvAccounts.find((x: any) => x.key === key) || null;
  }, [receivingAccounts, allRecvAccounts]);

  /** 当前登录账号自己的旧收款码图片迁移成服务器 URL 后，同步回本地账户库，避免重复上传。 */
  const upgradeLocalReceivingAccountImage = useCallback((accountKey: string, snapshot: ReceivingQrSnapshot) => {
    if (!accountKey || !snapshot.image) return;
    const key = getRecvAccountKey();
    let list: any[] = [];
    try { list = JSON.parse(localStorage.getItem(key) || '[]'); } catch { list = []; }
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((item: any) => String(item?.key || '') === String(accountKey));
    if (idx < 0) return;
    const current = list[idx];
    if (current.image === snapshot.image && String(current.imageId || '') === String(snapshot.imageId || '')) return;
    list[idx] = { ...current, image: snapshot.image, imageId: snapshot.imageId || current.imageId };
    setReceivingAccounts(list);
    setAllRecvAccounts(loadAllReceivingAccounts());
    safeSetItem(key, JSON.stringify(list));
    flushDatasetUpload(key, JSON.stringify(list));
  }, []);

  /** 收款码补查/迁移成功后，把服务器图片 URL 和图片 ID 写回报销单快照。 */
  const handleResolvedReceivingImage = useCallback(async (
    record: ReimbursementRecord,
    snapshot: ReceivingQrSnapshot,
    meta?: { type?: string; name?: string; account?: string; bankName?: string },
  ) => {
    if (!record?.key || !snapshot.image) return;
    setResolvedRecvImages(prev => ({ ...prev, [record.key]: snapshot }));
    if (record.receivingAccount) upgradeLocalReceivingAccountImage(record.receivingAccount, snapshot);
    const latest = recordsRef.current.find(item => item.key === record.key) || record;
    const patched: ReimbursementRecord = {
      ...latest,
      receivingAccountImage: snapshot.image,
      receivingAccountImageId: snapshot.imageId || latest.receivingAccountImageId,
      receivingAccountName: latest.receivingAccountName || meta?.name || undefined,
      receivingAccountNo: latest.receivingAccountNo || meta?.account || undefined,
      receivingAccountType: latest.receivingAccountType || meta?.type || '收款码',
      receivingAccountBank: latest.receivingAccountBank || meta?.bankName || undefined,
    };
    try {
      const saved = await syncGenericRecordChanges(storageKey, { upserts: [patched] });
      if (saved.ok) {
        recordsRef.current = recordsRef.current.map(item => item.key === patched.key ? patched : item);
        setRecords(prev => prev.map(item => item.key === patched.key ? patched : item));
        setPayRecord(prev => prev?.key === patched.key ? patched : prev);
        setBatchRecords(prev => prev.map(item => item.key === patched.key ? patched : item));
      }
    } catch { /* 图片已可显示；快照下次打开继续补写 */ }
  }, [upgradeLocalReceivingAccountImage, storageKey]);

  // 收款账户信息渲染（含收款码图片）
  const recvAccountRender = (r: ReimbursementRecord, large = false) => {
    const localAcc = resolveRecvAccount(r);
    const resolved = resolvedRecvImages[r.key];
    // 单据快照优先：账户库之后被修改/删除也不影响这张报销单原来的收款方式
    const acc = localAcc || (r.receivingAccountName ? {
      name: r.receivingAccountName,
      account: r.receivingAccountNo || '',
      type: r.receivingAccountType || '',
      bankName: r.receivingAccountBank || '',
    } : null);
    if (!acc) return <span style={{ color: '#999' }}>—</span>;
    const name = r.receivingAccountName || acc.name || '';
    const accountNo = r.receivingAccountNo || acc.account || '';
    const type = r.receivingAccountType || acc.type || '';
    const bankName = r.receivingAccountBank || acc.bankName || '';
    const snapshotCandidate = String(r.receivingAccountImage || resolved?.image || '').trim();
    const snapshotImage = isReceivingQrImageValue(snapshotCandidate) ? snapshotCandidate : '';
    const localCandidate = type === '收款码' ? String(localAcc?.image || '').trim() : '';
    const localImage = isReceivingQrImageValue(localCandidate) ? localCandidate : '';
    const image = snapshotImage || localImage;
    const imageId = String(r.receivingAccountImageId || resolved?.imageId || localAcc?.imageId || '').trim();
    const shouldMigrate = type === '收款码' && !!image && (
      isReceivingQrDataUrl(image) || !snapshotImage
    );
    const icon = type === '支付宝' ? '🟢' : type === '银行账户' ? '🏦' : '📱';
    const imageSize = large ? 150 : 52;
    return (
      <div style={{ fontSize: 12 }}>
        <div>{icon} {name}{type ? ` (${type})` : ''}</div>
        <div style={{ fontSize: 11, color: '#888', wordBreak: 'break-all' }}>{accountNo}{bankName ? ` (${bankName})` : ''}</div>
        {type === '收款码' && (shouldMigrate || !snapshotImage) && (
          <ReceivingCodeImage
            record={r}
            sourceImage={image}
            sourceImageId={imageId}
            accountName={name}
            size={imageSize}
            onResolved={handleResolvedReceivingImage}
          />
        )}
        {type === '收款码' && snapshotImage && !shouldMigrate && (
          <Image
            src={absoluteImageUrl(snapshotImage)}
            width={imageSize}
            height={imageSize}
            style={{ objectFit: 'cover', borderRadius: 6, marginTop: 4, border: '1px solid #eee' }}
            preview={{ mask: '查看' }}
          />
        )}
      </div>
    );
  };

  // 各视图数据
  const myRecords = useMemo(() =>
    records.filter(r => r.applicant === currentUser)
      .filter(r => {
        if (searchApplied && !`${r.reimbursementNo}${r.title}${r.category}${r.description}`.toLowerCase().includes(searchApplied.toLowerCase())) return false;
        if (statusFilter && r.status !== statusFilter) return false;
        if (dateRangeApplied) {
          const d = r.applyDate || '';
          if (d < dateRangeApplied[0] || d > dateRangeApplied[1]) return false;
        }
        return true;
      })
      // 最近新增的排最上面（创建时间口径统一，小程序提交的单不再沉底）
      .sort(reimByCreatedDesc),
    [records, currentUser, searchApplied, statusFilter, dateRangeApplied]);

  const reviewRecords = useMemo(() =>
    records.filter(r => r.status === 'pending_review')
      .filter(r => {
        if (searchApplied && !`${r.reimbursementNo}${r.title}${r.category}${r.applicantName}${r.description}`.toLowerCase().includes(searchApplied.toLowerCase())) return false;
        return true;
      })
      // 待审核保持先申请先处理，只把比较口径统一到创建时间
      .sort(reimByCreatedAsc),
    [records, searchApplied]);

  const paymentRecords = useMemo(() =>
    records.filter(r => r.status === 'approved' || r.status === 'pending_payment')
      .filter(r => {
        if (searchApplied && !`${r.reimbursementNo}${r.title}${r.category}${r.applicantName}${r.description}`.toLowerCase().includes(searchApplied.toLowerCase())) return false;
        return true;
      })
      .sort((a, b) => (a.applicantName || '').localeCompare(b.applicantName || '')),
    [records, searchApplied]);

  // 已报销清单：展示企业内全部完成支付的报销，按支付日期倒序排列
  const paidRecords = useMemo(() =>
    records.filter(r => r.status === 'paid')
      .filter(r => {
        if (searchApplied && !`${r.reimbursementNo}${r.title}${r.category}${r.applicantName}${r.description}${r.financeReviewer || ''}${r.payOperator || ''}`.toLowerCase().includes(searchApplied.toLowerCase())) return false;
        if (dateRangeApplied) {
          const d = r.payDate || r.applyDate || '';
          if (d < dateRangeApplied[0] || d > dateRangeApplied[1]) return false;
        }
        return true;
      })
      .sort((a, b) => `${b.payDate || ''}${b.updatedAt || ''}`.localeCompare(`${a.payDate || ''}${a.updatedAt || ''}`)),
    [records, searchApplied, dateRangeApplied]);

  // 支付人：新数据直接读取单据字段；历史数据依次从支付批次、原记账凭证的“出纳”回填
  const resolvePayOperator = useCallback((r: ReimbursementRecord): string => {
    if (r.payOperator) return r.payOperator;
    const batch = payments.find(p => p.key === r.payBatchKey || (p.recordKeys || []).includes(r.key));
    if (batch?.operator) return batch.operator;
    try {
      const books: any[] = JSON.parse(localStorage.getItem(`daily_bookkeeping_${getDataOwner()}`) || '[]');
      return books.find((b: any) => b.key === `bk-reim-${r.key}`)?.cashier || '';
    } catch {
      return '';
    }
  }, [payments]);

  // 报销统计分析：与顶部搜索及“申请日期”范围联动，排除已取消单据计算业务金额。
  const reimbursementAnalytics = useMemo(() => {
    const analyticsRows = activeTab === 'analytics' ? analyticsServerRecords : records;
    const rows = analyticsRows.filter(r => {
      const haystack = `${r.reimbursementNo}${r.title}${r.category}${r.description}${r.applicantName}${r.department || ''}${r.financeReviewer || ''}${resolvePayOperator(r)}`;
      if (searchApplied && !haystack.toLowerCase().includes(searchApplied.toLowerCase())) return false;
      if (dateRangeApplied) {
        const d = r.applyDate || '';
        if (d < dateRangeApplied[0] || d > dateRangeApplied[1]) return false;
      }
      return true;
    });
    const validRows = rows.filter(r => r.status !== 'cancelled');
    const paidRows = validRows.filter(r => r.status === 'paid');
    const pendingPayRows = validRows.filter(r => r.status === 'approved' || r.status === 'pending_payment');
    const pendingReviewRows = validRows.filter(r => r.status === 'pending_review');
    const rejectedRows = validRows.filter(r => r.status === 'rejected');
    const decidedRows = validRows.filter(r => ['approved', 'pending_payment', 'paid', 'rejected'].includes(r.status));
    const approvedRows = decidedRows.filter(r => r.status !== 'rejected');
    const sumAmount = (list: ReimbursementRecord[]) => list.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const totalAmount = sumAmount(validRows);
    const paidAmount = sumAmount(paidRows);
    const pendingPayAmount = sumAmount(pendingPayRows);
    const pendingReviewAmount = sumAmount(pendingReviewRows);
    const rejectedAmount = sumAmount(rejectedRows);
    const avgAmount = validRows.length ? totalAmount / validRows.length : 0;
    const approvalRate = decidedRows.length ? approvedRows.length / decidedRows.length * 100 : 0;
    const payDays = paidRows
      .map(r => {
        const apply = dayjs(r.applyDate);
        const paid = dayjs(r.payDate);
        return apply.isValid() && paid.isValid() ? paid.startOf('day').diff(apply.startOf('day'), 'day') : NaN;
      })
      .filter(v => Number.isFinite(v) && v >= 0);
    const avgPayDays = payDays.length ? payDays.reduce((sum, v) => sum + v, 0) / payDays.length : 0;

    type GroupStat = { name: string; count: number; amount: number; paidAmount: number; pendingAmount: number; rejectedCount: number };
    const groupBy = (getKey: (r: ReimbursementRecord) => string): GroupStat[] => {
      const map = new Map<string, GroupStat>();
      validRows.forEach(r => {
        const name = String(getKey(r) || '').trim() || '未分类';
        const item = map.get(name) || { name, count: 0, amount: 0, paidAmount: 0, pendingAmount: 0, rejectedCount: 0 };
        item.count += 1;
        item.amount += Number(r.amount) || 0;
        if (r.status === 'paid') item.paidAmount += Number(r.amount) || 0;
        if (r.status === 'approved' || r.status === 'pending_payment') item.pendingAmount += Number(r.amount) || 0;
        if (r.status === 'rejected') item.rejectedCount += 1;
        map.set(name, item);
      });
      return Array.from(map.values()).sort((a, b) => b.amount - a.amount);
    };

    const categories = groupBy(r => r.category);
    const departments = groupBy(r => resolveDept(r));
    const applicants = groupBy(r => r.applicantName || r.applicant);
    const reviewers = groupBy(r => r.financeReviewer || '')
      .filter(r => r.name !== '未分类')
      .map(r => ({ ...r, reviewCount: r.count, reviewAmount: r.amount }))
      .sort((a, b) => b.reviewCount - a.reviewCount || b.reviewAmount - a.reviewAmount);
    const payerMap = new Map<string, { name: string; count: number; amount: number }>();
    paidRows.forEach(r => {
      const name = resolvePayOperator(r) || '未记录';
      const item = payerMap.get(name) || { name, count: 0, amount: 0 };
      item.count += 1;
      item.amount += Number(r.amount) || 0;
      payerMap.set(name, item);
    });
    const payers = Array.from(payerMap.values()).sort((a, b) => b.amount - a.amount);

    const monthMap = new Map<string, { key: string; applyCount: number; applyAmount: number; paidCount: number; paidAmount: number }>();
    const ensureMonth = (key: string) => {
      if (!monthMap.has(key)) monthMap.set(key, { key, applyCount: 0, applyAmount: 0, paidCount: 0, paidAmount: 0 });
      return monthMap.get(key)!;
    };
    validRows.forEach(r => {
      const applyDate = dayjs(r.applyDate);
      if (!applyDate.isValid()) return;
      const item = ensureMonth(applyDate.format('YYYY-MM'));
      item.applyCount += 1;
      item.applyAmount += Number(r.amount) || 0;
      const paidDate = dayjs(r.payDate);
      if (r.status === 'paid' && paidDate.isValid()) item.paidAmount += Number(r.amount) || 0;
    });
    paidRows.forEach(r => {
      const paidDate = dayjs(r.payDate);
      if (!paidDate.isValid()) return;
      ensureMonth(paidDate.format('YYYY-MM')).paidCount += 1;
    });
    const monthly = Array.from(monthMap.values()).sort((a, b) => a.key.localeCompare(b.key));

    const statusOrder = ['pending_review', 'approved', 'pending_payment', 'paid', 'rejected', 'cancelled'];
    const statuses = statusOrder.map(status => {
      const list = rows.filter(r => r.status === status);
      return {
        status,
        label: STATUS_MAP[status]?.text || status,
        color: STATUS_MAP[status]?.color || 'default',
        count: list.length,
        amount: sumAmount(list),
      };
    });

    return {
      rows,
      validRows,
      paidRows,
      totalAmount,
      paidAmount,
      pendingPayAmount,
      pendingReviewAmount,
      rejectedAmount,
      avgAmount,
      approvalRate,
      avgPayDays,
      categories,
      departments,
      applicants,
      reviewers,
      payers,
      monthly,
      statuses,
      cancellationCount: rows.length - validRows.length,
    };
  }, [activeTab, analyticsServerRecords, records, searchApplied, dateRangeApplied, resolveDept, resolvePayOperator]);

  // 汇总
  const stats = useMemo(() => {
    const myPending = records.filter(r => r.applicant === currentUser && r.status === 'pending_review').length;
    const myApproved = records.filter(r => r.applicant === currentUser && (r.status === 'approved' || r.status === 'pending_payment')).length;
    const myPaid = records.filter(r => r.applicant === currentUser && r.status === 'paid').reduce((s, r) => s + r.amount, 0);
    const totalPendingReview = records.filter(r => r.status === 'pending_review').length;
    const totalPendingPay = records.filter(r => r.status === 'approved' || r.status === 'pending_payment').reduce((s, r) => s + r.amount, 0);
    const totalPaidMonth = records.filter(r => r.status === 'paid' && r.payDate?.startsWith(dayjs().format('YYYY-MM')))
      .reduce((s, r) => s + r.amount, 0);
    return { myPending, myApproved, myPaid, totalPendingReview, totalPendingPay, totalPaidMonth };
  }, [records, currentUser]);

  // 待支付表格内勾选汇总
  const payCheckedRecords = useMemo(() => {
    const keys = new Set(Object.values(payCheckKeys).flat());
    return paymentRecords.filter(r => keys.has(r.key));
  }, [paymentRecords, payCheckKeys]);
  const payCheckedTotal = useMemo(() => payCheckedRecords.reduce((s, r) => s + r.amount, 0), [payCheckedRecords]);

  // 图片上传
  const handleUploadImage = useCallback((onComplete: (url: string) => void) => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.multiple = true;
    input.onchange = (ev: any) => {
      const files = ev.target?.files;
      if (!files) return;
      Array.from(files).forEach(async (file: any) => {
        if (file.size > 5 * 1024 * 1024) { message.warning(`图片 ${file.name} 超过5MB`); return; }
        const dataUrl = await compressImageFile(file);
        onComplete(dataUrl);
      });
    };
    input.click();
  }, []);

  // 粘贴剪切板：按钮走 Clipboard API，读不到时按具体原因提示（并引导用户按 Ctrl+V）
  const handlePasteImage = useCallback(async (onComplete: (url: string) => void) => {
    const res = await readClipboardImage();
    if (!res.ok) { message.warning(clipboardImageFailureText(res.reason)); return; }
    try {
      onComplete(await compressImageFile(res.blob));
      message.success('已从剪切板粘贴图片');
    } catch {
      message.error('图片处理失败，请重新截图后再试');
    }
  }, []);

  // ==================== 申请操作 ====================
  const openApply = () => {
    setEditRecord(null);
    setFormTitle(''); setFormCategory(''); setFormAmount(undefined);
    setFormDescription(''); setFormReceipts([]);
    setFormReceivingAccount('');
    loadReceivingAccounts();
    setApplyVisible(true);
  };

  const openEditApply = (r: ReimbursementRecord) => {
    if (r.status !== 'pending_review') { message.warning('仅待审核状态可编辑'); return; }
    setEditRecord(r);
    setFormTitle(r.title); setFormCategory(r.category); setFormAmount(r.amount);
    setFormDescription(r.description); setFormReceipts([...(r.receipts || [])]);
    setFormReceivingAccount(r.receivingAccount || '');
    loadReceivingAccounts();
    setApplyVisible(true);
  };

  // 重新申请：被拒绝后原单预填再次提交（保存时状态重置为待审核、审核字段清空）
  const openReapply = (r: ReimbursementRecord) => {
    setEditRecord(r);
    setFormTitle(r.title); setFormCategory(r.category); setFormAmount(r.amount);
    setFormDescription(r.description); setFormReceipts([...(r.receipts || [])]);
    setFormReceivingAccount(r.receivingAccount || '');
    loadReceivingAccounts();
    setApplyVisible(true);
  };

  const handleApplySave = async () => {
    if (!formTitle.trim()) { message.warning('请输入报销标题'); return; }
    if (!formCategory) { message.warning('请选择费用分类'); return; }
    if (!formAmount || formAmount <= 0) { message.warning('请输入大于0的报销金额'); return; }
    const now = new Date().toISOString();
    const recordKey = editRecord?.key || `reim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let receiptUrls: string[] = [];
    try {
      receiptUrls = await persistImagesToCloud(
        formReceipts,
        recordKey,
        formTitle.trim(),
        'receipts',
      );
    } catch {
      message.error('发票/收据上传失败，本次申请未保存，请检查网络后重试');
      return;
    }
    // 收款账户快照：写入当时选中的账户信息，供其他浏览器/账户库缺失时展示
    const recv = receivingAccounts.find((x: any) => x.key === formReceivingAccount)
      || allRecvAccounts.find((x: any) => x.key === formReceivingAccount);
    const keepSnapshot = !!editRecord && editRecord.receivingAccount === formReceivingAccount;
    const recvType = recv?.type || (keepSnapshot ? editRecord?.receivingAccountType : '') || '';
    const recvName = recv?.name || (keepSnapshot ? editRecord?.receivingAccountName : '') || '';
    let recvImage = String(recv?.image || (keepSnapshot ? editRecord?.receivingAccountImage : '') || '').trim();
    let recvImageId = String(recv?.imageId || (keepSnapshot ? editRecord?.receivingAccountImageId : '') || '').trim();
    if (recvType === '收款码') {
      if (!recvImage) {
        message.warning('当前收款码账户没有收款码图片，请重新上传后再提交');
        return;
      }
      try {
        const stored = await storeReceivingQrSnapshot({
          image: recvImage,
          imageId: recvImageId,
          accountKey: recv?.key || formReceivingAccount,
          accountName: recvName,
          recordKey,
          recordName: formTitle.trim(),
        });
        if (!stored.image) throw new Error('收款码图片保存失败');
        recvImage = stored.image;
        recvImageId = stored.imageId;
        if (recv && receivingAccounts.some((item: any) => item.key === recv.key)) {
          upgradeLocalReceivingAccountImage(recv.key, stored);
        }
      } catch {
        message.error('收款码上传图片空间失败，本次申请未保存，请检查网络后重试');
        return;
      }
    }
    const rec: ReimbursementRecord = {
      key: recordKey,
      reimbursementNo: editRecord?.reimbursementNo || generateReimbursementNo(records),
      title: formTitle.trim(),
      category: formCategory,
      amount: Number(formAmount),
      description: formDescription.trim(),
      applicant: currentUser,
      applicantName: getDisplayName(),
      department: getCurrentGroup(),
      applyDate: dayjs().format('YYYY-MM-DD'),
      status: 'pending_review',
      receipts: receiptUrls,
      receivingAccount: formReceivingAccount || undefined,
      receivingAccountName: recv?.name || (keepSnapshot ? editRecord?.receivingAccountName : undefined),
      receivingAccountNo: recv?.account || (keepSnapshot ? editRecord?.receivingAccountNo : undefined),
      receivingAccountType: recvType || undefined,
      receivingAccountBank: recv?.bankName || (keepSnapshot ? editRecord?.receivingAccountBank : undefined),
      receivingAccountImage: recvType === '收款码' ? (recvImage || undefined) : undefined,
      receivingAccountImageId: recvType === '收款码' ? (recvImageId || undefined) : undefined,
      createdAt: editRecord?.createdAt || now,
      updatedAt: now,
    };
    const saved = await saveRecords(editRecord ? records.map(r => r.key === rec.key ? rec : r) : [rec, ...records]);
    if (!saved) return;
    setApplyVisible(false);
    message.success(editRecord ? (editRecord.status === 'rejected' ? '已重新提交申请，等待审核' : '已保存修改') : '报销申请已提交');
  };

  const handleCancelApply = async (r: ReimbursementRecord) => {
    const saved = await saveRecords(records.map(x => x.key === r.key ? { ...x, status: 'cancelled', updatedAt: new Date().toISOString() } : x));
    if (!saved) return;
    message.success('已取消申请');
  };

  const handleDeleteApply = async (r: ReimbursementRecord) => {
    // 报销键已纳入服务端「永不缩水」：必须显式申报被删行，否则服务端会并集保留、删完又回来
    declareShrink(`reimbursement_${getDataOwner()}`, [String(r.key)]);
    const saved = await saveRecords(records.filter(x => x.key !== r.key), [String(r.key)]);
    if (!saved) return;
    message.success('已删除申请');
  };

  // ==================== 审核操作 ====================
  const openReview = (r: ReimbursementRecord, action: 'approve' | 'reject') => {
    setReviewRecord(r);
    setReviewAction(action);
    setReviewComment('');
    setReviewMainCategory('');
    setReviewDebit('');
    setReviewCredit('银行存款');
    setReviewVisible(true);
  };

  const handleReviewConfirm = async () => {
    if (!reviewRecord) return;
    if (reviewAction === 'approve' && !isAccountingMode(getDataOwner()) && !reviewMainCategory) { message.warning('请选择主分类'); return; }
    const now = new Date().toISOString();
    const newStatus = reviewAction === 'approve' ? 'approved' : 'rejected';
    const saved = await saveRecords(records.map(r => r.key === reviewRecord.key ? {
      ...r,
      status: newStatus,
      financeReviewer: getDisplayName(),
      financeReviewDate: dayjs().format('YYYY-MM-DD HH:mm'),
      financeComment: reviewComment.trim(),
      mainCategory: reviewAction === 'approve' ? reviewMainCategory : undefined,
      debitSubject: reviewAction === 'approve' ? (reviewDebit || (reviewRecord as any).debitSubject || '') : (reviewRecord as any).debitSubject,
      creditSubject: reviewAction === 'approve' ? (reviewCredit || '银行存款') : (reviewRecord as any).creditSubject,
      updatedAt: now,
    } : r));
    if (!saved) return;
    // 审核通过后自动生成记账凭证
    let voucherSaved = true;
    if (reviewAction === 'approve') {
      voucherSaved = await writeApprovalVoucher(reviewRecord, reviewMainCategory);
    }
    setReviewVisible(false);
    if (reviewAction === 'approve') {
      message.success(voucherSaved
        ? '已通过该报销申请，已自动生成记账凭证'
        : '已通过该报销申请，但记账凭证暂未确认，请稍后刷新或重试');
    } else {
      message.success('已拒绝该报销申请');
    }
  };

  // ==================== 支付操作（单笔） ====================
  const openPay = (r: ReimbursementRecord) => {
    setPayRecord(r);
    setPayBankKey(''); setPayScreenshots([]); setPayRemark('');
    loadBankAccounts();
    setPayVisible(true);
  };

  const handlePayConfirm = async () => {
    if (!payRecord) return;
    if (paymentBusyRef.current) return;
    if (!payBankKey) { message.warning('请选择支付银行账户'); return; }
    // 支付截图凭证为可选项（用户要求）：不上传也能支付，persistImagesToCloud 对空数组返回空集，下游凭证展示按长度判空已兼容
    const bank = bankAccounts.find((b: any) => b.key === payBankKey);
    if (!bank) { message.error('未找到所选银行账户'); return; }
    const now = new Date().toISOString();
    const payDate = dayjs().format('YYYY-MM-DD');
    const sourceKey = reimbursementPaymentSourceKey(payRecord.key);
    paymentBusyRef.current = true;
    try {
      let cloudScreenshots: string[] = [];
      try {
        cloudScreenshots = await persistImagesToCloud(
          payScreenshots,
          payRecord.key,
          payRecord.title,
          'payScreenshots',
        );
      } catch {
        message.error('支付截图上传失败，银行流水尚未写入，请重试');
        return;
      }

      const bankOk = await writeBankTransaction(
        bank,
        payRecord.amount,
        payDate,
        `报销支付-${payRecord.title}`,
        getDisplayName(),
        sourceKey,
      );
      if (!bankOk) {
        message.error('银行明细写入未确认，本次支付未完成');
        return;
      }

      // 关键顺序：银行流水成功后，必须等服务端确认报销单已变成 paid；
      // 若状态未落库，立刻作废刚写入的同来源银行流水，避免“银行已付、报销仍待支付”。
      const paidList = records.map(r => r.key === payRecord.key ? {
        ...r,
        receivingAccountName: payRecord.receivingAccountName || r.receivingAccountName,
        receivingAccountNo: payRecord.receivingAccountNo || r.receivingAccountNo,
        receivingAccountType: payRecord.receivingAccountType || r.receivingAccountType,
        receivingAccountBank: payRecord.receivingAccountBank || r.receivingAccountBank,
        receivingAccountImage: payRecord.receivingAccountImage || r.receivingAccountImage,
        receivingAccountImageId: payRecord.receivingAccountImageId || r.receivingAccountImageId,
        status: 'paid',
        payDate,
        payBankAccount: bank.name || bank.shortName || '',
        payBankName: `${bank.bankName || ''}${bank.branchName ? `(${bank.branchName})` : ''}`,
        payBankKey: String(bank.key || ''),
        payScreenshots: cloudScreenshots,
        payOperator: getDisplayName(),
        payRemark: payRemark.trim(),
        updatedAt: now,
      } : r);
      const statusSaved = await saveRecords(paidList);
      if (!statusSaved) {
        const reversed = await voidBankTransactions(getDataOwner(), { sourceKey });
        message.error(reversed.ok
          ? '报销状态保存失败，刚写入的银行流水已自动作废，请刷新后重试'
          : '报销状态保存失败，且银行流水未能自动作废，请立即联系管理员核对');
        return;
      }

      const bookkeepingOk = await updateDailyBookkeeping(payRecord, bank, payDate);
      if (isAccountingMode(getDataOwner())) {
        writeAutoEntries(getDataOwner(), {
          sourceKey: `reim-pay-${payRecord.key}`,
          debitSubject: (payRecord as any).debitSubject || (payRecord as any).mainCategory || '管理费用',
          creditSubject: (payRecord as any).creditSubject || '银行存款',
          amount: payRecord.amount,
          summary: `报销-${payRecord.title}${payRemark.trim() ? `（${payRemark.trim()}）` : ''}（支付）`,
          date: payDate,
          bookkeeper: getDisplayName(),
          auditor: payRecord.financeReviewer || getDisplayName(),
          cashier: getDisplayName(),
        });
      }
      setPayVisible(false);
      if (bookkeepingOk) {
        message.success('支付完成，报销状态、银行流水和记账已同步');
      } else {
        message.warning('支付和银行流水已完成，但日常记账暂未确认，请刷新后检查凭证');
      }
    } finally {
      paymentBusyRef.current = false;
    }
  };

  // ==================== 合并支付 ====================

  // 从表格勾选触发合并支付
  const handleBatchPayFromChecked = () => {
    if (payCheckedRecords.length < 2) { message.warning('请至少勾选2笔报销'); return; }
    // 校验是否为同一申请人
    const applicants = Array.from(new Set(payCheckedRecords.map(r => r.applicant)));
    if (applicants.length > 1) { message.warning('合并支付仅支持同一申请人的多笔报销，当前勾选了不同申请人'); return; }
    const applicant = applicants[0];
    setBatchApplicant(applicant);
    setBatchRecords(applicantGroups[applicant] || []);
    setBatchSelectedKeys(payCheckedRecords.map(r => r.key));
    setBatchBankKey(''); setBatchScreenshots([]); setBatchRemark('');
    loadBankAccounts();
    setBatchPayVisible(true);
  };
  const openBatchPay = () => {
    // 找到有多个待支付的申请人
    const multiApplicants = Object.entries(applicantGroups).filter(([, recs]) => recs.length >= 2);
    if (multiApplicants.length === 0) {
      message.warning('当前没有同一申请人有2笔及以上待支付报销');
      return;
    }
    const [first] = multiApplicants[0];
    setBatchApplicant(first);
    setBatchRecords(applicantGroups[first]);
    setBatchSelectedKeys(applicantGroups[first].map(r => r.key));
    setBatchBankKey(''); setBatchScreenshots([]); setBatchRemark('');
    loadBankAccounts();
    setBatchPayVisible(true);
  };

  const handleBatchPayConfirm = async () => {
    const selectedRecs = batchRecords.filter(r => batchSelectedKeys.includes(r.key));
    if (paymentBusyRef.current) return;
    if (selectedRecs.length === 0) { message.warning('请至少选择一笔报销'); return; }
    if (!batchBankKey) { message.warning('请选择支付银行账户'); return; }
    // 与单笔支付同口径：支付截图凭证不必填
    const bank = bankAccounts.find((b: any) => b.key === batchBankKey);
    if (!bank) { message.error('未找到所选银行账户'); return; }
    const now = new Date().toISOString();
    const payDate = dayjs().format('YYYY-MM-DD');
    const totalAmount = selectedRecs.reduce((s, r) => s + r.amount, 0);
    const batchKey = `batch-${Date.now()}`;
    const sourceKey = `reimbursement-batch:${batchKey}`;
    paymentBusyRef.current = true;
    try {
      let cloudScreenshots: string[] = [];
      try {
        cloudScreenshots = await persistImagesToCloud(
          batchScreenshots,
          batchKey,
          selectedRecs[0].applicantName,
          'payScreenshots',
        );
      } catch {
        message.error('支付截图上传失败，银行流水尚未写入，请重试');
        return;
      }
      const batch: PaymentBatch = {
        key: batchKey,
        applicant: batchApplicant,
        applicantName: selectedRecs[0].applicantName,
        totalAmount,
        recordKeys: selectedRecs.map(r => r.key),
        bankAccount: bank.name || bank.shortName || '',
        bankName: `${bank.bankName || ''}${bank.branchName ? `(${bank.branchName})` : ''}`,
        screenshots: cloudScreenshots,
        payDate,
        operator: getDisplayName(),
        remark: batchRemark.trim(),
      };
      const bankOk = await writeBankTransaction(
        bank,
        totalAmount,
        payDate,
        `报销合并支付-${selectedRecs.length}笔-${selectedRecs[0].applicantName}`,
        getDisplayName(),
        sourceKey,
      );
      if (!bankOk) {
        message.error('银行明细写入未确认，本次合并支付未完成');
        return;
      }
      const paidList = records.map(r => {
        if (!batchSelectedKeys.includes(r.key)) return r;
        const resolvedImage = resolvedRecvImages[r.key];
        return {
          ...r,
          receivingAccountImage: r.receivingAccountImage || resolvedImage?.image || undefined,
          receivingAccountImageId: r.receivingAccountImageId || resolvedImage?.imageId || undefined,
          receivingAccountType: r.receivingAccountType || (resolvedImage ? '收款码' : r.receivingAccountType),
          status: 'paid' as string,
          payDate,
          payBankAccount: bank.name || bank.shortName || '',
          payBankName: `${bank.bankName || ''}${bank.branchName ? `(${bank.branchName})` : ''}`,
          payBankKey: String(bank.key || ''),
          payScreenshots: cloudScreenshots,
          payBatchKey: batchKey,
          payOperator: batch.operator,
          payRemark: batchRemark.trim() || `合并支付 ${selectedRecs.length} 笔`,
          updatedAt: now,
        };
      });
      const statusSaved = await saveRecords(paidList);
      if (!statusSaved) {
        const reversed = await voidBankTransactions(getDataOwner(), { sourceKey });
        message.error(reversed.ok
          ? '报销状态保存失败，合并支付银行流水已自动作废，请刷新后重试'
          : '报销状态保存失败，且合并支付银行流水未能自动作废，请立即联系管理员核对');
        return;
      }
      const batchSaved = await savePayments([batch, ...payments]);
      if (!batchSaved) {
        message.warning('报销和银行流水已完成，但支付批次记录保存失败；不影响已支付状态');
      }
      const bookkeepingResults = await Promise.all(
        selectedRecs.map(r => updateDailyBookkeeping(r, bank, payDate)),
      );
      if (isAccountingMode(getDataOwner())) {
        selectedRecs.forEach(r => {
          writeAutoEntries(getDataOwner(), {
            sourceKey: `reim-pay-${r.key}`,
            debitSubject: (r as any).debitSubject || (r as any).mainCategory || '管理费用',
            creditSubject: (r as any).creditSubject || '银行存款',
            amount: r.amount,
            summary: `报销-${r.title}${batchRemark.trim() ? `（${batchRemark.trim()}）` : ''}（合并支付）`,
            date: payDate,
            bookkeeper: getDisplayName(),
            auditor: r.financeReviewer || getDisplayName(),
            cashier: getDisplayName(),
          });
        });
      }
      setBatchPayVisible(false);
      const bookkeepingFailed = bookkeepingResults.filter(ok => !ok).length;
      if (bookkeepingFailed > 0) {
        message.warning(`合并支付已完成，但 ${bookkeepingFailed} 笔日常记账暂未确认，请刷新后检查`);
      } else {
        message.success(`已合并支付 ${selectedRecs.length} 笔共 ¥${totalAmount.toLocaleString('zh-CN', { minimumFractionDigits: 2 })}`);
      }
    } finally {
      paymentBusyRef.current = false;
    }
  };

  // ==================== 写入银行账户 ====================
  const writeBankTransaction = async (
    bank: any,
    amount: number,
    payDate: string,
    remark: string,
    person: string,
    sourceKey: string,
  ): Promise<boolean> => pushBankTransaction(
    getDataOwner(),
    bank.name || bank.shortName || '',
    'out',
    amount,
    remark,
    person,
    `${payDate} ${new Date().toTimeString().slice(0, 8)}`,
    String(bank.key || ''),
    sourceKey,
  );

  // ==================== 写入日常记账 ====================

  /** 审核通过时自动生成记账凭证（待支付状态，尚无银行账户信息） */
  const writeApprovalVoucher = async (rec: ReimbursementRecord, mainCategory?: string): Promise<boolean> => {
    // 日常记账自动生成的报销单不再回写日常记账（避免重复）
    if (rec.source === 'daily_book') return true;
    try {
      const bkKey = `daily_bookkeeping_${getDataOwner()}`;
      const bks = parseArray<any>(await readFreshDataset(bkKey));
      // 防止重复生成
      if (bks.some((b: any) => b.key === `bk-reim-${rec.key}`)) return true;
      const category = mainCategory ? `${mainCategory}-${rec.category}` : rec.category || '报销';
      // 生成凭证编号（当日已发最大尾号 +1，按条数计会在删除/作废后撞号）
      const voucherNo = nextDailyVoucherNo(bks, dayjs().format('YYYY-MM-DD'));
      const bkRec = {
        key: `bk-reim-${rec.key}`,
        voucherNo,
        bookDate: dayjs().format('YYYY-MM-DD'),
        bookType: '支出',
        category,
        amount: rec.amount,
        counterparty: rec.applicantName,
        remark: `报销-${rec.title}（审核通过）`,
        person: getDisplayName(),
        auditor: getDisplayName(),  // 审核人即当前操作人
        cashier: '',                // 出纳在支付时填充
        payAccount: '',
        recvAccount: '',
        recvBank: '',
        payBank: '',
        image: rec.receipts?.[0] || '',
        createdAt: new Date().toISOString(),
      };
      return (await syncGenericRecordChanges(bkKey, { upserts: [bkRec] })).ok;
    } catch {
      return false;
    }
  };

  /** 支付时只补写对应的一条日常记账凭证，避免整表读改写触发浏览器配额。 */
  const updateDailyBookkeeping = async (rec: ReimbursementRecord, bank: any, payDate: string): Promise<boolean> => {
    // 垫付来源报销：支付时将付款银行回写到来源日常记账记录
    if (rec.source === 'daily_book') {
      try {
        const bkKey = `daily_bookkeeping_${getDataOwner()}`;
        const bks = parseArray<any>(await readFreshDataset(bkKey));
        const idx = bks.findIndex((b: any) => b.key === rec.sourceBookKey);
        if (idx >= 0) {
          bks[idx] = {
            ...bks[idx],
            payAccount: bank.name || bank.shortName || '',
            payAccountKey: String(bank.key || ''),
            payBank: bank.bankName || '',
            cashier: getDisplayName(),
            bankTxnSourceKey: `reimbursement-payment:${rec.key}`,
          };
          return (await syncGenericRecordChanges(bkKey, { upserts: [bks[idx]] })).ok;
        }
        return false;
      } catch {
        return false;
      }
    }
    try {
      const bkKey = `daily_bookkeeping_${getDataOwner()}`;
      const bks = parseArray<any>(await readFreshDataset(bkKey));
      const idx = bks.findIndex((b: any) => b.key === `bk-reim-${rec.key}`);
      let patched: any;
      if (idx >= 0) {
        // 更新已有凭证（如缺少凭证编号则补生成）
        if (!bks[idx].voucherNo) {
          bks[idx].voucherNo = nextDailyVoucherNo(bks, payDate);
        }
        patched = {
          ...bks[idx],
          bookDate: payDate,
          category: rec.mainCategory ? `${rec.mainCategory}-${rec.category}` : bks[idx].category,
          payAccount: bank.name || bank.shortName || '',
          payAccountKey: String(bank.key || ''),
          payBank: bank.bankName || '',
          bankTxnSourceKey: `reimbursement-payment:${rec.key}`,
          image: rec.payScreenshots?.[0] || bks[idx].image || '',
          remark: `报销-${rec.title}`,
          auditor: rec.financeReviewer || bks[idx].auditor || getDisplayName(),  // 审核人
          cashier: getDisplayName(),  // 出纳即支付操作人
        };
      } else {
        // 兆底：如果审核时未生成凭证，则新建
        patched = {
          key: `bk-reim-${rec.key}`,
          voucherNo: nextDailyVoucherNo(bks, payDate),
          bookDate: payDate,
          bookType: '支出',
          category: rec.mainCategory ? `${rec.mainCategory}-${rec.category}` : rec.category || '报销',
          amount: rec.amount,
          counterparty: rec.applicantName,
          remark: `报销-${rec.title}`,
          person: getDisplayName(),
          auditor: rec.financeReviewer || getDisplayName(),  // 审核人
          cashier: getDisplayName(),  // 出纳即支付操作人
          payAccount: bank.name || bank.shortName || '',
          payAccountKey: String(bank.key || ''),
          recvAccount: '',
          recvBank: '',
          payBank: bank.bankName || '',
          bankTxnSourceKey: `reimbursement-payment:${rec.key}`,
          image: rec.payScreenshots?.[0] || '',
          createdAt: new Date().toISOString(),
        };
      }
      return patched
        ? (await syncGenericRecordChanges(bkKey, { upserts: [patched] })).ok
        : false;
    } catch {
      return false;
    }
  };

  // ==================== 列定义 ====================
  const receiptRender = (imgs: string[]) => (
    imgs && imgs.length > 0 ? (
      <Space size={4} wrap>
        {imgs.map((img, idx) => (
          <Image key={idx} src={absoluteImageUrl(img)} width={36} height={36} style={{ objectFit: 'cover', borderRadius: 4, cursor: 'pointer' }} />
        ))}
      </Space>
    ) : <span style={{ color: '#ccc' }}>—</span>
  );

  const amountRender = (v: number, r: ReimbursementRecord) => (
    <Text strong style={{ color: PRIMARY, fontFamily: 'monospace' }}>
      ¥{(Number(v) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
    </Text>
  );

  const statusRender = (v: string) => {
    const s = STATUS_MAP[v] || { color: 'default', text: v };
    return <Tag color={s.color}>{s.text}</Tag>;
  };

  const myColumns: ColumnsType<ReimbursementRecord> = [
    { title: '序号', key: 'rowIndex', width: 50, align: 'center', render: (_v, _r, idx) => idx + 1 },
    { title: '报销编号', dataIndex: 'reimbursementNo', key: 'reimbursementNo', width: 140, align: 'center', render: (v: string) => v ? <span style={{ fontFamily: 'monospace', fontSize: 12, color: '#1677ff' }}>{v}</span> : '—' },
    { title: '申请日期', dataIndex: 'applyDate', key: 'applyDate', width: 100, align: 'center' },
    { title: '部门', dataIndex: 'department', key: 'department', width: 80, align: 'center', render: (_v: string, r: ReimbursementRecord) => {
      const dept = resolveDept(r);
      return dept ? <Tag color="blue">{dept}</Tag> : '—';
    } },
    { title: '报销标题', dataIndex: 'title', key: 'title', width: 150, ellipsis: true, render: (v: string) => <Text strong>{v}</Text> },
    { title: '费用分类', dataIndex: 'category', key: 'category', width: 85, align: 'center', render: (v: string) => <Tag>{v}</Tag> },
    { title: '金额', dataIndex: 'amount', key: 'amount', width: 100, align: 'right', render: amountRender },
    { title: '费用说明', dataIndex: 'description', key: 'description', width: 150, ellipsis: true, render: (v: string) => v || '—' },
    { title: '发票/收据', dataIndex: 'receipts', key: 'receipts', width: 100, align: 'center', render: receiptRender },
    { title: '状态', dataIndex: 'status', key: 'status', width: 80, align: 'center', render: statusRender },
    { title: '审核人', dataIndex: 'financeReviewer', key: 'financeReviewer', width: 80, align: 'center', render: (v: string) => v || '—' },
    { title: '审核意见', dataIndex: 'financeComment', key: 'financeComment', width: 120, ellipsis: true, render: (v: string, r: ReimbursementRecord) => (
      v ? <span style={{ color: r.status === 'rejected' ? '#f5222d' : undefined, fontWeight: r.status === 'rejected' ? 600 : undefined }}>{v}</span> : '—'
    ) },
    { title: '支付日期', dataIndex: 'payDate', key: 'payDate', width: 100, align: 'center', render: (v: string) => v || '—' },
    { title: '支付凭证', dataIndex: 'payScreenshots', key: 'payScreenshots', width: 100, align: 'center', render: (imgs: string[]) => receiptRender(imgs || []) },
    { title: '支付账户', dataIndex: 'payBankAccount', key: 'payBankAccount', width: 160, render: (v: string, r: ReimbursementRecord) => (
      v ? <div style={{ wordBreak: 'break-all' }}><div style={{ fontWeight: 500, fontSize: 12 }}>{v}</div><div style={{ fontSize: 11, color: '#888' }}>{r.payBankName}</div></div> : '—'
    ) },
    { title: '收款账户', dataIndex: 'receivingAccount', key: 'receivingAccount', width: 150, align: 'center', render: (_v: string, r: ReimbursementRecord) => recvAccountRender(r) },
    { title: '来源', key: 'source', width: 80, align: 'center', render: (_v, r: ReimbursementRecord) => (
      r.source === 'daily_book' ? <Tag color="purple">日常记账</Tag> : <Tag>手动申请</Tag>
    ) },
    { title: '操作', key: 'action', width: 130, align: 'center', fixed: 'right', render: (_v, r: ReimbursementRecord) => (
      <Space size={4} wrap>
        {r.status === 'pending_review' && r.source !== 'daily_book' && (
          <>
            <Button size="small" type="link" icon={<EditOutlined />} onClick={() => openEditApply(r)}>编辑</Button>
            <Popconfirm title="确定取消该申请？" onConfirm={() => handleCancelApply(r)}><Button size="small" type="link" danger>取消</Button></Popconfirm>
          </>
        )}
        {r.status === 'pending_review' && r.source === 'daily_book' && (
          <span style={{ color: '#999', fontSize: 11 }}>来源日常记账，请在日常记账中修改</span>
        )}
        {(r.status === 'approved' || r.status === 'paid') && (
          <Button size="small" type="link" icon={<EyeOutlined />} onClick={() => { setVoucherRecord(r); setVoucherVisible(true); }}>凭证</Button>
        )}
        {(r.status === 'rejected' || r.status === 'cancelled') && (
          <Popconfirm title="确定删除该申请？" onConfirm={() => handleDeleteApply(r)}><Button size="small" type="link" danger icon={<DeleteOutlined />}>删除</Button></Popconfirm>
        )}
        {r.status === 'rejected' && (
          <Button size="small" type="link" icon={<RedoOutlined />} onClick={() => openReapply(r)}>重新申请</Button>
        )}
      </Space>
    ) },
  ];

  const reviewColumns: ColumnsType<ReimbursementRecord> = [
    { title: '序号', key: 'rowIndex', width: 50, align: 'center', render: (_v, _r, idx) => idx + 1 },
    { title: '报销编号', dataIndex: 'reimbursementNo', key: 'reimbursementNo', width: 140, align: 'center', render: (v: string) => v ? <span style={{ fontFamily: 'monospace', fontSize: 12, color: '#1677ff' }}>{v}</span> : '—' },
    { title: '申请日期', dataIndex: 'applyDate', key: 'applyDate', width: 100, align: 'center' },
    { title: '部门', dataIndex: 'department', key: 'department', width: 80, align: 'center', render: (_v: string, r: ReimbursementRecord) => {
      const dept = resolveDept(r);
      return dept ? <Tag color="blue">{dept}</Tag> : '—';
    } },
    { title: '申请人', dataIndex: 'applicantName', key: 'applicantName', width: 80, align: 'center' },
    { title: '报销标题', dataIndex: 'title', key: 'title', width: 150, ellipsis: true, render: (v: string) => <Text strong>{v}</Text> },
    { title: '费用分类', dataIndex: 'category', key: 'category', width: 85, align: 'center', render: (v: string) => <Tag>{v}</Tag> },
    { title: '金额', dataIndex: 'amount', key: 'amount', width: 100, align: 'right', render: amountRender },
    { title: '费用说明', dataIndex: 'description', key: 'description', width: 160, ellipsis: true, render: (v: string) => v || '—' },
    { title: '发票/收据', dataIndex: 'receipts', key: 'receipts', width: 100, align: 'center', render: receiptRender },
    { title: '操作', key: 'action', width: 150, align: 'center', fixed: 'right', render: (_v, r: ReimbursementRecord) => (
      <Space size={4}>
        <Button size="small" type="primary" icon={<CheckOutlined />} onClick={() => openReview(r, 'approve')}>通过</Button>
        <Button size="small" danger icon={<CloseOutlined />} onClick={() => openReview(r, 'reject')}>拒绝</Button>
      </Space>
    ) },
  ];

  const paymentColumns: ColumnsType<ReimbursementRecord> = [
    { title: '序号', key: 'rowIndex', width: 50, align: 'center', render: (_v, _r, idx) => idx + 1 },
    { title: '申请日期', dataIndex: 'applyDate', key: 'applyDate', width: 100, align: 'center' },
    { title: '部门', dataIndex: 'department', key: 'department', width: 80, align: 'center', render: (_v: string, r: ReimbursementRecord) => {
      const dept = resolveDept(r);
      return dept ? <Tag color="blue">{dept}</Tag> : '—';
    } },
    { title: '申请人', dataIndex: 'applicantName', key: 'applicantName', width: 80, align: 'center' },
    { title: '报销标题', dataIndex: 'title', key: 'title', width: 150, ellipsis: true, render: (v: string) => <Text strong>{v}</Text> },
    { title: '费用分类', dataIndex: 'category', key: 'category', width: 85, align: 'center', render: (v: string) => <Tag>{v}</Tag> },
    { title: '金额', dataIndex: 'amount', key: 'amount', width: 100, align: 'right', render: amountRender },
    { title: '收款账户', key: 'recvAccount', width: 150, render: (_v: any, r: ReimbursementRecord) => recvAccountRender(r) },
    { title: '费用说明', dataIndex: 'description', key: 'description', width: 160, ellipsis: true, render: (v: string) => v || '—' },
    { title: '发票/收据', dataIndex: 'receipts', key: 'receipts', width: 100, align: 'center', render: receiptRender },
    { title: '操作', key: 'action', width: 90, align: 'center', render: (_v, r: ReimbursementRecord) => (
      <Button size="small" type="primary" icon={<DollarOutlined />} onClick={() => openPay(r)}>支付</Button>
    ) },
  ];

  const paidColumns: ColumnsType<ReimbursementRecord> = [
    { title: '序号', key: 'rowIndex', width: 50, align: 'center', render: (_v, _r, idx) => idx + 1 },
    { title: '报销编号', dataIndex: 'reimbursementNo', key: 'reimbursementNo', width: 140, align: 'center', render: (v: string) => v ? <span style={{ fontFamily: 'monospace', fontSize: 12, color: '#1677ff' }}>{v}</span> : '—' },
    { title: '支付日期', dataIndex: 'payDate', key: 'payDate', width: 100, align: 'center', render: (v: string) => v || '—' },
    { title: '申请日期', dataIndex: 'applyDate', key: 'applyDate', width: 100, align: 'center' },
    { title: '部门', dataIndex: 'department', key: 'department', width: 80, align: 'center', render: (_v: string, r: ReimbursementRecord) => {
      const dept = resolveDept(r);
      return dept ? <Tag color="blue">{dept}</Tag> : '—';
    } },
    { title: '申请人', dataIndex: 'applicantName', key: 'applicantName', width: 80, align: 'center' },
    { title: '报销标题', dataIndex: 'title', key: 'title', width: 150, ellipsis: true, render: (v: string) => <Text strong>{v}</Text> },
    { title: '费用分类', dataIndex: 'category', key: 'category', width: 85, align: 'center', render: (v: string) => <Tag>{v}</Tag> },
    { title: '金额', dataIndex: 'amount', key: 'amount', width: 100, align: 'right', render: amountRender },
    { title: '收款账户', key: 'recvAccount', width: 150, render: (_v: any, r: ReimbursementRecord) => recvAccountRender(r) },
    { title: '审核操作人', dataIndex: 'financeReviewer', key: 'financeReviewer', width: 100, align: 'center', render: (v: string) => v || '—' },
    { title: '支付操作人', key: 'payOperator', width: 100, align: 'center', render: (_v: any, r: ReimbursementRecord) => resolvePayOperator(r) || '—' },
    { title: '支付账户', dataIndex: 'payBankAccount', key: 'payBankAccount', width: 160, render: (v: string, r: ReimbursementRecord) => (
      v ? <div style={{ wordBreak: 'break-all' }}><div style={{ fontWeight: 500, fontSize: 12 }}>{v}</div><div style={{ fontSize: 11, color: '#888' }}>{r.payBankName}</div></div> : '—'
    ) },
    { title: '支付凭证', dataIndex: 'payScreenshots', key: 'payScreenshots', width: 100, align: 'center', render: (imgs: string[]) => receiptRender(imgs || []) },
    { title: '费用说明', dataIndex: 'description', key: 'description', width: 160, ellipsis: true, render: (v: string) => v || '—' },
    { title: '操作', key: 'action', width: 80, align: 'center', fixed: 'right', render: (_v, r: ReimbursementRecord) => (
      <Button size="small" type="link" icon={<EyeOutlined />} onClick={() => { setVoucherRecord(r); setVoucherVisible(true); }}>凭证</Button>
    ) },
  ];

  // 合并支付按申请人分组
  const applicantGroups = useMemo(() => {
    const groups: Record<string, ReimbursementRecord[]> = {};
    paymentRecords.forEach(r => {
      if (!groups[r.applicant]) groups[r.applicant] = [];
      groups[r.applicant].push(r);
    });
    return groups;
  }, [paymentRecords]);

  const analyticsMonthlyOption = useMemo(() => ({
    color: [PRIMARY, '#13c2c2'],
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: (value: number) => `¥${Number(value || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}`,
    },
    legend: { top: 0, right: 8, data: ['申请金额', '已支付金额'] },
    grid: { left: 54, right: 24, top: 42, bottom: 30 },
    xAxis: { type: 'category', data: reimbursementAnalytics.monthly.map(m => m.key), axisTick: { alignWithLabel: true } },
    yAxis: { type: 'value', axisLabel: { formatter: (value: number) => chartMoney(value) } },
    series: [
      {
        name: '申请金额',
        type: 'bar',
        data: reimbursementAnalytics.monthly.map(m => m.applyAmount),
        barMaxWidth: 38,
        itemStyle: { borderRadius: [4, 4, 0, 0] },
      },
      {
        name: '已支付金额',
        type: 'line',
        smooth: true,
        symbolSize: 7,
        data: reimbursementAnalytics.monthly.map(m => m.paidAmount),
        lineStyle: { width: 3 },
        areaStyle: { opacity: 0.08 },
      },
    ],
  }), [reimbursementAnalytics.monthly]);

  const analyticsCategoryOption = useMemo(() => ({
    color: ['#1e4a7e', '#1677ff', '#13c2c2', '#52c41a', '#faad14', '#fa8c16', '#eb2f96', '#722ed1', '#8c8c8c'],
    tooltip: {
      trigger: 'item',
      formatter: (params: any) => `${params.name}<br/>¥${Number(params.value || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}（${params.percent}%）`,
    },
    legend: { type: 'scroll', bottom: 0, left: 'center', itemWidth: 10, itemHeight: 10 },
    series: [{
      name: '费用分类',
      type: 'pie',
      radius: ['34%', '63%'],
      center: ['50%', '43%'],
      avoidLabelOverlap: true,
      itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 4 },
      label: { show: false },
      emphasis: { label: { show: true, fontSize: 13, fontWeight: 600, formatter: '{b}\n{d}%' } },
      data: reimbursementAnalytics.categories.map(c => ({ name: c.name, value: c.amount })),
    }],
  }), [reimbursementAnalytics.categories]);

  const analyticsDepartmentOption = useMemo(() => {
    const data = reimbursementAnalytics.departments.slice(0, 10);
    return {
      color: ['#597ef7'],
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        valueFormatter: (value: number) => `¥${Number(value || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}`,
      },
      grid: { left: 92, right: 28, top: 14, bottom: 24 },
      xAxis: { type: 'value', axisLabel: { formatter: (value: number) => chartMoney(value) } },
      yAxis: { type: 'category', inverse: true, data: data.map(d => d.name) },
      series: [{
        name: '申请金额',
        type: 'bar',
        data: data.map(d => d.amount),
        barMaxWidth: 24,
        itemStyle: { borderRadius: [0, 4, 4, 0] },
        label: { show: true, position: 'right', formatter: (p: any) => `¥${chartMoney(Number(p.value || 0))}` },
      }],
    };
  }, [reimbursementAnalytics.departments]);

  const amountCell = (value: number) => (
    <span style={{ fontFamily: 'monospace', color: PRIMARY, fontWeight: 600 }}>
      ¥{Number(value || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
    </span>
  );

  const analyticsApplicantColumns: ColumnsType<any> = [
    { title: '申请人', dataIndex: 'name', key: 'name', render: (v: string) => <Text strong>{v}</Text> },
    { title: '笔数', dataIndex: 'count', key: 'count', width: 70, align: 'center' },
    { title: '申请金额', dataIndex: 'amount', key: 'amount', align: 'right', render: amountCell },
    { title: '已支付', dataIndex: 'paidAmount', key: 'paidAmount', align: 'right', render: amountCell },
    { title: '待支付', dataIndex: 'pendingAmount', key: 'pendingAmount', align: 'right', render: amountCell },
  ];

  const analyticsReviewerColumns: ColumnsType<any> = [
    { title: '审核操作人', dataIndex: 'name', key: 'name', render: (v: string) => <Text strong>{v}</Text> },
    { title: '审核笔数', dataIndex: 'reviewCount', key: 'reviewCount', width: 90, align: 'center' },
    { title: '审核金额', dataIndex: 'reviewAmount', key: 'reviewAmount', align: 'right', render: amountCell },
    { title: '驳回笔数', dataIndex: 'rejectedCount', key: 'rejectedCount', width: 90, align: 'center', render: (v: number) => v ? <Tag color="red">{v}</Tag> : '—' },
  ];

  const analyticsPayerColumns: ColumnsType<any> = [
    { title: '支付操作人', dataIndex: 'name', key: 'name', render: (v: string) => <Text strong>{v}</Text> },
    { title: '支付笔数', dataIndex: 'count', key: 'count', width: 100, align: 'center' },
    { title: '支付金额', dataIndex: 'amount', key: 'amount', align: 'right', render: amountCell },
  ];

  return (
    <div ref={tableWrapRef} style={{ padding: 16, height: '100%', overflowY: activeTab === 'paid' ? 'hidden' : 'auto', overflowX: 'hidden' }}>
      <Card style={{ display: 'flex', flexDirection: 'column', minHeight: '100%' }} styles={{ body: { flex: 1, overflow: 'visible', display: 'flex', flexDirection: 'column' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <Title level={4} style={{ margin: 0, color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />报销管理</Title>
          <Space>
            <Button type="primary" icon={<PlusOutlined />} onClick={openApply}>申请报销</Button>
          </Space>
        </div>

        {/* 汇总统计 */}
        <Row gutter={12} style={{ marginBottom: 16 }}>
          <Col span={4}>
            <Card size="small" style={{ background: '#fffbe6', borderColor: '#ffe58f' }}>
              <Statistic title="我的待审核" value={stats.myPending} suffix="笔" valueStyle={{ color: '#d48806', fontSize: 18 }} />
            </Card>
          </Col>
          <Col span={4}>
            <Card size="small" style={{ background: '#e6f7ff', borderColor: '#91d5ff' }}>
              <Statistic title="我的待支付" value={stats.myApproved} suffix="笔" valueStyle={{ color: '#1890ff', fontSize: 18 }} />
            </Card>
          </Col>
          <Col span={4}>
            <Card size="small" style={{ background: '#f6ffed', borderColor: '#b7eb8f' }}>
              <Statistic title="我的已报销" value={stats.myPaid} precision={2} prefix="¥" valueStyle={{ color: '#52c41a', fontSize: 18 }} />
            </Card>
          </Col>
          <Col span={4}>
            <Card size="small" style={{ background: '#fff1f0', borderColor: '#ffa39e' }}>
              <Statistic title="待审核总数" value={stats.totalPendingReview} suffix="笔" valueStyle={{ color: '#ff4d4f', fontSize: 18 }} prefix={<Badge count={stats.totalPendingReview > 0 ? stats.totalPendingReview : 0} size="small" offset={[4, 0]} />} />
            </Card>
          </Col>
          <Col span={4}>
            <Card size="small" style={{ background: '#f0f5ff', borderColor: '#adc6ff' }}>
              <Statistic title="待支付总额" value={stats.totalPendingPay} precision={2} prefix="¥" valueStyle={{ color: PRIMARY, fontSize: 18 }} />
            </Card>
          </Col>
          <Col span={4}>
            <Card size="small">
              <Statistic title="本月已支付" value={stats.totalPaidMonth} precision={2} prefix="¥" valueStyle={{ color: '#52c41a', fontSize: 18 }} />
            </Card>
          </Col>
        </Row>

        {/* 搜索栏 */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <Input placeholder="搜索编号/标题/分类/说明/申请人" allowClear style={{ width: 260 }} value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            onPressEnter={() => setSearchApplied(searchInput)} />
          {activeTab === 'my' && (
            <Select placeholder="状态筛选" allowClear style={{ width: 120 }} value={statusFilter || undefined}
              onChange={v => setStatusFilter(v || '')}
              options={[
                { label: '待审核', value: 'pending_review' },
                { label: '已通过', value: 'approved' },
                { label: '已拒绝', value: 'rejected' },
                { label: '已支付', value: 'paid' },
                { label: '已取消', value: 'cancelled' },
              ]} />
          )}
          <DatePicker.RangePicker style={{ width: 240 }} value={dateRange as any}
            onChange={v => setDateRange(v as any)} />
          <Button type="primary" icon={<SearchOutlined />} onClick={() => {
            // 准确优先：查询先等服务器拉取完成（最多 4 秒、弱网回退）再重载本地，
            // 保证显示包含其他端最新提交的报销单
            const hideLoading = message.loading('正在同步最新数据…', 0);
            void (async () => {
              try {
                await hydrateFromServer(false, true);
              } finally {
                hideLoading();
              }
            })();
            setSearchApplied(searchInput);
            setDateRangeApplied(dateRange && dateRange[0] && dateRange[1] ? [dateRange[0].format('YYYY-MM-DD'), dateRange[1].format('YYYY-MM-DD')] : null);
          }}>查询</Button>
          <Button onClick={() => { setSearchInput(''); setSearchApplied(''); setStatusFilter(''); setDateRange(null); setDateRangeApplied(null); }}>重置</Button>
          <Button icon={<DownloadOutlined />} onClick={() => {
            const headers = ['申请日期', '部门', '报销标题', '费用分类', '金额', '费用说明', '申请人', '状态', '审核人', '审核意见', '支付日期', '支付账户'];
            const rows = myRecords.map(r => [
              r.applyDate, r.department || '', r.title, r.category, String(r.amount), r.description, r.applicantName,
              STATUS_MAP[r.status]?.text || r.status, r.financeReviewer || '', r.financeComment || '',
              r.payDate || '', r.payBankAccount || '',
            ]);
            const csv = '\ufeff' + [headers, ...rows].map(line => line.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `报销记录_${new Date().toLocaleDateString('zh-CN')}.csv`;
            a.click();
            URL.revokeObjectURL(a.href);
            message.success('已导出');
          }}>导出</Button>
        </div>

        {/* 标签页 */}
        <Tabs
          activeKey={activeTab}
          onChange={v => { setActiveTab(v); setTimeout(calcTableScrollY, 80); }}
          items={[
            {
              key: 'my',
              label: <span><FileTextOutlined /> 我的申请</span>,
              children: (
                <Table
                  loading={recordsLoading}
                  bordered
                  size="small"
                  rowKey="key"
                  scroll={{ x: 1950, y: tableScrollY }}
                  dataSource={myRecords}
                  columns={myColumns}
                  pagination={{ pageSize: pageSizeMy, showSizeChanger: true, showTotal: t => `共 ${t} 条`, onShowSizeChange: (_c, s) => setPageSizeMy(s) }}
                  locale={{ emptyText: <Empty description="暂无报销申请，点击「申请报销」开始" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                />
              ),
            },
            {
              key: 'review',
              label: <span><Badge count={reviewRecords.length} size="small" offset={[8, 0]}><ClockCircleOutlined /> 待审核</Badge></span>,
              children: (
                <div>
                  <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
                    {isAdmin && <Tooltip title={`负责人：${getManagerDisplayNames('review')}`}>
                      <Button size="small" icon={<SettingOutlined />} onClick={() => { setManagerSelectedUsers(tabManagers.review || []); setManagerModalTab('review'); }}>负责人设置</Button>
                    </Tooltip>}
                  </div>
                  {isTabManager('review') ? (
                    <Table
                      loading={recordsLoading}
                      bordered
                      size="small"
                      rowKey="key"
                      scroll={{ x: 1220, y: tableScrollY }}
                      dataSource={reviewRecords}
                      columns={reviewColumns}
                      pagination={{ pageSize: pageSizeReview, showSizeChanger: true, showTotal: t => `共 ${t} 条`, onShowSizeChange: (_c, s) => setPageSizeReview(s) }}
                      locale={{ emptyText: <Empty description="暂无待审核报销" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                    />
                  ) : (
                    <Empty description="您不是该模块的负责人，无法操作此页面" />
                  )}
                </div>
              ),
            },
            {
              key: 'payment',
              label: <span><Badge count={paymentRecords.length} size="small" offset={[8, 0]}><DollarOutlined /> 待支付</Badge></span>,
              children: (
                <div>
                  <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text type="secondary">通过审核后，出纳可在此进行支付。勾选同一申请人的多笔可合并支付。</Text>
                    <Space>
                      {isAdmin && <Tooltip title={`负责人：${getManagerDisplayNames('payment')}`}>
                        <Button size="small" icon={<SettingOutlined />} onClick={() => { setManagerSelectedUsers(tabManagers.payment || []); setManagerModalTab('payment'); }}>负责人设置</Button>
                      </Tooltip>}
                      <Button icon={<MergeCellsOutlined />} onClick={openBatchPay}
                        disabled={!Object.values(applicantGroups).some(recs => recs.length >= 2)}>合并支付</Button>
                    </Space>
                  </div>
                  {isTabManager('payment') ? (
                    <>
                  {/* 按申请人分组显示，每组带复选框 */}
                  {Object.entries(applicantGroups).map(([applicant, recs]) => (
                    <Card key={applicant} size="small" style={{ marginBottom: 12 }}
                      title={<span><Text strong>{recs[0].applicantName}</Text> <Tag color="blue">{recs.length} 笔待支付</Tag>
                        <Text type="secondary" style={{ marginLeft: 12 }}>合计 ¥{recs.reduce((s, r) => s + r.amount, 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Text></span>}>
                      <Table
                        bordered
                        size="small"
                        rowKey="key"
                        scroll={{ x: 980 }}
                        dataSource={recs}
                        columns={paymentColumns}
                        pagination={false}
                        rowSelection={{
                          selectedRowKeys: payCheckKeys[applicant] || [],
                          onChange: (keys) => setPayCheckKeys(prev => ({ ...prev, [applicant]: keys as string[] })),
                        }}
                      />
                    </Card>
                  ))}
                  {/* 勾选汇总浮动栏 */}
                  {payCheckedRecords.length > 0 && (
                    <div style={{
                      position: 'sticky', bottom: 0, zIndex: 10,
                      background: 'linear-gradient(90deg, #e6f7ff, #f0f5ff)',
                      border: '1px solid #91d5ff', borderRadius: 8,
                      padding: '10px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                      boxShadow: '0 -2px 8px rgba(0,0,0,0.08)',
                    }}>
                      <Space size={16}>
                        <Text>已勾选 <Text strong style={{ color: PRIMARY }}>{payCheckedRecords.length}</Text> 笔</Text>
                        <Text>合计金额 <Text strong style={{ color: PRIMARY, fontSize: 18, fontFamily: 'monospace' }}>
                          ¥{payCheckedTotal.toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
                        </Text></Text>
                        {payCheckedRecords.length > 0 && (() => {
                          const apps = Array.from(new Set(payCheckedRecords.map(r => r.applicant)));
                          if (apps.length > 1) return <Tag color="warning">包含不同申请人，合并支付需同一申请人</Tag>;
                          return <Tag color="success">{payCheckedRecords[0].applicantName}</Tag>;
                        })()}
                      </Space>
                      <Space>
                        <Button onClick={() => setPayCheckKeys({})}>清空勾选</Button>
                        <Button type="primary" icon={<MergeCellsOutlined />} style={{ color: '#fff' }}
                          disabled={payCheckedRecords.length < 2 || Array.from(new Set(payCheckedRecords.map(r => r.applicant))).length > 1}
                          onClick={handleBatchPayFromChecked}>
                          合并支付选中项
                        </Button>
                      </Space>
                    </div>
                  )}
                  {Object.keys(applicantGroups).length === 0 && (
                    <Empty description="暂无待支付报销" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                  )}
                    </>
                  ) : (
                    <Empty description="您不是该模块的负责人，无法操作此页面" />
                  )}
                </div>
              ),
            },
            {
              key: 'paid',
              label: <span><CheckCircleOutlined /> 已报销清单</span>,
              children: (
                <div>
                  <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text type="secondary">全部已完成支付的报销记录，可查看审核人、支付人及支付凭证。</Text>
                    <Space size={16}>
                      <Text>共 <Text strong>{paidRecords.length}</Text> 笔</Text>
                      <Text>合计 <Text strong style={{ color: PRIMARY, fontFamily: 'monospace' }}>
                        ¥{paidRecords.reduce((s, r) => s + r.amount, 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
                      </Text></Text>
                    </Space>
                  </div>
                  <Table
                    className="reimbursement-paid-table"
                    loading={recordsLoading}
                    bordered
                    size="small"
                    rowKey="key"
                    scroll={{ x: 1740, y: tableScrollY }}
                    dataSource={paidRecords}
                    columns={paidColumns}
                    pagination={{ pageSize: pageSizePaid, showSizeChanger: true, showTotal: t => `共 ${t} 条`, onShowSizeChange: (_c, s) => setPageSizePaid(s) }}
                    locale={{ emptyText: <Empty description="暂无已完成支付的报销" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                  />
                </div>
              ),
            },
            {
              key: 'analytics',
              label: <span><BarChartOutlined /> 报销统计分析</span>,
              children: (
                <div>
                  <div style={{ marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                      <Text strong style={{ fontSize: 16 }}>报销数据看板</Text>
                      <div style={{ marginTop: 2, fontSize: 12, color: '#8c8c8c' }}>
                        统计范围与上方搜索条件一致，日期筛选按“申请日期”计算；已取消单据不计入金额分析。
                      </div>
                    </div>
                    <Tag color="blue">筛选命中 {reimbursementAnalytics.rows.length} 笔</Tag>
                  </div>

                  {reimbursementAnalytics.rows.length === 0 ? (
                    <Empty description="当前筛选条件下暂无报销数据" />
                  ) : (
                    <>
                      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
                        <Col xs={24} sm={12} xl={6}>
                          <Card size="small" style={{ background: '#f0f5ff', borderColor: '#adc6ff' }}>
                            <Statistic title="有效报销笔数" value={reimbursementAnalytics.validRows.length} suffix="笔"
                              valueStyle={{ color: PRIMARY, fontSize: 24 }} />
                            <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>
                              另有 {reimbursementAnalytics.cancellationCount} 笔已取消
                            </div>
                          </Card>
                        </Col>
                        <Col xs={24} sm={12} xl={6}>
                          <Card size="small" style={{ background: '#f6ffed', borderColor: '#b7eb8f' }}>
                            <Statistic title="申请报销总额" value={reimbursementAnalytics.totalAmount} precision={2}
                              prefix="¥" valueStyle={{ color: '#389e0d', fontSize: 24 }} />
                            <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>不含已取消申请</div>
                          </Card>
                        </Col>
                        <Col xs={24} sm={12} xl={6}>
                          <Card size="small" style={{ background: '#f0f5ff', borderColor: '#91caff' }}>
                            <Statistic title="已完成支付金额" value={reimbursementAnalytics.paidAmount} precision={2}
                              prefix="¥" valueStyle={{ color: '#1677ff', fontSize: 24 }} />
                            <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>
                              {reimbursementAnalytics.paidRows.length} 笔 · 支付率 {reimbursementAnalytics.totalAmount ? (reimbursementAnalytics.paidAmount / reimbursementAnalytics.totalAmount * 100).toFixed(1) : '0.0'}%
                            </div>
                          </Card>
                        </Col>
                        <Col xs={24} sm={12} xl={6}>
                          <Card size="small" style={{ background: '#fffbe6', borderColor: '#ffe58f' }}>
                            <Statistic title="待支付金额" value={reimbursementAnalytics.pendingPayAmount} precision={2}
                              prefix="¥" valueStyle={{ color: '#d48806', fontSize: 24 }} />
                            <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>
                              待审核金额 ¥{reimbursementAnalytics.pendingReviewAmount.toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
                            </div>
                          </Card>
                        </Col>
                      </Row>

                      <Card size="small" style={{ marginBottom: 12 }}>
                        <Row gutter={[16, 12]}>
                          <Col xs={12} xl={6}>
                            <Statistic title="平均单笔金额" value={reimbursementAnalytics.avgAmount} precision={2} prefix="¥"
                              valueStyle={{ fontSize: 20, color: PRIMARY }} />
                          </Col>
                          <Col xs={12} xl={6}>
                            <Statistic title="审核通过率" value={reimbursementAnalytics.approvalRate} precision={1} suffix="%"
                              valueStyle={{ fontSize: 20, color: '#52c41a' }} />
                          </Col>
                          <Col xs={12} xl={6}>
                            <Statistic title="平均支付周期" value={reimbursementAnalytics.avgPayDays} precision={1} suffix="天"
                              valueStyle={{ fontSize: 20, color: '#1677ff' }} />
                          </Col>
                          <Col xs={12} xl={6}>
                            <Statistic title="驳回金额" value={reimbursementAnalytics.rejectedAmount} precision={2} prefix="¥"
                              valueStyle={{ fontSize: 20, color: '#ff4d4f' }} />
                          </Col>
                        </Row>
                      </Card>

                      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
                        <Col xs={24} xl={16}>
                          <Card size="small" title="月度报销趋势" extra={<Text type="secondary" style={{ fontSize: 12 }}>按申请月份统计</Text>}>
                            <React.Suspense fallback={<div style={{ height: 320 }} />}>
                              <EChartsLite option={analyticsMonthlyOption} style={{ height: 320 }} />
                            </React.Suspense>
                          </Card>
                        </Col>
                        <Col xs={24} xl={8}>
                          <Card size="small" title="费用分类占比">
                            {reimbursementAnalytics.categories.length > 0 ? (
                              <React.Suspense fallback={<div style={{ height: 320 }} />}>
                                <EChartsLite option={analyticsCategoryOption} style={{ height: 320 }} />
                              </React.Suspense>
                            ) : <Empty description="暂无分类数据" />}
                          </Card>
                        </Col>
                      </Row>

                      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
                        <Col xs={24} xl={12}>
                          <Card size="small" title="部门报销金额排行" extra={<Text type="secondary" style={{ fontSize: 12 }}>前 10 个部门</Text>}>
                            {reimbursementAnalytics.departments.length > 0 ? (
                              <React.Suspense fallback={<div style={{ height: 300 }} />}>
                                <EChartsLite option={analyticsDepartmentOption} style={{ height: 300 }} />
                              </React.Suspense>
                            ) : <Empty description="暂无部门数据" />}
                          </Card>
                        </Col>
                        <Col xs={24} xl={12}>
                          <Card size="small" title="流程状态分布">
                            <div style={{ height: 300, overflowY: 'auto', paddingRight: 4 }}>
                              {reimbursementAnalytics.statuses.map(item => {
                                const percent = reimbursementAnalytics.rows.length ? item.count / reimbursementAnalytics.rows.length * 100 : 0;
                                const strokeColor = item.status === 'paid' ? '#52c41a'
                                  : item.status === 'rejected' ? '#ff4d4f'
                                    : item.status === 'pending_review' ? '#faad14'
                                      : item.status === 'cancelled' ? '#bfbfbf'
                                        : '#1677ff';
                                return (
                                  <div key={item.status} style={{ marginBottom: 14 }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                                      <Space size={8}>
                                        <Tag color={item.color}>{item.label}</Tag>
                                        <Text strong>{item.count} 笔</Text>
                                      </Space>
                                      <Text type="secondary" style={{ fontSize: 12 }}>
                                        ¥{item.amount.toLocaleString('zh-CN', { minimumFractionDigits: 2 })} · {percent.toFixed(1)}%
                                      </Text>
                                    </div>
                                    <Progress percent={percent} showInfo={false} strokeColor={strokeColor} size="small" />
                                  </div>
                                );
                              })}
                            </div>
                          </Card>
                        </Col>
                      </Row>

                      <Row gutter={[12, 12]}>
                        <Col xs={24} xl={8}>
                          <Card size="small" title="申请人报销排行">
                            <Table
                              size="small"
                              rowKey="name"
                              scroll={{ x: 520 }}
                              dataSource={reimbursementAnalytics.applicants.slice(0, 8)}
                              columns={analyticsApplicantColumns}
                              pagination={false}
                              locale={{ emptyText: <Empty description="暂无申请人数据" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                            />
                          </Card>
                        </Col>
                        <Col xs={24} xl={8}>
                          <Card size="small" title="审核操作工作量">
                            <Table
                              size="small"
                              rowKey="name"
                              scroll={{ x: 480 }}
                              dataSource={reimbursementAnalytics.reviewers.slice(0, 8)}
                              columns={analyticsReviewerColumns}
                              pagination={false}
                              locale={{ emptyText: <Empty description="暂无审核人数据" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                            />
                          </Card>
                        </Col>
                        <Col xs={24} xl={8}>
                          <Card size="small" title="支付操作工作量">
                            <Table
                              size="small"
                              rowKey="name"
                              scroll={{ x: 420 }}
                              dataSource={reimbursementAnalytics.payers.slice(0, 8)}
                              columns={analyticsPayerColumns}
                              pagination={false}
                              locale={{ emptyText: <Empty description="暂无支付人数据" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                            />
                          </Card>
                        </Col>
                      </Row>
                    </>
                  )}
                </div>
              ),
            },
          ]}
        />
      </Card>

      {/* ==================== 申请报销弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />{editRecord ? (editRecord.status === 'rejected' ? '重新申请报销' : '编辑报销申请') : '申请报销'}</span>}
        open={applyVisible}
        onCancel={() => setApplyVisible(false)}
        onOk={handleApplySave}
        okText="提交"
        cancelText="取消"
        width={600}
        destroyOnClose
      >
        {/* 报销编号 */}
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>报销编号</div>
          <Input
            value={editRecord?.reimbursementNo || ''}
            placeholder="提交后自动生成"
            disabled
            style={{ fontFamily: 'monospace', color: '#1677ff', background: '#f5f5f5' }}
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>报销标题 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <Input placeholder="如：出差报销-北京客户拜访" value={formTitle} onChange={e => setFormTitle(e.target.value)} />
        </div>
        <Row gutter={12}>
          <Col span={12}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>费用分类 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <Select style={{ width: '100%' }} placeholder="选择分类" value={formCategory || undefined}
              onChange={v => setFormCategory(v)} options={EXPENSE_CATEGORIES} />
          </Col>
          <Col span={12}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>报销金额 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <InputNumber style={{ width: '100%' }} min={0} precision={2} prefix="¥" placeholder="请输入金额"
              value={formAmount} onChange={v => setFormAmount(v === null ? undefined : v)} />
          </Col>
        </Row>
        <div style={{ marginTop: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>费用说明</div>
          <Input.TextArea rows={3} placeholder="请详细描述费用用途、时间、参与人等" value={formDescription} onChange={e => setFormDescription(e.target.value)} />
        </div>
        {/* 收款账户选择 */}
        <div style={{ marginTop: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>收款账户</span>
            <Button size="small" type="link" icon={<PlusOutlined />} onClick={openRecvAddModal}>新增收款账户</Button>
          </div>
          <Select
            style={{ width: '100%' }}
            value={formReceivingAccount || undefined}
            placeholder="选择收款账户（支付宝/银行账户/收款码）"
            showSearch
            filterOption={(input, option) => String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())}
            onChange={v => setFormReceivingAccount(v)}
            options={receivingAccountOptions}
            allowClear
            onClear={() => setFormReceivingAccount('')}
            notFoundContent={
              <div style={{ textAlign: 'center', padding: '12px' }}>
                <div style={{ color: '#999', marginBottom: 4 }}>暂无收款账户</div>
                <div style={{ fontSize: 12, color: '#bbb' }}>点击上方「新增收款账户」按键添加，或在「日常记账-本人垫付」中添加</div>
              </div>
            }
          />
          <div style={{ fontSize: 11, color: '#999', marginTop: 4 }}>报销支付时将转入此账户；账户库按子账号独立，与日常记账-本人垫付共用</div>
        </div>
        {/* 发票/收据上传：点按钮失败时可直接在本区域按 Ctrl+V */}
        <div style={{ marginTop: 12, outline: 'none' }} tabIndex={0}
          onPaste={e => pasteImageTo(e, url => setFormReceipts(prev => [...prev, url]))}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>发票/收据</span>
            <Button size="small" icon={<SnippetsOutlined />} onClick={() => handlePasteImage(url => setFormReceipts(prev => [...prev, url]))}>粘贴剪切板</Button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {formReceipts.map((img, idx) => (
              <div key={idx} style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={absoluteImageUrl(img)} width={80} height={80} style={{ objectFit: 'cover', borderRadius: 6 }} />
                <Button size="small" danger type="text" icon={<DeleteOutlined />}
                  onClick={() => setFormReceipts(prev => prev.filter((_, i) => i !== idx))}
                  style={{ position: 'absolute', top: -6, right: -6, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
              </div>
            ))}
            <div
              style={{ width: 80, height: 80, border: '2px dashed #d9d9d9', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
              onClick={() => handleUploadImage(url => setFormReceipts(prev => [...prev, url]))}
            >
              <div style={{ textAlign: 'center' }}>
                <PictureOutlined style={{ fontSize: 20 }} />
                <div style={{ fontSize: 10, marginTop: 2 }}>上传</div>
              </div>
            </div>
          </div>
        </div>
        <div style={{ marginTop: 12, fontSize: 12, color: '#999' }}>申请人：{getDisplayName()}（自动记录）</div>
      </Modal>

      {/* ==================== 新增收款账户弹窗（与日常记账-本人垫付共用账户库） ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><WalletOutlined style={{ marginRight: 8 }} />新增收款账户</span>}
        open={recvModalVisible}
        onCancel={() => setRecvModalVisible(false)}
        onOk={handleSaveRecvAccount}
        confirmLoading={recvSaving}
        okText="保存"
        cancelText="取消"
        width={480}
        zIndex={1100}
        destroyOnClose
      >
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>账户类型 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <div style={{ display: 'flex', gap: 8 }}>
            {(['支付宝', '银行账户', '收款码'] as const).map(t => (
              <Button
                key={t}
                style={{
                  flex: 1,
                  background: recvFormType === t ? (t === '支付宝' ? '#1677ff' : t === '银行账户' ? PRIMARY : '#722ed1') : undefined,
                  borderColor: recvFormType === t ? (t === '支付宝' ? '#1677ff' : t === '银行账户' ? PRIMARY : '#722ed1') : undefined,
                  color: recvFormType === t ? '#fff' : undefined,
                  fontWeight: recvFormType === t ? 600 : 400,
                }}
                onClick={() => setRecvFormType(t)}
              >
                {t === '支付宝' ? '🟢' : t === '银行账户' ? '🏦' : '📱'} {t}
              </Button>
            ))}
          </div>
        </div>
        <Row gutter={12} style={{ marginBottom: 12 }}>
          <Col span={recvFormType === '收款码' ? 24 : 12}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>账户名称 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <Input placeholder="如：我的支付宝" value={recvFormName} onChange={e => setRecvFormName(e.target.value)} />
          </Col>
          {recvFormType !== '收款码' && (
            <Col span={12}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>账号 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input placeholder={recvFormType === '支付宝' ? '支付宝账号/手机号' : '银行卡号'} value={recvFormAccount} onChange={e => setRecvFormAccount(e.target.value)} />
            </Col>
          )}
        </Row>
        {recvFormType === '银行账户' && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>开户银行</div>
            <Input placeholder="如：中国工商银行" value={recvFormBank} onChange={e => setRecvFormBank(e.target.value)} />
          </div>
        )}
        {recvFormType === '收款码' && (
          <div style={{ marginBottom: 12, outline: 'none' }} tabIndex={0}
            onPaste={e => pasteImageTo(e, setRecvFormImage)}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>收款码图片 <span style={{ color: '#ff4d4f' }}>*</span></span>
              <Button size="small" icon={<SnippetsOutlined />} onClick={handleRecvPasteImage}>粘贴剪切板</Button>
            </div>
            {recvFormImage ? (
              <div style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={recvFormImage} width={150} height={150} style={{ objectFit: 'cover', borderRadius: 8 }} />
                <Button size="small" danger type="text" icon={<DeleteOutlined />}
                  onClick={() => setRecvFormImage('')}
                  style={{ position: 'absolute', top: -8, right: -8, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
              </div>
            ) : (
              <div
                style={{ width: 150, height: 150, border: '2px dashed #d9d9d9', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
                onClick={() => {
                  const input = document.createElement('input');
                  input.type = 'file'; input.accept = 'image/*';
                  input.onchange = async (ev: any) => {
                    const file = ev.target?.files?.[0];
                    if (!file) return;
                    if (file.size > 5 * 1024 * 1024) { message.warning('图片大小不能超过5MB'); return; }
                    const dataUrl = await compressImageFile(file);
                    setRecvFormImage(dataUrl);
                  };
                  input.click();
                }}
              >
                <div style={{ textAlign: 'center' }}>
                  <PictureOutlined style={{ fontSize: 22 }} />
                  <div style={{ fontSize: 11, marginTop: 4 }}>点击上传</div>
                </div>
              </div>
            )}
          </div>
        )}
        <div style={{ fontSize: 11, color: '#999' }}>账户库按子账号独立，保存后自动选中并同步到「日常记账-本人垫付」</div>
      </Modal>

      {/* ==================== 审核弹窗 ==================== */}
      <Modal
        title={<span style={{ color: reviewAction === 'approve' ? '#52c41a' : '#ff4d4f' }}>
          {reviewAction === 'approve' ? <CheckCircleOutlined /> : <ExclamationCircleOutlined />} {reviewAction === 'approve' ? '通过报销申请' : '拒绝报销申请'}
        </span>}
        open={reviewVisible}
        onCancel={() => setReviewVisible(false)}
        onOk={handleReviewConfirm}
        okText={reviewAction === 'approve' ? '确认通过' : '确认拒绝'}
        okButtonProps={{ danger: reviewAction === 'reject' }}
        cancelText="取消"
        width={480}
      >
        {reviewRecord && (
          <div style={{ background: '#fafafa', borderRadius: 8, padding: 16, marginBottom: 16 }}>
            <Row gutter={16}>
              <Col span={12}><Text type="secondary">申请人：</Text><Text>{reviewRecord.applicantName}</Text></Col>
              <Col span={12}><Text type="secondary">金额：</Text><Text strong style={{ color: PRIMARY }}>¥{reviewRecord.amount.toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Text></Col>
            </Row>
            <Row gutter={16} style={{ marginTop: 8 }}>
              <Col span={12}><Text type="secondary">分类：</Text><Text>{reviewRecord.category}</Text></Col>
              <Col span={12}><Text type="secondary">日期：</Text><Text>{reviewRecord.applyDate}</Text></Col>
            </Row>
            <div style={{ marginTop: 8 }}><Text type="secondary">标题：</Text><Text>{reviewRecord.title}</Text></div>
            {reviewRecord.description && <div style={{ marginTop: 8 }}><Text type="secondary">说明：</Text><Text>{reviewRecord.description}</Text></div>}
            {reviewRecord.receipts && reviewRecord.receipts.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <Text type="secondary">发票/收据：</Text>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                  {reviewRecord.receipts.map((img, idx) => (
                    <Image key={idx} src={absoluteImageUrl(img)} width={60} height={60} style={{ objectFit: 'cover', borderRadius: 4 }} />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        {reviewAction === 'approve' && (
          <div style={{ marginBottom: 12 }}>
            {!isAccountingMode(getDataOwner()) && (<>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>主分类 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Select style={{ width: '100%' }} placeholder="选择报销主分类（写入日常记账分类）"
                value={reviewMainCategory || undefined} onChange={v => setReviewMainCategory(v)}
                options={MAIN_EXPENSE_CATEGORIES} />
            </>)}
            <div style={{ marginTop: 4, fontSize: 12, color: '#999' }}>子分类：{reviewRecord?.category}（将写入记账备注）</div>
          </div>
        )}
        {reviewAction === 'approve' && isAccountingMode(getDataOwner()) && (
          <div style={{ marginBottom: 12, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>借方科目</div>
                <Select showSearch allowClear style={{ width: '100%' }} placeholder="请选择借方科目（默认空白）" value={reviewDebit || undefined}
                  onChange={v => setReviewDebit(v || '')} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>贷方科目</div>
                <Select showSearch style={{ width: '100%' }} value={reviewCredit} onChange={v => setReviewCredit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
              </div>
            </div>
            <div style={{ marginTop: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>说明与处理逻辑：贷方默认填充银行存款，借方需审核人员手动选择（默认空白，未选时支付时回退为管理费用）；出纳支付后系统按借/贷科目在「会计账薄-会计分录」生成 2 条分录，并将付款说明写入摘要。仅「会计账薄」开关开启时生效（开启时不再显示主分类）。</div>
          </div>
        )}
        <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>审核意见</div>
        <Input.TextArea rows={3} placeholder={reviewAction === 'approve' ? '可选填审核意见' : '请填写拒绝原因'}
          value={reviewComment} onChange={e => setReviewComment(e.target.value)} />
      </Modal>

      {/* ==================== 单笔支付弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />支付报销</span>}
        open={payVisible}
        onCancel={() => setPayVisible(false)}
        onOk={handlePayConfirm}
        okText="确认支付"
        cancelText="取消"
        width={560}
      >
        {payRecord && (
          <div style={{ background: '#fafafa', borderRadius: 8, padding: 16, marginBottom: 16 }}>
            <Row gutter={16}>
              <Col span={12}><Text type="secondary">申请人：</Text><Text>{payRecord.applicantName}</Text></Col>
              <Col span={12}><Text type="secondary">报销金额：</Text>
                <Text strong style={{ color: PRIMARY, fontSize: 18 }}>¥{payRecord.amount.toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Text>
              </Col>
            </Row>
            <Row gutter={16} style={{ marginTop: 8 }}>
              <Col span={12}><Text type="secondary">标题：</Text><Text>{payRecord.title}</Text></Col>
              <Col span={12}><Text type="secondary">分类：</Text><Text>{payRecord.category}</Text></Col>
            </Row>
            <Row gutter={16} style={{ marginTop: 8 }}>
              <Col span={24}><Text type="secondary">收款账户：</Text>{recvAccountRender(payRecord, true)}</Col>
            </Row>
          </div>
        )}
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>支付银行账户 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <Select style={{ width: '100%' }} placeholder="选择支付银行账户" value={payBankKey || undefined}
            onChange={v => setPayBankKey(v)} options={bankAccountOptions}
            showSearch filterOption={filterBankAccountOption} />
        </div>
        <div style={{ marginBottom: 12, outline: 'none' }} tabIndex={0}
          onPaste={e => pasteImageTo(e, url => setPayScreenshots(prev => [...prev, url]))}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>支付截图凭证 <span style={{ color: '#8c8c8c', fontWeight: 400 }}>（选填）</span></span>
            <Button size="small" icon={<SnippetsOutlined />} onClick={() => handlePasteImage(url => setPayScreenshots(prev => [...prev, url]))}>粘贴剪切板</Button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {payScreenshots.map((img, idx) => (
              <div key={idx} style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={absoluteImageUrl(img)} width={80} height={80} style={{ objectFit: 'cover', borderRadius: 6 }} />
                <Button size="small" danger type="text" icon={<DeleteOutlined />}
                  onClick={() => setPayScreenshots(prev => prev.filter((_, i) => i !== idx))}
                  style={{ position: 'absolute', top: -6, right: -6, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
              </div>
            ))}
            <div
              style={{ width: 80, height: 80, border: '2px dashed #d9d9d9', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
              onClick={() => handleUploadImage(url => setPayScreenshots(prev => [...prev, url]))}
            >
              <div style={{ textAlign: 'center' }}>
                <PictureOutlined style={{ fontSize: 20 }} />
                <div style={{ fontSize: 10, marginTop: 2 }}>上传</div>
              </div>
            </div>
          </div>
        </div>
        <div>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>支付备注</div>
          <Input placeholder="可选填" value={payRemark} onChange={e => setPayRemark(e.target.value)} />
        </div>
      </Modal>

      {/* ==================== 合并支付弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><MergeCellsOutlined style={{ marginRight: 8 }} />合并支付</span>}
        open={batchPayVisible}
        onCancel={() => setBatchPayVisible(false)}
        onOk={handleBatchPayConfirm}
        okText="确认合并支付"
        cancelText="取消"
        width={680}
      >
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>选择申请人</div>
          <Select style={{ width: '100%' }} value={batchApplicant || undefined}
            onChange={v => {
              setBatchApplicant(v);
              const recs = paymentRecords.filter(r => r.applicant === v);
              setBatchRecords(recs);
              setBatchSelectedKeys(recs.map(r => r.key));
            }}
            options={Object.entries(applicantGroups).map(([k, recs]) => ({
              label: `${recs[0].applicantName}（${recs.length} 笔，合计 ¥${recs.reduce((s, r) => s + r.amount, 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}）`,
              value: k,
            }))} />
        </div>
        {/* 汇总金额 */}
        <div style={{ background: '#f0f5ff', borderRadius: 8, padding: 16, marginBottom: 12, textAlign: 'center' }}>
          <Text type="secondary">本次合并支付金额</Text>
          <div style={{ fontSize: 28, fontWeight: 700, color: PRIMARY, fontFamily: 'monospace' }}>
            ¥{batchRecords.filter(r => batchSelectedKeys.includes(r.key))
              .reduce((s, r) => s + r.amount, 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
          </div>
          <Text type="secondary">{batchSelectedKeys.length} 笔报销</Text>
        </div>
        {/* 选择要合并的报销 */}
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>选择报销项（可取消勾选）</div>
          <Table
            loading={recordsLoading}
            bordered
            size="small"
            rowKey="key"
            dataSource={batchRecords}
            pagination={false}
            rowSelection={{
              selectedRowKeys: batchSelectedKeys,
              onChange: (keys) => setBatchSelectedKeys(keys as string[]),
            }}
            columns={[
              { title: '标题', dataIndex: 'title', key: 'title', width: 160 },
              { title: '分类', dataIndex: 'category', key: 'category', width: 80, render: (v: string) => <Tag>{v}</Tag> },
              { title: '金额', dataIndex: 'amount', key: 'amount', width: 110, align: 'right', render: amountRender },
              { title: '收款账户', key: 'recvAccount', width: 140, render: (_v: any, r: ReimbursementRecord) => recvAccountRender(r) },
              { title: '申请日期', dataIndex: 'applyDate', key: 'applyDate', width: 100 },
            ]}
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>支付银行账户 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <Select style={{ width: '100%' }} placeholder="选择支付银行账户" value={batchBankKey || undefined}
            onChange={v => setBatchBankKey(v)} options={bankAccountOptions}
            showSearch filterOption={filterBankAccountOption} />
        </div>
        <div style={{ marginBottom: 12, outline: 'none' }} tabIndex={0}
          onPaste={e => pasteImageTo(e, url => setBatchScreenshots(prev => [...prev, url]))}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>支付截图凭证 <span style={{ color: '#8c8c8c', fontWeight: 400 }}>（选填）</span></span>
            <Button size="small" icon={<SnippetsOutlined />} onClick={() => handlePasteImage(url => setBatchScreenshots(prev => [...prev, url]))}>粘贴剪切板</Button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {batchScreenshots.map((img, idx) => (
              <div key={idx} style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={absoluteImageUrl(img)} width={80} height={80} style={{ objectFit: 'cover', borderRadius: 6 }} />
                <Button size="small" danger type="text" icon={<DeleteOutlined />}
                  onClick={() => setBatchScreenshots(prev => prev.filter((_, i) => i !== idx))}
                  style={{ position: 'absolute', top: -6, right: -6, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
              </div>
            ))}
            <div
              style={{ width: 80, height: 80, border: '2px dashed #d9d9d9', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
              onClick={() => handleUploadImage(url => setBatchScreenshots(prev => [...prev, url]))}
            >
              <div style={{ textAlign: 'center' }}>
                <PictureOutlined style={{ fontSize: 20 }} />
                <div style={{ fontSize: 10, marginTop: 2 }}>上传</div>
              </div>
            </div>
          </div>
        </div>
        <div>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>支付备注</div>
          <Input placeholder="可选填" value={batchRemark} onChange={e => setBatchRemark(e.target.value)} />
        </div>
        {isAccountingMode(getDataOwner()) && (
          <div style={{ marginTop: 12, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>
            说明与处理逻辑：确认合并支付后，系统为勾选的每一笔报销分别按各自审核时确定的借/贷科目（借方回退为主分类/管理费用，贷方默认银行存款）在「会计账薄-会计分录」各生成 2 条分录，摘要含报销标题与支付备注；银行明细则合并为一笔支出。仅「会计账薄」开关开启时生效。
          </div>
        )}
      </Modal>

      {/* ==================== 记账凭证弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><FileTextOutlined style={{ marginRight: 8 }} />记账凭证</span>}
        open={voucherVisible}
        onCancel={() => setVoucherVisible(false)}
        footer={[
          <Button key="print" icon={<PrinterOutlined />} onClick={() => {
            const w = window.open('', '_blank', 'width=800,height=600');
            if (!w || !voucherRecord) return;
            const r = voucherRecord;
            const statusText = STATUS_MAP[r.status]?.text || r.status;
            w.document.write(`<html><head><title>记账凭证</title><style>
              body{font-family:'Microsoft YaHei',sans-serif;padding:40px;color:#333}
              .title{text-align:center;font-size:22px;font-weight:700;margin-bottom:24px;letter-spacing:6px}
              .voucher-no{text-align:right;font-size:12px;color:#888;margin-bottom:12px}
              table{width:100%;border-collapse:collapse;margin:12px 0}
              th,td{border:1px solid #333;padding:8px 12px;font-size:13px}
              th{background:#f0f0f0;text-align:left;width:120px;font-weight:600}
              .amount{text-align:right;font-size:16px;font-weight:700;font-family:monospace}
              .footer{margin-top:32px;display:flex;justify-content:space-between;font-size:13px}
              .stamp{text-align:center;margin-top:8px;color:#1e4a7e;font-weight:600}
              img{max-width:120px;max-height:120px;border:1px solid #ddd;border-radius:4px;margin:4px}
            </style></head><body>
              <div class="title">记 账 凭 证</div>
              <div class="voucher-no">凭证编号：${escapeHtml(r.key)}</div>
              <table>
                <tr><th>报销标题</th><td colspan="3">${escapeHtml(r.title)}</td></tr>
                <tr><th>凭证日期</th><td>${escapeHtml(r.payDate || dayjs().format('YYYY-MM-DD'))}</td><th>申请日期</th><td>${escapeHtml(r.applyDate)}</td></tr>
                <tr><th>费用分类</th><td>${escapeHtml(r.category)}</td><th>收支类型</th><td>支出</td></tr>
                <tr><th>报销金额</th><td class="amount" colspan="3">¥${(r.amount || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</td></tr>
                <tr><th>申请人</th><td>${escapeHtml(r.applicantName)}</td><th>状态</th><td>${escapeHtml(statusText)}</td></tr>
                <tr><th>审核人</th><td>${escapeHtml(r.financeReviewer || '—')}</td><th>审核日期</th><td>${escapeHtml(r.financeReviewDate || '—')}</td></tr>
                ${r.financeComment ? `<tr><th>审核意见</th><td colspan="3">${escapeHtml(r.financeComment)}</td></tr>` : ''}
                ${r.payBankAccount ? `<tr><th>付款账户</th><td>${escapeHtml(r.payBankAccount)}</td><th>开户银行</th><td>${escapeHtml(r.payBankName || '')}</td></tr>` : ''}
                <tr><th>费用说明</th><td colspan="3">${escapeHtml(r.description || '—')}</td></tr>
                ${r.payRemark ? `<tr><th>支付备注</th><td colspan="3">${escapeHtml(r.payRemark)}</td></tr>` : ''}
              </table>
              ${r.receipts?.length ? '<div style="margin-top:12px"><strong>发票/收据：</strong><br/>' + r.receipts.map((img: string) => `<img src="${safeImageUrl(absoluteImageUrl(img))}"/>`).join('') + '</div>' : ''}
              ${r.payScreenshots?.length ? '<div style="margin-top:12px"><strong>支付截图：</strong><br/>' + r.payScreenshots.map((img: string) => `<img src="${safeImageUrl(absoluteImageUrl(img))}"/>`).join('') + '</div>' : ''}
              <div class="footer">
                <div><div class="stamp">制单人：${escapeHtml(getDisplayName())}</div></div>
                <div><div class="stamp">审核人：${escapeHtml(r.financeReviewer || '—')}</div></div>
                <div><div class="stamp">支付操作人：${r.status === 'paid' ? escapeHtml(resolvePayOperator(r) || '—') : '—'}</div></div>
              </div>
            </body></html>`);
            w.document.close();
            w.print();
          }}>打印</Button>,
          <Button key="close" type="primary" onClick={() => setVoucherVisible(false)}>关闭</Button>,
        ]}
        width={680}
      >
        {voucherRecord && (() => {
          const r = voucherRecord;
          const statusInfo = STATUS_MAP[r.status] || { color: 'default', text: r.status };
          return (
            <div style={{ background: '#fafafa', borderRadius: 8, padding: 20 }}>
              {/* 凭证头部 */}
              <div style={{ textAlign: 'center', marginBottom: 20 }}>
                <div style={{ fontSize: 20, fontWeight: 700, letterSpacing: 6, color: PRIMARY }}>记 账 凭 证</div>
                <div style={{ fontSize: 12, color: '#999', marginTop: 4 }}>凭证编号：{r.key}</div>
              </div>
              {/* 凭证内容 */}
              <div style={{ border: '1px solid #e8e8e8', borderRadius: 6, overflow: 'hidden' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <tbody>
                    <tr>
                      <td style={{ ...voucherTdHead }}>报销标题</td>
                      <td colSpan={3} style={{ ...voucherTd }}>{r.title}</td>
                    </tr>
                    <tr>
                      <td style={{ ...voucherTdHead }}>凭证日期</td>
                      <td style={{ ...voucherTd }}>{r.payDate || dayjs().format('YYYY-MM-DD')}</td>
                      <td style={{ ...voucherTdHead }}>申请日期</td>
                      <td style={{ ...voucherTd }}>{r.applyDate}</td>
                    </tr>
                    <tr>
                      <td style={{ ...voucherTdHead }}>费用分类</td>
                      <td style={{ ...voucherTd }}><Tag>{r.category}</Tag></td>
                      <td style={{ ...voucherTdHead }}>收支类型</td>
                      <td style={{ ...voucherTd }}><Tag color="red">支出</Tag></td>
                    </tr>
                    <tr>
                      <td style={{ ...voucherTdHead }}>报销金额</td>
                      <td colSpan={3} style={{ ...voucherTd, textAlign: 'right', fontSize: 18, fontWeight: 700, fontFamily: 'monospace', color: PRIMARY }}>
                        ¥{(r.amount || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}
                      </td>
                    </tr>
                    <tr>
                      <td style={{ ...voucherTdHead }}>申请人</td>
                      <td style={{ ...voucherTd }}>{r.applicantName}</td>
                      <td style={{ ...voucherTdHead }}>状态</td>
                      <td style={{ ...voucherTd }}><Tag color={statusInfo.color}>{statusInfo.text}</Tag></td>
                    </tr>
                    <tr>
                      <td style={{ ...voucherTdHead }}>审核人</td>
                      <td style={{ ...voucherTd }}>{r.financeReviewer || '—'}</td>
                      <td style={{ ...voucherTdHead }}>审核日期</td>
                      <td style={{ ...voucherTd }}>{r.financeReviewDate || '—'}</td>
                    </tr>
                    {r.financeComment && (
                      <tr>
                        <td style={{ ...voucherTdHead }}>审核意见</td>
                        <td colSpan={3} style={{ ...voucherTd }}>{r.financeComment}</td>
                      </tr>
                    )}
                    {r.payBankAccount && (
                      <tr>
                        <td style={{ ...voucherTdHead }}>付款账户</td>
                        <td style={{ ...voucherTd }}>{r.payBankAccount}</td>
                        <td style={{ ...voucherTdHead }}>开户银行</td>
                        <td style={{ ...voucherTd }}>{r.payBankName || '—'}</td>
                      </tr>
                    )}
                    <tr>
                      <td style={{ ...voucherTdHead }}>费用说明</td>
                      <td colSpan={3} style={{ ...voucherTd }}>{r.description || '—'}</td>
                    </tr>
                    {r.payRemark && (
                      <tr>
                        <td style={{ ...voucherTdHead }}>支付备注</td>
                        <td colSpan={3} style={{ ...voucherTd }}>{r.payRemark}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {/* 附件区域 */}
              {((r.receipts?.length ?? 0) > 0 || (r.payScreenshots?.length ?? 0) > 0) && (
                <div style={{ marginTop: 16 }}>
                  {(r.receipts?.length ?? 0) > 0 && (
                    <div style={{ marginBottom: 12 }}>
                      <Text strong style={{ fontSize: 13 }}>发票/收据</Text>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                        {r.receipts.map((img, idx) => (
                          <Image key={idx} src={absoluteImageUrl(img)} width={80} height={80} style={{ objectFit: 'cover', borderRadius: 4 }} />
                        ))}
                      </div>
                    </div>
                  )}
                  {(r.payScreenshots?.length ?? 0) > 0 && (
                    <div>
                      <Text strong style={{ fontSize: 13 }}>支付截图</Text>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                        {(r.payScreenshots || []).map((img, idx) => (
                          <Image key={idx} src={absoluteImageUrl(img)} width={80} height={80} style={{ objectFit: 'cover', borderRadius: 4 }} />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
              {/* 签字区 */}
              <div style={{ marginTop: 24, display: 'flex', justifyContent: 'space-around', textAlign: 'center' }}>
                <div style={{ borderTop: '1px solid #d9d9d9', paddingTop: 8, minWidth: 120 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>制单人</Text>
                  <div style={{ fontWeight: 600, color: PRIMARY }}>{getDisplayName()}</div>
                </div>
                <div style={{ borderTop: '1px solid #d9d9d9', paddingTop: 8, minWidth: 120 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>审核人</Text>
                  <div style={{ fontWeight: 600, color: PRIMARY }}>{r.financeReviewer || '—'}</div>
                </div>
                <div style={{ borderTop: '1px solid #d9d9d9', paddingTop: 8, minWidth: 120 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>支付操作人</Text>
                  <div style={{ fontWeight: 600, color: PRIMARY }}>{r.status === 'paid' ? resolvePayOperator(r) || '—' : '—'}</div>
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* 负责人设置弹窗（与收/付申请同款） */}
      <Modal
        title={<span style={{ color: PRIMARY }}><SettingOutlined style={{ marginRight: 8 }} />负责人设置 — {managerModalTab === 'review' ? '待审核' : '待支付'}</span>}
        open={!!managerModalTab}
        onCancel={() => setManagerModalTab(null)}
        onOk={() => {
          if (!managerModalTab) return;
          saveManagers(managerModalTab, managerSelectedUsers);
          setManagerModalTab(null);
        }}
        okText="保存"
        cancelText="取消"
        width={520}
        destroyOnClose
      >
        <div style={{ marginBottom: 12, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>
          设置该模块的操作负责人。设置后仅负责人可操作此页面，未设置时所有人都可操作。
        </div>
        <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>选择负责人（可多选）</div>
        <Select
          mode="multiple"
          style={{ width: '100%' }}
          placeholder="请选择负责人（不选表示所有人都可操作）"
          value={managerSelectedUsers}
          onChange={setManagerSelectedUsers}
          options={allUserOptions}
          showSearch
          filterOption={(input, option) => String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())}
        />
        {managerSelectedUsers.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>当前负责人：</div>
            <Space wrap>
              {managerSelectedUsers.map((un: string) => {
                const opt = allUserOptions.find((o: any) => o.value === un);
                return <Tag key={un} closable onClose={() => setManagerSelectedUsers(prev => prev.filter((u: string) => u !== un))}>{opt?.label || un}</Tag>;
              })}
            </Space>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ReimbursementPage;
