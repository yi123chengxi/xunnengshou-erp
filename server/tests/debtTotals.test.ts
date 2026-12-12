import test from 'node:test';
import assert from 'node:assert/strict';
import { debtTotals } from '../src/services/analytics';

/**
 * 老板看板欠款合计口径回归（客户欠款总和 / 供应商应付总和，以及首页应收欠款 KPI）：
 * 聚合必须逐字等于各列表页把「欠款」列按可见行相加的结果——
 * 总额含负数冲减，家数只数正欠款，杜绝历史上另读派生快照导致的两处总额不一致。
 */

test('总额按可见行相加，负数（预收/多付）参与冲减', () => {
  const got = debtTotals([
    { dueAmount: 7614 },
    { dueAmount: 17312.84 },
    { dueAmount: -3525 },
    { dueAmount: 0 },
  ]);
  assert.equal(got.total, 21401.84);
  assert.equal(got.count, 2);
});

test('positive 只累加正欠款，供首页「应收欠款」沿用只算欠款方的语义', () => {
  const got = debtTotals([{ dueAmount: 1000.5 }, { dueAmount: -400 }, { dueAmount: 0 }]);
  assert.equal(got.positive, 1000.5);
  assert.equal(got.total, 600.5);
  assert.equal(got.count, 1);
});

test('全部为负或全为零时总额为负、家数为 0，不做正负翻转', () => {
  const negative = debtTotals([{ dueAmount: -120 }, { dueAmount: -30 }]);
  assert.equal(negative.total, -150);
  assert.equal(negative.positive, 0);
  assert.equal(negative.count, 0);

  const zero = debtTotals([{ dueAmount: 0 }, { dueAmount: 0 }]);
  assert.deepEqual(zero, { total: 0, positive: 0, count: 0 });
});

test('空表与脏值（null/undefined/空串/文本）按 0 处理且不抛错', () => {
  assert.deepEqual(debtTotals([]), { total: 0, positive: 0, count: 0 });
  const got = debtTotals([
    {},
    { dueAmount: null },
    { dueAmount: undefined },
    { dueAmount: '' },
    { dueAmount: 'abc' },
    { dueAmount: '250.75' },
  ] as Array<{ dueAmount?: any }>);
  assert.equal(got.total, 250.75);
  assert.equal(got.count, 1);
});

test('分位浮点残渣不累计成误差、也不被算作一家欠款', () => {
  const got = debtTotals([
    { dueAmount: 0.1 },
    { dueAmount: 0.2 },
    { dueAmount: 0.004 },
  ]);
  assert.equal(got.total, 0.3);
  assert.equal(got.count, 2);
  assert.equal(debtTotals([{ dueAmount: 0.004 }]).count, 0);
  assert.equal(debtTotals([{ dueAmount: 0.01 }]).count, 1);
});
