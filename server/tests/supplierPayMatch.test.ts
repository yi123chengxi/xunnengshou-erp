import test from 'node:test';
import assert from 'node:assert/strict';
import { matchSupplierPayStats } from '../src/services/supplierPayMatch';
import { buildServerPartyIndex } from '../src/services/analytics';
import { store } from '../src/database/store';

test('仅有供应商编码的目录行：编码不一致时通过主体身份匹配统计行，不会返回 0', () => {
  const visible = {
    id: 'dir-fp',
    supplierName: '丰鹏',
    supplierCode: 'SUP-GYWLPFWZ',
  };
  const stats = [
    {
      identity: 'u:fp',
      supplierCode: '',
      supplierCodes: [],
      supplierName: '瑞安市丰鹏鞋业有限公司',
      purchaseAmount: 102975,
      paidAmount: 0,
      dueAmount: 102975,
    },
  ];
  const hit = matchSupplierPayStats(visible, stats, 'u:fp');
  assert.equal(hit?.dueAmount, 102975);
});

test('供应商编码优先于主体身份，避免同主体下历史别名行抢先命中', () => {
  const visible = { supplierName: '丰鹏', supplierCode: 'SUP-GYWLPFWZ' };
  const stats = [
    { identity: 'u:fp', supplierCode: 'SUP-OLD', supplierCodes: ['SUP-OLD'], dueAmount: 1 },
    { identity: 'u:fp', supplierCode: 'SUP-GYWLPFWZ', supplierCodes: ['SUP-GYWLPFWZ'], dueAmount: 102975 },
  ];
  const hit = matchSupplierPayStats(visible, stats, 'u:fp');
  assert.equal(hit?.dueAmount, 102975);
});

test('目录显示公司简称、统计行显示注册全称时，手机端与网页端都能按主体身份归回同一家', async () => {
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    {
      username: 'fengpeng-user',
      companyName: '瑞安市丰鹏鞋业有限公司',
      companyShortName: '丰鹏',
    },
  ]), 'supplier-pay-match-test', Date.now());
  const index = await buildServerPartyIndex();
  const identity = index.identity({ name: '丰鹏' });
  assert.equal(identity, 'u:fengpeng-user');

  const visible = { supplierName: '丰鹏', supplierCode: 'SUP-GYWLPFWZ' };
  const stats = [{
    identity: 'u:fengpeng-user',
    supplierCode: '',
    supplierCodes: [],
    supplierName: '瑞安市丰鹏鞋业有限公司',
    supplierNames: ['瑞安市丰鹏鞋业有限公司'],
    purchaseAmount: 102975,
    paidAmount: 0,
    dueAmount: 102975,
  }];
  assert.equal(matchSupplierPayStats(visible, stats, identity)?.dueAmount, 102975);
});
