import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';

import app from '../src/app';
import { store } from '../src/database/store';

const PW = 'WithdrawalTestPass123!';
const OWNER = 'withdraw-owner';
const SUB = 'withdraw-sub';
const OTHER = 'withdraw-other';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let base = '';
let server: any;
let ownerToken = '';
let subToken = '';
let otherToken = '';

function call(method: string, path: string, opts: { token?: string; body?: any } = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const raw = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { Connection: 'close' };
    if (raw !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(raw));
    }
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      agent: false,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('error', reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
}

const GET = (path: string, token?: string) => call('GET', path, { token });
const POST = (path: string, body: any, token?: string) => call('POST', path, { body, token });
const PATCH = (path: string, body: any, token?: string) => call('PATCH', path, { body, token });
const DELETE = (path: string, token?: string) => call('DELETE', path, { token });

async function login(username: string): Promise<string> {
  const response = await POST('/api/auth/login', { username, password: PW });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  return String(response.json.data.token);
}

async function uploadImage(token: string, name: string, folder?: string): Promise<any> {
  const response = await POST('/api/images', {
    dataUrl: PNG,
    thumbDataUrl: PNG,
    name,
    width: 1,
    height: 1,
    folder,
    public: false,
  }, token);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  return response.json.data;
}

before(async () => {
  const hash = await bcrypt.hash(PW, 10);
  for (const username of [OWNER, SUB, OTHER]) {
    await store.insertUser({
      username, password: hash, role: 'user', company_name: username, contact_person: username,
      phone: '', email: '', register_date: '2026-12-15', status: 'active',
    });
  }
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: OWNER, role: 'factory', companyName: '提现测试公司', companyNo: 'W001', status: 'active' },
    { username: SUB, role: 'factory', companyName: '提现测试公司', companyNo: 'W001', isSubAccount: true, parentAccount: OWNER, status: 'active' },
    { username: OTHER, role: 'factory', companyName: '其他公司', companyNo: 'W002', status: 'active' },
  ]), '', Date.now());
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ownerToken = await login(OWNER);
  subToken = await login(SUB);
  otherToken = await login(OTHER);
});

after(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
});

test('提现记录使用专用真表与图片空间地址，支持并发版本、确认撤回和租户隔离', async () => {
  const imageA = await uploadImage(ownerToken, '提现截图A', '提现记录');
  assert.equal(imageA.folder, '提现记录');
  assert.ok(imageA.url.includes('/提现记录/'), '新图片应落入页面文件夹子目录');
  const folderList = await GET(`/api/images?folder=${encodeURIComponent('提现记录')}`, ownerToken);
  assert.equal(folderList.json.data.total, 1);
  assert.equal(folderList.json.data.items[0].folder, '提现记录');
  const folderStats = await GET('/api/images/folders', ownerToken);
  assert.ok(folderStats.json.data.some((x: any) => x.folder === '提现记录' && x.count === 1));
  // 目录名同时用于磁盘子目录，列表的 folder 过滤只接受规范化原样写法：
  // 别名/越界写法一律按「查无此目录」返回空集，不能退化成无过滤而多返数据
  for (const hostile of ['../..', '提现记录/', '/提现记录', '提现..记录', '提现\\记录']) {
    const hostileList = await GET(`/api/images?folder=${encodeURIComponent(hostile)}`, ownerToken);
    assert.equal(hostileList.json.data.total, 0, `非法目录写法 ${hostile} 不得当作有效过滤条件`);
  }
  const create = await POST('/api/withdrawals', {
    recordKey: 'wd-test-001',
    shopId: 'shop-1',
    shopName: '测试店铺',
    amount: 1000,
    bankAccountId: 'bank-1',
    accountName: '基本户',
    bankName: '测试银行',
    bankAccountNo: '6222000000000001',
    bankPerson: '张三',
    screenshotImageId: imageA.id,
    withdrawalDate: '2026-12-15',
  }, subToken);
  assert.equal(create.status, 200, JSON.stringify(create.json));
  assert.equal(create.json.data.version, 1);
  assert.equal(create.json.data.screenshotImageId, imageA.id);
  assert.match(create.json.data.screenshotUrl, /^\/api\/images\/file\//);
  assert.ok(!JSON.stringify(create.json).includes('data:image/'), '接口不得返回 Base64 图片');

  const list = await GET('/api/withdrawals', ownerToken);
  assert.equal(list.status, 200);
  assert.equal(list.json.data.list.length, 1);
  assert.equal(list.json.data.list[0].key, 'wd-test-001');

  const imageDetail = await GET(`/api/images/${imageA.id}`, ownerToken);
  assert.ok(imageDetail.json.data.refs.some((ref: any) => ref.module === 'withdrawal' && ref.recordKey === 'wd-test-001'));

  const updated = await PATCH('/api/withdrawals/wd-test-001', {
    shopId: 'shop-1', shopName: '测试店铺', amount: 1200,
    bankAccountId: 'bank-1', accountName: '基本户', bankName: '测试银行',
    bankAccountNo: '6222000000000001', bankPerson: '张三', screenshotImageId: imageA.id,
    withdrawalDate: '2026-12-15', expectedVersion: 1,
  }, subToken);
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.data.version, 2);

  const stale = await PATCH('/api/withdrawals/wd-test-001', {
    shopId: 'shop-1', shopName: '测试店铺', amount: 1300,
    bankAccountId: 'bank-1', accountName: '基本户', bankName: '测试银行',
    bankAccountNo: '6222000000000001', screenshotImageId: imageA.id,
    withdrawalDate: '2026-12-15', expectedVersion: 1,
  }, ownerToken);
  assert.equal(stale.status, 409, '陈旧版本不能覆盖其他人的修改');

  const confirmed = await POST('/api/withdrawals/wd-test-001/confirm', {}, subToken);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.data.confirmed, true);
  assert.equal((await PATCH('/api/withdrawals/wd-test-001', {
    shopId: 'shop-1', shopName: '测试店铺', amount: 1300, bankAccountId: 'bank-1',
    accountName: '基本户', bankName: '测试银行', bankAccountNo: '6222000000000001',
    withdrawalDate: '2026-12-15', expectedVersion: 3,
  }, ownerToken)).status, 409, '已确认记录不能编辑');

  const revoked = await POST('/api/withdrawals/wd-test-001/revoke', {}, ownerToken);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.data.confirmed, false);

  const imageB = await uploadImage(ownerToken, '提现截图B');
  const replaced = await PATCH('/api/withdrawals/wd-test-001', {
    shopId: 'shop-1', shopName: '测试店铺', amount: 1200, bankAccountId: 'bank-1',
    accountName: '基本户', bankName: '测试银行', bankAccountNo: '6222000000000001',
    bankPerson: '张三', screenshotImageId: imageB.id, withdrawalDate: '2026-12-15',
    expectedVersion: revoked.json.data.version,
  }, ownerToken);
  assert.equal(replaced.status, 200, JSON.stringify(replaced.json));
  const oldRef = await GET(`/api/images/${imageA.id}`, ownerToken);
  const newRef = await GET(`/api/images/${imageB.id}`, ownerToken);
  assert.ok(!oldRef.json.data.refs.some((ref: any) => ref.module === 'withdrawal'));
  assert.ok(newRef.json.data.refs.some((ref: any) => ref.module === 'withdrawal' && ref.recordKey === 'wd-test-001'));

  const otherList = await GET('/api/withdrawals', otherToken);
  assert.equal(otherList.json.data.list.length, 0, '其他租户不可见');
  assert.equal((await DELETE('/api/withdrawals/wd-test-001', otherToken)).status, 404, '其他租户不可删除');
  assert.equal((await DELETE('/api/withdrawals/wd-test-001', ownerToken)).status, 200);
  assert.equal((await GET('/api/withdrawals', ownerToken)).json.data.list.length, 0);

  await DELETE(`/api/images/${imageA.id}?force=true`, ownerToken);
  await DELETE(`/api/images/${imageB.id}?force=true`, ownerToken);
});

