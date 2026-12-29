import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';

import app from '../src/app';
import { store } from '../src/database/store';

const PW = 'WxBossPerm#2026';
const OWNER = 'bossowner01';
const DENIED = 'bossdenied01';
const ALLOWED = 'bossallowed1';

let server: http.Server;
let base = '';
let ownerToken = '';
let deniedToken = '';
let allowedToken = '';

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
        let json: any = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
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

before(async () => {
  const hash = await bcrypt.hash(PW, 10);
  for (const username of [OWNER, DENIED, ALLOWED]) {
    await store.insertUser({
      username,
      password: hash,
      role: 'user',
      company_name: '老板看板权限测试公司',
      contact_person: username,
      phone: '',
      email: '',
      register_date: '2026-01-01',
      status: 'active',
    });
  }
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    {
      username: OWNER, passwordHash: hash, role: 'supplier', companyName: '老板看板权限测试公司',
      companyNo: 'BOSSPRM001', status: 'active', isSubAccount: false, parentAccount: '',
      roles: [], customPermissions: [],
    },
    {
      username: DENIED, passwordHash: hash, role: 'supplier', companyName: '老板看板权限测试公司',
      companyNo: 'BOSSPRM001', status: 'active', isSubAccount: true, parentAccount: OWNER,
      roles: [], customPermissions: ['finance/bank-account', 'finance/reimbursement'],
    },
    {
      username: ALLOWED, passwordHash: hash, role: 'supplier', companyName: '老板看板权限测试公司',
      companyNo: 'BOSSPRM001', status: 'active', isSubAccount: true, parentAccount: OWNER,
      roles: [], customPermissions: ['finance/boss-dashboard'],
    },
  ]), '', Date.now());
  await store.forceUpsertDataset(`accounts_${OWNER}`, JSON.stringify([
    { username: OWNER, accountType: '主账号', status: 'normal', roles: [], customPermissions: [] },
    { username: DENIED, accountType: '子账号', status: 'normal', roles: [], customPermissions: ['finance/bank-account', 'finance/reimbursement'] },
    { username: ALLOWED, accountType: '子账号', status: 'normal', roles: [], customPermissions: ['finance/boss-dashboard'] },
  ]), '', Date.now());
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ownerToken = await login(OWNER);
  deniedToken = await login(DENIED);
  allowedToken = await login(ALLOWED);
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('小程序老板看板：菜单隐藏且接口本身拒绝无权限，授权子账号和主账号仍可访问', async () => {
  const deniedMenus = await call('GET', '/api/wx/menus', deniedToken);
  assert.equal(deniedMenus.status, 200);
  assert.equal(deniedMenus.json.data.perms['finance/boss-dashboard'], false);
  const deniedBoss = await call('GET', '/api/analytics/summary?scope=boss', deniedToken);
  assert.equal(deniedBoss.status, 403);
  assert.match(String(deniedBoss.json?.message || ''), /无老板看板菜单权限/);

  const allowedMenus = await call('GET', '/api/wx/menus', allowedToken);
  assert.equal(allowedMenus.status, 200);
  assert.equal(allowedMenus.json.data.perms['finance/boss-dashboard'], true);
  const allowedBoss = await call('GET', '/api/analytics/summary?scope=boss', allowedToken);
  assert.equal(allowedBoss.status, 200);

  const ownerBoss = await call('GET', '/api/analytics/summary?scope=boss', ownerToken);
  assert.equal(ownerBoss.status, 200);
});
