import {
  canViewAllWarehouseData,
  scopeWarehouseRowsToUser,
} from '../warehousePermission';

describe('仓库统计负责人数据范围', () => {
  const base = { isAdmin: false, currentUsername: 'worker1', viewManagers: [], editManagers: [] };

  it('未设置负责人时，普通账号不能查看全部数据', () => {
    expect(canViewAllWarehouseData(base)).toBe(false);
  });

  it('管理员始终可查看全部数据', () => {
    expect(canViewAllWarehouseData({ ...base, isAdmin: true })).toBe(true);
  });

  it('只有明确勾选查看或编辑的人员可查看全部数据', () => {
    expect(canViewAllWarehouseData({ ...base, viewManagers: ['worker1'] })).toBe(true);
    expect(canViewAllWarehouseData({ ...base, editManagers: ['worker1'] })).toBe(true);
    expect(canViewAllWarehouseData({ ...base, viewManagers: ['worker2'] })).toBe(false);
  });

  it('未获授权时按创建人只保留本人数据', () => {
    const rows = [
      { key: 'a', creator: '张三' },
      { key: 'b', creator: '李四' },
      { key: 'c', creator: '' },
    ];
    expect(scopeWarehouseRowsToUser(rows, false, '张三')).toEqual([rows[0]]);
    expect(scopeWarehouseRowsToUser(rows, true, '张三')).toEqual(rows);
  });
});

