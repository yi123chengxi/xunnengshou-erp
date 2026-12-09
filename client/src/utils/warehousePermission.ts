export interface WarehouseManagerScope {
  isAdmin: boolean;
  currentUsername: string;
  viewManagers: string[];
  editManagers: string[];
}

/** 仓库统计查看全部数据的唯一口径：管理员或负责人名单中明确勾选的人员。 */
export const canViewAllWarehouseData = ({
  isAdmin,
  currentUsername,
  viewManagers,
  editManagers,
}: WarehouseManagerScope): boolean => {
  if (isAdmin) return true;
  return viewManagers.includes(currentUsername) || editManagers.includes(currentUsername);
};

/** 未获全部数据权限时，仅保留本人创建的记录。 */
export const scopeWarehouseRowsToUser = <T extends { creator?: string }>(
  rows: T[],
  canViewAll: boolean,
  displayName: string,
): T[] => canViewAll ? rows : rows.filter(row => String(row.creator || '') === displayName);

