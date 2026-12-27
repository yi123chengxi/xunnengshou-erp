import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';

import app from '../src/app';
import { store } from '../src/database/store';

const PW = 'ReimQrTestPass123!';
const OWNER = 'reimqrtenant1';
const APPLICANT = 'reimqrapplicant1';
const OTHER = 'reimqrother1';
const ACCOUNT_KEY = 'ra-qr-server-1';
const LEGACY_IMAGE = '/uploads/images/qr_test/legacy_code.jpg';
const LEGACY_IMAGE_ID = 'img_legacy_code';
const NEW_IMAGE = '/uploads/images/qr_test/new_code.jpg';
const NEW_IMAGE_ID = 'img_new_code';

let base = '';
let server: any;
let ownerToken = '';
let applicantToken = '';
let otherToken = '';

function call(method: string, path: string, opts: { token?: string; body?: any } = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const bodyStr = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { Connection: 'close' };
    if (bodyStr !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(bodyStr));
    }
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

const GET = (path: string, token?: string) => call('GET', path, { token });
const POST = (path: string, body?: any, token?: string) => call('POST', path, { body, token });
const PUT = (path: string, body?: any, token?: string) => call('PUT', path, { body, token });
const PATCH = (path: string, body?: any, token?: string) => call('PATCH', path, { body, token });

async function login(username: string): Promise<string> {
  const res = await POST('/api/auth/login', { username, password: PW });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return String(res.json?.data?.token || '');
}

before(async () => {
  const hash = await bcrypt.hash(PW, 10);
  for (const username of [OWNER, APPLICANT, OTHER]) {
    await store.insertUser({
      username,
      password: hash,
      role: 'user',
      company_name: username,
      contact_person: username,
      phone: '',
      email: '',
      register_date: '2026-01-01',
      status: 'active',
    });
  }
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, passwordHash: hash, role: 'factory', companyName: '收款码测试公司', companyNo: 'RQ000001', status: 'active' },
    // APPLICANT 需从手机提交报销并维护自己的收款码：菜单点门禁要求具备「财务-报销」权限
    { username: APPLICANT, passwordHash: hash, role: 'factory', companyName: '收款码测试公司', companyNo: 'RQ000001', isSubAccount: true, parentAccount: OWNER, customPermissions: ['finance/reimbursement'], status: 'active' },
    { username: OTHER, passwordHash: hash, role: 'factory', companyName: '其他公司', companyNo: 'RQ000002', status: 'active' },
  ]), '', Date.now());

  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ownerToken = await login(OWNER);
  applicantToken = await login(APPLICANT);
  otherToken = await login(OTHER);
});

after(async () => {
  try {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  } catch { /* ignore */ }
});

