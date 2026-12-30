import React from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Skeleton, message } from 'antd';
import {
  pullBootstrapDatasets,
  pullDatasetsForKeys,
  pullDatasetsForPath,
  pullPermDatasets,
  isPermSyncKey,
  shouldWarnOffline,
} from './utils/serverSync';
import {
  hydrateBusinessRecord,
  hydrateBusinessRecordsForPath,
  installBusinessRecordSync,
  isBusinessRecordKey,
} from './utils/businessRecordApi';
import { reconcileAllLocalDatasets } from './utils/serverFirstDataset';
import { effectiveSyncPath, isKeyInPathScope, shouldAutoPollPath } from './utils/syncScope';
import { getSessionOwner, getSessionUsername, syncOwnerFromToken } from './utils/dataOwner';
import { startNewVersionWatch } from './utils/newVersionWatch';
import { lazyRouteWithRetry } from './utils/lazyRoute';
import { PRESET_PRINT_TEMPLATES, seedPresetPrintTemplates } from './config/presetPrintTemplates';
import { PRINT_TEMPLATE_TYPES, migrateLegacyPrintTemplateKeys } from './utils/printTemplateStorage';
import { connectChatWS, disconnectChatWS, REMOTE_UPDATE_EVENT } from './utils/chatSocket';
import MainLayout from './layouts/MainLayout';
import PurchaserLayout from './layouts/PurchaserLayout';
import FactoryLayout from './layouts/FactoryLayout';
import DevLayout from './layouts/DevLayout';

