import {
  isRechargeFinanceManagerAvailable,
  listRechargeFinanceManagerOptions,
  loadRechargeFinanceManager,
  normalizeRechargeFinanceManager,
  rechargeFinanceManagerKey,
} from '../rechargeFinanceManager';

const OWNER = 'financeowner1';

describe('充值记录财务负责人设置', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: OWNER, displayName: '张老板', status: 'active' },
      { username: 'cashier1', displayName: '李财务', parentAccount: OWNER, isSubAccount: true, status: 'active' },
      { username: 'disabled1', displayName: '停用财务', parentAccount: OWNER, isSubAccount: true, status: 'disabled' },
      { username: 'other1', displayName: '李财务', parentAccount: 'othercompany', isSubAccount: true, status: 'active' },
    ]));
    localStorage.setItem(`accounts_${OWNER}`, JSON.stringify([
      { username: 'cashier1', displayName: '李财务', status: 'active' },
      { username: 'disabled1', displayName: '停用财务', status: 'disabled' },
    ]));
  });

  it('包含主账号和启用中的子账号，不包含停用账号或其他公司账号', () => {
    const options = listRechargeFinanceManagerOptions(OWNER);
    expect(options.map(o => o.value)).toEqual([OWNER, 'cashier1']);
    expect(options.find(o => o.value === 'cashier1')?.label).toBe('李财务（cashier1）');
    expect(options.find(o => o.value === OWNER)?.label).toBe('张老板（financeowner1）');
  });

  it('历史姓名值会统一还原为账号，保存后按账号读取', () => {
    expect(normalizeRechargeFinanceManager(OWNER, '李财务')).toBe('cashier1');
    expect(normalizeRechargeFinanceManager(OWNER, JSON.stringify('李财务'))).toBe('cashier1');
    localStorage.setItem(rechargeFinanceManagerKey(OWNER), JSON.stringify('cashier1'));
    expect(loadRechargeFinanceManager(OWNER)).toBe('cashier1');
  });

  it('停用或不属于本公司的账号不可作为财务负责人', () => {
    expect(isRechargeFinanceManagerAvailable(OWNER, 'cashier1')).toBe(true);
    expect(isRechargeFinanceManagerAvailable(OWNER, 'disabled1')).toBe(false);
    expect(isRechargeFinanceManagerAvailable(OWNER, 'other1')).toBe(false);
  });
});
