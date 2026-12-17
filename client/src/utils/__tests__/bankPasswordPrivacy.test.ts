import {
  BANK_PASSWORD_MASK,
  bankPasswordFieldLabel,
  bankPasswordViewLogAction,
  isBankPasswordField,
  preserveUnchangedBankPasswords,
} from '../bankPasswordPrivacy';

describe('bankPasswordPrivacy', () => {
  it('编辑保存时留空不会清空已保存密码，输入新值才会替换', () => {
    const values = {
      name: '测试账户',
      uShieldPwd: '',
      withdrawPwd: 'new-password',
    };
    preserveUnchangedBankPasswords(values, {
      name: '旧账户',
      uShieldPwd: 'old-u-key',
      withdrawPwd: 'old-withdraw',
    });
    expect(values).toEqual({
      name: '测试账户',
      uShieldPwd: 'old-u-key',
      withdrawPwd: 'new-password',
    });
  });

  it('隐藏字段未提交时也保留原密码', () => {
    const values: Record<string, any> = { name: '测试账户' };
    preserveUnchangedBankPasswords(values, {
      uShieldPwd: 'u-key',
      withdrawPwd: 'withdraw',
    });
    expect(values.uShieldPwd).toBe('u-key');
    expect(values.withdrawPwd).toBe('withdraw');
  });

  it('密码查看日志动作明确区分 U盾密码与取款密码', () => {
    expect(isBankPasswordField('uShieldPwd')).toBe(true);
    expect(isBankPasswordField('withdrawPwd')).toBe(true);
    expect(isBankPasswordField('bankAccountNo')).toBe(false);
    expect(BANK_PASSWORD_MASK).toBe('***');
    expect(bankPasswordFieldLabel('uShieldPwd')).toBe('U盾密码');
    expect(bankPasswordViewLogAction('uShieldPwd')).toBe('查看U盾密码');
    expect(bankPasswordViewLogAction('withdrawPwd')).toBe('查看取款密码');
  });
});