// 懒加载所有页面组件
const Dashboard = React.lazy(() => import('./pages/Dashboard'));
const ModulePage = lazyRouteWithRetry(() => import('./pages/ModulePage'), '模块');
const loadModuleChildPage = () => import('./pages/ModuleChildPage');
const ModuleChildPage = lazyRouteWithRetry(loadModuleChildPage, '商品');
const AccountManage = lazyRouteWithRetry(() => import('./pages/AccountManage'), '账号管理');
const RoleManage = lazyRouteWithRetry(() => import('./pages/RoleManage'), '角色管理');
const ReconciliationManage = lazyRouteWithRetry(() => import('./pages/ReconciliationManage'), '对账管理');
const CustomerInfo = lazyRouteWithRetry(() => import('./pages/CustomerInfo'), '客户管理');
const PriceStrategyPage = lazyRouteWithRetry(() => import('./components/PriceStrategyPage'), '采购价设置');
const PurchaserDashboard = React.lazy(() => import('./components/PurchaserDashboard'));
const CooperationManage = React.lazy(() => import('./pages/CooperationManage'));
const Auth = React.lazy(() => import('./pages/Auth'));
const DevLogin = React.lazy(() => import('./pages/DevLogin'));
const DevDashboard = React.lazy(() => import('./pages/DevDashboard'));
const StoragePricing = React.lazy(() => import('./pages/StoragePricing'));
const PurchaserCooperationManage = React.lazy(() => import('./pages/PurchaserCooperationManage'));
const PurchaserSupplierList = React.lazy(() => import('./pages/PurchaserSupplierList'));
const PurchaserBillPage = React.lazy(() => import('./pages/PurchaserBillPage'));
const PurchaserProfile = React.lazy(() => import('./pages/PurchaserProfile'));
const CooperationConfirmPage = React.lazy(() => import('./pages/CooperationConfirmPage'));
const PurchaserInvitePage = React.lazy(() => import('./pages/PurchaserInvitePage'));
const WorkflowTemplatePage = React.lazy(() => import('./pages/production/WorkflowTemplatePage'));
const JstPage = React.lazy(() => import('./pages/JstPage'));
const JstDataPage = React.lazy(() => import('./pages/JstDataPage'));
const loadShopProfitPage = () => import('./pages/ShopProfitPage');
const loadShopListPage = () => import('./pages/ShopListPage');
const loadMonthEndCheckPage = () => import('./pages/MonthEndCheckPage');
const loadWithdrawalRecordPage = () => import('./pages/WithdrawalRecordPage');
const loadDailyBookkeepingPage = () => import('./pages/DailyBookkeepingPage');
const loadBookkeepingStatsPage = () => import('./pages/BookkeepingStatsPage');
const loadShopManagementPage = () => import('./pages/ShopManagementPage');
const loadBusinessLicensePage = () => import('./pages/BusinessLicensePage');
const loadShopPhoneListPage = () => import('./pages/ShopPhoneListPage');
const loadShopBroadbandListPage = () => import('./pages/ShopBroadbandListPage');
const ShopProfitPage = lazyRouteWithRetry(loadShopProfitPage, '月利润表');
const ShopListPage = lazyRouteWithRetry(loadShopListPage, '店铺列表');
const MonthEndCheckPage = lazyRouteWithRetry(loadMonthEndCheckPage, '月末盘点');
const WithdrawalRecordPage = lazyRouteWithRetry(loadWithdrawalRecordPage, '提现充值');
const DailyBookkeepingPage = lazyRouteWithRetry(loadDailyBookkeepingPage, '日常记账');
const BookkeepingStatsPage = lazyRouteWithRetry(loadBookkeepingStatsPage, '记账统计');
const ShopManagementPage = lazyRouteWithRetry(loadShopManagementPage, '店铺管理');
const BusinessLicensePage = lazyRouteWithRetry(loadBusinessLicensePage, '营业执照');
const ShopPhoneListPage = lazyRouteWithRetry(loadShopPhoneListPage, '手机号列表');
const ShopBroadbandListPage = lazyRouteWithRetry(loadShopBroadbandListPage, '宽带账号列表');
const NotificationSettingsPage = React.lazy(() => import('./pages/NotificationSettings'));
const ContractFactoryPage = React.lazy(() => import('./pages/ContractFactoryPage'));
const loadReimbursementPage = () => import('./pages/ReimbursementPage');
const ReimbursementPage = lazyRouteWithRetry(loadReimbursementPage, '报销管理');
const FactoryCooperationPage = React.lazy(() => import('./pages/FactoryCooperationPage'));
const MarketPage = React.lazy(() => import('./pages/MarketPage'));
const NewStyleProgressPage = React.lazy(() => import('./pages/NewStyleProgressPage'));
const BrandManagePage = React.lazy(() => import('./pages/BrandManagePage'));
const BrandApplyPage = React.lazy(() => import('./pages/BrandApplyPage'));
const BrandCertPage = React.lazy(() => import('./pages/BrandCertPage'));
const SharedInventoryPage = React.lazy(() => import('./pages/SharedInventoryPage'));
const SharedCartPage = React.lazy(() => import('./pages/SharedCartPage'));
const MarketOrdersPage = React.lazy(() => import('./pages/MarketOrdersPage'));
const DevAccountManage = React.lazy(() => import('./pages/dev/DevAccountManage'));
const DevOrdersPage = React.lazy(() => import('./pages/dev/DevOrdersPage'));
const DevRolesPage = React.lazy(() => import('./pages/dev/DevRolesPage'));
const DevPointsRewardsPage = React.lazy(() => import('./pages/dev/DevPointsRewardsPage'));
const DevFeedbackPage = React.lazy(() => import('./pages/dev/DevFeedbackPage'));
const DevAnnouncementPage = React.lazy(() => import('./pages/dev/DevAnnouncementPage'));
const DevIntegrationSettings = React.lazy(() => import('./pages/dev/DevIntegrationSettings'));
const DevCustomerStats = React.lazy(() => import('./pages/dev/DevStatsPages').then(m => ({ default: m.DevCustomerStats })));
const DevStaffPaymentPage = React.lazy(() => import('./pages/dev/DevPaymentPages').then(m => ({ default: m.DevStaffPaymentPage })));
const DevGroupStatsPage = React.lazy(() => import('./pages/dev/DevGroupStatsPage'));
const DevActionPointsPage = React.lazy(() => import('./pages/dev/DevActionPointsPage'));
const DevPointsStatsPage = React.lazy(() => import('./pages/dev/DevPointsStatsPage'));
const DevPerformanceNewPage = React.lazy(() => import('./pages/dev/DevPerformanceNewPage'));
const AttendancePage = React.lazy(() => import('./pages/hr/AttendancePage'));
const SalaryPage = React.lazy(() => import('./pages/hr/SalaryPage'));
const EmployeePage = React.lazy(() => import('./pages/hr/EmployeePage'));
const ShiftPage = React.lazy(() => import('./pages/hr/ShiftPage'));
const LeavePage = React.lazy(() => import('./pages/hr/LeavePage'));
const ResignedPage = React.lazy(() => import('./pages/hr/ResignedPage'));
const loadPaymentRequestPage = () => import('./pages/PaymentRequestPage');
const loadInvoiceApplyPage = () => import('./pages/InvoiceApplyPage');
const loadGeneralLedgerPage = () => import('./pages/GeneralLedgerPage');
const loadSimpleLedgerPage = () => import('./pages/SimpleLedgerPage');
const loadBossDashboard = () => import('./pages/BossDashboard');
const PaymentRequestPage = lazyRouteWithRetry(loadPaymentRequestPage, '付款申请');
const InvoiceApplyPage = lazyRouteWithRetry(loadInvoiceApplyPage, '开票申请');
const GeneralLedgerPage = lazyRouteWithRetry(loadGeneralLedgerPage, '总账薄');
const SimpleLedgerPage = lazyRouteWithRetry(loadSimpleLedgerPage, '简易账簿');
const BossDashboard = lazyRouteWithRetry(loadBossDashboard, '老板看板');
const PurchaseReceivingPage = React.lazy(() => import('./pages/inventory/PurchaseReceivingPage'));
const InventoryCheckPage = React.lazy(() => import('./pages/inventory/InventoryCheckPage'));
const InventoryOutboundPage = React.lazy(() => import('./pages/inventory/InventoryOutboundPage'));
const ProdInboundStatsPage = React.lazy(() => import('./pages/inventory/ProdInboundStatsPage'));
const OrderProfitPage = React.lazy(() => import('./pages/OrderProfitPage'));
const WarehouseStatsPage = React.lazy(() => import('./pages/WarehouseStatsPage'));
const MoldPage = React.lazy(() => import('./pages/MoldPage'));
// 图片空间：基础数据下的云端统一图片库（须注册在通配路由之前）
const ImageSpacePage = React.lazy(() => import('./pages/ImageSpacePage'));
const ProductRecycleBinPage = lazyRouteWithRetry(() => import('./pages/ProductRecycleBinPage'), '商品回收站');

