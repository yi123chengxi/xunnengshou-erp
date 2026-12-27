import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOwnerAvailabilityIndex,
  resolveAvailabilityFromIndex,
  resolveProductAvailability,
} from '../src/services/product-availability';
import { upsertBusinessRecordsBulk } from '../src/database/business-record-store';

const products = [
  {
    key: 'p-1',
    productCode: 'BN019-黄色-37',
    shortName: 'BN019 黄色 37',
    productType: '成品',
    unit: '双',
    suggestedPrice: 40,
    actualStock: 10,
  },
  {
    key: 'p-duplicate-a',
    productCode: 'DUP-1',
    shortName: '重复 A',
    actualStock: 3,
  },
  {
    key: 'p-duplicate-b',
    productCode: 'DUP-1',
    shortName: '重复 B',
    actualStock: 5,
  },
];

const orders = [
  {
    id: 'MC000001',
    orderStatus: '已付款',
    auditStatus: '',
    customerName: '客户甲',
    createTime: '2026-12-26 10:00:00',
    orderItems: JSON.stringify([{ productCode: 'BN019-黄色-37', quantity: 3 }]),
  },
  {
    id: 'MC000002',
    orderStatus: '已审核待发货',
    auditStatus: '',
    customerName: '客户乙',
    createTime: '2026-12-26 11:00:00',
    orderItems: JSON.stringify([{ productCode: ' ｂｎ０１９－黄色－37 ', quantity: 2 }]),
  },
  {
    id: 'MC000003',
    orderStatus: '已发货',
    auditStatus: '',
    orderItems: JSON.stringify([{ productCode: 'BN019-黄色-37', quantity: 9 }]),
  },
  {
    id: 'MC000004',
    orderStatus: '已付款',
    auditStatus: '已取消',
    orderItems: JSON.stringify([{ productCode: 'BN019-黄色-37', quantity: 9 }]),
  },
];

test('服务端可用库存 = 实际库存 - 所有未发货占用中订单', () => {
  const index = buildOwnerAvailabilityIndex(products, orders, 101, 202);
  const [row] = resolveAvailabilityFromIndex(index, [{ productCode: 'BN019-黄色-37' }]);
  assert.equal(row.status, 'matched');
  assert.equal(row.productKey, 'p-1');
  assert.equal(row.actualStock, 10);
  assert.equal(row.orderReserved, 5);
  assert.equal(row.availableStock, 5);
});

test('安排生产时可显式排除本批订单占用，避免重复扣减', () => {
  const index = buildOwnerAvailabilityIndex(products, orders, 101, 202);
  const [row] = resolveAvailabilityFromIndex(
    index,
    [{ productCode: 'BN019-黄色-37' }],
    ['MC000001'],
  );
  assert.equal(row.orderReserved, 2);
  assert.equal(row.availableStock, 8);
});

test('全角字符和首尾空白使用 NFKC 统一口径，不误判为缺货', () => {
  const index = buildOwnerAvailabilityIndex(products, orders, 101, 202);
  const [row] = resolveAvailabilityFromIndex(index, [{ productCode: ' ｂｎ０１９－黄色－37 ' }]);
  assert.equal(row.status, 'matched');
  assert.equal(row.productKey, 'p-1');
});

test('同编码存在多条商品时返回 ambiguous，不能随便取第一条', () => {
  const index = buildOwnerAvailabilityIndex(products, orders, 101, 202);
  const [row] = resolveAvailabilityFromIndex(index, [{ productCode: 'DUP-1' }]);
  assert.equal(row.status, 'ambiguous');
  assert.equal(row.candidateCount, 2);
});

test('服务端明确无记录时返回 not_found，而不是把库存算成 0', () => {
  const index = buildOwnerAvailabilityIndex(products, orders, 101, 202);
  const [row] = resolveAvailabilityFromIndex(index, [{ productCode: 'NOT-EXIST' }]);
  assert.equal(row.status, 'not_found');
  assert.equal(row.availableStock, undefined);
});

test('记录级真表中的商品与订单可直接解析为服务端可用库存', async () => {
  const owner = `availability-test-${Date.now()}`;
  const now = Date.now();
  await upsertBusinessRecordsBulk('products', owner, [{
    recKey: 'p-db-1',
    recordJson: JSON.stringify({
      key: 'p-db-1',
      productCode: 'BN019-黄色-37',
      shortName: '数据库成品',
      productType: '成品',
      actualStock: 7,
    }),
    updatedAt: now,
    sortOrder: 0,
  }]);
  await upsertBusinessRecordsBulk('orders', owner, [{
    recKey: 'MC-DB-1',
    recordJson: JSON.stringify({
      id: 'MC-DB-1',
      orderStatus: '已付款',
      orderItems: JSON.stringify([{ productCode: 'BN019-黄色-37', quantity: 2 }]),
    }),
    updatedAt: now,
    sortOrder: 0,
  }]);
  const result = await resolveProductAvailability(owner, [{ productCode: 'BN019-黄色-37' }]);
  assert.equal(result.rows[0].status, 'matched');
  assert.equal(result.rows[0].actualStock, 7);
  assert.equal(result.rows[0].orderReserved, 2);
  assert.equal(result.rows[0].availableStock, 5);
});
