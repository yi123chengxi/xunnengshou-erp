/**
 * resolveUserByCompanyNo 唯一主体命中纪律：
 * 同编号多主体（find-first 串号土壤）必须判歧义返回 null；
 * 同一公司主/子账号同号不算歧义，优先返回主账号行。
 */
import { resolveUserByCompanyNo } from '../cooperationInvite';

const setUsers = (users: any[]) => {
  localStorage.setItem('registeredUsers', JSON.stringify(users));
};

beforeEach(() => {
  localStorage.clear();
});

describe('resolveUserByCompanyNo 唯一主体命中', () => {
  it('唯一命中返回该行', () => {
    setUsers([
      { username: 'supplier01', companyNo: 'NO001', companyName: '甲公司' },
      { username: 'otheruser02', companyNo: 'NO002', companyName: '乙公司' },
    ]);
    const hit = resolveUserByCompanyNo('NO001');
    expect(hit && hit.username).toBe('supplier01');
  });

  it('同编号两个不同主体 → 歧义返回 null（不做 find-first）', () => {
    setUsers([
      { username: 'firsthit01', companyNo: 'DUP01', companyName: '甲公司' },
      { username: 'secondhit2', companyNo: 'DUP01', companyName: '乙公司' },
    ]);
    expect(resolveUserByCompanyNo('DUP01')).toBeNull();
  });

  it('同一公司主/子账号同号不算歧义，优先返回主账号行', () => {
    setUsers([
      { username: 'mainacct01', companyNo: 'NO100', companyName: '丙公司' },
      { username: 'subacct001', companyNo: 'NO100', isSubAccount: true, parentAccount: 'mainacct01' },
    ]);
    const hit = resolveUserByCompanyNo('NO100');
    expect(hit && hit.username).toBe('mainacct01');
  });

  it('老账号回退 companyShortName 匹配', () => {
    setUsers([
      { username: 'legacyusr1', companyShortName: 'SHORT9', companyName: '老账号公司' },
    ]);
    const hit = resolveUserByCompanyNo('SHORT9');
    expect(hit && hit.username).toBe('legacyusr1');
  });

  it('无命中返回 null', () => {
    setUsers([{ username: 'someone01', companyNo: 'NO001' }]);
    expect(resolveUserByCompanyNo('MISSING')).toBeNull();
  });
});