/**
 * 当前路由的代码包必须优先开始下载。若等 React 提交后再拉账号、客户和业务数据，
 * HTTP/1.1 连接容易被后台 fetch 占满，表现为页面永久停在“页面加载中”。
 */
function preloadCurrentRoute(): void {
  const path = String(window.location.pathname || '').replace(/\/+$/, '');
  const run = (loader: () => Promise<any>) => { void loader().catch(() => { /* 由路由错误边界显示并允许重试 */ }); };
  if (path.startsWith('/basic-data/') && !path.includes('image-space') && !path.includes('/mold') && !path.includes('product-recycle-bin')) {
    run(loadModuleChildPage);
    return;
  }
  if (path.includes('/finance/reimbursement')) return run(loadReimbursementPage);
  if (path.includes('/finance/payment-request')) return run(loadPaymentRequestPage);
  if (path.includes('/finance/invoice-apply')) return run(loadInvoiceApplyPage);
  if (path.includes('/finance/general-ledger')) return run(loadGeneralLedgerPage);
  if (path.includes('/finance/simple-ledger')) return run(loadSimpleLedgerPage);
  if (path.includes('/finance/daily-bookkeeping-stats')) return run(loadBookkeepingStatsPage);
  if (path.includes('/finance/daily-bookkeeping')) return run(loadDailyBookkeepingPage);
  if (path.includes('/finance/boss-dashboard')) return run(loadBossDashboard);
  if (path.includes('shop-management/business-license')) return run(loadBusinessLicensePage);
  if (path.includes('shop-management/phone-list')) return run(loadShopPhoneListPage);
  if (path.includes('shop-management/broadband-list')) return run(loadShopBroadbandListPage);
  if (path.includes('shop-management/withdrawal')) return run(loadWithdrawalRecordPage);
  if (path.includes('shop-management/check')) return run(loadMonthEndCheckPage);
  if (path.includes('shop-management/profit')) return run(loadShopProfitPage);
  if (path.includes('shop-management/list')) return run(loadShopListPage);
  if (path.includes('shop-management')) return run(loadShopManagementPage);
}

preloadCurrentRoute();

const Loading = () => (
  <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', padding: 40 }}>
    <span style={{ color: '#999' }}>加载中...</span>
  </div>
);

// 系统预设打印模板种入（只补不覆写）：登录拉取完成后执行，保证所有租户/所有页面（含打印弹窗下拉）均可见预设
const seedAllPresets = () => {
  try {
    const owner = getSessionOwner();
    PRINT_TEMPLATE_TYPES.forEach(type => {
      migrateLegacyPrintTemplateKeys(type, owner);
      if (PRESET_PRINT_TEMPLATES[type]) seedPresetPrintTemplates(type, owner);
    });
  } catch { /* 忽略本地写入失败 */ }
};

