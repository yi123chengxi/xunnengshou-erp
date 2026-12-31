// 财务域存储键同步白名单回归护栏：锁定「财务管理菜单下的数据必须跨端同步」这条契约。
// 历史缺陷：general_ledger_entries_ / general_ledger_closed_periods_ / ledger_summary_sources_ /
// invoice_apply_settings_ / bank_reconciliation_ / installment_posted_ 曾漏入 SYNC_PREFIXES，
// 这些键只存本机——在 A 电脑录入的会计账簿分录/开票设置，B 电脑登录同账号永远看不到。
import { canUploadKey, isNeverShrinkKey, isSyncKey, isSyncKeyForCurrentAccount, isTodoNotifyKey } from '../serverSync';
import { isGenericRecordKey } from '../genericRecordApi';

const FINANCE_KEYS = [
  'reimbursement_owner1', 'receiving_accounts_owner1',
  'daily_bookkeeping_owner1', 'daily_book_categories_owner1', 'daily_book_main_categories_owner1',
  'general_ledger_subjects_owner1', 'general_ledger_entries_owner1', 'general_ledger_closed_periods_owner1',
  'ledger_summary_sources_owner1', 'ledger_auto_subjects_owner1', 'ledger_mode_owner1', 'ledger_period_amounts_owner1',
  'other_payables_owner1', 'other_receivables_owner1', 'customer_statements_owner1', 'autoReconSettings_owner1',
  'invoice_apply_requests_owner1', 'invoice_apply_settings_owner1', 'bank_reconciliation_owner1', 'installment_posted_owner1',
  'pageData_finance_bank-account_owner1', 'bank_access_log_owner1', 'recharge_finance_manager_owner1',
];

