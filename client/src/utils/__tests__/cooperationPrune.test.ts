// 合作镜像自愈剪枝单测：锁定「供应商客户列表多出自己 / 采购商供应商列表多出空白行」两类污染的不复发不变量
// 1) 自引用行（采购商=供应商同账号）在 bound 与 ps 两键都被剪掉并回写存储；
// 2) 三无行（账号/编号/名称全空）同样剪掉，正常行不受影响；
// 3) reconcileCooperationPairs 入口自带剪枝（未挂载页面时启动拉取也能自愈）；
// 4) 剪枝幂等：第二遍不再产生变更。
import { pruneInvalidCooperationRows, reconcileCooperationPairs } from '../cooperationReconcile';

const ME = 'self-both-account';
const OTHER = 'other-purchaser';
const BOUND_KEY = `boundPurchasers_${ME}`;
const PS_KEY = `purchaser_suppliers_${ME}`;

const seedUsers = () => {
  localStorage.setItem('registeredUsers', JSON.stringify([
    { username: ME, companyName: '瑞安市莱库鞋业有限公司', companyNo: 'XW27L2R1' },
    { username: OTHER, companyName: '瑞安市诚翁贸易有限公司', companyNo: '0T62VZ0M' },
    // 同名另一家租户：歧义名称不得参与任何认领
    { username: 'same-name-twin', companyName: '瑞安市莱库鞋业有限公司', companyNo: '3M36GD7D' },
  ]));
};

const readKey = (k: string) => JSON.parse(localStorage.getItem(k) || '[]');

describe('合作镜像自引用/三无行自愈剪枝', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('username', ME);
    seedUsers();
  });

  it('bound 键：自引用行与三无行被剪掉并回写，正常采购商行保留', () => {
    localStorage.setItem(BOUND_KEY, JSON.stringify([
      { key: 'bp-self', id: 'BIND-hengxi', purchaserUsername: ME, purchaserName: '瑞安市莱库鞋业有限公司', purchaserNo: 'XW27L2R1', status: 'approved' },
      { key: 'bp-empty', id: 'BIND-empty' },
      { key: 'bp-ok', id: 'BIND-ok', purchaserUsername: OTHER, purchaserName: '瑞安市诚翁贸易有限公司', status: 'approved' },
    ]));
    const res = pruneInvalidCooperationRows(ME);
    expect(res.boundRemoved.sort()).toEqual(['BIND-empty', 'BIND-hengxi', 'bp-empty', 'bp-self']);
    expect(res.psRemoved).toEqual([]);
    const left = readKey(BOUND_KEY);
    expect(left.map((r: any) => r.key)).toEqual(['bp-ok']);
  });

  it('ps 键：自引用供应商行与空白行被剪掉，正常供应商行保留', () => {
    localStorage.setItem(PS_KEY, JSON.stringify([
      { key: 'sp-self', id: 'SP-self', supplierUsername: ME, supplierName: '瑞安市莱库鞋业有限公司', cooperationStatus: 'approved' },
      { key: 'sp-empty', id: 'SP-empty' },
      { key: 'sp-ok', id: 'SP-ok', supplierUsername: 'real-supplier', supplierName: '瑞安市星尚鞋业', cooperationStatus: 'approved' },
    ]));
    const res = pruneInvalidCooperationRows(ME);
    expect(res.psRemoved.sort()).toEqual(['SP-empty', 'SP-self', 'sp-empty', 'sp-self']);
    expect(readKey(PS_KEY).map((r: any) => r.key)).toEqual(['sp-ok']);
  });

  it('仅名称/编号无账号的历史行不被误剪（可参与凭证匹配，非垃圾）', () => {
    localStorage.setItem(PS_KEY, JSON.stringify([
      { key: 'sp-legacy', id: 'SP-legacy', supplierName: '瑞安市星尚鞋业', supplierNo: 'XN391U7C', cooperationStatus: 'approved' },
    ]));
    localStorage.setItem(BOUND_KEY, JSON.stringify([
      { key: 'bp-legacy', id: 'BIND-legacy', purchaserName: '瑞安市诚翁贸易有限公司', purchaserNo: '0T62VZ0M', status: 'approved' },
    ]));
    const res = pruneInvalidCooperationRows(ME);
    expect(res.boundRemoved).toEqual([]);
    expect(res.psRemoved).toEqual([]);
    expect(readKey(PS_KEY)).toHaveLength(1);
    expect(readKey(BOUND_KEY)).toHaveLength(1);
  });

  it('reconcile 入口自带剪枝：页面未挂载时启动拉取也能自愈', () => {
    localStorage.setItem(BOUND_KEY, JSON.stringify([
      { key: 'bp-self', id: 'BIND-hengxi', purchaserUsername: ME, status: 'approved' },
    ]));
    localStorage.setItem(PS_KEY, JSON.stringify([
      { key: 'sp-empty', id: 'SP-empty' },
    ]));
    reconcileCooperationPairs();
    expect(readKey(BOUND_KEY)).toEqual([]);
    expect(readKey(PS_KEY)).toEqual([]);
  });

  it('剪枝幂等：干净存储第二遍无变更', () => {
    localStorage.setItem(BOUND_KEY, JSON.stringify([
      { key: 'bp-ok', id: 'BIND-ok', purchaserUsername: OTHER, status: 'approved' },
    ]));
    pruneInvalidCooperationRows(ME);
    const res = pruneInvalidCooperationRows(ME);
    expect(res.boundRemoved).toEqual([]);
    expect(res.psRemoved).toEqual([]);
    expect(readKey(BOUND_KEY).map((r: any) => r.key)).toEqual(['bp-ok']);
  });
});
