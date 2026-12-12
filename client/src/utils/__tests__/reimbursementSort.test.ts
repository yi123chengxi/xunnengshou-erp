/**
 * 报销列表排序口径回归：
 * 「最近新增的排最上面」必须按真实创建时刻，而不是按某个字段是否存在。
 */
import { reimCreatedMs, reimByCreatedDesc, reimByCreatedAsc } from '../reimbursementSort';

describe('reimbursementSort 报销创建时间排序', () => {
  it('小程序提交的单（只有 createTime）不再沉到列表底部', () => {
    const webOld = { key: 'reim-1-aaa', reimbursementNo: 'BX20261115003', createdAt: '2026-11-15T02:00:00.000Z' };
    const wxNew = { key: 'rb-2-ccc', reimbursementNo: 'BX20261212001', createTime: '2026-12-12T01:30:00.000Z' };
    // 旧实现按 (createdAt || '') 做字符串比较，wxNew 缺 createdAt 被当成最小值排在最后
    const list = [webOld, wxNew].sort(reimByCreatedDesc);
    expect(list.map(r => r.reimbursementNo)).toEqual(['BX20261212001', 'BX20261115003']);
  });

  it('ISO 串与斜杠日期混排时顺序不倒挂', () => {
    const iso = { key: 'reim-a', reimbursementNo: 'BX20261201001', createdAt: '2026-12-01T09:00:00.000Z' };
    const slash = { key: 'reim-b', reimbursementNo: 'BX20261210001', createdAt: '2026/12/10 08:30:00' };
    const list = [iso, slash].sort(reimByCreatedDesc);
    expect(list.map(r => r.reimbursementNo)).toEqual(['BX20261210001', 'BX20261201001']);
  });

  it('两个时间字段都没有时按主键尾段的毫秒时间戳回退', () => {
    const older = { key: 'reim-auto-1700000000000-aa', reimbursementNo: 'BX20261120001' };
    const newer = { key: 'reim-1760000000000-bb', reimbursementNo: 'BX20261118001' };
    expect(reimCreatedMs(newer)).toBeGreaterThan(reimCreatedMs(older));
    // 编号比创建时间更旧，说明此时只能靠主键而不是编号排序
    expect([older, newer].sort(reimByCreatedDesc).map(r => r.key)).toEqual(['reim-1760000000000-bb', 'reim-auto-1700000000000-aa']);
  });

  it('只剩申请日期或报销编号时仍能排出先后，而不是并列成随机顺序', () => {
    expect(reimCreatedMs({ key: 'x', applyDate: '2026-12-04' }))
      .toBeGreaterThan(reimCreatedMs({ key: 'y', reimbursementNo: 'BX20261120006' }));
  });

  it('创建时间同为日粒度时用报销编号倒序兜底，保证翻页稳定', () => {
    const rows = [
      { key: 'a', reimbursementNo: 'BX20261120002', applyDate: '2026-11-20' },
      { key: 'b', reimbursementNo: 'BX20261120006', applyDate: '2026-11-20' },
      { key: 'c', reimbursementNo: 'BX20261120004', applyDate: '2026-11-20' },
    ];
    expect(rows.sort(reimByCreatedDesc).map(r => r.reimbursementNo))
      .toEqual(['BX20261120006', 'BX20261120004', 'BX20261120002']);
  });

  it('待审核队列用正序，最早申请的排最前', () => {
    const early = { key: 'e', reimbursementNo: 'BX20261115001', createdAt: '2026-11-15T01:00:00.000Z' };
    const late = { key: 'l', reimbursementNo: 'BX20261210001', createdAt: '2026-12-10T01:00:00.000Z' };
    expect([late, early].sort(reimByCreatedAsc).map(r => r.reimbursementNo))
      .toEqual(['BX20261115001', 'BX20261210001']);
  });

  it('全空字段不抛错并按 0 处理', () => {
    expect(reimCreatedMs({})).toBe(0);
    expect(reimCreatedMs(undefined)).toBe(0);
    expect([{ key: 'z' }, {}].sort(reimByCreatedDesc)).toHaveLength(2);
  });
});
