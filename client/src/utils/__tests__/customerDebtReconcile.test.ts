/**
 * 客户欠款两边对不上（老板看板 vs 客户基础信息顶部）的回归：
 * 服务端在册主体集合比本机上屏行集合多出一个欠款主体时，
 * 顶部总额必须取服务端合计，并把多出来的主体显式补出来，而不是静默少算。
 */
import { claimedIdentitiesOf, pickUnlistedServerRows, resolveHeaderDebt, debtGapAmount } from '../customerDebtReconcile';

describe('customerDebtReconcile 客户欠款同源对账', () => {
  // 复现线上现象：本机列表只有「测试3」（欠款 -1），服务端另有「挂账主体甲」欠款 1392
  const serverRows = [
    { identity: 'u:kehuz3', customerName: '测试3', purchaseAmount: 0, receivedAmount: 1, dueAmount: -1 },
    { identity: 'u:jia', customerName: '挂账主体甲', purchaseAmount: 1392, receivedAmount: 0, dueAmount: 1392 },
  ];

  it('本机已认领的主体不再补行，未认领且有金额的主体被补出', () => {
    const claimed = claimedIdentitiesOf([serverRows[0]]);
    const extra = pickUnlistedServerRows(serverRows, claimed);
    expect(extra.map(r => r.customerName)).toEqual(['挂账主体甲']);
    // 补出来的金额正是两边差额：本机行合计 -1，服务端合计 1391
    expect(extra.reduce((s, r) => s + r.dueAmount, 0)).toBe(1392);
  });

  it('补行后列表合计与服务端合计相等，顶部总额与老板看板同值', () => {
    const listedSum = serverRows[0].dueAmount;
    const claimed = claimedIdentitiesOf([serverRows[0]]);
    const afterPatch = listedSum + pickUnlistedServerRows(serverRows, claimed).reduce((s, r) => s + r.dueAmount, 0);
    const serverTotal = serverRows.reduce((s, r) => s + r.dueAmount, 0);
    expect(resolveHeaderDebt({ filtersActive: false, serverDueAmount: serverTotal, listedSum })).toBe(1391);
    expect(afterPatch).toBe(serverTotal);
    expect(debtGapAmount(resolveHeaderDebt({ filtersActive: false, serverDueAmount: serverTotal, listedSum }), listedSum)).toBe(1392);
  });

  it('三项金额全为 0 的历史空主体不补行，避免刷出噪音记录', () => {
    const rows = [
      { identity: 'n:空壳', customerName: '空壳', purchaseAmount: 0, receivedAmount: 0, dueAmount: 0 },
      { identity: 'u:y' },
    ];
    expect(pickUnlistedServerRows(rows, new Set<string>())).toEqual([]);
  });

  it('已归档主体不在主列表补行（归档分区另有页签给数）', () => {
    const rows = [{ identity: 'u:old', customerName: '老客户', dueAmount: 500, archived: true }];
    expect(pickUnlistedServerRows(rows, new Set<string>())).toEqual([]);
  });

  it('筛选生效时顶部总额退回当前上屏行合计，不被服务端全量覆盖', () => {
    expect(resolveHeaderDebt({ filtersActive: true, serverDueAmount: 1391, listedSum: -1 })).toBe(-1);
  });

  it('服务端合计尚未到位时保留本地上屏合计，不得显示 0', () => {
    expect(resolveHeaderDebt({ filtersActive: false, serverDueAmount: undefined, listedSum: -1 })).toBe(-1);
    expect(resolveHeaderDebt({ filtersActive: false, serverDueAmount: null, listedSum: 12.349 })).toBe(12.35);
  });
});