describe('财务域同步白名单', () => {
  it('全键对账只处理当前账号自己的键，不主动读取同浏览器残留的其他账号缓存', () => {
    localStorage.clear();
    localStorage.setItem('username', 'owner1');
    localStorage.setItem('isSubAccount', 'false');
    expect(isSyncKeyForCurrentAccount('business_license_owner1')).toBe(true);
    expect(isSyncKeyForCurrentAccount('business_license_owner2')).toBe(false);
    expect(isSyncKeyForCurrentAccount('registeredUsers')).toBe(true);
  });

  it('基础数据布局按子账号独立同步，同时兼容旧版主账号共享键', () => {
    localStorage.clear();
    localStorage.setItem('username', 'sublayout01');
    localStorage.setItem('isSubAccount', 'true');
    localStorage.setItem('parentAccount', 'mainlayout01');
    const personalKeys = [
      'visible_columns_basic-data_product-list_sublayout01',
      'vc_merged_visible_columns_basic-data_product-list_sublayout01',
      'colWidths_basic-data_finished-product_sublayout01',
      'mainTablePageSize_sublayout01',
      'detail_bom_name_fields_sublayout01',
      'moldFieldOrder_sublayout01',
      'moldFieldVis_sublayout01',
      'colWidths_mold_sublayout01',
      'colWidths_materialList_sublayout01',
    ];
    personalKeys.forEach(key => {
      expect(isSyncKey(key)).toBe(true);
      expect(isSyncKeyForCurrentAccount(key)).toBe(true);
      expect(canUploadKey(key)).toBe(true);
    });
    // 同租户旧版共享键仍可读取，用于首次继承；其他账号的独立键不拉取、不上传。
    expect(isSyncKeyForCurrentAccount('visible_columns_basic-data_product-list_mainlayout01')).toBe(true);
    expect(isSyncKeyForCurrentAccount('visible_columns_basic-data_product-list_otheruser')).toBe(false);
    expect(canUploadKey('colWidths_basic-data_finished-product_otheruser')).toBe(false);
  });

  it('财务菜单全部存储键都纳入跨端同步白名单', () => {
    FINANCE_KEYS.forEach(k => expect(isSyncKey(k)).toBe(true));
  });

  it('银行对账按账户月份对象同步，不能被记录数组通道当作空表', () => {
    const key = 'bank_reconciliation_owner1';
    expect(isSyncKey(key)).toBe(true);
    expect(isNeverShrinkKey(key)).toBe(true);
    expect(isGenericRecordKey(key)).toBe(false);
  });

  it('银行账户操作记录走记录级真表并随财务域实时同步', () => {
    localStorage.clear();
    localStorage.setItem('username', 'owner1');
    const key = 'bank_access_log_owner1';
    expect(isSyncKey(key)).toBe(true);
    expect(isGenericRecordKey(key)).toBe(true);
    expect(canUploadKey(key)).toBe(true);
    expect(isTodoNotifyKey(key)).toBe(true);
  });

  it('本地派生快照键仍禁止跨端同步（防 0 快照覆盖他端正确值）', () => {
    expect(isSyncKey('customer_pay_summary_owner1')).toBe(false);
    expect(isSyncKey('supplier_pay_summary_owner1')).toBe(false);
  });

  it('对账旧整库键退出普通同步，记录级接口接管', () => {
    expect(isSyncKey('recon_db_supplier_owner1')).toBe(false);
    expect(isSyncKey('recon_db_purchaser_owner2')).toBe(false);
    expect(isSyncKey('recon_records')).toBe(false);
    expect(isSyncKey('recon_feedback')).toBe(true);
  });

  it('客户数据四键已迁 /api/customer 权威真表，退出全局键同步（customerApi 专用通道接管）', () => {
    expect(isSyncKey('customers_owner1')).toBe(false);
    expect(isSyncKey('customer_archive_owner1')).toBe(false);
    expect(isSyncKey('credit_adjustments_owner1')).toBe(false);
    expect(isSyncKey('customer_pay_summary_owner1')).toBe(false);
    // 删除墓碑仍是全局同步键（归档迁移源，过渡期保留）
    expect(isSyncKey('customer_del_tomb_owner1')).toBe(true);
  });

  it('仓库统计各存储键必须纳入跨端同步白名单（历史缺陷：只存本机致他端看不到新增）', () => {
    const WAREHOUSE_KEYS = [
      'ws_stock_owner1', 'ws_urgent_owner1', 'ws_pick_owner1',
      'ws_wage_owner1', 'ws_urgentWage_owner1', 'ws_pickWage_owner1',
      'ws_group_owner1', 'ws_note_owner1', 'ws_managers_owner1',
    ];
    WAREHOUSE_KEYS.forEach(k => expect(isSyncKey(k)).toBe(true));
    // 导入数据源已迁 /api/warehouse/order-labels 记录级真表，不再参与整键同步。
    expect(isSyncKey('ws_orderLabel_owner1')).toBe(false);
    // 提现任务状态必须同步：负责人电脑靠拉取该键才能弹出提现任务提醒
    expect(isSyncKey('withdrawal_task_status_owner1')).toBe(true);
    // 盘点任务状态必须同步（随 month_end_check_ 前缀入白名单）：负责人电脑靠拉取该键弹出盘点任务提醒
    expect(isSyncKey('month_end_check_task_status_owner1')).toBe(true);
  });

  it('待办实时通知集内的键必须同时在同步白名单内（否则 ws 通知了也拉不到数据）', () => {
    // 客户端 isTodoNotifyKey 与服务端 sync.routes 的 TODO_NOTIFY_PREFIXES 成对登记，
    // 服务端写入后走 WebSocket 广播，在线端收到就做整表增量拉取
    const TODO_KEYS = [
      'recharge_record_owner1', 'recharge_finance_manager_owner1', 'month_end_check_owner1', 'month_end_check_task_status_owner1',
      'withdrawal_record_owner1', 'withdrawal_task_status_owner1',
      'shop_info_owner1', 'shop_profit_owner1', 'business_license_owner1',
      'accounting_companies_owner1', 'sales_stats_owner1', 'sales_task_status_owner1', 'invoice_record_owner1',
      'platform_labor_pricing_owner1',
    ];
    TODO_KEYS.forEach(k => {
      expect(isSyncKey(k)).toBe(true);
      expect(isTodoNotifyKey(k)).toBe(true);
    });
  });

  it('店铺列表启用防缩水并集，旧页面不能覆盖新增店铺', () => {
    expect(isNeverShrinkKey('shop_info_owner1')).toBe(true);
    expect(isSyncKey('broadband_accounts_owner1')).toBe(true);
    expect(isNeverShrinkKey('broadband_accounts_owner1')).toBe(true);
  });

  it('品牌方写给代理商的申请/授权书镜像允许跨账号上传，但不放开普通品牌数据', () => {
    localStorage.clear();
    localStorage.setItem('username', 'brand01');
    localStorage.setItem('isSubAccount', 'false');
    expect(canUploadKey('brandauth_appmir_agent01')).toBe(true);
    expect(canUploadKey('brandauth_cert_agent01')).toBe(true);
    expect(canUploadKey('brandauth_certpub_abc123')).toBe(true);
    expect(canUploadKey('brandauth_apps_othertenant')).toBe(false);
    expect(canUploadKey('brandauth_records_othertenant')).toBe(false);
  });

  it('月末盘点记录防缩水，但任务状态对象不走记录级删除逻辑', () => {
    expect(isNeverShrinkKey('month_end_check_owner1')).toBe(true);
    expect(isNeverShrinkKey('month_end_check_task_status_owner1')).toBe(false);
  });

  it('店铺管理其余记录型数据集均启用防缩水和显式删除', () => {
    [
      'month_end_ship_owner1', 'month_end_return_owner1', 'shop_profit_owner1',
      'withdrawal_record_owner1', 'recharge_record_owner1', 'invoice_record_owner1',
    ].forEach(key => expect(isNeverShrinkKey(key)).toBe(true));
    expect(isSyncKey('recharge_record_owner1')).toBe(true);
  });

  it('手机号列表按 JSON 数据集跨端同步、实时通知且启用防缩水', () => {
    const key = 'shop_phone_list_owner1';
    expect(isSyncKey(key)).toBe(true);
    expect(isTodoNotifyKey(key)).toBe(true);
    expect(isNeverShrinkKey(key)).toBe(true);
  });
});
