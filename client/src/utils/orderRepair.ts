/**
 * 订单桶修复（纯函数，客户端/服务端同口径）：
 * 1) 完全重复行（同 key）去重：历史会话在 owner 翻转/多次落地时把同一行 concat 进同一桶，
 *    表现为「同一个订单莫名多了一条」；
 * 2) 身份归一：历史修复只改 id 不改 key，留下 key/id 不一致的分裂行（列表编号列渲染 id、
 *    并集去重看 key||id，分裂后两侧都去不掉，表现为多行同号）；统一把 id 归回 key
 *    （key 是服务端 rec_key 口径 recordKeyOf=key||id）；
 * 3) 同号（同 id）撞号：保留最近更新行，其余报 removedKeys 由调用方申报删除并授权墓碑。
 *    MC 编号现已由服务端原子分配（/api/bizdata/orders/create），客户端本地 nextFree 看不到
 *    服务端已发号，重编号反而会与新订单撞号（2026-12 真实事故：旧单被改派成新单号、
 *    列表多行同号），故永久停止本地重编号；renumbered 字段保留恒空以兼容调用方。
 */
export interface OrderRepairResult {
  rows: any[];
  /** 被移除的完全重复行 key（上传时需 declareShrink 申报，否则永不缩水并集会复活） */
  removedKeys: string[];
  renumbered: { key: string; from: string; to: string }[];
}

const rowKeyOf = (r: any): string => (r && (r.key || r.id)) ? String(r.key || r.id) : '';

const rowTsOf = (r: any): number => {
  const t = Number(r && r.updatedAt) || 0;
  if (t) return t;
  const s = String((r && (r.updateTime || r.payTime || r.createTime)) || '');
  const p = Date.parse(s.replace(/-/g, '/'));
  return Number.isFinite(p) ? p : 0;
};

export const repairOrderBucket = (rows: any[]): OrderRepairResult => {
  const removedKeys: string[] = [];
  const renumbered: { key: string; from: string; to: string }[] = [];
  if (!Array.isArray(rows) || rows.length === 0) return { rows: Array.isArray(rows) ? rows : [], removedKeys, renumbered };

  // 1) 完全重复行（同 key）去重，保留首条
  const seen = new Set<string>();
  const deduped: any[] = [];
  rows.forEach((r) => {
    const k = rowKeyOf(r);
    if (k && seen.has(k)) { removedKeys.push(k); return; }
    if (k) seen.add(k);
    deduped.push(r);
  });

  // 2) 身份归一：key/id 均为 MC 号但不一致的行，id 归回 key（key 为服务端行身份口径）
  const MC_SHAPE = /^MC\d+(-\d+)?$/;
  deduped.forEach((r) => {
    const k = String(r?.key || '');
    const id = String(r?.id || '');
    if (k && id && k !== id && MC_SHAPE.test(k) && MC_SHAPE.test(id)) r.id = k;
  });

  // 3) 同号（同 id）撞号：保留最近更新行，其余报 removedKeys（不再本地重编号）
  const byId = new Map<string, any[]>();
  deduped.forEach((r) => {
    const id = r && r.id ? String(r.id) : '';
    if (!id) return;
    const g = byId.get(id);
    if (g) g.push(r); else byId.set(id, [r]);
  });
  const kept = new Set<any>();
  byId.forEach((group) => {
    if (group.length < 2) { kept.add(group[0]); return; }
    group.sort((a, b) => rowTsOf(b) - rowTsOf(a));
    kept.add(group[0]);
    group.slice(1).forEach((r) => removedKeys.push(rowKeyOf(r)));
  });
  const out = deduped.filter((r) => {
    const id = r && r.id ? String(r.id) : '';
    if (!id) return true;
    return kept.has(r);
  });

  return { rows: out, removedKeys, renumbered };
};
