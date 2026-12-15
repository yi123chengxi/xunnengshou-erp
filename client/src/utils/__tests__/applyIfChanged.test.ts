// 「自动回源不闪屏」的底层契约：applyIfChanged 必须在内容相同时把原引用交回，
// 让 React 跳过重渲染。保活页面每 30 秒同步落地、每次窗口回焦都会跑一轮 reload，
// 只要这里失守（返回新数组），列表就会在数据没变时也重渲染一次，表现为表格一闪一闪。
import { applyIfChanged } from '../useDatasetSyncReload';

/** 模拟 useState 的 setter：记录 updater 作用后的结果是否换了引用 */
const makeSetter = <T,>(initial: T) => {
  const box = { value: initial as T, changed: false };
  const setter = (updater: (prev: T) => T) => {
    const next = updater(box.value);
    box.changed = next !== box.value;
    box.value = next;
  };
  return { setter, box };
};

describe('applyIfChanged', () => {
  it('内容相同保持原引用（不触发重渲染，这是不闪屏的前提）', () => {
    const { setter, box } = makeSetter([{ key: 'a', amount: 10 }, { key: 'b', amount: 20 }]);
    const before = box.value;
    applyIfChanged(setter, [{ key: 'a', amount: 10 }, { key: 'b', amount: 20 }]);
    expect(box.changed).toBe(false);
    expect(box.value).toBe(before);
  });

  it('内容变化才替换引用', () => {
    const { setter, box } = makeSetter([{ key: 'a', amount: 10 }]);
    applyIfChanged(setter, [{ key: 'a', amount: 10 }, { key: 'b', amount: 20 }]);
    expect(box.changed).toBe(true);
    expect(box.value).toHaveLength(2);
  });

  it('字段顺序不同视为变化：真表返回的旧行不能停在界面上', () => {
    const { setter, box } = makeSetter([{ key: 'a', status: 'pending_confirm' }]);
    applyIfChanged(setter, [{ status: 'confirmed', key: 'a' }]);
    expect(box.changed).toBe(true);
    expect(box.value[0].status).toBe('confirmed');
  });

  it('空表之间互等，不会把空数组反复铺进 state 造成空表闪烁', () => {
    const { setter, box } = makeSetter<Array<{ key: string }>>([]);
    applyIfChanged(setter, []);
    expect(box.changed).toBe(false);
    expect(box.value).toEqual([]);
  });
});
