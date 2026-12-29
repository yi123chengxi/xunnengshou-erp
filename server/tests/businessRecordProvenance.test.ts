import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';

import app from '../src/app';
import { store } from '../src/database/store';
import sqliteDb from '../src/database/sqlite';
import {
  ensureBusinessRecordTables,
  getProductRecordByUid,
} from '../src/database/business-record-store';

const PW = 'ProvenancePass#2026';
const A = 'provenancea';
const B = 'provenanceb';
const C = 'provenancec';

let server: http.Server;
let base = '';
let tokA = '';
let tokB = '';
let tokC = '';

function call(method: string, path: string, token?: string, body?: any): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { Connection: 'close' };
    if (text !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(text));
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers,
      agent: false,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = JSON.parse(raw); } catch { /* ignore */ }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('error', reject);
    if (text !== undefined) req.write(text);
    req.end();
  });
}

async function login(username: string): Promise<string> {
  const res = await call('POST', '/api/auth/login', undefined, { username, password: PW });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return String(res.json.data.token);
}

async function snapshot(token: string, owner: string): Promise<any[]> {
  const res = await call('GET', `/api/bizdata/products/snapshot?owner=${owner}`, token);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.data.list;
}

async function pushProducts(token: string, owner: string, upserts: any[]): Promise<any> {
  const positions = Object.fromEntries(upserts.map((row, index) => [row.key, index]));
  const res = await call('POST', '/api/bizdata/products/sync', token, {
    owner,
    updatedAt: Date.now(),
    upserts,
    deletes: [],
    positions,
    order: upserts.map(row => row.key),
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.data;
}

before(async () => {
  const hash = await bcrypt.hash(PW, 10);
  for (const username of [A, B, C]) {
    await store.insertUser({
      username,
      password: hash,
      role: 'user',
      company_name: `${username}公司`,
      contact_person: username,
      phone: '',
      email: '',
      register_date: '2026-01-01',
      status: 'active',
    });
  }
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: A, passwordHash: hash, role: 'supplier', companyName: 'A公司', companyNo: 'PRV0000A', status: 'active' },
    { username: B, passwordHash: hash, role: 'supplier', companyName: 'B公司', companyNo: 'PRV0000B', status: 'active' },
    { username: C, passwordHash: hash, role: 'supplier', companyName: 'C公司', companyNo: 'PRV0000C', status: 'active' },
  ]), '', Date.now());
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tokA = await login(A);
  tokB = await login(B);
  tokC = await login(C);
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('商品来源与身份：同内容可独立新增，跨租户原身份缓存和篡改来源必须拒绝', async () => {
  // 模拟升级前已经存在的旧表，确认运行时迁移会补列、回填身份与内容指纹。
  sqliteDb.exec('DROP TABLE product_records');
  sqliteDb.exec(`CREATE TABLE product_records (
    owner TEXT NOT NULL, rec_key TEXT NOT NULL, record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0, sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (owner, rec_key)
  )`);
  sqliteDb.prepare(
    `INSERT INTO product_records (owner, rec_key, record_json, updated_at, sort_order, deleted)
     VALUES (?, ?, ?, ?, ?, 0)`,
  ).run('legacyowner', 'legacy-1', JSON.stringify({ key: 'legacy-1', productCode: 'LEGACY-001' }), 1, 0);
  await ensureBusinessRecordTables();
  const migrated = sqliteDb.prepare(
    `SELECT record_uid, origin_tenant, content_hash FROM product_records
      WHERE owner='legacyowner' AND rec_key='legacy-1'`,
  ).get() as any;
  assert.ok(migrated?.record_uid);
  assert.equal(migrated.origin_tenant, 'legacyowner');
  assert.match(String(migrated.content_hash), /^[a-f0-9]{64}$/);

  const sameContent = {
    key: 'shared-key-1',
    productCode: 'SAME-PRODUCT-001',
    shortName: '两个租户都可能有的相同商品',
    productType: '成品',
    suggestedPrice: 18.88,
    costPrice: 9.99,
  };

  const firstA = await pushProducts(tokA, A, [sameContent]);
  assert.equal(firstA.written, 1);
  const rowsA = await snapshot(tokA, A);
  const savedA = rowsA.find(row => row.key === sameContent.key);
  assert.ok(savedA);
  assert.equal(savedA._originTenant, A);
  assert.ok(savedA._recordUid);

  // 同内容、甚至相同业务 key，只要没有携带别家的全局记录身份，就允许本租户独立建档。
  const firstB = await pushProducts(tokB, B, [sameContent]);
  assert.equal(firstB.written, 1);
  const rowsB = await snapshot(tokB, B);
  const savedB = rowsB.find(row => row.key === sameContent.key);
  assert.ok(savedB);
  assert.equal(savedB._originTenant, B);
  assert.ok(savedB._recordUid);
  assert.notEqual(savedB._recordUid, savedA._recordUid);
  assert.equal(savedA._recordUid, String((await getProductRecordByUid(savedA._recordUid))?.record_uid));

  // 旧缓存把 A 的原记录连同 _recordUid 传到 C：必须拒绝。
  const staleCopy = await pushProducts(tokC, C, [{ ...savedA }]);
  assert.equal(staleCopy.written, 0);
  assert.equal(staleCopy.rejected.length, 1);
  assert.match(String(staleCopy.rejected[0].reason), /身份属于其他租户/);
  assert.equal((await snapshot(tokC, C)).length, 0);

  // 更新本租户记录时不得篡改不可变的 originTenant。
  const tamperedOrigin = await pushProducts(tokB, B, [{ ...savedB, _originTenant: A, shortName: '篡改来源' }]);
  assert.equal(tamperedOrigin.written, 0);
  assert.equal(tamperedOrigin.rejected.length, 1);
  assert.match(String(tamperedOrigin.rejected[0].reason), /原始租户不可修改/);

  // 显式复制必须使用新 key，并且来源 UID 必须存在、可读；无合作关系时拒绝。
  const unauthorizedCopy = await pushProducts(tokB, B, [{
    ...sameContent,
    key: 'explicit-copy-1',
    _sourceRecordUid: savedA._recordUid,
  }]);
  assert.equal(unauthorizedCopy.written, 0);
  assert.equal(unauthorizedCopy.rejected.length, 1);
  assert.match(String(unauthorizedCopy.rejected[0].reason), /无权复制该来源租户/);

  // 同租户内做明确复制可正常落库，新记录仍有自己的 UID，并保留来源 UID 供审计。
  const ownCopy = await pushProducts(tokB, B, [{
    ...sameContent,
    key: 'explicit-copy-own-1',
    _sourceRecordUid: savedB._recordUid,
  }]);
  assert.equal(ownCopy.written, 1);
  const copied = (await snapshot(tokB, B)).find(row => row.key === 'explicit-copy-own-1');
  assert.ok(copied?._recordUid);
  assert.notEqual(copied._recordUid, savedB._recordUid);
  assert.equal(copied._originTenant, B);
  assert.equal(copied._sourceRecordUid, savedB._recordUid);
});
