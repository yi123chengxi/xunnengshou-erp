import { buildReconStyleCompare } from '../reconciliationStyle';

describe('reconciliationStyle.buildReconStyleCompare', () => {
  it('按款式汇总双方数量，并计算双方加权平均单价', () => {
    const rows = buildReconStyleCompare(
      [
        { styleCode: 'ZGSX-28721', qty: 2, price: 20 },
        { styleCode: 'ZGSX-28721', qty: 3, price: 30 },
      ],
      [{ styleCode: 'ZGSX-28721', qty: 5, price: 26.5 }],
    );
    expect(rows).toEqual([{
      styleCode: 'ZGSX-28721',
      ourQty: 5,
      theirQty: 5,
      ourPrice: 26,
      theirPrice: 26.5,
    }]);
  });

  it('单边没有该款式时数量和单价保持为 0', () => {
    const rows = buildReconStyleCompare(
      [],
      [{ styleCode: 'DZGSX-28721', qty: 30, price: 27.5 }],
    );
    expect(rows[0]).toMatchObject({
      styleCode: 'DZGSX-28721',
      ourQty: 0,
      theirQty: 30,
      ourPrice: 0,
      theirPrice: 27.5,
    });
  });
});
