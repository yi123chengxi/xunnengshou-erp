import {
  canApplyDeStore,
  canCompleteDeStore,
  canDeleteShopAfterDeStore,
  deStoreRefundAccountSnapshotOf,
  isDeStoreApplying,
} from '../deStore';

describe('店铺退店流程', () => {
  it('未申请时可申请，申请中不可重复申请', () => {
    expect(canApplyDeStore({})).toBe(true);
    expect(canApplyDeStore({ deStoreStatus: 'applying' })).toBe(false);
    expect(canApplyDeStore({ deStoreStatus: 'completed' })).toBe(false);
  });

  it('申请中才显示并可执行完成退店，且同时受功能权限与行编辑权限控制', () => {
    const applying = { deStoreStatus: 'applying' as const };
    expect(isDeStoreApplying(applying)).toBe(true);
    expect(canCompleteDeStore(applying, true, true)).toBe(true);
    expect(canCompleteDeStore(applying, false, true)).toBe(false);
    expect(canCompleteDeStore(applying, true, false)).toBe(false);
    expect(canCompleteDeStore({}, true, true)).toBe(false);
    expect(canCompleteDeStore({ deStoreStatus: 'completed' }, true, true)).toBe(false);
  });

  it('只有完成退店后才允许显示删除入口', () => {
    expect(canDeleteShopAfterDeStore({})).toBe(false);
    expect(canDeleteShopAfterDeStore({ deStoreStatus: 'applying' })).toBe(false);
    expect(canDeleteShopAfterDeStore({ deStoreStatus: 'completed' })).toBe(true);
  });

  it('银行账户快照保留账户唯一键、尾号、开户行和类型', () => {
    expect(deStoreRefundAccountSnapshotOf({
      key: 'bank-1',
      name: '瑞安测试公司',
      bankAccountNo: '6222 0000 1234',
      bankName: '中国工商银行',
      accountType: '基本账户',
    })).toEqual({
      key: 'bank-1',
      name: '瑞安测试公司',
      tail: '1234',
      bankName: '中国工商银行',
      accountType: '基本账户',
    });
  });
});
