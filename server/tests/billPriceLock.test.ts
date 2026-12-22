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
});

test('撤回后显式传 _priceLock:null 才允许解除价格锁并重新计价', () => {
  const existing: any = normalizeLockedBillRecord('purchases', confirmedPurchaseBill);
  const unlockedIncoming = {
    ...confirmedPurchaseBill,
    reconcileResult: '已发起对账',
    _priceLock: null,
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
});