// 跨浏览器同步闸门：
// 1) 先用本地缓存立即渲染页面，只后台拉取账号/权限等启动必需数据；
// 2) 其他业务数据按当前路由加载，避免打开简易账簿也下载商品和订单大表。
const SyncGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [ready, setReady] = React.useState(false);
  const [bootstrapDone, setBootstrapDone] = React.useState(false);
  const location = useLocation();
  const startedRef = React.useRef(false);
  const sweepStartedRef = React.useRef(false);
  const intervalRef = React.useRef<any>(null);
  const routeRef = React.useRef(location.pathname);
  routeRef.current = location.pathname;
  // 同步作用域路径：外壳页面（如店铺管理）内部切子页时地址栏不变，由子页登记真实路径。
  // 未登记时等价于 routeRef.current 本身，登记后集合等于直接访问该子页的集合（不合并放宽），
  // 具体契约见 syncScope.effectiveSyncPath 注释；这里只是本机接受哪些数据的过滤器，不是授权判定。
  const currentSyncPath = () => effectiveSyncPath(routeRef.current);

  const gatedPull = React.useCallback(() => {
    // getSessionOwner 启动时会优先使用上次服务端确认值，其次 JWT owner，
    // 因此可以先渲染缓存；随后再做 /auth/me 校正和后台同步。
    setReady(true);
    void syncOwnerFromToken()
      .catch(() => '')
      .then(() => pullBootstrapDatasets())
      .finally(() => {
        seedAllPresets();
        setBootstrapDone(true);
      });
  }, []);

  React.useEffect(() => {
    // 开发者后台会话（devLoggedIn，无业务 username）也要周期拉取：
    // dev-login 已签发 JWT，dev_ 共享键（意见反馈等）登录后即可从服务端拉取；
    // 此前闸门只认 username，纯开发者后台浏览器永不轮询，子账号新提交的反馈看不到
    const logged = !!localStorage.getItem('username') || localStorage.getItem('devLoggedIn') === 'true';
    if (logged) {
      if (!startedRef.current) { startedRef.current = true; gatedPull(); }
      if (!intervalRef.current) {
        intervalRef.current = setInterval(() => {
          const syncPath = currentSyncPath();
          if (!shouldAutoPollPath(syncPath)) return;
          void pullDatasetsForPath(syncPath);
          void hydrateBusinessRecordsForPath(syncPath);
        }, 60000);
      }
      // 服务端为主全键对账：登录拉取完成后的空闲期对本机全部同步键逐个与服务端裁决，
      // 采纳服务端副本并广播重载使已挂载页面收敛；离线时全局提示一次（每会话仅扫一轮）
      if (!sweepStartedRef.current) {
        sweepStartedRef.current = true;
        const scheduleIdle = () => setTimeout(() => {
          void reconcileAllLocalDatasets(() => {
            if (shouldWarnOffline()) message.warning('无法连接服务器：各页面当前展示本地缓存数据，网络恢复后将自动回到服务端权威数据');
          }, key => isKeyInPathScope(key, currentSyncPath(), {
            username: getSessionUsername(),
            owner: getSessionOwner(),
          })).then(n => {
            if (n > 0) { try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ } }
          }).catch(() => { /* 对账失败保持本机副本 */ });
        }, 15000);
        const requestIdle = (window as any).requestIdleCallback;
        if (requestIdle) requestIdle(scheduleIdle, { timeout: 30000 });
        else scheduleIdle();
      }
      // 登录后初始化聊天 WebSocket
      connectChatWS();
    } else {
      startedRef.current = false;
      setBootstrapDone(false);
      if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null; }
      // 退出登录时断开聊天 WebSocket
      disconnectChatWS();
      setReady(true);
    }
  }, [location.pathname, gatedPull]);

  // 页面已经显示后再拉当前路由的数据；大表下载不再阻塞首屏。
  React.useEffect(() => {
    if (!ready || !bootstrapDone) return;
    const logged = !!localStorage.getItem('username') || localStorage.getItem('devLoggedIn') === 'true';
    if (!logged) return;
    const timer = setTimeout(() => {
      void pullDatasetsForPath(location.pathname);
      void hydrateBusinessRecordsForPath(location.pathname, true);
    }, 120);
    return () => clearTimeout(timer);
  }, [location.pathname, ready, bootstrapDone]);

  // 浏览器切回前台/标签页获得焦点时拉取服务端最新数据，
  // 但添加 30 秒冷却期，避免频繁拉取导致本地新数据被服务端旧数据覆盖
  React.useEffect(() => {
    let lastPullTs = 0;
    const onWake = () => {
      if (!localStorage.getItem('username') && localStorage.getItem('devLoggedIn') !== 'true') return;
      const now = Date.now();
      if (now - lastPullTs < 30000) return; // 30秒冷却
      lastPullTs = now;
      const syncPath = currentSyncPath();
      if (!shouldAutoPollPath(syncPath)) return;
      void pullDatasetsForPath(syncPath);
      void hydrateBusinessRecordsForPath(syncPath);
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') onWake(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onWake);
    };
  }, []);

  React.useEffect(() => {
    installBusinessRecordSync();
  }, []);

  React.useEffect(() => () => { if (intervalRef.current) clearInterval(intervalRef.current); }, []);

  // 长开标签页自愈：部署新版本后仍开着的旧标签页不会自动换包，
  // 用户会继续跑旧 JS（表现为「修复过的 bug 依旧」）；比对 main 包哈希后提示一键刷新
  React.useEffect(() => { startNewVersionWatch(); }, []);

  // 空闲预取供应商首页 chunk（登录默认落地页与跨平台切换目标）：
  // 登录后/刷新后图表与页面 chunk 已在缓存，点击“切换到供应商视图”或落地时不再等懒加载下载
  React.useEffect(() => {
    if (!ready) return;
    const w = window as any;
    const idle = w.requestIdleCallback || ((cb: () => void) => setTimeout(cb, 2000));
    idle(() => { void import('./pages/Dashboard'); });
  }, [ready]);

  // 权限变更与待办数据实时生效：其他浏览器/其他电脑改了权限，或提交了充值申请/盘点任务/提现记录 →
  // 服务端经 WebSocket 广播 dataset_updated → 这里立即增量拉取（无需刷新，也不等 30/60 秒轮询）
  React.useEffect(() => {
    let timer: any = null;
    const pendingKeys = new Set<string>();
    const onRemoteUpdate = (e: Event) => {
      const key = String((e as CustomEvent)?.detail?.key || '');
      const isPerm = isPermSyncKey(key);
      const isBusiness = isBusinessRecordKey(key);
      if (!key) return;
      // 服务端现在会对所有成功落库的业务数据集广播；这里仍按当前路由范围过滤，
      // 只刷新用户正打开页面会消费的数据，其他页面等进入时再强制回源。
      // 范围取 currentSyncPath()（含内嵌子页登记）而非原始路由，使外壳页内切到子页时不会把
      // 子页不消费的大表当成本页数据重拉；跨租户能否读到该键始终由服务端 syncGuard 裁决。
      if (!isKeyInPathScope(key, currentSyncPath(), {
        username: getSessionUsername(),
        owner: getSessionOwner(),
      })) return;
      pendingKeys.add(key);
      if (timer) return; // 600ms 内的多次写入合并为一次拉取
      timer = setTimeout(() => {
        timer = null;
        // 权限键走轻量增量；商品/订单/账单走记录级增量；其他待办键走整表增量。
        // 同一时间窗收到的键全部处理，避免只刷新第一条广播。
        const keys = Array.from(pendingKeys);
        pendingKeys.clear();
        const permissionChanged = keys.some(isPermSyncKey);
        const businessKeys = keys.filter(isBusinessRecordKey);
        const genericKeys = keys.filter(candidate =>
          !isPermSyncKey(candidate) && !isBusinessRecordKey(candidate),
        );
        // 权限键走轻量增量；待办键走整表增量，落地后自动派发 sync-data-updated，
        // 保活页列表与布局层待办弹窗复检随即跟上
        if (permissionChanged) void pullPermDatasets();
        if (genericKeys.length > 0) {
          void pullDatasetsForKeys(genericKeys, { force: true }).then(applied => {
            if (applied > 0) {
              window.dispatchEvent(new CustomEvent('sync-keys-updated', { detail: { keys: genericKeys } }));
            }
          });
        }
        if (businessKeys.length > 0) {
          void Promise.all(businessKeys.map(key => hydrateBusinessRecord(key).catch(() => null)));
        }
      }, 600);
    };
    window.addEventListener(REMOTE_UPDATE_EVENT, onRemoteUpdate);
    return () => {
      window.removeEventListener(REMOTE_UPDATE_EVENT, onRemoteUpdate);
      if (timer) clearTimeout(timer);
    };
  }, []);

  return ready ? <>{children}</> : (
    <div style={{ padding: 24 }}>
      <Skeleton active paragraph={{ rows: 6 }} title={{ width: '40%' }} />
    </div>
  );
};

