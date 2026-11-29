import { validateTenantUsername } from '../tenantUsername';

describe('tenantUsername', () => {
  it('接受 8-20 位字母数字且首字符为字母的用户名', () => {
    expect(validateTenantUsername('factory01').ok).toBe(true);
    expect(validateTenantUsername('Company2026').ok).toBe(true);
  });

  it('拒绝包含下划线的用户名', () => {
    expect(validateTenantUsername('permtest_main')).toEqual({
      ok: false,
      message: '用户名不能包含下划线',
    });
  });

  it('拒绝长度、首字符或字符集不合规的用户名', () => {
    expect(validateTenantUsername('abc1234').ok).toBe(false);
    expect(validateTenantUsername('1factory01').ok).toBe(false);
    expect(validateTenantUsername('factory-01').ok).toBe(false);
    expect(validateTenantUsername(' factory01').ok).toBe(false);
    expect(validateTenantUsername('factory01234567890123').ok).toBe(false);
  });
});
