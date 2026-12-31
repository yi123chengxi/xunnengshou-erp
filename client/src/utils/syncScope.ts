/**
 * 首屏同步范围。
 *
 * 启动只同步登录、权限、菜单和少量全局配置；业务大表通过当前路由按需同步。
 * 这里只做键名归类，不读取页面状态，便于单测和后续继续细化。
 */

const BOOTSTRAP_EXACT = new Set([
  'registeredUsers',
  'company_renames',
  // 供应商/客户编码全局登记簿：启动即拉，否则新增主体时看不到全网已占用编码，无法保证全系统不重复
  'entity_codes',
  'subscription_orders',
  'storage_orders',
]);

const BOOTSTRAP_PREFIXES = [
  'accounts_',
  'account_groups_',
  'roles_',
  'role_permsettings_',
  'preset_role_overrides_',
  'preset_acct_deny_rev_',
  'notification_settings_',
  'user_notice_',
];

const UI_CONFIG_PREFIXES = [
  'colWidths_',
  'visible_columns_',
  'vc_merged_',
  'mainTablePageSize_',
  'detail_bom_name_fields_',
  'print_template_',
];

const PRODUCT_PREFIXES = [
  'basic_data_product_recycle_bin_',
  'pageData_basic-data_',
  'bom_',
  'prodImgUrl_',
  'batchAddTemplates_',
  'addColorSpecTemplates_',
  'moldFieldOrder_',
  'moldFieldVis_',
  'product_visible_columns_',
];

const SALES_PREFIXES = [
  'pageData_sales_',
  'sales_outbound_',
  'purchaser_pushed_orders',
  'market_trade_orders',
  'orderQtyTemplates_',
  'order_tags_',
  'pickListFields_',
  'salesFieldOrder_',
  'salesFieldVisibility_',
  'picking_reject_reasons_',
  'bom_',
  'prodImgUrl_',
];

const CUSTOMER_PREFIXES = [
  'pageData_customer_',
  'customerReceipts_',
  'customer_statements_',
  'customer_del_tomb_',
  'autoReconSettings_',
  'price_strategy_',
  'published_credit_',
  'boundPurchasers_',
  'purchaser_suppliers_',
  'cooperation_',
  'payment_requests_',
  'payment_request_managers_',
  'supplier_receipt_inbox_',
  'invoice_record_',
  'invoice_apply_requests_',
  'supplier_payments_',
  'purchaser_bills_',
  'recon_',
  'customerFieldOrder_',
  'customerFieldVisibility_',
  'supplierFieldOrder_',
  'supplierFieldVisibility_',
  'custom_',
];

const PRODUCTION_PREFIXES = [
  'pageData_production_',
  'pageData_basic-data_product-list_',
  'production_schedule_lines_',
  'productionFeeQty_',
  'sb_deferred_',
  'stock_change_log_',
  'sales_outbound_',
  'purchaser_pushed_orders',
  'bom_',
  'prodImgUrl_',
];

const PURCHASE_PREFIXES = [
  'pageData_purchase_',
  'pageData_basic-data_product-list_',
  'purchaser_bills_',
  'supplier_payments_',
  'purchase_receiving_',
  'recon_',
  'bom_',
  'prodImgUrl_',
  'purchaser_pushed_orders',
];

const INVENTORY_PREFIXES = [
  'pageData_inventory_',
  'pageData_basic-data_product-list_',
  'warehouses_',
  'inventory_check_',
  'inventory_outbound_',
  'purchase_receiving_',
  'stock_change_log_',
  'sales_outbound_',
  'inventoryBanner_',
  'ws_',
  'bom_',
  'prodImgUrl_',
];

const FINANCE_PREFIXES = [
  'pageData_finance_',
  'reimbursement_',
  'receiving_accounts_',
  'daily_bookkeeping_',
  'daily_book_categories_',
  'daily_book_main_categories_',
  'general_ledger_',
  'ledger_',
  'other_payables_',
  'other_receivables_',
  'bank_reconciliation_',
  'bank_access_log_',
  'installment_posted_',
  'tax_rate_templates_',
  'invoice_apply_settings_',
  'auto_order_bill_sync_',
  'payment_requests_',
  'payment_request_managers_',
  'broadband_accounts_',
  'invoice_record_',
  'invoice_apply_requests_',
  'customerReceipts_',
  'supplier_payments_',
  'purchaser_pushed_orders',
  'recharge_finance_manager_',
  'pageData_sales_finance-audit_',
  'pageData_customer_bill-detail_',
  'pageData_sales_order-manage_',
];