test('收款码账户与报销单图片快照可跨电脑补查，且手机新增/更新接口保留图片 ID', async () => {
  const accountDataset = await PUT('/api/sync/dataset', {
    key: `receiving_accounts_${APPLICANT}`,
    json: JSON.stringify([{
      key: ACCOUNT_KEY,
      type: '收款码',
      name: '申请人支付宝',
      account: 'ALI-QR-001',
      image: LEGACY_IMAGE,
      imageId: LEGACY_IMAGE_ID,
    }]),
    force: true,
    updatedAt: Date.now(),
  }, applicantToken);
  assert.equal(accountDataset.status, 200, JSON.stringify(accountDataset.json));

  const createLegacy = await POST('/api/records/sync', {
    key: `reimbursement_${OWNER}`,
    operationId: `seed-reim-qr-${Date.now()}`,
    upserts: [{
      key: 'rb-legacy-qr-1',
      title: '历史二维码报销',
      amount: 100,
      applicant: APPLICANT,
      status: 'approved',
      receivingAccount: ACCOUNT_KEY,
      receivingAccountName: '申请人支付宝',
      receivingAccountType: '收款码',
    }],
    positions: { 'rb-legacy-qr-1': 0 },
  }, ownerToken);
  assert.equal(createLegacy.status, 200, JSON.stringify(createLegacy.json));

  const resolved = await GET('/api/wx/reimbursements/rb-legacy-qr-1/receiving-image', ownerToken);
  assert.equal(resolved.status, 200, JSON.stringify(resolved.json));
  assert.equal(resolved.json.data.image, LEGACY_IMAGE);
  assert.equal(resolved.json.data.imageId, LEGACY_IMAGE_ID);
  assert.equal(resolved.json.data.type, '收款码');

  const crossTenant = await GET('/api/wx/reimbursements/rb-legacy-qr-1/receiving-image', otherToken);
  assert.equal(crossTenant.status, 404, '其他租户不能查询本租户报销单收款码');

  // 即使本租户单据里被塞入其他租户的申请人账号，也不能借补查接口读取对方收款账户库。
  const otherAccounts = await PUT('/api/sync/dataset', {
    key: `receiving_accounts_${OTHER}`,
    json: JSON.stringify([{
      key: 'ra-other-secret',
      type: '收款码',
      name: '其他租户收款码',
      account: 'OTHER-SECRET',
      image: '/uploads/images/qr_other/secret.jpg',
      imageId: 'img_other_secret',
    }]),
    force: true,
    updatedAt: Date.now(),
  }, otherToken);
  assert.equal(otherAccounts.status, 200, JSON.stringify(otherAccounts.json));
  await POST('/api/records/sync', {
    key: `reimbursement_${OWNER}`,
    operationId: `seed-cross-tenant-applicant-${Date.now()}`,
    upserts: [{
      key: 'rb-cross-tenant-applicant',
      title: '跨租户申请人测试',
      amount: 1,
      applicant: OTHER,
      status: 'approved',
      receivingAccount: 'ra-other-secret',
      receivingAccountType: '收款码',
    }],
  }, ownerToken);
  const noLeak = await GET('/api/wx/reimbursements/rb-cross-tenant-applicant/receiving-image', ownerToken);
  assert.equal(noLeak.status, 200, JSON.stringify(noLeak.json));
  assert.equal(noLeak.json.data.image, '', '不得从其他租户的收款账户库补查图片');

  // 模拟旧版小程序：只传了 receivingAccount，没有传任何图片快照字段，服务端仍应自动补齐。
  const created = await POST('/api/wx/reimbursements', {
    title: '手机提交报销',
    category: '其他费用',
    amount: 88,
    receivingAccount: ACCOUNT_KEY,
  }, applicantToken);
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.data.record.receivingAccountImage, LEGACY_IMAGE);
  assert.equal(created.json.data.record.receivingAccountImageId, LEGACY_IMAGE_ID);
  assert.equal(created.json.data.record.receivingAccountType, '收款码');

  const patched = await PATCH(`/api/wx/receiving-accounts/${encodeURIComponent(ACCOUNT_KEY)}`, {
    image: NEW_IMAGE,
    imageId: NEW_IMAGE_ID,
  }, applicantToken);
  assert.equal(patched.status, 200, JSON.stringify(patched.json));

  const list = await GET('/api/wx/receiving-accounts', applicantToken);
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const updated = (list.json.data.list || []).find((item: any) => item.key === ACCOUNT_KEY);
  assert.equal(updated.image, NEW_IMAGE);
  assert.equal(updated.imageId, NEW_IMAGE_ID);

  const missingImage = await POST('/api/wx/receiving-accounts', {
    type: '收款码',
    name: '没有图片',
    account: 'NO-IMAGE',
  }, applicantToken);
  assert.equal(missingImage.status, 400, '新收款码账户必须有图片');

  const added = await POST('/api/wx/receiving-accounts', {
    type: '收款码',
    name: '新收款码',
    account: 'NEW-QR-002',
    image: NEW_IMAGE,
    imageId: NEW_IMAGE_ID,
  }, applicantToken);
  assert.equal(added.status, 200, JSON.stringify(added.json));
  assert.equal(added.json.data.record.image, NEW_IMAGE);
  assert.equal(added.json.data.record.imageId, NEW_IMAGE_ID);
});
