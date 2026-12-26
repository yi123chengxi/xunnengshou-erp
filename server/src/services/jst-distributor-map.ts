/**
 * 聚水潭电商订单分销商名称回填。
 *
 * 订单接口字段含义：
 * - drp_co_id_from：分销商编号，对应“分销商查询”接口的 channel_co_id；
 * - drp_co_id_to：供销商编号，不是本账号的分销商，不能用分销商列表匹配；
 * - outer_drp_co_id：货主分销/货通客户 id，也不是 channel_co_id。
 */
export interface JstOrderRowLike {
  connectionId?: string;
  raw?: any;
  [key: string]: any;
}

function keyText(value: any): string {
  return value === null || value === undefined ? '' : String(value).trim().slice(0, 191);
}

/**
 * 只读转换接口响应，不修改数据库原始记录，也不改动调用方传入的行对象。
 * 同一租户若连接多个聚水潭公司，名称按 connectionId 隔离，避免同编号串公司。
 */
export function applyJstDistributorNamesToOrderRows<T extends JstOrderRowLike>(
  rows: T[],
  namesByConnection: Map<string, Map<string, string>>,
): T[] {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  return rows.map(row => {
    const raw = row?.raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return row;
    const distributorId = keyText(raw.drp_co_id_from);
    if (!distributorId) return row;
    const mappedName = namesByConnection.get(keyText(row.connectionId))?.get(distributorId);
    if (!mappedName) return row;
    if (String(raw.drp_from ?? '').trim() === mappedName) return row;
    return {
      ...row,
      raw: {
        ...raw,
        drp_from: mappedName,
      },
    };
  });
}