const LEDGER_PREFIXES = [
  'pageData_finance_',
  'reimbursement_',
  'receiving_accounts_',
  'daily_bookkeeping_',
  'daily_book_categories_',
  'daily_book_main_categories_',
  'general_ledger_',
  'ledger_',
  'other_payables_',
  'other_receivables_',
  'bank_reconciliation_',
  'installment_posted_',
  'tax_rate_templates_',
  'invoice_apply_settings_',
  'auto_order_bill_sync_',
];

const HR_PREFIXES = [
  'hr_',
  'account_groups_',
  'notification_settings_',
];

const SETTINGS_PREFIXES = [
  'pageData_settings_',
  'customBanks_',
  'business_license_',
  'notification_settings_',
  'roles_',
  'role_permsettings_',
  'preset_role_overrides_',
  'preset_acct_deny_rev_',
  'user_perm_overrides_',
];

const ECOMMERCE_PREFIXES = [
  'market_',
  'newstyle_',
  'shop_info_',
  'shop_phone_list_',
  'broadband_accounts_',
  'shop_profit_',
  'shopmgr_',
  'business_license_',
  'accounting_companies_',
  'sales_stats_',
  'sales_task_status_',
  'platform_labor_pricing_',
  'month_end_',
  'withdrawal_',
  'recharge_record_',
  'recharge_finance_manager_',
  'inventoryBanner_',
  'published_credit_',
  'price_strategy_',
  'ws_',
];

const BUSINESS_LICENSE_PREFIXES = [
  'business_license_',
  'invoice_record_',
  'invoice_apply_requests_',
  'invoice_apply_settings_',
  'shop_info_',
  'sales_stats_',
  'accounting_companies_',
];

const WAREHOUSE_STATS_PREFIXES = [
  'ws_',
  'shop_info_',
  'shop_profit_',
  'shopmgr_',
  'month_end_',
  'withdrawal_',
  'recharge_record_',
  'inventoryBanner_',
];

const INVENTORY_PAGE_SCOPES: Record<string, string[]> = {
  'inventory/inventory-check': [
    'inventory_check_',
    'pageData_basic-data_product-list_',
    'stock_change_log_',
    'prodImgUrl_',
  ],
  'inventory/purchase-receiving': [
    'purchase_receiving_',
    'pageData_basic-data_product-list_',
    'stock_change_log_',
    'prodImgUrl_',
  ],
  'inventory/inventory-outbound': [
    'inventory_outbound_',
    'pageData_basic-data_product-list_',
    'stock_change_log_',
    'prodImgUrl_',
  ],
  'inventory/prod-in-stats': [
    'pageData_inventory_prod-in-stats_',
    'pageData_basic-data_product-list_',
    'pageData_production_production-order_',
    'stock_change_log_',
    'prodImgUrl_',
  ],
  'inventory/sales-out-stats': [
    'sales_outbound_',
    'pageData_sales_order-manage_',
    'pageData_basic-data_product-list_',
    'sos_fieldOrder_',
    'sos_fieldVis_',
    'prodImgUrl_',
  ],
};

const BRAND_PREFIXES = [
  'brandauth_',
];

const DEV_PREFIXES = [
  'dev_',
  'month_end_return_',
  'month_end_ship_',
  'recharge_record_',
  'supplier_analytics_',
  'purchaser_analytics_',
];

const SHARE_PREFIXES = [
  'market_',
  'purchaser_pushed_orders',
  'published_credit_',
  'pageData_basic-data_product-list_',
];

function startsWithAny(key: string, prefixes: string[]): boolean {
  return prefixes.some(prefix => key === prefix || key.startsWith(prefix));
}

const normalizePath = (rawPath: string): string =>
  String(rawPath || '/').split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';

let embeddedSyncPath = '';

/**
 * 店铺管理这类“外壳页面”通过内部菜单切换子页时，地址栏不会变化。
 * 由外壳把当前真实子页路径登记到同步层，避免全局轮询按外层路径误判。
 */
export function setEmbeddedSyncPath(rawPath: string): void {
  embeddedSyncPath = rawPath ? normalizePath(rawPath) : '';
}

export function clearEmbeddedSyncPath(expectedPath?: string): void {
  if (!expectedPath || embeddedSyncPath === normalizePath(expectedPath)) embeddedSyncPath = '';
}

