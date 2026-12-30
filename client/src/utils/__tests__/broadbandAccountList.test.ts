import {
  broadbandAccountsForShopPerson,
  buildBroadbandUserAliases,
  normalizeBroadbandRent,
  parseBroadbandAccountList,
} from '../broadbandAccountList';

describe('宽带账号列表', () => {
  it('兼容原有 account/name 数据，并补齐使用人、月租费、备注字段', () => {
    const rows = parseBroadbandAccountList(JSON.stringify([
      { key: 'old-1', account: '0577-1000001', name: '一号店宽带' },
      {
        key: 'new-1', account: '0577-1000002', name: '仓库宽带',
        users: ['zhangsan01', 'lisi02'], monthlyRent: '99.5', remark: '仓库专线',
      },
    ]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ account: '0577-1000001', name: '一号店宽带', users: [], monthlyRent: '', remark: '' });
    expect(rows[1].users).toEqual(['zhangsan01', 'lisi02']);
    expect(rows[1].monthlyRent).toBe('99.5');
  });

  it('使用人保存账号，店铺负责人按账号或姓名都能命中并可返回多条宽带', () => {
    const records = parseBroadbandAccountList(JSON.stringify([
      { key: 'b1', account: 'A-1', name: '户名甲', users: ['zhangsan01'] },
      { key: 'b2', account: 'A-2', name: '户名乙', users: ['zhangsan01', 'lisi02'] },
    ]));
    const aliases = buildBroadbandUserAliases([
      { username: 'zhangsan01', name: '张三' },
      { username: 'lisi02', name: '李四' },
    ]);
    expect(broadbandAccountsForShopPerson('张三', records, aliases).map(r => r.key)).toEqual(['b1', 'b2']);
    expect(broadbandAccountsForShopPerson('zhangsan01', records, aliases).map(r => r.key)).toEqual(['b1', 'b2']);
    expect(broadbandAccountsForShopPerson('李四', records, aliases).map(r => r.key)).toEqual(['b2']);
    expect(broadbandAccountsForShopPerson('王五', records, aliases)).toEqual([]);
  });

  it('月租费只保留非负数字，金额按至多两位小数存储', () => {
    expect(normalizeBroadbandRent('99.456')).toBe('99.46');
    expect(normalizeBroadbandRent('')).toBe('');
    expect(normalizeBroadbandRent('-1')).toBe('');
    expect(normalizeBroadbandRent('abc')).toBe('');
  });
});
