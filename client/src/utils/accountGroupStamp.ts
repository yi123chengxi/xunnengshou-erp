/**
 * 账号列表（accounts_<主账号>）分组变更版本戳。
 *
 * 背景：所属分组是「账号管理-编辑账号」写入的权限载体——resolvePerm 的分组三态层直接读
 * accounts_ 行的 group（见 utils/perm.ts readAccountGroup）。但同一个键会被多条通道整键上传：
 * 登录时更新最近登录时间、账号页挂载时的分组权限自愈重算、其他浏览器自己的编辑。
 * 服务端把 accounts_ 列为「永不缩水」后走行级并集，行内仍是 incoming 整行覆盖
 * （accounts_ 不在 VERSIONED_ROW_PREFIXES 里，没有行版本守卫），于是任何一台尚未与服务端
 * 对齐的浏览器（典型是刚登录、本轮拉取还没发生的子账号设备）一写 accounts_，
 * 就会把它那份旧快照里的分组盖回去，表现为「改到人事组，过段时间又回到运营组」，
 * 且该账号实际生效的分组权限层一起回滚。
 *
 * 口径：只在 group 真正发生变化时把该行 _groupTs 刷新为当前时刻，其余写入沿用原戳；
 * 服务端 sync.routes 的 protectStaleGroup 据此做字段级单调保护——旧副本携带的戳更旧
 * （或压根没有戳）时只回保 group / groupPermissions / _groupTs 三个字段，
 * 姓名、手机号、备注、最近登录等非分组字段仍正常覆盖，不影响多端共同维护账号列表。
 */

export interface GroupStampable {
  key?: string;
  group?: string;
  _groupTs?: number;
  [field: string]: any;
}

/** 行身份：accounts_ 行以 key 为主键（历史数据可能只有 id） */
const rowId = (row: GroupStampable): string => {
  if (!row) return '';
  return String(row.key || row.id || '');
};

/**
 * 给「分组确实变了」的行打 _groupTs。
 * @param prev 写入前的账号行快照（编辑前内存态）
 * @param next 准备落盘/上传的账号行快照
 * @returns 打过戳的行数组；无变化时逐项等于 next 里的原对象（不产生新引用）
 */
export function stampGroupChange<T extends GroupStampable>(prev: T[], next: T[]): T[] {
  const prevById = new Map<string, T>();
  (prev || []).forEach((row) => {
    const id = rowId(row);
    if (id) prevById.set(id, row);
  });
  const now = Date.now();
  return (next || []).map((row) => {
    const id = rowId(row);
    if (!id) return row;
    const before = prevById.get(id);
    // 分组未变（含两侧都是空组）：不推进版本，避免只改手机号/最近登录也把该行推成最新版本
    if (before && (before.group || '') === (row.group || '')) return row;
    return { ...row, _groupTs: now };
  });
}
