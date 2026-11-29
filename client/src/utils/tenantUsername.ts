/**
 * 租户账号用户名规则，与服务端 server/src/utils/tenantUsername.ts 保持一致。
 * 下划线会被数据集键归属解析当作账号分隔符，禁止出现在租户用户名中。
 */
export const TENANT_USERNAME_REGEX = /^[A-Za-z][A-Za-z0-9]{7,19}$/;
export const TENANT_USERNAME_MESSAGE = '用户名须以字母开头，仅含字母和数字，长度为 8-20 位，不能包含下划线';

export interface TenantUsernameCheck {
  ok: boolean;
  message: string;
}

export function validateTenantUsername(value: unknown): TenantUsernameCheck {
  const username = String(value ?? '');
  if (!username.trim()) return { ok: false, message: '请输入用户名' };
  if (username !== username.trim()) return { ok: false, message: '用户名首尾不能包含空格' };
  if (username.includes('_')) return { ok: false, message: '用户名不能包含下划线' };
  if (username.length < 8 || username.length > 20) {
    return { ok: false, message: '用户名长度须为 8-20 位' };
  }
  if (!TENANT_USERNAME_REGEX.test(username)) {
    return { ok: false, message: TENANT_USERNAME_MESSAGE };
  }
  return { ok: true, message: '' };
}

export function isUnsafeLegacyTenantUsername(value: unknown): boolean {
  return String(value ?? '').includes('_');
}