/**
 * 同步层实际使用的作用域路径：已登记内嵌子页时取子页，否则取归一化后的路由。
 *
 * 作用域契约（勿在不补测的情况下改动）：
 * 1. 未登记内嵌路径时本函数等价于 normalizePath(rawPath)，与改用 routeRef.current 之前的旧口径逐字相同；
 * 2. 登记内嵌路径时，允许的同步键集合恰好等于“直接在地址栏访问该子页”时的集合，
 *    即外壳路由只会被子页自身的作用域替换，不会把外壳与子页两个集合并起来放宽；
 * 3. 本函数只决定本机接受哪些广播/拉取，不构成任何授权：user_perm_overrides_* 一类
 *    带归属含义的键仍由 identity（username/owner）与路由双重限定，跳租户读取的裁决权在服务端 syncGuard。
 */
export function effectiveSyncPath(rawPath: string): string {
  return embeddedSyncPath || normalizePath(rawPath);
}

function merged(base: string[], extra: string[] = []): string[] {
  return Array.from(new Set([...base, ...UI_CONFIG_PREFIXES, ...extra]));
}

export interface SyncScopeIdentity {
  username?: string;
  owner?: string;
}

function isOwnPermissionOverride(key: string, identity?: SyncScopeIdentity): boolean {
  if (!key.startsWith('user_perm_overrides_')) return false;
  if (!identity) return false;
  const target = key.slice('user_perm_overrides_'.length);
  return !!target && (target === identity.username || target === identity.owner);
}

export function isBootstrapSyncKey(key: string, identity?: SyncScopeIdentity): boolean {
  return BOOTSTRAP_EXACT.has(key)
    || startsWithAny(key, BOOTSTRAP_PREFIXES)
    || isOwnPermissionOverride(key, identity);
}

