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
        { styleCode: 'S1', ourQty: 10, theirQty: 10 },
        { styleCode: 'S2', ourQty: 10, theirQty: 10 },
      ],
    });
    expect(result.amountEqual).toBe(true);
    expect(result.itemNoEqual).toBe(true);
    expect(result.qtyEqual).toBe(true);
    expect(result.priceEqual).toBe(false);
    expect(result.canConfirmComplete).toBe(true);
    expect(result.summary).toBe('金额一致，数量和货号一致，明细不一致');
    expect(result.issues.map(i => i.kind)).toEqual(['price', 'price']);
    expect(formatReconDiffIssue(result.issues[0], { ourLabel: '供应商', theirLabel: '采购商' }))
      .toBe('货号 A：单价不一致（供应商 ¥100.00，采购商 ¥90.00）');
  });

  it('金额一致但数量不一致：明确标出货号一致、数量不一致，且不允许走完整对账特例', () => {
    const details = [item({ theirQty: 8, theirSubTotal: 800, match: false })];
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 1000, details });
    expect(result.summary).toBe('金额一致，货号一致，数量不一致');
    expect(result.qtyEqual).toBe(false);
    expect(result.canConfirmComplete).toBe(false);
  });

  it('金额一致但存在仅一方有的货号：提示货号不一致', () => {
    const details = [
      item(),
      item({ itemNo: 'ONLY-THEIRS', ourQty: 0, ourPrice: 0, ourSubTotal: 0, theirQty: 2, theirPrice: 50, theirSubTotal: 100, match: false }),
    ];
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 1000, details });
    expect(result.itemNoEqual).toBe(false);
    expect(result.summary).toContain('金额一致，货号不一致（存在仅一方有的明细）');
    expect(result.canConfirmComplete).toBe(false);
  });

  it('金额不一致时同时说明差额及具体不一致项', () => {
    const details = [item({ theirQty: 8, theirPrice: 90, theirSubTotal: 720, match: false })];
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 720, details });
    expect(result.amountEqual).toBe(false);
    expect(result.summary).toBe('金额不一致（差额 ¥280.00），数量不一致、单价不一致');
    expect(result.canConfirmComplete).toBe(false);
  });

  it('金额不一致但数量、货号、单价均一致时，不误说存在明细差异', () => {
    const result = analyzeReconDiff({ ourAmount: 1000, theirAmount: 990, details: [item()] });
    expect(result.summary).toBe('金额不一致（差额 ¥10.00），数量、货号和单价均一致，需人工核查');
  });
});
