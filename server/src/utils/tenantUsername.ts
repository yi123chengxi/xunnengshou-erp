/**
 * 租户账号用户名规则。
 *
 * 数据集键仍以 `_<owner>` 作为归属段，因此账号名本身不能包含下划线，
 * 否则最后一个下划线会被误认为分隔符，造成跨租户数据串桶。
 */
export const TENANT_USERNAME_MIN_LENGTH = 8;
export const TENANT_USERNAME_MAX_LENGTH = 20;
export const TENANT_USERNAME_REGEX = /^[A-Za-z][A-Za-z0-9]{7,19}$/;
export const TENANT_USERNAME_MESSAGE = '用户名须以字母开头，仅含字母和数字，长度为 8-20 位，不能包含下划线';

export interface TenantUsernameCheck {
  ok: boolean;
  message: string;
}

export function validateTenantUsername(value: unknown): TenantUsernameCheck {
  const username = String(value ?? '');
  if (!username.trim()) {
    return { ok: false, message: '请输入用户名' };
  }
  if (username !== username.trim()) {
    return { ok: false, message: '用户名首尾不能包含空格' };
  }
  if (username.includes('_')) {
    return { ok: false, message: '用户名不能包含下划线' };
  }
  if (username.length < TENANT_USERNAME_MIN_LENGTH || username.length > TENANT_USERNAME_MAX_LENGTH) {
    return { ok: false, message: `用户名长度须为 ${TENANT_USERNAME_MIN_LENGTH}-${TENANT_USERNAME_MAX_LENGTH} 位` };
  }
  if (!TENANT_USERNAME_REGEX.test(username)) {
    return { ok: false, message: TENANT_USERNAME_MESSAGE };
  }
  return { ok: true, message: '' };
}

/** 历史账号审计：下划线是当前数据集键归属解析的硬性禁用字符。 */
export function isUnsafeLegacyTenantUsername(value: unknown): boolean {
  return String(value ?? '').includes('_');
}
