import {
  clearEmbeddedSyncPath,
  effectiveSyncPath,
  isBootstrapSyncKey,
  isKeyInPathScope,
  setEmbeddedSyncPath,
  shouldAutoPollPath,
  syncScopeForPath,
} from '../syncScope';

describe('syncScope', () => {
  afterEach(() => clearEmbeddedSyncPath());
  it('启动只加载账号、权限和菜单必需数据', () => {
    expect(isBootstrapSyncKey('registeredUsers')).toBe(true);
    expect(isBootstrapSyncKey('accounts_main001')).toBe(true);
    expect(isBootstrapSyncKey('roles_main001')).toBe(true);
    expect(isBootstrapSyncKey('pageData_sales_order-manage_main001')).toBe(false);
    expect(isBootstrapSyncKey('brandauth_apps_main001')).toBe(false);
  });

  it('启动只加载本人和主账号的权限覆写，不拉其他成员覆写', () => {
    const identity = { username: 'sub001', owner: 'main001' };
    expect(isBootstrapSyncKey('user_perm_overrides_sub001', identity)).toBe(true);
    expect(isBootstrapSyncKey('user_perm_overrides_main001', identity)).toBe(true);
    expect(isBootstrapSyncKey('user_perm_overrides_other001', identity)).toBe(false);
  });

  it('简易账簿不加载商品、订单、品牌和人事大表', () => {
    const path = '/finance/simple-ledger';
    expect(isKeyInPathScope('daily_bookkeeping_main001', path)).toBe(true);
    expect(isKeyInPathScope('general_ledger_entries_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(false);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(false);
    expect(isKeyInPathScope('brandauth_apps_main001', path)).toBe(false);
    expect(isKeyInPathScope('hr_employee_profiles_main001', path)).toBe(false);
    expect(isKeyInPathScope('user_perm_overrides_main001', path, { username: 'main001', owner: 'main001' })).toBe(true);
    expect(isKeyInPathScope('user_perm_overrides_other001', path, { username: 'main001', owner: 'main001' })).toBe(false);
  });

  it('商品页只加载商品相关大表', () => {
    const path = '/basic-data/product-list';
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('bom_product1_main001', path)).toBe(true);
    expect(isKeyInPathScope('detail_bom_name_fields_sub001', path)).toBe(true);
    expect(isKeyInPathScope('colWidths_mold_sub001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(false);
    expect(isKeyInPathScope('brandauth_apps_main001', path)).toBe(false);
  });

  it('商品回收站加载正式商品与回收站数据', () => {
    const path = '/basic-data/product-recycle-bin';
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('basic_data_product_recycle_bin_main001', path)).toBe(true);
  });

  it('供应商列表可加载合作和信用额度，但不拉品牌大表', () => {
    const path = '/purchaser/suppliers/list';
    expect(isKeyInPathScope('published_credit_supplier01', path)).toBe(true);
    expect(isKeyInPathScope('boundPurchasers_supplier01', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('brandauth_apps_supplier01', path)).toBe(false);
  });

  it('仓库统计只加载 ws 与店铺月度数据，不拉商品、订单和品牌表', () => {
    const path = '/ecommerce/warehouse-stats';
    expect(isKeyInPathScope('ws_stock_main001', path)).toBe(true);
    expect(isKeyInPathScope('ws_orderLabel_main001', path)).toBe(false);
    expect(isKeyInPathScope('shop_info_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(false);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(false);
    expect(isKeyInPathScope('inventory_outbound_main001', path)).toBe(false);
    expect(isKeyInPathScope('brandauth_apps_main001', path)).toBe(false);
  });

  it('店铺管理营业执照页会同步营业执照和店铺数据', () => {
    const path = '/ecommerce/shop-management';
    expect(isKeyInPathScope('business_license_main001', path)).toBe(true);
    expect(isKeyInPathScope('shop_info_main001', path)).toBe(true);
    expect(isKeyInPathScope('sales_stats_main001', path)).toBe(true);
    expect(isKeyInPathScope('platform_labor_pricing_main001', path)).toBe(true);
  });

  it('电商入口的宽带账号列表同步付款申请，保证充值明细跨电脑实时更新', () => {
    const path = '/ecommerce/shop-management/broadband-list';
    expect(isKeyInPathScope('broadband_accounts_main001', path)).toBe(true);
    expect(isKeyInPathScope('payment_requests_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(false);

    // 从店铺管理外壳内部切换到该页时，地址栏不变，也必须按真实子页收窄同步范围。
    setEmbeddedSyncPath(path);
    const outerPath = '/ecommerce/shop-management';
    expect(isKeyInPathScope('broadband_accounts_main001', outerPath)).toBe(true);
    expect(isKeyInPathScope('payment_requests_main001', outerPath)).toBe(true);
  });

  it('营业执照页关闭定时/回焦自动轮询，其他页面保持自动轮询', () => {
    expect(shouldAutoPollPath('/finance/shop-management/business-license')).toBe(false);
    expect(shouldAutoPollPath('/ecommerce/shop-management/business-license/')).toBe(false);
    expect(shouldAutoPollPath('/purchaser/finance/shop-management/business-license?tab=license')).toBe(false);
    expect(shouldAutoPollPath('/finance/shop-management/withdrawal')).toBe(true);
    expect(shouldAutoPollPath('/purchaser/ecommerce/manage')).toBe(true);
  });

  it('店铺管理内嵌营业执照页时，外层路由也按真实子页关闭轮询并收窄同步键', () => {
    const outerPath = '/finance/shop-management';
    const licensePath = '/finance/shop-management/business-license';
    setEmbeddedSyncPath(licensePath);
    expect(effectiveSyncPath(outerPath)).toBe(licensePath);
    expect(shouldAutoPollPath(outerPath)).toBe(false);
    expect(isKeyInPathScope('business_license_main001', outerPath)).toBe(true);
    expect(isKeyInPathScope('invoice_record_main001', outerPath)).toBe(true);
    expect(isKeyInPathScope('sales_stats_main001', outerPath)).toBe(true);
    expect(isKeyInPathScope('ws_stock_main001', outerPath)).toBe(false);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', outerPath)).toBe(false);
    expect(isKeyInPathScope('pageData_customer_bill-detail_main001', outerPath)).toBe(false);
    clearEmbeddedSyncPath(licensePath);
    expect(shouldAutoPollPath(outerPath)).toBe(true);
  });

  it('设置页仍可加载服务端允许的成员权限覆写', () => {
    expect(isKeyInPathScope('user_perm_overrides_sub001', '/settings/account-manage', {
      username: 'main001',
      owner: 'main001',
    })).toBe(true);
  });

  it('库存盘点只加载盘点单、商品和库存日志，不拉订单与仓库统计表', () => {
    const path = '/inventory/inventory-check';
    expect(isKeyInPathScope('inventory_check_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('stock_change_log_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(false);
    expect(isKeyInPathScope('ws_orderLabel_main001', path)).toBe(false);
  });

  it('对账管理路由只同步反馈线程，不再把几十个旧对账库/模板键纳入普通拉取', () => {
    ['/customer/reconciliation', '/purchaser/suppliers/reconciliation'].forEach(path => {
      expect(syncScopeForPath(path)).toEqual(['recon_feedback']);
      expect(isKeyInPathScope('recon_feedback', path)).toBe(true);
      expect(isKeyInPathScope('recon_db_supplier_main001', path)).toBe(false);
      expect(isKeyInPathScope('print_template_tag_main001', path)).toBe(false);
      expect(isKeyInPathScope('visible_columns_sales_order-manage_main001', path)).toBe(false);
    });
  });

  // ============ effectiveSyncPath 作用域契约（App.tsx 广播过滤与定时拉取的作用域来源） ============

  const PROBE_KEYS = [
    'business_license_main001', 'invoice_record_main001', 'shop_info_main001', 'sales_stats_main001',
    'platform_labor_pricing_main001', 'ws_stock_main001', 'daily_bookkeeping_main001',
    'general_ledger_entries_main001', 'pageData_basic-data_product-list_main001',
    'pageData_sales_order-manage_main001', 'pageData_customer_bill-detail_main001',
    'brandauth_apps_main001', 'hr_employee_profiles_main001', 'inventory_outbound_main001',
    'published_credit_supplier01', 'boundPurchasers_supplier01',
  ];
  const admitted = (path: string) => PROBE_KEYS.filter(k => isKeyInPathScope(k, path));

  it('未登记内嵌路径时与旧口径（直接用路由）逐字等价', () => {
    // 这些用例覆盖子路由、别名路由、带查询/锚点与尾斜杠的形态
    expect(effectiveSyncPath('/finance/shop-management')).toBe('/finance/shop-management');
    expect(effectiveSyncPath('/purchaser/finance/shop-management')).toBe('/purchaser/finance/shop-management');
    expect(effectiveSyncPath('/ecommerce/shop-management/business-license/')).toBe('/ecommerce/shop-management/business-license');
    expect(effectiveSyncPath('/purchaser/finance/shop-management/business-license?tab=license#x')).toBe('/purchaser/finance/shop-management/business-license');
    expect(effectiveSyncPath('/')).toBe('/');
    expect(effectiveSyncPath('')).toBe('/');
    // 未登记时的接受集必须与直接按同一路由判定完全一致（没有隐性放宽）
    ['/finance/shop-management', '/finance/simple-ledger', '/basic-data/product-list'].forEach(path => {
      expect(admitted(path)).toEqual(admitted(`${path}/`));
      expect(admitted(path)).toEqual(admitted(`${path}?tab=1`));
    });
  });

  it('内嵌子页登记后是替换而非并集：外壳独有的键不得在外壳路由下被接受', () => {
    const outer = '/finance/shop-management';
    const child = '/finance/shop-management/business-license';
    const outerSet = admitted(outer);
    const childSet = admitted(child);

    setEmbeddedSyncPath(child);
    const embeddedSet = admitted(outer);

    // 1) 内嵌态接受集 == 直接访问子页的接受集（不叠加外壳作用域）
    expect(embeddedSet).toEqual(childSet);
    // 2) 外壳独有键在内嵌态一律落选（有人改成并集时本条即失效）
    const outerOnly = outerSet.filter(k => !childSet.includes(k));
    expect(embeddedSet.filter(k => outerOnly.includes(k))).toEqual([]);
    // 3) 子页独有键在内嵌态全部放行（这是登记内嵌路径的唯一目的）
    const childOnly = childSet.filter(k => !outerSet.includes(k));
    expect(embeddedSet.filter(k => childOnly.includes(k))).toEqual(childOnly);
  });

  it('内嵌态不放宽归属门禁：他人权限覆写依旧拒收', () => {
    const outer = '/finance/shop-management';
    const child = '/finance/shop-management/business-license';
    const identity = { username: 'main001', owner: 'main001' };
    // 基线：只有设置类路由才允许批量加载服务端放行范围内的成员覆写
    expect(isKeyInPathScope('user_perm_overrides_sub001', '/settings/account-manage', identity)).toBe(true);
    setEmbeddedSyncPath(child);
    expect(isKeyInPathScope('user_perm_overrides_other001', outer, identity)).toBe(false);
    expect(isKeyInPathScope('user_perm_overrides_other001', '/finance/shop-management', identity)).toBe(false);
    // 业务页（含内嵌态）只放行本人/主账号自己的覆写
    expect(isKeyInPathScope('user_perm_overrides_main001', outer, identity)).toBe(true);
    expect(isKeyInPathScope('user_perm_overrides_sub001', outer, identity)).toBe(false);
    // 内嵌登记会替换设置路由的判定口径，清除后设置页批量加载能力恢复正常
    clearEmbeddedSyncPath(child);
    expect(isKeyInPathScope('user_perm_overrides_sub001', '/settings/account-manage', identity)).toBe(true);
  });

  it('陈旧卸载不得抹掉其他页面的内嵌登记，清除后回到路由自身作用域', () => {
    const outer = '/finance/shop-management';
    const child = '/finance/shop-management/business-license';
    const outerSet = admitted(outer);
    setEmbeddedSyncPath(child);
    // 另一个外壳页卸载时传入不匹配的路径：不得误清当前登记
    clearEmbeddedSyncPath('/ecommerce/shop-management/business-license');
    expect(effectiveSyncPath(outer)).toBe(child);
    expect(admitted(outer)).toEqual(admitted(child));
    // 只有路径匹配才清除，清除后完全回到外层路由自己的接受集
    clearEmbeddedSyncPath(child);
    expect(effectiveSyncPath(outer)).toBe(outer);
    expect(admitted(outer)).toEqual(outerSet);
    // 收窄确实发生过：内嵌态比外层路由自身少掉外壳独有键，清除后又全部回来
    expect(outerSet.length).toBeGreaterThan(admitted(child).length);
  });
});
