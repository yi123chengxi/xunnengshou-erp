import { isPermAllowed, PERM_V3, PERM_V8, PERM_V19, PERM_V20, PERM_V20_DEFAULT_KEYS } from '../devPerms';

/**
 * __v20 只是开发者后台权限面板的「一次性补勾」迁移标记，刻意不参与 isPermAllowed 判定：
 * finance/daily-bookkeeping 的历史兼容已由 __v3/__v8 哨兵覆盖，若在判定里再放行一次，
 * 会把管理员显式取消的日常记账权限重新打开。本组用例锁定这条边界。
 */
const KEY = 'finance/daily-bookkeeping';

describe('__v20 迁移标记不影响权限判定', () => {
  it('__v20 只覆盖日常记账键，不牵连其它菜单', () => {
    expect(PERM_V20_DEFAULT_KEYS).toEqual([KEY]);
  });

  it('无 __v3 标记的极老快照：日常记账由 __v3 兜底放行', () => {
    const ancient = new Set(['finance/bank-account']);
    expect(isPermAllowed(ancient, KEY)).toBe(true);
  });

  it('含 __v3/__v8 但未勾选：显式取消生效，判定为未授权', () => {
    const revoked = new Set([PERM_V3, PERM_V8, PERM_V19, 'finance/bank-account']);
    expect(isPermAllowed(revoked, KEY)).toBe(false);
  });

  it('同一快照额外带上 __v20 标记：判定结果不变（__v20 不参与放行）', () => {
    const revoked = new Set([PERM_V3, PERM_V8, PERM_V19, 'finance/bank-account']);
    const stamped = new Set([PERM_V3, PERM_V8, PERM_V19, PERM_V20, 'finance/bank-account']);
    expect(isPermAllowed(stamped, KEY)).toBe(isPermAllowed(revoked, KEY));
    expect(isPermAllowed(stamped, KEY)).toBe(false);
  });

  it('显式勾选后仍然放行，且 __v20 是否存在都一致', () => {
    expect(isPermAllowed(new Set([PERM_V3, PERM_V8, KEY]), KEY)).toBe(true);
    expect(isPermAllowed(new Set([PERM_V3, PERM_V8, PERM_V20, KEY]), KEY)).toBe(true);
  });

  it('__v20 标记不会放宽其它菜单（未勾选即拒绝）', () => {
    // basic-data/supplier 不属于任何哨兵默认集，用于验证 __v20 的作用域不会溢出
    expect(isPermAllowed(new Set([PERM_V3, PERM_V8]), 'basic-data/supplier')).toBe(false);
    expect(isPermAllowed(new Set([PERM_V3, PERM_V8, PERM_V20]), 'basic-data/supplier')).toBe(false);
  });
});
