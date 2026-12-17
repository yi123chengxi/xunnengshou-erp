import {
  applyRemotePinnedTabs,
  readCachedPinnedTabs,
  sanitizePinnedTabs,
  toPinnedTabPreferences,
  writeCachedPinnedTabs,
} from '../pinnedTabsPreference';

const legacyToTab = (key: string) => ({ key, title: key, path: `/${key}`, pinned: true });

describe('pinnedTabsPreference', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('sanitizePinnedTabs 只保留合法站内标签并按 key 去重', () => {
    const result = sanitizePinnedTabs([
      { key: 'reimbursement', title: '报销', path: '/finance/reimbursement', pinned: true },
      { key: 'reimbursement', title: '重复', path: '/other', pinned: true },
      { key: 'external', title: '外部地址', path: 'https://example.com', pinned: true },
      { key: 'double-slash', title: '协议相对', path: '//evil.example/a', pinned: true },
      { key: '', title: '无 key', path: '/x', pinned: true },
    ]);
    expect(result).toEqual([
      { key: 'reimbursement', title: '报销', path: '/finance/reimbursement', pinned: true },
    ]);
  });

  it('旧版全局固定标签迁移一次后，不会泄漏给同浏览器的另一个账号', () => {
    localStorage.setItem('supplier_pinned_tabs', JSON.stringify(['reimbursement', 'finance/bank-account']));

    const first = readCachedPinnedTabs('supplier', 'accountA', legacyToTab);
    expect(first.map(item => item.key)).toEqual(['reimbursement', 'finance/bank-account']);

    const other = readCachedPinnedTabs('supplier', 'accountB', legacyToTab);
    expect(other).toEqual([]);

    const firstAgain = readCachedPinnedTabs('supplier', 'accountA', legacyToTab);
    expect(firstAgain.map(item => item.key)).toEqual(['reimbursement', 'finance/bank-account']);
  });

  it('按账号缓存只保存固定标签，不保存临时打开的标签', () => {
    writeCachedPinnedTabs('supplier', 'accountA', [
      { key: 'dashboard', title: '首页', path: '/dashboard', pinned: true },
      { key: 'reimbursement', title: '报销', path: '/finance/reimbursement', pinned: false },
    ]);
    expect(readCachedPinnedTabs('supplier', 'accountA', legacyToTab).map(item => item.key))
      .toEqual(['dashboard']);
  });

  it('云端固定标签合并时保留加载期间用户操作和已打开未固定标签', () => {
    const currentTabs = [
      { key: 'dashboard', title: '首页', path: '/dashboard', pinned: true },
      { key: 'oldPin', title: '旧固定', path: '/old', pinned: true },
      { key: 'opened', title: '刚打开', path: '/opened', pinned: false },
      { key: 'newPin', title: '刚固定', path: '/new-pin', pinned: false },
    ];
    const remote = sanitizePinnedTabs([
      { key: 'dashboard', title: '首页', path: '/dashboard', pinned: true },
      { key: 'remotePin', title: '另一台电脑固定', path: '/remote', pinned: true },
      { key: 'newPin', title: '刚固定', path: '/new-pin', pinned: true },
    ]);

    const result = applyRemotePinnedTabs(
      currentTabs,
      remote,
      new Map([['newPin', true], ['remotePin', false]]),
    );

    expect(result.tabs.map(tab => ({ key: tab.key, pinned: !!tab.pinned }))).toEqual([
      { key: 'dashboard', pinned: true },
      { key: 'newPin', pinned: true },
      { key: 'opened', pinned: false },
    ]);
    expect(result.pinned.map(item => item.key)).toEqual(['dashboard', 'newPin']);
  });

  it('toPinnedTabPreferences 只保留 pinned=true 的标签', () => {
    expect(toPinnedTabPreferences([
      { key: 'a', title: 'A', path: '/a', pinned: true },
      { key: 'b', title: 'B', path: '/b', pinned: false },
    ]).map(item => item.key)).toEqual(['a']);
  });
});
