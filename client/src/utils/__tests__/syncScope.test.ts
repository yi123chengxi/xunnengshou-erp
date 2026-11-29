import { isBootstrapSyncKey, isKeyInPathScope } from '../syncScope';

describe('syncScope', () => {
  it('启动只加载账号、权限和菜单必需数据', () => {
    expect(isBootstrapSyncKey('registeredUsers')).toBe(true);
    expect(isBootstrapSyncKey('accounts_main001')).toBe(true);
    expect(isBootstrapSyncKey('roles_main001')).toBe(true);
    expect(isBootstrapSyncKey('pageData_sales_order-manage_main001')).toBe(false);
    expect(isBootstrapSyncKey('brandauth_apps_main001')).toBe(false);
  });

  it('简易账簿不加载商品、订单、品牌和人事大表', () => {
    const path = '/finance/simple-ledger';
    expect(isKeyInPathScope('daily_bookkeeping_main001', path)).toBe(true);
    expect(isKeyInPathScope('general_ledger_entries_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(false);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(false);
    expect(isKeyInPathScope('brandauth_apps_main001', path)).toBe(false);
    expect(isKeyInPathScope('hr_employee_profiles_main001', path)).toBe(false);
  });

  it('商品页只加载商品相关大表', () => {
    const path = '/basic-data/product-list';
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('bom_product1_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(false);
    expect(isKeyInPathScope('brandauth_apps_main001', path)).toBe(false);
  });

  it('供应商列表可加载合作和信用额度，但不拉品牌大表', () => {
    const path = '/purchaser/suppliers/list';
    expect(isKeyInPathScope('published_credit_supplier01', path)).toBe(true);
    expect(isKeyInPathScope('boundPurchasers_supplier01', path)).toBe(true);
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('brandauth_apps_supplier01', path)).toBe(false);
  });

  it('仓库统计加载商品、订单、库存和仓库数据，不拉无关品牌表', () => {
    const path = '/ecommerce/warehouse-stats';
    expect(isKeyInPathScope('pageData_basic-data_product-list_main001', path)).toBe(true);
    expect(isKeyInPathScope('pageData_sales_order-manage_main001', path)).toBe(true);
    expect(isKeyInPathScope('inventory_outbound_main001', path)).toBe(true);
    expect(isKeyInPathScope('ws_stock_main001', path)).toBe(true);
    expect(isKeyInPathScope('brandauth_apps_main001', path)).toBe(false);
  });
});
