export type PermissionState = 'allow' | 'deny' | 'inherit';

export interface GroupPermissionSource {
  permissions?: string[];
}

/**
 * 分组有两层权限：
 * 1. permissions：菜单点 legacy 清单；
 * 2. role_permsettings 的 __group__ 三态设置：菜单、按钮、字段。
 * 账号继承时两层都要合并，否则页面能看到，但按钮/字段会缺失。
 */
export function effectiveGroupPermissions(
  group: GroupPermissionSource | null | undefined,
  settings: Record<string, PermissionState> | null | undefined,
): string[] {
  const out = new Set<string>();
  const denied = new Set(
    Object.entries(settings || {})
      .filter(([, state]) => state === 'deny')
      .map(([key]) => key),
  );
  (group?.permissions || []).forEach(key => {
    if (key && !denied.has(String(key))) out.add(String(key));
  });
  Object.entries(settings || {}).forEach(([key, state]) => {
    if (key && state === 'allow') out.add(key);
  });
  return Array.from(out);
}

/** 合并继承权限，保留账号额外分配的独立权限。 */
export function mergeInheritedPermissions(current: string[], inherited: string[]): string[] {
  return Array.from(new Set([...(current || []), ...(inherited || [])].filter(Boolean)));
}

/** 切换分组时移除上一组自动继承项，再合并新组继承项。 */
export function switchInheritedPermissions(
  current: string[],
  previousInherited: string[],
  nextInherited: string[],
): string[] {
  const previous = new Set(previousInherited || []);
  const own = (current || []).filter(key => !previous.has(key));
  return mergeInheritedPermissions(own, nextInherited);
}