test('旧通用表中的提现记录和 Base64 截图可幂等迁移到专用真表与图片空间', async () => {
  const legacyKey = `withdrawal_record_${OWNER}`;
  await store.forceUpsertDataset(legacyKey, JSON.stringify([{
    key: 'wd-legacy-001', shopId: 'shop-legacy', shopName: '旧店铺', amount: 88,
    accountName: '旧账户', bankName: '旧银行', bankAccountNo: '6222333344445555',
    bankAccountKey: 'bank-legacy', bankPerson: '李四', screenshot: PNG,
    inputBy: OWNER, createdAt: '2025-12-01 10:00:00', withdrawalDate: '2025-12-01',
    confirmed: true, confirmedAt: '2025-12-01 11:00:00',
  }]), OWNER, Date.now());
  const first = await GET('/api/withdrawals', ownerToken);
  assert.equal(first.status, 200);
  const migrated = first.json.data.list.find((item: any) => item.key === 'wd-legacy-001');
  assert.ok(migrated, '旧记录应迁移到专用真表');
  assert.ok(migrated.screenshotImageId);
  assert.match(migrated.screenshotUrl, /^\/api\/images\/file\//);
  assert.ok(!JSON.stringify(migrated).includes('data:image/'));
  assert.equal(migrated.confirmed, true);
  const compactMirror = await store.getDataset(legacyKey);
  assert.ok(compactMirror?.dataset_json.includes('/api/images/file/'), '兼容镜像应改为图片地址');
  assert.ok(!String(compactMirror?.dataset_json || '').includes('data:image/'), '兼容镜像不得继续保存 Base64');

  const second = await GET('/api/withdrawals', ownerToken);
  assert.equal(second.json.data.list.filter((item: any) => item.key === 'wd-legacy-001').length, 1, '重复读取不得重复迁移');
  assert.equal((await POST('/api/withdrawals/wd-legacy-001/revoke', {}, ownerToken)).status, 200);
  assert.equal((await DELETE('/api/withdrawals/wd-legacy-001', ownerToken)).status, 200);
  await DELETE(`/api/images/${migrated.screenshotImageId}?force=true`, ownerToken);
});
