import { createPersonNameResolver } from '../tenantUsers';

// 分组统计「组长/组员」下拉与表格须统一显示姓名：店铺 person 历史数据里账号名与姓名混存，
// 解析器只能做展示层映射——查不到必须原样返回（自由文本不能被打成空），且不得越出租户取姓名。
describe('人员标识解析为账号管理姓名', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', 'yichengxin1');
    localStorage.setItem('isSubAccount', 'false');
  });

  it('账号名按 accounts_<主账号> 的姓名回显', () => {
    localStorage.setItem('accounts_yichengxin1', JSON.stringify([
      { username: 'qiuzhiman4080', displayName: '邱志曼' },
      { username: 'liuxiaojin5521', displayName: '刘小金' },
    ]));
    const resolve = createPersonNameResolver();
    expect(resolve('qiuzhiman4080')).toBe('邱志曼');
    expect(resolve('liuxiaojin5521')).toBe('刘小金');
  });

  it('账号表缺失时回退注册表 contactPerson', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'zhengxiangxiang5918', contactPerson: '郑相相', isSubAccount: true, parentAccount: 'yichengxin1' },
    ]));
    expect(createPersonNameResolver()('zhengxiangxiang5918')).toBe('郑相相');
  });

  it('已是姓名或查不到的自由文本原样返回', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'yichengxin1', contactPerson: '易承鑫' },
    ]));
    const resolve = createPersonNameResolver();
    expect(resolve('何万里')).toBe('何万里');
    expect(resolve('外部代运营')).toBe('外部代运营');
    expect(resolve('')).toBe('');
    expect(resolve('  qiuzhiman4080  ')).toBe('qiuzhiman4080');
  });

  it('姓名与账号同名或姓名为空时不做无意义替换', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'wangwu01', contactPerson: '' },
      { username: '张三', contactPerson: '张三' },
    ]));
    const resolve = createPersonNameResolver();
    expect(resolve('wangwu01')).toBe('wangwu01');
    expect(resolve('张三')).toBe('张三');
  });

  it('不得借用其他租户账号的姓名（跨租户隔离）', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'yichengxin1', contactPerson: '易承鑫' },
      { username: 'other_owner', contactPerson: '别家员工', isSubAccount: false },
    ]));
    const resolve = createPersonNameResolver();
    expect(resolve('other_owner')).toBe('other_owner');
    expect(resolve('yichengxin1')).toBe('易承鑫');
  });

  it('子账号视角下仍按主账号取数并解析同租户同事姓名', () => {
    localStorage.setItem('username', 'fuyuxin4460');
    localStorage.setItem('isSubAccount', 'true');
    localStorage.setItem('parentAccount', 'yichengxin1');
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'yichengxin1', contactPerson: '易承鑫' },
      { username: 'fuyuxin4460', contactPerson: '付雨欣', isSubAccount: true, parentAccount: 'yichengxin1' },
    ]));
    const resolve = createPersonNameResolver();
    expect(resolve('yichengxin1')).toBe('易承鑫');
    expect(resolve('fuyuxin4460')).toBe('付雨欣');
  });
});
