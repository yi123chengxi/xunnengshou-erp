import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Card, Table, Button, Space, message, Typography, Modal, Input, Select, AutoComplete,
  Popconfirm, Tag, Radio, Upload, Image, Divider, Tooltip, Checkbox, DatePicker, Descriptions,
} from 'antd';
import {
  PlusOutlined, EditOutlined, DeleteOutlined, ShopOutlined, ReloadOutlined,
  ImportOutlined, UploadOutlined, TeamOutlined, SearchOutlined, ClearOutlined,
  PictureOutlined, CheckCircleOutlined, SnippetsOutlined, MobileOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs, { Dayjs } from 'dayjs';
import * as XLSX from 'xlsx-js-style';
import useResizableColumns from '../hooks/useResizableColumns';
import useDataOwner from '../hooks/useDataOwner';
import useFillTableHeight from '../hooks/useFillTableHeight';
import { safeSetItem } from '../utils/storageQuota';
import { loadDataset, readFreshDataset, saveDataset } from '../utils/dataStore';
import { declareShrink, flushDatasetUploadAsync, reloadAfterPull } from '../utils/serverSync';
import { PlatformBadge, PLATFORMS, PLATFORM_COLORS } from '../components/PlatformBadge';
import {
  loadShopManagerPerms, saveShopManagerPerms, isShopScopeAdmin, scopeShops,
  canEditShopData, canDeleteShop, resolveShopPersonUsername, resolveShopPersonDisplayName,
  getCurrentUsername, ShopManagerPerm,
} from '../utils/shopScope';
import { canField, canFn, usePermTick } from '../utils/perm';
import { SHOP_MENU_KEY, PURCHASER_SHOP_MENU_KEY } from '../config/permRegistry';
import { loadTenantUsers, tenantUserDisplayName } from '../utils/tenantUsers';
import { isBroadbandCompanyConflict, normalizeBroadbandAccount } from '../utils/broadbandAccount';
import {
  buildBankAccountOptions, filterBankAccountOption, findBankAccountByKey,
  bankAccountUniqueValue, bankAccountTypeColor,
} from '../utils/bankAccountDisplay';
import { bankAccountKey, loadBankAccountsAsync, readLocalBankAccounts } from '../utils/bankAccountSource';
import { absoluteImageUrl, attachImageToRecord } from '../utils/imageSpace';
import {
  isBusinessLicenseDataImage,
  migrateBusinessLicenseImages,
  uploadBusinessLicenseImage,
} from '../utils/businessLicenseImageMigration';
import {
  clipboardImageFailureText, imageFileFromPasteEvent, readClipboardImage,
} from '../utils/clipboard';
import {
  canApplyDeStore, canCompleteDeStore, canDeleteShopAfterDeStore, isDeStoreApplying,
  deStoreRefundAccountSnapshotOf, ShopDeStoreState,
} from '../utils/deStore';
import {
  normalizeShopPhone,
  parseShopPhoneList,
  readShopPhoneList,
  shopPhoneListKey,
  type ShopPhoneRecord,
} from '../utils/shopPhoneList';

const { Text, Title } = Typography;
const { TextArea } = Input;
const PRIMARY = '#1e4a7e';

// ===================== 类型定义 =====================
interface ShopInfo extends ShopDeStoreState {
  key: string;
  shopName: string;
  accountId: string;
  platform: string;
  brand: string;
  companyName: string;
  broadbandAccount?: string;
  broadbandName?: string;
  shopPhone: string;
  person: string;
  remark: string;
  shopPassword: string;
  createdAt: string;
  updatedAt?: number;
}

interface BroadbandAccountRecord {
  key: string;
  account: string;
  name: string;
}

// ===================== 主组件 =====================
const ShopListPage: React.FC = () => {
  const owner = useDataOwner();
  const permScope = useMemo(
    () => window.location.pathname.startsWith('/purchaser') ? 'purchaser' as const : 'supplier' as const,
    [],
  );
  const shopMenuKey = permScope === 'purchaser' ? PURCHASER_SHOP_MENU_KEY : SHOP_MENU_KEY;
  const storageKey = `shop_info_${owner}`;
  const phoneListKey = shopPhoneListKey(owner);
  const licenseKey = `business_license_${owner}`;
  const broadbandStorageKey = `broadband_accounts_${owner}`;
  const platformKey = `custom_platforms_${owner}`;
  const financeBankAccountKey = bankAccountKey(owner);
  const { ref: shopTableRef, scrollY: shopTableScrollY } = useFillTableHeight<HTMLDivElement>();
  const licenseReloadSeq = useRef(0);
  const refreshKeys = useMemo(() => [
    storageKey,
    phoneListKey,
    licenseKey,
    broadbandStorageKey,
    platformKey,
    financeBankAccountKey,
    `brandauth_own_${owner}`,
    `brandauth_auth_brandledger_${owner}`,
  ], [storageKey, phoneListKey, licenseKey, broadbandStorageKey, platformKey, financeBankAccountKey, owner]);

  const [shops, setShops] = useState<ShopInfo[]>([]);
  const [companyNames, setCompanyNames] = useState<string[]>([]);
  const [broadbandAccounts, setBroadbandAccounts] = useState<BroadbandAccountRecord[]>([]);
  const [broadbandAddVisible, setBroadbandAddVisible] = useState(false);
  const [newBroadbandAccount, setNewBroadbandAccount] = useState('');
  const [newBroadbandName, setNewBroadbandName] = useState('');
  const [shopPage, setShopPage] = useState(1);
  const [shopPageSize, setShopPageSize] = useState(20);

  const broadbandOptions = useMemo(() => {
    const map = new Map<string, BroadbandAccountRecord>();
    broadbandAccounts.forEach(item => {
      const account = String(item.account || '').trim();
      const key = normalizeBroadbandAccount(account);
      if (account && key) map.set(key, { ...item, account });
    });
    // 兼容历史导入：店铺已有宽带但账号库尚未登记时，也纳入下拉候选。
    shops.forEach(shop => {
      const account = String(shop.broadbandAccount || '').trim();
      const key = normalizeBroadbandAccount(account);
      if (!account || !key || map.has(key)) return;
      map.set(key, {
        key: `legacy-${account}`,
        account,
        name: String(shop.broadbandName || '').trim(),
      });
    });
    return Array.from(map.values()).sort((a, b) => a.account.localeCompare(b.account, 'zh-CN'));
  }, [broadbandAccounts, shops]);

  const broadbandConflictKeys = useMemo(() => new Set(
    shops
      .filter(shop => isBroadbandCompanyConflict(shop, shops))
      .map(shop => shop.key),
  ), [shops]);

  // 自定义平台
  const [customPlatforms, setCustomPlatforms] = useState<{ name: string; color: string; abbr: string }[]>([]);
  useEffect(() => {
    try { setCustomPlatforms(JSON.parse(localStorage.getItem(platformKey) || '[]')); } catch { setCustomPlatforms([]); }
  }, [platformKey]);
  const allPlatforms = useMemo(() => [...PLATFORMS, ...customPlatforms], [customPlatforms]);
  const [platformAddVisible, setPlatformAddVisible] = useState(false);
  const [newPlatformName, setNewPlatformName] = useState('');

  // 编辑弹窗
  const [editVisible, setEditVisible] = useState(false);

  // 品牌台账数据（合并授权品牌台账 + 自有品牌台账，去重后扁平显示）
  const [brandOptions, setBrandOptions] = useState<{ value: string; label: string }[]>([]);
  const refreshBrandOptions = useCallback(() => {
    const ownBrands: { brandName?: string }[] = (() => { try { return JSON.parse(localStorage.getItem(`brandauth_own_${owner}`) || '[]'); } catch { return []; } })();
    const authLedger: { brandName?: string }[] = (() => { try { return JSON.parse(localStorage.getItem(`brandauth_auth_brandledger_${owner}`) || '[]'); } catch { return []; } })();
    const allNames = new Set<string>();
    [...ownBrands.map(b => b.brandName), ...authLedger.map(b => b.brandName)]
      .filter(Boolean).forEach(n => allNames.add(n!.trim()));
    setBrandOptions(Array.from(allNames).map(n => ({ value: n, label: n })));
  }, [owner]);
  // 弹窗打开时刷新品牌数据
  useEffect(() => { if (editVisible) refreshBrandOptions(); }, [editVisible, refreshBrandOptions]);
  // 监听其他页面的数据变更，实时更新
  useEffect(() => {
    const onSync = () => refreshBrandOptions();
    window.addEventListener('sync-data-updated', onSync);
    return () => window.removeEventListener('sync-data-updated', onSync);
  }, [refreshBrandOptions]);
  // 初始化时加载一次
  useEffect(() => { refreshBrandOptions(); }, [refreshBrandOptions]);
  const [editingShop, setEditingShop] = useState<ShopInfo | null>(null);
  const [formName, setFormName] = useState('');
  const [formId, setFormId] = useState('');
  const [formPlatform, setFormPlatform] = useState('');
  const [formBrand, setFormBrand] = useState('');
  const [formCompany, setFormCompany] = useState('');
  const [formBroadbandAccount, setFormBroadbandAccount] = useState('');
  const [formBroadbandName, setFormBroadbandName] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formPerson, setFormPerson] = useState('');
  const [formRemark, setFormRemark] = useState('');
  const [formPassword, setFormPassword] = useState('');

  // 退店申请：与店铺记录一起保存，保证多浏览器同步和后续审计。
  const [deStoreVisible, setDeStoreVisible] = useState(false);
  const [deStoreTarget, setDeStoreTarget] = useState<ShopInfo | null>(null);
  const [deStoreAppliedAt, setDeStoreAppliedAt] = useState<Dayjs | null>(null);
  const [deStoreExpectedAt, setDeStoreExpectedAt] = useState<Dayjs | null>(null);
  const [deStoreScreenshot, setDeStoreScreenshot] = useState('');
  const [deStoreScreenshotId, setDeStoreScreenshotId] = useState('');
  const [deStoreRefundAccountKey, setDeStoreRefundAccountKey] = useState('');
  const [deStoreBankAccounts, setDeStoreBankAccounts] = useState<any[]>([]);
  const [deStoreSubmitting, setDeStoreSubmitting] = useState(false);
  const [deStoreUploading, setDeStoreUploading] = useState(false);
  const [deStoreCompleteTarget, setDeStoreCompleteTarget] = useState<ShopInfo | null>(null);
  const [deStoreCompleting, setDeStoreCompleting] = useState(false);
  const deStoreBankLoadSeq = useRef(0);

  const refreshDeStoreBankAccounts = useCallback(() => {
    const seq = ++deStoreBankLoadSeq.current;
    const apply = (list: any[]) => {
      if (seq === deStoreBankLoadSeq.current && Array.isArray(list)) setDeStoreBankAccounts(list);
    };
    apply(readLocalBankAccounts(owner));
    void loadBankAccountsAsync(owner).then(apply).catch(() => { /* 保留本地候选 */ });
    void readFreshDataset(financeBankAccountKey).then(raw => {
      if (!raw) return;
      try { apply(JSON.parse(raw)); } catch { /* 保留本地候选 */ }
    }).catch(() => { /* 保留本地候选 */ });
  }, [owner, financeBankAccountKey]);

  const deStoreBankOptions = useMemo(
    () => buildBankAccountOptions(deStoreBankAccounts, bankAccountUniqueValue),
    [deStoreBankAccounts],
  );

  // 店铺管理负责人设置：名单存 { username, view, edit }；主账号始终全权；名单为空全员可见可编辑；
  // 查看=可看全部店铺（组长另可见本组组员店铺）；编辑=可编辑他人数据；仅查看者只能操作自己负责的店铺
  const [shopManagerPerms, setShopManagerPerms] = useState<ShopManagerPerm[]>(() => loadShopManagerPerms(owner));
  const [managerModalVisible, setManagerModalVisible] = useState(false);
  const [managerDraft, setManagerDraft] = useState<ShopManagerPerm[]>([]);
  const isAdmin = isShopScopeAdmin();
  const tenantUserOptions = useMemo(() => loadTenantUsers().map((u: any) => ({ value: u.username, label: tenantUserDisplayName(u) || u.username })), []);
  const managerDisplayNames = () => shopManagerPerms.map(p => {
    const u = loadTenantUsers().find((x: any) => x.username === p.username);
    return ((u && tenantUserDisplayName(u)) || p.username) + (p.view ? '' : '(无查看)') + (p.edit ? '' : '(无编辑)');
  }).join('、') || '未设置（所有账号可见可编辑全部）';

  // 搜索
  const [searchShopName, setSearchShopName] = useState('');
  const [searchShopNo, setSearchShopNo] = useState('');
  const [searchCompanyName, setSearchCompanyName] = useState('');
  const [searchPerson, setSearchPerson] = useState('');
  const [searchPhone, setSearchPhone] = useState('');
  const [searchPlatform, setSearchPlatform] = useState('');
  // 已应用的搜索条件（点击查询后才生效）
  const [appliedSearch, setAppliedSearch] = useState({ shopName: '', shopNo: '', companyName: '', person: '', phone: '', platform: '' });
  const handleSearch = useCallback(() => {
    // 查询时自动刷新表单数据（本地+服务端拉取）
    reloadAfterPull(reload, refreshKeys);
    setAppliedSearch({
      shopName: searchShopName,
      shopNo: searchShopNo,
      companyName: searchCompanyName,
      person: searchPerson,
      phone: searchPhone,
      platform: searchPlatform,
    });
  }, [searchShopName, searchShopNo, searchCompanyName, searchPerson, searchPhone, searchPlatform, refreshKeys]);
  const handleReset = useCallback(() => {
    setSearchShopName(''); setSearchShopNo(''); setSearchCompanyName('');
    setSearchPerson(''); setSearchPhone(''); setSearchPlatform('');
    setAppliedSearch({ shopName: '', shopNo: '', companyName: '', person: '', phone: '', platform: '' });
  }, []);

  // 新增平台
  const handlePlatformAdd = useCallback(() => {
    const name = newPlatformName.trim();
    if (!name) { message.warning('请输入平台名称'); return; }
    // 检查是否已存在
    if (allPlatforms.find(p => p.name === name)) {
      message.warning(`平台“${name}”已存在`);
      setFormPlatform(name);
      setPlatformAddVisible(false);
      setNewPlatformName('');
      return;
    }
    const abbr = name.charAt(0);
    const colorIdx = name.split('').reduce((s, c) => s + c.charCodeAt(0), 0) % PLATFORM_COLORS.length;
    const color = PLATFORM_COLORS[colorIdx];
    const newPlatform = { name, color, abbr };
    const updated = [...customPlatforms, newPlatform];
    setCustomPlatforms(updated);
    localStorage.setItem(platformKey, JSON.stringify(updated));
    setFormPlatform(name);
    setPlatformAddVisible(false);
    setNewPlatformName('');
    message.success(`平台“${name}”已添加`);
  }, [newPlatformName, allPlatforms, customPlatforms, platformKey]);

  // 营业执照新增弹窗
  const [licenseAddVisible, setLicenseAddVisible] = useState(false);
  const [licFormName, setLicFormName] = useState('');
  const [licFormTaxpayerCode, setLicFormTaxpayerCode] = useState('');
  const [licFormCompanyType, setLicFormCompanyType] = useState<string>('');
  const [licFormRemark, setLicFormRemark] = useState('');
  const [licFormImage, setLicFormImage] = useState('');
  const [licenseSaving, setLicenseSaving] = useState(false);

  const handleLicenseSave = useCallback(async () => {
    if (licenseSaving) return;
    const companyName = licFormName.trim();
    if (!companyName) { message.warning('请输入公司名称'); return; }
    setLicenseSaving(true);
    try {
      let list: any[] = [];
      const freshRaw = await readFreshDataset(licenseKey).catch(() => null);
      try {
        const parsed = JSON.parse(freshRaw ?? localStorage.getItem(licenseKey) ?? '[]');
        if (Array.isArray(parsed)) list = parsed;
      } catch { list = []; }
      if (list.some(item => isBusinessLicenseDataImage(item?.image))) {
        list = (await migrateBusinessLicenseImages(list, { strict: true })).list;
      }

      const recordKey = `bl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let image = licFormImage;
      let imageId = '';
      if (isBusinessLicenseDataImage(image)) {
        const uploaded = await uploadBusinessLicenseImage(image, { recordKey, companyName });
        image = uploaded.url;
        imageId = uploaded.imageId;
      }

      const newRecord = {
        key: recordKey,
        companyName,
        taxpayerCode: licFormTaxpayerCode.trim(),
        companyType: licFormCompanyType,
        accountingCompany: '',
        remark: licFormRemark.trim(),
        image,
        imageId,
        createdAt: new Date().toLocaleString('zh-CN'),
      };
      list.push(newRecord);
      const json = JSON.stringify(list);
      safeSetItem(licenseKey, json);
      safeSetItem(`${licenseKey}_ts`, String(Date.now()));
      saveDataset(licenseKey, json);
      void flushDatasetUploadAsync(licenseKey, json).catch(() => false);
      // 刷新公司名称列表并自动选中新公司
      setCompanyNames(list.map((l: any) => l.companyName).filter(Boolean));
      setFormCompany(companyName);
      setLicenseAddVisible(false);
      setLicFormName(''); setLicFormTaxpayerCode(''); setLicFormCompanyType('');
      setLicFormRemark(''); setLicFormImage('');
      message.success('营业执照已添加，已自动选择该公司');
    } catch (err: any) {
      message.error(err?.message || '营业执照保存失败');
    } finally {
      setLicenseSaving(false);
    }
  }, [licenseKey, licFormName, licFormTaxpayerCode, licFormCompanyType, licFormRemark, licFormImage, licenseSaving]);

  const saveBroadbandCatalog = useCallback(async (list: BroadbandAccountRecord[]) => {
    const json = JSON.stringify(list);
    safeSetItem(broadbandStorageKey, json);
    safeSetItem(`${broadbandStorageKey}_ts`, String(Date.now()));
    saveDataset(broadbandStorageKey, json);
    setBroadbandAccounts(list);
    await flushDatasetUploadAsync(broadbandStorageKey, json).catch(() => false);
  }, [broadbandStorageKey]);

  const handleBroadbandAdd = useCallback(async () => {
    const account = newBroadbandAccount.trim();
    const name = newBroadbandName.trim();
    if (!account) { message.warning('请输入宽带账号'); return; }
    if (!name) { message.warning('请输入宽带名称'); return; }
    const normalized = normalizeBroadbandAccount(account);
    const existing = broadbandOptions.find(item =>
      normalizeBroadbandAccount(item.account) === normalized);
    if (existing) {
      setFormBroadbandAccount(existing.account);
      setFormBroadbandName(existing.name || '');
      setBroadbandAddVisible(false);
      message.warning('该宽带账号已存在，已自动选择');
      return;
    }
    const next = [...broadbandAccounts, {
      key: `broadband-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      account,
      name,
    }];
    await saveBroadbandCatalog(next);
    setFormBroadbandAccount(account);
    setFormBroadbandName(name);
    setBroadbandAddVisible(false);
    setNewBroadbandAccount('');
    setNewBroadbandName('');
    message.success('宽带账号已新增并选中');
  }, [newBroadbandAccount, newBroadbandName, broadbandOptions, broadbandAccounts, saveBroadbandCatalog]);

  // 导入弹窗
  const [importVisible, setImportVisible] = useState(false);
  const [importMode, setImportMode] = useState<'add' | 'update'>('add');
  const [matchField, setMatchField] = useState('shopName');
  const [importData, setImportData] = useState<any[]>([]);
  const [importFileName, setImportFileName] = useState('');

  // 负责人选择弹窗
  const [personPickerVisible, setPersonPickerVisible] = useState(false);
  const [accounts, setAccounts] = useState<any[]>([]);

  // 店铺手机号选择弹窗（数据来自 店铺管理 → 手机号列表）
  const [phonePickerVisible, setPhonePickerVisible] = useState(false);
  const [phonePickerSearch, setPhonePickerSearch] = useState('');
  const [phoneDetailShop, setPhoneDetailShop] = useState<ShopInfo | null>(null);
  const [phoneList, setPhoneList] = useState<ShopPhoneRecord[]>(() => readShopPhoneList(owner));
  const loadPhoneList = useCallback(() => {
    setPhoneList(readShopPhoneList(owner));
    void readFreshDataset(phoneListKey).then(raw => {
      if (raw) setPhoneList(parseShopPhoneList(raw));
    }).catch(() => { /* 保留本地缓存 */ });
  }, [owner, phoneListKey]);
  useEffect(() => { loadPhoneList(); }, [loadPhoneList]);

  const filteredPhoneList = useMemo(() => {
    const q = phonePickerSearch.trim().toLowerCase();
    if (!q) return phoneList;
    return phoneList.filter(item =>
      [item.phone, item.user, item.remark, item.phoneOwner]
        .join(' ')
        .toLowerCase()
        .includes(q));
  }, [phoneList, phonePickerSearch]);

  const phoneDetailKey = phoneDetailShop ? normalizeShopPhone(phoneDetailShop.shopPhone) : '';
  const phoneDetailRecord = useMemo(() => {
    if (!phoneDetailKey) return null;
    return phoneList.find(item => normalizeShopPhone(item.phone) === phoneDetailKey) || null;
  }, [phoneDetailKey, phoneList]);
  const phoneDetailUsageShops = useMemo(() => {
    if (!phoneDetailKey) return [];
    return scopeShops(owner, shops)
      .filter(shop => normalizeShopPhone(shop.shopPhone) === phoneDetailKey);
  }, [owner, phoneDetailKey, shops]);

  const currentPhoneShopCount = useMemo(() => {
    const normalized = normalizeShopPhone(formPhone);
    if (!normalized) return 0;
    return shops.filter(shop => normalizeShopPhone(shop.shopPhone) === normalized).length;
  }, [formPhone, shops]);

  // 加载账号列表
  const loadAccounts = useCallback(() => {
    try {
      const data = JSON.parse(localStorage.getItem(`accounts_${owner}`) || '[]');
      // 负责人不可选主账号（系统管理员）：排除主账号，仅子账号可作为店铺负责人
      setAccounts(data.filter((a: any) => a.status !== 'disabled' && a.accountType !== '主账号'));
    } catch { setAccounts([]); }
  }, [owner]);
  useEffect(() => { loadAccounts(); }, [loadAccounts]);

  // ===================== 数据加载 =====================
  const reload = useCallback(() => {
    try { setShops(JSON.parse(localStorage.getItem(storageKey) || '[]')); } catch { setShops([]); }
    setPhoneList(readShopPhoneList(owner));
    try {
      const list = JSON.parse(localStorage.getItem(broadbandStorageKey) || '[]');
      setBroadbandAccounts(Array.isArray(list) ? list.filter(item => item && item.account) : []);
    } catch { setBroadbandAccounts([]); }
    try {
      const licenses = JSON.parse(localStorage.getItem(licenseKey) || '[]');
      setCompanyNames(Array.isArray(licenses)
        ? Array.from(new Set<string>(licenses.map((l: any) => String(l.companyName || '').trim()).filter(Boolean)))
        : []);
    } catch { setCompanyNames([]); }
    // localStorage 被配额清理后，店铺列表仍可能完整保存在 IndexedDB 主存。
    void readFreshDataset(storageKey).then(raw => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setShops(parsed);
      } catch { /* 保留同步缓存显示 */ }
    }).catch(() => { /* 保留同步缓存显示 */ });
    void readFreshDataset(phoneListKey).then(raw => {
      if (raw) setPhoneList(parseShopPhoneList(raw));
    }).catch(() => { /* 保留同步缓存显示 */ });
    void readFreshDataset(broadbandStorageKey).then(raw => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setBroadbandAccounts(parsed.filter(item => item && item.account));
      } catch { /* 保留同步缓存显示 */ }
    }).catch(() => { /* 保留同步缓存显示 */ });
    const seq = ++licenseReloadSeq.current;
    const applyLicenseNames = (raw: string | null): string[] => {
      if (!raw) return [];
      try {
        const licenses = JSON.parse(raw);
        return Array.isArray(licenses)
          ? Array.from(new Set<string>(
            licenses.map((l: any) => String(l.companyName || '').trim()).filter(Boolean),
          ))
          : [];
      } catch { return []; }
    };
    void readFreshDataset(licenseKey).then(async raw => {
      if (seq !== licenseReloadSeq.current) return;
      let names = applyLicenseNames(raw);
      if (names.length === 0) {
        const idb = await loadDataset(licenseKey).catch(() => null);
        if (seq === licenseReloadSeq.current && idb?.json) names = applyLicenseNames(idb.json);
      }
      if (seq === licenseReloadSeq.current && names.length > 0) setCompanyNames(names);
    }).catch(() => { /* 保留当前公司列表 */ });
  }, [storageKey, phoneListKey, broadbandStorageKey, licenseKey, owner]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    const onSync = () => reload();
    window.addEventListener('sync-data-updated', onSync);
    window.addEventListener('focus', onSync);
    return () => {
      window.removeEventListener('sync-data-updated', onSync);
      window.removeEventListener('focus', onSync);
    };
  }, [reload]);

  const saveShops = async (list: ShopInfo[]): Promise<boolean> => {
    const json = JSON.stringify(list);
    safeSetItem(storageKey, json);
    safeSetItem(`${storageKey}_ts`, String(Date.now()));
    saveDataset(storageKey, json);
    setShops(list);
    // 店铺列表是多人共用的整表数据，保存后立即等待服务器确认，不再等后台 60 秒轮询。
    return flushDatasetUploadAsync(storageKey, json).catch(() => false);
  };

  const latestShopsAfterPull = async (): Promise<ShopInfo[]> => {
    await reloadAfterPull(reload, [storageKey]).catch(() => 0);
    try {
      const parsed = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(parsed)) return parsed;
    } catch { /* 使用当前内存数据 */ }
    return shops;
  };

  const openDeStoreApply = useCallback((shop: ShopInfo) => {
    if (!canEditShopData(owner, shop.person)) {
      message.warning('仅店铺负责人或具备编辑权限的账号可申请退店');
      return;
    }
    if (!canApplyDeStore(shop)) {
      message.info(shop.deStoreStatus === 'completed' ? '该店铺已完成退店' : '该店铺已在退店中');
      return;
    }
    setDeStoreTarget(shop);
    setDeStoreAppliedAt(dayjs());
    setDeStoreExpectedAt(null);
    setDeStoreScreenshot('');
    setDeStoreScreenshotId('');
    setDeStoreRefundAccountKey('');
    refreshDeStoreBankAccounts();
    setDeStoreVisible(true);
  }, [owner, refreshDeStoreBankAccounts]);

  const handleDeStoreScreenshot = useCallback(async (file: File): Promise<false> => {
    if (!deStoreTarget) return false;
    setDeStoreUploading(true);
    try {
      const uploaded = await attachImageToRecord(file, {
        name: `退店截图-${deStoreTarget.shopName}`,
        tags: ['店铺退店', '退店截图'],
        module: 'shop-management',
        moduleLabel: '店铺管理',
        childKey: 'shop-list',
        childLabel: '店铺列表',
        recordKey: deStoreTarget.key,
        recordName: deStoreTarget.shopName,
        field: 'deStoreScreenshot',
      });
      setDeStoreScreenshot(uploaded.url);
      setDeStoreScreenshotId(uploaded.imageId);
      message.success('退店截图已上传');
    } catch (err) {
      message.error(`退店截图上传失败：${(err as Error).message || '请检查网络后重试'}`);
    } finally {
      setDeStoreUploading(false);
    }
    return false;
  }, [deStoreTarget]);

  const handleDeStorePasteClipboard = useCallback(async (): Promise<void> => {
    if (!deStoreTarget || deStoreUploading) return;
    const result = await readClipboardImage();
    if (!result.ok) {
      message.warning(clipboardImageFailureText(result.reason));
      return;
    }
    const type = result.blob.type || 'image/png';
    const ext = type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    const file = result.blob instanceof File
      ? result.blob
      : new File([result.blob], `退店截图-${Date.now()}.${ext}`, { type });
    await handleDeStoreScreenshot(file);
  }, [deStoreTarget, deStoreUploading, handleDeStoreScreenshot]);

  const handleDeStorePasteEvent = useCallback((event: React.ClipboardEvent<HTMLDivElement>) => {
    const file = imageFileFromPasteEvent(event);
    if (!file) return;
    event.preventDefault();
    void handleDeStoreScreenshot(file);
  }, [handleDeStoreScreenshot]);

  const handleDeStoreApply = async () => {
    if (!deStoreTarget || !deStoreAppliedAt || !deStoreExpectedAt) {
      message.warning('请填写申请时间和预计退店完成时间');
      return;
    }
    if (deStoreExpectedAt.isBefore(deStoreAppliedAt, 'minute')) {
      message.warning('预计退店完成时间不能早于申请时间');
      return;
    }
    if (!deStoreScreenshot) {
      message.warning('请上传退店截图');
      return;
    }
    const bankAccount = findBankAccountByKey(deStoreBankAccounts, deStoreRefundAccountKey)
      || deStoreBankAccounts.find((account, index) =>
        bankAccountUniqueValue(account, index) === deStoreRefundAccountKey);
    if (!bankAccount) {
      message.warning('请选择保证金退回账户');
      return;
    }

    setDeStoreSubmitting(true);
    try {
      const latest = await latestShopsAfterPull();
      const index = latest.findIndex(shop => shop.key === deStoreTarget.key);
      if (index < 0) {
        message.error('店铺已不存在或已被其他账号删除，请刷新列表');
        return;
      }
      if (!canApplyDeStore(latest[index])) {
        message.warning('店铺退店状态已发生变化，请刷新后重试');
        return;
      }
      const updated = [...latest];
      updated[index] = {
        ...updated[index],
        deStoreStatus: 'applying',
        deStoreAppliedAt: deStoreAppliedAt.toISOString(),
        deStoreExpectedCompleteAt: deStoreExpectedAt.toISOString(),
        deStoreScreenshot,
        deStoreScreenshotId,
        deStoreRefundAccount: deStoreRefundAccountSnapshotOf(bankAccount),
        deStoreAppliedBy: getCurrentUsername(),
        updatedAt: Date.now(),
      };
      const synced = await saveShops(updated);
      setDeStoreVisible(false);
      setDeStoreTarget(null);
      if (synced) message.success('退店申请已提交并同步到服务器');
      else message.warning('退店申请已保存到本机，服务器同步暂未成功，系统会自动重试', 6);
    } catch (err) {
      message.error(`退店申请保存失败：${(err as Error).message || '请稍后重试'}`);
    } finally {
      setDeStoreSubmitting(false);
    }
  };

  const handleCompleteDeStore = async (): Promise<void> => {
    const shop = deStoreCompleteTarget;
    if (!shop || deStoreCompleting) return;
    const editable = canEditShopData(owner, shop.person);
    const allowed = canFn(permScope, shopMenuKey, 'complete-de-store');
    if (!canCompleteDeStore(shop, allowed, editable)) {
      message.warning('没有完成退店权限，或该店铺当前不处于退店中');
      setDeStoreCompleteTarget(null);
      return;
    }
    setDeStoreCompleting(true);
    try {
      const latest = await latestShopsAfterPull();
      const index = latest.findIndex(item => item.key === shop.key);
      if (index < 0) {
        message.error('店铺已不存在或已被其他账号删除，请刷新列表');
        setDeStoreCompleteTarget(null);
        return;
      }
      if (!isDeStoreApplying(latest[index])) {
        message.warning('店铺退店状态已发生变化，请刷新后重试');
        setDeStoreCompleteTarget(null);
        return;
      }
      const updated = [...latest];
      updated[index] = {
        ...updated[index],
        deStoreStatus: 'completed',
        deStoreCompletedAt: new Date().toISOString(),
        deStoreCompletedBy: getCurrentUsername(),
        updatedAt: Date.now(),
      };
      const synced = await saveShops(updated);
      setDeStoreCompleteTarget(null);
      if (synced) message.success('退店已完成，现已允许删除该店铺');
      else message.warning('退店完成状态已保存到本机，服务器同步暂未成功，系统会自动重试', 6);
    } catch (err) {
      message.error(`完成退店失败：${(err as Error)?.message || '请稍后重试'}`);
    } finally {
      setDeStoreCompleting(false);
    }
  };

  // ===================== CRUD =====================
  const resetForm = () => {
    setFormName(''); setFormId(''); setFormPlatform(''); setFormCompany('');
    setFormBroadbandAccount(''); setFormBroadbandName('');
    setFormPhone(''); setFormPerson(''); setFormRemark(''); setFormPassword('');
  };

  const openAdd = () => {
    reloadAfterPull(reload, [licenseKey]);
    setEditingShop(null);
    resetForm();
    setEditVisible(true);
  };

  const openEdit = (shop: ShopInfo) => {
    reloadAfterPull(reload, [licenseKey]);
    setEditingShop(shop);
    setFormName(shop.shopName);
    setFormId(shop.accountId);
    setFormPlatform(shop.platform || '');
    setFormBrand(shop.brand || '');
    setFormCompany(shop.companyName || '');
    setFormBroadbandAccount(shop.broadbandAccount || '');
    setFormBroadbandName(shop.broadbandName || '');
    setFormPhone(shop.shopPhone || '');
    setFormPerson(resolveShopPersonUsername(owner, shop.person));
    setFormRemark(shop.remark || '');
    setFormPassword(shop.shopPassword || '');
    setEditVisible(true);
  };

  const handleSave = async () => {
    if (!formName.trim()) { message.warning('请输入店铺名称'); return; }
    const list = [...shops];
    const nowTs = Date.now();
    const data = {
      shopName: formName.trim(),
      accountId: formId.trim(),
      platform: formPlatform,
      brand: formBrand.trim(),
      companyName: formCompany,
      broadbandAccount: formBroadbandAccount.trim(),
      broadbandName: formBroadbandName.trim(),
      shopPhone: formPhone.trim(),
      person: resolveShopPersonUsername(owner, formPerson),
      remark: formRemark.trim(),
      shopPassword: formPassword.trim(),
      updatedAt: nowTs,
    };
    // 店铺名称重复检查
    const dupName = list.find(s => s.shopName === data.shopName && (!editingShop || s.key !== editingShop.key));
    if (dupName) { message.warning(`店铺名称“${data.shopName}”已存在，请勿重复添加`); return; }
    // ERP店铺ID重复检查
    if (data.accountId) {
      const dupId = list.find(s => s.accountId === data.accountId && (!editingShop || s.key !== editingShop.key));
      if (dupId) { message.warning(`ERP店铺ID“${data.accountId}”已存在，请勿重复添加`); return; }
    }
    if (editingShop) {
      const idx = list.findIndex(s => s.key === editingShop.key);
      if (idx >= 0) list[idx] = { ...list[idx], ...data };
    } else {
      list.push({ key: `shop-${nowTs}`, ...data, createdAt: new Date().toLocaleString('zh-CN') });
    }
    const synced = await saveShops(list);
    setEditVisible(false);
    if (synced) message.success(editingShop ? '店铺已更新并同步到服务器' : '店铺已添加并同步到服务器');
    else message.warning('店铺已保存到本机，服务器同步暂未成功，系统会自动重试', 6);
  };

  const handleDelete = async (key: string) => {
    const latest = await latestShopsAfterPull();
    const target = latest.find(s => s.key === key);
    if (!target || !canDeleteShop(owner, target.person)) {
      message.warning('仅店铺负责人可删除该店铺');
      return;
    }
    if (!canDeleteShopAfterDeStore(target)) {
      message.warning('仅完成退店后可删除店铺');
      return;
    }
    declareShrink(storageKey, [key]);
    const synced = await saveShops(latest.filter(s => s.key !== key));
    if (synced) message.success('店铺已删除并同步到服务器');
    else message.warning('店铺已从本机删除，服务器同步暂未成功，系统会自动重试', 6);
  };

  // ===================== 导入功能 =====================
  const MATCH_FIELD_OPTIONS = [
    { label: '店铺名称', value: 'shopName' },
    { label: 'ERP店铺ID', value: 'accountId' },
    { label: '店铺手机号', value: 'shopPhone' },
  ];

  const FIELD_MAP: Record<string, keyof ShopInfo> = {
    '店铺名称': 'shopName', 'ERP店铺ID': 'accountId', '所属平台': 'platform',
    '品牌': 'brand', '公司名称': 'companyName', '店铺手机号': 'shopPhone', '负责人': 'person',
    '宽带账号': 'broadbandAccount', '宽带名称': 'broadbandName',
    '备注': 'remark', '店铺登入密码': 'shopPassword',
  };

  const handleImportFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const wb = XLSX.read(data, { type: 'array' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows: any[] = XLSX.utils.sheet_to_json(ws, { defval: '' });
        if (rows.length === 0) { message.warning('文件中没有数据'); return; }
        // 映射中文表头到字段名
        const mapped = rows.map(row => {
          const item: any = {};
          Object.entries(row).forEach(([key, val]) => {
            const field = FIELD_MAP[key.trim()] || key.trim();
            item[field] = String(val ?? '').trim();
          });
          return item;
        });
        setImportData(mapped);
        setImportFileName(file.name);
        message.success(`解析成功，共 ${mapped.length} 条数据`);
      } catch (err) {
        message.error('文件解析失败：' + (err as Error).message);
      }
    };
    reader.readAsArrayBuffer(file);
    return false;
  };

  const handleImportConfirm = async () => {
    if (importData.length === 0) { message.warning('请先选择要导入的文件'); return; }
    const list = [...shops];
    let added = 0, updated = 0;

    if (importMode === 'add') {
      importData.forEach(row => {
        if (!row.shopName) { return; }
        // 店铺名称重复检查
        const dupName = list.find(s => s.shopName === row.shopName);
        if (dupName) { return; }
        // ERP店铺ID重复检查
        if (row.accountId) {
          const dupId = list.find(s => s.accountId === row.accountId);
          if (dupId) { return; }
        }
        list.push({
          key: `shop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          shopName: row.shopName || '',
          accountId: row.accountId || '',
          platform: row.platform || '',
          brand: row.brand || '',
          companyName: row.companyName || '',
          broadbandAccount: row.broadbandAccount || '',
          broadbandName: row.broadbandName || '',
          shopPhone: row.shopPhone || '',
          person: resolveShopPersonUsername(owner, row.person || ''),
          remark: row.remark || '',
          shopPassword: row.shopPassword || '',
          createdAt: new Date().toLocaleString('zh-CN'),
          updatedAt: Date.now(),
        });
        added++;
      });
    } else {
      // 导入更新
      importData.forEach(row => {
        const matchVal = String(row[matchField] || '').trim();
        if (!matchVal) return;
        const idx = list.findIndex(s => String(s[matchField as keyof ShopInfo] || '').trim() === matchVal);
        if (idx >= 0) {
          const updates: any = {};
          Object.entries(row).forEach(([k, v]) => {
            if (k !== 'key' && k !== 'createdAt' && v !== '') {
              updates[k] = k === 'person' ? resolveShopPersonUsername(owner, String(v || '')) : v;
            }
          });
          list[idx] = { ...list[idx], ...updates, updatedAt: Date.now() };
          updated++;
        }
      });
    }
    const synced = await saveShops(list);
    setImportVisible(false);
    setImportData([]);
    setImportFileName('');
    if (importMode === 'add') {
      const skipped = importData.length - added;
      if (skipped > 0) {
        message.info(`导入完成：新增 ${added} 家店铺，跳过 ${skipped} 条（店铺名称或ERP店铺ID重复）${synced ? '，已同步到服务器' : '，服务器同步将在后台重试'}`);
      } else {
        message.success(`新增 ${added} 家店铺${synced ? '并同步到服务器' : '，服务器同步将在后台重试'}`);
      }
    } else {
      message.success(`更新 ${updated} 家店铺${synced ? '并同步到服务器' : '，服务器同步将在后台重试'}`);
    }
  };

  // ===================== 过滤 =====================
  const filteredShops = useMemo(() => {
    let list = scopeShops(owner, shops);
    const s = appliedSearch;
    if (s.shopName.trim()) {
      const q = s.shopName.toLowerCase();
      list = list.filter(r => r.shopName.toLowerCase().includes(q));
    }
    if (s.shopNo.trim()) {
      const q = s.shopNo.toLowerCase();
      list = list.filter(r => r.accountId.toLowerCase().includes(q));
    }
    if (s.companyName.trim()) {
      const q = s.companyName.toLowerCase();
      list = list.filter(r => (r.companyName || '').toLowerCase().includes(q));
    }
    if (s.person.trim()) {
      const q = s.person.toLowerCase();
      list = list.filter(r =>
        (r.person || '').toLowerCase().includes(q) ||
        resolveShopPersonDisplayName(owner, r.person).toLowerCase().includes(q)
      );
    }
    if (s.phone.trim()) {
      const q = s.phone.toLowerCase();
      list = list.filter(r => (r.shopPhone || '').toLowerCase().includes(q));
    }
    if (s.platform.trim()) {
      const q = s.platform.toLowerCase();
      list = list.filter(r => (r.platform || '').toLowerCase().includes(q));
    }
    return list;
  }, [owner, shops, appliedSearch]);

  // 列宽拖拽调整
  const { wrapColumns } = useResizableColumns<ShopInfo>(`colWidths_shopList_${owner}`);

  // ===================== 表格列 =====================
  const columns: ColumnsType<ShopInfo> = [
    { title: '序号', key: 'seq', width: 60, align: 'center' as const, fixed: 'left' as const,
      render: (_: any, __: any, index: number) => <Text type="secondary">{(shopPage - 1) * shopPageSize + index + 1}</Text> },
    { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', width: 210, fixed: 'left' as const, align: 'left' as const,
      render: (v: string, r: ShopInfo) => (
        <span className="shop-name-de-store-wrap">
          <Text strong><ShopOutlined style={{ marginRight: 6, color: PRIMARY }} />{v}</Text>
          {isDeStoreApplying(r) && (
            <Tooltip title={(
              <div style={{ lineHeight: 1.8 }}>
                <div>申请时间：{r.deStoreAppliedAt ? dayjs(r.deStoreAppliedAt).format('YYYY-MM-DD HH:mm') : '—'}</div>
                <div>预计完成：{r.deStoreExpectedCompleteAt ? dayjs(r.deStoreExpectedCompleteAt).format('YYYY-MM-DD HH:mm') : '—'}</div>
              </div>
            )}>
              <span style={{ color: '#ff4d4f', fontWeight: 700, marginLeft: 6, whiteSpace: 'nowrap' }}>退店中</span>
            </Tooltip>
          )}
          {canApplyDeStore(r) && canEditShopData(owner, r.person) && (
            <Button
              className="shop-de-store-apply"
              type="link"
              size="small"
              onClick={() => openDeStoreApply(r)}
            >申请退店</Button>
          )}
        </span>
      ) },
    { title: 'ERP店铺ID', dataIndex: 'accountId', key: 'accountId', width: 130, align: 'left' as const,
      render: (v: string) => v ? <Tag>{v}</Tag> : <Text type="secondary">—</Text> },
    { title: '所属平台', dataIndex: 'platform', key: 'platform', width: 140,
      render: (v: string) => v ? <PlatformBadge name={v} extraPlatforms={customPlatforms} /> : <Text type="secondary">—</Text> },
    { title: '品牌', dataIndex: 'brand', key: 'brand', width: 120,
      render: (v: string) => v ? <Tag color="purple">{v}</Tag> : <Text type="secondary">—</Text> },
    { title: '公司名称', dataIndex: 'companyName', key: 'companyName', width: 150,
      onCell: (r: ShopInfo) => {
        const conflict = broadbandConflictKeys.has(r.key);
        return conflict ? {
          style: { background: '#fff1f0' },
          title: '该宽带账号同时关联了不同公司，请核对',
        } : {};
      },
      render: (v: string, r: ShopInfo) => {
        const conflict = broadbandConflictKeys.has(r.key);
        const content = v || <Text type="secondary">—</Text>;
        return conflict
          ? <Tooltip title="该宽带账号同时关联了不同公司，请核对"><span style={{ fontWeight: 600 }}>{content}</span></Tooltip>
          : content;
      } },
    { title: '宽带账号', dataIndex: 'broadbandAccount', key: 'broadbandAccount', width: 150,
      render: (v: string, r: ShopInfo) => v ? (
        <div>
          <Text strong>{v}</Text>
          <div><Text type="secondary" style={{ fontSize: 11 }}>{r.broadbandName || '—'}</Text></div>
        </div>
      ) : <Text type="secondary">—</Text> },
    { title: '店铺手机号', dataIndex: 'shopPhone', key: 'shopPhone', width: 130,
      render: (v: string, r: ShopInfo) => v ? (
        <Tooltip title="点击查看手机号详细信息">
          <a
            onClick={(e) => {
              e.stopPropagation();
              loadPhoneList();
              setPhoneDetailShop(r);
            }}
            style={{ color: PRIMARY, fontWeight: 500, cursor: 'pointer' }}
          >{v}</a>
        </Tooltip>
      ) : <Text type="secondary">—</Text> },
    { title: '负责人', dataIndex: 'person', key: 'person', width: 100,
      render: (v: string) => resolveShopPersonDisplayName(owner, v) || <Text type="secondary">—</Text> },
    { title: '备注', dataIndex: 'remark', key: 'remark', width: 160, ellipsis: true,
      render: (v: string) => v || <Text type="secondary">—</Text> },
    { title: '店铺登入密码', dataIndex: 'shopPassword', key: 'shopPassword', width: 130,
      render: (v: string) => v ? <Tag color="orange">••••••</Tag> : <Text type="secondary">—</Text> },
    { title: '创建时间', dataIndex: 'createdAt', key: 'createdAt', width: 160 },
    { title: '操作', key: 'action', width: 230, fixed: 'right' as const,
      render: (_: any, r: ShopInfo) => {
        const editable = canEditShopData(owner, r.person);
        const deletable = canDeleteShop(owner, r.person);
        const completeAllowed = canCompleteDeStore(
          r,
          canFn(permScope, shopMenuKey, 'complete-de-store'),
          editable,
        );
        const showDelete = canDeleteShopAfterDeStore(r) && deletable;
        return (
        <Space size="small" wrap>
          <Button type="link" size="small" icon={<EditOutlined />} disabled={!editable} onClick={() => openEdit(r)}>编辑</Button>
          {completeAllowed && (
            <Button
              type="link"
              size="small"
              icon={<CheckCircleOutlined />}
              style={{ color: '#389e0d' }}
              onClick={() => setDeStoreCompleteTarget(r)}
            >完成退店</Button>
          )}
          {showDelete && (
            <Popconfirm title="确认删除此店铺？" description="删除后相关数据不会自动删除"
              onConfirm={() => handleDelete(r.key)} okText="确认" cancelText="取消">
              <Button type="link" size="small" danger icon={<DeleteOutlined />}>删除</Button>
            </Popconfirm>
          )}
        </Space>
        );
      },
    },
  ];

  // 字段级权限：列查看门控（账号管理/分组权限三态编辑器配置；行级查看/编辑以负责人设置为优先）
  const permTick = usePermTick();
  const COL_PERM: Record<string, string> = { shopName: 'shoplist.shopName', accountId: 'shoplist.accountId', platform: 'shoplist.platform', brand: 'shoplist.brand', companyName: 'shoplist.companyName', broadbandAccount: 'shoplist.broadbandAccount', shopPhone: 'shoplist.shopPhone', person: 'shoplist.person', remark: 'shoplist.remark', shopPassword: 'shoplist.shopPassword' };
  const visibleColumns = useMemo(() => columns.filter(c => !COL_PERM[(c as any).dataIndex as string] || canField(SHOP_MENU_KEY, COL_PERM[(c as any).dataIndex as string], 'view')), [columns, permTick]);

  // 弹窗表单字段
  const formFields = [
    { label: '店铺名称', required: true, node: (
      <Input value={formName} onChange={e => setFormName(e.target.value)} placeholder="如：天猫旗舰店、拼多多店铺A" />
    )},
    { label: 'ERP店铺ID', required: false, node: (
      <Input value={formId} onChange={e => setFormId(e.target.value)} placeholder="聚水潭/ERP中的店铺标识（选填）" />
    )},
    { label: '所属平台', required: false, node: (
      <Select value={formPlatform || undefined} onChange={v => setFormPlatform(v || '')} placeholder="请选择所属平台"
        allowClear showSearch filterOption={(input, option) =>
          String((option as any)?.label || '').toLowerCase().includes(input.toLowerCase())
        }
        options={allPlatforms.map(p => ({
          value: p.name, label: p.name,
        }))}
        optionRender={(option) => (
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <PlatformBadge name={String(option.value || '')} extraPlatforms={customPlatforms} />
          </span>
        )}
        dropdownRender={(menu) => (
          <>
            {menu}
            <Divider style={{ margin: '4px 0' }} />
            <div style={{ padding: '4px 8px' }}>
              <Button type="link" icon={<PlusOutlined />} onClick={() => {
                setNewPlatformName('');
                setPlatformAddVisible(true);
              }}>新增平台</Button>
            </div>
          </>
        )}
        style={{ width: '100%' }}
      />
    )},
    { label: '品牌', required: false, node: (
      <AutoComplete value={formBrand} onChange={v => setFormBrand(v)} placeholder="请输入或选择品牌名称"
        options={brandOptions} filterOption={(input, option) =>
          String(option?.label || '').toLowerCase().includes(input.toLowerCase())
        }
        notFoundContent={<div style={{ padding: '8px 4px', color: '#888', fontSize: 12 }}>
          {brandOptions.length === 0
            ? <span>暂无品牌数据，请先在 <Text strong style={{ color: '#1677ff' }}>电商常用 → 品牌管理 → 授权品牌/自有品牌 → 品牌台账</Text> 中添加品牌</span>
            : <span>未找到匹配品牌，可手动输入或前往 <Text strong style={{ color: '#1677ff' }}>品牌管理 → 品牌台账</Text> 添加</span>}
        </div>}
        allowClear style={{ width: '100%' }} />
    )},
    { label: '公司名称', required: false, node: (
      <Select value={formCompany || undefined} onChange={v => setFormCompany(v || '')} placeholder="请选择公司名称"
        allowClear showSearch
        filterOption={(input, option) =>
          String((option as any)?.label || '').toLowerCase().includes(input.toLowerCase())
        }
        options={companyNames.map(n => ({ value: n, label: n }))}
        style={{ width: '100%' }}
        notFoundContent={<Text type="secondary">暂无公司，请点击下方“新增”添加</Text>}
        dropdownRender={(menu) => (
          <>
            {menu}
            <Divider style={{ margin: '4px 0' }} />
            <div style={{ padding: '4px 8px' }}>
              <Button type="link" icon={<PlusOutlined />} onClick={() => {
                setLicFormName(''); setLicFormTaxpayerCode(''); setLicFormCompanyType('');
                setLicFormRemark(''); setLicFormImage('');
                setLicenseAddVisible(true);
              }}>新增公司</Button>
            </div>
          </>
        )}
      />
    )},
    { label: '宽带账号', required: false, node: (
      <Select
        value={formBroadbandAccount || undefined}
        onChange={v => {
          setFormBroadbandAccount(v || '');
          const hit = broadbandOptions.find(item => item.account === v);
          setFormBroadbandName(hit?.name || '');
        }}
        placeholder="点击选择宽带账号和名称"
        allowClear
        showSearch
        filterOption={(input, option) =>
          String((option as any)?.searchText || option?.label || '').toLowerCase().includes(input.toLowerCase())
        }
        options={broadbandOptions.map(item => ({
          value: item.account,
          label: `${item.account}（${item.name || '未命名宽带'}）`,
          searchText: `${item.account} ${item.name || ''}`,
        }))}
        notFoundContent={<Text type="secondary">暂无宽带账号，可在下方新增</Text>}
        dropdownRender={(menu) => (
          <>
            {menu}
            <Divider style={{ margin: '4px 0' }} />
            <div style={{ padding: '4px 8px' }}>
              <Button type="link" icon={<PlusOutlined />} onClick={() => {
                setNewBroadbandAccount('');
                setNewBroadbandName('');
                setBroadbandAddVisible(true);
              }}>新增宽带</Button>
            </div>
          </>
        )}
        style={{ width: '100%' }}
      />
    )},
    { label: '店铺手机号', required: false, node: (
      <Input
        value={formPhone}
        readOnly
        placeholder="点击选择店铺手机号"
        onClick={() => {
          loadPhoneList();
          setPhonePickerSearch('');
          setPhonePickerVisible(true);
        }}
        suffix={formPhone
          ? <ClearOutlined onClick={e => { e.stopPropagation(); setFormPhone(''); }} style={{ color: '#999', cursor: 'pointer' }} />
          : <MobileOutlined style={{ color: PRIMARY, cursor: 'pointer' }} />}
        style={{ cursor: 'pointer' }}
      />
    )},
    { label: '负责人', required: false, node: (
      <Input value={resolveShopPersonDisplayName(owner, formPerson)} readOnly placeholder="点击选择负责人" onClick={() => { loadAccounts(); setPersonPickerVisible(true); }}
        suffix={<TeamOutlined style={{ color: PRIMARY, cursor: 'pointer' }} />}
        style={{ cursor: 'pointer' }} />
    )},
    { label: '备注', required: false, node: (
      <TextArea value={formRemark} onChange={e => setFormRemark(e.target.value)} placeholder="请输入备注信息" rows={2} />
    )},
    { label: '店铺登入密码', required: false, node: (
      <Input.Password value={formPassword} onChange={e => setFormPassword(e.target.value)} placeholder="请输入店铺登入密码" />
    )},
  ];

  // 弹窗表单字段级门控：查看禁止→隐藏；编辑禁止→控件禁用（负责人设置的行级权限优先于此处）
  const FORM_FIELD_PERM: Record<string, string> = { '店铺名称': 'shoplist.shopName', 'ERP店铺ID': 'shoplist.accountId', '所属平台': 'shoplist.platform', '品牌': 'shoplist.brand', '公司名称': 'shoplist.companyName', '宽带账号': 'shoplist.broadbandAccount', '负责人': 'shoplist.person', '店铺手机号': 'shoplist.shopPhone', '备注': 'shoplist.remark', '店铺登入密码': 'shoplist.shopPassword' };
  const gatedFormFields = formFields
    .filter(f => !FORM_FIELD_PERM[f.label] || canField(SHOP_MENU_KEY, FORM_FIELD_PERM[f.label], 'view'))
    .map(f => FORM_FIELD_PERM[f.label] && !canField(SHOP_MENU_KEY, FORM_FIELD_PERM[f.label], 'edit')
      ? { ...f, label: `${f.label}（禁编）`, node: <div style={{ pointerEvents: 'none', opacity: 0.55 }}>{f.node}</div> }
      : f);

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
      {/* 顶部标题 */}
      <Card style={{ marginBottom: 16, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '16px 24px' }}>
        <Space>
          <ShopOutlined style={{ fontSize: 22, color: PRIMARY }} />
          <Title level={4} style={{ margin: 0, color: PRIMARY }}>店铺列表</Title>
          <Tag color="blue">{shops.length} 家店铺</Tag>
        </Space>
      </Card>

      {/* 搜索栏 */}
      <Card style={{ marginBottom: 16, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '12px 24px' }}>
        <Space wrap>
          <Input placeholder="店铺名称" value={searchShopName} onChange={e => setSearchShopName(e.target.value)}
            onPressEnter={handleSearch} allowClear style={{ width: 150 }} />
          <Input placeholder="店铺编号" value={searchShopNo} onChange={e => setSearchShopNo(e.target.value)}
            onPressEnter={handleSearch} allowClear style={{ width: 140 }} />
          <Input placeholder="公司名称" value={searchCompanyName} onChange={e => setSearchCompanyName(e.target.value)}
            onPressEnter={handleSearch} allowClear style={{ width: 150 }} />
          <Input placeholder="负责人" value={searchPerson} onChange={e => setSearchPerson(e.target.value)}
            onPressEnter={handleSearch} allowClear style={{ width: 120 }} />
          <Input placeholder="店铺手机号" value={searchPhone} onChange={e => setSearchPhone(e.target.value)}
            onPressEnter={handleSearch} allowClear style={{ width: 150 }} />
          <Select placeholder="所属平台" value={searchPlatform || undefined} onChange={v => setSearchPlatform(v || '')}
            allowClear showSearch style={{ width: 140 }}
            filterOption={(input, option) =>
              String((option as any)?.label || '').toLowerCase().includes(input.toLowerCase())
            }
            options={allPlatforms.map(p => ({ value: p.name, label: p.name }))} />
          <Button type="primary" icon={<SearchOutlined />} onClick={handleSearch} style={{ color: '#fff' }}>查询</Button>
          <Button icon={<ClearOutlined />} onClick={handleReset}>重置</Button>
          <Button icon={<ReloadOutlined />} onClick={() => reloadAfterPull(reload, refreshKeys)}>刷新</Button>
          {canFn(permScope, shopMenuKey, 'import') && (
            <Button icon={<ImportOutlined />} onClick={() => { setImportData([]); setImportFileName(''); setImportMode('add'); setMatchField('shopName'); setImportVisible(true); }}>导入</Button>
          )}
          {isAdmin && <Tooltip title={(
            <div style={{ maxWidth: 320 }}>
              <div>负责人：{managerDisplayNames()}</div>
              <div style={{ marginTop: 4 }}>权限覆盖范围：店铺列表、月末盘点、月利润表、提现/充值</div>
              <div>管理员可见全部店铺；店铺负责人仅可见自己负责的店铺，组长另可见本组组员的店铺；勾选「查看」的负责人可见全部</div>
            </div>
          )}>
            <Button icon={<TeamOutlined />} onClick={() => { setManagerDraft(shopManagerPerms.map(p => ({ ...p }))); setManagerModalVisible(true); }}>负责人设置</Button>
          </Tooltip>}
          {canFn(permScope, shopMenuKey, 'add') && (
            <Button type="primary" icon={<PlusOutlined />} onClick={openAdd}>新增店铺</Button>
          )}
        </Space>
      </Card>

      {/* 主表格 */}
      <Card
        style={{ borderRadius: 8, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
        bodyStyle={{ padding: 0, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        <style>{`
          .shop-list-fill-table,
          .shop-list-fill-table .ant-table-wrapper,
          .shop-list-fill-table .ant-spin-nested-loading,
          .shop-list-fill-table .ant-spin-container {
            height: 100%;
            min-height: 0;
          }
          .shop-list-fill-table .ant-spin-container {
            display: flex;
            flex-direction: column;
          }
          .shop-list-fill-table .ant-table {
            flex: 1;
            min-height: 0;
          }
          .shop-list-fill-table .ant-table-body {
            overflow-y: auto !important;
          }
          .shop-list-fill-table .ant-pagination {
            flex-shrink: 0;
            margin: 8px 0 0 !important;
          }
          .shop-name-de-store-wrap {
            display: inline-flex;
            align-items: center;
            min-width: 0;
            max-width: 100%;
          }
          .shop-name-de-store-wrap .shop-de-store-apply {
            flex: none;
            height: 22px;
            padding: 0 4px;
            color: #389e0d;
            font-size: 12px;
            font-weight: 600;
            visibility: hidden;
            opacity: 0;
            transition: opacity .12s ease;
          }
          .shop-name-de-store-wrap:hover .shop-de-store-apply {
            visibility: visible;
            opacity: 1;
          }
        `}</style>
        <div ref={shopTableRef} className="shop-list-fill-table" style={{ flex: 1, height: '100%', minHeight: 0, overflow: 'hidden' }}>
          <Table<ShopInfo>
            bordered
            columns={wrapColumns(visibleColumns)}
            dataSource={filteredShops}
            rowKey="key"
            scroll={{ y: shopTableScrollY }}
            pagination={{ current: shopPage, pageSize: shopPageSize, showSizeChanger: true, showTotal: t => `共 ${t} 家店铺`,
                      onChange: (p, ps) => { setShopPage(p); if (ps) setShopPageSize(ps); } }}
            size="middle"
            locale={{ emptyText: '暂无店铺，请点击"新增店铺"添加' }}
          />
        </div>
      </Card>

      {/* 新增/编辑弹窗 */}
      <Modal title={editingShop ? '编辑店铺' : '新增店铺'} open={editVisible}
        onCancel={() => setEditVisible(false)} onOk={handleSave}
        okText={editingShop ? '保存' : '添加'} cancelText="取消" width={520}>
        {gatedFormFields.map((f, i) => (
          <div key={i} style={{ marginBottom: 16 }}>
            <div style={{ marginBottom: 6 }}>
              <Text>{f.label}{f.required && <Text type="danger"> *</Text>}</Text>
            </div>
            {f.node}
          </div>
        ))}
        {editingShop && (
          <div style={{ color: '#888', fontSize: 12 }}>创建时间：{editingShop.createdAt}</div>
        )}
      </Modal>

      {/* 申请退店 */}
      <Modal
        title={<span><ShopOutlined style={{ marginRight: 8, color: '#389e0d' }} />申请退店{deStoreTarget ? ` · ${deStoreTarget.shopName}` : ''}</span>}
        open={deStoreVisible}
        onOk={handleDeStoreApply}
        onCancel={() => {
          if (deStoreSubmitting || deStoreUploading) return;
          setDeStoreVisible(false);
          setDeStoreTarget(null);
        }}
        confirmLoading={deStoreSubmitting}
        maskClosable={!deStoreSubmitting && !deStoreUploading}
        okText="提交退店申请"
        cancelText="取消"
        width={560}
        destroyOnClose
      >
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>申请时间 <Text type="danger">*</Text></Text></div>
          <DatePicker
            value={deStoreAppliedAt}
            onChange={value => setDeStoreAppliedAt(value)}
            showTime
            format="YYYY-MM-DD HH:mm"
            style={{ width: '100%' }}
            placeholder="请选择申请时间"
          />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>预计退店完成时间 <Text type="danger">*</Text></Text></div>
          <DatePicker
            value={deStoreExpectedAt}
            onChange={value => setDeStoreExpectedAt(value)}
            showTime
            format="YYYY-MM-DD HH:mm"
            disabledDate={current => !!deStoreAppliedAt && current.endOf('day').isBefore(deStoreAppliedAt.startOf('day'))}
            style={{ width: '100%' }}
            placeholder="请选择预计完成时间"
          />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>退店截图 <Text type="danger">*</Text></Text></div>
          <div
            tabIndex={0}
            onPaste={handleDeStorePasteEvent}
            onClick={event => event.currentTarget.focus()}
            style={{ padding: 8, border: '1px dashed #d9d9d9', borderRadius: 6, background: '#fafafa', outline: 'none' }}
          >
            {deStoreScreenshot ? (
              <div style={{ position: 'relative', display: 'inline-block' }}>
                <Image
                  src={absoluteImageUrl(deStoreScreenshot)}
                  width={160}
                  height={120}
                  style={{ objectFit: 'cover', borderRadius: 8, border: '1px solid #f0f0f0' }}
                />
                <Button
                  size="small"
                  danger
                  type="text"
                  icon={<DeleteOutlined />}
                  onClick={() => {
                    setDeStoreScreenshot('');
                    setDeStoreScreenshotId('');
                  }}
                  style={{ position: 'absolute', top: -8, right: -8, background: '#fff' }}
                />
                <Space wrap style={{ display: 'flex', marginTop: 6 }}>
                  <Upload accept="image/*" showUploadList={false} beforeUpload={handleDeStoreScreenshot}>
                    <Button size="small">重新上传</Button>
                  </Upload>
                  <Button
                    size="small"
                    icon={<SnippetsOutlined />}
                    loading={deStoreUploading}
                    onClick={() => { void handleDeStorePasteClipboard(); }}
                  >粘贴替换</Button>
                </Space>
              </div>
            ) : (
              <Space wrap>
                <Upload accept="image/*" showUploadList={false} beforeUpload={handleDeStoreScreenshot}>
                  <Button icon={<PictureOutlined />} loading={deStoreUploading}>上传退店截图</Button>
                </Upload>
                <Button
                  icon={<SnippetsOutlined />}
                  loading={deStoreUploading}
                  onClick={() => { void handleDeStorePasteClipboard(); }}
                >粘贴截图</Button>
              </Space>
            )}
          </div>
          <div style={{ color: '#999', fontSize: 12, marginTop: 6 }}>
            可上传文件、点击“粘贴截图”，或点击此区域后按 Ctrl+V。截图将保存到图片空间，不会把图片正文写入店铺列表。
          </div>
        </div>
        <div style={{ marginBottom: 4 }}>
          <div style={{ marginBottom: 6 }}><Text>保证金退回账户 <Text type="danger">*</Text></Text></div>
          <Select
            value={deStoreRefundAccountKey || undefined}
            onChange={value => setDeStoreRefundAccountKey(value || '')}
            allowClear
            showSearch
            filterOption={filterBankAccountOption}
            popupMatchSelectWidth={false}
            placeholder="选择保证金退回的银行账户"
            options={deStoreBankOptions}
            style={{ width: '100%' }}
            onDropdownVisibleChange={open => { if (open) refreshDeStoreBankAccounts(); }}
            notFoundContent={(
              <div style={{ padding: 8, color: '#999', fontSize: 12 }}>
                暂无银行账户，请先在「财务管理 → 银行账户」中添加
              </div>
            )}
          />
          <div style={{ color: '#999', fontSize: 12, marginTop: 6 }}>
            显示格式：账户名称 + 银行账号后4位 + 开户银行 + 账户类型。
          </div>
        </div>
      </Modal>

      {/* 完成退店：核对申请信息 */}
      <Modal
        title={<span><CheckCircleOutlined style={{ marginRight: 8, color: '#389e0d' }} />完成退店{deStoreCompleteTarget ? ` · ${deStoreCompleteTarget.shopName}` : ''}</span>}
        open={Boolean(deStoreCompleteTarget)}
        onCancel={() => { if (!deStoreCompleting) setDeStoreCompleteTarget(null); }}
        onOk={() => { void handleCompleteDeStore(); }}
        confirmLoading={deStoreCompleting}
        maskClosable={!deStoreCompleting}
        closable={!deStoreCompleting}
        okText="确认完成退店"
        cancelText="取消"
        width={640}
        destroyOnClose
      >
        {deStoreCompleteTarget && (
          <>
            <Descriptions bordered column={1} size="small" labelStyle={{ width: 140, fontWeight: 600 }}>
              <Descriptions.Item label="店铺名称">
                <Text strong>{deStoreCompleteTarget.shopName || '—'}</Text>
              </Descriptions.Item>
              <Descriptions.Item label="申请时间">
                {deStoreCompleteTarget.deStoreAppliedAt
                  ? dayjs(deStoreCompleteTarget.deStoreAppliedAt).format('YYYY-MM-DD HH:mm')
                  : <Text type="secondary">—</Text>}
              </Descriptions.Item>
              <Descriptions.Item label="预计退店完成时间">
                {deStoreCompleteTarget.deStoreExpectedCompleteAt
                  ? dayjs(deStoreCompleteTarget.deStoreExpectedCompleteAt).format('YYYY-MM-DD HH:mm')
                  : <Text type="secondary">—</Text>}
              </Descriptions.Item>
              <Descriptions.Item label="申请人">
                {deStoreCompleteTarget.deStoreAppliedBy
                  ? (resolveShopPersonDisplayName(owner, deStoreCompleteTarget.deStoreAppliedBy) || deStoreCompleteTarget.deStoreAppliedBy)
                  : <Text type="secondary">—</Text>}
              </Descriptions.Item>
              <Descriptions.Item label="保证金退回账户">
                {(() => {
                  const account = deStoreCompleteTarget.deStoreRefundAccount;
                  if (!account) return <Text type="secondary">未记录</Text>;
                  const typeColor = bankAccountTypeColor(account.accountType);
                  return (
                    <Space wrap size={6}>
                      <Text strong>{account.name || '未命名账户'}</Text>
                      <Text type="secondary" style={{ fontFamily: 'monospace' }}>尾号{account.tail || '—'}</Text>
                      <Text>{account.bankName || '—'}</Text>
                      {account.accountType ? (
                        <Tag style={{
                          margin: 0,
                          ...(typeColor ? { background: typeColor, color: '#fff', border: 'none', fontWeight: 500 } : {}),
                        }}>
                          {account.accountType}
                        </Tag>
                      ) : <Text type="secondary">—</Text>}
                    </Space>
                  );
                })()}
              </Descriptions.Item>
              <Descriptions.Item label="退店截图">
                {deStoreCompleteTarget.deStoreScreenshot ? (
                  <Image
                    src={absoluteImageUrl(deStoreCompleteTarget.deStoreScreenshot)}
                    width={220}
                    style={{ maxHeight: 260, objectFit: 'contain', borderRadius: 8, border: '1px solid #f0f0f0' }}
                  />
                ) : <Text type="secondary">未上传</Text>}
              </Descriptions.Item>
            </Descriptions>
            <div style={{ marginTop: 12, color: '#8c8c8c', fontSize: 12 }}>
              确认完成后，店铺名称将不再显示“退店中”，并开放删除入口。
            </div>
          </>
        )}
      </Modal>

      {/* 导入弹窗 */}
      <Modal title={<span><ImportOutlined style={{ marginRight: 8, color: PRIMARY }} />导入店铺</span>}
        open={importVisible} onCancel={() => setImportVisible(false)} onOk={handleImportConfirm}
        okText="确认导入" cancelText="取消" width={600}>
        <div style={{ padding: '8px 0' }}>
          <div style={{ marginBottom: 16 }}>
            <Text strong style={{ display: 'block', marginBottom: 8 }}>导入模式</Text>
            <Radio.Group value={importMode} onChange={e => setImportMode(e.target.value)}>
              <Radio.Button value="add">导入新增</Radio.Button>
              <Radio.Button value="update">导入更新</Radio.Button>
            </Radio.Group>
          </div>
          {importMode === 'update' && (
            <div style={{ marginBottom: 16 }}>
              <Text strong style={{ display: 'block', marginBottom: 8 }}>匹配字段</Text>
              <Select value={matchField} onChange={v => setMatchField(v)} style={{ width: '100%' }}
                options={MATCH_FIELD_OPTIONS} placeholder="选择用于匹配的字段" />
              <Text type="secondary" style={{ fontSize: 12, marginTop: 4, display: 'block' }}>
                导入数据将根据此字段匹配现有店铺，匹配到的记录将被更新
              </Text>
            </div>
          )}
          <div style={{ marginBottom: 16 }}>
            <Text strong style={{ display: 'block', marginBottom: 8 }}>选择文件</Text>
            <Upload accept=".xlsx,.xls,.csv" beforeUpload={handleImportFile} showUploadList={false}
              maxCount={1}>
              <Button icon={<UploadOutlined />}>选择 Excel / CSV 文件</Button>
            </Upload>
            {importFileName && (
              <Text type="success" style={{ display: 'block', marginTop: 8 }}>
                ✓ {importFileName}（{importData.length} 条数据）
              </Text>
            )}
          </div>
          {importData.length > 0 && (
            <div>
              <Text strong style={{ display: 'block', marginBottom: 8 }}>数据预览（前5条）</Text>
              <Table size="small" bordered dataSource={importData.slice(0, 5)} rowKey={(_, i) => String(i)}
                scroll={{ x: 600 }} pagination={false}
                columns={[
                  { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', width: 120, ellipsis: true },
                  { title: 'ERP店铺ID', dataIndex: 'accountId', key: 'accountId', width: 100, ellipsis: true },
                  { title: '所属平台', dataIndex: 'platform', key: 'platform', width: 80 },
                  { title: '品牌', dataIndex: 'brand', key: 'brand', width: 80 },
                  { title: '公司名称', dataIndex: 'companyName', key: 'companyName', width: 100, ellipsis: true },
                  { title: '负责人', dataIndex: 'person', key: 'person', width: 80 },
                ]} />
            </div>
          )}
          <div style={{ background: '#f6f8fa', borderRadius: 6, padding: '10px 14px', marginTop: 12, fontSize: 12, color: '#666' }}>
            <b>支持的表头字段：</b>店铺名称、ERP店铺ID、所属平台、品牌、公司名称、宽带账号、宽带名称、店铺手机号、负责人、备注、店铺登入密码
          </div>
        </div>
      </Modal>

      {/* 负责人选择弹窗 */}
      <Modal title={<span><TeamOutlined style={{ marginRight: 8, color: PRIMARY }} />选择负责人</span>}
        open={personPickerVisible} onCancel={() => setPersonPickerVisible(false)} footer={null} width={480}>
        {accounts.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 20, color: '#888' }}>暂无可用账号，请先在账号管理中添加</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 400, overflowY: 'auto' }}>
            {accounts.map((acc: any) => (
              <div key={acc.username || acc.id}
                onClick={() => {
                  setFormPerson(String(acc.username || ''));
                  setPersonPickerVisible(false);
                }}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '8px 12px', borderRadius: 6, cursor: 'pointer',
                  border: `1px solid ${formPerson === acc.username ? PRIMARY : '#f0f0f0'}`,
                  background: formPerson === acc.username ? '#f0f7ff' : '#fff',
                }}>
                <div>
                  <Text strong style={{ fontSize: 14 }}>{acc.displayName || acc.contactPerson || acc.person || acc.username}</Text>
                  {acc.group && <Tag style={{ marginLeft: 8 }}>{acc.group}</Tag>}
                </div>
                <div>
                  <Text type="secondary" style={{ fontSize: 12 }}>{acc.username}</Text>
                  {acc.role && <Tag color="blue" style={{ marginLeft: 4 }}>{acc.role}</Tag>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* 店铺手机号选择弹窗 */}
      <Modal
        title={<span><MobileOutlined style={{ marginRight: 8, color: PRIMARY }} />选择店铺手机号</span>}
        open={phonePickerVisible}
        onCancel={() => setPhonePickerVisible(false)}
        footer={<Button onClick={() => setPhonePickerVisible(false)}>取消</Button>}
        width={680}
        destroyOnClose
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
          <Input
            value={phonePickerSearch}
            onChange={e => setPhonePickerSearch(e.target.value)}
            placeholder="搜索手机号码 / 使用人 / 备注"
            allowClear
            style={{ width: 300 }}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>点击任意一行即可选择；如需维护号码，请到“店铺管理 → 手机号列表”。</Text>
        </div>
        <Table<ShopPhoneRecord>
          bordered
          size="small"
          rowKey="key"
          dataSource={filteredPhoneList}
          pagination={{ pageSize: 8, hideOnSinglePage: true }}
          scroll={{ x: 560, y: 360 }}
          locale={{ emptyText: '暂无手机号，请先在“店铺管理 → 手机号列表”中添加' }}
          columns={[
            {
              title: '手机号码', dataIndex: 'phone', key: 'phone', width: 160,
              render: (value: string) => <Text strong>{value}</Text>,
            },
            {
              title: '使用人', dataIndex: 'user', key: 'user', width: 130,
              render: (value: string) => value || <Text type="secondary">—</Text>,
            },
            {
              title: '备注', dataIndex: 'remark', key: 'remark',
              ellipsis: true,
              render: (value: string) => value || <Text type="secondary">—</Text>,
            },
          ]}
          onRow={record => ({
            onClick: () => {
              setFormPhone(record.phone);
              setPhonePickerVisible(false);
              message.success(`已选择手机号：${record.phone}`);
            },
            style: { cursor: 'pointer' },
          })}
          rowClassName={record =>
            normalizeShopPhone(record.phone) === normalizeShopPhone(formPhone) ? 'shop-phone-row-selected' : ''}
        />
        <style>{`.shop-phone-row-selected td { background: #e6f4ff !important; }`}</style>
        {formPhone && (
          <div style={{ marginTop: 10 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              当前已选：{formPhone}（店铺列表中已有 {currentPhoneShopCount} 家店铺使用该号码）
            </Text>
          </div>
        )}
      </Modal>

      {/* 店铺手机号详细信息弹窗 */}
      <Modal
        title={<span><MobileOutlined style={{ marginRight: 8, color: PRIMARY }} />手机号详细信息</span>}
        open={!!phoneDetailShop}
        onCancel={() => setPhoneDetailShop(null)}
        footer={<Button onClick={() => setPhoneDetailShop(null)}>关闭</Button>}
        width={680}
        destroyOnClose
      >
        {phoneDetailShop && (
          <>
            <Descriptions bordered column={1} size="small" labelStyle={{ width: 130, fontWeight: 600 }}>
              <Descriptions.Item label="手机号码">
                <Text strong copyable>{phoneDetailRecord?.phone || phoneDetailShop.shopPhone || '—'}</Text>
              </Descriptions.Item>
              <Descriptions.Item label="手机号权属人">
                {phoneDetailRecord?.phoneOwner || <Text type="secondary">—</Text>}
              </Descriptions.Item>
              <Descriptions.Item label="使用人">
                {phoneDetailRecord?.user || <Text type="secondary">—</Text>}
              </Descriptions.Item>
              <Descriptions.Item label="使用店铺数">
                <Tag color={phoneDetailUsageShops.length > 0 ? 'blue' : 'default'}>
                  {phoneDetailUsageShops.length} 家
                </Tag>
              </Descriptions.Item>
              <Descriptions.Item label="备注">
                {phoneDetailRecord?.remark || <Text type="secondary">—</Text>}
              </Descriptions.Item>
              {phoneDetailRecord?.createdAt && (
                <Descriptions.Item label="登记时间">{phoneDetailRecord.createdAt}</Descriptions.Item>
              )}
            </Descriptions>
            {!phoneDetailRecord && (
              <div style={{ marginTop: 12 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  手机号列表中暂无该号码的详细资料，可到“手机号列表”中补充权属人、使用人和备注。
                </Text>
              </div>
            )}
            {phoneDetailUsageShops.length > 0 && (
              <>
                <Divider orientation="left" style={{ margin: '16px 0 10px' }}>使用该手机号的店铺</Divider>
                <Table<ShopInfo>
                  bordered
                  size="small"
                  rowKey="key"
                  pagination={false}
                  dataSource={phoneDetailUsageShops}
                  scroll={{ y: 260 }}
                  columns={[
                    { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', width: 220, ellipsis: true },
                    { title: '所属平台', dataIndex: 'platform', key: 'platform', width: 120 },
                    {
                      title: '负责人', dataIndex: 'person', key: 'person', width: 120,
                      render: (value: string) => resolveShopPersonDisplayName(owner, value) || <Text type="secondary">—</Text>,
                    },
                  ]}
                />
              </>
            )}
          </>
        )}
      </Modal>

      {/* 营业执照新增弹窗 */}
      <Modal title="新增营业执照" open={licenseAddVisible}
        onCancel={() => { if (!licenseSaving) setLicenseAddVisible(false); }}
        onOk={() => { void handleLicenseSave(); }}
        confirmLoading={licenseSaving} maskClosable={!licenseSaving} closable={!licenseSaving}
        okText="添加" cancelText="取消" width={560}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>公司名称 <Text type="danger">*</Text></Text></div>
          <Input value={licFormName} onChange={e => setLicFormName(e.target.value)} placeholder="请输入公司名称" />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>纳税人识别码</Text></div>
          <Input value={licFormTaxpayerCode} onChange={e => setLicFormTaxpayerCode(e.target.value)} placeholder="请输入纳税人识别码" />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>公司类型</Text></div>
          <Select
            value={licFormCompanyType || undefined}
            onChange={v => setLicFormCompanyType(v)}
            placeholder="请选择公司类型"
            allowClear
            style={{ width: '100%' }}
            options={[
              { value: '小规模纳税人', label: <span style={{ background: '#52c41a', color: '#fff', padding: '2px 10px', borderRadius: 4, fontSize: 13 }}>小规模纳税人</span> },
              { value: '一般纳税人', label: <span style={{ background: '#1677ff', color: '#fff', padding: '2px 10px', borderRadius: 4, fontSize: 13 }}>一般纳税人</span> },
            ]}
          />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>备注</Text></div>
          <Input.TextArea value={licFormRemark} onChange={e => setLicFormRemark(e.target.value)} placeholder="请输入备注信息" rows={3} />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>图片 <Text type="secondary" style={{ fontSize: 12 }}>（支持粘贴 Ctrl+V）</Text></Text></div>
          {licFormImage ? (
            <div style={{ position: 'relative', display: 'inline-block' }}>
              <Image src={absoluteImageUrl(licFormImage)} width={120} height={120} style={{ objectFit: 'cover', borderRadius: 8 }} />
              <Button size="small" danger type="text" icon={<DeleteOutlined />}
                onClick={() => setLicFormImage('')}
                style={{ position: 'absolute', top: -8, right: -8 }} />
            </div>
          ) : (
            <div style={{ width: 120, height: 120, border: '2px dashed #d9d9d9', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#999' }}
              onPaste={(e) => {
                const items = e.clipboardData?.items;
                if (!items) return;
                for (let i = 0; i < items.length; i++) {
                  if (items[i].type.indexOf('image') !== -1) {
                    e.preventDefault();
                    const blob = items[i].getAsFile();
                    if (!blob) return;
                    const reader = new FileReader();
                    reader.onload = (ev) => { setLicFormImage(ev.target?.result as string); };
                    reader.readAsDataURL(blob);
                    break;
                  }
                }
              }}
              tabIndex={0}
              onClick={() => {
                const input = document.createElement('input');
                input.type = 'file'; input.accept = 'image/*';
                input.onchange = (ev: any) => {
                  const file = ev.target?.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = (e) => { setLicFormImage(e.target?.result as string); };
                  reader.readAsDataURL(file);
                };
                input.click();
              }}>
              <div style={{ textAlign: 'center' }}>
                <PictureOutlined style={{ fontSize: 24 }} />
                <div style={{ fontSize: 11, marginTop: 4 }}>点击或Ctrl+V</div>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* 新增宽带弹窗 */}
      <Modal title="新增宽带" open={broadbandAddVisible}
        onCancel={() => setBroadbandAddVisible(false)} onOk={handleBroadbandAdd}
        okText="添加并选择" cancelText="取消" width={460}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>宽带账号 <Text type="danger">*</Text></Text></div>
          <Input value={newBroadbandAccount} onChange={e => setNewBroadbandAccount(e.target.value)}
            placeholder="请输入宽带账号" onPressEnter={handleBroadbandAdd} />
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>宽带名称 <Text type="danger">*</Text></Text></div>
          <Input value={newBroadbandName} onChange={e => setNewBroadbandName(e.target.value)}
            placeholder="例如：一号店宽带、仓库宽带" onPressEnter={handleBroadbandAdd} />
        </div>
        <div style={{ color: '#999', fontSize: 12 }}>
          新增后会加入宽带账号库，并自动选择到当前店铺。
        </div>
      </Modal>

      {/* 新增平台弹窗 */}
      <Modal title="新增平台" open={platformAddVisible}
        onCancel={() => setPlatformAddVisible(false)} onOk={handlePlatformAdd}
        okText="添加" cancelText="取消" width={400}>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 6 }}><Text>平台名称 <Text type="danger">*</Text></Text></div>
          <Input value={newPlatformName} onChange={e => setNewPlatformName(e.target.value)}
            placeholder="请输入平台名称" onPressEnter={handlePlatformAdd} />
        </div>
        <div style={{ color: '#999', fontSize: 12 }}>
          添加后将自动生成平台Logo（取名称首字为图标，随机配色）
        </div>
      </Modal>

      {/* 店铺管理负责人设置弹窗（查看/编辑权限分离） */}
      <Modal title="店铺管理负责人设置" open={managerModalVisible}
        onCancel={() => setManagerModalVisible(false)}
        onOk={() => {
          saveShopManagerPerms(owner, managerDraft);
          setShopManagerPerms(managerDraft);
          setManagerModalVisible(false);
          message.success('负责人设置已保存：查看权限可看全部店铺数据，编辑权限可编辑他人数据；组长另可见本组组员店铺');
        }}
        okText="保存" cancelText="取消" width={560}>
        <div style={{ marginBottom: 8, color: '#888', fontSize: 12 }}>
          查看权限：可查看全部店铺数据（店铺列表/月末盘点/月利润表/提现充值），组长另可查看本组组员的店铺数据；<br />
          编辑权限：可编辑他人的店铺数据，仅查看权限者只能操作自己负责的店铺；<br />
          删除权限：仅店铺负责人本人可删除对应店铺（主账号始终全权）；<br />
          主账号始终拥有全部权限；未设置负责人时所有账号可见可编辑全部；<br />
          与账号管理/分组权限冲突时，以本页负责人设置为准（行级查看/编辑）。
        </div>
        <div style={{ marginBottom: 8, padding: '8px 12px', background: '#f6ffed', border: '1px solid #b7eb8f', borderRadius: 6, color: '#389e0d', fontSize: 12 }}>
          已接入负责人权限的页面：店铺列表、月末盘点、月利润表、提现/充值
        </div>
        {managerDraft.length === 0 && <div style={{ textAlign: 'center', color: '#999', padding: '12px 0' }}>未设置负责人，所有账号可见可编辑全部</div>}
        {managerDraft.map((p, i) => {
          const u = loadTenantUsers().find((x: any) => x.username === p.username);
          return (
            <div key={p.username} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '8px 4px', borderBottom: '1px solid #f0f0f0' }}>
              <Text strong style={{ flex: 1 }}>{(u && tenantUserDisplayName(u)) || p.username}</Text>
              <Checkbox checked={p.view} onChange={e => setManagerDraft(managerDraft.map((x, xi) => xi === i ? { ...x, view: e.target.checked } : x))}>查看</Checkbox>
              <Checkbox checked={p.edit} onChange={e => setManagerDraft(managerDraft.map((x, xi) => xi === i ? { ...x, edit: e.target.checked } : x))}>编辑</Checkbox>
              <Button size="small" danger icon={<DeleteOutlined />} onClick={() => setManagerDraft(managerDraft.filter((_, xi) => xi !== i))} />
            </div>
          );
        })}
        <div style={{ marginTop: 12 }}>
          <Select style={{ width: '100%' }} placeholder="添加负责人（子账号）" value={undefined as any}
            onChange={v => { if (v && !managerDraft.some(p => p.username === v)) setManagerDraft([...managerDraft, { username: v, view: true, edit: false }]); }}
            options={tenantUserOptions.filter(o => !managerDraft.some(p => p.username === o.value))} />
        </div>
      </Modal>
    </div>
  );
};

export default ShopListPage;
