import { repairOrderBucket } from '../orderRepair';

describe('orderRepair.repairOrderBucket', () => {
  it('完全重复行（同 key）去重并申报移除', () => {
    const rows = [
      { key: 'k1', id: 'MC000001', createTime: '2026-11-12 17:58:18' },
      { key: 'k1', id: 'MC000001', createTime: '2026-11-12 17:58:18' },
      { key: 'k2', id: 'MC000002', createTime: '2026-11-12 19:47:53' },
    ];
    const rep = repairOrderBucket(rows);
    expect(rep.rows).toHaveLength(2);
    expect(rep.removedKeys).toEqual(['k1']);
    expect(rep.renumbered).toEqual([]);
  });

  it('编号撞号：保留最近更新行，其余报 removedKeys（不再本地重编号）', () => {
    const rows = [
      { key: 'k-old', id: 'MC000002', createTime: '2026-11-07 16:23:42' },
      { key: 'k-mid', id: 'MC000002', createTime: '2026-11-12 19:47:53' },
      { key: 'k-new', id: 'MC000002', createTime: '2026-11-15 13:00:06' },
      { key: 'k-10', id: 'MC000010', createTime: '2026-11-12 13:55:31' },
    ];
    const rep = repairOrderBucket(rows);
    expect(rep.rows).toHaveLength(2);
    const byKey = new Map(rep.rows.map(r => [r.key, r.id]));
    expect(byKey.get('k-new')).toBe('MC000002'); // 最近更新保留
    expect(byKey.has('k-mid')).toBe(false);
    expect(byKey.has('k-old')).toBe(false);
    expect(rep.removedKeys).toEqual(['k-mid', 'k-old']);
    expect(rep.renumbered).toEqual([]);
  });

  it('key/id 分裂行：id 归回 key 后不再与新单撞号', () => {
    const rows = [
      { key: 'MC000060', id: 'MC000062', createTime: '2026-12-05 00:00:58' },
      { key: 'MC000062', id: 'MC000062', createTime: '2026-12-05 10:16:01' },
    ];
    const rep = repairOrderBucket(rows);
    expect(rep.rows.map(r => r.id)).toEqual(['MC000060', 'MC000062']);
    expect(rep.removedKeys).toEqual([]);
    expect(rep.renumbered).toEqual([]);
  });

  it('拆分派生号 MC000006-1 不参与身份归一与撞号去重', () => {
    const rows = [
      { key: 'k6', id: 'MC000006', createTime: '2026-11-11 15:32:14' },
      { key: 'k61', id: 'MC000006-1', createTime: '2026-11-11 15:38:53' },
    ];
    const rep = repairOrderBucket(rows);
    expect(rep.renumbered).toEqual([]);
    expect(rep.rows.map(r => r.id)).toEqual(['MC000006', 'MC000006-1']);
  });

  it('空输入与无重复输入原样返回', () => {
    expect(repairOrderBucket([]).rows).toEqual([]);
    const rows = [{ key: 'a', id: 'MC000001' }, { key: 'b', id: 'MC000002' }];
    const rep = repairOrderBucket(rows);
    expect(rep.rows).toHaveLength(2);
    expect(rep.removedKeys).toEqual([]);
    expect(rep.renumbered).toEqual([]);
  });
});
