import { loadAddedEmployees, loadAddedSet, addEmployees } from '../addedEmployeesStore';
import { getDataOwner } from '../resignationStore';

describe('addedEmployeesStore', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', 'owner-a');
  });

  it('账号列表尚未同步时不会把空名单固化并覆盖同步数据', () => {
    expect(loadAddedEmployees()).toEqual([]);
    expect(localStorage.getItem(`hr_added_employees_${getDataOwner()}`)).toBeNull();
  });

  it('首次遇到已有子账号时自动补入员工名单', () => {
    localStorage.setItem('accounts_owner-a', JSON.stringify([
      { username: 'sub-a', accountType: '子账号' },
      { username: 'owner-a', accountType: '主账号' },
    ]));

    expect(loadAddedEmployees()).toEqual(['sub-a']);
    expect(localStorage.getItem('hr_added_employees_owner-a')).toBe('["sub-a"]');
  });

  it('添加员工按账号去重并保留原有成员', () => {
    localStorage.setItem('hr_added_employees_owner-a', '["sub-a"]');

    addEmployees(['sub-a', 'sub-b']);

    expect(loadAddedSet()).toEqual(new Set(['sub-a', 'sub-b']));
  });
});
