/**
 * 银行账户敏感密码字段的统一隐私规则。
 *
 * 取款密码、U盾密码一旦保存，不在编辑窗口、详情或导出中回显明文；
 * 只有银行账户表格中的小眼睛可以临时显示，并由调用方写入查看日志。
 */
export const BANK_PASSWORD_MASK = '***';
export const BANK_PASSWORD_FIELDS = ['uShieldPwd', 'withdrawPwd'] as const;

export type BankPasswordField = typeof BANK_PASSWORD_FIELDS[number];

export function isBankPasswordField(value: unknown): value is BankPasswordField {
  return value === 'uShieldPwd' || value === 'withdrawPwd';
}

export function bankPasswordFieldLabel(field: BankPasswordField): string {
  return field === 'uShieldPwd' ? 'U盾密码' : '取款密码';
}

export function bankPasswordViewLogAction(field: BankPasswordField): string {
  return `查看${bankPasswordFieldLabel(field)}`;
}

/**
 * 编辑窗口不回填真实密码（仅显示 *** 占位）。保存时：
 * - 用户输入了新密码：采用新值；
 * - 用户留空：保留原密码，避免只改账户名称等字段时把密码清空。
 */
export function preserveUnchangedBankPasswords(
  values: Record<string, any>,
  original: Record<string, any> | null | undefined,
): void {
  for (const field of BANK_PASSWORD_FIELDS) {
    const next = values?.[field];
    if (next === undefined || next === null || String(next).trim() === '') {
      values[field] = original?.[field] ?? '';
    }
  }
}
