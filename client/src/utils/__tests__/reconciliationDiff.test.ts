import { analyzeReconDiff, formatReconDiffIssue } from '../reconciliationDiff';

const item = (over: Record<string, any> = {}) => ({
  itemNo: 'RAW-001',
  styleCode: 'ZGSX',
  itemName: '测试原料',
  ourQty: 10,
  theirQty: 10,
  ourPrice: 100,
  theirPrice: 100,
  ourSubTotal: 1000,
  theirSubTotal: 1000,
  match: true,
  ...over,
});

describe('reconciliationDiff 对账差异分类', () => {
  it('金额、数量、货号一致但单价不一致：不再误报数量与货号不一致', () => {
    const details = [
      item({ itemNo: 'A', styleCode: 'S1', ourPrice: 100, theirPrice: 90, ourSubTotal: 1000, theirSubTotal: 900 }),
      item({ itemNo: 'B', styleCode: 'S2', ourPrice: 100, theirPrice: 110, ourSubTotal: 1000, theirSubTotal: 1100 }),
    ];
    const result = analyzeReconDiff({
      ourAmount: 2000,
      theirAmount: 2000,
      details,
      styleCompare: [
        { styleCode: 'S1', ourQty: 10, theirQty: 10, ourPrice: 100, theirPrice: 90 },
        { styleCode: 'S2', ourQty: 10, theirQty: 10, ourPrice: 100, theirPrice: 110 },
      ],
    });
    expect(result.amountEqual).toBe(true);
    expect(result.itemNoEqual).toBe(true);
    expect(result.qtyEqual).toBe(true);
    expect(result.priceEqual).toBe(false);
    expect(result.stylePriceEqual).toBe(false);
    expect(result.styleResults.map(s => s.priceEqual)).toEqual([false, false]);
    expect(result.canConfirmComplete).toBe(true);
    expect(result.summary).toBe('明细不一致');
    expect(result.summary).not.toContain('金额一致');
    expect(result.summary).not.toContain('货号一致');
    expect(result.issues.map(i => i.kind)).toEqual(['price', 'price']);
    expect(formatReconDiffIssue(result.issues[0], { ourLabel: '供应商', theirLabel: '采购商' }))
      .toBe('货号 A：单价不一致（供应商 ¥100.00，采购商 ¥90.00）');
  });

  it('金额一致但款式汇总数量不一致：判为货号不一致，且不允许走完整对账特例', () => {
    const details = [item({ theirQty: 8, theirSubTotal: 800, match: false })];
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 1000, details });
    expect(result.itemNoEqual).toBe(false);
    expect(result.styleQtyEqual).toBe(false);
    expect(result.qtyEqual).toBe(false);
    expect(result.summary).toBe('货号不一致（款式编码汇总数量不一致）');
    expect(result.canConfirmComplete).toBe(false);
  });

  it('金额一致但款式汇总数量不同：提示货号不一致', () => {
    const details = [
      item(),
      item({ itemNo: 'ONLY-THEIRS', ourQty: 0, ourPrice: 0, ourSubTotal: 0, theirQty: 2, theirPrice: 50, theirSubTotal: 100, match: false }),
    ];
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 1000, details });
    expect(result.itemNoEqual).toBe(false);
    expect(result.summary).toContain('货号不一致（款式编码汇总数量不一致）');
    expect(result.canConfirmComplete).toBe(false);
  });

  it('金额不一致时同时说明差额及具体不一致项', () => {
    const details = [item({ theirQty: 8, theirPrice: 90, theirSubTotal: 720, match: false })];
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 720, details });
    expect(result.amountEqual).toBe(false);
    expect(result.summary).toBe('金额不一致（差额 ¥280.00），货号不一致（款式编码汇总数量不一致）、单价不一致');
    expect(result.canConfirmComplete).toBe(false);
  });

  it('金额不一致但数量、货号、单价均一致时，不误说存在明细差异', () => {
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 990, details: [item()] });
    expect(result.summary).toBe('金额不一致（差额 ¥10.00），需人工核查明细');
  });

  it('同一款式下商品编码拆分不同但款式汇总数量一致：判为货号和数量一致', () => {
    const details = [
      item({
        itemNo: 'BN019-蓝色-37',
        styleCode: 'BN019',
        ourQty: 17,
        theirQty: 0,
        ourPrice: 40,
        theirPrice: 0,
        ourSubTotal: 680,
        theirSubTotal: 0,
        match: false,
      }),
      item({
        itemNo: 'BN019-黄色-38',
        styleCode: 'BN019',
        ourQty: 0,
        theirQty: 17,
        ourPrice: 0,
        theirPrice: 40,
        ourSubTotal: 0,
        theirSubTotal: 680,
        match: false,
      }),
    ];
    const result = analyzeReconDiff({ ourAmount: 680, theirAmount: 680, details });
    expect(result.itemNoEqual).toBe(true);
    expect(result.styleQtyEqual).toBe(true);
    expect(result.stylePriceEqual).toBe(true);
    expect(result.styleResults).toEqual([
      { styleCode: 'BN019', ourQty: 17, theirQty: 17, ourPrice: 40, theirPrice: 40, qtyEqual: true, priceEqual: true },
    ]);
    expect(result.qtyEqual).toBe(true);
    expect(result.detailsEqual).toBe(false);
    expect(result.canConfirmComplete).toBe(true);
    expect(result.summary).toBe('明细不一致');
    expect(result.issues).toEqual([]);
  });

  it('存在多个款式时，只要其中一个款式汇总数量不同就判为货号不一致', () => {
    const details = [
      item({ itemNo: 'BN019-蓝色-37', styleCode: 'BN019', ourQty: 17, theirQty: 17, ourPrice: 40, theirPrice: 40, ourSubTotal: 680, theirSubTotal: 680 }),
      item({ itemNo: 'BN020-蓝色-38', styleCode: 'BN020', ourQty: 5, theirQty: 4, ourPrice: 60, theirPrice: 60, ourSubTotal: 300, theirSubTotal: 240, match: false }),
    ];
    const result = analyzeReconDiff({ ourAmount: 980, theirAmount: 980, details });
    expect(result.itemNoEqual).toBe(false);
    expect(result.styleQtyEqual).toBe(false);
    expect(result.styleResults.find(s => s.styleCode === 'BN020')?.qtyEqual).toBe(false);
    expect(result.summary).toContain('货号不一致（款式编码汇总数量不一致）');
    expect(result.issues.some(issue => (
      issue.kind === 'styleQty'
      && issue.styleCode === 'BN020'
      && issue.ourQty === 5
      && issue.theirQty === 4
    ))).toBe(true);
  });

  it('四位小数口径下，千分位金额差与单价差都能识别出来', () => {
    const amountDiff = analyzeReconDiff({
      ourAmount: 1000,
      theirAmount: 1000.001,
      details: [item({ ourSubTotal: 1000, theirSubTotal: 1000.001 })],
    });
    expect(amountDiff.amountEqual).toBe(false);
    expect(amountDiff.amountDiff).toBe(0.001);
    expect(amountDiff.summary).toContain('¥0.001');

    const priceDiff = analyzeReconDiff({
      ourAmount: 1000.01,
      theirAmount: 1000.01,
      details: [
        item({
          ourQty: 10, theirQty: 10,
          ourPrice: 100.001, theirPrice: 100.002,
          ourSubTotal: 1000.01, theirSubTotal: 1000.02,
        }),
      ],
      styleCompare: [
        { styleCode: 'ZGSX', ourQty: 10, theirQty: 10, ourPrice: 100.001, theirPrice: 100.002 },
      ],
    });
    expect(priceDiff.amountEqual).toBe(true);
    expect(priceDiff.priceEqual).toBe(false);
    expect(priceDiff.issues.some(issue => (
      issue.kind === 'price' && issue.ourPrice === 100.001 && issue.theirPrice === 100.002
    ))).toBe(true);
  });
});
