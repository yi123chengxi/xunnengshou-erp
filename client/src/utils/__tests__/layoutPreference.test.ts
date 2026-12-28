import {
  ensureOwnLayoutPreference,
  getLayoutOwner,
  readLayoutPreference,
  writeLayoutPreference,
} from '../layoutPreference';

describe('layoutPreference 子账号独立布局', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', 'sublayout01');
    localStorage.setItem('isSubAccount', 'true');
    localStorage.setItem('parentAccount', 'mainlayout01');
  });

  it('布局归属取当前登录子账号，旧共享键仅作只读回退', () => {
    expect(getLayoutOwner()).toBe('sublayout01');
    const own = 'visible_columns_basic-data_product-list_sublayout01';
    const legacy = 'visible_columns_basic-data_product-list_mainlayout01';
    localStorage.setItem(legacy, '["旧共享字段"]');
    expect(readLayoutPreference(own, legacy)).toBe('["旧共享字段"]');
    expect(localStorage.getItem(own)).toBeNull();
  });

  it('首次迁移后写入子账号自己的键，之后修改旧共享键不再影响该子账号', () => {
    const own = 'colWidths_basic-data_finished-product_sublayout01';
    const legacy = 'colWidths_basic-data_finished-product_mainlayout01';
    localStorage.setItem(legacy, '{"name":180}');
    expect(ensureOwnLayoutPreference(own, legacy)).toBe('{"name":180}');
    expect(localStorage.getItem(own)).toBe('{"name":180}');
    localStorage.setItem(legacy, '{"name":320}');
    expect(readLayoutPreference(own, legacy)).toBe('{"name":180}');
    writeLayoutPreference(own, '{"name":240}');
    expect(localStorage.getItem(own)).toBe('{"name":240}');
  });
});
