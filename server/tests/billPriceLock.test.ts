import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLockedBillRecord,
  preserveExistingBillPriceLock,
} from '../src/services/business-records';

const confirmedPurchaseBill = {
  key: 'pb-1',
  reconcileResult: '确认无误',
  totalAmount: 1000,
  totalQty: 10,
  items: [{ productCode: 'A', quantity: 10, unitPrice: 100 }],
  productDetail: 'A×10',
};

test('终态账单在服务端写入时自动生成不可变价格快照', () => {
  const normalized: any = normalizeLockedBillRecord('purchases', confirmedPurchaseBill);
  assert.equal(normalized._priceLock.totalAmount, 1000);
  assert.equal(normalized._priceLock.items[0].unitPrice, 100);
});

test('已有价格锁时，服务端拒绝外部改价覆盖已锁定账单', () => {
  const existing: any = normalizeLockedBillRecord('purchases', confirmedPurchaseBill);
  const staleIncoming = {
    ...confirmedPurchaseBill,
    reconcileResult: '',
    _priceLock: null,
    totalAmount: 1200,
    items: [{ productCode: 'A', quantity: 10, unitPrice: 120 }],
  };
  const protectedRow: any = preserveExistingBillPriceLock(
    'purchases',
    staleIncoming,
    JSON.stringify(existing),
  );
  assert.equal(protectedRow.totalAmount, 1000);
  assert.equal(protectedRow.items[0].unitPrice, 100);
  assert.equal(protectedRow.reconcileResult, '确认无误');
  assert.equal(protectedRow._priceLock.totalAmount, 1000);
});

test('旧页面无解锁标记的 _priceLock:null 不能解除已有价格锁', () => {
  const existing: any = normalizeLockedBillRecord('purchases', confirmedPurchaseBill);
  const staleRebuild = {
    ...confirmedPurchaseBill,
    reconcileResult: '',
    _priceLock: null,
    totalAmount: 1200,
    items: [{ productCode: 'A', quantity: 10, unitPrice: 120 }],
  };
  const preserved: any = preserveExistingBillPriceLock(
    'purchases',
    staleRebuild,
    JSON.stringify(existing),
  );
  assert.equal(preserved.totalAmount, 1000);
  assert.equal(preserved._priceLock.totalAmount, 1000);
  assert.equal(preserved.reconcileResult, '确认无误');
});

test('明确撤回并携带新的解锁时间戳后才允许解除价格锁并重新计价', () => {
  const existing: any = normalizeLockedBillRecord('purchases', confirmedPurchaseBill);
  const unlockedIncoming = {
    ...confirmedPurchaseBill,
    reconcileResult: '已发起对账',
    _priceLock: null,
    _priceLockReleasedAt: Date.now() + 1000,
    totalAmount: 1200,
    items: [{ productCode: 'A', quantity: 10, unitPrice: 120 }],
  };
  const preserved: any = preserveExistingBillPriceLock(
    'purchases',
    unlockedIncoming,
    JSON.stringify(existing),
  );
  assert.equal(preserved.totalAmount, 1200);
  assert.equal(preserved._priceLock, null);
});

test('供应商账单对账完成同样按快照锁价', () => {
  const supplierBill: any = normalizeLockedBillRecord('bills', {
    key: 'bill-1',
    reconResult: '对账完成',
    totalAmount: 500,
    totalCount: 5,
    items: [{ productCode: 'B', quantity: 5, price: 100 }],
  });
  const staleIncoming = {
    ...supplierBill,
    reconResult: '待对账',
    _priceLock: null,
    totalAmount: 600,
    items: [{ productCode: 'B', quantity: 5, price: 120 }],
  };
  const protectedRow: any = preserveExistingBillPriceLock(
    'bills',
    staleIncoming,
    JSON.stringify(supplierBill),
  );
  assert.equal(protectedRow.totalAmount, 500);
  assert.equal(protectedRow.items[0].price, 100);
  assert.equal(protectedRow.reconResult, '对账完成');
  assert.equal(protectedRow._priceLock.totalAmount, 500);
});

test('人工编辑过的待对账账单不会被旧订单重建整行覆盖', () => {
  const existing = {
    key: 'bill-1',
    id: 'MC000004',
    reconResult: '待对账',
    _billEdited: true,
    totalCount: 8,
    totalAmount: 720,
    productDetail: 'A×8',
    items: [{ productCode: 'A', quantity: 8, price: 90 }],
    billLog: JSON.stringify([{ time: '2026/12/22 10:00:00', action: '编辑账单', operator: '王丽', detail: '修改单价' }]),
  };
  const staleRebuild = {
    key: 'bill-1',
    id: 'MC000004',
    reconResult: '待对账',
    totalCount: 10,
    totalAmount: 1000,
    productDetail: 'A×10',
    items: [{ productCode: 'A', quantity: 10, price: 100 }],
    billLog: JSON.stringify([{ time: '2026/12/17 16:23:53', action: '系统生成账单', operator: '系统', detail: '订单发货' }]),
  };
  const protectedRow: any = preserveExistingBillPriceLock(
    'bills',
    staleRebuild,
    JSON.stringify(existing),
  );
  assert.equal(protectedRow._billEdited, true);
  assert.equal(protectedRow.totalCount, 8);
  assert.equal(protectedRow.totalAmount, 720);
  assert.equal(protectedRow.items[0].price, 90);
  assert.match(protectedRow.billLog, /编辑账单/);
});
