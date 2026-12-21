import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBusinessRows,
  normalizeOrderRecord,
} from '../src/services/business-records';

test('终态订单不会保留残留的审核流转状态', () => {
  const completed = normalizeOrderRecord({
    key: 'MC000003',
    orderStatus: '已完成',
    auditStatus: '已审核',
  });
  assert.equal(completed.auditStatus, '');

  const shipped = normalizeOrderRecord({
    key: 'MC000004',
    orderStatus: '已发货',
    auditStatus: '已审核',
  });
  assert.equal(shipped.auditStatus, '');
});

test('未发货订单的审核状态不受影响', () => {
  const pending = {
    key: 'MC000005',
    orderStatus: '已付款',
    auditStatus: '已审核',
  };
  assert.equal(normalizeOrderRecord(pending).auditStatus, '已审核');
});

test('订单记录写入与读取规范化都会执行终态清理', () => {
  const normalized = normalizeBusinessRows('orders', [{
    key: 'MC000003',
    orderStatus: '已完成',
    auditStatus: '已审核',
  }]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].record.auditStatus, '');
});
