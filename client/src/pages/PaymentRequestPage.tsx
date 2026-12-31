import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Card, Table, Button, Space, message, Typography, Modal, Input, InputNumber, Tabs, Badge,
  Row, Col, Select, Tag, Empty, Image, Descriptions, Tooltip, Alert,
} from 'antd';
import {
  PlusOutlined, DeleteOutlined, CheckOutlined, CloseOutlined, DollarOutlined,
  PictureOutlined, SnippetsOutlined, BankOutlined, WalletOutlined, CheckCircleOutlined, SettingOutlined, RollbackOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { safeSetItem } from '../utils/storageQuota';
import { saveDataset, loadDataset } from '../utils/dataStore';
import { flushDatasetUploadAsync } from '../utils/serverSync';
import { recordSupplierPayment, incrementCustomerReceived } from '../utils/paySummary';
import { resolveCompanyCred } from '../utils/nameSync';
import { pushPaidToSupplier } from '../utils/supplierReceiptInbox';
import { compressImageFile } from '../utils/imageCompress';
import { uploadPaymentQrcode, uploadPaymentScreenshot } from '../utils/paymentImage';
import { absoluteImageUrl } from '../utils/imageSpace';
import { readClipboardImage, imageFileFromPasteEvent, clipboardImageFailureText } from '../utils/clipboard';
import { accountRootOf } from '../utils/dataOwner';
import { sumPayRecords, installmentStatusOf } from '../utils/receiptWrite';
import { isAccountingMode, pushBankTransaction, writeAutoEntries, loadSubjectOptions, subjectFilterOption } from '../utils/accountingBridge';
import { safeJson, buildAuthNo, defaultAuthFmt, authFmtKey, baKeys, publishAppMirror, refundReqKey, writeJson } from '../utils/brandAuth';
import type { BrandApplication, BrandRefundReq } from '../utils/brandAuth';
import { buildBankAccountOptions, filterBankAccountOption } from '../utils/bankAccountDisplay';
import { loadBankAccountsAsync, readLocalBankAccounts } from '../utils/bankAccountSource';
import {
  fetchGenericRecordItem,
  hydrateGenericRecord,
  mutateGenericRecordsAtomic,
  peekGenericRecordSnapshot,
} from '../utils/genericRecordApi';
import {
  isRevocationSettled,
  migrateLegacyRevivedPaymentRequests,
  restoreRevokedPaymentRequest,
  revokePendingPaymentRequest,
} from '../utils/paymentRequestRevoke';
import { rejectReceiptRequest } from '../utils/receiptReject';
import { generatePaymentRequestNo } from '../utils/broadbandRecharge';
import { sortPaymentRequestsByPaidTimeDesc } from '../utils/paymentRequestTime';

const { Text, Title } = Typography;
const PRIMARY = '#1e4a7e';

// 支出主分类/子分类（与日常记账预设口径一致）
const EXPENSE_MAIN = [
  { name: '销售费用', subs: ['采购支出', '差旅费', '运输费', '广告推广费'] },
  { name: '管理费用', subs: ['办公费用', '水电费', '宽带费', '工资社保', '税费'] },
  { name: '财务费用', subs: ['报销', '其他支出'] },
];

// 状态标签
const STATUS_MAP: Record<string, { color: string; text: string }> = {
  pending_review: { color: 'orange', text: '付款审核' },
  approved: { color: 'blue', text: '待支付' },
  rejected: { color: 'red', text: '已拒绝' },
  paid: { color: 'green', text: '已支付' },
  pending_confirm: { color: 'cyan', text: '待确认' },
  confirmed: { color: 'green', text: '已确认' },
  revoked: { color: 'default', text: '已撤销' },
};

interface PaymentRequestRec {
  key: string;
  requestNo: string;
  amount: number;
  category: string;            // 主分类-子分类
  description: string;         // 付款说明
  recvType: 'bank' | 'qrcode';
  recvAccountName: string;     // 收款账户名称
  debitSubject?: string;       // 会计账薄版本：借方科目
  creditSubject?: string;      // 会计账薄版本：贷方科目
  recvBankName?: string;       // 开户银行
  recvBranchName?: string;     // 支行名称
  recvBankAccount?: string;    // 银行账户
  recvQrcode?: string;         // 收款码图片
  recvQrcodeImageId?: string;
  _recvQrcodeOmitted?: boolean; // 列表投影隐藏历史 Base64 收款码，打开支付窗口时再按需读取
  source: 'manual' | 'supplier' | 'order-installment' | 'order-bank-transfer' | 'broadband';
  supplierName?: string;
  supplierUsername?: string;   // 供应商账号（申请时落库，支付成功后据此投递待登记收件箱）
  broadbandRecordKey?: string; // 宽带账号列表记录键（编辑账号后充值明细仍稳定关联）
  broadbandAccount?: string;
  broadbandName?: string;
  broadbandRemark?: string;
  status: 'pending_review' | 'approved' | 'rejected' | 'paid' | 'pending_confirm' | 'confirmed' | 'revoked';
  rejectReason?: string;
  applicant: string;
  applicantName: string;
  applyDate: string;
  reviewer?: string;
  reviewedAt?: string;
  payer?: string;
  paidAt?: string;
  payAccount?: string;
  payScreenshot?: string;
  receiptVoucher?: string;
  linkedBookKey?: string;
  recordType?: 'payment' | 'receipt';
  payerName?: string;
  confirmedAt?: string;
  customerId?: string;
  recvBankKey?: string;
  confirmedBy?: string;
  orderId?: string;               // 分段付款尾款：关联订单号
  installRecordKey?: string;      // 分段付款尾款：关联分期明细 key
  brandAppKey?: string;           // 关联的品牌申请单 key
  brandAuthKey?: string;          // 关联的授权品牌登记单 key（品牌管理-授权品牌页保证金流程）
  brandRefundReqKey?: string;     // 退回时关联的 BrandRefundReq key
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  revokedBy?: string;
  revokeReason?: string;
  lastRevokedAt?: string;
  lastRevokedBy?: string;
  lastRevocationReason?: string;
  restoredAt?: string;
  restoredBy?: string;
  revocationHistory?: any[];
  restorationHistory?: any[];
}

const getDisplayName = (): string => {
  try {
    const username = localStorage.getItem('username') || '';
    const u = (JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[]).find(x => x.username === username);
    return u?.displayName || u?.contactPerson || u?.name || username || '—';
  } catch { return '—'; }
};

/** 列表/本地状态只保留轻量记录；历史 Base64 收款码仅在打开支付详情时按单条读取。 */
const stripInlinePaymentQrcode = (rows: PaymentRequestRec[]): PaymentRequestRec[] =>
  (Array.isArray(rows) ? rows : []).map(row => {
    const qr = typeof row?.recvQrcode === 'string' ? row.recvQrcode : '';
    if (!/^data:image\//i.test(qr)) return row;
    const { recvQrcode: _inline, ...rest } = row;
    return { ...rest, _recvQrcodeOmitted: true };
  });

const formatPaymentTime = (record: PaymentRequestRec): string => {
  const raw = record.paidAt || (record.status === 'paid' ? record.updatedAt : '');
  if (!raw) return '—';
  const parsed = dayjs(raw);
  return parsed.isValid() ? parsed.format('YYYY-MM-DD HH:mm:ss') : raw;
};

/** 付款申请页面：申请→财务审核→出纳支付→写入日常记账/银行明细/供应商已付货款 */
const PaymentRequestPage: React.FC = () => {
  const username = localStorage.getItem('username') || '';
  const getDataOwner = () => {
    const isSub = localStorage.getItem('isSubAccount') === 'true';
    if (isSub) return localStorage.getItem('parentAccount') || username;
    return username;
  };
  const storageKey = `payment_requests_${getDataOwner()}`;
  const isAdmin = localStorage.getItem('isSubAccount') !== 'true';

  const [records, setRecords] = useState<PaymentRequestRec[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [activeTab, setActiveTab] = useState('my');
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  const paymentBankOptions = useMemo(
    () => buildBankAccountOptions(bankAccounts, bank => String(bank.key || '')),
    [bankAccounts],
  );

  // 申请弹窗
  const [applyVisible, setApplyVisible] = useState(false);
  const [formAmount, setFormAmount] = useState<number | null>(null);
  const [formMainCat, setFormMainCat] = useState('');
  const [formSubCat, setFormSubCat] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formRecvType, setFormRecvType] = useState<'bank' | 'qrcode'>('bank');
  const [formRecvName, setFormRecvName] = useState('');
  const [formRecvBank, setFormRecvBank] = useState('');
  const [formRecvBranch, setFormRecvBranch] = useState('');
  const [formRecvAccount, setFormRecvAccount] = useState('');
  const [formRecvQrcode, setFormRecvQrcode] = useState('');

  // 审核/支付弹窗
  const [rejectTarget, setRejectTarget] = useState<PaymentRequestRec | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [revokePendingTarget, setRevokePendingTarget] = useState<PaymentRequestRec | null>(null);
  const [revokePendingReason, setRevokePendingReason] = useState('');
  const [revokePendingSubmitting, setRevokePendingSubmitting] = useState(false);
  const [payTarget, setPayTarget] = useState<PaymentRequestRec | null>(null);
  const [payBankKey, setPayBankKey] = useState('');
  const [payShot, setPayShot] = useState('');
  const [payDetailLoading, setPayDetailLoading] = useState(false);
  const [qrcodeMigrationTick, setQrcodeMigrationTick] = useState(0);
  const payDetailSeqRef = useRef(0);
  const qrcodeHydrateInFlightRef = useRef(new Map<string, Promise<PaymentRequestRec | null>>());
  const qrcodeMigrationRunningRef = useRef(false);
  const qrcodeMigrationAttemptedRef = useRef(new Set<string>());
  // 会计账薄版本：审核弹窗（申请详情 + 借/贷科目）与申请弹窗借/贷科目
  const [approveTarget, setApproveTarget] = useState<PaymentRequestRec | null>(null);
  const [approveDebit, setApproveDebit] = useState('');
  const [approveCredit, setApproveCredit] = useState('银行存款');
  // 收款方账户详情弹窗（列表「收款方」列点击公司标签打开）
  const [accountDetailTarget, setAccountDetailTarget] = useState<PaymentRequestRec | null>(null);
  const [formDebit, setFormDebit] = useState('应付账款');
  const [formCredit, setFormCredit] = useState('银行存款');

  // 收款确认弹窗
  const [receiptModalVisible, setReceiptModalVisible] = useState(false);
  const [receiptFormAmount, setReceiptFormAmount] = useState<number | null>(null);
  const [receiptFormPayer, setReceiptFormPayer] = useState('');
  const [receiptFormDesc, setReceiptFormDesc] = useState('');
  const [receiptFormCustomerName, setReceiptFormCustomerName] = useState('');
  const [receiptFormCustomerId, setReceiptFormCustomerId] = useState('');
  const [receiptFormBankKey, setReceiptFormBankKey] = useState('');
  const [receiptFormDebit, setReceiptFormDebit] = useState('银行存款');
  const [receiptFormCredit, setReceiptFormCredit] = useState('其他应收款');
  const [confirmReceiptBankKey, setConfirmReceiptBankKey] = useState('');
  const [confirmReceiptVoucher, setConfirmReceiptVoucher] = useState('');
  const [customerOptions, setCustomerOptions] = useState<{ id: string; name: string }[]>([]);
  const [confirmReceiptTarget, setConfirmReceiptTarget] = useState<PaymentRequestRec | null>(null);
  const [receiptRejectTarget, setReceiptRejectTarget] = useState<PaymentRequestRec | null>(null);
  const [receiptRejectReason, setReceiptRejectReason] = useState('');
  const [receiptRejectSubmitting, setReceiptRejectSubmitting] = useState(false);

  // 负责人设置
  const [tabManagers, setTabManagers] = useState<Record<string, string[]>>({ receipt: [], review: [], pay: [] });
  const [managerModalTab, setManagerModalTab] = useState<string | null>(null);
  const [managerSelectedUsers, setManagerSelectedUsers] = useState<string[]>([]);
  const managersKey = `payment_request_managers_${getDataOwner()}`;

  // 图片粘贴：按钮走 Clipboard API（仅 https/localhost 可用），读不到时提示用户在图片区按 Ctrl+V
  const handleRecvQrcodePaste = useCallback(async () => {
    const res = await readClipboardImage();
    if (!res.ok) { message.warning(clipboardImageFailureText(res.reason)); return; }
    try {
      setFormRecvQrcode(await compressImageFile(res.blob));
      message.success('已从剪切板粘贴图片');
    } catch {
      message.error('图片处理失败，请重新截图后再试');
    }
  }, []);
  const handlePayShotPaste = useCallback(async () => {
    const res = await readClipboardImage();
    if (!res.ok) { message.warning(clipboardImageFailureText(res.reason)); return; }
    try {
      setPayShot(await compressImageFile(res.blob));
      message.success('已从剪切板粘贴图片');
    } catch {
      message.error('图片处理失败，请重新截图后再试');
    }
  }, []);
  const handleConfirmReceiptVoucherPaste = useCallback(async () => {
    const res = await readClipboardImage();
    if (!res.ok) { message.warning(clipboardImageFailureText(res.reason)); return; }
    try {
      setConfirmReceiptVoucher(await compressImageFile(res.blob));
      message.success('已从剪切板粘贴收款凭证');
    } catch {
      message.error('图片处理失败，请重新截图后再试');
    }
  }, []);
  // 元素级 onPaste 兜底：paste 事件的 clipboardData 不受安全上下文限制
  const pasteImageTo = useCallback((e: React.ClipboardEvent, onComplete: (url: string) => void) => {
    const file = imageFileFromPasteEvent(e);
    if (!file) return;
    e.preventDefault();
    void compressImageFile(file).then(onComplete).catch(() => message.error('图片处理失败'));
  }, []);

  const readRecordsForDisplay = useCallback((): PaymentRequestRec[] | null => {
    let localRows: PaymentRequestRec[] | null = null;
    let localTs = 0;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw !== null && raw !== '') {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) localRows = stripInlinePaymentQrcode(parsed as PaymentRequestRec[]);
      }
      localTs = Number(localStorage.getItem(`${storageKey}_ts`) || 0) || 0;
    } catch { /* localStorage 镜像损坏时继续使用内存或 IndexedDB */ }
    const memory = peekGenericRecordSnapshot(storageKey);
    if (memory) {
      // 真表同步后的内存快照优先于可能因配额失败而没有写入的 localStorage 镜像。
      // 只有本机存在更新且尚未同步完的本地改动时，才临时优先本地镜像。
      if (localRows && localRows.length > 0 && localTs > Number(memory.updatedAt || 0)) return localRows;
      return stripInlinePaymentQrcode(memory.list as PaymentRequestRec[]);
    }
    return localRows;
  }, [storageKey]);

  const loadManagers = useCallback(() => {
    try {
      const mgrs = JSON.parse(localStorage.getItem(managersKey) || '{}');
      setTabManagers({ receipt: mgrs.receipt || [], review: mgrs.review || [], pay: mgrs.pay || [] });
    } catch { /* ignore */ }
  }, [managersKey]);

  /** 只有打开支付窗口时才读取银行账户，避免首屏同时水合两张表。 */
  const loadPaymentBanks = useCallback(() => {
    const bankOwner = getDataOwner();
    const applyBanks = (list: any[]) => {
      setBankAccounts((Array.isArray(list) ? list : []).filter((b: any) => b.status !== 'disabled' || !b.status));
    };
    applyBanks(readLocalBankAccounts(bankOwner));
    void loadBankAccountsAsync(bankOwner).then(applyBanks).catch(() => { /* 保留本地候选 */ });
  }, []);

  /** 客户与合作采购商数据仅在“新增收款”窗口打开时解析。 */
  const loadCustomerOptions = useCallback(() => {
    try {
      const owner = getDataOwner();
      const custs: any[] = JSON.parse(localStorage.getItem(`customers_${owner}`) || '[]');
      const bp: any[] = JSON.parse(localStorage.getItem(`bound_purchasers_${owner}`) || '[]');
      const ip: any[] = JSON.parse(localStorage.getItem(`independent_purchasers_${owner}`) || '[]');
      const opts: { id: string; name: string }[] = [];
      const seen = new Set<string>();
      custs.forEach((c: any) => { if (c.name && !seen.has(c.name)) { seen.add(c.name); opts.push({ id: c.id || '', name: c.name }); } });
      bp.forEach((p: any) => { if (p.purchaserName && !seen.has(p.purchaserName)) { seen.add(p.purchaserName); opts.push({ id: p.id || '', name: p.purchaserName }); } });
      ip.forEach((p: any) => { if (p.purchaserName && !seen.has(p.purchaserName)) { seen.add(p.purchaserName); opts.push({ id: p.id || '', name: p.purchaserName }); } });
      setCustomerOptions(opts);
    } catch { setCustomerOptions([]); }
  }, []);

  const load = useCallback((sourceRecords?: PaymentRequestRec[]) => {
    const nextRecords = Array.isArray(sourceRecords)
      ? stripInlinePaymentQrcode(sourceRecords)
      : readRecordsForDisplay();
    if (nextRecords) {
      setRecords(nextRecords);
    } else {
      // localStorage 没有可用镜像时从 IndexedDB 补读；不能因为镜像为空就把页面清空。
      void loadDataset(storageKey).then((stored) => {
        if (!stored || peekGenericRecordSnapshot(storageKey)) return;
        try {
          const rows = JSON.parse(stored.json || '[]');
          if (Array.isArray(rows)) setRecords(stripInlinePaymentQrcode(rows as PaymentRequestRec[]));
        } catch { /* 保留当前页面状态 */ }
      }).catch(() => { /* 等待服务端同步或手动重试 */ });
    }
  }, [storageKey, readRecordsForDisplay]);
  const hydrateFromServer = useCallback(async (force = false, showLoading = force) => {
    if (showLoading) setRecordsLoading(true);
    setSyncError('');
    try {
      let snapshot = await hydrateGenericRecord(storageKey, force);
      const ownerOfKey = storageKey.replace(/^payment_requests_/, '');
      // 兼容旧版本：撤销已支付货款后曾被改回待支付的申请，自动收敛到“已撤销”，不再复活。
      // 显式恢复过的申请必须排除在外，否则恢复动作会被本次水合立即收回「已撤销」。
      const hasLegacyRevived = (Array.isArray(snapshot.list) ? snapshot.list : []).some((row: any) =>
        row && row.recordType !== 'receipt' && row.status === 'approved'
        && (!!row.lastRevokedAt || (Array.isArray(row.revocationHistory) && row.revocationHistory.length > 0))
        && !isRevocationSettled(row));
      if (hasLegacyRevived) {
        const migrated = await migrateLegacyRevivedPaymentRequests(ownerOfKey);
        if (migrated > 0) snapshot = await hydrateGenericRecord(storageKey, true);
      }
      // 直接使用服务端/记录同步层返回的完整快照，不经 localStorage 二次转手，避免配额满时白屏。
      load(Array.isArray(snapshot.list) ? snapshot.list as PaymentRequestRec[] : []);
    } catch (error: any) {
      load(); // 同步失败时仍然展示本机已有记录，但不能把空缓存当“暂无数据”
      setSyncError(error?.message || '收/付申请同步失败，请检查网络后重试');
    } finally {
      if (showLoading) setRecordsLoading(false);
    }
  }, [storageKey, load]);

  /** 按需读取单条完整付款申请，并把历史 Base64 收款码安全迁移到图片空间。 */
  const hydrateFullPaymentQrcode = useCallback((recordKey: string, recordName = ''): Promise<PaymentRequestRec | null> => {
    const key = String(recordKey || '');
    if (!key) return Promise.resolve(null);
    const existing = qrcodeHydrateInFlightRef.current.get(key);
    if (existing) return existing;
    const task = (async (): Promise<PaymentRequestRec | null> => {
      const full = await fetchGenericRecordItem(storageKey, key);
      if (!full || typeof full !== 'object') return null;
      const raw = typeof full.recvQrcode === 'string' ? full.recvQrcode : '';
      if (!/^data:image\//i.test(raw)) return full as PaymentRequestRec;
      try {
        const uploaded = await uploadPaymentQrcode({
          qrcode: raw,
          recordKey: key,
          recordName: recordName || full.recvAccountName || full.requestNo || key,
        });
        const migrated = await mutateGenericRecordsAtomic<{ migrated: boolean }>(storageKey, rows => {
          const idx = rows.findIndex((row: any) => String(row?.key || row?.id || '') === key);
          if (idx < 0) return { rows, changed: false, result: { migrated: false } };
          const nextRow = {
            ...rows[idx],
            recvQrcode: uploaded.url,
            recvQrcodeImageId: uploaded.imageId,
          } as any;
          delete nextRow._recvQrcodeOmitted;
          const next = rows.map((row: any, i: number) => i === idx ? nextRow : row);
          return { rows: next, changed: true, result: { migrated: true } };
        });
        if (migrated.ok && migrated.result?.migrated) {
          setRecords(current => current.map(row => row.key === key ? {
            ...row,
            recvQrcode: uploaded.url,
            recvQrcodeImageId: uploaded.imageId,
            _recvQrcodeOmitted: undefined,
          } : row));
          return { ...full, recvQrcode: uploaded.url, recvQrcodeImageId: uploaded.imageId, _recvQrcodeOmitted: undefined };
        }
      } catch { /* 迁移失败仍把原图返回当前详情，不改服务器记录 */ }
      return full as PaymentRequestRec;
    })().finally(() => {
      qrcodeHydrateInFlightRef.current.delete(key);
    });
    qrcodeHydrateInFlightRef.current.set(key, task);
    return task;
  }, [storageKey]);

  const closePayTarget = useCallback(() => {
    payDetailSeqRef.current += 1;
    setPayDetailLoading(false);
    setPayTarget(null);
    setPayBankKey('');
    setPayShot('');
  }, []);

  const openPayTarget = useCallback((record: PaymentRequestRec) => {
    const seq = ++payDetailSeqRef.current;
    setPayTarget(record);
    setPayBankKey('');
    setPayShot('');
    loadPaymentBanks();
    if (!record._recvQrcodeOmitted) {
      setPayDetailLoading(false);
      return;
    }
    setPayDetailLoading(true);
    void hydrateFullPaymentQrcode(record.key, record.recvAccountName)
      .then(full => {
        if (seq !== payDetailSeqRef.current) return;
        if (full) {
          setPayTarget(current => current && current.key === record.key ? { ...current, ...full } : current);
        } else {
          message.warning('历史收款码读取失败，请刷新页面后重试');
        }
      })
      .finally(() => {
        if (seq === payDetailSeqRef.current) setPayDetailLoading(false);
      });
  }, [hydrateFullPaymentQrcode, loadPaymentBanks]);

  useEffect(() => {
    // 缓存优先：有本地记录立即展示，后台做增量同步，不再用整表 loading 遮住已有数据。
    const cachedRows = readRecordsForDisplay();
    const hasCachedRows = Array.isArray(cachedRows) && cachedRows.length > 0;
    if (cachedRows) setRecords(stripInlinePaymentQrcode(cachedRows));
    else load();
    loadManagers();
    void hydrateFromServer(false, !hasCachedRows);
    const ownerOfKey = storageKey.replace(/^payment_requests_/, '');
    const onStorage = (e: StorageEvent) => {
      if (e.key === storageKey) load();
      else if (e.key === managersKey) loadManagers();
    };
    // 同标签页其他页面（如订单分期登记）写入收款确认单后即时刷新（本页被保活，不会重新挂载）
    const onLocalUpdate = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      if (detail.owner && detail.owner !== ownerOfKey) return;
      if (detail.key && detail.key !== storageKey) return;
      load();
    };
    // 远端同步只接受明确包含本页面数据键的事件，不能被全站其他数据集写入拖着重载。
    const onSyncKeys = (e: Event) => {
      const keys = (e as CustomEvent).detail?.keys;
      if (Array.isArray(keys) && keys.includes(storageKey)) load();
    };
    let lastResumeAt = Date.now();
    const onResume = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastResumeAt < 30000) return;
      lastResumeAt = now;
      void hydrateFromServer(false, false);
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('payment-requests-updated', onLocalUpdate);
    window.addEventListener('sync-keys-updated', onSyncKeys);
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('payment-requests-updated', onLocalUpdate);
      window.removeEventListener('sync-keys-updated', onSyncKeys);
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [load, loadManagers, readRecordsForDisplay, hydrateFromServer, storageKey, managersKey]);

  // 保活页面需要主动做低频增量回源；sync-data-updated 只能覆盖“别端刚写入”的场景。
  useEffect(() => {
    const timer = setInterval(() => { void hydrateFromServer(false); }, 60000);
    return () => clearInterval(timer);
  }, [hydrateFromServer]);

  // 低频兜底：极少数旧页面写入未派发事件时，15 秒比对一次本地原文；正常情况由精确事件驱动。
  const lastRawRef = useRef<string>('');
  useEffect(() => {
    try { lastRawRef.current = localStorage.getItem(storageKey) || ''; } catch { /* ignore */ }
    const timer = setInterval(() => {
      let raw = '';
      try { raw = localStorage.getItem(storageKey) || ''; } catch { return; }
      if (raw !== lastRawRef.current) {
        lastRawRef.current = raw;
        load();
      }
    }, 15000);
    return () => clearInterval(timer);
  }, [load, storageKey]);

  // 历史 Base64 收款码后台分批迁移到图片空间；每轮最多 3 条，不阻塞首屏和支付操作。
  useEffect(() => {
    const candidates = records
      .filter(row => row._recvQrcodeOmitted && !qrcodeMigrationAttemptedRef.current.has(row.key))
      .slice(0, 3);
    if (candidates.length === 0 || qrcodeMigrationRunningRef.current) return;
    const timer = window.setTimeout(() => {
      if (qrcodeMigrationRunningRef.current) return;
      qrcodeMigrationRunningRef.current = true;
      candidates.forEach(row => qrcodeMigrationAttemptedRef.current.add(row.key));
      void (async () => {
        for (const row of candidates) {
          await hydrateFullPaymentQrcode(row.key, row.recvAccountName || row.requestNo);
        }
      })().finally(() => {
        qrcodeMigrationRunningRef.current = false;
        setQrcodeMigrationTick(tick => tick + 1);
      });
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [records, hydrateFullPaymentQrcode, qrcodeMigrationTick]);

  // ========== 通知点击深链：打开详情弹窗并可直接处理 ==========
  const openProcessRef = useRef<string | null>(null);
  const tryOpenProcess = useCallback(() => {
    const k = openProcessRef.current;
    if (!k) return;
    const rec = records.find(r => r.key === k);
    if (!rec) return;
    openProcessRef.current = null;
    if ((rec as any).recordType === 'receipt' && rec.status === 'pending_confirm') {
      setActiveTab('receipt');
      loadPaymentBanks();
      setConfirmReceiptBankKey('');
      setConfirmReceiptVoucher('');
      setConfirmReceiptTarget(rec);
    } else if (rec.status === 'pending_review') {
      setActiveTab('review');
      setApproveDebit('');
      setApproveCredit('银行存款');
      setApproveTarget(rec);
    } else if (rec.status === 'approved') {
      setActiveTab('pay');
      openPayTarget(rec);
    } else if (rec.status === 'revoked') {
      setActiveTab('revoked');
    } else {
      setActiveTab((rec as any).recordType === 'receipt' ? 'receipt' : 'pay');
    }
  }, [records, openPayTarget, loadPaymentBanks]);
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const k = params.get('payreq');
      if (k) openProcessRef.current = k;
    } catch { /* ignore */ }
    const onOpen = (e: any) => { openProcessRef.current = e?.detail?.key || null; };
    window.addEventListener('payreq-open-process', onOpen);
    return () => window.removeEventListener('payreq-open-process', onOpen);
  }, []);
  useEffect(() => { tryOpenProcess(); }, [tryOpenProcess]);

  const save = (list: PaymentRequestRec[]) => {
    setRecords(list);
    safeSetItem(storageKey, JSON.stringify(list));
    try {
      window.dispatchEvent(new CustomEvent('payment-requests-updated', {
        detail: { owner: getDataOwner(), key: storageKey },
      }));
    } catch { /* ignore */ }
  };

  // ========== 负责人权限 ==========
  const isTabManager = useCallback((tab: 'receipt' | 'review' | 'pay'): boolean => {
    if (isAdmin) return true; // 管理员始终可操作
    const raw = tabManagers[tab] || [];
    if (raw.length === 0) return true; // 未设置负责人时，所有人都可操作
    // 名单里可能残留已删除/不属于本企业的账号：这类条目不算「已设置负责人」，
    // 否则名单非空却没人匹配，所有子账号都会被挡在空态提示上（看不到待处理记录）
    let mgrs = raw;
    try {
      const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      if (users.length > 0) {
        const owner = getDataOwner();
        const members = new Set<string>([owner]);
        users.forEach((u: any) => {
          if (u && u.username && accountRootOf(users, String(u.username)) === owner) members.add(String(u.username));
        });
        mgrs = raw.filter(un => members.has(String(un)));
      }
    } catch { /* 读不到账号表时按原名单判定 */ }
    if (mgrs.length === 0) return true;
    return mgrs.includes(username);
  }, [tabManagers, username, isAdmin]);

  const saveManagers = useCallback((tab: string, users: string[]) => {
    const updated = { ...tabManagers, [tab]: users };
    setTabManagers(updated);
    safeSetItem(managersKey, JSON.stringify(updated));
    message.success('负责人已保存');
  }, [tabManagers, managersKey]);

  // 获取本租户用户列表（主账号 + 子账号，过滤掉其他租户）
  const allUserOptions = useMemo(() => {
    try {
      const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const owner = getDataOwner();
      // 解析每个子账号的最终主账号（支持多级子账号链路）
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

  // ========== 提交申请 ==========
  const handleApplySave = async () => {
    if (formAmount === null || !(formAmount > 0)) { message.warning('请输入大于0的申请金额'); return; }
    if (!formMainCat || !formSubCat) { message.warning('请选择支出主分类与子分类'); return; }
    if (!formDesc.trim()) { message.warning('请输入付款说明'); return; }
    if (!formRecvName.trim()) { message.warning('请输入收款账户名称'); return; }
    if (formRecvType === 'bank' && !formRecvAccount.trim()) { message.warning('请输入收款银行账户'); return; }
    if (formRecvType === 'qrcode' && !formRecvQrcode) { message.warning('请上传收款码图片'); return; }
    const recordKey = `payreq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let recvQrcode = '';
    let recvQrcodeImageId = '';
    if (formRecvType === 'qrcode' && formRecvQrcode) {
      try {
        const uploaded = await uploadPaymentQrcode({
          qrcode: formRecvQrcode,
          recordKey,
          recordName: `${formRecvName.trim()}付款申请`,
        });
        recvQrcode = uploaded.url;
        recvQrcodeImageId = uploaded.imageId;
      } catch (err: any) {
        message.error(`收款码上传图片空间失败：${String(err?.message || '请检查网络后重试')}`);
        return;
      }
    }
    const rec: PaymentRequestRec = {
      key: recordKey,
      requestNo: generatePaymentRequestNo(records),
      amount: Number(formAmount),
      category: `${formMainCat}-${formSubCat}`,
      description: formDesc.trim(),
      recvType: formRecvType,
      debitSubject: formDebit || '应付账款',
      creditSubject: formCredit || '银行存款',
      recvAccountName: formRecvName.trim(),
      recvBankName: formRecvType === 'bank' ? formRecvBank.trim() : undefined,
      recvBranchName: formRecvType === 'bank' ? formRecvBranch.trim() : undefined,
      recvBankAccount: formRecvType === 'bank' ? formRecvAccount.trim() : undefined,
      recvQrcode: formRecvType === 'qrcode' ? recvQrcode : undefined,
      recvQrcodeImageId: formRecvType === 'qrcode' ? recvQrcodeImageId : undefined,
      source: 'manual',
      status: 'pending_review',
      applicant: username,
      applicantName: getDisplayName(),
      applyDate: dayjs().format('YYYY-MM-DD'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    save([rec, ...records]);
    setApplyVisible(false);
    resetApplyForm();
    message.success('付款申请已提交，等待财务审核');
  };
  const resetApplyForm = () => {
    setFormAmount(null); setFormMainCat(''); setFormSubCat(''); setFormDesc('');
    setFormRecvType('bank'); setFormRecvName(''); setFormRecvBank(''); setFormRecvBranch(''); setFormRecvAccount(''); setFormRecvQrcode('');
    setFormDebit('应付账款'); setFormCredit('银行存款');
  };

  // ========== 审核 ==========
  const handleApproveConfirm = () => {
    if (!approveTarget) return;
    save(records.map(r => r.key === approveTarget.key ? {
      ...r, status: 'approved' as const, reviewer: getDisplayName(), reviewedAt: new Date().toLocaleString('zh-CN'), updatedAt: new Date().toISOString(),
      debitSubject: approveDebit || r.debitSubject || '', creditSubject: approveCredit || '银行存款',
    } : r));
    setApproveTarget(null);
    message.success('审核通过，已转入待支付');
  };
  const handleRejectConfirm = () => {
    if (!rejectTarget) return;
    if (!rejectReason.trim()) { message.warning('请输入拒绝原因'); return; }
    save(records.map(r => r.key === rejectTarget.key ? {
      ...r, status: 'rejected' as const, rejectReason: rejectReason.trim(), reviewer: getDisplayName(), reviewedAt: new Date().toLocaleString('zh-CN'), updatedAt: new Date().toISOString(),
    } : r));
    setRejectTarget(null); setRejectReason('');
    message.success('已拒绝该付款申请');
  };

  // ========== 出纳支付 ==========
  const handlePayConfirm = async () => {
    if (!payTarget) return;
    if (!payBankKey) { message.warning('请选择付款账户'); return; }
    const bank = bankAccounts.find(b => b.key === payBankKey);
    if (!bank) { message.error('未找到付款银行账户'); return; }
    const owner = getDataOwner();
    const payerName = getDisplayName();
    const bookKey = `bk-pay-${payTarget.key}`;
    const autoEntrySourceKey = `payreq-${payTarget.key}`;
    // 撤销支付会把原记账凭证连同 revokedSupplierPaymentKey 一起标记作废；重新支付要解除这份作废痕迹，
    // 属撤销链路的反向动作（供应商货款流水无 sourceKey，受管辖的就是凭证这一侧）。
    // 权威判定在服务端 services/revokeGuard：/api/records/sync 与 PUT /api/sync/dataset 两个写入口
    // 都按会话身份拦成 403。下面这段只按本机镜像提前给出可读提示（仅作 UX，不是授权依据：
    // localStorage 可被改写，绕过它仍会被服务端拒绝），别把它当成唯一的闸门。
    if (!isAdmin) {
      try {
        const bkPrev: any[] = JSON.parse(localStorage.getItem(`daily_bookkeeping_${owner}`) || '[]');
        const prevBook = bkPrev.find((b: any) => b.key === bookKey);
        if (prevBook?.isVoided && (prevBook.revokedCustomerReceiptKey || prevBook.revokedSupplierPaymentKey)) {
          message.error('该笔付款曾被管理员撤销，请由管理员重新支付');
          return;
        }
      } catch { /* 读不到旧凭证时交由服务端守卫兜底 */ }
    }
    // 付款截图先落到图片空间，后续台账/申请/记账/供应商收件箱统一只保存图片地址。
    let paidShotUrl = '';
    if (payShot) {
      try {
        const uploaded = await uploadPaymentScreenshot({
          screenshot: payShot,
          recordKey: payTarget.key,
          recordName: `${payTarget.supplierName || payTarget.recvAccountName || payTarget.requestNo || '付款申请'}付款截图`,
          module: 'finance',
          moduleLabel: '收付申请',
          childKey: 'payment-requests',
          folder: '收付申请',
          tags: ['付款截图', '付款申请'],
        });
        paidShotUrl = uploaded.url;
      } catch (err: any) {
        message.error(`付款截图上传图片空间失败：${String(err?.message || '请检查网络后重试')}`);
        return;
      }
    }
    // 1. 银行出账：供应商来源走付货款原子写入（含已付货款台账+快照）；普通申请写出账流水
    if (payTarget.source === 'supplier' && payTarget.supplierName) {
      const res = await recordSupplierPayment({
        owner, supplierName: payTarget.supplierName, amountYuan: payTarget.amount,
        // 供应商凭证随单落台账：同名独立账号存在时只存名称会在服务端归不进目录主体
        supplierUsername: (payTarget as any).supplierUsername || '',
        supplierNo: (payTarget as any).supplierNo || '',
        // 必须带 key：同户名多账户时只传户名会被 paySummary 按 find-first 命中另一个账户
        bankAccount: bank.name, bankAccountKey: String(bank.key || ''),
        screenshot: paidShotUrl, operator: payerName,
        // 撤销支付时据此精确回退申请、银行流水、日常记账、会计分录和供应商待登记提醒
        paymentRequestKey: payTarget.key,
        paymentRequestNo: payTarget.requestNo,
        dailyBookKey: !isAccountingMode(owner) ? bookKey : '',
        autoEntrySourceKey,
        receiptInboxPaymentKey: payTarget.key,
        debitSubject: (payTarget as any).debitSubject || '应付账款',
        creditSubject: (payTarget as any).creditSubject || '银行存款',
      });
      if (!res.ok) { message.error(res.msg || '付款写入失败'); return; }
    } else {
      const bankOk = await pushBankTransaction(
        owner,
        bank.name || bank.shortName || '',
        'out',
        payTarget.amount,
        `付款申请 — ${payTarget.requestNo} ${payTarget.description}`,
        payerName,
        new Date().toLocaleString('zh-CN'),
        String(bank.key || ''),
        `payment-request:${payTarget.key}`,
      );
      if (!bankOk) {
        message.error('银行流水写入未确认，本次付款未完成');
        return;
      }
    }
    // 2. 日常记账（支出，幂等键 bk-pay-）——仅简易账薄开启时登记；会计账薄模式走会计分录联动
    if (!isAccountingMode(owner)) {
      try {
        const bkKey = `daily_bookkeeping_${owner}`;
        const books: any[] = JSON.parse(localStorage.getItem(bkKey) || '[]');
        const existedIdx = books.findIndex(b => b.key === bookKey);
        if (existedIdx >= 0 && books[existedIdx]?.isVoided) {
          // 撤销支付后恢复待支付并重新支付：复用原凭证并清除作废标记，避免新付款没有日常记账
          books[existedIdx] = {
            ...books[existedIdx],
            isVoided: false,
            voidedAt: '',
            voidedBy: '',
            voidReason: '',
            revokedSupplierPaymentKey: '',
            updatedAt: new Date().toISOString(),
          };
          safeSetItem(bkKey, JSON.stringify(books));
        } else if (existedIdx < 0) {
          const today = new Date().toISOString().slice(0, 10);
          const prefix = `PZ-${today.replace(/-/g, '')}`;
          const seqs = books.map(b => String(b.voucherNo || '')).filter(v => v.startsWith(prefix)).map(v => parseInt(v.slice(-3), 10) || 0);
          const rec: any = {
            key: bookKey,
            voucherNo: `${prefix}-${String((seqs.length ? Math.max(...seqs) : 0) + 1).padStart(3, '0')}`,
            bookDate: today,
            bookType: '支出',
            category: payTarget.category,
            amount: Math.abs(Number(payTarget.amount)) || 0,
            counterparty: payTarget.supplierName || payTarget.recvAccountName || '',
            remark: `付款申请-${payTarget.requestNo}（支付）`,
            person: payerName,
            payAccount: bank.name || '',
            payAccountKey: String(bank.key || ''),
            bankTxnSourceKey: `payment-request:${payTarget.key}`,
            recvAccount: '',
            recvBank: '',
            payBank: bank.bankName || '',
            image: paidShotUrl,
            isPersonalAdvance: false,
            isReturn: false,
            advanceRecvAccount: '',
            linkedReimbursementKey: '',
            linkedPaymentRequestKey: payTarget.key,
            createdAt: new Date().toISOString(),
          };
          safeSetItem(bkKey, JSON.stringify([rec, ...books]));
        }
      } catch (err) { console.error('付款申请记账写入失败', err); }
    }
    // 3. 更新申请状态
    const paidAtText = new Date().toLocaleString('zh-CN');
    save(records.map(r => r.key === payTarget.key ? {
      ...r, status: 'paid' as const, payer: payerName, paidAt: paidAtText,
      // 只有真正拿到图片空间地址才写该字段：写 undefined 会在 JSON 序列化后变成「字段缺失」，
      // 与「用户未上传凭证」无法区分，不能跨租户投递一个语义不明的凭证引用。
      ...(paidShotUrl ? { payScreenshot: paidShotUrl } : {}),
      payAccount: bank.name, linkedBookKey: bookKey, updatedAt: new Date().toISOString(),
    } : r));
    // 3.1 供应商货款：支付成功即投递到供应商「客户基础信息-客户列表-新增收款」待登记收件箱
    //     （跨租户键，行内含付款时间/金额/支付截图，供应商可快速填充金额或删除）
    if (payTarget.source === 'supplier' && payTarget.supplierName) {
      const pushTarget = payTarget;
      // 用户选了截图但图片空间未给出可用地址：不投递待登记行（fail-closed），
      // 避免向跨租户同步键里写一个空/不可控的凭证引用。
      if (payShot && !paidShotUrl) {
        message.warning('付款截图未取得图片空间地址，本次未向供应商投递待登记提醒');
      } else void (async () => {
        await pushPaidToSupplier({
          purchaserOwner: owner,
          supplierName: pushTarget.supplierName || '',
          supplierUsername: pushTarget.supplierUsername,
          paymentKey: pushTarget.key,
          requestNo: pushTarget.requestNo,
          amount: pushTarget.amount,
          paidAt: paidAtText,
          payAccount: bank.name,
          screenshot: paidShotUrl,
        });
      })().catch(() => { /* 待登记投递失败不影响本方付款/记账结果 */ });
    }
    closePayTarget();
    // 会计账薄版本：支付后自动生成借贷两条会计分录（摘要=付款说明；保证金退回默认借方=其他应付款）
    if (isAccountingMode(getDataOwner())) {
      const isDepositRefund = payTarget.category === '保证金退回' || !!payTarget.brandAppKey || !!payTarget.brandAuthKey;
      writeAutoEntries(getDataOwner(), {
        sourceKey: `payreq-${payTarget.key}`,
        debitSubject: (payTarget as any).debitSubject || (isDepositRefund ? '其他应付款' : '应付账款'),
        creditSubject: (payTarget as any).creditSubject || '银行存款',
        amount: payTarget.amount,
        summary: payTarget.description || `付款申请-${payTarget.requestNo}`,
        date: dayjs().format('YYYY-MM-DD'),
        bookkeeper: getDisplayName(),
        auditor: payTarget.reviewer || getDisplayName(),
        cashier: getDisplayName(),
      });
    }
    const ledgerLabel = isAccountingMode(owner) ? '会计分录' : '日常记账';
    const linkedLabel = payTarget.source === 'broadband'
      ? `，宽带账号 ${payTarget.broadbandAccount || '—'} 的充值明细已更新`
      : payTarget.source === 'supplier' ? '与供应商已付货款明细' : '';
    message.success(`已支付 ¥${Number(payTarget.amount).toFixed(2)}，已写入${ledgerLabel}与银行账户明细${linkedLabel}`);

    // 品牌保证金退回联动：付款申请支付成功后更新退回申请状态
    if (payTarget.brandRefundReqKey) {
      try {
        const K = baKeys(owner);
        const brandApps: BrandApplication[] = safeJson<BrandApplication[]>(K.apps, []);
        const reqs: BrandRefundReq[] = safeJson<BrandRefundReq[]>(refundReqKey(owner), []);
        const reqIdx = reqs.findIndex((q: BrandRefundReq) => q.key === payTarget.brandRefundReqKey);
        if (reqIdx >= 0) {
          const todayStr = dayjs().format('YYYY-MM-DD');
          const updatedReq: BrandRefundReq = {
            ...reqs[reqIdx],
            status: '已退回',
            refundShot: paidShotUrl,
            refundAt: todayStr,
            payBankName: bank.name || '',
            agentRecv: reqs[reqIdx].agentBank || '',
          };
          reqs[reqIdx] = updatedReq;
          writeJson(refundReqKey(owner), reqs);
          // 同步更新品牌申请单 depositState
          const appIdx = brandApps.findIndex((a: BrandApplication) => a.key === payTarget.brandAppKey);
          if (appIdx >= 0) {
            const updatedApp: BrandApplication = {
              ...brandApps[appIdx],
              depositState: '已退回',
              depositPaymentKey: payTarget.key,
              refundShot: paidShotUrl,
              refundAt: todayStr,
              refundPayBankName: bank.name || '',
            };
            brandApps[appIdx] = updatedApp;
            safeSetItem(K.apps, JSON.stringify(brandApps));
            const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
            const ownerUser = users.find((x: any) => x.username === owner);
            publishAppMirror(updatedApp, ownerUser?.companyName || '', owner);
          }
        }
      } catch { /* ignore brand refund linking errors */ }
    } else if (payTarget.brandAppKey) {
      // 品牌方主动退保（无 BrandRefundReq，仅有 brandAppKey）：付款成功后更新申请单并创建退回记录供代理商确认
      try {
        const K = baKeys(owner);
        const brandApps: BrandApplication[] = safeJson<BrandApplication[]>(K.apps, []);
        const appIdx = brandApps.findIndex((a: BrandApplication) => a.key === payTarget.brandAppKey);
        if (appIdx >= 0) {
          const app = brandApps[appIdx];
          const todayStr = dayjs().format('YYYY-MM-DD');
          const updatedApp: BrandApplication = {
            ...app,
            depositState: '已退回',
            depositPaymentKey: payTarget.key,
            refundShot: paidShotUrl,
            refundAt: todayStr,
            refundPayBankName: bank.name || '',
          };
          brandApps[appIdx] = updatedApp;
          safeSetItem(K.apps, JSON.stringify(brandApps));
          const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          const ownerUser = users.find((x: any) => x.username === owner);
          publishAppMirror(updatedApp, ownerUser?.companyName || '', owner);
          // 创建 BrandRefundReq 记录，供代理商侧显示"已退待确认"并确认到账
          if (app.agentUsername) {
            const reqs = safeJson<BrandRefundReq[]>(refundReqKey(owner), []);
            // 幂等：同一 appKey 只创建一条
            if (!reqs.some(r => r.appKey === app.key)) {
              const newReq: BrandRefundReq = {
                key: `BR-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                appKey: app.key,
                brandOwner: owner,
                agentUsername: app.agentUsername,
                companyName: app.companyName || '',
                amount: String(app.deposit || ''),
                requestedAt: todayStr,
                status: '已退回',
                refundShot: paidShotUrl,
                refundAt: todayStr,
                payBankName: bank.name || '',
                agentRecv: app.refundAgentRecv || payTarget.recvAccountName || '',
                brandCompany: ownerUser?.companyName || '',
              };
              writeJson(refundReqKey(owner), [...reqs, newReq]);
            }
          }
        }
      } catch { /* ignore brand-initiated refund linking errors */ }
    }

    // 保证金退回 → 核销其他应付款台账（简易账薄模式下收款时写入的那条）
    if (payTarget.brandAppKey || payTarget.brandRefundReqKey || payTarget.category === '保证金退回') {
      try {
        const opKey = `other_payables_${owner}`;
        const opList: any[] = JSON.parse(localStorage.getItem(opKey) || '[]');
        // 优先按品牌申请单的 depositReceiptKey 匹配收款记录键，回退按对方+金额匹配
        const targetAppKey = payTarget.brandAppKey;
        let matchedIdx = -1;
        if (targetAppKey) {
          const brandApps: BrandApplication[] = safeJson<BrandApplication[]>(baKeys(owner).apps, []);
          const app = brandApps.find((a: BrandApplication) => a.key === targetAppKey);
          if (app?.depositReceiptKey) {
            matchedIdx = opList.findIndex((p: any) => p.key === `deposit-recv-${app.depositReceiptKey}`);
          }
        }
        if (matchedIdx < 0 && payTarget.brandAuthKey) {
          // 授权品牌登记单（我方收流程）：按登记单上的收款确认单键精确匹配其他应付款台账
          const authRecs: any[] = safeJson<any[]>(baKeys(owner).records, []);
          const arec = authRecs.find((x: any) => x.key === payTarget.brandAuthKey);
          if (arec?.depositReceiptKey) matchedIdx = opList.findIndex((p: any) => p.key === `deposit-recv-${arec.depositReceiptKey}`);
        }
        if (matchedIdx < 0) {
          // 回退匹配加往来方约束：退款收款方须与收款时登记的对方一致，避免同金额多品牌误核销
          const refundCounterparty = String(payTarget.recvAccountName || payTarget.payerName || '').trim();
          matchedIdx = opList.findIndex((p: any) =>
            p.category === '押金/保证金收取' &&
            (!refundCounterparty || String(p.counterparty || '').trim() === refundCounterparty) &&
            Math.abs((Number(p.amount) || 0) - (Number(payTarget.amount) || 0)) < 0.01 &&
            (Number(p.paidAmount) || 0) < (Number(p.amount) || 0)
          );
        }
        if (matchedIdx >= 0) {
          const rec = opList[matchedIdx];
          const paid = (Number(rec.paidAmount) || 0) + (Number(payTarget.amount) || 0);
          opList[matchedIdx] = {
            ...rec,
            paidAmount: Math.min(paid, Number(rec.amount) || 0),
            paidDate: dayjs().format('YYYY-MM-DD'),
            payImage: paidShotUrl || rec.payImage || '',
          };
          safeSetItem(opKey, JSON.stringify(opList));
        } else if (!isAccountingMode(owner)) {
          // 简易账薄模式下未匹配到待核销应付款：显式提示手动处理，避免静默漏核销
          message.warning('未匹配到待核销的其他应付款记录，如需核销请到 简易账薄→其他应付款 手动付款');
        }
      } catch { /* ignore payables update errors */ }
    }

    // 授权品牌登记联动：退款支付成功后将授权品牌页保证金状态置为已退回
    if (payTarget.brandAuthKey) {
      try {
        const K = baKeys(owner);
        const authRecs: any[] = safeJson<any[]>(K.records, []);
        const aIdx = authRecs.findIndex((x: any) => x.key === payTarget.brandAuthKey);
        if (aIdx >= 0) {
          authRecs[aIdx] = { ...authRecs[aIdx], depositStatus: 'returned', depositPaymentKey: payTarget.key };
          writeJson(K.records, authRecs);
        }
      } catch { /* ignore auth record update errors */ }
    }
  };

  // ========== 付款申请撤销 / 恢复 ==========
  const handleRevokePendingPayment = async () => {
    if (!revokePendingTarget || revokePendingSubmitting) return;
    const reason = revokePendingReason.trim();
    if (!reason) { message.warning('请填写撤销原因'); return; }
    const owner = getDataOwner();
    setRevokePendingSubmitting(true);
    try {
      const result = await revokePendingPaymentRequest({
        owner,
        requestKey: revokePendingTarget.key,
        reason,
        operator: getDisplayName(),
      });
      if (!result.ok) { message.error(result.msg || '撤销付款失败，请重试'); return; }
      message.success('付款申请已撤销并移入「已撤销」页签');
      setRevokePendingTarget(null);
      setRevokePendingReason('');
      await hydrateFromServer(false);
      try {
        window.dispatchEvent(new CustomEvent('payment-requests-updated', { detail: { owner, key: storageKey } }));
      } catch { /* ignore */ }
    } catch (err: any) {
      message.error(err?.message || '撤销付款失败，请重试');
    } finally {
      setRevokePendingSubmitting(false);
    }
  };

  const handleRestoreRevokedPayment = (record: PaymentRequestRec) => {
    Modal.confirm({
      title: '恢复为待支付',
      icon: <RollbackOutlined style={{ color: PRIMARY }} />,
      content: `确定将付款申请「${record.requestNo}」恢复为待支付吗？恢复后原撤销记录仍会保留在审计历史中，可重新执行支付。`,
      okText: '恢复为待支付',
      cancelText: '取消',
      onOk: async () => {
        const owner = getDataOwner();
        const result = await restoreRevokedPaymentRequest({
          owner,
          requestKey: record.key,
          operator: getDisplayName(),
          reason: '管理员手动恢复为待支付',
        });
        if (!result.ok) {
          message.error(result.msg || '恢复失败，请重试');
          return;
        }
        message.success('已恢复为待支付');
        await hydrateFromServer(false);
        try {
          window.dispatchEvent(new CustomEvent('payment-requests-updated', { detail: { owner, key: storageKey } }));
        } catch { /* ignore */ }
      },
    });
  };

  // ========== 收款确认 ==========
  const handleAddReceipt = () => {
    if (!(receiptFormAmount && receiptFormAmount > 0)) { message.warning('请输入大于0的收款金额'); return; }
    if (!receiptFormCustomerName.trim()) { message.warning('请选择或输入客户名称'); return; }
    const rec: PaymentRequestRec = {
      key: `recvreq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      requestNo: `SK${dayjs().format('YYYYMMDD')}${String(records.filter(r => r.requestNo?.startsWith('SK')).length + 1).padStart(3, '0')}`,
      amount: Number(receiptFormAmount),
      category: '收款',
      description: receiptFormDesc.trim() || '收款确认',
      recvType: 'bank',
      recvAccountName: receiptFormCustomerName.trim(),
      source: 'manual',
      status: 'pending_confirm',
      recordType: 'receipt',
      payerName: receiptFormCustomerName.trim(),
      recvBankKey: receiptFormBankKey || undefined,
      debitSubject: receiptFormDebit || '银行存款',
      creditSubject: receiptFormCredit || '其他应收款',
      customerId: customerOptions.find(c => c.name === receiptFormCustomerName.trim())?.id || '',
      applicant: username,
      applicantName: getDisplayName(),
      applyDate: dayjs().format('YYYY-MM-DD'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    save([rec, ...records]);
    setReceiptModalVisible(false);
    setReceiptFormAmount(null); setReceiptFormPayer(''); setReceiptFormDesc('');
    setReceiptFormCustomerName(''); setReceiptFormCustomerId(''); setReceiptFormBankKey('');
    message.success('收款记录已添加，等待确认到账');
  };

  const handleConfirmReceipt = async (r: PaymentRequestRec) => {
    const owner = getDataOwner();
    const bankKey = r.recvBankKey || confirmReceiptBankKey;
    if (!bankKey) { message.warning('请选择收款银行账户'); return; }
    if (!r.payerName?.trim()) { message.warning('客户名称缺失，无法确认收款'); return; }
    const now = new Date();
    const nowStr = now.toISOString();
    const today = dayjs().format('YYYY-MM-DD');
    const nowTime = `${today} ${now.toTimeString().slice(0, 8)}`;
    const customerName = r.payerName.trim();
    // 撤销收款时据此精确回退银行流水、日常记账、会计分录和收款确认单
    const receiptLedgerKey = `RC-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const bankTxnSourceKey = `receipt-confirm:${r.key}`;
    const autoEntrySourceKey = `receipt-confirm-${r.key}`;
    const bookKey = `bk-receipt-${r.key}`;

    // 撤销收款后的重新确认会解除管理员留下的作废凭证，属撤销链路的反向动作，仅主账号管理员可执行
    // （服务端 revoke 守卫同样会拦，这里只是提前给出可读提示，避免写完银行流水才被拒）
    if (!isAdmin) {
      try {
        const bkPrev: any[] = JSON.parse(localStorage.getItem(`daily_bookkeeping_${owner}`) || '[]');
        const prevBook = bkPrev.find((b: any) => b.key === bookKey);
        if (prevBook?.isVoided && (prevBook.revokedCustomerReceiptKey || prevBook.revokedSupplierPaymentKey)) {
          message.error('该笔收款曾被管理员撤销，请由管理员重新确认到账');
          return;
        }
      } catch { /* 读不到旧凭证时交由服务端守卫兜底 */ }
    }

    // 收款凭证先落图片空间，收款台账只保存图片地址（失败则不确认到账，避免回退写 Base64）。
    let receiptVoucherUrl = '';
    if (confirmReceiptVoucher) {
      try {
        const uploaded = await uploadPaymentScreenshot({
          screenshot: confirmReceiptVoucher,
          recordKey: r.key,
          recordName: `${customerName}收款凭证`,
          module: 'finance',
          moduleLabel: '收付申请',
          childKey: 'customer-receipts',
          folder: '收付申请',
          tags: ['收款凭证'],
        });
        receiptVoucherUrl = uploaded.url;
      } catch (err: any) {
        message.error(`收款凭证上传图片空间失败：${String(err?.message || '请检查网络后重试')}`);
        return;
      }
    }

    // 品牌授权登记联动（授权品牌页）：区分我方收收取流程（分销商店铺+我方收）与公司内部店铺代付收回流程
    let authRec: any = null;
    if (r.brandAuthKey) {
      try { authRec = safeJson<any[]>(baKeys(owner).records, []).find((x: any) => x.key === r.brandAuthKey) || null; } catch { /* ignore */ }
    }
    const isRecvAuth = !!authRec && authRec.shopType === '分销商店铺' && authRec.depositTo === '我方收';

    // 1. 先确认银行到账；失败时不写客户台账、不更新申请状态。
    const selectedReceiptBank = bankAccounts.find((b: any) => b.key === bankKey);
    const receiptBankOk = await pushBankTransaction(
      owner,
      selectedReceiptBank?.name || selectedReceiptBank?.shortName || '',
      'in',
      r.amount,
      `客户收款确认 — ${customerName}（${r.requestNo}）`,
      getDisplayName(),
      nowTime,
      bankKey,
      bankTxnSourceKey,
    );
    if (!receiptBankOk) {
      message.error('银行明细写入未确认，本次到账未确认');
      return;
    }

    // 2. 写入客户收款明细台账（customerReceipts_）
    try {
      const crKey = `customerReceipts_${owner}`;
      const crList: any[] = JSON.parse(localStorage.getItem(crKey) || '[]');
      const dayPrefix = `SK-${dayjs().format('YYYYMMDD')}-`;
      let seq = crList.filter((rr: any) => String(rr.receiptNo || '').startsWith(dayPrefix)).length + 1;
      let receiptNo = `${dayPrefix}${String(seq).padStart(3, '0')}`;
      while (crList.some((rr: any) => rr.receiptNo === receiptNo)) { seq += 1; receiptNo = `${dayPrefix}${String(seq).padStart(3, '0')}`; }
      const bankAcc = bankAccounts.find((b: any) => b.key === bankKey);
      // 第一阶段凭证铺垫：收款台账行落客户账号+公司编号（改名稳定，第二阶段 join 换轨以凭证为准）
      const crCred = resolveCompanyCred(customerName);
      crList.push({
        key: receiptLedgerKey,
        receiptNo,
        customerId: r.customerId || '',
        customerName,
        customerUsername: crCred?.username || '',
        customerNo: crCred?.companyNo || '',
        amount: r.amount,
        account: bankAcc?.name || '',
        voucher: receiptVoucherUrl,
        date: nowTime,
        source: '收/付申请确认',
        paymentRequestKey: r.key,
        bankTxnSourceKey,
        dailyBookKey: isAccountingMode(owner) ? '' : bookKey,
        autoEntrySourceKey,
        createdAt: nowStr,
      });
      safeSetItem(crKey, JSON.stringify(crList));
      // 同文档广播：保活的客户列表页据此重载收款台账（否则已收货款明细弹窗空白，需刷新浏览器）
      try { window.dispatchEvent(new CustomEvent('customer-receipts-updated', { detail: { owner, key: crKey } })); } catch { /* ignore */ }
    } catch { /* ignore */ }

    // 3. 客户已收货款快照增量
    incrementCustomerReceived(owner, customerName, r.amount);

    // 4a. 会计账薄模式：生成2条会计分录（品牌保证金：借银行存款 贷其他应付款；普通收款：借银行存款 贷应收账款）
    if (isAccountingMode(owner)) {
      writeAutoEntries(owner, {
        sourceKey: autoEntrySourceKey,
        debitSubject: r.debitSubject || '银行存款',
        creditSubject: r.creditSubject || ((r.brandAppKey || isRecvAuth) ? '其他应付款' : '其他应收款'),
        amount: r.amount,
        summary: (r.brandAppKey || r.brandAuthKey)
          ? `收到${customerName}品牌保证金（收款编号 ${r.requestNo}）`
          : r.orderId
            ? `订单 ${r.orderId} 分段付款收款（收款编号 ${r.requestNo}）`
            : `收到${customerName}货款（收款编号 ${r.requestNo}）`,
        date: today,
        bookkeeper: r.applicantName || getDisplayName(),
        auditor: r.applicantName || getDisplayName(),
        cashier: getDisplayName(),
      });
    }

    // 4b. 简易账薄模式：在日常记账中新增收入记录（品牌保证金分类=其他应付款，幂等键 bk-receipt-）
    if (!isAccountingMode(owner)) {
      try {
        const bkKey = `daily_bookkeeping_${owner}`;
        const bkList: any[] = JSON.parse(localStorage.getItem(bkKey) || '[]');
        const existedIdx = bkList.findIndex((b: any) => b.key === bookKey);
        if (existedIdx >= 0 && bkList[existedIdx]?.isVoided) {
          // 撤销收款后重新确认：复用原凭证并解除作废标记，避免重复凭证/账目缺失；
          // 作废审计不丢弃，转存进 voidHistory 并记录恢复人，保留撤销痕迹可追溯
          const prevBook = bkList[existedIdx];
          const voidHistory: any[] = Array.isArray(prevBook.voidHistory) ? prevBook.voidHistory : [];
          if (prevBook.voidedAt || prevBook.voidedBy || prevBook.voidReason) {
            voidHistory.push({
              voidedAt: prevBook.voidedAt || '',
              voidedBy: prevBook.voidedBy || '',
              voidReason: prevBook.voidReason || '',
              revokedCustomerReceiptKey: prevBook.revokedCustomerReceiptKey || '',
              revokedSupplierPaymentKey: prevBook.revokedSupplierPaymentKey || '',
              revivedAt: nowStr,
              revivedBy: getDisplayName(),
            });
          }
          bkList[existedIdx] = {
            ...prevBook,
            isVoided: false,
            voidedAt: '',
            voidedBy: '',
            voidReason: '',
            revokedCustomerReceiptKey: '',
            revokedSupplierPaymentKey: '',
            voidHistory,
            revivedAt: nowStr,
            revivedBy: getDisplayName(),
            updatedAt: nowStr,
          };
          safeSetItem(bkKey, JSON.stringify(bkList));
        } else if (existedIdx < 0) {
          const prefix = `PZ-${today.replace(/-/g, '')}`;
          const seqs = bkList.map((b: any) => String(b.voucherNo || '')).filter((v: string) => v.startsWith(prefix)).map((v: string) => parseInt(v.slice(-3), 10) || 0);
          const bkRec = {
            key: bookKey,
            voucherNo: `${prefix}-${String((seqs.length ? Math.max(...seqs) : 0) + 1).padStart(3, '0')}`,
            bookDate: today,
            bookType: '收入' as const,
            category: (r.brandAppKey || isRecvAuth) ? '其他应付款' : (r.brandAuthKey ? '其他应收款' : '主营业务收入-销售收入'),
            amount: r.amount,
            counterparty: customerName,
            remark: r.orderId ? `收款确认 — 订单 ${r.orderId} 分段付款收款（${r.requestNo}）` : `收款确认 — ${customerName}（${r.requestNo}）`,
            person: r.applicantName || getDisplayName(),
            recvAccount: bankAccounts.find((b: any) => b.key === bankKey)?.name || '',
            recvAccountKey: bankKey,
            bankTxnSourceKey,
            recvBank: bankAccounts.find((b: any) => b.key === bankKey)?.bankName || '',
            payAccount: '',
            payBank: '',
            image: '',
            isPersonalAdvance: false,
            isReturn: false,
            advanceRecvAccount: '',
            linkedReimbursementKey: '',
            department: '',
            auditor: r.applicantName || getDisplayName(),
            cashier: getDisplayName(),
            linkedPaymentRequestKey: r.key,
            createdAt: nowStr,
          };
          safeSetItem(bkKey, JSON.stringify([bkRec, ...bkList]));
        }
      } catch { /* ignore */ }

      // 品牌保证金 → 同步写入其他应付款台账（待付状态，退回时核销）；授权品牌我方收流程同口径
      if (r.brandAppKey || isRecvAuth) {
        try {
          const opKey = `other_payables_${owner}`;
          const opList: any[] = JSON.parse(localStorage.getItem(opKey) || '[]');
          const payKey = `deposit-recv-${r.key}`;
          if (!opList.some((p: any) => p.key === payKey)) {
            const opRec = {
              key: payKey,
              payDate: today,
              counterparty: customerName,
              category: '押金/保证金收取',
              amount: Number(r.amount) || 0,
              dueDate: '',
              paidAmount: 0,
              paidDate: '',
              bankAccount: bankAccounts.find((b: any) => b.key === bankKey)?.name || '',
              remark: `品牌保证金 — ${customerName}（${r.requestNo}）`,
              createdAt: nowStr,
            };
            safeSetItem(opKey, JSON.stringify([opRec, ...opList]));
          }
        } catch { /* ignore */ }
      }
    }

    // 公司内部店铺代付收回收款：核销登记时写入的其他应收款台账（幂等）
    if (r.brandAuthKey && authRec && !isRecvAuth) {
      try {
        const orKey = `other_receivables_${owner}`;
        const orList: any[] = JSON.parse(localStorage.getItem(orKey) || '[]');
        const orIdx = orList.findIndex((x: any) => x.key === `deposit-pay-${authRec.key}`);
        if (orIdx >= 0 && (Number(orList[orIdx].receivedAmount) || 0) < (Number(orList[orIdx].amount) || 0)) {
          orList[orIdx] = { ...orList[orIdx], receivedAmount: Number(orList[orIdx].amount) || 0, receivedDate: today, bankAccount: bankAccounts.find((b: any) => b.key === bankKey)?.name || orList[orIdx].bankAccount || '' };
          safeSetItem(orKey, JSON.stringify(orList));
        }
      } catch { /* ignore */ }
    }

    // 品牌申请联动：收款确认后自动更新品牌申请单状态
    if (r.brandAppKey) {
      try {
        const K = baKeys(owner);
        const brandApps: BrandApplication[] = safeJson<BrandApplication[]>(K.apps, []);
        const appIdx = brandApps.findIndex((a: BrandApplication) => a.key === r.brandAppKey);
        if (appIdx >= 0) {
          const authFmt = safeJson<any>(authFmtKey(owner), null) || defaultAuthFmt(owner);
          const authNo = brandApps[appIdx].authNo || buildAuthNo(authFmt, owner, brandApps);
          const bankAcc = bankAccounts.find((b: any) => b.key === bankKey);
          const snapshot = [bankAcc?.name, bankAcc?.bankName, bankAcc?.branchName, bankAcc?.accountNo || bankAcc?.bankAccountNo].filter(Boolean).join(' / ');
          const updated: BrandApplication = {
            ...brandApps[appIdx],
            status: '已确认到账',
            authNo,
            confirmedAt: today,
            depositState: '已确认',
            confirmedDepositAmount: Number(r.amount) || 0,
            recvBankKey: bankKey,
            recvBankSnapshot: snapshot,
          };
          brandApps[appIdx] = updated;
          safeSetItem(K.apps, JSON.stringify(brandApps));
          const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          const ownerUser = users.find((x: any) => x.username === owner);
          publishAppMirror(updated, ownerUser?.companyName || '', owner);
        }
      } catch { /* ignore brand linking errors */ }
    }

    // 更新状态为已确认
    const confirmedBy = getDisplayName();
    // 生产完成判定：订单已完工（新单看 productionCompleted 标记，历史单反查生产订单 completed）
    const isProdDone = (o: any): boolean => {
      if (!o) return false;
      if (o.productionCompleted === true || o.productionCompleted === 'true') return true;
      try {
        const poList: any[] = JSON.parse(localStorage.getItem(`pageData_production_production-order_${owner}`) || '[]');
        return (Array.isArray(poList) ? poList : []).some((p: any) => p && p.status === 'completed' && String(p.orderId || p.salesOrderId || '') === String(o.id));
      } catch { return false; }
    };
    // 分段付款尾款收款确认：回写订单分期明细（待确认→已确认）并计入累计已收、推进订单状态
    if (r.orderId) {
      try {
        const omKey = `pageData_sales_order-manage_${owner}`;
        const omList: any[] = JSON.parse(localStorage.getItem(omKey) || '[]');
        const ord = Array.isArray(omList) ? omList.find((o: any) => o.id === r.orderId || o.key === r.orderId) : null;
        if (ord) {
          const recs0: any[] = Array.isArray(ord.payRecords) ? ord.payRecords : [];
          // 关联键优先；历史确认单可能缺 installRecordKey，按金额在该订单待确认记录中唯一匹配兜底
          let targetKey = r.installRecordKey && recs0.some((x: any) => x.key === r.installRecordKey) ? r.installRecordKey : '';
          if (!targetKey) {
            const cands = recs0.filter((x: any) => x.status === 'pending_confirm' && Math.abs((Number(x.amount) || 0) - (Number(r.amount) || 0)) < 0.01);
            if (cands.length === 1) targetKey = cands[0].key;
          }
          if (targetKey) {
            const recs = recs0.map((x: any) => (x.key === targetKey
              ? { ...x, status: 'confirmed', confirmedAt: nowStr, confirmedBy }
              : x));
            const paidNow = sumPayRecords(recs);
            const patch: any = { payRecords: recs, paidAmount: paidNow };
            const stNow = installmentStatusOf(ord, Number(ord.productAmount) || 0, paidNow);
            if (stNow && stNow !== ord.orderStatus && (ord.orderStatus === '待付款' || ord.orderStatus === '部分付款')) {
              patch.orderStatus = stNow;
              if (stNow === '已付款') patch.payTime = nowStr;
            }
            const logs: any[] = (() => { try { return JSON.parse(ord.orderLog || '[]'); } catch { return []; } })();
            logs.push({ time: nowStr, action: '收款确认', operator: confirmedBy, detail: `分段付款收款 ¥${Number(r.amount).toFixed(2)} 收款确认，累计已收 ¥${paidNow.toFixed(2)}${patch.orderStatus ? `，订单状态变更为${patch.orderStatus}` : ''}` });
            // 生产已完成且仍在「生产排期」：尾款收清后自动转「已审核」进入打单拣货（拣货准入仍需已付款，不放宽）
            if (stNow === '已付款' && String(ord.auditStatus || '') === '生产排期' && isProdDone(ord)) {
              patch.auditStatus = '已审核';
              logs.push({ time: nowStr, action: '生产完成自动审核', operator: confirmedBy, detail: '货款已结清，生产已完成，订单自动转入打单拣货待发货' });
            }
            const updatedOrd = { ...ord, ...patch, orderLog: JSON.stringify(logs) };
            const omJson = JSON.stringify(omList.map((o: any) => (o.id === ord.id ? updatedOrd : o)));
            safeSetItem(omKey, omJson);
            // IndexedDB 同步 + 立即上传：防止刷新或服务端拉取时用旧订单数据回灌覆盖
            saveDataset(omKey, omJson);
            void flushDatasetUploadAsync(omKey, omJson);
            // 同标签页通知订单管理页刷新内存快照（列表 + 已打开的订单详情）
            try { window.dispatchEvent(new CustomEvent('order-data-updated', { detail: { owner, key: omKey, orderId: ord.id } })); } catch { /* ignore */ }
            // 推送单回写：保持两端分期台账一致
            try {
              const pk = 'purchaser_pushed_orders';
              const pushed: any[] = JSON.parse(localStorage.getItem(pk) || '[]');
              const pJson = JSON.stringify(pushed.map((po: any) => po.id === ord.id ? { ...po, payRecords: recs, paidAmount: paidNow, ...(patch.orderStatus ? { orderStatus: patch.orderStatus } : {}), ...(patch.auditStatus ? { auditStatus: patch.auditStatus } : {}) } : po));
              safeSetItem(pk, pJson);
              saveDataset(pk, pJson);
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }
    // 银行转账推送单：确认到账后回写订单为已付款并提交财务审核（银行明细/会计分录已在上方写入）
    if (r.orderId && r.source === 'order-bank-transfer') {
      try {
        const omKey = `pageData_sales_order-manage_${owner}`;
        const omList: any[] = JSON.parse(localStorage.getItem(omKey) || '[]');
        const ord = Array.isArray(omList) ? omList.find((o: any) => o.id === r.orderId || o.key === r.orderId) : null;
        if (ord) {
          const logs: any[] = (() => { try { return JSON.parse(ord.orderLog || '[]'); } catch { return []; } })();
          logs.push({ time: nowStr, action: '收款确认', operator: confirmedBy, detail: `银行转账收款 ¥${Number(r.amount).toFixed(2)} 已确认到账，订单转为已付款并提交财务审核` });
          // 生产已完成且仍在「生产排期」：货款收清后直接转「已审核」，无需再走一次财审
          const prodDoneToAudit = String(ord.auditStatus || '') === '生产排期' && isProdDone(ord);
          if (prodDoneToAudit) logs.push({ time: nowStr, action: '生产完成自动审核', operator: confirmedBy, detail: '货款已结清，生产已完成，订单自动转入打单拣货待发货' });
          const patch: any = {
            payConfirmed: true, payConfirmedAt: nowStr, payConfirmedBy: confirmedBy,
            payConfirmRejected: false, payConfirmRejectReason: '', payConfirmRejectedAt: '', payConfirmRejectedBy: '',
            paidAmount: Number(r.amount) || Number(ord.paidAmount) || 0,
            orderLog: JSON.stringify(logs),
          };
          if (ord.orderStatus === '待付款') patch.orderStatus = '已付款';
          if (!ord.auditStatus) patch.auditStatus = '待财务审核';
          else if (prodDoneToAudit) patch.auditStatus = '已审核';
          // 自动提交财务审核（与订单管理「审核」→ 银行转账链路一致），保证财务审核页可见
          try {
            const faKey = `pageData_sales_finance-audit_${owner}`;
            const faList: any[] = JSON.parse(localStorage.getItem(faKey) || '[]');
            if (!faList.some((f: any) => (f.orderId || f.id) === ord.id && f.status === 'pending')) {
              faList.push({
                ...ord, key: `fa-${Date.now()}`, id: `FA-${String(Date.now()).slice(-6)}`, orderId: ord.id,
                auditType: '银行转账审核', status: 'pending', submitTime: nowTime,
                auditor: '', auditTime: '', auditOpinion: '',
              });
              const faJson = JSON.stringify(faList);
              safeSetItem(faKey, faJson);
              saveDataset(faKey, faJson);
            }
          } catch { /* ignore */ }
          const updatedOrd = { ...ord, ...patch };
          const omJson = JSON.stringify(omList.map((o: any) => (o.id === ord.id ? updatedOrd : o)));
          safeSetItem(omKey, omJson);
          // IndexedDB 同步 + 立即上传：防止刷新或服务端拉取时用旧订单数据回灌覆盖
          saveDataset(omKey, omJson);
          void flushDatasetUploadAsync(omKey, omJson);
          try { window.dispatchEvent(new CustomEvent('order-data-updated', { detail: { owner, key: omKey, orderId: ord.id } })); } catch { /* ignore */ }
          // 推送单回写：采购商端同步看到已确认到账
          try {
            const pk = 'purchaser_pushed_orders';
            const pushed: any[] = JSON.parse(localStorage.getItem(pk) || '[]');
              const pJson = JSON.stringify(pushed.map((po: any) => po.id === ord.id ? {
                ...po,
                payConfirmed: true,
                payConfirmedAt: nowStr,
                payConfirmRejected: false,
                payConfirmRejectReason: '',
                payConfirmRejectedAt: '',
                payConfirmRejectedBy: '',
              } : po));
            safeSetItem(pk, pJson);
            saveDataset(pk, pJson);
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    save(records.map(rec => rec.key === r.key ? {
      ...rec, status: 'confirmed' as const, confirmedAt: nowStr, confirmedBy, updatedAt: nowStr,
      receiptVoucher: receiptVoucherUrl || undefined,
      receiptLedgerKey, bankTxnSourceKey, autoEntrySourceKey, linkedBookKey: bookKey,
    } : rec));
    setConfirmReceiptTarget(null);
    setConfirmReceiptBankKey('');
    setConfirmReceiptVoucher('');
    const modeLabel = isAccountingMode(owner) ? '会计分录' : '日常记账';
    message.success(`已确认收款 ¥${Number(r.amount).toFixed(2)}，已写入银行明细、客户已收货款及${modeLabel}`);
  };

  const handleRejectReceiptConfirm = async () => {
    if (!receiptRejectTarget || receiptRejectSubmitting) return;
    const reason = receiptRejectReason.trim();
    if (!reason) { message.warning('请填写驳回原因'); return; }
    setReceiptRejectSubmitting(true);
    try {
      const owner = getDataOwner();
      const result = await rejectReceiptRequest({
        owner,
        requestKey: receiptRejectTarget.key,
        reason,
        operator: getDisplayName(),
      });
      if (!result.ok) {
        message.error(result.msg || '驳回失败，请重试');
        return;
      }
      const feedback = result.feedback;
      const targets = [
        feedback?.brandAuth ? '授权品牌' : '',
        feedback?.brandApplication ? '品牌授权申请' : '',
        feedback?.orderInstallment ? '订单分期收款' : '',
        feedback?.orderBankTransfer ? '订单收款状态' : '',
        feedback?.purchaserMirror ? '采购商端' : '',
      ].filter(Boolean);
      setReceiptRejectTarget(null);
      setReceiptRejectReason('');
      await hydrateFromServer(false);
      if (result.syncIssues?.length) {
        message.warning(`收款单已驳回；${result.syncIssues.join('、')}正在重试同步`);
      } else {
        message.success(targets.length
          ? `已驳回收款确认单，并反馈至${targets.join('、')}`
          : '已驳回收款确认单，申请人可在“我的申请”查看驳回原因');
      }
    } finally {
      setReceiptRejectSubmitting(false);
    }
  };

  // ========== 列表 ==========
  const myRecords = useMemo(() => records.filter(r => r.applicant === username), [records, username]);
  const reviewRecords = useMemo(() => records.filter(r => r.status === 'pending_review'), [records]);
  const payRecords = useMemo(() => records.filter(r => r.status === 'approved'), [records]);
  const paidRecords = useMemo(
    () => sortPaymentRequestsByPaidTimeDesc(
      records.filter(r => r.status === 'paid' && (r as any).recordType !== 'receipt'),
    ),
    [records],
  );
  const revokedRecords = useMemo(() => records.filter(r => r.status === 'revoked' && (r as any).recordType !== 'receipt'), [records]);
  const canManagePayTab = isTabManager('pay');

  // 收款确认列表
  const receiptPendingRecords = useMemo(() => records.filter(r => (r as any).recordType === 'receipt' && r.status === 'pending_confirm'), [records]);
  const receiptConfirmedRecords = useMemo(() => records.filter(r => (r as any).recordType === 'receipt' && r.status === 'confirmed'), [records]);
  const receiptRejectedRecords = useMemo(() => records.filter(r => (r as any).recordType === 'receipt' && r.status === 'rejected'), [records]);

  // 收款确认列定义
  const receiptColumns: ColumnsType<PaymentRequestRec> = [
    { title: '序号', key: 'idx', width: 50, align: 'center', render: (_v, _r, idx) => idx + 1 },
    { title: '收款编号', dataIndex: 'requestNo', key: 'requestNo', width: 130, align: 'center', render: v => <span style={{ fontFamily: 'monospace', fontSize: 11 }}>{v}</span> },
    { title: '登记日期', dataIndex: 'applyDate', key: 'applyDate', width: 100, align: 'center' },
    { title: '客户名称', dataIndex: 'payerName', key: 'payerName', width: 140, render: v => <Text strong>{v || '—'}</Text> },
    { title: '收款账户', key: 'bankAcc', width: 120, render: (_v, r) => { const b = bankAccounts.find((ba: any) => ba.key === r.recvBankKey); return b ? `${b.name}` : '—'; } },
    { title: '收款金额', dataIndex: 'amount', key: 'amount', width: 120, align: 'right', render: v => <Text strong style={{ color: '#52c41a' }}>¥{Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Text> },
    { title: '说明', dataIndex: 'description', key: 'description', width: 200, ellipsis: true },
    { title: '状态', dataIndex: 'status', key: 'status', width: 90, align: 'center', render: (v, r) => { const s = r.recordType === 'receipt' && v === 'rejected' ? { color: 'red', text: '已驳回' } : STATUS_MAP[v]; return s ? <Tag color={s.color}>{s.text}</Tag> : v; } },
    { title: '驳回原因', dataIndex: 'rejectReason', key: 'receiptRejectReason', width: 180, ellipsis: true, render: (v, r) => r.status === 'rejected' ? <Tooltip title={v || '—'}><Text type="danger">{v || '—'}</Text></Tooltip> : '—' },
    { title: '登记人', dataIndex: 'applicantName', key: 'applicantName', width: 90, align: 'center' },
    { title: '确认时间', dataIndex: 'confirmedAt', key: 'confirmedAt', width: 140, render: v => v ? dayjs(v).format('MM-DD HH:mm') : '—' },
    {
      title: '操作', key: 'action', width: 160, align: 'center', fixed: 'right' as const,
      render: (_v, r) => r.status === 'pending_confirm' ? (
        <Space size={2}>
          <Button type="link" size="small" icon={<CheckCircleOutlined />} style={{ color: '#52c41a' }}
            onClick={() => { loadPaymentBanks(); setConfirmReceiptTarget(r); setConfirmReceiptBankKey(r.recvBankKey || ''); setConfirmReceiptVoucher(''); }}>确认到账</Button>
          <Button type="link" size="small" danger icon={<CloseOutlined />}
            onClick={() => { setReceiptRejectTarget(r); setReceiptRejectReason(''); }}>驳回</Button>
        </Space>
      ) : r.status === 'rejected'
        ? <Tooltip title={r.rejectReason || '未填写原因'}><Tag color="red">已驳回</Tag></Tooltip>
        : <Tag color="green">已确认</Tag>,
    },
  ];

  const recvSummary = (r: PaymentRequestRec) => {
    if (r.source === 'broadband') {
      return `宽带账号 ${r.broadbandAccount || '—'}${r.broadbandName ? `（${r.broadbandName}）` : ''}`;
    }
    return r.recvType === 'bank'
      ? `${r.recvAccountName} ${r.recvBankAccount || ''}${r.recvBankName ? ` (${r.recvBankName})` : ''}`
      : `收款码 ${r.recvAccountName}`;
  };

  const columns: ColumnsType<PaymentRequestRec> = [
    { title: '序号', key: 'idx', width: 50, align: 'center', render: (_v, _r, idx) => idx + 1 },
    { title: '申请编号', dataIndex: 'requestNo', key: 'requestNo', width: 130, align: 'center', render: v => <span style={{ fontFamily: 'monospace', fontSize: 11 }}>{v}</span> },
    { title: '申请日期', dataIndex: 'applyDate', key: 'applyDate', width: 100, align: 'center' },
    {
      title: '支付时间', dataIndex: 'paidAt', key: 'paidAt', width: 170, align: 'center',
      render: (_v, record) => formatPaymentTime(record),
    },
    { title: '分类', dataIndex: 'category', key: 'category', width: 140, align: 'center', render: v => <Tag color="orange">{v}</Tag> },
    { title: '申请金额', dataIndex: 'amount', key: 'amount', width: 110, align: 'right', render: v => <Text strong style={{ color: PRIMARY }}>¥{Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Text> },
    { title: '收款方', key: 'recv', width: 200, render: (_v, r) => (
      <div>
        {/* 公司名可点击 → 弹窗查看收款账户详情（含支行名称，字段带复制按钮） */}
        <div>{r.supplierName
          ? <Tag color="blue" style={{ cursor: 'pointer' }} onClick={() => setAccountDetailTarget(r)}>{r.supplierName}</Tag>
          : r.source === 'broadband'
            ? <Tag color="cyan">宽带充值</Tag>
            : r.recvAccountName}</div>
        <div style={{ fontSize: 11, color: '#999' }}>{recvSummary(r)}</div>
      </div>
    ) },
    { title: '付款说明', dataIndex: 'description', key: 'description', width: 180, ellipsis: true },
    { title: '状态', dataIndex: 'status', key: 'status', width: 90, align: 'center', render: (v, r) => { const s = (r as any).recordType === 'receipt' && v === 'rejected' ? { color: 'red', text: '已驳回' } : STATUS_MAP[v]; return s ? <Tag color={s.color}>{s.text}</Tag> : v; } },
    { title: '申请人', dataIndex: 'applicantName', key: 'applicantName', width: 90, align: 'center' },
    { title: '付款账户', dataIndex: 'payAccount', key: 'payAccount', width: 120, align: 'center', render: v => v || '—' },
    ...(activeTab === 'revoked' ? [
      { title: '撤销人', key: 'revokedBy', width: 100, align: 'center' as const, render: (_: any, r: PaymentRequestRec) => r.revokedBy || r.lastRevokedBy || '—' },
      { title: '撤销时间', key: 'revokedAt', width: 150, align: 'center' as const, render: (_: any, r: PaymentRequestRec) => { const t = r.revokedAt || r.lastRevokedAt || ''; return t ? dayjs(t).format('YYYY-MM-DD HH:mm:ss') : '—'; } },
      { title: '撤销原因', key: 'revokeReason', width: 200, ellipsis: true, render: (_: any, r: PaymentRequestRec) => r.revokeReason || r.lastRevocationReason || '—' },
    ] : []),
    {
      title: '操作', key: 'action', width: 200, align: 'center', fixed: 'right' as const,
      render: (_v, r) => (
        <Space size={2} wrap>
          {activeTab === 'review' && r.status === 'pending_review' && (<>
            <Button type="link" size="small" icon={<CheckOutlined />} style={{ color: '#52c41a' }}
              onClick={() => { setApproveTarget(r); const isDr = r.category === '保证金退回' || !!(r as any).brandAppKey; setApproveDebit((r as any).debitSubject || (isDr ? '其他应付款' : '')); setApproveCredit((r as any).creditSubject || '银行存款'); }}>通过</Button>
            <Button type="link" size="small" danger icon={<CloseOutlined />} onClick={() => { setRejectTarget(r); setRejectReason(''); }}>拒绝</Button>
          </>)}
          {activeTab === 'pay' && r.status === 'approved' && (
            <>
              <Button type="link" size="small" icon={<DollarOutlined />} onClick={() => openPayTarget(r)}>支付</Button>
              <Button type="link" size="small" danger icon={<RollbackOutlined />} onClick={() => { setRevokePendingTarget(r); setRevokePendingReason(''); }}>撤销付款</Button>
            </>
          )}
          {activeTab === 'revoked' && r.status === 'revoked' && canManagePayTab && (
            <Button type="link" size="small" icon={<RollbackOutlined />} onClick={() => handleRestoreRevokedPayment(r)}>恢复待支付</Button>
          )}
          {r.payScreenshot ? (
            <Image src={absoluteImageUrl(r.payScreenshot)} width={28} height={28} style={{ objectFit: 'cover', borderRadius: 4 }} preview={{ mask: '查看' }} />
          ) : null}
          {r.status === 'rejected' && r.rejectReason ? <Text type="danger" style={{ fontSize: 11 }}>{r.rejectReason}</Text> : null}
        </Space>
      ),
    },
  ];

  const tableProps = {
    columns,
    rowKey: 'key' as const,
    size: 'small' as const,
    bordered: true,
    pagination: { pageSize: 15, showTotal: (t: number) => `共 ${t} 条` },
    scroll: { x: 1570 },
    loading: recordsLoading,
    locale: {
      emptyText: recordsLoading
        ? <Empty description="正在同步收/付申请…" />
        : syncError
          ? <Empty description="收/付申请同步失败，请点击上方“重试同步”" />
          : <Empty description="暂无记录" />,
    },
  };

  return (
    <div style={{ padding: 16, height: '100%', overflowY: 'auto', overflowX: 'hidden' }}>
      <Card>
        <div style={{ marginBottom: 16 }}>
          <Title level={4} style={{ margin: 0, color: PRIMARY }}><WalletOutlined style={{ marginRight: 8 }} />收/付申请</Title>
        </div>
        {syncError && (
          <Alert
            type="error"
            showIcon
            message={syncError}
            description="当前显示本机已有数据；服务器同步成功前请不要把空表理解为没有申请记录。"
            action={<Button size="small" onClick={() => { void hydrateFromServer(true); }}>重试同步</Button>}
            style={{ marginBottom: 12 }}
          />
        )}
        <Tabs activeKey={activeTab} onChange={setActiveTab} destroyInactiveTabPane tabBarExtraContent={activeTab === 'my' ? (
          <Space>
            <Button type="primary" icon={<PlusOutlined />} style={{ backgroundColor: '#52c41a', borderColor: '#52c41a' }} onClick={() => { setReceiptFormAmount(null); setReceiptFormPayer(''); setReceiptFormDesc(''); setReceiptFormCustomerName(''); setReceiptFormCustomerId(''); setReceiptFormBankKey(''); setReceiptFormDebit('银行存款'); setReceiptFormCredit('其他应收款'); setReceiptModalVisible(true); window.setTimeout(loadCustomerOptions, 0); }}>新增收款</Button>
            <Button type="primary" icon={<PlusOutlined />} style={{ backgroundColor: '#fa8c16', borderColor: '#fa8c16' }} onClick={() => { resetApplyForm(); setApplyVisible(true); }}>申请付款</Button>
          </Space>
        ) : null} items={[
          { key: 'my', label: `我的申请 (${myRecords.length})`, children: <Table {...tableProps} dataSource={myRecords} /> },
          { key: 'receipt', label: <Badge count={receiptPendingRecords.length} size="small" offset={[8, 0]}><span>收款确认</span></Badge>,
            children: (
              <div>
                <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Space>
                    <Text type="secondary">记录预期收款，到账后点击“确认到账”；未实际到账可点击“驳回”并反馈给申请页面。已确认 {receiptConfirmedRecords.length} 笔，已驳回 {receiptRejectedRecords.length} 笔。</Text>
                    {isAdmin && <Tooltip title={`负责人：${getManagerDisplayNames('receipt')}`}>
                      <Button size="small" icon={<SettingOutlined />} onClick={() => { setManagerSelectedUsers(tabManagers.receipt || []); setManagerModalTab('receipt'); }}>负责人设置</Button>
                    </Tooltip>}
                  </Space>

                </div>
                {isTabManager('receipt') ? (
                  <Table {...tableProps} columns={receiptColumns} dataSource={[...receiptPendingRecords, ...receiptConfirmedRecords, ...receiptRejectedRecords]} scroll={{ x: 1260 }} />
                ) : (
                  <Empty description="您不是该模块的负责人，无法操作此页面" />
                )}
              </div>
            ),
          },
          { key: 'review', label: <Badge count={reviewRecords.length} size="small" offset={[8, 0]}><span>付款审核</span></Badge>,
            children: (
              <div>
                <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  {isAdmin && <Tooltip title={`负责人：${getManagerDisplayNames('review')}`}>
                    <Button size="small" icon={<SettingOutlined />} onClick={() => { setManagerSelectedUsers(tabManagers.review || []); setManagerModalTab('review'); }}>负责人设置</Button>
                  </Tooltip>}
                </div>
                {isTabManager('review') ? (
                  <Table {...tableProps} dataSource={reviewRecords} />
                ) : (
                  <Empty description="您不是该模块的负责人，无法操作此页面" />
                )}
              </div>
            ),
          },
          { key: 'pay', label: <Badge count={payRecords.length} size="small" offset={[8, 0]}><span>待支付</span></Badge>,
            children: (
              <div>
                <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  {isAdmin && <Tooltip title={`负责人：${getManagerDisplayNames('pay')}`}>
                    <Button size="small" icon={<SettingOutlined />} onClick={() => { setManagerSelectedUsers(tabManagers.pay || []); setManagerModalTab('pay'); }}>负责人设置</Button>
                  </Tooltip>}
                </div>
                {isTabManager('pay') ? (
                  <Table {...tableProps} dataSource={payRecords} />
                ) : (
                  <Empty description="您不是该模块的负责人，无法操作此页面" />
                )}
              </div>
            ),
          },
          { key: 'paid', label: `已支付 (${paidRecords.length})`, children: <Table {...tableProps} dataSource={paidRecords} /> },
          { key: 'revoked', label: `已撤销 (${revokedRecords.length})`, children: <Table {...tableProps} dataSource={revokedRecords} /> },
        ]} />
      </Card>

      {/* ==================== 申请付款弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />申请付款</span>}
        open={applyVisible}
        onCancel={() => setApplyVisible(false)}
        onOk={handleApplySave}
        okText="提交申请"
        cancelText="取消"
        width={620}
        destroyOnClose
      >
        <Row gutter={12} style={{ marginBottom: 12 }}>
          <Col span={12}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>申请金额 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <InputNumber style={{ width: '100%' }} min={0} precision={2} prefix="¥" placeholder="请输入金额"
              value={formAmount} onChange={v => setFormAmount(v === null ? null : v)} />
          </Col>
          <Col span={12}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款方式 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button style={{ flex: 1, background: formRecvType === 'bank' ? PRIMARY : undefined, borderColor: formRecvType === 'bank' ? PRIMARY : undefined, color: formRecvType === 'bank' ? '#fff' : undefined }}
                icon={<BankOutlined />} onClick={() => setFormRecvType('bank')}>银行账户</Button>
              <Button style={{ flex: 1, background: formRecvType === 'qrcode' ? '#722ed1' : undefined, borderColor: formRecvType === 'qrcode' ? '#722ed1' : undefined, color: formRecvType === 'qrcode' ? '#fff' : undefined }}
                onClick={() => setFormRecvType('qrcode')}>收款码</Button>
            </div>
          </Col>
        </Row>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>支出分类 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
            {EXPENSE_MAIN.map(g => (
              <Button key={g.name} size="small"
                style={formMainCat === g.name ? { background: '#fa8c16', borderColor: '#fa8c16', color: '#fff', fontWeight: 600 } : undefined}
                onClick={() => { setFormMainCat(formMainCat === g.name ? '' : g.name); setFormSubCat(''); }}>{g.name}</Button>
            ))}
          </div>
          {formMainCat && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {(EXPENSE_MAIN.find(g => g.name === formMainCat)?.subs || []).map(s => (
                <Button key={s} size="small"
                  style={formSubCat === s ? { background: PRIMARY, borderColor: PRIMARY, color: '#fff', fontWeight: 600 } : undefined}
                  onClick={() => setFormSubCat(formSubCat === s ? '' : s)}>{s}</Button>
              ))}
            </div>
          )}
          {!formMainCat && <div style={{ fontSize: 12, color: '#999' }}>请先选择主分类</div>}
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>付款说明 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <Input.TextArea rows={2} placeholder="如：采购一批包装袋款项" value={formDesc} onChange={e => setFormDesc(e.target.value)} />
        </div>
        {formRecvType === 'bank' ? (
          <Row gutter={12}>
            <Col span={12}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款账户名称 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input placeholder="如：某供应商公司名/姓名" value={formRecvName} onChange={e => setFormRecvName(e.target.value)} />
            </Col>
            <Col span={12}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>银行账户 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Input placeholder="银行卡号" value={formRecvAccount} onChange={e => setFormRecvAccount(e.target.value)} />
            </Col>
            <Col span={12} style={{ marginTop: 8 }}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>开户银行</div>
              <Input placeholder="如：中国工商银行" value={formRecvBank} onChange={e => setFormRecvBank(e.target.value)} />
            </Col>
            <Col span={12} style={{ marginTop: 8 }}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>支行名称</div>
              <Input placeholder="如：城东支行" value={formRecvBranch} onChange={e => setFormRecvBranch(e.target.value)} />
            </Col>
          </Row>
        ) : (
          <div style={{ outline: 'none' }} tabIndex={0}
            onPaste={e => pasteImageTo(e, setFormRecvQrcode)}>
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款账户名称 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <Input placeholder="如：我的支付宝" value={formRecvName} onChange={e => setFormRecvName(e.target.value)} style={{ marginBottom: 8 }} />
            <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>收款码图片 <span style={{ color: '#ff4d4f' }}>*</span></span>
              <Button size="small" icon={<SnippetsOutlined />} onClick={handleRecvQrcodePaste}>粘贴剪切板</Button>
            </div>
            {formRecvQrcode ? (
              <div style={{ position: 'relative', display: 'inline-block' }}>
                <Image src={formRecvQrcode} width={130} height={130} style={{ objectFit: 'cover', borderRadius: 8 }} />
                <Button size="small" danger type="text" icon={<DeleteOutlined />} onClick={() => setFormRecvQrcode('')}
                  style={{ position: 'absolute', top: -8, right: -8, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
              </div>
            ) : (
              <div style={{ width: 130, height: 130, border: '2px dashed #d9d9d9', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
                onClick={() => {
                  const input = document.createElement('input');
                  input.type = 'file'; input.accept = 'image/*';
                  input.onchange = (ev: any) => {
                    const file = ev.target?.files?.[0];
                    if (!file) return;
                    if (file.size > 5 * 1024 * 1024) { message.warning('图片大小不能超过5MB'); return; }
                    const reader = new FileReader();
                    reader.onload = (e) => setFormRecvQrcode(e.target?.result as string);
                    reader.readAsDataURL(file);
                  };
                  input.click();
                }}>
                <div style={{ textAlign: 'center' }}>
                  <PictureOutlined style={{ fontSize: 20 }} />
                  <div style={{ fontSize: 11, marginTop: 4 }}>点击上传</div>
                </div>
              </div>
            )}
          </div>
        )}
        <div style={{ marginTop: 12, fontSize: 12, color: '#999' }}>申请人：{getDisplayName()}（自动记录）；财务审核通过后由出纳支付</div>
        {isAccountingMode(getDataOwner()) && (
          <div style={{ marginTop: 12, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6 }}>
            <div style={{ display: 'flex', gap: 12 }}>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>借方科目</div>
                <Select showSearch style={{ width: '100%' }} value={formDebit} onChange={v => setFormDebit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>贷方科目</div>
                <Select showSearch style={{ width: '100%' }} value={formCredit} onChange={v => setFormCredit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
              </div>
            </div>
            <div style={{ marginTop: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>说明与处理逻辑：借/贷科目随申请单保存（默认借：应付账款、贷：银行存款），审核通过且出纳支付后自动生成 2 条会计分录（摘要=付款说明）并在付款账户新增银行明细。仅「会计账薄」开关开启时生效。</div>
          </div>
        )}
      </Modal>

      {/* ==================== 拒绝弹窗 ==================== */}
      <Modal title="拒绝付款申请" open={!!rejectTarget} onCancel={() => setRejectTarget(null)} onOk={handleRejectConfirm} okText="确认拒绝" cancelText="取消" width={420}>
        <div style={{ marginBottom: 8, fontSize: 12, color: '#5a6d85' }}>拒绝原因 <span style={{ color: '#ff4d4f' }}>*</span></div>
        <Input.TextArea rows={3} placeholder="请输入拒绝原因" value={rejectReason} onChange={e => setRejectReason(e.target.value)} />
      </Modal>

      {/* ==================== 待支付撤销付款弹窗 ==================== */}
      <Modal
        title={<span style={{ color: '#cf1322' }}><RollbackOutlined style={{ marginRight: 8 }} />撤销付款</span>}
        open={!!revokePendingTarget}
        onCancel={() => { if (!revokePendingSubmitting) { setRevokePendingTarget(null); setRevokePendingReason(''); } }}
        onOk={() => { void handleRevokePendingPayment(); }}
        okText="确认撤销付款"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: revokePendingSubmitting, disabled: !revokePendingReason.trim() }}
        cancelButtonProps={{ disabled: revokePendingSubmitting }}
        maskClosable={!revokePendingSubmitting}
        width={520}
        destroyOnClose
      >
        {revokePendingTarget && (
          <>
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 14 }}
              message="撤销后该申请将进入「已撤销」页签，不再出现在待支付列表"
              description="该申请目前尚未支付，因此不会产生银行流水、日常记账或已付货款回退。撤销后不能继续支付；如仍需付款，需要由有权限的人员在「已撤销」页签手动恢复为待支付，或重新发起付款申请。"
            />
            <Descriptions bordered column={1} size="small" labelStyle={{ width: 100, fontWeight: 600 }}>
              <Descriptions.Item label="申请编号">{revokePendingTarget.requestNo}</Descriptions.Item>
              <Descriptions.Item label="申请金额"><Text strong type="danger">¥{Number(revokePendingTarget.amount || 0).toFixed(2)}</Text></Descriptions.Item>
              <Descriptions.Item label="收款方">
                {revokePendingTarget.source === 'broadband'
                  ? `宽带账号 ${revokePendingTarget.broadbandAccount || '—'}${revokePendingTarget.broadbandName ? `（${revokePendingTarget.broadbandName}）` : ''}`
                  : revokePendingTarget.supplierName || revokePendingTarget.recvAccountName || '—'}
              </Descriptions.Item>
              <Descriptions.Item label="付款说明">{revokePendingTarget.description || '—'}</Descriptions.Item>
            </Descriptions>
            <div style={{ marginTop: 14 }}>
              <Text style={{ display: 'block', marginBottom: 6 }}>撤销原因 <Text type="danger">*</Text></Text>
              <Input.TextArea
                rows={3}
                value={revokePendingReason}
                onChange={e => setRevokePendingReason(e.target.value)}
                placeholder="请填写撤销原因，例如：重复申请、金额填写错误、收款信息有误等"
                maxLength={300}
                showCount
              />
            </div>
          </>
        )}
      </Modal>

      {/* ==================== 审核通过弹窗（会计账薄版本：申请详情 + 借/贷科目） ==================== */}
      <Modal
        title={<span style={{ color: '#52c41a' }}><CheckOutlined style={{ marginRight: 8 }} />通过付款申请</span>}
        open={!!approveTarget}
        onCancel={() => setApproveTarget(null)}
        onOk={handleApproveConfirm}
        okText="确认通过"
        cancelText="取消"
        width={560}
        destroyOnClose
        footer={[
          <Button key="reject" danger onClick={() => { const t = approveTarget; setApproveTarget(null); if (t) { setRejectTarget(t); setRejectReason(''); } }}>拒绝</Button>,
          <Button key="cancel" onClick={() => setApproveTarget(null)}>取消</Button>,
          <Button key="ok" type="primary" onClick={handleApproveConfirm}>确认通过</Button>,
        ]}
      >
        {approveTarget && (
          <div>
            <Descriptions column={2} size="small" bordered style={{ marginBottom: 12 }}>
              <Descriptions.Item label="申请编号">{approveTarget.requestNo}</Descriptions.Item>
              <Descriptions.Item label="申请金额"><Text strong style={{ color: PRIMARY }}>¥{Number(approveTarget.amount).toFixed(2)}</Text></Descriptions.Item>
              <Descriptions.Item label="分类">{approveTarget.category}</Descriptions.Item>
              <Descriptions.Item label="申请人">{approveTarget.applicantName}</Descriptions.Item>
              <Descriptions.Item label="付款说明" span={2}>{approveTarget.description}</Descriptions.Item>
              {approveTarget.source === 'broadband' ? (
                <>
                  <Descriptions.Item label="宽带账号">{approveTarget.broadbandAccount || '—'}</Descriptions.Item>
                  <Descriptions.Item label="宽带户名">{approveTarget.broadbandName || '—'}</Descriptions.Item>
                  <Descriptions.Item label="充值备注" span={2}>{approveTarget.broadbandRemark || '—'}</Descriptions.Item>
                </>
              ) : (
                <Descriptions.Item label="收款方" span={2}>{approveTarget.recvAccountName}{approveTarget.recvBankAccount ? ` ${approveTarget.recvBankAccount}` : ''}</Descriptions.Item>
              )}
            </Descriptions>
            {isAccountingMode(getDataOwner()) && (
              <>
                <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>借方科目 <span style={{ color: '#ff4d4f' }}>*</span></div>
                    <Select showSearch allowClear style={{ width: '100%' }} placeholder="请选择借方科目（需审核人员设置）" value={approveDebit || undefined}
                      onChange={v => setApproveDebit(v || '')} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>贷方科目</div>
                    <Select showSearch style={{ width: '100%' }} value={approveCredit} onChange={v => setApproveCredit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
                  </div>
                </div>
                <div style={{ marginTop: 8, padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, fontSize: 12, color: '#5a6d85', lineHeight: 1.8 }}>
                  说明与处理逻辑：贷方默认为银行存款，借方由审核人员手动设置（默认空白）；出纳支付后系统按此借/贷科目在「会计账薄-会计分录」生成 2 条分录，并将付款说明写入摘要，同时在付款账户的银行明细中新增一条支出明细。仅「会计账薄」开关开启时生效。
                </div>
              </>
            )}
          </div>
        )}
      </Modal>

      {/* ==================== 支付弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />出纳支付</span>}
        open={!!payTarget}
        onCancel={closePayTarget}
        onOk={handlePayConfirm}
        okText="确认支付"
        cancelText="取消"
        okButtonProps={{ disabled: payDetailLoading }}
        width={560}
      >
        {payTarget && (
          <div>
            <Descriptions column={2} size="small" bordered style={{ marginBottom: 12 }}>
              <Descriptions.Item label="申请编号">{payTarget.requestNo}</Descriptions.Item>
              <Descriptions.Item label="申请金额"><Text strong style={{ color: '#ff4d4f' }}>¥{Number(payTarget.amount).toFixed(2)}</Text></Descriptions.Item>
              <Descriptions.Item label="支出分类" span={2}><Tag color="orange">{payTarget.category}</Tag></Descriptions.Item>
              <Descriptions.Item label="付款说明" span={2}>{payTarget.description}</Descriptions.Item>
              {payTarget.supplierName && <Descriptions.Item label="供应商" span={2}><Tag color="blue">{payTarget.supplierName}</Tag></Descriptions.Item>}
              {payTarget.source === 'broadband' ? (
                <>
                  <Descriptions.Item label="宽带账号">{payTarget.broadbandAccount || '—'}</Descriptions.Item>
                  <Descriptions.Item label="宽带户名">{payTarget.broadbandName || '—'}</Descriptions.Item>
                  <Descriptions.Item label="充值备注" span={2}>{payTarget.broadbandRemark || '—'}</Descriptions.Item>
                </>
              ) : (
                <>
                  <Descriptions.Item label="收款方式">{payTarget.recvType === 'bank' ? '银行账户' : '收款码'}</Descriptions.Item>
                  <Descriptions.Item label="账户名称">{payTarget.recvAccountName}</Descriptions.Item>
                  {payTarget.recvType === 'bank' ? (<>
                    <Descriptions.Item label="开户银行">{payTarget.recvBankName || '—'}</Descriptions.Item>
                    <Descriptions.Item label="支行名称">{payTarget.recvBranchName || '—'}</Descriptions.Item>
                    <Descriptions.Item label="银行账户" span={2}><span style={{ fontFamily: 'monospace' }}>{payTarget.recvBankAccount || '—'}</span></Descriptions.Item>
                  </>) : (
                    <Descriptions.Item label="收款码" span={2}>
                      {payDetailLoading
                        ? <Text type="secondary">收款码读取中…</Text>
                        : payTarget.recvQrcode
                          ? <Image src={absoluteImageUrl(payTarget.recvQrcode)} width={90} height={90} style={{ objectFit: 'cover' }} />
                          : '—'}
                    </Descriptions.Item>
                  )}
                </>
              )}
            </Descriptions>
            <div style={{ marginBottom: 12 }}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>选择付款账户 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Select style={{ width: '100%' }} value={payBankKey || undefined} placeholder="选择付款银行账户"
                showSearch filterOption={filterBankAccountOption}
                onChange={v => setPayBankKey(v)}
                options={paymentBankOptions}
                optionLabelProp="label" />
            </div>
            <div style={{ outline: 'none' }} tabIndex={0}
              onPaste={e => pasteImageTo(e, setPayShot)}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>支付截图（可选）</span>
                <Button size="small" icon={<SnippetsOutlined />} onClick={handlePayShotPaste}>粘贴剪切板</Button>
              </div>
              {payShot ? (
                <div style={{ position: 'relative', display: 'inline-block' }}>
                  <Image src={payShot} width={90} height={90} style={{ objectFit: 'cover', borderRadius: 6 }} />
                  <Button size="small" danger type="text" icon={<DeleteOutlined />} onClick={() => setPayShot('')}
                    style={{ position: 'absolute', top: -6, right: -6, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
                </div>
              ) : (
                <div style={{ width: 90, height: 90, border: '2px dashed #d9d9d9', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
                  onClick={() => {
                    const input = document.createElement('input');
                    input.type = 'file'; input.accept = 'image/*';
                    input.onchange = (ev: any) => {
                      const file = ev.target?.files?.[0];
                      if (!file) return;
                      const reader = new FileReader();
                      reader.onload = (e) => setPayShot(e.target?.result as string);
                      reader.readAsDataURL(file);
                    };
                    input.click();
                  }}>
                  <div style={{ textAlign: 'center' }}>
                    <PictureOutlined style={{ fontSize: 18 }} />
                    <div style={{ fontSize: 10, marginTop: 2 }}>上传</div>
                  </div>
                </div>
              )}
            </div>
            <div style={{ marginTop: 12, fontSize: 11, color: '#999' }}>
              支付后将写入{isAccountingMode(getDataOwner()) ? '会计分录' : '日常记账'}（{payTarget.category}）、付款账户银行明细
              {payTarget.source === 'supplier' ? '与供应商已付货款明细' : ''}
              {payTarget.source === 'broadband' ? '，并同步更新该宽带账号的充值明细' : ''}
            </div>
          </div>
        )}
      </Modal>

      {/* ==================== 收款方账户详情弹窗（收款方列点击打开；账户名称/银行账户带复制按钮） ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><BankOutlined style={{ marginRight: 8 }} />收款账户详情</span>}
        open={!!accountDetailTarget}
        onCancel={() => setAccountDetailTarget(null)}
        footer={<Button onClick={() => setAccountDetailTarget(null)}>关闭</Button>}
        width={560}
      >
        {accountDetailTarget && (
          <Descriptions column={2} size="small" bordered>
            {accountDetailTarget.supplierName && <Descriptions.Item label="收款方" span={2}><Tag color="blue">{accountDetailTarget.supplierName}</Tag></Descriptions.Item>}
            <Descriptions.Item label="收款方式">{accountDetailTarget.recvType === 'bank' ? '银行账户' : '收款码'}</Descriptions.Item>
            <Descriptions.Item label="账户名称">
              {/* copyable：Typography 复制按钮，clipboard 不可用时内部自动回退 execCommand（HTTP 环境可用） */}
              <Text copyable={{ text: accountDetailTarget.recvAccountName }}>{accountDetailTarget.recvAccountName}</Text>
            </Descriptions.Item>
            {accountDetailTarget.recvType === 'bank' ? (<>
              <Descriptions.Item label="开户银行">{accountDetailTarget.recvBankName || '—'}</Descriptions.Item>
              <Descriptions.Item label="支行名称">{accountDetailTarget.recvBranchName || '—'}</Descriptions.Item>
              <Descriptions.Item label="银行账户" span={2}>
                <Text copyable={{ text: accountDetailTarget.recvBankAccount || '' }} style={{ fontFamily: 'monospace' }}>{accountDetailTarget.recvBankAccount || '—'}</Text>
              </Descriptions.Item>
            </>) : (
              <Descriptions.Item label="收款码" span={2}>{accountDetailTarget.recvQrcode ? <Image src={accountDetailTarget.recvQrcode} width={90} height={90} style={{ objectFit: 'cover' }} /> : '—'}</Descriptions.Item>
            )}
          </Descriptions>
        )}
      </Modal>

      {/* ==================== 新增收款弹窗 ==================== */}
      <Modal
        title={<span style={{ color: '#52c41a' }}><CheckCircleOutlined style={{ marginRight: 8 }} />新增收款确认</span>}
        open={receiptModalVisible}
        onCancel={() => setReceiptModalVisible(false)}
        onOk={handleAddReceipt}
        okText="添加"
        cancelText="取消"
        width={480}
        destroyOnClose
      >
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>客户名称 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <Select showSearch allowClear style={{ width: '100%' }} placeholder="选择或输入客户名称"
            value={receiptFormCustomerName || undefined}
            onChange={v => { setReceiptFormCustomerName(v || ''); setReceiptFormCustomerId(v || ''); }}
            options={customerOptions.map(c => ({ label: c.name, value: c.name }))}
            filterOption={(input, option) => String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())}
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款金额 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <InputNumber style={{ width: '100%' }} min={0} precision={2} prefix="¥" placeholder="请输入预期收款金额"
            value={receiptFormAmount} onChange={v => setReceiptFormAmount(v === null ? null : v)} />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款银行账户</div>
          <Select style={{ width: '100%' }} value={receiptFormBankKey || undefined} placeholder="选择收款入账银行账户"
            showSearch filterOption={filterBankAccountOption}
            onChange={v => setReceiptFormBankKey(v)}
            options={paymentBankOptions} />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款说明</div>
          <Input.TextArea rows={2} placeholder="如：某某订单货款" value={receiptFormDesc} onChange={e => setReceiptFormDesc(e.target.value)} />
        </div>
        {isAccountingMode(getDataOwner()) && (
          <div style={{ padding: '8px 12px', background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6 }}>
            <div style={{ display: 'flex', gap: 12 }}>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>借方科目</div>
                <Select showSearch style={{ width: '100%' }} value={receiptFormDebit} onChange={v => setReceiptFormDebit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', fontWeight: 700 }}>贷方科目</div>
                <Select showSearch style={{ width: '100%' }} value={receiptFormCredit} onChange={v => setReceiptFormCredit(v)} options={loadSubjectOptions(getDataOwner())} filterOption={subjectFilterOption} />
              </div>
            </div>
          </div>
        )}
        <div style={{ fontSize: 12, color: '#999', marginTop: 8 }}>登记后状态为"待确认"，到账后点击"确认到账"将自动写入银行明细、客户已收货款{isAccountingMode(getDataOwner()) ? '及会计分录' : '及日常记账'}。</div>
      </Modal>

      {/* ==================== 确认到账弹窗 ==================== */}
      <Modal
        title={<span style={{ color: '#52c41a' }}><CheckCircleOutlined style={{ marginRight: 8 }} />确认收款到账</span>}
        open={!!confirmReceiptTarget}
        onCancel={() => { setConfirmReceiptTarget(null); setConfirmReceiptBankKey(''); setConfirmReceiptVoucher(''); }}
        onOk={() => confirmReceiptTarget && handleConfirmReceipt(confirmReceiptTarget)}
        okText="确认已到账"
        cancelText="取消"
        width={520}
      >
        {confirmReceiptTarget && (
          <div>
            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="收款编号">{confirmReceiptTarget.requestNo}</Descriptions.Item>
              <Descriptions.Item label="收款金额"><Text strong style={{ color: '#52c41a', fontSize: 16 }}>¥{Number(confirmReceiptTarget.amount).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Text></Descriptions.Item>
              <Descriptions.Item label="客户名称" span={2}>{confirmReceiptTarget.payerName || confirmReceiptTarget.recvAccountName}</Descriptions.Item>
              <Descriptions.Item label="说明" span={2}>{confirmReceiptTarget.description}</Descriptions.Item>
              <Descriptions.Item label="登记日期">{confirmReceiptTarget.applyDate}</Descriptions.Item>
              <Descriptions.Item label="登记人">{confirmReceiptTarget.applicantName}</Descriptions.Item>
            </Descriptions>
            <div style={{ marginTop: 12 }}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85' }}>收款入账银行账户 <span style={{ color: '#ff4d4f' }}>*</span></div>
              <Select style={{ width: '100%' }} value={confirmReceiptBankKey || undefined} placeholder="选择收款入账银行账户"
                showSearch filterOption={filterBankAccountOption}
                onChange={v => setConfirmReceiptBankKey(v)}
                options={paymentBankOptions} />
            </div>
            <div style={{ marginTop: 12, outline: 'none' }} tabIndex={0}
              onPaste={e => pasteImageTo(e, setConfirmReceiptVoucher)}>
              <div style={{ marginBottom: 4, fontSize: 12, color: '#5a6d85', display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>付款凭证（可选，保存到图片空间）</span>
                <Button size="small" icon={<SnippetsOutlined />} onClick={handleConfirmReceiptVoucherPaste}>粘贴剪切板</Button>
              </div>
              {confirmReceiptVoucher ? (
                <div style={{ position: 'relative', display: 'inline-block' }}>
                  <Image src={confirmReceiptVoucher} width={90} height={90} style={{ objectFit: 'cover', borderRadius: 6 }} />
                  <Button size="small" danger type="text" icon={<DeleteOutlined />} onClick={() => setConfirmReceiptVoucher('')}
                    style={{ position: 'absolute', top: -6, right: -6, background: '#fff', borderRadius: '50%', boxShadow: '0 1px 4px rgba(0,0,0,0.15)' }} />
                </div>
              ) : (
                <div style={{ width: 90, height: 90, border: '2px dashed #d9d9d9', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
                  onClick={() => {
                    const input = document.createElement('input');
                    input.type = 'file'; input.accept = 'image/*';
                    input.onchange = (ev: any) => {
                      const file = ev.target?.files?.[0];
                      if (!file) return;
                      void compressImageFile(file).then(setConfirmReceiptVoucher).catch(() => message.error('图片处理失败'));
                    };
                    input.click();
                  }}>
                  <div style={{ textAlign: 'center', fontSize: 12, lineHeight: 1.5 }}>点击上传<br />或在此粘贴</div>
                </div>
              )}
            </div>
            <div style={{ marginTop: 12, padding: '8px 12px', background: '#f6ffed', border: '1px solid #b7eb8f', borderRadius: 6, fontSize: 12, color: '#389e0d', lineHeight: 1.8 }}>
              确认后系统将自动执行以下操作：<br />
              1. 在对应银行账户新增一条收入明细<br />
              2. 在客户「{confirmReceiptTarget.payerName}」已收货款中新增记录<br />
              {isAccountingMode(getDataOwner())
                ? '3. 在会计分录中新增 2 条记录（借：银行存款 / 贷：应收账款）'
                : '3. 在日常记账中新增一条收入记录'}<br />
              记账人/审核人：{confirmReceiptTarget.applicantName}，出纳：{getDisplayName()}
            </div>
          </div>
        )}
      </Modal>

      {/* ==================== 收款确认驳回弹窗 ==================== */}
      <Modal
        title={<span style={{ color: '#cf1322' }}><CloseOutlined style={{ marginRight: 8 }} />驳回收款确认单</span>}
        open={!!receiptRejectTarget}
        onCancel={() => { if (!receiptRejectSubmitting) { setReceiptRejectTarget(null); setReceiptRejectReason(''); } }}
        onOk={() => { void handleRejectReceiptConfirm(); }}
        okText="确认驳回"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: receiptRejectSubmitting, disabled: !receiptRejectReason.trim() }}
        cancelButtonProps={{ disabled: receiptRejectSubmitting }}
        maskClosable={!receiptRejectSubmitting}
        width={520}
        destroyOnClose
      >
        {receiptRejectTarget && (
          <>
            <Descriptions column={2} size="small" bordered style={{ marginBottom: 12 }}>
              <Descriptions.Item label="收款编号">{receiptRejectTarget.requestNo}</Descriptions.Item>
              <Descriptions.Item label="收款金额">¥{Number(receiptRejectTarget.amount || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</Descriptions.Item>
              <Descriptions.Item label="客户名称" span={2}>{receiptRejectTarget.payerName || receiptRejectTarget.recvAccountName || '—'}</Descriptions.Item>
              <Descriptions.Item label="说明" span={2}>{receiptRejectTarget.description || '—'}</Descriptions.Item>
            </Descriptions>
            <div style={{ marginBottom: 6, fontSize: 12, color: '#5a6d85' }}>驳回原因 <span style={{ color: '#ff4d4f' }}>*</span></div>
            <Input.TextArea
              rows={3}
              maxLength={300}
              showCount
              placeholder="请填写未到账或信息有误的原因，申请人将在对应申请页面看到该原因"
              value={receiptRejectReason}
              onChange={e => setReceiptRejectReason(e.target.value)}
            />
            <div style={{ marginTop: 10, padding: '8px 12px', background: '#fff2f0', border: '1px solid #ffccc7', borderRadius: 6, fontSize: 12, color: '#a8071a', lineHeight: 1.8 }}>
              驳回后该记录将标记为“已驳回”，不会写入银行明细、日常记账或应收账款。关联的授权品牌保证金、品牌授权申请或订单申请页面会同步显示驳回原因，申请人可核对后重新提交。
            </div>
          </>
        )}
      </Modal>

      {/* ==================== 负责人设置弹窗 ==================== */}
      <Modal
        title={<span style={{ color: PRIMARY }}><SettingOutlined style={{ marginRight: 8 }} />负责人设置 — {managerModalTab === 'receipt' ? '收款确认' : managerModalTab === 'review' ? '付款审核' : '待支付'}</span>}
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

export default PaymentRequestPage;
