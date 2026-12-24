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
});
