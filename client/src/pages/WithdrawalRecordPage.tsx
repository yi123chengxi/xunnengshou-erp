import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Card, Table, Button, Space, message, Typography, Modal, Input, InputNumber, DatePicker,
  Row, Col, Select, Popconfirm, Tag, Upload, Image, Checkbox, notification, Tooltip, Descriptions, Alert,
} from 'antd';
import {
  PlusOutlined, DeleteOutlined, ReloadOutlined, UploadOutlined,
  DollarOutlined, BankOutlined, ShopOutlined, CheckCircleOutlined,
  EditOutlined, UndoOutlined, SettingOutlined, CloseCircleOutlined,
  WalletOutlined, TeamOutlined, ClearOutlined, SendOutlined, SearchOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import useResizableColumns from '../hooks/useResizableColumns';
import useDataOwner from '../hooks/useDataOwner';
import FieldConfigModal from '../components/FieldConfigModal';
import RechargePaymentCountdownAlert from '../components/RechargePaymentCountdownAlert';
import { safeSetItem } from '../utils/storageQuota';
import { flushDatasetUploadAsync, pullDatasetsForKeys } from '../utils/serverSync';
import { loadBankAccountsAsync, readLocalBankAccounts } from '../utils/bankAccountSource';
import {
  sendPrintClientNotification,
  isNotificationBlocked,
} from '../utils/pushNotification';
import {
  isRechargeFinanceManagerAvailable,
  listRechargeFinanceManagerOptions,
  loadRechargeFinanceManager,
  normalizeRechargeFinanceManager,
  rechargeFinanceManagerKey,
  saveRechargeFinanceManager,
} from '../utils/rechargeFinanceManager';
import {
  sendRechargeApprovalNotification,
  sendRechargePaidNotification,
} from '../utils/rechargeNotification';
import {
  formatRechargeCountdown,
  isUrgentRechargePlatform,
  rechargeDeadlineAt,
  rechargeUrgentAfterMs,
} from '../utils/rechargeCountdown';
import { closeTaskNotify, hasWithdrawRecordAroundLaunch, readWithdrawTaskLaunchAt } from '../utils/taskNotify';
import { applyIfChanged, broadcastLocalDataChange } from '../utils/useDatasetSyncReload';
import { subscribeRemoteDataset } from '../utils/remoteRefresh';
import { saveDataset, readFreshDataset } from '../utils/dataStore';
import {
  scopeShopRecords, scopeShops, canEditShopData, isShopPersonMe, isShopScopeAdmin,
  resolvePersonToUsername, resolveShopPersonDisplayName,
} from '../utils/shopScope';
import {
  isAccountingMode, pushBankTransaction, voidBankTransactions,
  writeAutoEntries, removeAutoEntries, loadSubjectOptions,
} from '../utils/accountingBridge';
import { getSessionOwner } from '../utils/dataOwner';
import { buildBankAccountOptions, filterBankAccountOption } from '../utils/bankAccountDisplay';
import { nextDailyVoucherNo } from '../utils/dailyVoucherNo';
import { attachImageToRecord, absoluteImageUrl, unregisterImageRef, deleteImage } from '../utils/imageSpace';
import { migrateRechargeQrImages, uploadRechargeQrImage } from '../utils/rechargeQrImageMigration';
import {
  listAllWithdrawals,
  createWithdrawal,
  updateWithdrawal,
  confirmWithdrawal,
  revokeWithdrawal,
  deleteWithdrawal,
  WithdrawalRecordDto,
} from '../utils/withdrawalApi';

const { Text, Title } = Typography;
const PRIMARY = '#1e4a7e';

// 银行品牌颜色映射
const BANK_COLORS: Record<string, string> = {
  '工商银行': '#c4161c', '建设银行': '#0051a5', '农业银行': '#00843e', '中国银行': '#c4161c',
  '招商银行': '#c4161c', '交通银行': '#003d79', '邮储银行': '#007a3d', '浦发银行': '#003d79',
  '民生银行': '#009e4f', '光大银行': '#7b2d8b', '中信银行': '#c4161c', '华夏银行': '#c4161c',
  '平安银行': '#f58220', '兴业银行': '#003d79', '广发银行': '#c4161c', '台州银行': '#0051a5',
  '微信': '#07c160', '支付宝': '#1677ff',
};
const getBankColor = (bankName: string): string => {
  for (const [keyword, color] of Object.entries(BANK_COLORS)) {
    if (bankName.includes(keyword)) return color;
  }
  return '#1e4a7e';
};
const getBankShortName = (bankName: string): string => {
  // 取银行名称前2个字作为简称
  const name = bankName.replace(/[\(（].+?[\)）]/g, '').trim();
  return name.length >= 2 ? name.slice(0, 2) : name;
};
// 银行卡号脱敏
const maskBankAccount = (v: string): string => {
  const s = String(v).replace(/\s/g, '');
  if (s.length <= 8) return s;
  return s.slice(0, 4) + ' **** **** ' + s.slice(-4);
};

// ===================== 类型定义 =====================
interface WithdrawalRecord {
  key: string;
  shopId: string;
  shopName: string;
  amount: number;
  accountName: string;     // 账户名称
  bankName: string;        // 开户银行（含支行）
  bankAccountNo: string;   // 银行账号
  bankAccountKey: string;  // 关联银行账户 key
  bankPerson?: string;     // 银行卡负责人（引用银行账户列表的负责人）
  screenshot: string;      // 图片空间地址（兼容旧字段名）
  screenshotUrl?: string;  // 图片空间读取地址
  screenshotThumbUrl?: string;
  screenshotImageId?: string;
  inputByName?: string;
  inputBy: string;
  createdAt: string;
  withdrawalDate: string;  // 提现日期
  confirmed: boolean;      // 是否已确认到账
  confirmedAt: string;     // 确认时间
  confirmedBy?: string;
  version?: number;
  status?: string;
}

interface ShopInfo {
  key: string;
  shopName: string;
  accountId: string;
  platform?: string;
  person?: string; // 负责人
}

interface BankAccount {
  key: string;
  name: string;
  bankName: string;
  branchName: string;
  bankAccountNo: string;
  accountType: string;
  person?: string; // 负责人
}

type RechargeStatus = 'pending' | 'paid' | 'rejected' | 'cancelled';

interface RechargeRecord {
  key: string;
  shopId: string;
  shopName: string;
  shopCode: string;          // 店铺编码
  platform: string;          // 所属平台
  amount: number;            // 充值金额
  qrcode: string;            // 充值二维码
  qrcodeImageId?: string;    // 图片空间二维码 ID
  accountName: string;       // 账户名称
  bankName: string;          // 开户银行
  bankAccountNo: string;     // 银行账号
  bankAccountKey?: string;   // 银行账户唯一键
  applicant: string;         // 申请人
  operator: string;          // 操作人
  financePerson: string;     // 财务负责人
  status: RechargeStatus;    // 状态
  rejectReason?: string;     // 驳回原因
  paidAt?: string;            // 充值日期（确认支付时间）
  createdAt: string;
  createdAtMs?: number;       // 创建时间戳（跨电脑倒计时统一口径）
  updatedAt: string;
}

/** 根据用户名查找显示名称 */
const getDisplayName = (username: string): string => {
  if (!username) return '—';
  // 优先从当前账号的子账号列表中查找（accounts_${owner}），确保匹配本账号下的用户
  try {
    const owner = getSessionOwner();
    const accounts = JSON.parse(localStorage.getItem('accounts_' + owner) || '[]');
    const acc = accounts.find((a: any) => a.username === username);
    if (acc) return acc.displayName || acc.person || username;
  } catch { /* ignore */ }
  // 回退到全局 registeredUsers
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const user = users.find((u: any) => u.username === username);
    if (user) return user.displayName || user.contactPerson || user.companyName || username;
  } catch { /* ignore */ }
  return username;
};

