import { resolvePerm } from '../perm';

describe('子账号分组权限运行时继承', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', 'subuser1');
    localStorage.setItem('isSubAccount', 'true');
    localStorage.setItem('parentAccount', 'owner1');
    localStorage.setItem('accounts_owner1', JSON.stringify([
      { username: 'subuser1', group: '运营' },
    ]));
    localStorage.setItem('registeredUsers', JSON.stringify([
      {
        username: 'subuser1',
        isSubAccount: true,
        parentAccount: 'owner1',
        roles: [],
        customPermissions: [],
      },
    ]));
    localStorage.setItem('role_permsettings_owner1', JSON.stringify({
      __group__运营: {
        'purchaser/dashboard': 'allow',
        'purchaser/orders': 'allow',
        'fn:purchaser/orders:edit': 'allow',
        'factory/dashboard': 'allow',
        'factory/production/processing-order': 'allow',
        'field:factory/production/processing-order:quantity:edit': 'allow',
        'purchaser/finance/reimbursement': 'deny',
      },
    }));
  });

  afterEach(() => localStorage.clear());

  it('采购商平台的菜单、按键、字段权限都从所属分组动态生效', () => {
    expect(resolvePerm('purchaser', 'purchaser/dashboard')).toBe(true);
    expect(resolvePerm('purchaser', 'purchaser/orders')).toBe(true);
    expect(resolvePerm('purchaser', 'fn:purchaser/orders:edit')).toBe(true);
    expect(resolvePerm('purchaser', 'purchaser/finance/reimbursement')).toBe(false);
  });

  it('加工厂平台的菜单和字段权限同样从所属分组动态生效', () => {
    expect(resolvePerm('factory', 'factory/dashboard')).toBe(true);
    expect(resolvePerm('factory', 'factory/production/processing-order')).toBe(true);
    expect(resolvePerm('factory', 'field:factory/production/processing-order:quantity:edit')).toBe(true);
  });
});

export {};
