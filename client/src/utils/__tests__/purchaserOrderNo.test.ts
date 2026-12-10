import dayjs from 'dayjs';
import { createOrderNoGenerator, nextPurchaserOrderNo, resolveOrderPrefix } from '../purchaserOrderNo';

const today = dayjs().format('YYMMDD');

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('registeredUsers', JSON.stringify([
    { username: 'sup_a', orderPrefix: '101' },
    { username: 'sub_a', parentAccount: 'sup_a' },
    { username: 'sup_b', orderPrefix: '202' },
  ]));
});

describe('purchaserOrderNo.resolveOrderPrefix', () => {
  it('本账号前缀优先，子账号沿用父账号，缺字段回退 000', () => {
    expect(resolveOrderPrefix('sup_a')).toBe('101');
    expect(resolveOrderPrefix('sub_a')).toBe('101');
    expect(resolveOrderPrefix('unknown_x')).toBe('000');
    expect(resolveOrderPrefix('')).toBe('000');
  });
});

describe('purchaserOrderNo 订单编号', () => {
  it('当日无单时从 01 起：日期 + 公司编号 + 序号', () => {
    expect(nextPurchaserOrderNo('sup_a', [])).toBe(`${today}10101`);
  });

  it('同批多单序号连续且不重号', () => {
    const next = createOrderNoGenerator('sup_a', []);
    expect([next(), next(), next()]).toEqual([`${today}10101`, `${today}10102`, `${today}10103`]);
  });

  it('取当日最大序号 +1，尾号按数值比较（兼容不补零/多位数）', () => {
    const next = createOrderNoGenerator('sup_a', [`${today}10101`, `${today}10102`, `${today}1019`]);
    expect(next()).toBe(`${today}10110`);
    // 超过 99 单时序号自然进位，不会被截断回 01
    expect(createOrderNoGenerator('sup_a', [`${today}10199`])()).toBe(`${today}101100`);
  });

  it('拆分子单、别家公司编号、历史 PO 号都不计入本方序号', () => {
    const ids = [`${today}10105-1`, `${today}20201`, 'PO-MKT-000007', 'PO-202612102111-YXF'];
    expect(nextPurchaserOrderNo('sup_a', ids)).toBe(`${today}10101`);
  });

  it('默认取号集合并入手动新增与商城下单两个全局订单键', () => {
    localStorage.setItem('purchaser_pushed_orders', JSON.stringify([{ id: `${today}10101` }]));
    localStorage.setItem('market_trade_orders', JSON.stringify([{ id: `${today}10102` }, { id: 'PO-MKT-000009' }]));
    expect(nextPurchaserOrderNo('sup_a')).toBe(`${today}10103`);
  });
});