const fmt = (v: number | undefined | null) => {
  if (v === undefined || v === null || isNaN(v)) return '—';
  return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const rechargeCreatedAtText = (record: RechargeRecord): string => {
  const stored = String(record.createdAt || '').trim();
  if (stored) return stored;
  const matched = /^rech-(\d{13})$/.exec(String(record.key || ''));
  return matched ? dayjs(Number(matched[1])).format('YYYY-MM-DD HH:mm:ss') : '—';
};

/** 充值记录排序时间：优先创建时间，旧数据缺字段时从 rech-<毫秒时间戳> 的 key 还原。 */
const rechargeCreatedAtMs = (record: RechargeRecord): number => {
  const explicit = Number(record.createdAtMs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const stored = String(record.createdAt || '').trim();
  if (stored) {
    const numeric = Number(stored);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = dayjs(stored).valueOf();
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const matched = /^rech-(\d{13})$/.exec(String(record.key || ''));
  return matched ? Number(matched[1]) || 0 : 0;
};

/** 表格倒计时独立计时，避免整页每秒重渲染。 */
const RechargeCountdownCell: React.FC<{ record: RechargeRecord }> = ({ record }) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (record.status !== 'pending') return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [record.status, record.key, record.createdAtMs, record.createdAt, record.platform]);

  if (record.status !== 'pending') return <Text type="secondary">—</Text>;
  const createdAtMs = rechargeCreatedAtMs(record);
  if (!createdAtMs) return <Text type="secondary">—</Text>;
  const deadlineAt = rechargeDeadlineAt(createdAtMs, record.platform);
  const remaining = Math.max(0, deadlineAt - nowMs);
  const expired = remaining <= 0;
  const urgentAfter = rechargeUrgentAfterMs(record.platform);
  const urgentStage = urgentAfter > 0 && nowMs >= createdAtMs + urgentAfter;
  return (
    <Tooltip title={expired
      ? '支付倒计时已结束'
      : isUrgentRechargePlatform(record.platform)
        ? '拼多多/抖音支付时限 5 分钟'
        : '其他平台支付时限 10 分钟'}>
      <Text
        strong
        style={{
          color: expired ? '#ff4d4f' : urgentStage ? '#cf1322' : undefined,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {formatRechargeCountdown(remaining)}
      </Text>
    </Tooltip>
  );
};

/** 安全解析 localStorage 里的列表值：非法 JSON 或非数组一律当作空表 */
const readList = <T = any>(raw: string | null): T[] => {
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

const withdrawalFromDto = (dto: WithdrawalRecordDto): WithdrawalRecord => ({
  key: dto.key,
  shopId: dto.shopId,
  shopName: dto.shopName,
  amount: Number(dto.amount) || 0,
  accountName: dto.accountName,
  bankName: dto.bankName,
  bankAccountNo: dto.bankAccountNo,
  bankAccountKey: dto.bankAccountKey,
  bankPerson: dto.bankPerson || '',
  screenshot: dto.screenshotUrl || dto.screenshot || '',
  screenshotUrl: dto.screenshotUrl || dto.screenshot || '',
  screenshotThumbUrl: dto.screenshotThumbUrl || dto.screenshotUrl || dto.screenshot || '',
  screenshotImageId: dto.screenshotImageId || '',
  inputBy: dto.inputBy || '',
  inputByName: dto.inputByName || '',
  createdAt: dto.createdAt || '',
  withdrawalDate: dto.withdrawalDate || '',
  confirmed: dto.confirmed === true,
  confirmedAt: dto.confirmedAt || '',
  confirmedBy: dto.confirmedBy || '',
  version: Number(dto.version) || 1,
  status: dto.status || '',
});

// ===================== 主组件 =====================
const WithdrawalRecordPage: React.FC = () => {
  const owner = useDataOwner();
  const storageKey = `withdrawal_record_${owner}`;
  const serverCacheKey = `withdrawal_records_cache_v2_${owner}`;
  const shopKey = `shop_info_${owner}`;
  const bankKey = `pageData_finance_bank-account_${owner}`;
  const rechargeFinanceKey = rechargeFinanceManagerKey(owner);
  const refreshKeys = useMemo(() => [
    shopKey, bankKey,
    `recharge_record_${owner}`,
    rechargeFinanceKey,
    `withdrawal_task_status_${owner}`,
    `shopmgr_managers_${owner}`,
  ], [shopKey, bankKey, owner, rechargeFinanceKey]);

  const [records, setRecords] = useState<WithdrawalRecord[]>([]);
  const reloadSeqRef = React.useRef(0);
  const [shops, setShops] = useState<ShopInfo[]>([]);
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  // 提现记录搜索（双态：输入态绑控件、已应用态供过滤 memo 读取，点查询/回车才生效，与充值记录同构）
  // status 取 '' | 'pending_confirm' | 'confirmed'：作废（voided）由服务端软删（deleted=1）不会下发，
  // 列表实际只存在两态，因此下拉只给两项，且与状态列的 r.confirmed 判定完全同源
  const WD_SEARCH_EMPTY = { shopName: '', bankAccountNo: '', bankName: '', status: '', operator: '', dateStart: '', dateEnd: '' };
  const [wdSearch, setWdSearch] = useState({ ...WD_SEARCH_EMPTY });
  const [wdAppliedSearch, setWdAppliedSearch] = useState({ ...WD_SEARCH_EMPTY });
  // 查询要顺带回源服务端，实现下移到「数据加载」区（依赖 reload / syncFromServer）
  const handleWdSearchReset = useCallback(() => {
    setWdSearch({ ...WD_SEARCH_EMPTY });
    setWdAppliedSearch({ ...WD_SEARCH_EMPTY });
  }, []);

  // 负责人可见范围统一由「店铺管理 → 负责人设置」（shopmgr_managers_）控制，
  // 本页不再维护独立的 withdrawal_recharge_managers_ 名单：两套名单在不同时刻各自生效时，
  // 同一条记录会“一会儿在、一会儿不在”，即用户反馈的充值记录列表信息闪现消失。
  const [mgrPermSig, setMgrPermSig] = useState<string>(() => localStorage.getItem(`shopmgr_managers_${owner}`) || '[]');

  // 新增/编辑弹窗
  const [editVisible, setEditVisible] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editingKey, setEditingKey] = useState<string>('');
  const [formShop, setFormShop] = useState<string>('');
  const [formAmount, setFormAmount] = useState<number>(0);
  const [formBankKey, setFormBankKey] = useState<string>('');  // 选择的银行账户key
  const [formAccountName, setFormAccountName] = useState<string>('');
  const [formBankName, setFormBankName] = useState<string>('');
  const [formBankAccountNo, setFormBankAccountNo] = useState<string>('');
  const [formBankPerson, setFormBankPerson] = useState<string>('');  // 银行卡负责人（自动引用银行账户负责人）
  const [formScreenshot, setFormScreenshot] = useState<string>('');
  const [formScreenshotFile, setFormScreenshotFile] = useState<File | null>(null);
  const [formScreenshotImageId, setFormScreenshotImageId] = useState<string>('');
  const [withdrawalSaving, setWithdrawalSaving] = useState(false);
  const [formWithdrawalDate, setFormWithdrawalDate] = useState<string>(dayjs().format('YYYY-MM-DD'));

  // 子标签页
  const [activeTab, setActiveTab] = useState<'withdrawal' | 'recharge'>('withdrawal');
  const [tableScrollY, setTableScrollY] = useState(360);
  const activeTableHostRef = React.useRef<HTMLDivElement | null>(null);
  const measureActiveTable = useCallback(() => {
    const host = activeTableHostRef.current;
    if (!host) return;
    const header = host.querySelector('.ant-table-header') as HTMLElement | null;
    const pagination = host.querySelector('.ant-pagination') as HTMLElement | null;
    const available = host.clientHeight - (header?.offsetHeight || 48) - (pagination?.offsetHeight || 44) - 8;
    const next = Math.max(140, Math.floor(available));
    setTableScrollY(prev => Math.abs(prev - next) > 1 ? next : prev);
  }, []);

  React.useLayoutEffect(() => {
    measureActiveTable();
    const host = activeTableHostRef.current;
    const observer = typeof ResizeObserver !== 'undefined' && host
      ? new ResizeObserver(() => measureActiveTable())
      : null;
    if (observer && host) observer.observe(host);
    const onResize = () => measureActiveTable();
    window.addEventListener('resize', onResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [activeTab, measureActiveTable]);

  // ===================== 发起提现任务 =====================
  const [withdrawTaskVisible, setWithdrawTaskVisible] = useState(false);
  const [withdrawTaskSelected, setWithdrawTaskSelected] = useState<string[]>([]); // 选中的店铺key
  const [withdrawTaskFilter, setWithdrawTaskFilter] = useState<{
    shopName: string;
    person: string;
    status: 'all' | 'pending' | 'withdrawn';
  }>({ shopName: '', person: '', status: 'all' });
  const taskStatusKey = `withdrawal_task_status_${owner}`;
  // 活跃的提现任务通知（店铺key → 店铺名称）
  const [activeTaskNotifs, setActiveTaskNotifs] = useState<Map<string, string>>(new Map());
  const taskNotifTimersRef = React.useRef<Map<string, NodeJS.Timeout>>(new Map());

  // ===================== 充值记录状态 =====================
  const rechargeKey = `recharge_record_${owner}`;
  const [rechargeRecords, setRechargeRecords] = useState<RechargeRecord[]>([]);
  const rechargeRecordsRef = React.useRef<RechargeRecord[]>([]);
  React.useEffect(() => { rechargeRecordsRef.current = rechargeRecords; }, [rechargeRecords]);
  // 账号列表提前加载，供财务负责人设置/申请充值下拉共用
  const [accounts, setAccounts] = useState<any[]>([]);
  const loadAccounts = useCallback(() => {
    try {
      const data = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]');
      const next = Array.isArray(data) ? data.filter((a: any) => a.status !== 'disabled') : [];
      setAccounts(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
    } catch { setAccounts([]); }
  }, [owner]);
  useEffect(() => { loadAccounts(); }, [loadAccounts]);
  const canManageRechargeFinance = isShopScopeAdmin();
  const financeManagerOptions = useMemo(
    () => listRechargeFinanceManagerOptions(owner),
    [owner, accounts],
  );
  const [rechargeFinanceManager, setRechargeFinanceManager] = useState<string>(() => loadRechargeFinanceManager(owner));
  const [rechargeFinanceModalVisible, setRechargeFinanceModalVisible] = useState(false);
  const [rechargeFinanceDraft, setRechargeFinanceDraft] = useState('');
  const [rechargeFinanceSaving, setRechargeFinanceSaving] = useState(false);
  const [rechFieldOrder, setRechFieldOrder] = useState<string[]>(() => {
    try {
      const s = localStorage.getItem(`rechFieldOrder_${owner}`);
      if (s) {
        const arr = JSON.parse(s);
        if (Array.isArray(arr) && arr.length) {
          if (!arr.includes('paidAt')) arr.push('paidAt');
          if (!arr.includes('createdAt')) {
            const paidAtIndex = arr.indexOf('paidAt');
            arr.splice(paidAtIndex >= 0 ? paidAtIndex : arr.length, 0, 'createdAt');
          }
          if (!arr.includes('payCountdown')) {
            const createdAtIndex = arr.indexOf('createdAt');
            arr.splice(createdAtIndex >= 0 ? createdAtIndex + 1 : arr.length, 0, 'payCountdown');
          }
          return arr;
        }
      }
    } catch {}
    return ['shopName', 'shopCode', 'platform', 'amount', 'qrcode', 'accountName', 'bankName', 'bankAccountNo', 'applicant', 'operator', 'financePerson', 'status', 'createdAt', 'payCountdown', 'paidAt'];
  });
  const [rechFieldVis, setRechFieldVis] = useState<Record<string, boolean>>(() => {
    try {
      const s = localStorage.getItem(`rechFieldVis_${owner}`);
      if (s) {
        const d = JSON.parse(s);
        if (d.paidAt === undefined) d.paidAt = true;
        if (d.createdAt === undefined) d.createdAt = true;
        if (d.payCountdown === undefined) d.payCountdown = true;
        return d;
      }
    } catch {}
    const d: Record<string, boolean> = {}; ['shopName','shopCode','platform','amount','qrcode','accountName','bankName','bankAccountNo','applicant','operator','financePerson','status','createdAt','payCountdown','paidAt'].forEach(k => d[k] = true); return d;
  });
  const [rechFieldConfigVisible, setRechFieldConfigVisible] = useState(false);
  // 充值记录搜索状态
  const [rechSearch, setRechSearch] = useState({
    shopName: '', platform: '', bankAccountNo: '', applicant: '', operator: '', financePerson: '', paidAtStart: '', paidAtEnd: '', amountRange: '',
  });
  const [rechAppliedSearch, setRechAppliedSearch] = useState({
    shopName: '', platform: '', bankAccountNo: '', applicant: '', operator: '', financePerson: '', paidAtStart: '', paidAtEnd: '', amountRange: '',
  });
  // 同提现查询：点搜索要一并回源，实现下移到「数据加载」区
  const handleRechSearchReset = useCallback(() => {
    const empty = { shopName: '', platform: '', bankAccountNo: '', applicant: '', operator: '', financePerson: '', paidAtStart: '', paidAtEnd: '', amountRange: '' };
    setRechSearch(empty);
    setRechAppliedSearch(empty);
  }, []);
  // 店铺列表尚未落地（同步进行中/刚登进来）时不做店铺维度过滤：
  // 否则 scopeShopRecords 会把每条记录判为“不属于任何可见店铺”而整表清空，
  // 下一轮同步拉到店铺后又恢复——正是“表单信息经常消失，过会又显示”的形态。
  // mgrPermSig 进依赖：负责人名单变动后重新切 scope 结果，不靠店铺/记录引用变化顺带重算。
  const scopedRecords = useMemo(() => (shops.length === 0 ? records : scopeShopRecords(owner, shops, records)), [owner, shops, records, mgrPermSig]);
  const scopedRechRecords = useMemo(() => (shops.length === 0 ? rechargeRecords : scopeShopRecords(owner, shops, rechargeRecords)), [owner, shops, rechargeRecords, mgrPermSig]);
  const baseRecords = scopedRecords;
  const baseRechRecords = scopedRechRecords;

  // 申请充值弹窗的店铺下拉：只列负责人是本人的店铺（比列表的查看权限更严，
  // 因为这是店铺本人向财务发起资金申请的入口）；主账号豁免，否则管理员无法代录。
  // person 存的是显示名，必须走 isShopPersonMe 别名集合比对，不能直接等于 username。
  const myShops = useMemo(() => (
    isShopScopeAdmin() ? shops : shops.filter(s => isShopPersonMe(owner, s.person))
  ), [shops, owner, mgrPermSig]);

  // 提现录入弹窗的店铺下拉：与「店铺列表」的查看权限完全同源（负责人名单勾选查看→全部店铺，
  // 否则本人 + 本组组员的店铺），店铺列表里看不到的店铺不出现在下拉里。
  // 收紧/放宽到列表口径不会造成越权：新增记录的录入人恒为本人，canEditShopData 对自己创建的记录恒可编辑/删除。
  const wdEntryShops = useMemo(() => scopeShops(owner, shops), [owner, shops, mgrPermSig]);

  // 充值记录搜索过滤
  const filteredRechRecords = useMemo(() => {
    const { shopName, platform, bankAccountNo, applicant, operator, financePerson, paidAtStart, paidAtEnd, amountRange } = rechAppliedSearch;
    return baseRechRecords.filter(r => {
      if (shopName && !String(r.shopName || '').toLowerCase().includes(shopName.toLowerCase())) return false;
      if (platform && !String(r.platform || '').toLowerCase().includes(platform.toLowerCase())) return false;
      if (bankAccountNo && !String(r.bankAccountNo || '').includes(bankAccountNo)) return false;
      if (applicant && !String(r.applicant || '').toLowerCase().includes(applicant.toLowerCase())) return false;
      if (operator && !String(r.operator || '').toLowerCase().includes(operator.toLowerCase())) return false;
      if (financePerson && !String(r.financePerson || '').toLowerCase().includes(financePerson.toLowerCase())) return false;
      if (paidAtStart || paidAtEnd) {
        const recDate = String(r.paidAt || '').substring(0, 10); // YYYY-MM-DD
        if (paidAtStart && recDate < paidAtStart) return false;
        if (paidAtEnd && recDate > paidAtEnd) return false;
      }
      // 金额区间解析：支持 100-5000, 100~5000, >1000, <500, >=1000, <=500, 1000 格式
      if (amountRange.trim()) {
        const amt = Number(r.amount) || 0;
        const rangeStr = amountRange.trim();
        // 匹配 >=, <=, >, < 格式
        const opMatch = rangeStr.match(/^([><]=?)\s*(\d+(?:\.\d+)?)$/);
        if (opMatch) {
          const op = opMatch[1];
          const val = Number(opMatch[2]);
          if (op === '>=' && amt < val) return false;
          if (op === '<=' && amt > val) return false;
          if (op === '>' && amt <= val) return false;
          if (op === '<' && amt >= val) return false;
        } else {
          // 匹配 100-5000 或 100~5000 格式
          const rangeMatch = rangeStr.match(/^(\d+(?:\.\d+)?)\s*[-~～]\s*(\d+(?:\.\d+)?)$/);
          if (rangeMatch) {
            const min = Number(rangeMatch[1]);
            const max = Number(rangeMatch[2]);
            if (amt < min || amt > max) return false;
          } else {
            // 匹配单个数字（精确匹配）
            const single = Number(rangeStr);
            if (!isNaN(single) && amt !== single) return false;
          }
        }
      }
      return true;
    }).sort((a, b) => rechargeCreatedAtMs(b) - rechargeCreatedAtMs(a));
  }, [baseRechRecords, rechAppliedSearch]);

  // 所属平台选项（从店铺数据中提取）
  const platformOptions = useMemo(() => {
    const set = new Set<string>();
    shops.forEach(s => { if (s.platform) set.add(s.platform); });
    return Array.from(set).map(p => ({ label: p, value: p }));
  }, [shops]);
  // 银行账号选项（从银行账户数据中提取）
  const bankAccountOptions = useMemo(() => {
    const usable = bankAccounts.filter((bank: any) => bank.bankAccountNo);
    return buildBankAccountOptions(usable, bank => String(bank.bankAccountNo || ''));
  }, [bankAccounts]);
  const RECH_ALL_FIELDS = [
    { key: 'shopName', label: '店铺名称', width: 140 }, { key: 'shopCode', label: '店铺编码', width: 120 },
    { key: 'platform', label: '所属平台', width: 100 }, { key: 'amount', label: '充值金额', width: 110 },
    { key: 'qrcode', label: '充值二维码', width: 80 }, { key: 'accountName', label: '账户名称', width: 100 },
    { key: 'bankName', label: '开户银行', width: 180 }, { key: 'bankAccountNo', label: '银行账号', width: 180 },
    { key: 'applicant', label: '申请人', width: 80 }, { key: 'operator', label: '操作人', width: 80 },
    { key: 'financePerson', label: '财务负责人', width: 100 },
    { key: 'status', label: '状态', width: 90 },
    { key: 'createdAt', label: '创建时间', width: 170 },
    { key: 'payCountdown', label: '支付倒计时', width: 120 },
    { key: 'paidAt', label: '充值日期', width: 140 },
  ];
  // 动态计算 scroll.x，确保表头与数据列对齐
  const rechScrollX = useMemo(() => {
    const visibleWidth = RECH_ALL_FIELDS
      .filter(f => rechFieldVis[f.key])
      .reduce((sum, f) => sum + (f.width || 100), 0);
    return visibleWidth + 200; // +200 为操作列
  }, [rechFieldVis]);
  const { wrapColumns: wrapRechCols } = useResizableColumns<RechargeRecord>(`colWidths_recharge_${owner}`);

  // 申请充值弹窗
  const [applyVisible, setApplyVisible] = useState(false);
  const [applyEditKey, setApplyEditKey] = useState<string | null>(null); // 编辑记录时的 key
  const [applyShop, setApplyShop] = useState<string>('');
  const [applyAmount, setApplyAmount] = useState<number>(0);
  const [applyQrcode, setApplyQrcode] = useState<string>('');
  const [applyFinancePerson, setApplyFinancePerson] = useState<string>('');
  const [applySubmitting, setApplySubmitting] = useState(false);
  const applySubmittingRef = React.useRef(false);
  const qrcodeFileRef = React.useRef<HTMLInputElement>(null);

  // 确认支付弹窗
  const [payVisible, setPayVisible] = useState(false);
  const [payRecord, setPayRecord] = useState<RechargeRecord | null>(null);
  const [payBankKey, setPayBankKey] = useState<string>('');
  const [paySubmitting, setPaySubmitting] = useState(false);
  const paySubmittingRef = React.useRef(false);

  // 驳回弹窗
  const [rejectVisible, setRejectVisible] = useState(false);
  const [rejectRecord, setRejectRecord] = useState<RechargeRecord | null>(null);
  const [rejectReason, setRejectReason] = useState<string>('');
  const [rejectReasons] = useState<string[]>(['金额不符', '信息有误', '暂不处理', '其他']);

  // ===================== 会计账薄联动状态 =====================
  const acctMode = isAccountingMode(owner);
  const [subjectOptions, setSubjectOptions] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => { if (acctMode) setSubjectOptions(loadSubjectOptions(owner)); }, [acctMode, owner]);
  // #8 提现确认到账弹窗（会计模式）
  const [wdConfirmVisible, setWdConfirmVisible] = useState(false);
  const [wdConfirmRecord, setWdConfirmRecord] = useState<WithdrawalRecord | null>(null);
  const [wdDebit, setWdDebit] = useState<string>('银行存款');
  const [wdCredit, setWdCredit] = useState<string>('应收账款');
  // #9 充值确认支付借/贷（会计模式）
  const [rechDebit, setRechDebit] = useState<string>('销售费用');
  const [rechCredit, setRechCredit] = useState<string>('银行存款');

  // ===================== 数据加载 =====================
  // 提现记录的服务端权威源是 /api/withdrawals 专用真表，本机写入只落 serverCacheKey，
  // 早已不再写 withdrawal_record_<owner>（该遗留键现由错桶归并流程排空，多数租户读到空数组）。
  // 旧实现在每轮 reload 开头都拿它铺一次底，于是「同步落地 / 窗口回焦」每触发一轮，表格就
  // 先被换成陈旧甚至空白的一帧、等真表返回再填回来——这就是用户看到的“过会闪一下”。
  // 现在：仅首屏铺本地快照，之后一律「数据集新鲜副本 + 提现真表」一次性覆盖，
  // 内容没变时 applyIfChanged 保持原引用，一整轮回源连一次重渲染都不会产生。
  const lastServerJsonRef = React.useRef('');
  const reload = useCallback((opts: { initial?: boolean } = {}): Promise<void> => {
    const seq = ++reloadSeqRef.current;
    if (opts.initial) {
      // 首屏用上一轮落盘的缓存铺底（这才是真表的本地镜像，不是已排空的遗留键）
      applyIfChanged(setRecords, readList(localStorage.getItem(serverCacheKey)));
      applyIfChanged(setShops, readList(localStorage.getItem(shopKey)));
      applyIfChanged(setBankAccounts, readList(localStorage.getItem(bankKey)));
      applyIfChanged(setRechargeRecords, readList(localStorage.getItem(rechargeKey)));
      setRechargeFinanceManager(loadRechargeFinanceManager(owner));
    }
    setMgrPermSig(localStorage.getItem(`shopmgr_managers_${owner}`) || '[]');
    loadAccounts();
    // 门店、银行账户和充值记录走数据集新鲜副本；提现记录只认专用真表。
    const keys = [shopKey, bankKey, rechargeKey, rechargeFinanceKey];
    return (async () => {
      const raws = await Promise.all(keys.map(k => readFreshDataset(k).catch(() => null)));
      if (seq !== reloadSeqRef.current) return;
      applyIfChanged(setShops, readList(raws[0]));
      applyIfChanged(setBankAccounts, readList(raws[1]));
      applyIfChanged(setRechargeRecords, readList(raws[2]));
      const nextFinanceManager = normalizeRechargeFinanceManager(owner, raws[3]);
      setRechargeFinanceManager(prev => prev === nextFinanceManager ? prev : nextFinanceManager);
      try {
        const serverList = await listAllWithdrawals();
        if (seq !== reloadSeqRef.current) return;
        const next = serverList.map(withdrawalFromDto);
        const json = JSON.stringify(next);
        // 与上一轮完全一致时连本地缓存都不重写：自动回源不得留下磁盘与同步副作用
        if (json === lastServerJsonRef.current) return;
        lastServerJsonRef.current = json;
        applyIfChanged(setRecords, next);
        saveDataset(serverCacheKey, json);
      } catch {
        // 旧服务端或暂时断网时保留本地缓存显示，不把整表回写到通用同步链路。
        try {
          const cachedRaw = await readFreshDataset(serverCacheKey);
          if (seq !== reloadSeqRef.current) return;
          if (cachedRaw) { applyIfChanged(setRecords, readList(cachedRaw)); return; }
          // 专用缓存也没有（首屏且断网）才退回遗留键，宁可显示旧数据也不给空表
          applyIfChanged(setRecords, readList(localStorage.getItem(storageKey)));
        } catch { /* ignore */ }
      }
    })();
  }, [storageKey, serverCacheKey, shopKey, bankKey, rechargeKey, rechargeFinanceKey, owner, loadAccounts]);
  useEffect(() => {
    void reload({ initial: true });
    let cancelled = false;
    // 银行账户以服务器记录表为准；未打开过银行账户页或本地是旧缓存时也会自动更新。
    void loadBankAccountsAsync(owner).then(list => {
      if (!cancelled && Array.isArray(list)) applyIfChanged(setBankAccounts, list as BankAccount[]);
    }).catch(() => { /* 保留本地缓存 */ });
    return () => { cancelled = true; };
  }, [reload, owner]);

  // 自动触发（同步落地 / 窗口回焦 / 标签页转可见）合并成一次防抖静默回源：
  // 一次同步往往连着派发好几个事件，不合并就会连打几轮请求；防抖后的回源只在
  // 数据真的变了才重渲染，所以不会再把表格刷得一闪一闪。
  const autoReloadTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleSilentReload = useCallback(() => {
    if (autoReloadTimerRef.current) return;
    autoReloadTimerRef.current = setTimeout(() => {
      autoReloadTimerRef.current = null;
      void reload();
    }, 1500);
  }, [reload]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') scheduleSilentReload(); };
    window.addEventListener('sync-data-updated', scheduleSilentReload);
    window.addEventListener('focus', scheduleSilentReload);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (autoReloadTimerRef.current) clearTimeout(autoReloadTimerRef.current);
      autoReloadTimerRef.current = null;
      window.removeEventListener('sync-data-updated', scheduleSilentReload);
      window.removeEventListener('focus', scheduleSilentReload);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [scheduleSilentReload]);

  // 其他账号浏览器的新增/确认/删除/撤回走服务端 WebSocket 广播：/api/withdrawals 每次写入
  // 都会 notifyDatasetUpdated('withdrawal_records_<owner>')，本页订阅后约半秒静默回源，
  // 不必等轮询就出现在表格里（广播不达时由下面的低频兜底补齐）。
  // 本页是 KeepAlive 保活页，切到别的标签页时不再回源，切回来由 visibilitychange 补一次。
  useEffect(() => subscribeRemoteDataset([`withdrawal_records_${owner}`, rechargeKey, rechargeFinanceKey], () => {
    if (document.visibilityState === 'visible') void reload();
  }), [owner, rechargeKey, rechargeFinanceKey, reload]);

  // 保活页面低频静默比对（与收/付款申请页同口径）：只在标签页可见时跑，无变化不重渲染
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, 60000);
    return () => clearInterval(timer);
  }, [reload]);

  // 监听全局支付弹窗确认后的刷新事件
  useEffect(() => {
    const handleRechargeUpdated = () => { void reload(); };
    window.addEventListener('recharge-record-updated', handleRechargeUpdated);
    return () => window.removeEventListener('recharge-record-updated', handleRechargeUpdated);
  }, [reload]);

  // 同浏览器多标签页修改财务负责人或账号列表时立即回读
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === rechargeFinanceKey) setRechargeFinanceManager(loadRechargeFinanceManager(owner));
      if (e.key === `accounts_${owner}`) loadAccounts();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [owner, rechargeFinanceKey, loadAccounts]);

  // ===================== 显式取数（查询 / 搜索 / 刷新） =====================
  /** 强制回源：先把服务端数据集拉到本地（充值/店铺/银行账户/任务状态），再读提现专用真表覆盖列表 */
  const syncFromServer = useCallback(async (opts: { withTip?: boolean } = {}) => {
    const hide = opts.withTip ? message.loading('正在同步最新数据…', 0) : null;
    // 弱网时提示最多挂 8 秒，后台回源继续，落地后自动覆盖显示，不让按钮看起来卡死
    const timeout = new Promise<void>(resolve => { setTimeout(resolve, 8000); });
    try {
      await Promise.race([
        (async () => {
          try { await pullDatasetsForKeys(refreshKeys, { force: true }); } catch { /* 离线时保留本地显示 */ }
          await reload();
        })(),
        timeout,
      ]);
    } finally {
      if (hide) hide();
    }
  }, [reload, refreshKeys]);

  const handleWdSearchApply = useCallback(() => {
    setWdAppliedSearch({ ...wdSearch });
    void syncFromServer();
  }, [wdSearch, syncFromServer]);
  const handleRechSearchApply = useCallback(() => {
    setRechAppliedSearch({ ...rechSearch });
    void syncFromServer();
  }, [rechSearch, syncFromServer]);

  // 组件挂载时检查是否有待处理的充值通知跳转
  useEffect(() => {
    const pending = sessionStorage.getItem('navigate_recharge_tab');
    if (pending) {
      sessionStorage.removeItem('navigate_recharge_tab');
      setActiveTab('recharge');
    }
  }, []);

  // 监听全局充值通知点击：本页已挂载时直接打开确认支付弹窗，并标记事件已消费（阻止通知层回退跳转）
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      const recordKey = detail.recordKey;
      if (typeof detail.markConsumed === 'function') detail.markConsumed();
      if (!recordKey) return;
      const rec = rechargeRecords.find(r => r.key === recordKey);
      if (!rec || rec.status !== 'pending') return;
      setPayRecord(rec); setPayBankKey(''); setRechDebit('销售费用'); setRechCredit('银行存款'); setPayVisible(true);
    };
    window.addEventListener('show-recharge-pay', handler);
    return () => window.removeEventListener('show-recharge-pay', handler);
  }, [rechargeRecords]);

  // 挂载时消费通知点击留言（其他页面点击充值审批通知跳转而来）
  // 注意：留言只在成功打开弹窗后删除——StrictMode 双调用/重挂载会先 cleanup 再重新执行，
  // 若进 effect 就删键，第二次执行读不到留言 → 冷启动跳转后确认支付弹窗永不弹出
  useEffect(() => {
    const t = setTimeout(() => {
      const pendingKey = sessionStorage.getItem('open_recharge_pay_key');
      if (!pendingKey) return;
      let list: any[] = [];
      try { list = JSON.parse(localStorage.getItem(`recharge_record_${owner}`) || '[]'); } catch { list = []; }
      const rec = list.find((r: any) => r.key === pendingKey && r.status === 'pending');
      if (!rec) { sessionStorage.removeItem('open_recharge_pay_key'); return; }
      sessionStorage.removeItem('open_recharge_pay_key');
      setActiveTab('recharge');
      setPayRecord(rec); setPayBankKey(''); setRechDebit('销售费用'); setRechCredit('银行存款'); setPayVisible(true);
    }, 400);
    return () => clearTimeout(t);
  }, [owner]);

  // 页面加载时恢复通知 — 已移至布局层（rechargeNotification 共享模块）全局处理，避免重复弹窗

  // ========== 提现任务通知轮询：每1分钟检查，已提现→终止，未提现→重新通知 ==========
  useEffect(() => {
    if (activeTaskNotifs.size === 0) return;
    const interval = setInterval(() => {
      const latestRecords = records;
      const resolved: string[] = [];
      activeTaskNotifs.forEach((shopName, shopKey) => {
        // 以发布任务时间为锚点：发布前 3 天内起的记录均视为已办理（不设上限，只要提现了就不再催）
        const hasWithdrawn = hasWithdrawRecordAroundLaunch(
          latestRecords, shopName, readWithdrawTaskLaunchAt(owner, shopKey)
        );
        if (hasWithdrawn) {
          // 已提现 → 终止并撤下已弹的提醒卡片（只停弹不关闭会造成完成后必须人工关闭）
          resolved.push(shopKey);
          closeTaskNotify(`withdraw-task-${shopKey}`);
          closeTaskNotify(`withdraw-task-remind-${shopKey}`);
          closeTaskNotify(`wd-task-${shopKey}`);
        } else {
          // 未提现 → 仅当前用户是负责人时才重新发送本地通知（shop.person 存显示名，需用别名匹配）
          const shop = shops.find(s => s.key === shopKey);
          if (isShopPersonMe(owner, shop?.person)) {
            const remindTitle = '提现任务提醒';
            const remindBody = `店铺「${shopName}」提现任务仍未完成，请及时处理`;
            const person = resolvePersonToUsername(owner, shop?.person || '');
            if (person) {
              void sendPrintClientNotification(
                person,
                remindTitle,
                remindBody,
                {
                  type: 'withdraw-task',
                  recordKey: shopKey,
                  url: window.location.origin + '/purchaser/finance/shop-management',
                },
              );
            }
          }
        }
      });
      if (resolved.length > 0) {
        setActiveTaskNotifs(prev => {
          const next = new Map(prev);
          resolved.forEach(k => next.delete(k));
          return next;
        });
      }
    }, 60000); // 每1分钟检查一次
    return () => clearInterval(interval);
  }, [activeTaskNotifs, records, shops, owner]);

  // 组件卸载时清理定时器
  useEffect(() => {
    return () => {
      taskNotifTimersRef.current.forEach(t => clearTimeout(t));
    };
  }, []);

  const cacheServerRecords = (list: WithdrawalRecord[]) => {
    reloadSeqRef.current++;
    setRecords(list);
    // 只写本地专用缓存；不再写 withdrawal_record_<owner> 通用同步键。
    const json = JSON.stringify(list);
    lastServerJsonRef.current = json;
    saveDataset(serverCacheKey, json);
    broadcastLocalDataChange();
  };

  const replaceServerRecord = (dto: WithdrawalRecordDto) => {
    const next = withdrawalFromDto(dto);
    const exists = records.some(item => item.key === next.key);
    const updated = exists
      ? records.map(item => item.key === next.key ? next : item)
      : [next, ...records];
    cacheServerRecords(updated);
    return updated;
  };

  const saveRechRecords = (list: RechargeRecord[]) => {
    reloadSeqRef.current++;
    const json = JSON.stringify(list);
    safeSetItem(rechargeKey, json);
    safeSetItem(`${rechargeKey}_ts`, String(Date.now()));
    saveDataset(rechargeKey, json);
    rechargeRecordsRef.current = list;
    setRechargeRecords(list);
    const uploadPromise = flushDatasetUploadAsync(rechargeKey, json).catch(() => false);
    broadcastLocalDataChange();
    return uploadPromise;
  };

  // 历史充值二维码 Base64 自动迁入图片空间，避免整表超过 localStorage 配额。
  const rechargeQrAttemptedRef = React.useRef<Set<string>>(new Set());
  const rechargeQrMigratingRef = React.useRef(false);
  useEffect(() => {
    if (rechargeQrMigratingRef.current) return;
    const qrSig = (r: RechargeRecord) => `${r.key}:${String(r.qrcode || '').length}:${String(r.qrcode || '').slice(-32)}`;
    const hasPending = rechargeRecords.some(r =>
      /^data:image\//i.test(String(r.qrcode || '')) && !rechargeQrAttemptedRef.current.has(qrSig(r)));
    if (!hasPending) return;
    const snapshot = rechargeRecordsRef.current;
    snapshot.forEach(r => {
      if (/^data:image\//i.test(String(r.qrcode || ''))) rechargeQrAttemptedRef.current.add(qrSig(r));
    });
    rechargeQrMigratingRef.current = true;
    void migrateRechargeQrImages(snapshot).then(result => {
      if (result.migratedRecords === 0) return;
      const beforeQr = new Map(snapshot.map(r => [r.key, String(r.qrcode || '')]));
      const migratedByKey = new Map(
        result.list
          .filter(r => /^data:image\//i.test(beforeQr.get(r.key) || '') && !/^data:image\//i.test(String(r.qrcode || '')))
          .map(r => [r.key, r]),
      );
      let changed = false;
      const latest = rechargeRecordsRef.current;
      const merged = latest.map(item => {
        const migrated = migratedByKey.get(item.key);
        if (migrated && String(item.qrcode || '') === beforeQr.get(item.key)) {
          changed = true;
          return migrated;
        }
        return item;
      });
      if (!changed) return;
      void saveRechRecords(merged);
      message.success(`已将 ${result.migratedImages} 张历史充值二维码迁移到图片空间`);
    }).catch(err => {
      console.warn('[recharge-qr-image] 历史二维码迁移失败:', err?.message || err);
    }).finally(() => {
      rechargeQrMigratingRef.current = false;
    });
  }, [rechargeRecords, rechargeKey]);

  // ========== 提现任务相关 ==========
  // 检查店铺是否已办理提现：提现记录落在发布任务时间前 3 天内或发布之后任意时间（不设上限）；
  // 该店铺无在途任务（取不到发布时刻）时退回旧的「最近 3 天」口径
  const getShopWithdrawStatus = useCallback((shopKey: string, shopName: string): boolean =>
    hasWithdrawRecordAroundLaunch(records, shopName, readWithdrawTaskLaunchAt(owner, shopKey)),
  [records, owner]);

  const filteredWithdrawTaskShops = useMemo(() => {
    const shopQuery = withdrawTaskFilter.shopName.trim().toLowerCase();
    const personQuery = withdrawTaskFilter.person.trim().toLowerCase();
    return shops.filter(shop => {
      if (shopQuery && !String(shop.shopName || '').toLowerCase().includes(shopQuery)) return false;
      if (personQuery) {
        const displayName = resolveShopPersonDisplayName(owner, shop.person || '');
        const haystack = `${displayName} ${shop.person || ''}`.toLowerCase();
        if (!haystack.includes(personQuery)) return false;
      }
      if (withdrawTaskFilter.status !== 'all') {
        const done = getShopWithdrawStatus(shop.key, shop.shopName);
        if (withdrawTaskFilter.status === 'withdrawn' && !done) return false;
        if (withdrawTaskFilter.status === 'pending' && done) return false;
      }
      return true;
    });
  }, [shops, withdrawTaskFilter, owner, getShopWithdrawStatus]);

  const updateWithdrawTaskFilter = (patch: Partial<typeof withdrawTaskFilter>) => {
    setWithdrawTaskFilter(prev => ({ ...prev, ...patch }));
    // 筛选变化后清空勾选，防止把被隐藏的店铺误当成已选任务一起提交。
    setWithdrawTaskSelected([]);
  };

  // 发起提现任务
  const handleLaunchWithdrawTask = useCallback(() => {
    if (withdrawTaskSelected.length === 0) {
      message.warning('请至少选择一个店铺'); return;
    }
    const selectedShops = filteredWithdrawTaskShops.filter(s => withdrawTaskSelected.includes(s.key));
    if (selectedShops.length === 0) {
      message.warning('请至少选择一个当前筛选结果中的店铺'); return;
    }
    const newNotifs = new Map(activeTaskNotifs);
    // 为每个店铺发送通知
    selectedShops.forEach(shop => {
      newNotifs.set(shop.key, shop.shopName);
      const notifTitle = '提现任务通知';
      const notifBody = `店铺「${shop.shopName}」有新的提现任务，请及时处理`;
      // 仅发送到负责人登录的打印客户端；弹窗开关由服务端统一判断。
      const person = resolvePersonToUsername(owner, shop.person || '');
      if (person) {
        void sendPrintClientNotification(person, notifTitle, notifBody, {
          type: 'withdraw-task',
          recordKey: shop.key,
          url: window.location.origin + '/purchaser/finance/shop-management',
        });
      }
    });
    setActiveTaskNotifs(newNotifs);
    // 保存任务状态：必须走 safeSetItem（已入同步白名单），经写入钩子上传服务端，
    // 负责人电脑拉取后由 PurchaserLayout 全局通知恢复弹窗；裸 setItem 无配额保护易静默丢写
    try {
      const taskData: Record<string, string> = JSON.parse(localStorage.getItem(taskStatusKey) || '{}');
      selectedShops.forEach(shop => { taskData[shop.key] = dayjs().format('YYYY-MM-DD HH:mm'); });
      safeSetItem(taskStatusKey, JSON.stringify(taskData));
    } catch { /* ignore */ }
    message.success(`已向 ${selectedShops.length} 个店铺负责人发起提现任务`);
    setWithdrawTaskVisible(false);
    setWithdrawTaskSelected([]);
  }, [filteredWithdrawTaskShops, withdrawTaskSelected, taskStatusKey, activeTaskNotifs, owner]);

  // 清空提现任务状态
  const handleClearWithdrawTask = useCallback(() => {
    Modal.confirm({
      title: '确认清空提现状态？',
      content: '清空后所有店铺的提现状态将重置，可重新发起提现任务',
      okText: '确认清空', okType: 'danger', cancelText: '取消',
      onOk: () => {
        // 排空上传而非 removeItem：服务端仍留旧快照时下次拉取会把任务复活
        safeSetItem(taskStatusKey, '{}');
        // 清除所有页面内通知、定时器和活跃通知状态
        activeTaskNotifs.forEach((_, shopKey) => {
          notification.destroy(`withdraw-task-${shopKey}`);
        });
        taskNotifTimersRef.current.forEach(t => clearTimeout(t));
        taskNotifTimersRef.current.clear();
        setActiveTaskNotifs(new Map());
        message.success('提现任务状态已清空');
      },
    });
  }, [taskStatusKey, activeTaskNotifs]);

  // ===================== 充值记录 CRUD =====================
  const openRechargeFinanceSettings = () => {
    if (!canManageRechargeFinance) {
      message.warning('仅主账号可设置财务负责人');
      return;
    }
    loadAccounts();
    const current = loadRechargeFinanceManager(owner);
    setRechargeFinanceDraft(current && isRechargeFinanceManagerAvailable(owner, current) ? current : '');
    setRechargeFinanceModalVisible(true);
  };

  const handleSaveRechargeFinanceManager = async () => {
    if (!canManageRechargeFinance) {
      message.warning('仅主账号可设置财务负责人');
      return;
    }
    if (!rechargeFinanceDraft) {
      message.warning('请选择财务负责人');
      return;
    }
    if (!isRechargeFinanceManagerAvailable(owner, rechargeFinanceDraft)) {
      message.warning('所选财务负责人已停用或不存在，请重新选择');
      return;
    }
    setRechargeFinanceSaving(true);
    try {
      const synced = await saveRechargeFinanceManager(owner, rechargeFinanceDraft);
      const saved = loadRechargeFinanceManager(owner);
      setRechargeFinanceManager(saved);
      setRechargeFinanceModalVisible(false);
      message.success('财务负责人设置已保存');
      if (!synced) message.warning('设置已保存到本机，尚未同步到服务器，请检查网络后重试');
    } finally {
      setRechargeFinanceSaving(false);
    }
  };

  /** 新申请必须使用统一设置；编辑历史记录时若尚未设置，则兼容其原来的财务负责人。 */
  const resolveApplyFinancePerson = (record?: RechargeRecord | null): string => {
    const configured = loadRechargeFinanceManager(owner);
    const fallback = record ? normalizeRechargeFinanceManager(owner, record.financePerson) : '';
    const candidate = configured || fallback;
    if (candidate && isRechargeFinanceManagerAvailable(owner, candidate)) {
      if (configured && configured !== rechargeFinanceManager) setRechargeFinanceManager(configured);
      return candidate;
    }
    if (configured) {
      message.warning('当前财务负责人已停用或不存在，请重新设置财务负责人');
      if (canManageRechargeFinance) {
        setRechargeFinanceDraft('');
        setRechargeFinanceModalVisible(true);
      }
    } else {
      message.warning(canManageRechargeFinance ? '请先设置财务负责人' : '请先联系主账号设置财务负责人');
      if (canManageRechargeFinance) {
        setRechargeFinanceDraft('');
        setRechargeFinanceModalVisible(true);
      }
    }
    return '';
  };

  const openRechargeApply = (record?: RechargeRecord | null) => {
    const financePerson = resolveApplyFinancePerson(record);
    if (!financePerson) return;
    setApplyEditKey(record?.key || null);
    setApplyShop(record?.shopId || '');
    setApplyAmount(record?.amount || 0);
    setApplyQrcode(record?.qrcode || '');
    setApplyFinancePerson(financePerson);
    setApplyVisible(true);
  };

  const handleApplyRecharge = async () => {
    if (applySubmittingRef.current) return;
    if (!applyShop) { message.warning('请选择店铺'); return; }
    if (!applyAmount || applyAmount <= 0) { message.warning('请输入充值金额'); return; }
    const financePerson = normalizeRechargeFinanceManager(owner, applyFinancePerson)
      || loadRechargeFinanceManager(owner);
    if (!financePerson) { message.warning('请先设置财务负责人'); return; }
    if (!isRechargeFinanceManagerAvailable(owner, financePerson)) {
      message.warning('财务负责人已停用或不存在，请重新设置');
      return;
    }
    const shop = shops.find(s => s.key === applyShop);
    const currentUser = localStorage.getItem('username') || '';
    const editKey = applyEditKey;
    const existingRec = editKey ? rechargeRecords.find(r => r.key === editKey) : null;
    if (editKey && !existingRec) {
      message.error('未找到原充值记录，请刷新后重试');
      return;
    }

    applySubmittingRef.current = true;
    setApplySubmitting(true);
    const nowMs = Date.now();
    let uploadPromise: Promise<boolean>;
    let recordKey = editKey || `rech-${nowMs}`;
    let qrcodeStored = applyQrcode;
    let qrcodeImageId = existingRec?.qrcodeImageId || '';
    if (/^data:image\//i.test(applyQrcode)) {
      try {
        const uploaded = await uploadRechargeQrImage(applyQrcode, {
          recordKey,
          shopName: shop?.shopName || '',
        });
        qrcodeStored = uploaded.url;
        qrcodeImageId = uploaded.imageId;
        setApplyQrcode(qrcodeStored);
      } catch (err: any) {
        applySubmittingRef.current = false;
        setApplySubmitting(false);
        message.error(err?.message || '充值二维码上传图片空间失败，请检查网络后重试');
        return;
      }
    }
    let applicant = existingRec?.applicant || currentUser;
    let notificationCreatedAtMs = existingRec ? rechargeCreatedAtMs(existingRec) : nowMs;
    let action: '申请' | '重新申请' | '更新' = '申请';
    let successText = '充值申请已提交';

    if (editKey && existingRec) {
      const isRejected = existingRec.status === 'rejected';
      const updated = rechargeRecords.map(r => r.key === editKey ? {
        ...r,
        shopId: applyShop, shopName: shop?.shopName || '', shopCode: shop?.accountId || '',
        platform: shop?.platform || '', amount: applyAmount, qrcode: qrcodeStored,
        qrcodeImageId: qrcodeStored ? (qrcodeImageId || undefined) : undefined,
        financePerson,
        // 被驳回的记录重置为待审核，待审核记录保持原状态
        ...(isRejected ? {
          accountName: '', bankName: '', bankAccountNo: '', status: 'pending' as RechargeStatus,
          rejectReason: '', createdAt: new Date(nowMs).toLocaleString('zh-CN'), createdAtMs: nowMs,
        } : {}),
        operator: currentUser, updatedAt: new Date().toLocaleString('zh-CN'),
      } : r);
      uploadPromise = saveRechRecords(updated);
      action = isRejected ? '重新申请' : '更新';
      successText = isRejected ? '已重新提交充值申请' : '充值记录已更新';
      if (isRejected) notificationCreatedAtMs = nowMs;
      if (isRejected) {
        notification.destroy(`rech-rejected-${editKey}`);
        // 清除已显示的驳回通知标记，以便再次驳回时可重新通知
        try {
          const rejKey = `rech_rejected_shown_${owner}`;
          const shown: string[] = JSON.parse(localStorage.getItem(rejKey) || '[]');
          localStorage.setItem(rejKey, JSON.stringify(shown.filter(k => k !== editKey)));
        } catch {}
      }
    } else {
      const rec: RechargeRecord = {
        key: recordKey,
        shopId: applyShop, shopName: shop?.shopName || '', shopCode: shop?.accountId || '',
        platform: shop?.platform || '', amount: applyAmount, qrcode: qrcodeStored,
        ...(qrcodeImageId ? { qrcodeImageId } : {}),
        accountName: '', bankName: '', bankAccountNo: '',
        applicant: currentUser, operator: currentUser,
        financePerson, status: 'pending',
        createdAt: new Date(nowMs).toLocaleString('zh-CN'), createdAtMs: nowMs, updatedAt: '',
      };
      uploadPromise = saveRechRecords([rec, ...rechargeRecords]);
    }

    // 先落本机并关闭窗口，上传完成后立即把审批提醒广播给财务负责人。
    setApplyVisible(false);
    setApplyEditKey(null);
    setApplyShop('');
    setApplyAmount(0);
    setApplyQrcode('');
    setApplyFinancePerson('');
    message.success(successText);

    try {
      const uploaded = await uploadPromise;
      if (!uploaded) {
        message.warning('充值申请已保存到本机，但尚未同步到服务器，财务负责人暂时收不到提醒，请检查网络后重试');
        return;
      }
      await sendRechargeApprovalNotification({
        owner,
        financePerson,
        currentUser,
        applicant,
        shopName: shop?.shopName || '',
        amount: applyAmount,
        recordKey,
        action,
        platform: shop?.platform || '',
        createdAtMs: notificationCreatedAtMs,
        url: window.location.origin + '/purchaser/finance/shop-management',
      });
    } finally {
      applySubmittingRef.current = false;
      setApplySubmitting(false);
    }
  };

  const handleConfirmPay = async () => {
    if (!payRecord || paySubmittingRef.current) return;
    if (payRecord.status === 'paid') { message.info('该充值已支付'); return; }
    if (!payBankKey) { message.warning('请选择付款银行账户'); return; }
    const bank = bankAccounts.find(b => b.key === payBankKey);

    if (!bank) { message.error('银行账户数据中未找到该账户'); return; }
    paySubmittingRef.current = true;
    setPaySubmitting(true);
    try {
      const bankOk = await pushBankTransaction(
        owner,
        bank.name || (bank as any).shortName || '',
        'out',
        payRecord.amount,
        `充值支出 — ${payRecord.shopName} ${fmt(payRecord.amount)}`,
        localStorage.getItem('username') || 'admin',
        new Date().toLocaleString('zh-CN'),
        String(bank.key || ''),
        `recharge-payment:${payRecord.key}`,
      );
      if (!bankOk) {
        message.error('银行流水写入未确认，本次充值未完成');
        return;
      }

      const paidAt = dayjs().format('YYYY-MM-DD HH:mm:ss');
      const updated = rechargeRecords.map(r => r.key === payRecord.key ? {
        ...r, status: 'paid' as RechargeStatus, operator: localStorage.getItem('username') || '',
        accountName: bank?.name || '', bankName: bank ? `${bank.bankName}${bank.branchName ? '(' + bank.branchName + ')' : ''}` : '',
        bankAccountNo: bank?.bankAccountNo || '', bankAccountKey: String(bank?.key || ''),
        paidAt, updatedAt: new Date().toLocaleString('zh-CN'),
      } : r);
      const uploadPromise = saveRechRecords(updated);
      writeRechargeBookkeeping(payRecord, bank);
      // 会计账薄：写入两条自动分录（借：销售费用，贷：银行存款），摘要=店铺名称+推广广告费
      if (acctMode) {
        writeAutoEntries(owner, {
          sourceKey: `recharge-${payRecord.key}`,
          debitSubject: rechDebit || '销售费用',
          creditSubject: rechCredit || '银行存款',
          amount: Math.abs(Number(payRecord.amount)) || 0,
          summary: `${payRecord.shopName || ''}+推广广告费`,
        });
      }
      setPayVisible(false); setPayRecord(null);
      notification.destroy(`rech-notify-${payRecord.key}`);
      const uploaded = await uploadPromise.catch(() => false);
      if (!uploaded) {
        message.warning('充值已支付，但支付状态尚未同步到服务器，申请人暂时收不到提醒，请检查网络后刷新重试');
      } else {
        // 支付状态上传成功后再提醒申请人；服务端按类型+记录+支付时间去重，只弹一次。
        await sendRechargePaidNotification({
          owner,
          applicant: payRecord.applicant,
          shopName: payRecord.shopName || '',
          amount: payRecord.amount,
          recordKey: payRecord.key,
          paidAt,
          url: window.location.origin + '/purchaser/finance/shop-management',
        });
      }
      message.success(`已确认支付 ${fmt(payRecord.amount)}，银行支出明细已记录，日常记账已生成`);
    } finally {
      paySubmittingRef.current = false;
      setPaySubmitting(false);
    }
  };

  // 撤回充值
  const handleRevokeRech = useCallback((record: RechargeRecord) => {
    Modal.confirm({
      title: '确认撤回此充值记录？',
      content: '撤回后将还原充值状态为“待审核”，同时撤回对应的银行支出明细并清空充值日期。',
      okText: '确认撤回', okType: 'danger', cancelText: '取消',
      onOk: async () => {
        // 1. 撤回银行流水：优先按来源键，历史记录回退金额/备注匹配
        const sourceVoid = await voidBankTransactions(owner, {
          sourceKey: `recharge-payment:${record.key}`,
          accountKey: record.bankAccountKey,
        });
        if (!sourceVoid.ok) {
          message.error('银行流水撤回未确认');
          return;
        }
        if (sourceVoid.voided === 0) {
          const legacyVoid = await voidBankTransactions(owner, {
            accountName: record.accountName,
            type: 'out',
            amount: record.amount,
            remark: `充值支出 — ${record.shopName} ${fmt(record.amount)}`,
          });
          if (!legacyVoid.ok) {
            message.error('银行流水撤回未确认');
            return;
          }
        }
        // 2. 还原充值记录状态
        const updated = rechargeRecords.map(r => r.key === record.key ? {
          ...r, status: 'pending' as RechargeStatus,
          operator: '', accountName: '', bankName: '', bankAccountNo: '', bankAccountKey: '', paidAt: '',
          updatedAt: new Date().toLocaleString('zh-CN'),
        } : r);
        saveRechRecords(updated);
        voidRechargeBookkeeping(record);
        // 会计账薄：删除对应自动分录
        if (acctMode) { removeAutoEntries(owner, `recharge-${record.key}`); }
        message.success('已撤回充值记录，银行支出明细已还原，对应日常记账已作废');
      },
    });
  }, [bankKey, rechargeRecords, saveRechRecords]);

  const handleReject = () => {
    if (!rejectRecord) return;
    if (!rejectReason.trim()) { message.warning('请输入或选择驳回原因'); return; }
    const updated = rechargeRecords.map(r => r.key === rejectRecord.key ? {
      ...r, status: 'rejected' as RechargeStatus, rejectReason: rejectReason.trim(),
      operator: localStorage.getItem('username') || '', updatedAt: new Date().toLocaleString('zh-CN'),
    } : r);
    saveRechRecords(updated);
    setRejectVisible(false); setRejectRecord(null); setRejectReason('');
    notification.destroy(`rech-notify-${rejectRecord.key}`);
    // 驳回提醒只发送到申请人登录的打印客户端，网页端不弹提醒。
    if (rejectRecord.applicant && !isNotificationBlocked(rejectRecord.applicant)) {
      void sendPrintClientNotification(
        rejectRecord.applicant,
        '【充值被驳回】' + (rejectRecord.shopName || ''),
        `${rejectRecord.shopName} 的充值申请已被驳回，原因：${rejectReason.trim()}`,
        {
          type: 'recharge-rejected',
          recordKey: rejectRecord.key,
          url: window.location.origin + '/purchaser/finance/shop-management',
        },
      );
    }
    message.success('已驳回');
  };

  // 取消被驳回的充值申请
  const handleCancelRech = (rec: RechargeRecord) => {
    const updated = rechargeRecords.map(r => r.key === rec.key ? {
      ...r, status: 'cancelled' as RechargeStatus,
      operator: localStorage.getItem('username') || '', updatedAt: new Date().toLocaleString('zh-CN'),
    } : r);
    saveRechRecords(updated);
    notification.destroy(`rech-rejected-${rec.key}`);
    message.success('已取消该充值申请');
  };

  // 编辑充值记录（复用申请弹窗，支持待审核和被驳回记录）
  const handleRechEdit = (rec: RechargeRecord) => {
    openRechargeApply(rec);
  };

  const saveRechFieldConfig = (order: string[] = rechFieldOrder, vis: Record<string, boolean> = rechFieldVis) => {
    localStorage.setItem(`rechFieldOrder_${owner}`, JSON.stringify(order));
    localStorage.setItem(`rechFieldVis_${owner}`, JSON.stringify(vis));
  };

  // 二维码上传
  const handleQrcodePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => setApplyQrcode(ev.target?.result as string);
        reader.readAsDataURL(file);
        e.preventDefault(); break;
      }
    }
  };
  const handleQrcodeUpload = (file: File) => {
    const reader = new FileReader();
    reader.onload = (ev) => setApplyQrcode(ev.target?.result as string);
    reader.readAsDataURL(file);
    return false;
  };

  // ===================== 新增/删除 =====================
  const openCreate = () => {
    if (shops.length === 0) { message.warning('请先在“店铺列表”中添加店铺'); return; }
    if (wdEntryShops.length === 0) { message.warning('你在“店铺列表”中没有可见店铺，请联系管理员配置负责人权限'); return; }
    // 店铺留空不自动填充：默认选中的第一个店铺往往与本次提现无关，反而要手动改回来
    setFormShop('');
    setFormAmount(0);
    setFormBankKey('');
    setFormAccountName('');
    setFormBankName('');
    setFormBankAccountNo('');
    setFormBankPerson('');
    setFormScreenshot('');
    setFormScreenshotFile(null);
    setFormScreenshotImageId('');
    setFormWithdrawalDate(dayjs().format('YYYY-MM-DD'));
    setIsEditing(false);
    setEditingKey('');
    setEditVisible(true);
  };
  
  const openEdit = (record: WithdrawalRecord) => {
    if (record.confirmed) { message.warning('已生效的记录不能编辑'); return; }
    setFormShop(record.shopId);
    setFormAmount(record.amount);
    setFormBankKey(record.bankAccountKey);
    setFormAccountName(record.accountName);
    setFormBankName(record.bankName);
    setFormBankAccountNo(record.bankAccountNo);
    setFormBankPerson(record.bankPerson || bankAccounts.find(b => b.key === record.bankAccountKey)?.person || '');
    setFormScreenshot(record.screenshotUrl || record.screenshot || '');
    setFormScreenshotFile(null);
    setFormScreenshotImageId(record.screenshotImageId || '');
    setFormWithdrawalDate(record.withdrawalDate || dayjs(record.createdAt).format('YYYY-MM-DD'));
    setIsEditing(true);
    setEditingKey(record.key);
    setEditVisible(true);
  };

  const handleSave = async () => {
    if (!formShop) { message.warning('请选择店铺'); return; }
    if (!formAmount || formAmount <= 0) { message.warning('请输入提现金额'); return; }
    if (!formAccountName) { message.warning('请选择银行账户'); return; }
    if (withdrawalSaving) return;
    const shop = shops.find(s => s.key === formShop);
    const recordKey = isEditing
      ? editingKey
      : `wd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const recordName = `${shop?.shopName || '店铺'}提现截图`;
    const imageRef = {
      module: 'withdrawal',
      moduleLabel: '提现记录',
      recordKey,
      recordName,
      field: 'screenshot',
    };
    let uploadedImageId = '';
    setWithdrawalSaving(true);
    try {
      let screenshotImageId = formScreenshotImageId || '';
      if (formScreenshotFile) {
        const attached = await attachImageToRecord(formScreenshotFile, {
          name: recordName,
          tags: ['提现截图'],
          ...imageRef,
          public: false,
        });
        uploadedImageId = attached.imageId;
        screenshotImageId = attached.imageId;
      }
      const payload = {
        recordKey,
        shopId: formShop,
        shopName: shop?.shopName || '',
        amount: formAmount,
        bankAccountId: formBankKey,
        accountName: formAccountName,
        bankName: formBankName,
        bankAccountNo: formBankAccountNo,
        bankPerson: formBankPerson,
        screenshotImageId,
        withdrawalDate: formWithdrawalDate || dayjs().format('YYYY-MM-DD'),
      };
      let saved: WithdrawalRecordDto;
      if (isEditing) {
        const original = records.find(item => item.key === editingKey);
        saved = await updateWithdrawal(recordKey, { ...payload, expectedVersion: original?.version });
      } else {
        saved = await createWithdrawal(payload);
      }
      replaceServerRecord(saved);
      setEditVisible(false);
      setFormScreenshotFile(null);
      setFormScreenshotImageId(saved.screenshotImageId || '');
      message.success(isEditing ? '提现记录已更新' : '提现记录已添加');
    } catch (err: any) {
      if (uploadedImageId && uploadedImageId !== formScreenshotImageId) {
        void unregisterImageRef(uploadedImageId, imageRef)
          .then(() => deleteImage(uploadedImageId, false))
          .catch(() => undefined);
      }
      message.error(err?.message || '提现记录保存失败');
    } finally {
      setWithdrawalSaving(false);
    }
  };

  const handleDelete = async (key: string) => {
    try {
      await deleteWithdrawal(key);
      cacheServerRecords(records.filter(r => r.key !== key));
      message.success('记录已删除');
    } catch (err: any) {
      message.error(err?.message || '删除提现记录失败');
    }
  };

  // ===================== 日常记账联动（确认到账→收入记账；撤回→作废） =====================
  // 凭证号统一走 dailyVoucherNo：按当日已发最大尾号顺延，且不限定尾号位数
  const genBookVoucherNo = (books: any[], date: string): string => nextDailyVoucherNo(books, date);
  const writeWithdrawalBookkeeping = (record: WithdrawalRecord) => {
    try {
      const bkKey = `daily_bookkeeping_${owner}`;
      const books: any[] = JSON.parse(localStorage.getItem(bkKey) || '[]');
      const bookKey = `bk-wd-${record.key}`;
      const today = new Date().toISOString().slice(0, 10);
      const bankAcc = bankAccounts.find(b => b.key === record.bankAccountKey) || bankAccounts.find(b => b.name === record.accountName);
      const existing = books.find(b => b.key === bookKey);
      if (existing) {
        // 撤回后再次确认：以最新提现内容覆盖原记账记录并恢复作废状态
        const merged = {
          ...existing,
          bookDate: today,
          amount: Math.abs(Number(record.amount)) || 0,
          counterparty: record.shopName || '',
          remark: `提现-${record.shopName || ''}（确认到账）`,
          recvAccount: record.accountName || '',
          recvAccountKey: String(bankAcc?.key || record.bankAccountKey || ''),
          recvBank: bankAcc?.bankName || '',
          bankTxnSourceKey: `withdrawal-receipt:${record.key}`,
          image: record.screenshot || '',
          person: getDisplayName(localStorage.getItem('username') || ''),
          isVoided: false,
        };
        safeSetItem(bkKey, JSON.stringify(books.map(b => b.key === bookKey ? merged : b)));
        return;
      }
      const voucherNo = genBookVoucherNo(books, today);
      const rec: any = {
        key: bookKey,
        voucherNo,
        bookDate: today,
        bookType: '收入',
        category: '主营业务收入-销售收入',
        amount: Math.abs(Number(record.amount)) || 0,
        counterparty: record.shopName || '',
        remark: `提现-${record.shopName || ''}（确认到账）`,
        person: getDisplayName(localStorage.getItem('username') || ''),
        payAccount: '',
        recvAccount: record.accountName || '',
        recvAccountKey: String(bankAcc?.key || record.bankAccountKey || ''),
        recvBank: bankAcc?.bankName || '',
        bankTxnSourceKey: `withdrawal-receipt:${record.key}`,
        payBank: '',
        image: record.screenshot || '',
        isPersonalAdvance: false,
        isReturn: false,
        advanceRecvAccount: '',
        linkedReimbursementKey: '',
        linkedWithdrawalKey: record.key,
        createdAt: new Date().toISOString(),
      };
      safeSetItem(bkKey, JSON.stringify([rec, ...books]));
    } catch (err) { console.error('提现记账写入失败', err); }
  };
  const voidWithdrawalBookkeeping = (record: WithdrawalRecord) => {
    try {
      const bkKey = `daily_bookkeeping_${owner}`;
      const books: any[] = JSON.parse(localStorage.getItem(bkKey) || '[]');
      const bookKey = `bk-wd-${record.key}`;
      if (!books.some(b => b.key === bookKey && !b.isVoided)) return;
      safeSetItem(bkKey, JSON.stringify(books.map(b => b.key === bookKey ? { ...b, isVoided: true } : b)));
    } catch (err) { console.error('提现记账作废失败', err); }
  };

  // 充值确认支付→日常记账支出（销售费用-广告推广费）；撤回充值→作废
  const writeRechargeBookkeeping = (record: RechargeRecord, bank: any) => {
    try {
      const bkKey = `daily_bookkeeping_${owner}`;
      const books: any[] = JSON.parse(localStorage.getItem(bkKey) || '[]');
      const bookKey = `bk-rech-${record.key}`;
      const today = new Date().toISOString().slice(0, 10);
      const existing = books.find(b => b.key === bookKey);
      if (existing) {
        // 撤回后再次确认支付：以最新充值内容覆盖原记账记录并恢复作废状态
        const merged = {
          ...existing,
          bookDate: today,
          amount: Math.abs(Number(record.amount)) || 0,
          counterparty: record.shopName || '',
          remark: `充值-${record.shopName || ''}（确认支付）`,
          payAccount: bank?.name || record.accountName || '',
          payAccountKey: String(bank?.key || record.bankAccountKey || ''),
          payBank: bank ? `${bank.bankName || ''}${bank.branchName ? '(' + bank.branchName + ')' : ''}` : (record.bankName || ''),
          bankTxnSourceKey: `recharge-payment:${record.key}`,
          person: getDisplayName(localStorage.getItem('username') || ''),
          isVoided: false,
        };
        safeSetItem(bkKey, JSON.stringify(books.map(b => b.key === bookKey ? merged : b)));
        return;
      }
      const rec: any = {
        key: bookKey,
        voucherNo: genBookVoucherNo(books, today),
        bookDate: today,
        bookType: '支出',
        category: '销售费用-广告推广费',
        amount: Math.abs(Number(record.amount)) || 0,
        counterparty: record.shopName || '',
        remark: `充值-${record.shopName || ''}（确认支付）`,
        person: getDisplayName(localStorage.getItem('username') || ''),
        payAccount: bank?.name || record.accountName || '',
        payAccountKey: String(bank?.key || record.bankAccountKey || ''),
        recvAccount: '',
        recvBank: '',
        payBank: bank ? `${bank.bankName || ''}${bank.branchName ? '(' + bank.branchName + ')' : ''}` : (record.bankName || ''),
        bankTxnSourceKey: `recharge-payment:${record.key}`,
        image: '',
        isPersonalAdvance: false,
        isReturn: false,
        advanceRecvAccount: '',
        linkedReimbursementKey: '',
        linkedRechargeKey: record.key,
        createdAt: new Date().toISOString(),
      };
      safeSetItem(bkKey, JSON.stringify([rec, ...books]));
    } catch (err) { console.error('充值记账写入失败', err); }
  };
  const voidRechargeBookkeeping = (record: RechargeRecord) => {
    try {
      const bkKey = `daily_bookkeeping_${owner}`;
      const books: any[] = JSON.parse(localStorage.getItem(bkKey) || '[]');
      const bookKey = `bk-rech-${record.key}`;
      if (!books.some(b => b.key === bookKey && !b.isVoided)) return;
      safeSetItem(bkKey, JSON.stringify(books.map(b => b.key === bookKey ? { ...b, isVoided: true } : b)));
    } catch (err) { console.error('充值记账作废失败', err); }
  };

  // ===================== 确认到账 =====================
  const handleConfirmReceipt = async (record: WithdrawalRecord) => {
    if (record.confirmed) { message.warning('该记录已确认到账'); return; }
    // 查找对应的银行账户
    const bankAcc = bankAccounts.find(b => b.key === record.bankAccountKey)
      || bankAccounts.find(b => b.name === record.accountName);
    if (!bankAcc) { message.error('未找到对应银行账户，请确认银行账户是否存在'); return; }
    try {
      const saved = await confirmWithdrawal(record.key);
      replaceServerRecord(saved);
    } catch (err: any) {
      message.error(err?.message || '提现记录确认到账失败');
      return;
    }
    const bankOk = await pushBankTransaction(
      owner,
      bankAcc.name || (bankAcc as any).shortName || '',
      'in',
      record.amount,
      `提现到账 — ${record.shopName} ${fmt(record.amount)}`,
      localStorage.getItem('username') || 'admin',
      new Date().toLocaleString('zh-CN'),
      String(bankAcc.key || ''),
      `withdrawal-receipt:${record.key}`,
    );
    if (!bankOk) {
      try {
        const reverted = await revokeWithdrawal(record.key);
        replaceServerRecord(reverted);
      } catch { /* 下一轮刷新核对状态 */ }
      message.error('银行流水写入未确认，本次到账已回滚');
      return;
    }
    try {
      writeWithdrawalBookkeeping(record);
      // 会计账薄：写入两条自动分录（借：银行存款，贷：应收账款）
      if (acctMode) {
        writeAutoEntries(owner, {
          sourceKey: `withdraw-${record.key}`,
          debitSubject: wdDebit || '银行存款',
          creditSubject: wdCredit || '应收账款',
          amount: Math.abs(Number(record.amount)) || 0,
          summary: `提现到账 — 店铺「${record.shopName || '-'}」${fmt(record.amount)}（收款账户：${record.accountName || '-'}）`,
        });
      }
      message.success(`已确认到账 ${fmt(record.amount)}，银行流水已记录，日常记账已生成`);
    } catch (err: any) {
      message.error('到账与银行流水已保存，但记账联动失败：' + (err?.message || '未知错误'));
    }
  };

  // ===================== 撤回 =====================
  const handleRevoke = async (record: WithdrawalRecord) => {
    if (!record.confirmed) { message.warning('该记录未确认，无需撤回'); return; }
    // 撤销银行流水
    try {
      const saved = await revokeWithdrawal(record.key);
      replaceServerRecord(saved);
      const bankAcc = bankAccounts.find(b => b.key === record.bankAccountKey)
        || bankAccounts.find(b => b.name === record.accountName);
      const sourceVoid = await voidBankTransactions(owner, {
        sourceKey: `withdrawal-receipt:${record.key}`,
        accountKey: bankAcc?.key || record.bankAccountKey,
      });
      if (!sourceVoid.ok) {
        const rollback = await confirmWithdrawal(record.key).catch(() => null);
        if (rollback) replaceServerRecord(rollback);
        message.error('银行流水撤回未确认');
        return;
      }
      if (sourceVoid.voided === 0) {
        const legacyVoid = await voidBankTransactions(owner, {
          accountName: bankAcc?.name || record.accountName,
          accountKey: bankAcc?.key || record.bankAccountKey,
          type: 'in',
          amount: record.amount,
          remark: `提现到账 — ${record.shopName} ${fmt(record.amount)}`,
        });
        if (!legacyVoid.ok) {
          const rollback = await confirmWithdrawal(record.key).catch(() => null);
          if (rollback) replaceServerRecord(rollback);
          message.error('银行流水撤回未确认');
          return;
        }
      }
      voidWithdrawalBookkeeping(record);
      // 会计账薄：删除对应自动分录
      if (acctMode) { removeAutoEntries(owner, `withdraw-${record.key}`); }
      message.success('已撤回，记录恢复为待确认状态，对应日常记账已作废');
    } catch (err: any) {
      message.error('撤回失败：' + (err?.message || '未知错误'));
    }
  };

  // ===================== 截图上传 =====================
  const rememberScreenshotFile = useCallback((file: File) => {
    if (!file.type.startsWith('image/')) return;
    setFormScreenshotFile(file);
    setFormScreenshotImageId('');
    const reader = new FileReader();
    reader.onload = ev => setFormScreenshot(String(ev.target?.result || ''));
    reader.readAsDataURL(file);
  }, []);

  const handleScreenshotPaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (!file) return;
        rememberScreenshotFile(file);
        e.preventDefault();
        break;
      }
    }
  }, [rememberScreenshotFile]);

  const handleScreenshotUpload = (file: File) => {
    rememberScreenshotFile(file);
    return false; // prevent default upload
  };

  // ===================== 过滤 =====================
  // 逐字段 AND 短路：店铺名称模糊；银行账户按「账户名称+开户银行+账号」合并串包含（Select 选中账号必命中，兼容口径错配）；
  // 开户银行单独模糊（可按总行名命中所有分支）；状态按 confirmed 二态精确匹配（与状态列同源）；
  // 操作人按「登录名+显示名」合并串包含；时间范围按创建时间（回退提现日期）整天区间比较
  const filteredRecords = useMemo(() => {
    const qShop = wdAppliedSearch.shopName.trim().toLowerCase();
    const qBank = wdAppliedSearch.bankAccountNo.trim().toLowerCase();
    const qBankName = wdAppliedSearch.bankName.trim().toLowerCase();
    const qStatus = wdAppliedSearch.status;
    const qOp = wdAppliedSearch.operator.trim().toLowerCase();
    const ds = wdAppliedSearch.dateStart;
    const de = wdAppliedSearch.dateEnd;
    if (!qShop && !qBank && !qBankName && !qStatus && !qOp && !ds && !de) return baseRecords;
    return baseRecords.filter(r => {
      if (qShop && !String(r.shopName || '').toLowerCase().includes(qShop)) return false;
      if (qBank && !`${r.accountName || ''} ${r.bankName || ''} ${r.bankAccountNo || ''}`.toLowerCase().includes(qBank)) return false;
      if (qBankName && !String(r.bankName || '').toLowerCase().includes(qBankName)) return false;
      if (qStatus && (r.confirmed ? 'confirmed' : 'pending_confirm') !== qStatus) return false;
      if (qOp && !`${r.inputBy || ''} ${getDisplayName(r.inputBy || '')}`.toLowerCase().includes(qOp)) return false;
      if (ds || de) {
        const t = dayjs(r.createdAt || r.withdrawalDate || '');
        if (!t.isValid()) return false;
        if (ds && t.isBefore(dayjs(ds).startOf('day'))) return false;
        if (de && t.isAfter(dayjs(de).endOf('day'))) return false;
      }
      return true;
    });
  }, [baseRecords, wdAppliedSearch]);

  // 汇总
  const totalAmount = useMemo(() => filteredRecords.reduce((s, r) => s + (r.amount || 0), 0), [filteredRecords]);

  // 负责人可见范围统一走「店铺管理 → 负责人设置」（shopScope），本页不再提供独立负责人配置

  // 列宽拖拽调整
  const { wrapColumns } = useResizableColumns<WithdrawalRecord>(`colWidths_withdrawal_${owner}`);

  // ===================== 银行账户选择 =====================
  const bankOptions = useMemo(() => {
    return buildBankAccountOptions(bankAccounts, bank => String(bank.key || ''));
  }, [bankAccounts]);
  const refreshPayBankAccounts = useCallback(async () => {
    const local = readLocalBankAccounts(owner);
    if (local.length) applyIfChanged(setBankAccounts, local as BankAccount[]);
    try {
      const fresh = await loadBankAccountsAsync(owner);
      if (Array.isArray(fresh)) applyIfChanged(setBankAccounts, fresh as BankAccount[]);
    } catch { /* 保留当前银行账户列表 */ }
  }, [owner]);
  useEffect(() => {
    if (payVisible) void refreshPayBankAccounts();
  }, [payVisible, refreshPayBankAccounts]);

  const handleBankSelect = useCallback((bankKey: string) => {
    setFormBankKey(bankKey);
    const bank = bankAccounts.find(b => b.key === bankKey);
    if (bank) {
      setFormAccountName(bank.name || '');
      // 同上：bankName 缺失时写空串而不是字面 "undefined"（一旦落库，列表列把它当真值渲染）
      setFormBankName([bank.bankName, bank.branchName ? `（${bank.branchName}）` : ''].filter(Boolean).join(''));
      setFormBankAccountNo(bank.bankAccountNo || '');
      // 银行卡负责人：引用银行账户列表中的负责人字段
      setFormBankPerson(bank.person || '');
    }
  }, [bankAccounts]);

  // ===================== 表格列 =====================
  const columns: ColumnsType<WithdrawalRecord> = [
    { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', width: 160, fixed: 'left', align: 'left' as const,
      render: (v: string) => <Text strong><ShopOutlined style={{ marginRight: 6, color: PRIMARY }} />{v}</Text> },
    { title: '提现金额', dataIndex: 'amount', key: 'amount', width: 130,
      render: (v: number) => <Text style={{ color: '#1e4a7e', fontWeight: 600 }}>{fmt(v)}</Text> },
    { title: '账户名称', dataIndex: 'accountName', key: 'accountName', width: 140, align: 'left' as const,
      render: (v: string) => <Text strong>{v}</Text> },
    { title: '开户银行', dataIndex: 'bankName', key: 'bankName', width: 220, align: 'left' as const,
      render: (v: string, r: WithdrawalRecord) => {
        if (!v || v === 'undefined') return <Text type="secondary">—</Text>;
        const color = getBankColor(v);
        const short = getBankShortName(v);
        const matchedBank = bankAccounts.find(b => r.bankAccountNo && b.bankAccountNo === r.bankAccountNo);
        const accType = matchedBank?.accountType || '';
        const accTypeColor = accType === '基本账户' ? '#722ed1' : accType === '一般账户' ? '#52c41a' : accType === '个人账户' ? '#faad14' : accType === '支付宝' ? '#1677ff' : accType === '微信' ? '#07c160' : '';
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{
              width: 28, height: 28, borderRadius: '50%', background: color,
              color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 11, fontWeight: 700, flexShrink: 0,
            }}>{short}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{v}</div>
              {accType && <Tag style={{ background: accTypeColor, color: '#fff', border: 'none', fontSize: 11, lineHeight: '18px', padding: '0 6px', marginTop: 2 }}>{accType}</Tag>}
            </div>
          </div>
        );
      }
    },
    { title: '银行账号', dataIndex: 'bankAccountNo', key: 'bankAccountNo', width: 180, align: 'left' as const,
      render: (v: string) => {
        if (!v) return <Text type="secondary">—</Text>;
        const s = String(v);
        const masked = s.length > 8 ? s.slice(0, 4) + '****'.repeat(Math.ceil((s.length - 8) / 4)).slice(0, s.length - 8) + s.slice(-4) : s;
        return <Text code style={{ fontSize: 13 }}>{masked}</Text>;
      } },
    { title: '银行卡负责人', dataIndex: 'bankPerson', key: 'bankPerson', width: 110, align: 'center' as const,
      render: (v: string, r: WithdrawalRecord) => {
        const person = v || bankAccounts.find(b => b.key === r.bankAccountKey)?.person || '';
        return person ? <Text>{person}</Text> : <Text type="secondary">—</Text>;
      } },
    { title: '提现截图', dataIndex: 'screenshot', key: 'screenshot', width: 100,
      render: (v: string) => v ? (
        <Image src={absoluteImageUrl(v)} width={60} height={40} style={{ objectFit: 'cover', borderRadius: 4, border: '1px solid #eee' }}
          preview={{ mask: <span style={{ fontSize: 12 }}>查看</span> }} />
      ) : <Text type="secondary">—</Text> },
    { title: '操作人', dataIndex: 'inputBy', key: 'inputBy', width: 100,
      render: (v: string) => getDisplayName(v) },
    { title: '提现日期', dataIndex: 'withdrawalDate', key: 'withdrawalDate', width: 110, align: 'center' as const,
      render: (v: string, r: WithdrawalRecord) => v || dayjs(r.createdAt).format('YYYY-MM-DD') },
    { title: '创建时间', dataIndex: 'createdAt', key: 'createdAt', width: 170 },
    { title: '状态', key: 'status', width: 90, align: 'center',
      render: (_: any, r: WithdrawalRecord) => r.confirmed
        ? <Tag style={{ background: '#52c41a', color: '#fff', border: 'none' }}>已生效</Tag>
        : <Tag color="warning">待确认</Tag> },
    { title: '操作', key: 'action', width: 200, fixed: 'right' as const,
      render: (_: any, r: WithdrawalRecord) => {
        const editable = canEditShopData(owner, shops.find(s => s.shopName === r.shopName)?.person, r.inputBy);
        return (
        <Space size="small" wrap>
          {r.confirmed ? (
            <Popconfirm title="确认撤回此笔提现记录？" description="撤回后将恢复为待确认状态，并撤销银行流水"
              onConfirm={() => handleRevoke(r)} okText="确认撤回" cancelText="取消" disabled={!editable}>
              <Button type="link" size="small" icon={<UndoOutlined />} style={{ color: '#fa8c16' }} disabled={!editable}>撤回</Button>
            </Popconfirm>
          ) : (<>
            <Button type="link" size="small" icon={<EditOutlined />} disabled={!editable} onClick={() => openEdit(r)}>编辑</Button>
            {acctMode ? (
              <Button type="link" size="small" icon={<CheckCircleOutlined />} style={{ color: '#52c41a' }} disabled={!editable}
                onClick={() => { setWdConfirmRecord(r); setWdDebit('银行存款'); setWdCredit('应收账款'); setWdConfirmVisible(true); }}>确认到账</Button>
            ) : (
              <Popconfirm title="确认此笔提现已到账？" description="确认后将写入银行流水明细并更新账户余额"
                onConfirm={() => handleConfirmReceipt(r)} okText="确认到账" cancelText="取消" disabled={!editable}>
                <Button type="link" size="small" icon={<CheckCircleOutlined />} style={{ color: '#52c41a' }} disabled={!editable}>确认到账</Button>
              </Popconfirm>
            )}
            <Popconfirm title="确认删除此提现记录？" onConfirm={() => handleDelete(r.key)} okText="确认" cancelText="取消" disabled={!editable}>
              <Button type="link" size="small" danger icon={<DeleteOutlined />} disabled={!editable}>删除</Button>
            </Popconfirm>
          </>)}
        </Space>
        );
      } },
  ];

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* 顶部子标签页 */}
      <Card style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '12px 24px' }}>
        <Space>
          <Button type={activeTab === 'withdrawal' ? 'primary' : 'default'} icon={<DollarOutlined />}
            style={activeTab === 'withdrawal' ? { color: '#fff' } : {}}
            onClick={() => setActiveTab('withdrawal')}>提现记录</Button>
          <Button type={activeTab === 'recharge' ? 'primary' : 'default'} icon={<WalletOutlined />}
            style={activeTab === 'recharge' ? { color: '#fff' } : {}}
            onClick={() => setActiveTab('recharge')}>充值记录</Button>
        </Space>
      </Card>

      {/* ============ 提现记录 ============ */}
      {activeTab === 'withdrawal' && (<>
      <Card size="small" style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '10px 16px' }}>
        <Row gutter={[12, 10]} align="middle">
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="店铺名称" allowClear value={wdSearch.shopName} onChange={e => setWdSearch(p => ({ ...p, shopName: e.target.value }))} onPressEnter={handleWdSearchApply} /></Col>
          <Col xs={12} sm={6} md={4} lg={3}>
            <Select placeholder="银行账户" allowClear showSearch style={{ width: '100%' }} value={wdSearch.bankAccountNo || undefined}
              onChange={v => setWdSearch(p => ({ ...p, bankAccountNo: v || '' }))}
              options={bankAccountOptions} filterOption={filterBankAccountOption} />
          </Col>
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="操作人" allowClear value={wdSearch.operator} onChange={e => setWdSearch(p => ({ ...p, operator: e.target.value }))} onPressEnter={handleWdSearchApply} /></Col>
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="开户银行" allowClear value={wdSearch.bankName} onChange={e => setWdSearch(p => ({ ...p, bankName: e.target.value }))} onPressEnter={handleWdSearchApply} /></Col>
          <Col xs={12} sm={6} md={4} lg={3}>
            <Select placeholder="状态" allowClear style={{ width: '100%' }} value={wdSearch.status || undefined}
              onChange={v => setWdSearch(p => ({ ...p, status: v || '' }))}
              options={[{ value: 'pending_confirm', label: '待确认' }, { value: 'confirmed', label: '已生效' }]} />
          </Col>
          <Col xs={12} sm={8} md={6} lg={4}>
            <DatePicker.RangePicker
              style={{ width: '100%' }}
              placeholder={['开始日期', '结束日期']}
              value={wdSearch.dateStart && wdSearch.dateEnd ? [dayjs(wdSearch.dateStart), dayjs(wdSearch.dateEnd)] : null}
              onChange={(dates) => {
                setWdSearch(p => ({
                  ...p,
                  dateStart: dates?.[0]?.format('YYYY-MM-DD') || '',
                  dateEnd: dates?.[1]?.format('YYYY-MM-DD') || '',
                }));
              }}
              onOpenChange={(open) => {
                if (!open && wdSearch.dateStart && wdSearch.dateEnd) handleWdSearchApply();
              }}
            />
          </Col>
          <Col>
            <Space wrap>
              <Button type="primary" icon={<SearchOutlined />} onClick={handleWdSearchApply}>查询</Button>
              <Button icon={<ReloadOutlined />} onClick={handleWdSearchReset}>重置</Button>
              {totalAmount > 0 && <Tag color="green">合计 {fmt(totalAmount)}</Tag>}
              <Button icon={<ReloadOutlined />} onClick={() => { void syncFromServer({ withTip: true }); }}>刷新</Button>
              <Button icon={<ClearOutlined />} onClick={handleClearWithdrawTask}>清空</Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新增记录</Button>
              <Button icon={<SendOutlined />} onClick={() => {
                setWithdrawTaskVisible(true);
                setWithdrawTaskSelected([]);
                setWithdrawTaskFilter({ shopName: '', person: '', status: 'all' });
              }}>发起提现任务</Button>
            </Space>
          </Col>
        </Row>
      </Card>

      {/* 表格 */}
      <Card
        bodyStyle={{ padding: 0, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
        style={{ borderRadius: 8, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      >
        <div ref={activeTableHostRef} style={{ flex: 1, minHeight: 0 }}>
          <Table<WithdrawalRecord>
            columns={wrapColumns(columns)}
            dataSource={filteredRecords}
            rowKey="key"
            bordered
            scroll={{ x: 1000, y: tableScrollY }}
            pagination={{ defaultPageSize: 20, showSizeChanger: true, showTotal: t => `共 ${t} 条` }}
            size="middle"
            locale={{ emptyText: '暂无提现记录，请点击"新增记录"' }}
          />
        </div>
      </Card>

      {/* 新增弹窗 */}
      <Modal
        title={<span><DollarOutlined style={{ marginRight: 8, color: PRIMARY }} />{isEditing ? '编辑提现记录' : '新增提现记录'}</span>}
        open={editVisible}
        onOk={handleSave}
        onCancel={() => setEditVisible(false)}
        okText="保存"
        cancelText="取消"
        confirmLoading={withdrawalSaving}
        width={600}
        destroyOnClose
      >
        <div style={{ padding: '8px 0' }}>
          <Row gutter={16}>
            <Col span={12}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  <ShopOutlined style={{ marginRight: 4 }} />店铺名称 <Text type="danger">*</Text>
                </Text>
                <Select
                  style={{ width: '100%' }}
                  placeholder="选择店铺"
                  showSearch
                  filterOption={(input, option) =>
                    (option?.label ?? '').toLowerCase().includes(input.toLowerCase())
                  }
                  value={formShop || undefined}
                  onChange={v => setFormShop(v)}
                  options={wdEntryShops.map(s => ({ value: s.key, label: s.shopName }))}
                />
              </div>
            </Col>
            <Col span={12}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  <DollarOutlined style={{ marginRight: 4 }} />提现金额 <Text type="danger">*</Text>
                </Text>
                <InputNumber
                  style={{ width: '100%' }}
                  placeholder="输入金额"
                  value={formAmount || undefined}
                  onChange={v => setFormAmount(v || 0)}
                  min={0}
                  precision={2}
                  prefix="¥"
                  controls={false}
                />
              </div>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  提现日期
                </Text>
                <DatePicker
                  style={{ width: '100%' }}
                  value={formWithdrawalDate ? dayjs(formWithdrawalDate) : undefined}
                  onChange={v => setFormWithdrawalDate(v ? v.format('YYYY-MM-DD') : '')}
                  placeholder="选择提现日期"
                />
              </div>
            </Col>
          </Row>
          <div style={{ marginBottom: 16 }}>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>
              <BankOutlined style={{ marginRight: 4 }} />选择银行账户 <Text type="danger">*</Text>
            </Text>
            <Select
              style={{ width: '100%' }}
              placeholder="选择银行账户，自动填充信息"
              value={formBankKey || undefined}
              onChange={handleBankSelect}
              options={bankOptions}
              showSearch
              filterOption={filterBankAccountOption}
              notFoundContent={<Text type="secondary">暂无银行账户，请先在"银行账户"中添加</Text>}
            />
          </div>
          <Row gutter={12} style={{ marginBottom: 0 }}>
            <Col span={7}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  账户名称
                </Text>
                <Input
                  value={formAccountName}
                  readOnly
                  placeholder="自动填充"
                  style={{ background: '#f5f5f5' }}
                />
              </div>
            </Col>
            <Col span={7}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  开户银行
                </Text>
                <Input
                  value={formBankName}
                  readOnly
                  placeholder="自动填充"
                  style={{ background: '#f5f5f5' }}
                />
              </div>
            </Col>
            <Col span={5}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  银行账号
                </Text>
                <Input
                  value={formBankAccountNo ? (() => { const s = String(formBankAccountNo); return s.length > 8 ? s.slice(0, 4) + '****'.repeat(Math.ceil((s.length - 8) / 4)).slice(0, s.length - 8) + s.slice(-4) : s; })() : ''}
                  readOnly
                  placeholder="自动填充"
                  style={{ background: '#f5f5f5', fontFamily: 'monospace' }}
                />
              </div>
            </Col>
            <Col span={5}>
              <div style={{ marginBottom: 16 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  银行卡负责人
                </Text>
                <Input
                  value={formBankPerson}
                  readOnly
                  placeholder="引用银行账户负责人"
                  style={{ background: '#f5f5f5' }}
                />
              </div>
            </Col>
          </Row>
          <div style={{ marginBottom: 8 }}>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>
              <UploadOutlined style={{ marginRight: 4 }} />提现截图
            </Text>
            {formScreenshot ? (
              <div style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={absoluteImageUrl(formScreenshot)} width={200} style={{ borderRadius: 6, border: '1px solid #eee' }} />
                <Button
                  type="text"
                  size="small"
                  danger
                  onClick={() => {
                    setFormScreenshot('');
                    setFormScreenshotFile(null);
                    setFormScreenshotImageId('');
                  }}
                  style={{ position: 'absolute', top: 4, right: 4, background: 'rgba(255,255,255,0.8)' }}
                >
                  删除
                </Button>
              </div>
            ) : (
              <div
                onPaste={handleScreenshotPaste}
                tabIndex={0}
                style={{
                  border: '2px dashed #d9d9d9',
                  borderRadius: 8,
                  padding: 24,
                  textAlign: 'center',
                  cursor: 'pointer',
                  background: '#fafafa',
                  transition: 'border-color 0.3s',
                }}
                onFocus={(e) => (e.currentTarget.style.borderColor = PRIMARY)}
                onBlur={(e) => (e.currentTarget.style.borderColor = '#d9d9d9')}
              >
                <Upload
                  accept="image/*"
                  showUploadList={false}
                  beforeUpload={handleScreenshotUpload}
                >
                  <Button icon={<UploadOutlined />}>点击上传或粘贴截图</Button>
                </Upload>
                <div style={{ marginTop: 8, color: '#999', fontSize: 12 }}>
                  支持点击上传图片 或 Ctrl+V 粘贴截图
                </div>
              </div>
            )}
          </div>
        </div>
      </Modal>
      </>)}

      {/* ============ 充值记录 ============ */}
      {activeTab === 'recharge' && (<>
      <Card size="small" style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '12px 16px' }}>
        <Row gutter={[12, 10]} align="middle">
          <Col xs={24} sm={8} md={6} lg={4}><Input placeholder="店铺名称" allowClear value={rechSearch.shopName} onChange={e => setRechSearch(p => ({ ...p, shopName: e.target.value }))} onPressEnter={handleRechSearchApply} /></Col>
          <Col xs={12} sm={6} md={4} lg={3}>
            <Select placeholder="所属平台" allowClear showSearch style={{ width: '100%' }} value={rechSearch.platform || undefined} onChange={v => setRechSearch(p => ({ ...p, platform: v || '' }))} options={platformOptions} filterOption={(input, option) => String(option?.label || '').toLowerCase().includes(input.toLowerCase())} />
          </Col>
          <Col xs={12} sm={6} md={4} lg={3}>
            <Select placeholder="银行账号" allowClear showSearch style={{ width: '100%' }} value={rechSearch.bankAccountNo || undefined} onChange={v => setRechSearch(p => ({ ...p, bankAccountNo: v || '' }))} options={bankAccountOptions} filterOption={filterBankAccountOption} />
          </Col>
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="申请人" allowClear value={rechSearch.applicant} onChange={e => setRechSearch(p => ({ ...p, applicant: e.target.value }))} onPressEnter={handleRechSearchApply} /></Col>
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="操作人" allowClear value={rechSearch.operator} onChange={e => setRechSearch(p => ({ ...p, operator: e.target.value }))} onPressEnter={handleRechSearchApply} /></Col>
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="财务负责人" allowClear value={rechSearch.financePerson} onChange={e => setRechSearch(p => ({ ...p, financePerson: e.target.value }))} onPressEnter={handleRechSearchApply} /></Col>
          <Col xs={12} sm={8} md={6} lg={4}>
            <DatePicker.RangePicker
              style={{ width: '100%' }}
              placeholder={['开始日期', '结束日期']}
              value={
                rechSearch.paidAtStart && rechSearch.paidAtEnd
                  ? [dayjs(rechSearch.paidAtStart), dayjs(rechSearch.paidAtEnd)]
                  : null
              }
              onChange={(dates) => {
                setRechSearch(p => ({
                  ...p,
                  paidAtStart: dates?.[0]?.format('YYYY-MM-DD') || '',
                  paidAtEnd: dates?.[1]?.format('YYYY-MM-DD') || '',
                }));
              }}
              onOpenChange={(open) => {
                if (!open && rechSearch.paidAtStart && rechSearch.paidAtEnd) {
                  handleRechSearchApply();
                }
              }}
            />
          </Col>
          <Col xs={12} sm={6} md={4} lg={3}><Input placeholder="金额区间 如100-5000" allowClear value={rechSearch.amountRange} onChange={e => setRechSearch(p => ({ ...p, amountRange: e.target.value }))} onPressEnter={handleRechSearchApply} /></Col>
          <Col>
            <Space>
              <Button type="primary" icon={<SearchOutlined />} onClick={handleRechSearchApply}>搜索</Button>
              <Button onClick={handleRechSearchReset}>重置</Button>
              <Button icon={<ReloadOutlined />} onClick={() => { void syncFromServer({ withTip: true }); }}>刷新</Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={() => openRechargeApply(null)}>申请充值</Button>
              <Button icon={<SettingOutlined />} onClick={() => setRechFieldConfigVisible(true)}>显示字段</Button>
              <Tooltip title={rechargeFinanceManager
                ? `当前财务负责人：${financeManagerOptions.find(o => o.value === rechargeFinanceManager)?.label || getDisplayName(rechargeFinanceManager)}`
                : '尚未设置财务负责人'}>
                <Button icon={<TeamOutlined />} onClick={openRechargeFinanceSettings}>财务负责人设置</Button>
              </Tooltip>
            </Space>
          </Col>
        </Row>
      </Card>
      <Card
        style={{ borderRadius: 8, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        bodyStyle={{ padding: 0, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        <div ref={activeTableHostRef} style={{ flex: 1, minHeight: 0 }}>
        <Table<RechargeRecord> bordered size="middle" rowKey="key"
          dataSource={filteredRechRecords}
          scroll={{ x: rechScrollX, y: tableScrollY }}
          pagination={{ pageSize: 20, showTotal: t => `共 ${t} 条` }}
          locale={{ emptyText: '暂无充值记录' }}
          columns={wrapRechCols([
            ...rechFieldOrder.filter(k => rechFieldVis[k]).map(k => {
              const map: Record<string, any> = {
                shopName: { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', width: 140, align: 'center' as const },
                shopCode: { title: '店铺编码', dataIndex: 'shopCode', key: 'shopCode', width: 120, align: 'center' as const },
                platform: { title: '所属平台', dataIndex: 'platform', key: 'platform', width: 100, align: 'center' as const },
                amount: { title: '充值金额', dataIndex: 'amount', key: 'amount', width: 110, align: 'center' as const, render: (v: number) => <Text strong style={{ color: PRIMARY }}>{fmt(v)}</Text> },
                qrcode: { title: '充值二维码', dataIndex: 'qrcode', key: 'qrcode', width: 80, align: 'center' as const, render: (v: string) => v ? <Image src={absoluteImageUrl(v)} width={40} height={40} style={{ objectFit: 'cover', borderRadius: 4 }} preview={{ mask: '查看' }} /> : '—' },
                accountName: { title: '账户名称', dataIndex: 'accountName', key: 'accountName', width: 100, align: 'center' as const },
                bankName: { title: '开户银行', dataIndex: 'bankName', key: 'bankName', width: 180, align: 'left' as const,
                  render: (v: string, r: RechargeRecord) => {
                    if (!v || v === 'undefined') return <Text type="secondary">—</Text>;
                    const color = getBankColor(v);
                    const short = getBankShortName(v);
                    // 通过银行账号匹配银行账户获取账户类型
                    const matchedBank = bankAccounts.find(b => r.bankAccountNo && b.bankAccountNo === r.bankAccountNo);
                    const accType = matchedBank?.accountType || '';
                    const accTypeColor = accType === '基本账户' ? '#722ed1' : accType === '一般账户' ? '#52c41a' : accType === '个人账户' ? '#faad14' : accType === '支付宝' ? '#1677ff' : accType === '微信' ? '#07c160' : '';
                    return (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{
                          width: 28, height: 28, borderRadius: '50%', background: color,
                          color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: 11, fontWeight: 700, flexShrink: 0,
                        }}>{short}</div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{v}</div>
                          {accType && <Tag style={{ background: accTypeColor, color: '#fff', border: 'none', fontSize: 11, lineHeight: '18px', padding: '0 6px', marginTop: 2 }}>{accType}</Tag>}
                        </div>
                      </div>
                    );
                  }
                },
                bankAccountNo: { title: '银行账号', dataIndex: 'bankAccountNo', key: 'bankAccountNo', width: 180, align: 'center' as const,
                  render: (v: string) => {
                    if (!v) return <Text type="secondary">—</Text>;
                    return <Text code style={{ fontSize: 13, letterSpacing: 0.5 }}>{maskBankAccount(v)}</Text>;
                  }
                },
                applicant: { title: '申请人', dataIndex: 'applicant', key: 'applicant', width: 80, align: 'center' as const, render: (v: string) => getDisplayName(v) },
                operator: { title: '操作人', dataIndex: 'operator', key: 'operator', width: 80, align: 'center' as const, render: (v: string) => getDisplayName(v) },
                financePerson: { title: '财务负责人', dataIndex: 'financePerson', key: 'financePerson', width: 100, align: 'center' as const, render: (v: string) => getDisplayName(v) },
                status: { title: '状态', dataIndex: 'status', key: 'status', width: 90, align: 'center' as const, render: (v: RechargeStatus, r: RechargeRecord) => {
                  if (v === 'paid') return <Tag style={{ background: '#52c41a', color: '#fff', border: 'none' }}>已支付</Tag>;
                  if (v === 'rejected') return <Tooltip title={r.rejectReason}><Tag style={{ background: '#ff4d4f', color: '#fff', border: 'none' }}>已驳回</Tag></Tooltip>;
                  if (v === 'cancelled') return <Tag color="default">已取消</Tag>;
                  return <Tag color="warning">待审核</Tag>;
                }},
                createdAt: { title: '创建时间', dataIndex: 'createdAt', key: 'createdAt', width: 170, align: 'center' as const,
                  render: (_v: string, r: RechargeRecord) => <Text type="secondary" style={{ fontSize: 12 }}>{rechargeCreatedAtText(r)}</Text> },
                payCountdown: {
                  title: '支付倒计时', key: 'payCountdown', width: 120, align: 'center' as const,
                  render: (_: unknown, r: RechargeRecord) => <RechargeCountdownCell record={r} />,
                },
                paidAt: { title: '充值日期', dataIndex: 'paidAt', key: 'paidAt', width: 140, align: 'center' as const, render: (v: string) => v ? <Text type="secondary" style={{ fontSize: 12 }}>{v}</Text> : '—' },
              };
              return map[k];
            }).filter(Boolean),
            { title: '操作', key: 'action', width: 200, fixed: 'right' as const, align: 'center' as const,
              render: (_: any, r: RechargeRecord) => {
                const editable = canEditShopData(owner, shops.find(s => s.key === r.shopId || s.shopName === r.shopName)?.person, r.applicant);
                return (
                <Space size="small" wrap>
                  {r.status === 'pending' && (<>
                    <Button type="link" size="small" icon={<EditOutlined />} disabled={!editable} onClick={() => handleRechEdit(r)}>编辑</Button>
                    <Button type="link" size="small" icon={<CheckCircleOutlined />} style={{ color: '#52c41a' }} disabled={!editable} onClick={() => { setPayRecord(r); setPayBankKey(''); setRechDebit('销售费用'); setRechCredit('银行存款'); setPayVisible(true); void refreshPayBankAccounts(); }}>确认支付</Button>
                    <Button type="link" size="small" danger icon={<CloseCircleOutlined />} disabled={!editable} onClick={() => { setRejectRecord(r); setRejectReason(''); setRejectVisible(true); }}>驳回</Button>
                  </>)}
                  {r.status === 'paid' && (<>
                    <Button type="link" size="small" danger icon={<UndoOutlined />} disabled={!editable} onClick={() => handleRevokeRech(r)}>撤回</Button>
                  </>)}
                  {r.status === 'rejected' && (<>
                    <Button type="link" size="small" icon={<EditOutlined />} disabled={!editable} onClick={() => handleRechEdit(r)}>编辑</Button>
                    <Popconfirm title="确认取消此充值申请？" onConfirm={() => handleCancelRech(r)} okText="确认" cancelText="取消" disabled={!editable}>
                      <Button type="link" size="small" danger icon={<CloseCircleOutlined />} disabled={!editable}>取消</Button>
                    </Popconfirm>
                  </>)}
                </Space>
                );
              },
            },
          ] as any)} />
        </div>
      </Card>
      </>)}

      {/* ============ 申请充值弹窗 ============ */}
      <Modal title={<span><WalletOutlined style={{ marginRight: 8, color: PRIMARY }} />{applyEditKey ? '编辑充值申请' : '申请充值'}</span>}
        open={applyVisible} onCancel={() => { setApplyVisible(false); setApplyEditKey(null); }} onOk={handleApplyRecharge}
        okText={applyEditKey ? '重新申请' : '确认申请'} cancelText="取消" width={520}
        confirmLoading={applySubmitting}>
        <div style={{ padding: '8px 0' }}>
          <Row gutter={16}>
            <Col span={12}>
              <Text style={{ display: 'block', marginBottom: 4 }}>店铺名称 <Text type="danger">*</Text></Text>
              <Select value={applyShop || undefined} onChange={v => setApplyShop(v)} style={{ width: '100%' }}
                showSearch optionFilterProp="label"
                filterOption={(input, option) => String(option?.label || '').toLowerCase().includes(input.trim().toLowerCase())}
                options={myShops.map(s => ({ value: s.key, label: s.shopName }))} placeholder="输入店铺名称搜索" />
            </Col>
            <Col span={12}>
              <Text style={{ display: 'block', marginBottom: 4 }}>店铺编号</Text>
              <Input value={shops.find(s => s.key === applyShop)?.accountId || ''} readOnly style={{ background: '#f5f5f5' }} />
            </Col>
          </Row>
          <Row gutter={16} style={{ marginTop: 12 }}>
            <Col span={12}>
              <Text style={{ display: 'block', marginBottom: 4 }}>所属平台</Text>
              <Input value={shops.find(s => s.key === applyShop)?.platform || ''} readOnly style={{ background: '#f5f5f5' }} />
            </Col>
            <Col span={12}>
              <Text style={{ display: 'block', marginBottom: 4 }}>充值金额 <Text type="danger">*</Text></Text>
              <InputNumber style={{ width: '100%' }} value={applyAmount || undefined} onChange={v => setApplyAmount(v || 0)}
                controls={false} precision={2} prefix="¥" placeholder="输入金额" />
            </Col>
          </Row>
          <div style={{ marginTop: 12 }}>
            <Text style={{ display: 'block', marginBottom: 4 }}>充值二维码</Text>
            <input ref={qrcodeFileRef} type="file" accept="image/*" style={{ display: 'none' }}
              onChange={e => { const f = e.target.files?.[0]; if (f) handleQrcodeUpload(f); e.target.value = ''; }} />
            {applyQrcode ? (
              <div style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={absoluteImageUrl(applyQrcode)} width={120} style={{ borderRadius: 6, border: '1px solid #eee' }} />
                <Button type="text" size="small" danger onClick={() => setApplyQrcode('')}
                  style={{ position: 'absolute', top: 2, right: 2, background: 'rgba(255,255,255,0.8)' }}>×</Button>
              </div>
            ) : (
              <div onClick={() => qrcodeFileRef.current?.click()} onPaste={handleQrcodePaste} tabIndex={0}
                style={{ width: 120, height: 120, border: '2px dashed #d9d9d9', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', background: '#fafafa' }}>
                <div style={{ textAlign: 'center', color: '#999', fontSize: 12 }}>
                  <UploadOutlined style={{ fontSize: 20, display: 'block', marginBottom: 4 }} />点击/粘贴
                </div>
              </div>
            )}
          </div>
          <div style={{ marginTop: 12 }}>
            <Text style={{ display: 'block', marginBottom: 4 }}><TeamOutlined style={{ marginRight: 4 }} />财务负责人 <Text type="danger">*</Text></Text>
            <Select value={applyFinancePerson || undefined} disabled style={{ width: '100%' }}
              showSearch optionFilterProp="label"
              options={financeManagerOptions}
              placeholder="请先在充值记录页设置财务负责人" />
            <Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
              财务负责人由充值记录页面统一设置，申请时不能修改。
            </Text>
          </div>
        </div>
      </Modal>

      {/* ============ 设置财务负责人弹窗 ============ */}
      <Modal
        title={<span><TeamOutlined style={{ marginRight: 8, color: PRIMARY }} />设置财务负责人</span>}
        open={rechargeFinanceModalVisible}
        onCancel={() => setRechargeFinanceModalVisible(false)}
        onOk={() => { void handleSaveRechargeFinanceManager(); }}
        okText="保存"
        cancelText="取消"
        width={460}
        confirmLoading={rechargeFinanceSaving}
        destroyOnClose
      >
        <div style={{ padding: '6px 0' }}>
          <Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            设置后，所有新提交的充值申请都会默认使用该财务负责人，申请人不能修改；充值申请提交后会立即通知该负责人。
          </Text>
          <Text style={{ display: 'block', marginBottom: 6 }}>财务负责人 <Text type="danger">*</Text></Text>
          <Select
            value={rechargeFinanceDraft || undefined}
            onChange={setRechargeFinanceDraft}
            style={{ width: '100%' }}
            showSearch
            allowClear
            optionFilterProp="label"
            options={financeManagerOptions}
            placeholder="请选择财务负责人"
          />
          {!canManageRechargeFinance && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 12 }}
              message="仅主账号可以修改财务负责人设置"
            />
          )}
        </div>
      </Modal>

      {/* ============ 确认到账弹窗（会计账薄模式：展示详情 + 借/贷科目） ============ */}
      <Modal title="确认到账" open={wdConfirmVisible} width={520}
        onCancel={() => setWdConfirmVisible(false)}
        onOk={() => { if (!wdConfirmRecord) return; handleConfirmReceipt(wdConfirmRecord); setWdConfirmVisible(false); setWdConfirmRecord(null); }}
        okText="确认到账" cancelText="取消" destroyOnClose>
        {wdConfirmRecord && (
          <div style={{ padding: '8px 0' }}>
            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="店铺名称">{wdConfirmRecord.shopName}</Descriptions.Item>
              <Descriptions.Item label="提现金额"><Text strong style={{ color: PRIMARY }}>{fmt(wdConfirmRecord.amount)}</Text></Descriptions.Item>
              <Descriptions.Item label="收款账户">{wdConfirmRecord.accountName || '-'}</Descriptions.Item>
              <Descriptions.Item label="开户银行">{wdConfirmRecord.bankName || '-'}</Descriptions.Item>
              <Descriptions.Item label="操作人">{getDisplayName(wdConfirmRecord.inputBy)}</Descriptions.Item>
              <Descriptions.Item label="提现日期">{wdConfirmRecord.withdrawalDate || dayjs(wdConfirmRecord.createdAt).format('YYYY-MM-DD')}</Descriptions.Item>
            </Descriptions>
            <Row gutter={12} style={{ marginTop: 16 }}>
              <Col span={12}>
                <Text strong style={{ display: 'block', marginBottom: 4 }}>借方科目</Text>
                <Select style={{ width: '100%' }} showSearch value={wdDebit || undefined} placeholder="请选择借方科目"
                  options={subjectOptions} onChange={v => setWdDebit(v)}
                  filterOption={(input, opt) => String(opt?.label || '').includes(input)} />
              </Col>
              <Col span={12}>
                <Text strong style={{ display: 'block', marginBottom: 4 }}>贷方科目</Text>
                <Select style={{ width: '100%' }} showSearch value={wdCredit || undefined} placeholder="请选择贷方科目"
                  options={subjectOptions} onChange={v => setWdCredit(v)}
                  filterOption={(input, opt) => String(opt?.label || '').includes(input)} />
              </Col>
            </Row>
            <Alert type="info" showIcon style={{ marginTop: 16 }}
              message="说明与处理逻辑"
              description={<>确认到账后：① 向会计账薄的会计分录自动新增 2 条分录（借：<Text strong>{wdDebit || '银行存款'}</Text>，贷：<Text strong>{wdCredit || '应收账款'}</Text>），金额=提现金额；② 将该笔提现到账写入银行账户明细并更新余额；③ 生成对应日常记账。借/贷科目均可手动修改。若之后点击“撤回”，将自动删除该笔会计分录与银行明细。</>}
            />
          </div>
        )}
      </Modal>

      {/* ============ 确认支付弹窗 ============ */}
      <Modal title="确认支付" open={payVisible} onCancel={() => setPayVisible(false)} footer={null} width={500}>
        {payRecord && (
          <div style={{ padding: '8px 0' }}>
            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="店铺名称">{payRecord.shopName}</Descriptions.Item>
              <Descriptions.Item label="充值金额"><Text strong style={{ color: PRIMARY }}>{fmt(payRecord.amount)}</Text></Descriptions.Item>
              <Descriptions.Item label="店铺编码">{payRecord.shopCode}</Descriptions.Item>
              <Descriptions.Item label="所属平台">{payRecord.platform}</Descriptions.Item>
              <Descriptions.Item label="申请人">{payRecord.applicant}</Descriptions.Item>
              <Descriptions.Item label="申请时间">{payRecord.createdAt}</Descriptions.Item>
            </Descriptions>
            <div style={{ marginTop: 12 }}>
              <RechargePaymentCountdownAlert
                createdAtMs={rechargeCreatedAtMs(payRecord)}
                platform={payRecord.platform}
              />
            </div>
            {payRecord.qrcode && (
              <div style={{ marginTop: 12, textAlign: 'center' }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>充值二维码</Text>
                <Image src={absoluteImageUrl(payRecord.qrcode)} width={200} style={{ borderRadius: 8 }} />
              </div>
            )}
            <div style={{ marginTop: 16 }}>
              <Text style={{ display: 'block', marginBottom: 4 }}>选择付款银行账户 <Text type="danger">*</Text></Text>
              <Select value={payBankKey || undefined} onChange={v => setPayBankKey(v)} style={{ width: '100%' }}
                options={bankOptions} placeholder="点击下拉或输入检索付款账户" showSearch allowClear
                filterOption={filterBankAccountOption} popupMatchSelectWidth={false}
                dropdownStyle={{ width: 560 }} onDropdownVisibleChange={open => { if (open) void refreshPayBankAccounts(); }} />
            </div>
            {acctMode && (<>
              <Row gutter={12} style={{ marginTop: 16 }}>
                <Col span={12}>
                  <Text strong style={{ display: 'block', marginBottom: 4 }}>借方科目</Text>
                  <Select style={{ width: '100%' }} showSearch value={rechDebit || undefined} placeholder="请选择借方科目"
                    options={subjectOptions} onChange={v => setRechDebit(v)}
                    filterOption={(input, opt) => String(opt?.label || '').includes(input)} />
                </Col>
                <Col span={12}>
                  <Text strong style={{ display: 'block', marginBottom: 4 }}>贷方科目</Text>
                  <Select style={{ width: '100%' }} showSearch value={rechCredit || undefined} placeholder="请选择贷方科目"
                    options={subjectOptions} onChange={v => setRechCredit(v)}
                    filterOption={(input, opt) => String(opt?.label || '').includes(input)} />
                </Col>
              </Row>
              <Alert type="info" showIcon style={{ marginTop: 16 }}
                message="说明与处理逻辑"
                description={<>点击“已支付”后：① 向会计账薄的会计分录自动新增 2 条分录（借：<Text strong>{rechDebit || '销售费用'}</Text>，贷：<Text strong>{rechCredit || '银行存款'}</Text>），金额=充值金额，摘要为“店铺名称+推广广告费”；② 将付款记录写入银行账号明细（支出）并更新余额；③ 生成对应日常记账。借/贷科目均可手动修改。若之后“撤回”，将自动删除该笔会计分录与银行明细。</>}
              />
            </>)}
            <Row justify="end" style={{ marginTop: 16 }}>
              <Space>
                <Button onClick={() => setPayVisible(false)}>取消</Button>
                <Button type="primary" loading={paySubmitting} onClick={() => { void handleConfirmPay(); }}>已支付</Button>
              </Space>
            </Row>
          </div>
        )}
      </Modal>

      {/* ============ 驳回弹窗 ============ */}
      <Modal title="驳回充值申请" open={rejectVisible} onCancel={() => setRejectVisible(false)} onOk={handleReject}
        okText="确认驳回" cancelText="取消" width={420}>
        <div style={{ padding: '8px 0' }}>
          <Text style={{ display: 'block', marginBottom: 8 }}>驳回原因 <Text type="danger">*</Text></Text>
          <Select value={rejectReason || undefined} onChange={v => setRejectReason(v)} style={{ width: '100%', marginBottom: 12 }}
            options={rejectReasons.map(r => ({ value: r, label: r }))} placeholder="选择驳回原因" />
          <Input.TextArea value={rejectReason} onChange={e => setRejectReason(e.target.value)}
            placeholder="或输入自定义驳回原因" rows={3} />
        </div>
      </Modal>

      {/* ============ 字段配置弹窗（统一卡片式+拖动排序） ============ */}
      <FieldConfigModal
        open={rechFieldConfigVisible}
        fields={RECH_ALL_FIELDS}
        order={rechFieldOrder}
        visibility={rechFieldVis}
        onCancel={() => setRechFieldConfigVisible(false)}
        onSave={(o, v) => { setRechFieldOrder(o); setRechFieldVis(v); saveRechFieldConfig(o, v); setRechFieldConfigVisible(false); message.success('已保存'); }}
      />

      {/* ========== 发起提现任务弹窗 ========== */}
      <Modal
        title={<span><SendOutlined style={{ marginRight: 8 }} />发起提现任务</span>}
        open={withdrawTaskVisible}
        onCancel={() => {
          setWithdrawTaskVisible(false);
          setWithdrawTaskSelected([]);
          setWithdrawTaskFilter({ shopName: '', person: '', status: 'all' });
        }}
        onOk={handleLaunchWithdrawTask}
        okText="发起任务" cancelText="取消"
        width={700}
        bodyStyle={{ padding: '16px 24px' }}
      >
        <Row gutter={[8, 8]} style={{ marginBottom: 12 }}>
          <Col flex="1">
            <Input
              allowClear
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              placeholder="搜索店铺名称"
              value={withdrawTaskFilter.shopName}
              onChange={e => updateWithdrawTaskFilter({ shopName: e.target.value })}
            />
          </Col>
          <Col flex="1">
            <Input
              allowClear
              prefix={<TeamOutlined style={{ color: '#bfbfbf' }} />}
              placeholder="搜索负责人"
              value={withdrawTaskFilter.person}
              onChange={e => updateWithdrawTaskFilter({ person: e.target.value })}
            />
          </Col>
          <Col flex="0 0 140px">
            <Select
              style={{ width: '100%' }}
              value={withdrawTaskFilter.status}
              onChange={value => updateWithdrawTaskFilter({ status: value })}
              options={[
                { value: 'all', label: '全部提现情况' },
                { value: 'pending', label: '未提现' },
                { value: 'withdrawn', label: '已提现' },
              ]}
            />
          </Col>
        </Row>
        <Table<ShopInfo>
          rowKey="key"
          size="small"
          bordered
          pagination={false}
          scroll={{ y: 360 }}
          dataSource={filteredWithdrawTaskShops}
          locale={{ emptyText: '没有符合条件的店铺' }}
          rowSelection={{
            selectedRowKeys: withdrawTaskSelected,
            onChange: (keys) => setWithdrawTaskSelected(keys as string[]),
            getCheckboxProps: (r) => {
              const hasRecent = getShopWithdrawStatus(r.key, r.shopName);
              return { disabled: hasRecent };
            },
          }}
          columns={[
            { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', width: 180,
              render: (v: string) => <Text strong>{v}</Text> },
            { title: '负责人', dataIndex: 'person', key: 'person', width: 100, align: 'center' as const,
              render: (v: string) => v
                ? <Text>{resolveShopPersonDisplayName(owner, v)}</Text>
                : <Text type="secondary">—</Text> },
            { title: '提现情况', key: 'status', width: 120, align: 'center' as const,
              render: (_: any, r: ShopInfo) => {
                const hasRecent = getShopWithdrawStatus(r.key, r.shopName);
                return hasRecent
                  ? <Tag style={{ background: '#52c41a', color: '#fff', border: 'none', fontWeight: 500 }}>已提现</Tag>
                  : <Tag style={{ background: '#722ed1', color: '#fff', border: 'none', fontWeight: 500 }}>未提现</Tag>;
              } },
          ]}
        />
        <div style={{ marginTop: 8, color: '#999', fontSize: 12 }}>
          * 已提现（提现记录落在任务发布时间前后 3 天内）的店铺不可重复发起任务
        </div>
      </Modal>
    </div>
  );
};

export default WithdrawalRecordPage;
