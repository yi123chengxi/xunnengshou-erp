import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { store } from '../src/database/store';
import { getTenantIdentity, refreshTenantIdentities } from '../src/services/tenantIdentity';

test('租户身份回填：主账号与子账号共享 tenant_id，不同公司隔离且 ID 稳定', async () => {
  const registry = [
    {
      username: 'tenantmain01',
      role: 'supplier',
      companyNo: 'COMPANY-A',
      companyName: '甲公司',
      taxpayerCode: '91330000-TEST-A',
      status: '正常',
    },
    {
      username: 'subfinance01',
      role: 'supplier',
      isSubAccount: true,
      parentAccount: 'tenantmain01',
      status: '正常',
    },
    {
      username: 'tenantmain02',
      role: 'purchaser',
      companyNo: 'COMPANY-B',
      companyName: '乙公司',
      status: '正常',
    },
  ];
  await store.forceUpsertDataset('registeredUsers', JSON.stringify(registry), '', Date.now());

  const first = await refreshTenantIdentities();
  assert.equal(first.tenants, 2);
  assert.equal(first.users, 3);
  assert.equal(first.memberships, 3);

  const main = await getTenantIdentity('tenantmain01');
  const sub = await getTenantIdentity('subfinance01');
  const other = await getTenantIdentity('tenantmain02');
  assert.ok(main && sub && other);
  assert.equal(main.tenantId, sub.tenantId);
  assert.equal(main.isOwner, true);
  assert.equal(sub.isOwner, false);
  assert.notEqual(main.tenantId, other.tenantId);
  assert.equal(main.companyNo, 'COMPANY-A');
  assert.equal(main.taxId, '91330000TESTA');
  assert.equal(sub.username, 'subfinance01');

  const second = await refreshTenantIdentities();
  const mainAgain = await getTenantIdentity('tenantmain01');
  assert.ok(mainAgain);
  assert.equal(second.memberships, first.memberships);
  assert.equal(mainAgain.tenantId, main.tenantId);
  assert.equal(mainAgain.userId, main.userId);
  assert.equal(mainAgain.membershipId, main.membershipId);

  const { issueToken } = await import('../src/routes/auth.routes');
  const token = await issueToken('subfinance01', 'supplier');
  const payload = jwt.decode(token) as {
    owner?: string;
    sub?: string;
    tid?: string;
    mid?: string;
  } | null;
  assert.ok(payload);
  assert.equal(payload.owner, 'tenantmain01');
  assert.equal(payload.sub, sub.userId);
  assert.equal(payload.tid, sub.tenantId);
  assert.equal(payload.mid, sub.membershipId);
});