export function syncScopeForPath(rawPath: string): string[] {
  const path = normalizePath(effectiveSyncPath(rawPath));

  // 对账管理已迁记录级真表：普通同步只保留反馈线程；对账记录/账单分别走
  // /api/reconciliation 与 /api/bizdata 记录级接口，避免路由拉取几十个无关整库键。
  if (path === '/customer/reconciliation' || path === '/purchaser/suppliers/reconciliation') {
    return ['recon_feedback'];
  }
  if (/^\/(shared|brand-apply|brand-cert|cooperation-confirm|purchaser-invite)(\/|$)/.test(path)) {
    return merged(SHARE_PREFIXES);
  }
  if (path.startsWith('/xunnengs')) return merged(DEV_PREFIXES);
  if (/^\/(?:purchaser\/)?finance\/(simple-ledger|daily-bookkeeping|daily-bookkeeping-stats)/.test(path)) {
    return merged(LEDGER_PREFIXES);
  }
  if (/(?:^|\/)shop-management\/business-license$/.test(path)) {
    return merged(BUSINESS_LICENSE_PREFIXES);
  }
  // 宽带账号列表的充值明细来自收/付申请真表；电商入口没有 finance 路由前缀，
  // 必须显式把付款申请纳入本页同步范围，否则其他电脑支付成功的广播会被过滤。
  if (/(?:^|\/)shop-management\/broadband-list$/.test(path)) {
    return merged([...ECOMMERCE_PREFIXES, 'payment_requests_']);
  }
  if (path === '/ecommerce/warehouse-stats') {
    return merged(WAREHOUSE_STATS_PREFIXES);
  }
  const inventoryScope = INVENTORY_PAGE_SCOPES[path.replace(/^\//, '')];
  if (inventoryScope) return merged(inventoryScope);
  if (path === '/ecommerce/manage') {
    return merged([...ECOMMERCE_PREFIXES, ...BRAND_PREFIXES, ...PRODUCT_PREFIXES]);
  }
  if (path.startsWith('/finance/shop-management')) {
    return merged([...FINANCE_PREFIXES, ...ECOMMERCE_PREFIXES, ...PRODUCT_PREFIXES]);
  }
  if (path === '/finance/boss-dashboard') {
    return merged([...FINANCE_PREFIXES, ...SALES_PREFIXES, ...PRODUCT_PREFIXES, ...INVENTORY_PREFIXES]);
  }
  if (path.startsWith('/factory/finance')) return merged([...FINANCE_PREFIXES, ...CUSTOMER_PREFIXES]);
  if (path.startsWith('/factory')) return merged([...PRODUCTION_PREFIXES, ...CUSTOMER_PREFIXES]);
  if (/^\/purchaser\/finance\/reimbursement/.test(path)) return merged([...FINANCE_PREFIXES, ...CUSTOMER_PREFIXES]);
  if (path.startsWith('/purchaser/finance')) return merged(FINANCE_PREFIXES);
  if (/^\/(purchaser|factory)\/settings(\/|$)/.test(path)) return merged(SETTINGS_PREFIXES);
  if (/^\/purchaser\/suppliers(\/|$)/.test(path)) return merged([...CUSTOMER_PREFIXES, ...PRODUCT_PREFIXES]);
  if (path.startsWith('/purchaser/product-data')) return merged(PRODUCT_PREFIXES);
  if (path.startsWith('/purchaser/orders')) return merged([...SALES_PREFIXES, 'market_']);
  if (/^\/purchaser\/(ecommerce|newstyle|brandauth|market)(\/|$)/.test(path)) {
    return merged([
      ...ECOMMERCE_PREFIXES,
      ...PRODUCT_PREFIXES,
      ...(path.endsWith('/manage') || path.includes('/brandauth') ? BRAND_PREFIXES : []),
    ]);
  }
  if (path === '/purchaser/dashboard') {
    return merged([...PRODUCT_PREFIXES, ...SALES_PREFIXES, ...CUSTOMER_PREFIXES, 'market_']);
  }
  if (path.startsWith('/purchaser')) return merged([...CUSTOMER_PREFIXES, ...PRODUCT_PREFIXES, 'market_']);

  const moduleKey = path.split('/').filter(Boolean)[0] || 'dashboard';
  switch (moduleKey) {
    case 'dashboard':
      return merged([
        ...PRODUCT_PREFIXES,
        ...SALES_PREFIXES,
        ...INVENTORY_PREFIXES,
        ...CUSTOMER_PREFIXES,
        'shop_info_',
        'shop_profit_',
        'month_end_',
        'withdrawal_',
      ]);
    case 'basic-data':
      return merged(PRODUCT_PREFIXES);
    case 'customer':
      return merged(CUSTOMER_PREFIXES);
    case 'sales':
      return merged(SALES_PREFIXES);
    case 'production':
      return merged(PRODUCTION_PREFIXES);
    case 'purchase':
      return merged(PURCHASE_PREFIXES);
    case 'inventory':
      return merged(INVENTORY_PREFIXES);
    case 'finance':
      return merged(FINANCE_PREFIXES);
    case 'hr-manage':
      return merged(HR_PREFIXES);
    case 'settings':
      return merged(SETTINGS_PREFIXES);
    case 'ecommerce':
    case 'market':
    case 'newstyle':
      return merged([...ECOMMERCE_PREFIXES, ...PRODUCT_PREFIXES]);
    case 'brandauth':
      return merged([...ECOMMERCE_PREFIXES, ...BRAND_PREFIXES, ...PRODUCT_PREFIXES]);
    case 'supplier':
      return merged([...CUSTOMER_PREFIXES, ...PRODUCT_PREFIXES]);
    case 'jst':
      return merged([...PRODUCT_PREFIXES, ...SALES_PREFIXES, ...INVENTORY_PREFIXES]);
    default:
      return merged(['pageData_']);
  }
}

export function isKeyInPathScope(key: string, rawPath: string, identity?: SyncScopeIdentity): boolean {
  // 已迁移记录级真表的数据键不再参与整键拉取。
  if (key.startsWith('ws_orderLabel_')) return false;
  if (isBootstrapSyncKey(key, identity)) return true;
  const syncPath = effectiveSyncPath(rawPath);
  const inScope = startsWithAny(key, syncScopeForPath(syncPath));
  if (!inScope) return false;
  // 权限覆写只允许设置页按服务端校验范围批量加载；普通业务页只加载本人/主账号自己的覆写。
  if (key.startsWith('user_perm_overrides_')) {
    return /^\/(?:purchaser\/|factory\/)?settings(\/|$)/.test(syncPath) || isOwnPermissionOverride(key, identity);
  }
  return true;
}

/**
 * 是否允许该路由参与全局定时/回焦自动拉取。
 * 营业执照列表页改为仅在进入页面、点击查询或点击刷新时从服务器拉取，且保存后主动广播，
 * 因此跳过这里的周期轮询与回焦拉取；初始进入页面的一次拉取和手动刷新仍正常执行。
 */
export function shouldAutoPollPath(rawPath: string): boolean {
  const path = normalizePath(effectiveSyncPath(rawPath));
  return !/(?:^|\/)shop-management\/business-license$/.test(path);
}
