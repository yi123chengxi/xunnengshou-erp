import {
  canEditShopData,
  normalizeShopPersonsToUsernames,
  resolveShopPersonDisplayName,
  resolveShopPersonUsername,
  scopeShops,
} from '../shopScope';

const OWNER = 'main001';

describe('shop scope person identity', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', 'sub001');
    localStorage.setItem('isSubAccount', 'true');
    localStorage.setItem('parentAccount', OWNER);
    localStorage.setItem(`accounts_${OWNER}`, JSON.stringify([
      { username: 'sub001', displayName: '郑翔翔', status: 'normal', accountType: '子账号' },
      { username: 'sub002', displayName: '郑仁亮', status: 'normal', accountType: '子账号' },
    ]));
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: OWNER, isSubAccount: false },
      { username: 'sub001', displayName: '郑翔翔', isSubAccount: true, parentAccount: OWNER },
      { username: 'sub002', displayName: '郑仁亮', isSubAccount: true, parentAccount: OWNER },
    ]));
    localStorage.setItem(`shopmgr_managers_${OWNER}`, JSON.stringify([
      { username: 'sub001', view: false, edit: false },
    ]));
  });

  it('负责人保存账号用户名，界面显示姓名', () => {
    expect(resolveShopPersonUsername(OWNER, '郑翔翔')).toBe('sub001');
    expect(resolveShopPersonDisplayName(OWNER, 'sub001')).toBe('郑翔翔');
  });

  it('账号名相同规则判断归属，兼容历史姓名数据', () => {
    const shops = [
      { key: 's1', shopName: '店铺1', person: 'sub001' },
      { key: 's2', shopName: '店铺2', person: '郑翔翔' },
      { key: 's3', shopName: '店铺3', person: 'sub002' },
    ];
    expect(scopeShops(OWNER, shops).map(s => s.key)).toEqual(['s1', 's2']);
    expect(canEditShopData(OWNER, 'sub001')).toBe(true);
    expect(canEditShopData(OWNER, '郑翔翔')).toBe(true);
    expect(canEditShopData(OWNER, 'sub002')).toBe(false);
  });

  it('统计规范化时账号和历史姓名归为同一账号', () => {
    const normalized = normalizeShopPersonsToUsernames(OWNER, [
      { key: 's1', person: 'sub001' },
      { key: 's2', person: '郑翔翔' },
      { key: 's3', person: 'sub002' },
    ]);
    expect(normalized.map(s => s.person)).toEqual(['sub001', 'sub001', 'sub002']);
  });

  it('同名人员仍按不同账号保留，不合并统计', () => {
    localStorage.setItem(`accounts_${OWNER}`, JSON.stringify([
      { username: 'sub001', displayName: '张伟', status: 'normal', accountType: '子账号' },
      { username: 'sub002', displayName: '张伟', status: 'normal', accountType: '子账号' },
    ]));
    const normalized = normalizeShopPersonsToUsernames(OWNER, [
      { key: 's1', person: 'sub001' },
      { key: 's2', person: 'sub002' },
    ]);
    expect(normalized.map(s => s.person)).toEqual(['sub001', 'sub002']);
    expect(resolveShopPersonDisplayName(OWNER, normalized[0].person)).toBe('张伟');
    expect(resolveShopPersonDisplayName(OWNER, normalized[1].person)).toBe('张伟');
  });
});
