import {
  effectiveGroupPermissions,
  mergeInheritedPermissions,
  switchInheritedPermissions,
} from '../accountGroupPermissions';

describe('accountGroupPermissions 分组权限继承', () => {
  it('同时合并菜单清单和三态设置中的菜单、按钮、字段允许项', () => {
    const permissions = effectiveGroupPermissions(
      { permissions: ['sales/order-manage', 'customer/customer-info', 'finance/payment-request'] },
      {
        'customer/customer-info': 'allow',
        'sales/order-manage': 'inherit',
        'fn:sales/order-manage:edit': 'allow',
        'field:sales/order-manage:amount:view': 'allow',
        'fn:finance/payment-request:approve': 'deny',
        'finance/payment-request': 'deny',
      },
    );
    expect(permissions).toEqual([
      'sales/order-manage',
      'customer/customer-info',
      'fn:sales/order-manage:edit',
      'field:sales/order-manage:amount:view',
    ]);
  });

  it('切换分组只移除上一组继承项，保留账号独立追加权限', () => {
    const own = ['basic-data/product-list'];
    const current = [...own, 'sales/order-manage', 'fn:sales/order-manage:edit'];
    const next = switchInheritedPermissions(
      current,
      ['sales/order-manage', 'fn:sales/order-manage:edit'],
      ['customer/customer-info', 'fn:customer/customer-info:edit'],
    );
    expect(next).toEqual([
      'basic-data/product-list',
      'customer/customer-info',
      'fn:customer/customer-info:edit',
    ]);
  });

  it('合并继承权限自动去重', () => {
    expect(mergeInheritedPermissions(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });
});

export {};
