import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeProtectedOrderRecord,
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

test('旧浏览器发货前快照不能把已完成订单改回已付款或清空日志', () => {
  const existing = {
    key: 'MC000029',
    orderStatus: '已完成',
    auditStatus: '',
    orderLog: JSON.stringify([{ time: '2026-12-25 10:00:00', action: '订单发货', operator: '王文龙', detail: '生成出库单' }]),
    shipTime: '2026-12-25 10:00:00',
    completeTime: '2026-12-25 10:00:00',
  };
  const stale = {
    key: 'MC000029',
    orderStatus: '已付款',
    auditStatus: '已审核',
    orderLog: '[]',
  };
  const merged = mergeProtectedOrderRecord(existing, stale);
  assert.equal(merged.orderStatus, '已完成');
  assert.equal(merged.auditStatus, '');
  assert.equal(merged.orderLog, existing.orderLog);
  assert.equal(merged.shipTime, existing.shipTime);
});

test('旧快照携带旧日志时只追加新事件，不能删除服务器日志', () => {
  const existing = {
    key: 'MC000030',
    orderStatus: '已完成',
    orderLog: JSON.stringify([
      { time: '2026-12-25 10:00:00', action: '订单发货', operator: '王文龙', detail: '生成出库单' },
    ]),
  };
  const incoming = {
    key: 'MC000030',
    orderStatus: '已付款',
    auditStatus: '已审核',
    orderLog: JSON.stringify([
      { time: '2026-12-25 09:00:00', action: '审核', operator: '王文龙', detail: '审核通过' },
    ]),
  };
  const merged = mergeProtectedOrderRecord(existing, incoming);
  assert.equal(merged.orderStatus, '已完成');
  assert.equal(JSON.parse(merged.orderLog).length, 2);
});
