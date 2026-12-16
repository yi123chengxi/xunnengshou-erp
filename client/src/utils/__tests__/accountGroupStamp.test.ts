import { stampGroupChange, GroupStampable } from '../accountGroupStamp';

// 子账号「所属分组」被陈旧副本回滚的回归护栏（客户端侧）：
// 服务端 protectStaleGroup 只能认行里的 _groupTs，因此「分组真变了才打戳」必须由
// accounts_ 的唯一写入口保证——漏打戳 = 陈旧浏览器一上传就回滚分组；
// 无关字段也打戳 = 每次登录都把整表推成最新版本，保护形同虚设。
type Row = GroupStampable & Record<string, any>;

const rows = (...items: Row[]): Row[] => items;

describe('账号列表分组变更版本戳', () => {
  it('分组变化时只刷新该行 _groupTs', () => {
    const prev = rows(
      { key: '1', username: 'fuyuxin4460', group: '运营', _groupTs: 1000 },
      { key: '2', username: 'other', group: '人事部', _groupTs: 1000 },
    );
    const next = rows(
      { key: '1', username: 'fuyuxin4460', group: '人事部', _groupTs: 1000 },
      { key: '2', username: 'other', group: '人事部', _groupTs: 1000 },
    );
    const stamped = stampGroupChange(prev, next);
    expect(stamped[0]._groupTs).toBeGreaterThan(1000);
    // 未改分组的行不得被顺带推进版本
    expect(stamped[1]._groupTs).toBe(1000);
    expect(stamped[1]).toBe(next[1]);
  });

  it('只改姓名/最近登录等非分组字段时不推进版本戳', () => {
    const prev = rows({ key: '1', username: 'a', group: '运营', _groupTs: 2222 });
    const next = rows({ key: '1', username: 'a', group: '运营', _groupTs: 2222, displayName: '付雨欣', lastLogin: '2026-12-16' });
    const stamped = stampGroupChange(prev, next);
    expect(stamped[0]._groupTs).toBe(2222);
    expect(stamped[0].displayName).toBe('付雨欣');
  });

  it('移出分组（改为空组）同样打戳，否则清组会被陈旧副本盖回', () => {
    const prev = rows({ key: '1', username: 'a', group: '运营', _groupTs: 3333 });
    const next = rows({ key: '1', username: 'a', group: '' });
    const stamped = stampGroupChange(prev, next);
    expect(stamped[0].group).toBe('');
    expect(stamped[0]._groupTs).toBeGreaterThan(3333);
  });

  it('新建带分组的账号行也打戳，存量行按 id 也能匹配', () => {
    const stamped = stampGroupChange([], rows({ id: 'ACC-010', username: 'newsub', group: '人事部' }));
    expect(stamped[0]._groupTs).toBeGreaterThan(0);

    // 行内已有的戳在分组未变时原样保留（页面写回都是 {...item} 展开，戳靠行自己携带）
    const prevById = rows({ id: 'ACC-011', group: '运营', _groupTs: 4444 });
    const sameById = rows({ id: 'ACC-011', group: '运营', _groupTs: 4444 });
    expect(stampGroupChange(prevById, sameById)[0]._groupTs).toBe(4444);
    // 按 id 匹配到存量行后分组确实变了 → 必须刷新版本，否则服务端认不出新旧
    const renamed = stampGroupChange(prevById, rows({ id: 'ACC-011', group: '人事部', _groupTs: 4444 }));
    expect(renamed[0]._groupTs).toBeGreaterThan(4444);
  });

  it('无主键行与空清单不炸（历史脏数据兜底）', () => {
    const noId = stampGroupChange([], rows({ username: 'x', group: '运营' }));
    expect(noId[0]._groupTs).toBeUndefined();
    expect(stampGroupChange([], [])).toEqual([]);
  });
});