function App() {
  return (
    <React.Suspense fallback={<Loading />}>
      <SyncGate>
      <Routes>
        {/* 统一认证页面（登录/注册） */}
        <Route path="/login" element={<Auth />} />
        <Route path="/register" element={<Auth />} />
        
        {/* 供应商后台（主布局） */}
        <Route path="/" element={<MainLayout />}>
          <Route index element={<Navigate to="/dashboard" replace />} />
          <Route path="dashboard" element={<Dashboard />} />
          {/* 账号管理 - 专用页面，支持新建子账号 */}
          <Route path="settings/account-manage" element={<AccountManage />} />
          <Route path="settings/role-manage" element={<RoleManage />} />
          <Route path="settings/notification-settings" element={<NotificationSettingsPage />} />
          {/* 对账管理 - 专用页面（菜单已迁至客户管理），旧财务路径重定向 */}
          <Route path="customer/reconciliation" element={<ReconciliationManage />} />
          <Route path="finance/reconciliation" element={<Navigate to="/customer/reconciliation" replace />} />
          {/* 店铺管理 - 内部侧边栏包装页面 */}
          <Route path="finance/shop-management" element={<ShopManagementPage />} />
          <Route path="finance/shop-management/profit" element={<ShopProfitPage />} />
          <Route path="finance/shop-management/list" element={<ShopListPage />} />
          <Route path="finance/shop-management/check" element={<MonthEndCheckPage />} />
          <Route path="finance/shop-management/withdrawal" element={<WithdrawalRecordPage />} />
          <Route path="finance/shop-management/business-license" element={<BusinessLicensePage />} />
          <Route path="finance/shop-management/phone-list" element={<ShopPhoneListPage />} />
          <Route path="finance/shop-management/broadband-list" element={<ShopBroadbandListPage />} />
          {/* 合作管理 - 合作申请 */}
          <Route path="customer/cooperation-manage" element={<CooperationManage />} />
          {/* 客户信息 - 专用页面，显示直接客户和已合作的采购商 */}
          <Route path="customer/customer-info" element={<CustomerInfo />} />
          {/* 客户管理 - 采购价设置（一客一价策略） */}
          <Route path="customer/price-strategy" element={<PriceStrategyPage />} />
          {/* 空间订购 */}
          <Route path="storage-pricing" element={<StoragePricing />} />
          {/* 生产流程模板管理 */}
          <Route path="production/workflow-templates" element={<WorkflowTemplatePage />} />
          {/* 聚水潭多租户授权、只读同步与数据页面 */}
          <Route path="jst/shop" element={<JstDataPage type="data-shop" />} />
          <Route path="jst/product" element={<JstDataPage type="data-product" />} />
          <Route path="jst/logistics" element={<JstDataPage type="data-refund" />} />
          <Route path="jst/data-refund" element={<JstDataPage type="data-refund" />} />
          <Route path="jst/shop-product" element={<JstDataPage type="shop-product" />} />
          <Route path="jst/data-order" element={<JstDataPage type="data-order" />} />
          <Route path="jst/data-inventory" element={<JstDataPage type="data-inventory" />} />
          <Route path="jst/data-outbound" element={<JstDataPage type="data-outbound" />} />
          <Route path="jst/:childKey" element={<JstPage />} />
          {/* 供应商 - 代加工厂（外协代加工合作工厂） */}
          <Route path="supplier/contract-factory" element={<ContractFactoryPage />} />
          {/* 商机市场（发包市场+成品市场，三端自适应） */}
          <Route path="market/opportunity" element={<MarketPage />} />
          {/* 新款进度（供应商/采购商双平台共享同一数据） */}
          <Route path="newstyle/progress" element={<NewStyleProgressPage />} />
          {/* 品牌管理（内含 授权品牌/自有品牌 页签） */}
          <Route path="brandauth/manage" element={<BrandManagePage />} />
          {/* 仓库统计（备货单/配货/急采/工价/工资汇总） */}
          <Route path="ecommerce/warehouse-stats" element={<WarehouseStatsPage />} />
          {/* 电商常用 - 统一路由入口（与旧路由并存，兼容旧链接） */}
          <Route path="ecommerce/progress" element={<NewStyleProgressPage />} />
          <Route path="ecommerce/shop-management" element={<ShopManagementPage />} />
          <Route path="ecommerce/shop-management/profit" element={<ShopProfitPage />} />
          <Route path="ecommerce/shop-management/list" element={<ShopListPage />} />
          <Route path="ecommerce/shop-management/check" element={<MonthEndCheckPage />} />
          <Route path="ecommerce/shop-management/withdrawal" element={<WithdrawalRecordPage />} />
          <Route path="ecommerce/shop-management/business-license" element={<BusinessLicensePage />} />
          <Route path="ecommerce/shop-management/phone-list" element={<ShopPhoneListPage />} />
          <Route path="ecommerce/shop-management/broadband-list" element={<ShopBroadbandListPage />} />
          <Route path="ecommerce/opportunity" element={<MarketPage />} />
          <Route path="ecommerce/manage" element={<BrandManagePage />} />
          {/* 订单毛利率 */}
          <Route path="sales/order-profit" element={<OrderProfitPage />} />
          {/* 报销管理 */}
          <Route path="finance/reimbursement" element={<ReimbursementPage />} />
          {/* 付款申请 */}
          <Route path="finance/payment-request" element={<PaymentRequestPage />} />
          {/* 开票申请（供应商侧收件箱） */}
          <Route path="finance/invoice-apply" element={<InvoiceApplyPage />} />
          {/* 总账薄 */}
          <Route path="finance/general-ledger" element={<GeneralLedgerPage />} />
          <Route path="finance/simple-ledger" element={<SimpleLedgerPage />} />
          {/* 老板看板（经营核心指标汇总） */}
          <Route path="finance/boss-dashboard" element={<BossDashboard />} />
          {/* 人事管理 */}
          <Route path="hr-manage/attendance" element={<AttendancePage />} />
          <Route path="hr-manage/salary" element={<SalaryPage />} />
          <Route path="hr-manage/employee" element={<EmployeePage />} />
          <Route path="hr-manage/shift" element={<ShiftPage />} />
          <Route path="hr-manage/leave" element={<LeavePage />} />
          <Route path="hr-manage/resigned" element={<ResignedPage />} />
          {/* 日常记账 - 三平台共用记账页（须注册在通配路由之前） */}
          <Route path="finance/daily-bookkeeping" element={<DailyBookkeepingPage />} />
          <Route path="finance/daily-bookkeeping-stats" element={<BookkeepingStatsPage />} />
          {/* 库存管理 - 采购入库/库存盘点/库存出库 */}
          <Route path="inventory/purchase-receiving" element={<PurchaseReceivingPage />} />
          <Route path="inventory/inventory-check" element={<InventoryCheckPage />} />
          <Route path="inventory/inventory-outbound" element={<InventoryOutboundPage />} />
          {/* 库存管理 - 生产入库统计（独立统计页，读取生产完工联动数据） */}
          <Route path="inventory/prod-in-stats" element={<ProdInboundStatsPage />} />
          {/* 模具管理 */}
          <Route path="basic-data/mold" element={<MoldPage />} />
          <Route path="basic-data/image-space" element={<ImageSpacePage />} />
          <Route path="basic-data/product-recycle-bin" element={<ProductRecycleBinPage />} />
          {/* 各模块的子功能页面 */}
          <Route path=":moduleKey" element={<ModulePage />} />
          <Route path=":moduleKey/:childKey" element={<ModuleChildPage />} />
        </Route>
        
        {/* 采购商后台（独立布局） */}
        <Route path="/purchaser" element={<PurchaserLayout />}>
          <Route index element={<Navigate to="/purchaser/dashboard" replace />} />
          <Route path="dashboard" element={<PurchaserDashboard />} />
          <Route path="orders" element={<MarketOrdersPage />} />
          <Route path="cooperation" element={<Navigate to="/purchaser/suppliers/cooperation" replace />} />
          <Route path="suppliers" element={<Navigate to="/purchaser/suppliers/list" replace />} />
          <Route path="suppliers/list" element={<PurchaserSupplierList />} />
          {/* 采购商 - 成品市场（商机市场成品模块） */}
          <Route path="market/finished" element={<MarketPage />} />
          {/* 采购商 - 新款进度（与供应商平台共享同一数据） */}
          <Route path="newstyle/progress" element={<NewStyleProgressPage />} />
          {/* 采购商 - 品牌管理（含我的授权书子页签） */}
          <Route path="brandauth/manage" element={<BrandManagePage platform="purchaser" />} />
          {/* 采购商 - 仓库统计（与供应商平台共享同一数据） */}
          <Route path="ecommerce/warehouse-stats" element={<WarehouseStatsPage />} />
          {/* 采购商 - 电商常用统一路由 */}
          <Route path="ecommerce/progress" element={<NewStyleProgressPage />} />
          <Route path="ecommerce/manage" element={<BrandManagePage platform="purchaser" />} />
          <Route path="ecommerce/shop-management" element={<ShopManagementPage />} />
          <Route path="ecommerce/shop-management/profit" element={<ShopProfitPage />} />
          <Route path="ecommerce/shop-management/list" element={<ShopListPage />} />
          <Route path="ecommerce/shop-management/check" element={<MonthEndCheckPage />} />
          <Route path="ecommerce/shop-management/withdrawal" element={<WithdrawalRecordPage />} />
          <Route path="ecommerce/shop-management/business-license" element={<BusinessLicensePage />} />
          <Route path="ecommerce/shop-management/phone-list" element={<ShopPhoneListPage />} />
          <Route path="ecommerce/shop-management/broadband-list" element={<ShopBroadbandListPage />} />
          <Route path="suppliers/factory-list" element={<ContractFactoryPage title="加工厂列表" />} />
          <Route path="suppliers/bill" element={<PurchaserBillPage />} />
          <Route path="suppliers/cooperation" element={<PurchaserCooperationManage />} />
          {/* 商品资料 - 成品页面（与供应商平台基础数据-成品共享同一数据和功能） */}
          <Route path="product-data/:childKey" element={<ModuleChildPage />} />
          <Route path="profile" element={<PurchaserProfile />} />
          {/* 系统设置 - 与供应商平台完全一致 */}
          <Route path="settings/account-manage" element={<AccountManage />} />
          <Route path="settings/role-manage" element={<RoleManage />} />
          <Route path="settings/notification-settings" element={<NotificationSettingsPage />} />
          <Route path="settings/:childKey" element={<ModuleChildPage />} />
          {/* 财务管理 - 通配finance下未显式声明的子页面（如银行账户等） */}
          {/* 报销管理 */}
          <Route path="finance/reimbursement" element={<ReimbursementPage />} />
          <Route path="finance/payment-request" element={<PaymentRequestPage />} />
          <Route path="finance/invoice-apply" element={<InvoiceApplyPage />} />
          <Route path="finance/daily-bookkeeping" element={<DailyBookkeepingPage />} />
          <Route path="finance/daily-bookkeeping-stats" element={<BookkeepingStatsPage />} />
          <Route path="finance/general-ledger" element={<GeneralLedgerPage />} />
          <Route path="finance/simple-ledger" element={<SimpleLedgerPage />} />
          <Route path="finance/boss-dashboard" element={<BossDashboard />} />
          <Route path="finance/:childKey" element={<ModuleChildPage />} />
          {/* 对账管理（菜单已迁至供应商菜单），旧财务路径重定向 */}
          <Route path="suppliers/reconciliation" element={<ReconciliationManage />} />
          <Route path="finance/reconciliation" element={<Navigate to="/purchaser/suppliers/reconciliation" replace />} />
          {/* 店铺管理 - 内部侧边栏包装页面 */}
          <Route path="finance/shop-management" element={<ShopManagementPage />} />
          <Route path="finance/shop-management/profit" element={<ShopProfitPage />} />
          <Route path="finance/shop-management/list" element={<ShopListPage />} />
          <Route path="finance/shop-management/check" element={<MonthEndCheckPage />} />
          <Route path="finance/shop-management/withdrawal" element={<WithdrawalRecordPage />} />
          <Route path="finance/shop-management/business-license" element={<BusinessLicensePage />} />
          <Route path="finance/shop-management/phone-list" element={<ShopPhoneListPage />} />
          <Route path="finance/shop-management/broadband-list" element={<ShopBroadbandListPage />} />
          {/* 空间订购 */}
          <Route path="storage-pricing" element={<StoragePricing />} />
        </Route>

        {/* 供应商合作确认页面（独立页面，通过链接访问） */}
        <Route path="/cooperation-confirm/:token" element={<CooperationConfirmPage />} />

        {/* 货盘公开分享页（独立页面，无需登录，分享链接直达） */}
        <Route path="/shared/inventory" element={<SharedInventoryPage />} />

        {/* 购物车分享公开页（独立页面，供应商打开链接可一键生成订单） */}
        <Route path="/shared/cart" element={<SharedCartPage />} />

        {/* 品牌授权外部申请公开页（代理商无需登录提交授权申请） */}
        <Route path="/brand-apply/:code" element={<BrandApplyPage />} />

        {/* 授权书公开查询页（无需登录，凭随机 shareCode 查看/下载） */}
        <Route path="/brand-cert/:shareCode" element={<BrandCertPage />} />

        {/* 加工厂后台（独立布局，与采购商平台类似） */}
        <Route path="/factory" element={<FactoryLayout />}>
          <Route index element={<Navigate to="/factory/dashboard" replace />} />
          <Route path="dashboard" element={<div style={{ padding: 24 }}><h2>加工厂首页</h2><p>欢迎来到外协代加工厂管理平台</p></div>} />
          <Route path="cooperation" element={<FactoryCooperationPage />} />
          <Route path="market/opportunity" element={<MarketPage />} />
          {/* 加工订单/财务管理 - 复用通用子页面 */}
          <Route path="production/:childKey" element={<ModuleChildPage />} />
          <Route path="finance/reimbursement" element={<ReimbursementPage />} />
          <Route path="finance/daily-bookkeeping" element={<DailyBookkeepingPage />} />
          <Route path="finance/daily-bookkeeping-stats" element={<BookkeepingStatsPage />} />
          <Route path="finance/general-ledger" element={<GeneralLedgerPage />} />
          <Route path="finance/simple-ledger" element={<SimpleLedgerPage />} />
          <Route path="finance/:childKey" element={<ModuleChildPage />} />
          {/* 系统设置 - 与供应商平台完全一致 */}
          <Route path="settings/account-manage" element={<AccountManage />} />
          <Route path="settings/role-manage" element={<RoleManage />} />
          <Route path="settings/notification-settings" element={<NotificationSettingsPage />} />
          <Route path="settings/:childKey" element={<ModuleChildPage />} />
          {/* 企业信息 */}
          <Route path="profile" element={<div style={{ padding: 24 }}><h2>企业信息</h2><p>加工厂企业资料维护</p></div>} />
        </Route>


        {/* 供应商邀约合作落地页（链接仅携带公司编号；已登录跳转供应商列表页弹窗受理） */}
        <Route path="/purchaser-invite/:token" element={<PurchaserInvitePage />} />

        {/* 开发者后台（独立布局：客户管理/业绩分析/系统设置）；登录地址后缀混淆，不对外公开 */}
        <Route path="/xunnengs/entry-7x2qf9" element={<DevLogin />} />
        <Route path="/xunnengs/dashboard" element={<Navigate to="/xunnengs/customers/all" replace />} />
        <Route path="/xunnengs" element={<DevLayout />}>
          <Route index element={<Navigate to="/xunnengs/customers/all" replace />} />
          {/* 客户管理：现有注册客户列表即客户列表 */}
          <Route path="customers/all" element={<DevDashboard />} />
          <Route path="customers/orders" element={<DevOrdersPage />} />
          <Route path="customers/mine" element={<DevDashboard />} />
          <Route path="customers/pool" element={<DevDashboard />} />
          <Route path="customers/stats" element={<DevCustomerStats />} />
          {/* 业绩分析（参考 my-crm analytics/*） */}
          <Route path="analytics/payment" element={<DevStaffPaymentPage />} />
          <Route path="analytics/group-stats" element={<DevGroupStatsPage />} />
          <Route path="analytics/action-points" element={<DevActionPointsPage />} />
          <Route path="analytics/points-stats" element={<DevPointsStatsPage />} />
          <Route path="analytics/performance" element={<DevPerformanceNewPage />} />
          {/* 系统设置：开发者子账号管理 / 角色权限 / 积分兑换奖品 */}
          <Route path="settings/accounts" element={<DevAccountManage />} />
          <Route path="settings/roles" element={<DevRolesPage />} />
          <Route path="settings/points" element={<DevPointsRewardsPage />} />
          <Route path="settings/feedback" element={<DevFeedbackPage />} />
          <Route path="settings/announcement" element={<DevAnnouncementPage />} />
          <Route path="settings/integration" element={<DevIntegrationSettings />} />
        </Route>
      </Routes>
      </SyncGate>
    </React.Suspense>
  );
}

export default App;
