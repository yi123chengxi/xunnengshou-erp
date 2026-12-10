import {
  resolveCustomerPriceFromData,
  type CustomerRef,
  type PriceRoundSettings,
  type PriceStrategy,
} from '../priceStrategy';

const buyer: CustomerRef = { code: 'buyer-1', name: '采购商甲', grade: 'A' };
const product = { productCode: 'P-1', suggestedPrice: 100, costPrice: 60 };
const settings: PriceRoundSettings = { rounding: 'd2', floorCost: false };

const strategy: PriceStrategy = {
  id: 'strategy-1',
  name: '采购商甲专享',
  mode: 'customer',
  priority: 1,
  grades: [],
  customers: [{ code: 'buyer-1', name: '采购商甲' }],
  items: [],
  rule: { mode: 'fixed', value: 88 },
  enabled: true,
  applyScope: 'purchaser',
};

describe('采购价策略计算', () => {
  it('按采购商及适用端命中策略价', () => {
    const hit = resolveCustomerPriceFromData(
      [strategy],
      settings,
      buyer,
      product.productCode,
      product,
      'purchaser',
    );
    expect(hit?.price).toBe(88);
  });

  it('不命中其他适用端', () => {
    expect(resolveCustomerPriceFromData(
      [strategy],
      settings,
      buyer,
      product.productCode,
      product,
      'supplier',
    )).toBeNull();
  });

  it('启用成本保底时策略价不得低于成本价', () => {
    const hit = resolveCustomerPriceFromData(
      [{ ...strategy, rule: { mode: 'fixed', value: 10 } }],
      { ...settings, floorCost: true },
      buyer,
      product.productCode,
      product,
      'purchaser',
    );
    expect(hit?.price).toBe(60);
  });
});
