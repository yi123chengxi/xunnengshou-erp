/**
 * 服务端安全回归集成测试（P2 任务17）
 *
 * 运行： npm test  （= node -r ./tests/env.js -r ts-node/register/transpile-only tests/security.test.ts）
 * 方案： Node 内置 test runner + node:http（agent:false，Supertest 等价方案，零新增依赖）；临时 SQLite（env.js 设 DB_PATH）。
 * 装置： 直接导入真实 app.ts 应用实例，起真实 Express 于随机端口；种子账号落 registered_users 表 + registeredUsers 数据集。
 *
 * 覆盖规格 22 项：匿名注册提权、用户名下划线准入、子账号越权改密、跨账号增删、settings/dev_/roles_ 键 ACL、聊天跨租户、
 * 遗留接口下线、企业认证越权、私有图片、打印鉴权/跨租户投递/URL 白名单、pending 合作不授权、伪造邀约、
 * 令牌吊销（禁用/改密）、数据集停用态拒绝登录、XSS CSP、readiness 数据库探针、合法流程回归。
 */
import { test, before, after } from 'node:test';
import http from 'node:http';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';

import app from '../src/app';
import { store } from '../src/database/store';
import { upsertCoopApp } from '../src/database/cooperation-store';
import {
  getSupplierRelationship,
  listSupplierRelationshipsForTenant,
} from '../src/database/supplier-relationship-store';
import { getTenantIdentity } from '../src/services/tenantIdentity';
import { makeConvId } from '../src/ws/chat-store';
import { mysqlPageClause } from '../src/database/mysqlPaging';
import {
  auditAndRepairUnverifiedRelationships,
  organizationForUsername,
  upsertRelationshipFromSupplier,
} from '../src/services/supplier-relationships';
import {
  getSupplierRelationship,
  upsertSupplierRelationship,
} from '../src/database/supplier-relationship-store';
import { listBoundPurchasers, upsertBoundPurchaserRow } from '../src/database/cooperation-store';
import { refreshTenantIdentities } from '../src/services/tenantIdentity';
import { normalizeBusinessRows } from '../src/services/business-records';
import { mergeBankReconciliationJson } from '../src/services/bankReconciliationMerge';

// ---- 测试账号（用户名一律不含下划线：数据集键归属按最后一个下划线切分）----
const PW = 'TestPass123';
const A = 'alicemain';       // 主账号 A
const A_SUB = 'alicesub1';   // A 的子账号
const B = 'bobmain01';       // 主账号 B
const C = 'carolmain';       // 无关主账号 C
const D = 'daveowner';       // 用于「禁用后旧令牌失效」
const E = 'eveowner1';       // 用于「改密后旧令牌失效」
const F = 'frankcoop01';
const G = 'gracecoop01';
const REPORT_OWNER = 'reportowner1';
const DISABLED_DATASET_ONLY = 'disabledjson1';
const DISABLED_MIXED = 'disabledmix1';
const NO_A = 'NOA0001', NO_B = 'NOB0002';
const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let base = '';
let server: any;
let tokA = '', tokASub = '', tokB = '', tokC = '', tokDev = '';

// HTTP 助手：用 node:http + agent:false + Connection:close，每请求即关连接，
// 避免 fetch/undici 的 keep-alive 连接池挂留句柄阻止测试进程自然退出。
function call(method: string, path: string, opts: { token?: string; body?: any; cookie?: string } = {}): Promise<{ status: number; json: any; text: string; headers: { get: (k: string) => string } }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = { Connection: 'close' };
    if (bodyStr !== undefined) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(Buffer.byteLength(bodyStr)); }
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    if (opts.cookie) headers['Cookie'] = opts.cookie;
    const req = http.request({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const ct = String(res.headers['content-type'] || '');
        const isJson = ct.includes('application/json');
        let json: any = null;
        if (isJson) { try { json = JSON.parse(raw); } catch { /* ignore */ } }
        resolve({
          status: res.statusCode || 0, json, text: isJson ? '' : raw,
          headers: { get: (k: string) => { const v = res.headers[k.toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v || ''); } },
        });
      });
    });
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}
const GET = (p: string, t?: string) => call('GET', p, { token: t });
const POST = (p: string, body?: any, t?: string) => call('POST', p, { body, token: t });
const PUT = (p: string, body?: any, t?: string) => call('PUT', p, { body, token: t });
const DEL = (p: string, t?: string) => call('DELETE', p, { token: t });
const putDataset = (key: string, value: any, token?: string) =>
  PUT('/api/sync/dataset', { key, json: JSON.stringify(value), force: true, updatedAt: Date.now() }, token);

async function login(username: string, password = PW): Promise<string> {
  const r = await POST('/api/auth/login', { username, password });
  assert.equal(r.status, 200, `登录 ${username} 应成功，实际 ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.data.token as string;
}

before(async () => {
  const hash = await bcrypt.hash(PW, 10);
  // registered_users 表：登录凭据 + status（active）
  for (const u of [A, A_SUB, B, C, D, E, F, G, REPORT_OWNER, DISABLED_MIXED]) {
    await store.insertUser({
      username: u, password: hash, role: 'user', company_name: u, contact_person: u,
      phone: '', email: '', register_date: '2026-01-01', status: 'active',
    });
  }
  // registeredUsers 数据集：companyNo（合作/邀约）+ 父子链（子账号归属）
  await store.forceUpsertDataset('registeredUsers', JSON.stringify([
    { username: A, passwordHash: hash, role: 'factory', companyName: 'A公司', companyNo: NO_A, phone: '13800000001', status: 'active' },
    { username: A_SUB, passwordHash: hash, role: 'factory', companyName: 'A公司', companyNo: NO_A, isSubAccount: true, parentAccount: A, status: 'active' },
    {
      username: B, passwordHash: hash, role: 'supplier', companyName: 'B公司', companyNo: NO_B,
      phone: '13800000002', email: 'b@example.test', taxpayerCode: '91330381B0000001',
      bankName: '测试银行', bankAccountNo: '6222000000000002', status: 'active',
    },
    { username: C, passwordHash: hash, role: 'purchaser', companyName: 'C公司', companyNo: 'NOC0003', status: 'active' },
    { username: D, passwordHash: hash, role: 'factory', companyName: 'D公司', companyNo: 'NOD0004', status: 'active' },
    { username: E, passwordHash: hash, role: 'factory', companyName: 'E公司', companyNo: 'NOE0005', status: 'active' },
    { username: F, passwordHash: hash, role: 'factory', companyName: 'F公司', companyNo: 'NOF0008', status: 'active' },
    { username: G, passwordHash: hash, role: 'supplier', companyName: 'G公司', companyNo: 'NOG0009', status: 'active' },
    { username: REPORT_OWNER, passwordHash: hash, role: 'factory', companyName: '报表测试公司', companyNo: 'NOREPORT01', status: 'active' },
    { username: DISABLED_DATASET_ONLY, passwordHash: hash, role: 'factory', companyName: '停用公司', companyNo: 'NOD0006', accountStatus: 'disabled' },
    { username: DISABLED_MIXED, passwordHash: hash, role: 'factory', companyName: '混合停用公司', companyNo: 'NOD0007', accountStatus: 'disabled' },
  ]), '', Date.now());
  // A-B 会话种子（参与方仅 A、B）
  await store.chatInsert({
    id: 'seed-msg-1', conv_id: makeConvId(A, B), from_user: A, to_user: B,
    content: 'hello', msg_type: 'text', conv_subject: '', created_at: Date.now(),
  });

  server = app.listen(0);
  await new Promise<void>((res) => server.once('listening', res));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  tokA = await login(A);
  tokASub = await login(A_SUB);
  tokB = await login(B);
  tokC = await login(C);
  const dr = await POST('/api/auth/dev-login', { username: process.env.DEV_ADMIN_USER, password: process.env.DEV_ADMIN_PASS });
  assert.equal(dr.status, 200, `开发者登录应成功，实际 ${dr.status}`);
  tokDev = dr.json.data.token;
});

after(async () => {
  // 请求均用 agent:false + Connection:close（见 call），无 keep-alive 挂留连接，server.close() 可正常完成，
  // 进程随 node:test 自然退出并由其设置退出码（失败=1）——不 force-exit，避免掩盖失败。
  try { if (server) await new Promise<void>((res) => server.close(() => res())); } catch { /* ignore */ }
});

test('商品记录规范化会将数字款式编码转成文本', () => {
  const source = { key: 'p-style', productCode: 1001, styleCode: 6044, shortName: 88, unit: '件' };
  const normalized = normalizeBusinessRows('products', [source])[0].record;
  assert.equal(normalized.styleCode, '6044');
  assert.equal(normalized.productCode, '1001');
  assert.equal(normalized.shortName, '88');
  assert.equal(source.styleCode, 6044, '规范化不得修改调用方原对象');
});

test('analytics summary requires authentication and isolates tenant data', async () => {
  const anonymous = await GET('/api/analytics/summary?scope=supplier-pay');
  assert.equal(anonymous.status, 401);

  // 采购账单已迁 /api/bizdata/purchases 记录级真表，旧整键写入被永久封禁，
  // 因此统计口径的验证也必须走行级接口。
  const write = await POST('/api/bizdata/purchases/batch', {
    owner: A,
    updatedAt: Date.now(),
    upserts: [{
      key: 'analytics-bill-a',
      supplier: '分析测试供应商',
      totalAmount: 321.45,
      date: '2026-01-01',
    }],
  }, tokA);
  assert.equal(write.status, 200);
  assert.equal(write.json?.data?.written, 1, '采购账单记录应落到 purchase_bill_records 真表');

  const own = await GET('/api/analytics/summary?scope=supplier-pay', tokA);
  assert.equal(own.status, 200);
  const ownRow = (own.json?.data?.summary || []).find((row: any) => row.supplierName === '分析测试供应商');
  assert.equal(ownRow?.purchaseAmount, 321.45);

  const other = await GET('/api/analytics/summary?scope=supplier-pay', tokB);
  assert.equal(other.status, 200);
  assert.equal(
    (other.json?.data?.summary || []).some((row: any) => row.supplierName === '分析测试供应商'),
    false,
  );
});

test('supplier-pay 按账号区分同名供应商并返回服务端授信、占用与付款明细', async () => {
  const sameName = '同名供应商测试';
  const bills = await POST('/api/bizdata/purchases/batch', {
    owner: A,
    upserts: [
      {
        key: 'same-name-supplier-b',
        supplier: sameName,
        supplierName: sameName,
        supplierUsername: B,
        supplierNo: NO_B,
        totalAmount: 100,
        date: '2026-02-01',
      },
      {
        key: 'same-name-supplier-b-voided',
        supplier: sameName,
        supplierName: sameName,
        supplierUsername: B,
        totalAmount: 999,
        voided: true,
        date: '2026-02-02',
      },
      {
        key: 'same-name-supplier-c',
        supplier: sameName,
        supplierName: sameName,
        supplierUsername: C,
        supplierNo: 'NOC0003',
        totalAmount: 200,
        date: '2026-02-03',
      },
    ],
  }, tokA);
  assert.equal(bills.status, 200, JSON.stringify(bills.json));

  const payment = await POST('/api/records/sync', {
    key: `supplier_payments_${A}`,
    operationId: 'same-name-supplier-payment',
    upserts: [{
      key: 'same-name-payment-b',
      supplierName: sameName,
      supplierUsername: B,
      amountCents: 1000,
      amount: 10,
      payDate: '2026-02-04 10:00:00',
    }],
    deletes: [],
  }, tokA);
  assert.equal(payment.status, 200, JSON.stringify(payment.json));

  const credit = await POST('/api/customer/push', {
    customers: {
      owner: B,
      rows: [{
        id: 'b-customer-a',
        name: 'A公司',
        purchaserUsername: A,
        purchaserNo: NO_A,
        credit: 500,
      }],
      removedKeys: [],
    },
    creditAdjustments: {
      owner: B,
      rows: [{
        id: 'b-credit-adj-a',
        customerId: 'b-customer-a',
        customerName: 'A公司',
        type: 'increase',
        amount: 50,
      }],
      removedKeys: [],
    },
  }, tokB);
  assert.equal(credit.status, 200, JSON.stringify(credit.json));

  const oldPushed = await store.getDataset('purchaser_pushed_orders');
  let pushedRows: any[] = [];
  try { pushedRows = oldPushed ? JSON.parse(oldPushed.dataset_json || '[]') : []; } catch { pushedRows = []; }
  pushedRows = pushedRows.filter((row: any) => !String(row?.key || '').startsWith('same-name-order-'));
  pushedRows.push(
    {
      key: 'same-name-order-b',
      id: 'PUSH-SAME-B',
      purchaserUsername: A,
      supplierName: sameName,
      supplierCompany: sameName,
      supplierUsername: B,
      status: '已推送',
      totalAmount: 30,
      pushTime: '2026-02-05 10:00:00',
    },
    {
      key: 'same-name-order-other-buyer',
      id: 'PUSH-SAME-OTHER',
      purchaserUsername: F,
      supplierName: sameName,
      supplierCompany: sameName,
      supplierUsername: B,
      status: '已推送',
      totalAmount: 777,
      pushTime: '2026-02-05 11:00:00',
    },
  );
  await store.forceUpsertDataset('purchaser_pushed_orders', JSON.stringify(pushedRows), '', Date.now());

  const summary = await GET('/api/analytics/summary?scope=supplier-pay', tokA);
  assert.equal(summary.status, 200, JSON.stringify(summary.json));
  const allRows = summary.json?.data?.summary || [];
  const b = allRows.find((row: any) => row.supplierUsername === B);
  const c = allRows.find((row: any) => row.supplierUsername === C);
  assert.ok(b, 'B 主体应单独返回');
  assert.ok(c, 'C 主体应单独返回，不能与 B 合并');
  assert.equal(b.purchaseAmount, 100);
  assert.equal(b.paidAmount, 10);
  assert.equal(b.dueAmount, 90);
  assert.equal(b.orderOccupied, 30, '只统计当前采购商推送的占用订单');
  assert.equal(b.effectiveCredit, 550);
  assert.equal(b.remainingCredit, 430);
  assert.equal(b.paymentRecords.length, 1);
  assert.equal(b.paymentRecords[0].amount, 10);
  assert.equal(c.purchaseAmount, 200);
  assert.equal(c.paidAmount, 0);
  assert.equal(c.dueAmount, 200);

  const freshPayment = await POST('/api/records/sync', {
    key: `supplier_payments_${A}`,
    operationId: 'same-name-supplier-payment-c',
    upserts: [{
      key: 'same-name-payment-c',
      supplierName: sameName,
      supplierUsername: C,
      amountCents: 500,
      amount: 5,
      payDate: '2026-02-06 10:00:00',
    }],
    deletes: [],
  }, tokA);
  assert.equal(freshPayment.status, 200, JSON.stringify(freshPayment.json));
  const refreshed = await GET('/api/analytics/summary?scope=supplier-pay', tokA);
  const refreshedC = (refreshed.json?.data?.summary || []).find((row: any) => row.supplierUsername === C);
  assert.equal(refreshedC.paidAmount, 5, '财务统计必须绕过短时源缓存，付款后立即返回新值');
  assert.equal(refreshedC.dueAmount, 195);
});

test('customer-credit 用服务端账单、收款和余额订单计算剩余额度', async () => {
  const credit = await POST('/api/customer/push', {
    customers: {
      owner: B,
      rows: [
        {
          id: 'b-customer-c',
          name: 'C公司',
          purchaserUsername: C,
          purchaserNo: 'NOC0003',
          credit: 400,
        },
        {
          id: 'b-customer-d-same-name',
          name: '同名客户测试',
          purchaserUsername: D,
          purchaserNo: 'NOD0004',
          credit: 60,
        },
      ],
      removedKeys: [],
    },
    creditAdjustments: {
      owner: B,
      rows: [{
        id: 'b-credit-adj-c',
        customerId: 'b-customer-c',
        customerName: 'C公司',
        type: 'increase',
        amount: 25,
      }],
      removedKeys: [],
    },
  }, tokB);
  assert.equal(credit.status, 200, JSON.stringify(credit.json));

  const bills = await POST('/api/bizdata/bills/batch', {
    owner: B,
    upserts: [
      {
        key: 'customer-credit-bill-c',
        customerName: 'C公司',
        customerUsername: C,
        customerNo: 'NOC0003',
        totalAmount: 300,
        date: '2026-03-01',
      },
      {
        key: 'customer-credit-bill-c-voided',
        customerName: 'C公司',
        customerUsername: C,
        totalAmount: 888,
        voided: true,
        date: '2026-03-02',
      },
      {
        key: 'customer-credit-bill-d',
        customerName: '同名客户测试',
        customerUsername: D,
        customerNo: 'NOD0004',
        totalAmount: 70,
        date: '2026-03-03',
      },
    ],
  }, tokB);
  assert.equal(bills.status, 200, JSON.stringify(bills.json));

  const receipts = await POST('/api/records/sync', {
    key: `customerReceipts_${B}`,
    operationId: 'customer-credit-receipt-c',
    upserts: [{
      key: 'customer-credit-receipt-c',
      customerName: 'C公司',
      customerUsername: C,
      customerNo: 'NOC0003',
      amount: 80,
      date: '2026-03-04',
    }],
    deletes: [],
  }, tokB);
  assert.equal(receipts.status, 200, JSON.stringify(receipts.json));

  const orders = await POST('/api/bizdata/orders/batch', {
    owner: B,
    upserts: [
      {
        key: 'customer-credit-order-c',
        id: 'MC-CREDIT-C',
        customerName: 'C公司',
        customerUsername: C,
        customerNo: 'NOC0003',
        orderStatus: '已审核待发货',
        payMethod: '余额支付',
        productAmount: 50,
        createTime: '2026-03-05 10:00:00',
      },
      {
        key: 'customer-credit-order-c-bank',
        id: 'MC-CREDIT-C-BANK',
        customerName: 'C公司',
        customerUsername: C,
        orderStatus: '已审核待发货',
        payMethod: '银行转账',
        productAmount: 999,
      },
      {
        key: 'customer-credit-order-c-cancel',
        id: 'MC-CREDIT-C-CANCEL',
        customerName: 'C公司',
        customerUsername: C,
        orderStatus: '已审核待发货',
        auditStatus: '已取消',
        payMethod: '余额支付',
        productAmount: 88,
      },
    ],
  }, tokB);
  assert.equal(orders.status, 200, JSON.stringify(orders.json));

  const summary = await GET('/api/analytics/summary?scope=customer-credit', tokB);
  assert.equal(summary.status, 200, JSON.stringify(summary.json));
  const c = (summary.json?.data?.rows || []).find((row: any) => row.customerUsername === C);
  const d = (summary.json?.data?.rows || []).find((row: any) => row.customerUsername === D);
  assert.ok(c);
  assert.ok(d);
  assert.equal(c.purchaseAmount, 300, '作废账单不得计入');
  assert.equal(c.receivedAmount, 80);
  assert.equal(c.dueAmount, 220);
  assert.equal(c.orderOccupied, 50, '仅余额支付且未取消的占用订单计入');
  assert.equal(c.baseCredit, 400);
  assert.equal(c.creditAdjustment, 25);
  assert.equal(c.effectiveCredit, 425);
  assert.equal(c.remainingCredit, 155);
  assert.equal(c.receiptRecords.length, 1);
  assert.equal(c.occupyingOrders.length, 1);
  assert.equal(d.purchaseAmount, 70);
  assert.equal(d.effectiveCredit, 60);
});

test('管理报表统一由服务端计算账簿、店铺运营、仓库和工资统计', async () => {
  const A = REPORT_OWNER;
  const tokA = await login(A);
  await Promise.all([
    store.forceUpsertDataset(`general_ledger_subjects_${A}`, JSON.stringify([
      { key: 'sub-bank', code: '1002', name: '银行存款', category: 'asset', direction: 'debit' },
      { key: 'sub-income', code: '6001', name: '主营业务收入', category: 'revenue', direction: 'credit' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`general_ledger_entries_${A}`, JSON.stringify([
      { key: 'entry-1', date: '2026-04-10', subjectCode: '1002', debitAmount: 100, creditAmount: 0 },
      { key: 'entry-2', date: '2026-05-10', subjectCode: '1002', debitAmount: 50, creditAmount: 0 },
      { key: 'entry-3', date: '2026-05-11', subjectCode: '6001', debitAmount: 0, creditAmount: 80 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`ledger_summary_sources_${A}`, JSON.stringify({
      '1002': { source: 'bank' },
    }), A, Date.now()),
    store.forceUpsertDataset(`ledger_period_amounts_${A}`, JSON.stringify({
      '2026-04': { '1002': 40 },
    }), A, Date.now()),
    store.forceUpsertDataset(`shop_info_${A}`, JSON.stringify([
      { key: 'shop-report-1', shopName: '报表店铺', companyName: '报表公司', person: A, platform: '天猫', brand: '测试品牌' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`shop_profit_${A}`, JSON.stringify([]), A, Date.now()),
    store.forceUpsertDataset(`month_end_check_${A}`, JSON.stringify([
      { key: 'check-prev', shopId: 'shop-report-1', calcMonth: '2026-04', currentBalance: 900, pendingAmount: 100, adFunds: 20, deposit: 30 },
      { key: 'check-current', shopId: 'shop-report-1', calcMonth: '2026-05', currentBalance: 1000, pendingAmount: 200, adFunds: 50, deposit: 30 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`month_end_ship_${A}`, JSON.stringify([
      { key: 'ship-report-1', shopId: 'shop-report-1', calcMonth: '2026-05', realCost: 200, freightCost: 20, realAmount: 1500, returnCost: 10, realOrders: 10, realQty: 30, returnOrders: 1, returnQty: 2 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`month_end_return_${A}`, JSON.stringify([
      { key: 'return-report-1', shopId: 'shop-report-1', calcMonth: '2026-05', payMonth: '2026-05', actualReceiptAmount: 30, returnFee: 5 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`withdrawal_record_${A}`, JSON.stringify([
      { key: 'withdraw-report-1', shopId: 'shop-report-1', amount: 25, confirmed: true, withdrawalDate: '2026-05-12' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`recharge_record_${A}`, JSON.stringify([
      { key: 'recharge-report-1', shopId: 'shop-report-1', amount: 8, status: 'paid', paidAt: '2026-05-13' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`business_license_${A}`, JSON.stringify([
      { key: 'license-report-1', companyName: '报表公司', vatRate: 13 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`newstyle_progress_${A}`, JSON.stringify([
      { key: 'style-progress-1', styleCode: 'ST-REPORT', brand: '测试品牌' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`newstyle_photo_${A}`, JSON.stringify([
      { key: 'style-photo-1', styleCode: 'ST-REPORT', listingShops: ['报表店铺'] },
    ]), A, Date.now()),
    store.forceUpsertDataset(`report_analytics_${A}_ops_groups`, JSON.stringify([
      { id: 'group-report-1', name: '报表组', leader: A, members: [A] },
    ]), '', Date.now()),
    store.forceUpsertDataset(`ws_stock_${A}`, JSON.stringify([
      { key: 'stock-report-1', month: '2026-05', creator: A, quantity: 12, qcInspector: A, qcWage: 24, packer: A, packWage: 18, foreignTeam: A, commission: 6, material: '棉', productCode: 'P-REPORT', orderNo: 'O-REPORT' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`ws_urgent_${A}`, JSON.stringify([
      { key: 'urgent-report-1', month: '2026-05', creator: A, quantity: 3, inspector: A, wage: 9, packer: A, packWage: 4, foreignTeam: A, commission: 2, material: '网布' },
    ]), A, Date.now()),
    store.forceUpsertDataset(`ws_pick_${A}`, JSON.stringify([
      { key: 'pick-report-1', month: '2026-05', creator: A, picker: A, quantity: 5, wage: 15 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`ws_note_${A}`, JSON.stringify([
      { key: 'note-report-1', month: '2026-05', person: A, type: 'reward', amount: 3 },
    ]), A, Date.now()),
    store.forceUpsertDataset(`ws_orderLabel_${A}`, JSON.stringify([
      { key: 'label-report-1', orderNo: 'O-REPORT', quantity: 12, creator: A },
    ]), A, Date.now()),
    store.forceUpsertDataset(`hr_salary_${A}`, JSON.stringify([
      { key: 'salary-report-1', month: '2026-05', grossPay: 1000, totalDeduction: 100, netPay: 900 },
    ]), A, Date.now()),
  ]);

  const accounting = await GET('/api/analytics/summary?scope=accounting-report&period=2026-05', tokA);
  assert.equal(accounting.status, 200, JSON.stringify(accounting.json));
  const bankRow = accounting.json.data.rows.find((row: any) => row.subjectCode === '1002');
  assert.equal(bankRow.openingBalance, 100);
  assert.equal(bankRow.periodDebit, 50);
  assert.equal(bankRow.closingBalance, 150);
  assert.equal(bankRow.simpleOpeningBalance, 40);

  const shop = await GET('/api/analytics/summary?scope=shop-operations&month=2026-05&platform=report', tokA);
  assert.equal(shop.status, 200, JSON.stringify(shop.json));
  assert.equal(shop.json.data.shopProfit.rows.length, 1);
  assert.equal(shop.json.data.operations.rows[0].person, A);
  assert.equal(shop.json.data.operations.rows[0].realOrders, 10);
  assert.equal(shop.json.data.operations.rows[0].shouldList, 1);
  assert.equal(shop.json.data.operations.groups.length, 1);
  assert.equal(shop.json.data.shopProfit.totals.withdrawAmount, 25);
  assert.equal(shop.json.data.shopProfit.totals.totalRecharge, 8);

  const warehouse = await GET('/api/analytics/summary?scope=warehouse-report&month=2026-05', tokA);
  assert.equal(warehouse.status, 200, JSON.stringify(warehouse.json));
  assert.equal(warehouse.json.data.salary.rows[0].person, A);
  assert.equal(warehouse.json.data.salary.rows[0].total, 81);
  assert.equal(warehouse.json.data.analysis.overview.stockQty, 12);
  assert.equal(warehouse.json.data.analysis.compareResult.matchCount, 1);

  const salary = await GET('/api/analytics/summary?scope=salary-report&month=2026-05', tokA);
  assert.equal(salary.status, 200, JSON.stringify(salary.json));
  assert.equal(salary.json.data.totals.netTotal, 900);

  const productWrite = await POST('/api/bizdata/products/batch', {
    owner: A,
    upserts: [{
      key: 'profit-product-1',
      productCode: 'P-PROFIT-REPORT',
      productType: '成品',
      costPrice: 20,
    }],
  }, tokA);
  assert.equal(productWrite.status, 200, JSON.stringify(productWrite.json));
  const orderWrite = await POST('/api/bizdata/orders/batch', {
    owner: A,
    upserts: [{
      key: 'profit-order-1',
      id: 'MC-PROFIT-REPORT',
      customerName: '利润客户',
      orderStatus: '已完成',
      orderItems: [{ productCode: 'P-PROFIT-REPORT', quantity: 2, price: 35 }],
    }],
  }, tokA);
  assert.equal(orderWrite.status, 200, JSON.stringify(orderWrite.json));
  const orderProfit = await GET('/api/analytics/summary?scope=order-profit', tokA);
  const profitRow = orderProfit.json.data.rows.find((row: any) => row.orderNo === 'MC-PROFIT-REPORT');
  assert.equal(orderProfit.status, 200, JSON.stringify(orderProfit.json));
  assert.equal(profitRow.salesAmount, 70);
  assert.equal(profitRow.costAmount, 40);
  assert.equal(profitRow.profit, 30);
});

test('仓库数据分析统计源按负责人设置限制为本人数据', async () => {
  await store.forceUpsertDataset(`ws_stock_${A}`, JSON.stringify([
    { key: 'ws-own', creator: A_SUB, month: '2026-01', quantity: 12 },
    { key: 'ws-other', creator: A, month: '2026-01', quantity: 34 },
  ]), A, Date.now());
  await store.forceUpsertDataset(`ws_managers_${A}`, JSON.stringify({
    viewManagers: [],
    editManagers: [],
  }), A, Date.now());

  const ownOnly = await GET('/api/analytics/sources?names=warehouseStockStats&warehouseScoped=1', tokASub);
  assert.equal(ownOnly.status, 200);
  assert.deepEqual(
    ownOnly.json.data.sources.warehouseStockStats.map((row: any) => row.key),
    ['ws-own'],
    '未勾选负责人只能拿到本人创建的数据',
  );

  await store.forceUpsertDataset(`ws_managers_${A}`, JSON.stringify({
    viewManagers: [A_SUB],
    editManagers: [],
  }), A, Date.now());
  const allAllowed = await GET('/api/analytics/sources?names=warehouseStockStats&warehouseScoped=1', tokASub);
  assert.equal(allAllowed.status, 200);
  assert.deepEqual(
    allAllowed.json.data.sources.warehouseStockStats.map((row: any) => row.key),
    ['ws-own', 'ws-other'],
    '明确勾选查看负责人后返回全量数据分析数据',
  );
});

test('简易账簿轻量接口从记录级真表读取，列表不返回历史 Base64 图片', async () => {
  const key = `daily_bookkeeping_${A}`;
  const recordKey = 'daily-light-test-1';
  const multiKey = 'daily-light-multi-1';
  const write = await POST('/api/records/sync', {
    key,
    operationId: 'daily-light-op-1',
    upserts: [{
      key: recordKey,
      voucherNo: 'PZ-20261210-001',
      bookDate: '2026-12-10',
      bookType: '支出',
      category: '管理费用-办公费用',
      amount: 88,
      counterparty: '轻量接口测试',
      remark: 'test',
      person: A,
      image: PNG_1x1,
      createdAt: '2026-12-10T10:00:00.000Z',
    }, {
      key: multiKey,
      voucherNo: 'PZ-20261210-002',
      bookDate: '2026-12-10',
      bookType: '支出',
      category: '管理费用-办公费用',
      amount: 99,
      counterparty: '多图接口测试',
      remark: 'test multi',
      person: A,
      image: PNG_1x1,
      images: [PNG_1x1, '/uploads/images/bill-b.jpg'],
      createdAt: '2026-12-10T10:00:00.000Z',
    }],
    deletes: [],
  }, tokA);
  assert.equal(write.status, 200, JSON.stringify(write.json));

  const list = await GET('/api/records/daily-bookkeeping/list', tokA);
  assert.equal(list.status, 200);
  const row = list.json.data.list.find((item: any) => item.key === recordKey);
  assert.ok(row, '轻量列表应包含记录级真表中的凭证');
  assert.equal(row.image, '', '列表不得传输历史 Base64 图片');
  assert.equal(row.hasImage, true);
  assert.equal(row.imagePendingMigration, true);
  const multiRow = list.json.data.list.find((item: any) => item.key === multiKey);
  assert.ok(multiRow, '多图凭证应进入轻量列表');
  assert.equal(multiRow.image, '/uploads/images/bill-b.jpg');
  assert.deepEqual(multiRow.images, ['/uploads/images/bill-b.jpg'], '列表只返回图片空间地址，不返回 Base64');
  assert.equal(multiRow.hasImage, true);
  assert.equal(multiRow.imagePendingMigration, true);

  const detail = await GET(
    `/api/records/daily-bookkeeping/record?key=${encodeURIComponent(recordKey)}`,
    tokA,
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.record.image, PNG_1x1, '单条详情才返回完整图片');

  const anonymous = await GET('/api/records/daily-bookkeeping/list');
  assert.equal(anonymous.status, 401);
});

test('充值记录已迁移到记录级真表并按行增量写入', async () => {
  const key = `recharge_record_${A}`;
  await store.forceUpsertDataset(key, JSON.stringify([
    { key: 'recharge-legacy-1', shopName: '旧店铺A', amount: 100 },
    { key: 'recharge-legacy-2', shopName: '旧店铺B', amount: 200 },
  ]), A, Date.now());

  const migrated = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50&offset=0`, tokA);
  assert.equal(migrated.status, 200, JSON.stringify(migrated.json));
  assert.deepEqual(
    migrated.json.data.list.map((row: any) => row.key),
    ['recharge-legacy-1', 'recharge-legacy-2'],
  );

  const patched = await POST('/api/records/sync', {
    key,
    operationId: 'recharge-record-row-patch-1',
    upserts: [{ key: 'recharge-legacy-1', shopName: '新店铺A', amount: 150 }],
    deletes: ['recharge-legacy-2'],
  }, tokA);
  assert.equal(patched.status, 200, JSON.stringify(patched.json));

  const after = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50&offset=0`, tokA);
  assert.equal(after.status, 200);
  assert.deepEqual(after.json.data.list, [{ key: 'recharge-legacy-1', shopName: '新店铺A', amount: 150 }]);
});

test('cooperation integrity blocks one-sided mirrors and repairs unverified active relationships', async () => {
  await refreshTenantIdentities();
  const blocked = await upsertRelationshipFromSupplier(G, {
    purchaserUsername: F,
    purchaserNo: 'NOF0008',
    purchaserName: 'F公司',
    cooperationStatus: 'approved',
    status: 'approved',
  }, Date.now());
  assert.equal(blocked, null, '无批准申请且无双向镜像时，不得生成正式合作');

  const buyer = await organizationForUsername(F);
  const supplier = await organizationForUsername(G);
  assert.ok(buyer && supplier);
  const relationKey = 'rel-integrity-test';
  await upsertBoundPurchaserRow(G, 'bp-integrity-test', JSON.stringify({
    key: 'bp-integrity-test',
    purchaserUsername: F,
    purchaserNo: 'NOF0008',
    purchaserName: 'F公司',
    status: 'approved',
  }), Date.now());
  await upsertSupplierRelationship({
    relation_key: relationKey,
    buyer_tenant_id: buyer!.tenantId,
    supplier_tenant_id: supplier!.tenantId,
    status: 'active',
    source: 'legacy',
    buyer_record_json: JSON.stringify({ purchaserUsername: F, cooperationStatus: 'approved' }),
    supplier_record_json: JSON.stringify({ purchaserUsername: F, cooperationStatus: 'approved' }),
    created_at: Date.now(),
    updated_at: Date.now(),
  });

  const audit = await auditAndRepairUnverifiedRelationships(false);
  assert.equal(
    audit.issues.some(issue => issue.relationKey === relationKey),
    true,
    '全量体检必须标记无双向凭证的正式关系',
  );
  const repaired = await auditAndRepairUnverifiedRelationships(true);
  assert.ok(repaired.repaired >= 1);
  const current = await getSupplierRelationship(buyer!.tenantId, supplier!.tenantId);
  assert.equal(current?.status, 'terminated');
  assert.equal(JSON.parse(current!.buyer_record_json).hiddenForBuyer, true);
  assert.equal(JSON.parse(current!.supplier_record_json).hiddenForSupplier, true);
  const mirrors = await listBoundPurchasers(G);
  const repairedMirror = mirrors.find(row => row.rec_key === 'bp-integrity-test');
  assert.equal(JSON.parse(repairedMirror!.record_json).hiddenForSupplier, true);
});

// ============ P0：身份与租户隔离 ============

test('1. 匿名不能读取或整表写入账号库；公开注册接口清洗 role=dev', async () => {
  const hacker = 'hackerdev1';
  assert.equal((await GET('/api/sync/dataset?key=registeredUsers')).status, 401);
  assert.equal((await GET('/api/sync/meta')).json?.registeredUsers, undefined);
  const w = await putDataset('registeredUsers', [
    { username: A, companyNo: NO_A }, // 存量行（匿名不可改，仅新建行生效）
    { username: hacker, password: 'HackPass123', role: 'dev', companyName: '黑司' },
  ]);
  assert.equal(w.status, 401, '匿名整表写入账号库必须 401');
  const registered = await POST('/api/auth/register', {
    username: hacker,
    password: 'HackPass123',
    role: 'dev',
    companyName: '黑司',
    companyNo: 'NOHACK001',
    orderPrefix: '901',
    contactPerson: '测试员',
    phone: '13900000001',
  });
  assert.equal(registered.status, 201);
  const row = JSON.parse((await store.getDataset('registeredUsers'))!.dataset_json)
    .find((u: any) => u.username === hacker);
  assert.ok(row, '公开注册应创建账号');
  assert.notEqual(String(row.role), 'dev', 'role=dev 必须被清洗');
  assert.match(String(row.passwordHash || ''), /^\$2[aby]\$/, '注册密码必须只在服务端以 bcrypt 保存');
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'password'), false);
  // 端到端：即便登录，也拿不到 dev 角色
  const lr = await POST('/api/auth/login', { username: hacker, password: 'HackPass123' });
  assert.equal(lr.status, 200);
  assert.notEqual(lr.json.data.user.role, 'dev', '登录角色兜底：绝不产出 dev');
});

test('1b. 新租户账号禁止用户名包含下划线（数据集与开发者建号入口）', async () => {
  const unsafe = 'shop_owner1';
  const w = await putDataset('registeredUsers', [
    { username: unsafe, password: 'HackPass123', role: 'factory', companyName: '串桶测试公司', companyNo: 'NOBAD001' },
  ]);
  assert.equal(w.status, 401, '匿名写入账号库必须 401');
  const unsafeRegister = await POST('/api/auth/register', {
    username: unsafe,
    password: 'HackPass123',
    role: 'factory',
    companyName: '串桶测试公司',
    companyNo: 'NOBAD001',
    orderPrefix: '902',
    contactPerson: '测试员',
    phone: '13900000002',
  });
  assert.equal(unsafeRegister.status, 400, '公开注册入口必须拒绝含下划线用户名');

  const created = await POST('/api/sync/users', {
    username: unsafe,
    password: 'HackPass123',
    role: 'factory',
  }, tokDev);
  assert.equal(created.status, 400, '开发者建号入口也必须拒绝下划线');
  assert.match(String(created.json?.error || ''), /下划线/);
});

test('2. 公开注册不能自造 isSubAccount/parentAccount', async () => {
  const hacker = 'hackerdev2';
  const anonymousWrite = await putDataset('registeredUsers', [
    { username: hacker, password: 'HackPass123', role: 'user', isSubAccount: true, parentAccount: A },
  ]);
  assert.equal(anonymousWrite.status, 401);
  const registered = await POST('/api/auth/register', {
    username: hacker,
    password: 'HackPass123',
    role: 'supplier',
    companyName: '独立测试公司',
    companyNo: 'NOHACK002',
    orderPrefix: '903',
    contactPerson: '测试员',
    phone: '13900000003',
    isSubAccount: true,
    parentAccount: A,
  });
  assert.equal(registered.status, 201);
  const rows = JSON.parse((await store.getDataset('registeredUsers'))!.dataset_json);
  const row = (Array.isArray(rows) ? rows : []).find((u: any) => u.username === hacker);
  assert.ok(row, '行应已创建');
  assert.notEqual(row.parentAccount, A, '公开注册不得把新账号挂到受害主账号下');
  assert.notEqual(row.isSubAccount, true, '公开注册不得自造子账号身份');
  // 登录该账号，owner 不得解析为 A
  const tk = await login(hacker, 'HackPass123');
  const me = await GET('/api/auth/me', tk);
  assert.notEqual(me.json.data.owner, A, 'owner 不得被伪造成受害主账号');
});

test('1c. 公开注册拒绝重复用户名与公司编号', async () => {
  const firstUser = 'legalfirst01';
  const secondUser = 'legalsecond01';
  const first = await POST('/api/auth/register', {
    username: firstUser,
    password: 'TestPass123',
    role: 'factory',
    companyName: '同一法律主体甲公司',
    companyNo: 'NOLEGAL001',
    orderPrefix: '904',
    contactPerson: '甲联系人',
    phone: '13900000004',
  });
  assert.equal(first.status, 201);

  const sameUsername = await POST('/api/auth/register', {
    username: firstUser,
    password: 'TestPass123',
    role: 'factory',
    companyName: '重复账号公司',
    companyNo: 'NOLEGAL002',
    orderPrefix: '905',
    contactPerson: '乙联系人',
    phone: '13900000005',
  });
  assert.equal(sameUsername.status, 409);
  assert.equal(sameUsername.json?.codeText, 'USERNAME_TAKEN');

  const sameCompanyNo = await POST('/api/auth/register', {
    username: secondUser,
    password: 'TestPass123',
    role: 'factory',
    companyName: '重复编号公司',
    companyNo: 'NOLEGAL001',
    orderPrefix: '906',
    contactPerson: '丙联系人',
    phone: '13900000006',
  });
  assert.equal(sameCompanyNo.status, 409);
  assert.equal(sameCompanyNo.json?.codeText, 'COMPANY_NO_TAKEN');

  const rows = JSON.parse((await store.getDataset('registeredUsers'))!.dataset_json);
  assert.equal(rows.some((row: any) => row.username === firstUser), true);
  assert.equal(rows.some((row: any) => row.username === secondUser), false);
});

test('1d. 登录后账号库按租户脱敏：无关租户只能看到最小企业目录', async () => {
  const aView = await GET('/api/sync/dataset?key=registeredUsers', tokA);
  assert.equal(aView.status, 200);
  assert.match(aView.headers.get('cache-control'), /no-store/);
  const aRows = JSON.parse(aView.json.json);
  const self = aRows.find((row: any) => row.username === A);
  const unrelated = aRows.find((row: any) => row.username === B);
  assert.equal(self.phone, '13800000001', '本人租户应保留业务所需资料');
  assert.equal(unrelated.companyName, 'B公司', '企业目录仍需提供合作方选择所需名称');
  assert.equal(unrelated.phone, undefined, '无关租户不得看到手机号');
  assert.equal(unrelated.email, undefined, '无关租户不得看到邮箱');
  assert.equal(unrelated.taxpayerCode, undefined, '无关租户不得看到税号');
  assert.equal(unrelated.bankAccountNo, undefined, '无关租户不得看到银行账号');
  assert.equal(unrelated.passwordHash, undefined, '任何租户都不得看到密码哈希');

  const bView = await GET('/api/sync/dataset?key=registeredUsers', tokB);
  const bSelf = JSON.parse(bView.json.json).find((row: any) => row.username === B);
  assert.equal(bSelf.phone, '13800000002', 'B 查看自己的租户仍应拿到完整业务资料');
  assert.equal(bSelf.bankAccountNo, '6222000000000002');
  const aMeta = await GET('/api/sync/meta', tokA);
  assert.equal(typeof aMeta.json?.registeredUsers, 'number', '登录用户的同步清单应包含账号库版本');
});

test('1e. 网页登录签发 HttpOnly 会话 Cookie，无需把 JWT 暴露给 localStorage', async () => {
  const loginRes = await POST('/api/auth/login', { username: A, password: PW });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie');
  assert.match(setCookie, /xns_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookieHeader = setCookie
    .split(/,(?=\s*xns_)/)
    .map(pair => pair.split(';')[0])
    .join('; ');
  const me = await call('GET', '/api/auth/me', { cookie: cookieHeader });
  assert.equal(me.status, 200);
  assert.equal(me.json.data.username, A);
  const meta = await call('GET', '/api/sync/meta', { cookie: cookieHeader });
  assert.equal(meta.status, 200);
  assert.equal(typeof meta.json?.registeredUsers, 'number');
  const logout = await call('POST', '/api/auth/logout', { cookie: cookieHeader, body: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /xns_session=;/);
});

test('3. 子账号不能修改主账号密码（403）', async () => {
  const r = await PUT(`/api/sync/users/${A}`, { password: 'Hacked123' }, tokASub);
  assert.equal(r.status, 403, '子账号改主账号密码必须 403');
});

test('4. 用户 A 不能修改/删除用户 B（403）', async () => {
  const upd = await PUT(`/api/sync/users/${B}`, { password: 'Hacked123' }, tokA);
  assert.equal(upd.status, 403, 'A 改 B 密码必须 403');
  const del = await DEL(`/api/sync/users/${B}`, tokA);
  assert.equal(del.status, 403, '非 dev 删除账号必须 403');
});

test('5. 普通用户不能访问 /sync/settings/*（403）', async () => {
  const g = await GET('/api/sync/settings/enterprise_app_secret', tokA);
  assert.equal(g.status, 403, '普通用户读 settings 必须 403');
  const p = await PUT('/api/sync/settings/enterprise_api_url', { value: 'http://evil' }, tokA);
  assert.equal(p.status, 403, '普通用户写 settings 必须 403');
});

test('6. 普通用户不能写 dev_sub_accounts / 他人 roles_（403）', async () => {
  const dev = await putDataset('dev_sub_accounts', [{ username: 'x', password: 'y', status: 'normal' }], tokA);
  assert.equal(dev.status, 403, '普通用户写 dev_ 键必须 403');
  const roles = await putDataset(`roles_${B}`, [{ role: 'admin' }], tokA);
  assert.equal(roles.status, 403, '普通用户写他人 roles_ 必须 403');
});

test('6a. 固定标签偏好按登录账号和平台隔离，可跨端恢复且拒绝非法地址', async () => {
  const pinned = [
    { key: 'dashboard', title: '供应商首页', path: '/dashboard', pinned: true },
    { key: 'reimbursement', title: '报销', path: '/finance/reimbursement', pinned: true },
  ];
  const anonymous = await GET('/api/user-preferences/pinned-tabs?scope=supplier');
  assert.equal(anonymous.status, 401);

  const savedA = await PUT('/api/user-preferences/pinned-tabs', { scope: 'supplier', items: pinned }, tokA);
  assert.equal(savedA.status, 200);
  const readA = await GET('/api/user-preferences/pinned-tabs?scope=supplier', tokA);
  assert.equal(readA.status, 200);
  assert.equal(readA.json.data.exists, true);
  assert.deepEqual(readA.json.data.items, pinned);

  const readB = await GET('/api/user-preferences/pinned-tabs?scope=supplier', tokB);
  assert.equal(readB.status, 200);
  assert.equal(readB.json.data.exists, false, '其他账号不能读取或继承 A 的固定标签');
  await PUT('/api/user-preferences/pinned-tabs', {
    scope: 'supplier',
    items: [{ key: 'customers', title: '客户', path: '/customer/customers', pinned: true }],
  }, tokB);
  const readAAfterB = await GET('/api/user-preferences/pinned-tabs?scope=supplier', tokA);
  assert.deepEqual(readAAfterB.json.data.items, pinned, 'B 保存不得覆盖 A');

  const purchaserA = await GET('/api/user-preferences/pinned-tabs?scope=purchaser', tokA);
  assert.equal(purchaserA.json.data.exists, false, '供应商端与采购商端偏好互不混用');

  const badScope = await GET('/api/user-preferences/pinned-tabs?scope=unknown', tokA);
  assert.equal(badScope.status, 400);
  const unsafe = await PUT('/api/user-preferences/pinned-tabs', {
    scope: 'supplier',
    items: [
      { key: 'ok', title: '合法', path: '/finance/reimbursement', pinned: true },
      { key: 'evil', title: '非法', path: 'javascript:alert(1)', pinned: true },
      { key: 'proto', title: '非法', path: '//evil.example', pinned: true },
    ],
  }, tokA);
  assert.equal(unsafe.status, 200);
  assert.deepEqual(unsafe.json.data.items.map((item: any) => item.key), ['ok']);
});

test('6b. 打印模板按租户隔离：本租户可读写，匿名/其他租户及旧全局键均不可访问', async () => {
  const keyA = `print_template_picking_${A}`;
  const keyB = `print_template_picking_${B}`;
  const savedA = await putDataset(keyA, { templateName: 'A公司拣货单', elements: [] }, tokA);
  assert.equal(savedA.status, 200, '本租户应可保存自己的打印模板');
  const readA = await GET(`/api/sync/dataset?key=${encodeURIComponent(keyA)}`, tokA);
  assert.equal(readA.status, 200);
  assert.equal(JSON.parse(readA.json?.json || '{}').templateName, 'A公司拣货单');

  const subReadA = await GET(`/api/sync/dataset?key=${encodeURIComponent(keyA)}`, tokASub);
  assert.equal(subReadA.status, 200, '同公司子账号应共享主账号租户模板');

  const crossRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(keyA)}`, tokB);
  assert.equal(crossRead.status, 403, '其他租户不得读取 A 的打印模板');
  const crossWrite = await putDataset(keyA, { templateName: '被B覆盖' }, tokB);
  assert.equal(crossWrite.status, 403, '其他租户不得覆盖 A 的打印模板');
  const anonymousRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(keyA)}`);
  assert.equal(anonymousRead.status, 401, '打印模板不再允许匿名读取');

  const savedB = await putDataset(keyB, { templateName: 'B公司拣货单', elements: [] }, tokB);
  assert.equal(savedB.status, 200);
  const aReadB = await GET(`/api/sync/dataset?key=${encodeURIComponent(keyB)}`, tokA);
  assert.equal(aReadB.status, 403, 'A 不得读取 B 的打印模板');

  const legacyGlobal = await GET('/api/sync/dataset?key=print_template_picking', tokA);
  assert.equal(legacyGlobal.status, 403, '旧版无租户后缀的全局模板键不可再读取');
});

test('6b2. 基础数据页面布局可按子账号独立保存，同时保留主账号旧共享键回退', async () => {
  const subVisibleKey = `visible_columns_basic-data_product-list_${A_SUB}`;
  const subWidthKey = `colWidths_basic-data_finished-product_${A_SUB}`;
  const legacySharedKey = `visible_columns_basic-data_product-list_${A}`;

  const savedSub = await putDataset(subVisibleKey, ['styleCode', 'productCode'], tokASub);
  assert.equal(savedSub.status, 200, '子账号应可保存自己的列布局');
  const readSub = await GET(`/api/sync/dataset?key=${encodeURIComponent(subVisibleKey)}`, tokASub);
  assert.equal(readSub.status, 200);
  assert.deepEqual(JSON.parse(readSub.json.json), ['styleCode', 'productCode']);

  // 个人布局只有本人可读写：主账号、其他租户都不能修改/冒用子账号布局。
  const mainReadSub = await GET(`/api/sync/dataset?key=${encodeURIComponent(subVisibleKey)}`, tokA);
  assert.equal(mainReadSub.status, 403);
  const otherReadSub = await GET(`/api/sync/dataset?key=${encodeURIComponent(subVisibleKey)}`, tokB);
  assert.equal(otherReadSub.status, 403);
  const otherWriteSub = await putDataset(subVisibleKey, ['name'], tokB);
  assert.equal(otherWriteSub.status, 403);

  const savedSubWidth = await putDataset(subWidthKey, { productCode: 220 }, tokASub);
  assert.equal(savedSubWidth.status, 200, '子账号应可保存自己的列宽');
  const otherReadSubWidth = await GET(`/api/sync/dataset?key=${encodeURIComponent(subWidthKey)}`, tokB);
  assert.equal(otherReadSubWidth.status, 403, '其他租户不得读取子账号个人列宽');

  // 旧版主账号共享键仍可被子账号读取，首次加载用于继承布局。
  const savedLegacy = await putDataset(legacySharedKey, ['styleCode'], tokA);
  assert.equal(savedLegacy.status, 200);
  const subReadLegacy = await GET(`/api/sync/dataset?key=${encodeURIComponent(legacySharedKey)}`, tokASub);
  assert.equal(subReadLegacy.status, 200);
});

test('6c. 仅主账号管理员可以撤销付款/收款台账，子账号直调接口也被拒绝', async () => {
  const key = `supplier_payments_${A}`;
  const payload = {
    key,
    operationId: 'test-supplier-payment-revoke-admin-only',
    upserts: [{
      key: 'pay-revoke-admin-only',
      supplierName: '权限测试供应商',
      amount: 1,
      voided: true,
      voidedBy: '测试',
    }],
  };
  const sub = await POST('/api/records/sync', payload, tokASub);
  assert.equal(sub.status, 403, '子账号不能把供应商付款台账标记为作废');
  const main = await POST('/api/records/sync', payload, tokA);
  assert.equal(main.status, 200, '主账号管理员可以执行撤销支付台账写入');

  const receiptKey = `customerReceipts_${A}`;
  const receiptPayload = {
    key: receiptKey,
    operationId: 'test-customer-receipt-revoke-admin-only',
    upserts: [{
      key: 'rc-revoke-admin-only',
      customerName: '权限测试客户',
      amount: 1,
      voided: true,
      voidedBy: '测试',
    }],
  };
  const subReceipt = await POST('/api/records/sync', receiptPayload, tokASub);
  assert.equal(subReceipt.status, 403, '子账号不能把客户收款台账标记为作废');
  const mainReceipt = await POST('/api/records/sync', receiptPayload, tokA);
  assert.equal(mainReceipt.status, 200, '主账号管理员可以执行撤销收款台账写入');

  // 反向越权：子账号不得擅自解除管理员留下的作废标记（撤销后“复活”台账）
  const unvoid = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-unvoid-by-sub',
    upserts: [{ key: 'pay-revoke-admin-only', supplierName: '权限测试供应商', amount: 1, voided: false }],
  }, tokASub);
  assert.equal(unvoid.status, 403, '子账号不能解除管理员留下的付款作废标记');

  // 删除已作废行同样会抹掉撤销痕迹
  const delVoided = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-delete-voided-by-sub',
    upserts: [],
    deletes: ['pay-revoke-admin-only'],
  }, tokASub);
  assert.equal(delVoided.status, 403, '子账号不能删除已作废的付款台账行');

  // 已作废行只改其它字段属正常编辑，不得被撤销守卫误伤
  const editVoided = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-edit-voided-by-sub',
    upserts: [{
      key: 'pay-revoke-admin-only', supplierName: '权限测试供应商', amount: 1,
      voided: true, voidedBy: '测试', remark: '子账号补充备注',
    }],
  }, tokASub);
  assert.equal(editVoided.status, 200, '子账号编辑已作废行的其它字段不应被撤销守卫拦截');

  // 总账冲红分录：子账号不得新增，也不得删除管理员写入的冲红
  const gleKey = `general_ledger_entries_${A}`;
  const gleAdd = await POST('/api/records/sync', {
    key: gleKey,
    operationId: 'test-ledger-reversal-by-sub',
    upserts: [{ key: 'gle-reversal-sub', reversesAutoSourceKey: 'receipt-confirm-recvreq-sub', amount: 1 }],
  }, tokASub);
  assert.equal(gleAdd.status, 403, '子账号不能写入撤销产生的总账冲红分录');
  const gleMain = await POST('/api/records/sync', {
    key: gleKey,
    operationId: 'test-ledger-reversal-by-admin',
    upserts: [{ key: 'gle-reversal-admin', reversesAutoSourceKey: 'receipt-confirm-recvreq-admin', amount: 1 }],
  }, tokA);
  assert.equal(gleMain.status, 200, '主账号管理员可以写入冲红分录');
  const gleDel = await POST('/api/records/sync', {
    key: gleKey,
    operationId: 'test-ledger-reversal-delete-by-sub',
    upserts: [],
    deletes: ['gle-reversal-admin'],
  }, tokASub);
  assert.equal(gleDel.status, 403, '子账号不能删除管理员写入的冲红分录');

  // 记账凭证：子账号作废自己录入的凭证仍属既有功能，只有撤销产生的凭证受管辖
  const bkKey = `daily_bookkeeping_${A}`;
  const bkMainVoid = await POST('/api/records/sync', {
    key: bkKey,
    operationId: 'test-daily-book-revoke-void-by-admin',
    upserts: [{
      key: 'bk-revoke-guard', bookType: '收入', amount: 1,
      isVoided: true, revokedCustomerReceiptKey: 'rc-revoke-admin-only',
    }],
  }, tokA);
  assert.equal(bkMainVoid.status, 200, '主账号管理员可作废撤销关联的记账凭证');
  const bkUnvoid = await POST('/api/records/sync', {
    key: bkKey,
    operationId: 'test-daily-book-unvoid-by-sub',
    upserts: [{ key: 'bk-revoke-guard', bookType: '收入', amount: 1, isVoided: false }],
  }, tokASub);
  assert.equal(bkUnvoid.status, 403, '子账号不能解除管理员撤销产生的凭证作废标记');
  const bkOwnVoid = await POST('/api/records/sync', {
    key: bkKey,
    operationId: 'test-daily-book-own-void-by-sub',
    upserts: [{ key: 'bk-sub-own', bookType: '支出', amount: 2, isVoided: true }],
  }, tokASub);
  assert.equal(bkOwnVoid.status, 200, '子账号作废自己录入的凭证不应被拦截');

  // 银行流水：由收/付申请确认产生的流水受管理员撤销管辖，子账号自建流水仍可自查作废
  const bankKey = `pageData_finance_bank-account_${A}`;
  const bankAdminVoid = await POST('/api/records/sync', {
    key: bankKey,
    operationId: 'test-bank-txn-void-by-admin',
    upserts: [{
      key: 'bank-revoke-guard', name: '权限测试账户', balance: 0,
      transactions: [
        { id: 'txn-1', type: 'in', amount: 1, sourceKey: 'receipt-confirm:recvreq-guard', voided: true },
        { id: 'txn-2', type: 'out', amount: 2, sourceKey: 'manual:own', voided: true },
      ],
    }],
  }, tokA);
  assert.equal(bankAdminVoid.status, 200, '主账号管理员可作废申请确认产生的银行流水');
  const bankUnvoid = await POST('/api/records/sync', {
    key: bankKey,
    operationId: 'test-bank-txn-unvoid-by-sub',
    upserts: [{
      key: 'bank-revoke-guard', name: '权限测试账户', balance: 0,
      transactions: [{ id: 'txn-1', type: 'in', amount: 1, sourceKey: 'receipt-confirm:recvreq-guard', voided: false }],
    }],
  }, tokASub);
  assert.equal(bankUnvoid.status, 403, '子账号不能解除申请确认产生流水的作废标记');
  const bankOwnAdd = await POST('/api/records/sync', {
    key: bankKey,
    operationId: 'test-bank-txn-own-add-by-sub',
    upserts: [{
      key: 'bank-sub-own', name: '子账号自建账户', balance: 0,
      transactions: [{ id: 'txn-9', type: 'out', amount: 3, sourceKey: 'manual:sub', voided: true }],
    }],
  }, tokASub);
  assert.equal(bankOwnAdd.status, 200, '子账号作废非申请确认产生的自建流水不应被拦截');

  // 键形一致性：入库主键与 deletes 口径不一致会绕过「删除即抹痕迹」的判定
  // 客户端申报删除时同时带 key 与 id，服务端必须两种键形都能回查到同一条作废行
  const altShapeKey = 'pay-guard-alt-shape';
  const altShapeId = 'pay-guard-alt-shape-legacy-id';
  const altAdminVoid = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-void-alt-shape',
    upserts: [{ key: altShapeKey, id: altShapeId, supplierName: '键形测试', amount: 1, voided: true }],
  }, tokA);
  assert.equal(altAdminVoid.status, 200, '主账号写入带双键形态的作废行应成功');
  const delByAltId = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-delete-voided-by-alt-id',
    upserts: [],
    deletes: [altShapeId],
  }, tokASub);
  assert.equal(delByAltId.status, 403, '子账号改用行内 id 申报删除同样不得抹掉作废痕迹');
  // 对照组：非作废行的双键删除申报属既有合法功能，不得被撤销守卫误伤
  const ownPlain = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-plain-row-by-sub',
    upserts: [{ key: 'pay-plain-sub', id: 'pay-plain-sub-alt', supplierName: '键形测试', amount: 5 }],
  }, tokASub);
  assert.equal(ownPlain.status, 200, '子账号写入未作废行应成功');
  const delPlainByAlt = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-delete-plain-by-alt-id',
    upserts: [],
    deletes: ['pay-plain-sub-alt'],
  }, tokASub);
  assert.equal(delPlainByAlt.status, 200, '子账号删除自己未作废的行不应被拦截');

  // 超长键（>191 字符）在库里被改写成 auto-<sha>，deletes 传的正是该 rec_key，
  // 基线若只按行内原始 key 建索引就会匹配不到而放行删除
  const longKey = `pay-long-${'L'.repeat(200)}`;
  const longRecKey = `auto-${createHash('sha256').update(longKey).digest('hex').slice(0, 40)}`;
  assert.notEqual(longRecKey, longKey, '超长键的入库主键必须已被改写，否则本用例无意义');
  const longVoid = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-void-long-key',
    upserts: [{ key: longKey, supplierName: '长键测试', amount: 1, voided: true }],
  }, tokA);
  assert.equal(longVoid.status, 200, '主账号写入超长键的作废行应成功');
  const delLongByRecKey = await POST('/api/records/sync', {
    key,
    operationId: 'test-supplier-payment-delete-long-by-rec-key',
    upserts: [],
    deletes: [longRecKey],
  }, tokASub);
  assert.equal(delLongByRecKey.status, 403, '子账号按入库 rec_key 删除超长键作废行必须被拦截');
});

test('6d. 撤销守卫同时管辖整表写入入口：子账号上传整份副本也抹不掉作废痕迹', async () => {
  const key = `daily_bookkeeping_${A}`;
  const voidedRow = {
    key: 'bk-ds-guard', bookType: '收入', amount: 1,
    isVoided: true, revokedSupplierPaymentKey: 'pay-revoke-admin-only',
  };
  const plainRow = { key: 'bk-ds-plain', bookType: '支出', amount: 2 };
  const adminVoid = await POST('/api/records/sync', {
    key,
    operationId: 'test-dataset-guard-void-by-admin',
    upserts: [voidedRow, plainRow],
  }, tokA);
  assert.equal(adminVoid.status, 200, '主账号写入撤销产生的作废凭证应成功');
  const putTable = (rows: any[], extra: Record<string, any> = {}, token?: string) => PUT('/api/sync/dataset', {
    key, json: JSON.stringify(rows), updatedAt: Date.now(), ...extra,
  }, token);

  // 越权一：force 整键替换时把作废标记解开
  const unvoid = await putTable(
    [{ ...voidedRow, isVoided: false }, plainRow],
    { force: true },
    tokASub,
  );
  assert.equal(unvoid.status, 403, '子账号不得经整表入口解除撤销产生的凭证作废标记');

  // 越权二：force 整键替换时直接隐去该行（缺行即删行）
  const dropped = await putTable([plainRow], { force: true }, tokASub);
  assert.equal(dropped.status, 403, 'force 整键替换隐去撤销凭证同样属抹除作废痕迹');

  // 越权三：非 force 但显式申报删除该行
  const declared = await putTable(
    [{ ...voidedRow, remark: '未改动形态' }, plainRow],
    { removedIds: ['bk-ds-guard'] },
    tokASub,
  );
  assert.equal(declared.status, 403, '显式申报删除撤销凭证必须被拦截');

  // 对照组一：子账号整表同步只改自己普通行的备注，不得被误伤
  const benign = await putTable(
    [{ ...voidedRow, remark: '陈旧副本原样带上' }, { ...plainRow, remark: '子账号补备注' }],
    {},
    tokASub,
  );
  assert.equal(benign.status, 200, `子账号未改动作废形态的整表同步不应被拦截：${JSON.stringify(benign.json)}`);

  // 对照组二：非 force 的陈旧副本缺行由并集合并保留，不等同于删除
  const stale = await putTable([plainRow], {}, tokASub);
  assert.equal(stale.status, 200, '非 force 的陈旧副本缺行不应被误判为删除作废行');

  // 服务端形态必须未被上述越权请求改动
  const snap = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=500`, tokA);
  const saved = (snap.json?.data?.list || []).find((r: any) => r.key === 'bk-ds-guard');
  assert.equal(saved?.isVoided, true, '被拒的整表写入不得改动服务端凭证形态');
  assert.equal(saved?.revokedSupplierPaymentKey, 'pay-revoke-admin-only', '被拒的整表写入不得改动撤销溯源字段');

  // 管理员走同一入口仍可收口（守卫只限非主账号）
  const adminUnvoid = await putTable([{ ...voidedRow, isVoided: false }, plainRow], { force: true }, tokA);
  assert.equal(adminUnvoid.status, 200, '主账号管理员可经整表入口改动作废形态');
});

test('7. 非聊天参与者不能读历史/标记已读（403），分流池不可全站枚举', async () => {
  const convAB = makeConvId(A, B);
  const readC = await GET(`/api/chat/messages/${encodeURIComponent(convAB)}`, tokC);
  assert.equal(readC.status, 403, 'C 读 A-B 会话必须 403');
  const markC = await PUT(`/api/chat/messages/${encodeURIComponent(convAB)}/read`, {}, tokC);
  assert.equal(markC.status, 403, 'C 标记 A-B 已读必须 403');
  // 参与者可读
  const readA = await GET(`/api/chat/messages/${encodeURIComponent(convAB)}`, tokA);
  assert.equal(readA.status, 200, '参与方 A 应可读');
  // 分流池：A 建池后，C 不得看到 A 的池
  await POST('/api/chat/dispatch-pool', { members: [A] }, tokA);
  const poolsC = await GET('/api/chat/dispatch-pools', tokC);
  assert.equal(poolsC.status, 200);
  const owners = (poolsC.json || []).map((p: any) => p.owner);
  assert.ok(!owners.includes(A), 'C 不得枚举到 A 的分流池');
});

test('8. 遗留 MySQL 业务接口已下线（410）+ 他人私有客户键不可读（403）', async () => {
  const cust = await GET('/api/customers', tokA);
  assert.equal(cust.status, 410, '/api/customers 应 410 下线');
  const sup = await GET('/api/suppliers', tokA);
  assert.equal(sup.status, 410, '/api/suppliers 应 410 下线');
  const recv = await GET('/api/finance/receivable', tokA);
  assert.equal(recv.status, 410, '/api/finance/receivable 应 410 下线');
  // 严格私有键：A 不得读 B 的 customers_
  const crossKey = await GET(`/api/sync/dataset?key=customers_${B}`, tokA);
  assert.equal(crossKey.status, 403, 'A 读 B 的 customers_ 必须 403');
});

test('8b. 营业执照仅本租户可访问，子账号新增不会抹掉主账号记录', async () => {
  const key = `business_license_${A}`;
  const mainRow = { key: 'bl-main-1', companyName: '主账号公司', taxpayerCode: 'MAIN001' };
  const subRow = { key: 'bl-sub-1', companyName: '子账号公司', taxpayerCode: 'SUB001' };

  const first = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([mainRow]),
    updatedAt: Date.now(),
  }, tokA);
  assert.equal(first.status, 200, `主账号首次保存营业执照应成功：${JSON.stringify(first.json)}`);

  // 子账号写入归属主账号的同一键；即使只携带自己新增的行，主账号记录也必须由服务端并集保留。
  const subWrite = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([subRow]),
    updatedAt: Date.now() + 1,
    baseTs: first.json?.newTs,
  }, tokASub);
  assert.equal(subWrite.status, 200, `子账号保存营业执照应成功：${JSON.stringify(subWrite.json)}`);

  const ownRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  assert.equal(ownRead.status, 200, '主账号应能读取本租户营业执照');
  const savedRows = JSON.parse(ownRead.json?.json || '[]');
  assert.equal(savedRows.length, 2, '子账号新增后，服务端应同时保留主账号和子账号的营业执照');
  assert.ok(savedRows.some((row: any) => row.key === mainRow.key));
  assert.ok(savedRows.some((row: any) => row.key === subRow.key));

  // 兼容旧客户端：如果仍按子账号自己的后缀写入，服务端必须重定向到主账号桶。
  const wrongBucketRow = { key: 'bl-legacy-1', companyName: '旧页面写入公司', taxpayerCode: 'OLD001' };
  const redirected = await PUT(`/api/sync/dataset`, {
    key: `business_license_${A_SUB}`,
    json: JSON.stringify([wrongBucketRow]),
    updatedAt: Date.now() + 2,
  }, tokASub);
  assert.equal(redirected.status, 200, `错桶写入应被服务端兼容：${JSON.stringify(redirected.json)}`);
  assert.equal(redirected.json?.redirected, key, '子账号错桶应重定向到主账号营业执照键');

  const afterRedirect = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  const redirectedRows = JSON.parse(afterRedirect.json?.json || '[]');
  assert.ok(redirectedRows.some((row: any) => row.key === wrongBucketRow.key), '旧页面写入的数据应自动并入主账号');

  const crossRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokB);
  assert.equal(crossRead.status, 403, '其他租户不得读取营业执照');
  const crossWrite = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([{ key: 'bl-evil', companyName: '越权公司' }]),
    force: true,
    updatedAt: Date.now() + 2,
  }, tokB);
  assert.equal(crossWrite.status, 403, '其他租户不得修改营业执照');
});

test('8c. 店铺列表旧快照不能覆盖新版本，显式删除仍会生效', async () => {
  const key = `shop_info_${A}`;
  const first = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([
      { key: 'shop-1', shopName: '新名称', updatedAt: 2000 },
      { key: 'shop-2', shopName: '待删除店铺', updatedAt: 2000 },
    ]),
    updatedAt: Date.now(),
  }, tokA);
  assert.equal(first.status, 200);

  const stale = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([{ key: 'shop-1', shopName: '旧名称', updatedAt: 1000 }]),
    updatedAt: Date.now() + 1,
    baseTs: first.json?.newTs,
  }, tokA);
  assert.equal(stale.status, 200);

  const afterStale = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  const rows = JSON.parse(afterStale.json?.json || '[]');
  assert.equal(rows.find((row: any) => row.key === 'shop-1')?.shopName, '新名称');
  assert.ok(rows.some((row: any) => row.key === 'shop-2'), '旧快照不能删除另一台电脑新增的店铺');

  const removed = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify(rows),
    updatedAt: Date.now() + 2,
    baseTs: stale.json?.newTs,
    removedIds: ['shop-2'],
  }, tokA);
  assert.equal(removed.status, 200);
  const afterDelete = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  const kept = JSON.parse(afterDelete.json?.json || '[]');
  assert.ok(kept.some((row: any) => row.key === 'shop-1'));
  assert.ok(!kept.some((row: any) => row.key === 'shop-2'));
});

// 子账号「所属分组」回滚回归护栏：accounts_<主账号> 是永不缩水键且不在行版本守卫名单里，
// 服务端原本对同 key 行一律「incoming 整行覆盖」。而登录写 lastLogin、账号页挂载自愈
// 等多条通道都会整键上传本端快照，刚登录（本轮拉取还没发生）的子账号设备手里的陈旧分组
// 于是把主账号刚改好的分组盖回去，表现为「改到人事组，过段时间又回到运营组」。
test('8c2. 陈旧账号列表快照不能回滚刚改好的所属分组', async () => {
  const key = `accounts_${A}`;
  const T = 1700000000000;
  const edited = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([
      { key: 'acc-main', username: A, accountType: '主账号', group: '' },
      { key: 'acc-sub', username: A_SUB, accountType: '子账号', group: '人事部', groupPermissions: ['factory/dashboard'], _groupTs: T },
    ]),
    updatedAt: Date.now(),
  }, tokA);
  assert.equal(edited.status, 200, `保存账号列表应成功：${JSON.stringify(edited.json)}`);

  // 另一台浏览器刚登录，只更新了最近登录时间，却把整份陈旧名单推上来
  const stale = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([
      { key: 'acc-main', username: A, accountType: '主账号', group: '' },
      { key: 'acc-sub', username: A_SUB, accountType: '子账号', group: '运营', groupPermissions: [], lastLogin: '2026-12-16' },
    ]),
    updatedAt: Date.now() + 1,
    baseTs: edited.json?.newTs,
  }, tokA);
  assert.equal(stale.status, 200);

  const afterStale = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  const rows = JSON.parse(afterStale.json?.json || '[]');
  const subRow = rows.find((row: any) => row.key === 'acc-sub');
  assert.equal(subRow?.group, '人事部', '陈旧副本不能把刚改好的分组盖回旧组');
  assert.deepEqual(subRow?.groupPermissions, ['factory/dashboard'], '分组权限快照一并回保');
  assert.equal(subRow?._groupTs, T, '版本戳保留服务端较新的一份');
  assert.equal(subRow?.lastLogin, '2026-12-16', '非分组字段仍以 incoming 为准，最近登录照常跨端同步');

  // 带更新戳的合法再次编辑必须生效，保护不能把分组永久锁死
  const reedit = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([
      { key: 'acc-main', username: A, accountType: '主账号', group: '' },
      { key: 'acc-sub', username: A_SUB, accountType: '子账号', group: '运营', groupPermissions: [], _groupTs: T + 600000 },
    ]),
    updatedAt: Date.now() + 2,
    baseTs: stale.json?.newTs,
  }, tokA);
  assert.equal(reedit.status, 200);
  const finalRows = JSON.parse((await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA)).json?.json || '[]');
  assert.equal(finalRows.find((row: any) => row.key === 'acc-sub')?.group, '运营', '带更新版本戳的合法编辑不得被拦住');
});

test('8d. 月末盘点旧快照不能覆盖新增，显式删除不会复活', async () => {
  const key = `month_end_check_${A}`;
  const first = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([
      { key: 'check-1', currentBalance: 200, updatedAtTs: 2000 },
      { key: 'check-2', currentBalance: 300, updatedAtTs: 2000 },
    ]),
    updatedAt: Date.now(),
  }, tokA);
  assert.equal(first.status, 200);

  const stale = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify([{ key: 'check-1', currentBalance: 100, updatedAtTs: 1000 }]),
    updatedAt: Date.now() + 1,
    baseTs: first.json?.newTs,
  }, tokA);
  assert.equal(stale.status, 200);

  const afterStale = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  const rows = JSON.parse(afterStale.json?.json || '[]');
  assert.equal(rows.find((row: any) => row.key === 'check-1')?.currentBalance, 200);
  assert.ok(rows.some((row: any) => row.key === 'check-2'), '旧快照不能删除新增的盘点记录');

  const removed = await PUT('/api/sync/dataset', {
    key,
    json: JSON.stringify(rows),
    updatedAt: Date.now() + 2,
    baseTs: stale.json?.newTs,
    removedIds: ['check-2'],
  }, tokA);
  assert.equal(removed.status, 200);
  const afterDelete = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  const kept = JSON.parse(afterDelete.json?.json || '[]');
  assert.ok(!kept.some((row: any) => row.key === 'check-2'), '显式删除后盘点记录不得复活');
});

test('8e. 店铺管理其余记录表不会被旧快照缩水', async () => {
  for (const prefix of [
    'shop_profit_', 'month_end_ship_', 'month_end_return_',
    'withdrawal_record_', 'recharge_record_', 'invoice_record_',
  ]) {
    const key = `${prefix}${A}`;
    const first = await PUT('/api/sync/dataset', {
      key,
      json: JSON.stringify([
        { key: 'row-1', value: 'new', updatedAtTs: 2000 },
        { key: 'row-2', value: 'keep' },
      ]),
      updatedAt: Date.now(),
    }, tokA);
    assert.equal(first.status, 200, `${prefix} 首次写入失败`);

    const stale = await PUT('/api/sync/dataset', {
      key,
      json: JSON.stringify([{ key: 'row-1', value: 'old', updatedAtTs: 1000 }]),
      updatedAt: Date.now() + 1,
      baseTs: first.json?.newTs,
    }, tokA);
    assert.equal(stale.status, 200, `${prefix} 旧快照写入失败`);

    const readBack = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
    const rows = JSON.parse(readBack.json?.json || '[]');
    assert.ok(rows.some((row: any) => row.key === 'row-2'), `${prefix} 新增记录被旧快照删除`);
  }
});

test('8f. 商品回收站、总账和通用页面数据默认永不缩水，显式删除才生效', async () => {
  for (const prefix of [
    'basic_data_product_recycle_bin_',
    'general_ledger_entries_',
    'pageData_finance_other-test_',
  ]) {
    const key = `${prefix}${A}`;
    const first = await PUT('/api/sync/dataset', {
      key,
      json: JSON.stringify([
        { key: 'row-1', value: 'keep' },
        { key: 'row-2', value: 'also-keep' },
      ]),
      updatedAt: Date.now(),
    }, tokA);
    assert.equal(first.status, 200, `${prefix} 首次写入失败`);

    const stale = await PUT('/api/sync/dataset', {
      key,
      json: JSON.stringify([{ key: 'row-1', value: 'stale' }]),
      updatedAt: Date.now() + 1,
      baseTs: first.json?.newTs,
    }, tokA);
    assert.equal(stale.status, 200);
    const beforeDelete = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
    const kept = JSON.parse(beforeDelete.json?.json || '[]');
    assert.ok(kept.some((row: any) => row.key === 'row-2'), `${prefix} 未显式删除的行不得因缩水消失`);

    const removed = await PUT('/api/sync/dataset', {
      key,
      json: JSON.stringify(kept),
      updatedAt: Date.now() + 2,
      baseTs: stale.json?.newTs,
      removedIds: ['row-2'],
    }, tokA);
    assert.equal(removed.status, 200);
    const afterDelete = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
    const finalRows = JSON.parse(afterDelete.json?.json || '[]');
    assert.ok(!finalRows.some((row: any) => row.key === 'row-2'), `${prefix} 显式删除后不得复活`);
  }
});

test('8g. 外部品牌申请链接按公司编号读取真实品牌方自有品牌', async () => {
  await store.forceUpsertDataset(`brandauth_pub_${A}`, JSON.stringify([{
    key: 'pub',
    companyName: 'A公司',
    recv: { accountName: 'A公司', bankName: '测试银行', branchName: '', bankAccountNo: '62220001', note: '' },
    brands: [],
  }]), A, Date.now());
  await store.forceUpsertDataset(`brandauth_own_${A}`, JSON.stringify([
    { key: 'brand-1', brandName: '品牌一', trademarkNo: 'TM-1', category: '鞋类' },
    { key: 'brand-2', brandName: '品牌二', trademarkNo: 'TM-2', category: '服装' },
  ]), A, Date.now());
  const r = await GET(`/api/brand/public/${encodeURIComponent(NO_A)}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.data.brandOwner, A);
  assert.equal(r.json.data.companyName, 'A公司');
  assert.deepEqual(r.json.data.brands.map((brand: any) => brand.brandName), ['品牌一', '品牌二']);
});

test('8h. 外部品牌申请通过公开受控接口落库到品牌方，并同步保证金收款单与代理商进度', async () => {
  const requestId = 'brand-apply-security-1';
  const payload = {
    requestId,
    application: {
      companyName: '外部申请方',
      taxpayerCode: '91330000TEST00001',
      legalPerson: '测试法人',
      address: '浙江省测试市测试路1号',
      phone: '13800000000',
      platform: '淘宝',
      deposit: '1000',
      brandName: '品牌一',
      shopName: '测试店铺',
    },
  };
  const submitted = await POST(`/api/brand/public/${encodeURIComponent(NO_A)}/apply`, payload, tokC);
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  assert.equal(submitted.json.data.app.companyName, '外部申请方');
  assert.equal(submitted.json.data.app.agentUsername, C);
  assert.match(submitted.json.data.app.appNo, /^BA-\d{8}-\d{3}$/);
  assert.ok(submitted.json.data.receiptKey);

  const apps = JSON.parse((await store.getDataset(`brandauth_apps_${A}`))?.dataset_json || '[]');
  const saved = apps.find((row: any) => row.key === submitted.json.data.app.key);
  assert.ok(saved, '品牌方申请键必须由服务端落库');
  assert.equal(saved.depositReceiptKey, submitted.json.data.receiptKey);

  const receipts = JSON.parse((await store.getDataset(`payment_requests_${A}`))?.dataset_json || '[]');
  assert.equal(receipts.filter((row: any) => row.brandAppKey === saved.key).length, 1);
  const mirrors = JSON.parse((await store.getDataset(`brandauth_appmir_${C}`))?.dataset_json || '[]');
  assert.equal(mirrors.filter((row: any) => row.appKey === saved.key).length, 1);

  const retry = await POST(`/api/brand/public/${encodeURIComponent(NO_A)}/apply`, payload, tokC);
  assert.equal(retry.status, 200);
  assert.equal(retry.json.data.app.key, saved.key, '同一请求重试必须幂等');
  const appsAfterRetry = JSON.parse((await store.getDataset(`brandauth_apps_${A}`))?.dataset_json || '[]');
  assert.equal(appsAfterRetry.filter((row: any) => row.key === saved.key).length, 1);

  const anonymousDirectWrite = await putDataset(`brandauth_apps_${A}`, [saved]);
  assert.ok([401, 403].includes(anonymousDirectWrite.status), '匿名访客仍不得直接写品牌方私有数据键');
});

test('9. /enterprise/verify 不能操作其他公司账号（403）', async () => {
  const r = await POST('/api/enterprise/verify', {
    username: B, companyName: 'B公司', creditCode: '91310000MA1FL0000X',
    legalPerson: '张三', idCard: '310101199001011234',
  }, tokA);
  assert.equal(r.status, 403, 'A 为 B 提交企业认证必须 403');
});

// ============ P1：图片 / 打印 / XSS ============

let uploadedImageId = '';
test('10. 匿名不能访问私有图片（401），他租户不可读（403/404），本人可读（200）', async () => {
  const up = await POST('/api/images', { dataUrl: PNG_1x1, name: 'priv', public: false }, tokA);
  assert.equal(up.status, 200, `A 上传图片应成功：${JSON.stringify(up.json)}`);
  uploadedImageId = up.json.data.id;
  const anon = await GET(`/api/images/${uploadedImageId}/content`);
  assert.equal(anon.status, 401, '匿名访问私有图必须 401');
  const other = await GET(`/api/images/${uploadedImageId}/content`, tokB);
  assert.ok(other.status === 403 || other.status === 404, `他租户访问私有图应 403/404，实际 ${other.status}`);
  const owner = await GET(`/api/images/${uploadedImageId}/content`, tokA);
  assert.equal(owner.status, 200, '本人应可读取私有图');
  assert.match(owner.headers.get('cache-control') || '', /private/i, '私有图响应须 Cache-Control: private');
});

test('11. /print/render 未登录返回 401', async () => {
  const r = await POST('/api/print/render', { html: '<b>x</b>' });
  assert.equal(r.status, 401, '匿名 print/render 必须 401');
});

test('12. 用户 A 不能向用户 B 的打印客户端投递任务（403）', async () => {
  const r = await POST('/api/print/job', { username: B, type: 'url', content: 'http://127.0.0.1/api/print/render/x' }, tokA);
  assert.equal(r.status, 403, '跨租户投递打印任务必须 403');
});

test('12a. 打印客户端业务通知必须鉴权且不能跨租户投递', async () => {
  const payload = { title: '充值审批', body: '测试充值申请' };
  const anonymous = await POST('/api/print/notify', { ...payload, username: A });
  assert.equal(anonymous.status, 401);
  const otherTenant = await POST('/api/print/notify', { ...payload, username: B }, tokA);
  assert.equal(otherTenant.status, 403);
  const self = await POST('/api/print/notify', { ...payload, username: A }, tokA);
  assert.equal(self.status, 200, JSON.stringify(self.json));
  assert.equal(self.json?.data?.sent, 0);
});

test('13. 打印 URL 拒绝 file:/javascript:/私网/未授权域名（400）', async () => {
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'http://10.0.0.1/api/print/render/x', 'http://169.254.169.254/latest/meta-data/', 'https://evil.example.com/api/print/render/x']) {
    const r = await POST('/api/print/job', { type: 'url', content: bad }, tokA);
    assert.equal(r.status, 400, `非法打印 URL 应 400：${bad}（实际 ${r.status}）`);
  }
});

test('17. XSS：打印渲染响应带 CSP script-src none + nosniff（脚本不被执行）', async () => {
  const r = await POST('/api/print/render', { html: '<script>alert(1)</script><b>标题</b>' }, tokA);
  assert.equal(r.status, 200);
  const url = new URL(r.json.data.url);
  const got = await call('GET', `${url.pathname}${url.search}`);
  assert.equal(got.status, 200, '合法签名 URL 应取回渲染内容');
  const csp = got.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src 'none'/, 'CSP 必须含 script-src \'none\'');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff', '须带 nosniff');
});

// ============ P0：合作握手 / 邀约 ============

test('14. 仅 pending 合作申请不能授权跨租户写；approved 后可写', async () => {
  // 用发票记录键：采购账单键（purchaser_bills_）已迁 /api/bizdata/purchases 记录级真表，
  // 旧整键写入一律返回 ignored，不再能用来验证跨租户写握手门禁。
  const key = `invoice_record_${B}`;
  // 种子：A(采购)-B(供应) 的 pending 申请
  await upsertCoopApp('appkey-ab-1', A, B, 'pending', JSON.stringify({
    type: 'cooperation', status: 'pending', purchaserUsername: A, supplierUsername: B, purchaserNo: NO_A, targetSupplierNo: NO_B,
  }), Date.now());
  const denied = await putDataset(key, [{ id: 'bill1', amount: 1 }], tokA);
  assert.equal(denied.status, 403, 'pending 状态下跨租户写必须 403');
  // 对方确认 approved 后，同键可写
  await upsertCoopApp('appkey-ab-1', A, B, 'approved', JSON.stringify({
    type: 'cooperation', status: 'approved', purchaserUsername: A, supplierUsername: B, purchaserNo: NO_A, targetSupplierNo: NO_B,
  }), Date.now());
  const allowed = await putDataset(key, [{ id: 'bill1', amount: 1 }], tokA);
  assert.equal(allowed.status, 200, 'approved 后合法跨租户写应成功');
  assert.equal(allowed.json.saved, true);
});

test('15. 伪造邀约：不能为他人公司编号签发 invite-token（403）', async () => {
  const r = await POST('/api/cooperation/invite-token', { payload: { no: NO_B } }, tokA);
  assert.equal(r.status, 403, 'A 不得为 B 的公司编号签发邀约');
  // 为本人公司编号签发应成功
  const ok = await POST('/api/cooperation/invite-token', { payload: { no: NO_A } }, tokA);
  assert.equal(ok.status, 200, '为本人公司编号签发应成功');
  assert.ok(ok.json.data.token, '应返回带签 token');
});

test('15a. 公开公司查找只返回最小展示字段，不泄露账号和联系人', async () => {
  const found = await GET(`/api/cooperation/public-company?no=${encodeURIComponent(NO_A)}`);
  assert.equal(found.status, 200);
  assert.equal(found.json.data.companyNo, NO_A);
  assert.equal(found.json.data.companyName, 'A公司');
  assert.equal(Object.prototype.hasOwnProperty.call(found.json.data, 'username'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(found.json.data, 'contactPerson'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(found.json.data, 'phone'), false);
});

test('15b. 公司主体冲突报告仅开发者可读', async () => {
  const denied = await GET('/api/cooperation/organization-conflicts', tokA);
  assert.equal(denied.status, 403);
  const report = await GET('/api/cooperation/organization-conflicts', tokDev);
  assert.equal(report.status, 200);
  assert.ok(Array.isArray(report.json.data.duplicateTaxIds));
  assert.ok(Array.isArray(report.json.data.duplicateCompanyNames));
});

// ============ P2：令牌吊销 ============

test('16. 禁用账号 / 改密后旧 JWT 失效（401）', async () => {
  // 禁用 D
  const tokD = await login(D);
  assert.equal((await GET('/api/auth/me', tokD)).status, 200, '禁用前 D 令牌可用');
  const dis = await PUT(`/api/sync/users/${D}`, { status: 'disabled' }, tokDev);
  assert.equal(dis.status, 200, 'dev 停用 D 应成功');
  assert.equal((await GET('/api/auth/me', tokD)).status, 401, '禁用后旧令牌必须 401');
  const relog = await POST('/api/auth/login', { username: D, password: PW });
  assert.equal(relog.status, 403, '被禁用账号不得再登录');

  // 改密 E
  const tokE = await login(E);
  assert.equal((await GET('/api/auth/me', tokE)).status, 200, '改密前 E 令牌可用');
  const chg = await PUT(`/api/sync/users/${E}`, { password: 'BrandNewPass1' }, tokDev);
  assert.equal(chg.status, 200, 'dev 改 E 密码应成功');
  assert.equal((await GET('/api/auth/me', tokE)).status, 401, '改密后旧令牌必须 401');
  assert.equal((await POST('/api/auth/login', { username: E, password: PW })).status, 401, '旧密码不得再登录');
  assert.equal((await POST('/api/auth/login', { username: E, password: 'BrandNewPass1' })).status, 200, '新密码应可登录');
});

test('16b. 仅存在于数据集的停用账号不能通过密码登录（403）', async () => {
  const r = await POST('/api/auth/login', { username: DISABLED_DATASET_ONLY, password: PW });
  assert.equal(r.status, 403, '数据集 accountStatus=disabled 必须阻止密码登录');
  const mixed = await POST('/api/auth/login', { username: DISABLED_MIXED, password: PW });
  assert.equal(mixed.status, 403, '账号表 active 但数据集 disabled 时也必须拒绝登录');
});

// ============ 合法流程回归 ============

test('18. 合法登录/本人数据写/打印渲染/聊天收发 仍可用', async () => {
  // 登录 + me
  const me = await GET('/api/auth/me', tokA);
  assert.equal(me.status, 200);
  assert.equal(me.json.data.username, A);
  // 本人私有键可写
  const own = await putDataset(`customers_${A}`, [{ id: 'c1', name: '客户1' }], tokA);
  assert.equal(own.status, 200, 'A 写本人 customers_ 应成功');
  assert.equal(own.json.saved, true);
  // 打印渲染 + 取回
  const rr = await POST('/api/print/render', { html: '<b>单据</b>' }, tokA);
  assert.equal(rr.status, 200);
  const u = new URL(rr.json.data.url);
  assert.equal((await call('GET', `${u.pathname}${u.search}`)).status, 200);
  // 打印任务：合法 URL 通过鉴权/租户/白名单校验，仅因无在线客户端返回 503
  const job = await POST('/api/print/job', { type: 'url', content: rr.json.data.url }, tokA);
  assert.equal(job.status, 503, '无在线打印客户端时应 503（说明已通过前置校验）');
  // 聊天：A 发给 B，A 可读会话
  const convAB = makeConvId(A, B);
  const send = await POST('/api/chat/messages', { to: B, content: '在吗' }, tokA);
  assert.equal(send.status, 200, 'A 给 B 发消息应成功');
  assert.equal((await GET(`/api/chat/messages/${encodeURIComponent(convAB)}`, tokA)).status, 200);
  // 图片清理（同时验证 DELETE 本人图片可用）
  if (uploadedImageId) {
    const del = await DEL(`/api/images/${uploadedImageId}`, tokA);
    assert.equal(del.status, 200, '本人删除图片应成功');
  }
});

test('19. /api/ready 执行真实数据库探针', async () => {
  const r = await GET('/api/ready');
  assert.equal(r.status, 200, `数据库可用时 readiness 应为 200：${JSON.stringify(r.json)}`);
  assert.equal(r.json.status, 'ready');
  assert.equal(r.json.db, process.env.DB_DRIVER || 'sqlite');
  assert.equal(typeof r.json.writeBehindPending, 'number');
});

test('20. 仓库导入数据源使用记录级接口并可迁移旧 JSON', async () => {
  await store.forceUpsertDataset(
    `ws_orderLabel_${A}`,
    JSON.stringify([
      { key: 'ol-legacy', orderNo: 'LEGACY-1', label: '旧数据', styleNo: 'S1', quantity: 3, material: 'PU', createdAt: '2026-01-01', creator: A },
    ]),
    A,
    Date.now() - 1000,
  );

  const anonymous = await GET('/api/warehouse/order-labels');
  assert.equal(anonymous.status, 401, '未登录不能读取仓库导入数据源');

  const migrated = await GET('/api/warehouse/order-labels', tokA);
  assert.equal(migrated.status, 200);
  assert.equal(migrated.json.data.list.some((row: any) => row.key === 'ol-legacy'), true, '旧 JSON 应迁移到记录级真表');

  const batch = await POST('/api/warehouse/order-labels/batch', {
    upserts: [
      { key: 'ol-new', orderNo: 'NEW-1', label: '新数据', styleNo: 'S2', quantity: 5, material: 'EVA', createdAt: '2026-01-02', creator: A },
    ],
    deletes: ['ol-legacy'],
  }, tokA);
  assert.equal(batch.status, 200);

  const after = await GET('/api/warehouse/order-labels', tokA);
  assert.equal(after.json.data.list.some((row: any) => row.key === 'ol-new'), true);
  assert.equal(after.json.data.list.some((row: any) => row.key === 'ol-legacy'), false);
});

test('21. 商品清单迁移到记录级表，增量写入幂等且旧整键写被冻结', async () => {
  const key = `pageData_basic-data_product-list_${A}`;
  await store.forceUpsertDataset(
    key,
    JSON.stringify([
      { key: 'prod-a', productCode: 'P-A', shortName: '商品A', actualStock: 1 },
      { key: 'prod-b', productCode: 'P-B', shortName: '商品B', actualStock: 2 },
    ]),
    A,
    Date.now(),
  );

  const seeded = await GET('/api/bizdata/products/snapshot', tokA);
  assert.equal(seeded.status, 200);
  assert.match(seeded.headers.get('cache-control') || '', /no-store/i, '记录快照必须禁止304缓存');
  assert.deepEqual(seeded.json.data.list.map((row: any) => row.key), ['prod-a', 'prod-b']);

  const batchBody = {
    owner: A,
    updatedAt: Date.now() + 10,
    upserts: [
      { key: 'prod-a', productCode: 'P-A', shortName: '商品A-修改', actualStock: 3 },
      { key: 'prod-c', productCode: 'P-C', shortName: '商品C', actualStock: 4 },
    ],
    deletes: ['prod-b'],
    positions: { 'prod-a': 0, 'prod-c': 1 },
    order: ['prod-a', 'prod-c'],
  };
  const first = await POST('/api/bizdata/products/batch', batchBody, tokA);
  const retry = await POST('/api/bizdata/products/batch', batchBody, tokA);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  const syncAlias = await POST('/api/bizdata/products/sync', {
    owner: A,
    updatedAt: Date.now() + 11,
    upserts: [],
  }, tokA);
  assert.equal(syncAlias.status, 200, '/sync 必须与 /batch 具有相同记录级写入语义');

  const after = await GET('/api/bizdata/products/snapshot', tokA);
  assert.deepEqual(after.json.data.list.map((row: any) => row.key), ['prod-a', 'prod-c']);
  assert.equal(after.json.data.list.find((row: any) => row.key === 'prod-a')?.shortName, '商品A-修改');

  const deltaWrite = await POST('/api/bizdata/products/batch', {
    owner: A,
    updatedAt: Date.now() + 20,
    upserts: [{ key: 'prod-d', productCode: 'P-D', shortName: '商品D', actualStock: 5 }],
    deletes: ['prod-c'],
    positions: { 'prod-d': 1 },
    order: ['prod-a', 'prod-d'],
  }, tokA);
  assert.equal(deltaWrite.status, 200);
  const delta = await GET(
    `/api/bizdata/products/snapshot?since=${encodeURIComponent(String(after.json.data.updatedAt))}`,
    tokA,
  );
  assert.equal(delta.status, 200);
  assert.equal(delta.json.data.list.some((row: any) => row.key === 'prod-d'), true);
  assert.equal(delta.json.data.deletes.includes('prod-c'), true);
  assert.ok(delta.json.data.updatedAt > after.json.data.updatedAt);

  const beforeConcurrent = delta.json.data.updatedAt;
  await Promise.all(Array.from({ length: 6 }, (_, i) => POST('/api/bizdata/products/batch', {
    owner: A,
    updatedAt: Date.now(),
    upserts: [{ key: `prod-concurrent-${i}`, productCode: `P-C-${i}`, shortName: `并发商品${i}` }],
  }, tokA)));
  const concurrentDelta = await GET(
    `/api/bizdata/products/snapshot?since=${encodeURIComponent(String(beforeConcurrent))}`,
    tokA,
  );
  assert.equal(
    concurrentDelta.json.data.list.filter((row: any) => String(row.key).startsWith('prod-concurrent-')).length,
    6,
    '并发写入的同一毫秒请求也必须全部出现在增量游标中',
  );

  const oldWrite = await putDataset(key, [{ key: 'stale', productCode: 'STALE' }], tokA);
  assert.equal(oldWrite.status, 200);
  assert.equal(oldWrite.json.ignored, 'migrated-to-authoritative-api');
  const still = await GET('/api/bizdata/products/snapshot', tokA);
  assert.equal(still.json.data.list.some((row: any) => row.key === 'stale'), false);
  const oldRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  assert.equal(oldRead.status, 200);
  const oldRows = JSON.parse(oldRead.json.json || '[]');
  assert.equal(oldRows.some((row: any) => row.key === 'prod-b'), false);
  assert.equal(oldRows.some((row: any) => row.key === 'prod-c'), false);
  assert.equal(oldRows.some((row: any) => row.key === 'prod-d'), true);
  assert.equal(oldRows.find((row: any) => row.key === 'prod-a')?.shortName, '商品A-修改');

  const beforeClear = await GET('/api/bizdata/products/snapshot', tokA);
  const allKeys = beforeClear.json.data.list.map((row: any) => String(row.key));
  const blockedClear = await POST('/api/bizdata/products/batch', {
    owner: A,
    updatedAt: Date.now() + 100,
    deletes: allKeys,
  }, tokA);
  assert.equal(blockedClear.status, 409, '未明确确认的整表清空必须由服务端拒绝');
  const afterBlocked = await GET('/api/bizdata/products/snapshot', tokA);
  assert.deepEqual(
    afterBlocked.json.data.list.map((row: any) => row.key).sort(),
    allKeys.sort(),
    '被拒绝的空表提交不得删除任何商品',
  );

  const confirmedClear = await POST('/api/bizdata/products/batch', {
    owner: A,
    updatedAt: Date.now() + 200,
    deletes: allKeys,
    allowBulkDelete: true,
  }, tokA);
  assert.equal(confirmedClear.status, 200);
  const afterConfirmed = await GET('/api/bizdata/products/snapshot', tokA);
  assert.equal(afterConfirmed.json.data.list.length, 0, '页面明确删除最后一条后仍应允许正常清空');
});

test('老板看板客户欠款与客户基础信息同源，并返回分区可用状态', async () => {
  const customerCredit = await GET('/api/analytics/summary?scope=customer-credit', tokA);
  assert.equal(customerCredit.status, 200, JSON.stringify(customerCredit.json));
  const boss = await GET('/api/analytics/summary?scope=boss', tokA);
  assert.equal(boss.status, 200, JSON.stringify(boss.json));
  assert.equal(
    boss.json.data.arTotal,
    customerCredit.json.data.totals.dueAmount,
    '老板看板客户欠款必须与客户基础信息应收欠款总额一致',
  );
  assert.equal(typeof boss.json.data.arAvailable, 'boolean');
  assert.equal(typeof boss.json.data.apAvailable, 'boolean');
  assert.equal(typeof boss.json.data.sourcesAvailable, 'boolean');
  assert.ok(Array.isArray(boss.json.data.warnings));
});

test('21a. MySQL 记录级分页不使用 LIMIT/OFFSET 占位符', () => {
  assert.equal(mysqlPageClause(20000, 0), 'LIMIT 20000 OFFSET 0');
  assert.equal(mysqlPageClause('25', '-3'), 'LIMIT 25 OFFSET 0');
  assert.equal(mysqlPageClause(Number.NaN, Number.POSITIVE_INFINITY), 'LIMIT 20000 OFFSET 0');
});

test('22. 订单/账单跨租户记录写要求合作关系和来源凭证', async () => {
  // 必须用页面真实键 pageData_sales_order-manage_（订单管理页的 dataStorageKey）：
  // 曾经这里写成 pageData_sales-order-manage_，记录级通道落进旁桶，推送方提示成功而供应商页面永远看不到。
  const orderKey = `pageData_sales_order-manage_${B}`;
  const order = {
    key: 'order-from-a',
    id: 'order-from-a',
    orderNo: 'SO-A-1',
    purchaserUsername: A,
    pushRef: `order-from-a@${A}`,
    totalAmount: 100,
  };
  const ownPush = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now(),
    upserts: [order],
    positions: { [order.key]: 0 },
    order: [order.key],
  }, tokA);
  assert.equal(ownPush.status, 200, '已合作采购商应能向供应商桶推送带来源凭证的订单');

  const blockedOrderDelete = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now() + 10,
    deletes: [order.key],
    allowBulkDelete: true,
  }, tokB);
  assert.equal(blockedOrderDelete.status, 200);
  assert.equal(blockedOrderDelete.json.data.deleted, 0, '普通订单不能通过记录删除接口删除');
  assert.ok(
    blockedOrderDelete.json.data.rejected.some((r: any) => r.key === order.key),
    '普通订单删除必须被服务端拒绝并返回原因',
  );

  const splitChild = {
    key: 'so-split-guard-1',
    id: `${order.id}-1`,
    splitFromId: order.id,
    splitSeq: 1,
    purchaserUsername: A,
    pushRef: `${order.id}@${A}`,
    totalAmount: 20,
  };
  const splitPush = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now() + 11,
    upserts: [splitChild],
    positions: { [splitChild.key]: 1 },
  }, tokB);
  assert.equal(splitPush.status, 200);
  assert.equal(splitPush.json.data.written, 1);
  const allowedSplitDelete = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now() + 12,
    deletes: [splitChild.key],
    allowBulkDelete: true,
  }, tokB);
  assert.equal(allowedSplitDelete.status, 200);
  assert.equal(allowedSplitDelete.json.data.deleted, 1, '撤回拆分时授权删除拆分子单必须成功');

  const unrelated = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now() + 1,
    upserts: [{ key: 'fake-order', id: 'fake-order', orderNo: 'FAKE-1', totalAmount: 1 }],
  }, tokC);
  assert.equal(unrelated.status, 200);
  assert.equal(unrelated.json.data.written, 0, '无本人来源凭证的跨租户订单不得落库');
  assert.ok(unrelated.json.data.rejected.length > 0, '无来源凭证的跨租户订单应被逐行拒绝');

  const overwrite = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now() + 3,
    upserts: [{
      ...order,
      purchaserUsername: C,
      pushRef: `${order.key}@${C}`,
      totalAmount: 999999,
    }],
  }, tokC);
  assert.equal(overwrite.status, 200);
  assert.equal(overwrite.json.data.written, 0, '外来租户伪造凭证也不能覆盖已有他人订单');

  const marketOrder = {
    key: 'market-order-c',
    id: 'market-order-c',
    orderNo: 'SO-C-1',
    purchaserUsername: C,
    pushRef: `market-order-c@${C}`,
    orderSource: '成品市场',
    totalAmount: 20,
  };
  const marketPush = await POST('/api/bizdata/orders/batch', {
    owner: B,
    updatedAt: Date.now() + 2,
    upserts: [marketOrder],
  }, tokC);
  assert.equal(marketPush.status, 200);
  assert.equal(marketPush.json.data.written, 1, '成品市场买家无长期合作时仍可推送带本人凭证的订单');

  const bOrders = await GET(`/api/bizdata/orders/snapshot?owner=${encodeURIComponent(B)}`, tokB);
  assert.equal(bOrders.status, 200);
  assert.equal(bOrders.json.data.list.some((row: any) => row.key === order.key), true);
  assert.equal(bOrders.json.data.list.some((row: any) => row.key === 'fake-order'), false);
  assert.equal(bOrders.json.data.list.some((row: any) => row.key === marketOrder.key), true);

  const bill = {
    key: 'bill-from-a',
    id: 'bill-from-a',
    purchaserUsername: A,
    supplierUsername: B,
    totalAmount: 88,
  };
  const billPush = await POST('/api/bizdata/bills/batch', {
    owner: B,
    updatedAt: Date.now(),
    upserts: [bill],
  }, tokA);
  assert.equal(billPush.status, 200, '已合作方应能写带自身凭证的账单记录');

  const oldOrderKeyRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(orderKey)}`, tokB);
  assert.equal(oldOrderKeyRead.status, 200, '供应商应能按页面真实键读到自己的订单桶');
  assert.ok(
    String(oldOrderKeyRead.json?.json || '').includes('order-from-a'),
    '采购商推送的订单必须落在订单管理页读取的那个键上（记录级真表与页面键同名）',
  );
  // 整桶写已冻结：旧客户端的全量副本不得覆盖记录级真表
  const wholeBucketWrite = await putDataset(orderKey, [{ key: 'intruder-order', id: 'intruder-order' }], tokB);
  assert.equal(wholeBucketWrite.status, 200);
  assert.equal(
    wholeBucketWrite.json?.ignored, 'migrated-to-authoritative-api',
    '订单旧整桶写入必须被冻结',
  );
  const afterWholeWrite = await GET(`/api/sync/dataset?key=${encodeURIComponent(orderKey)}`, tokB);
  assert.ok(!String(afterWholeWrite.json?.json || '').includes('intruder-order'), '被冻结的整桶写不得落库');
  const unrelatedRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(orderKey)}`, tokC);
  assert.equal(unrelatedRead.status, 403, '旧读接口也必须阻止无合作关系的跨租户订单读取');
});

test('23. 通用记录同步：迁移、事务写入、幂等重试、删除墓碑与租户隔离', async () => {
  const key = `sales_stats_${A}`;
  const legacyRows = [
    { key: 'profit-1', shopName: '店铺一', profit: 100 },
    { shopName: '无 ID 店铺', profit: 50 },
  ];
  await store.forceUpsertDataset(key, JSON.stringify(legacyRows), A, Date.now() - 1000);

  const anonymous = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}`);
  assert.equal(anonymous.status, 401, '未登录不能读取通用记录表');

  const migrated = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50`, tokA);
  assert.equal(migrated.status, 200, JSON.stringify(migrated.json));
  assert.match(migrated.headers.get('cache-control') || '', /no-store/i, '通用记录快照必须禁止304缓存');
  assert.equal(migrated.json.data.list.length, 2, '旧 JSON 应迁移为两条记录');
  assert.equal(migrated.json.data.list.find((row: any) => row.shopName === '店铺一')?.profit, 100);
  assert.ok(
    migrated.json.data.list.every((row: any) => !!row.key),
    '没有业务 ID 的旧行也应生成稳定 key',
  );
  const backupMeta = await store.getAllMeta();
  assert.ok(
    backupMeta.some(row => row.dataset_key.startsWith('sys_generic_backup_v1_')),
    '迁移前必须留下服务端压缩备份',
  );
  const versionBefore = Number(migrated.json.data.updatedAt) || 0;

  const crossRead = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}`, tokB);
  assert.equal(crossRead.status, 403, '其他租户不得读取通用记录表');

  const bankKey = `pageData_finance_bank-account_${A}`;
  await store.forceUpsertDataset(
    bankKey,
    JSON.stringify([{ key: 'bank-1', bankName: '测试银行', bankAccountNo: '62220001' }]),
    A,
    Date.now() - 500,
  );
  const bankCrossRead = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(bankKey)}`,
    tokB,
  );
  assert.equal(bankCrossRead.status, 403, '非严格私有前缀的通用记录也必须按租户收口');

  // 银行账户操作记录已迁记录级真表：同租户主/子账号可见，其他租户不可读写。
  const bankLogKey = `bank_access_log_${A}`;
  const bankLogWrite = await POST('/api/records/sync', {
    key: bankLogKey,
    operationId: `test-bank-log-${Date.now()}`,
    upserts: [{
      key: 'blog-server-test-1',
      ts: Date.now(),
      time: '2026/12/31 10:00:00',
      operator: 'A公司操作员',
      operatorAccount: A,
      recordKey: 'bank-1',
      accountName: '测试账户',
      bankAccountTail: '0001',
      action: '查看银行账号',
      detail: '点击小眼睛',
    }],
    deletes: [],
  }, tokA);
  assert.equal(bankLogWrite.status, 200, JSON.stringify(bankLogWrite.json));
  const bankLogSubRead = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(bankLogKey)}&limit=50`,
    tokASub,
  );
  assert.equal(bankLogSubRead.status, 200, '同租户子账号应能查看银行账户操作记录');
  assert.equal(
    bankLogSubRead.json.data.list.some((row: any) => row.key === 'blog-server-test-1' && row.bankAccountTail === '0001'),
    true,
  );
  const bankLogCrossRead = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(bankLogKey)}&limit=50`,
    tokC,
  );
  assert.equal(bankLogCrossRead.status, 403, '其他租户不得查看银行账户操作记录');
  const bankLogCrossWrite = await POST('/api/records/sync', {
    key: bankLogKey,
    operationId: `test-bank-log-cross-${Date.now()}`,
    upserts: [{ key: 'blog-cross-tenant', action: '越权写入' }],
  }, tokC);
  assert.equal(bankLogCrossWrite.status, 403, '其他租户不得伪造银行账户操作记录');

  const operationId = `test-generic-op-${Date.now()}`;
  const payload = {
    key,
    operationId,
    upserts: [
      { key: 'profit-1', shopName: '店铺一', profit: 120, updatedAtTs: Date.now() },
      { key: 'profit-3', shopName: '店铺三', profit: 80, updatedAtTs: Date.now() },
    ],
    deletes: [],
    positions: { 'profit-1': 0, 'profit-3': 1 },
  };
  const first = await POST('/api/records/sync', payload, tokA);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.data.written, 2);
  assert.equal(first.json.data.duplicate, false);

  const retry = await POST('/api/records/sync', payload, tokA);
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  assert.equal(retry.json.data.duplicate, true, '相同 operationId 重试必须命中幂等结果');

  const liveAfterEdit = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50`, tokA);
  const liveVersion = Number(liveAfterEdit.json.data.recordVersions?.['profit-1']) || 0;
  assert.ok(liveVersion > 0, '快照必须返回每行的版本号');
  const conflict = await POST('/api/records/sync', {
    key,
    operationId: `test-generic-conflict-${Date.now()}`,
    upserts: [{ key: 'profit-1', shopName: '店铺一', profit: 999, updatedAtTs: Date.now() }],
    rowVersions: { 'profit-1': Math.max(1, liveVersion - 1) },
  }, tokA);
  assert.equal(conflict.status, 409, '基于旧行版本的覆盖必须被拒绝，避免静默覆盖他人修改');

  const targetId = String(
    migrated.json.data.list.find((row: any) => row.shopName === '无 ID 店铺')?.key || '',
  );
  assert.ok(targetId, '迁移后应能取得自动生成的记录 ID');
  const removed = await POST('/api/records/sync', {
    key,
    operationId: `test-generic-delete-${Date.now()}`,
    upserts: [],
    deletes: [targetId],
    allowBulkDelete: true,
  }, tokA);
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.json.data.deleted, 1);
  const afterDeleteSnapshot = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50`,
    tokA,
  );
  assert.equal(
    afterDeleteSnapshot.json.data.deletes.includes(targetId),
    true,
    '全量快照也应带删除墓碑，供已有本地缓存的客户端清掉幽灵行',
  );
  const legacyReadAfterDelete = await GET(
    `/api/sync/dataset?key=${encodeURIComponent(key)}`,
    tokA,
  );
  assert.equal(
    legacyReadAfterDelete.json.removedIds.includes(targetId),
    true,
    '旧读接口也必须下发删除墓碑',
  );

  const delta = await GET(
    `/api/records/changes?key=${encodeURIComponent(key)}&since=${encodeURIComponent(String(versionBefore))}&limit=100`,
    tokA,
  );
  assert.equal(delta.status, 200, JSON.stringify(delta.json));
  assert.equal(delta.json.data.list.some((row: any) => row.key === 'profit-1' && row.profit === 120), true);
  assert.equal(delta.json.data.list.some((row: any) => row.key === 'profit-3'), true);
  assert.equal(delta.json.data.deletes.includes(targetId), true, '增量接口必须下发删除墓碑');

  const staleResurrect = await POST('/api/records/sync', {
    key,
    operationId: `test-generic-resurrect-${Date.now()}`,
    upserts: [{ key: targetId, shopName: '无 ID 店铺', profit: 50, updatedAtTs: 1 }],
    deletes: [],
  }, tokA);
  assert.equal(staleResurrect.status, 409, '陈旧副本不得复活已删除记录');

  const legacyPut = await putDataset(key, [
    { key: 'profit-legacy-new', shopName: '旧客户端新增店铺', profit: 30, updatedAtTs: Date.now() },
  ], tokA);
  assert.equal(legacyPut.status, 200, '旧客户端整表写入应继续兼容');
  const afterLegacy = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50`, tokA);
  assert.equal(afterLegacy.status, 200);
  assert.equal(
    afterLegacy.json.data.list.some((row: any) => row.key === 'profit-legacy-new'),
    true,
    '旧整表接口写入也必须落到记录表',
  );
  assert.equal(
    afterLegacy.json.data.list.some((row: any) => row.key === 'profit-3'),
    true,
    '旧客户端缩水快照不得删除记录表中其他行',
  );
});

test('23b. 付款申请迁移真表后，旧审核状态不能复活已支付记录', async () => {
  const paymentOwner = F;
  const paymentToken = await login(paymentOwner);
  const key = `payment_requests_${paymentOwner}`;
  const recordKey = `pay-stale-${Date.now()}`;
  const oldUpdatedAt = new Date(Date.now() - 60_000).toISOString();
  const paidUpdatedAt = new Date().toISOString();
  const legacyRow = {
    key: recordKey,
    requestNo: `PAY-${Date.now()}`,
    amount: 100,
    recordType: 'payment',
    status: 'pending_review',
    description: '旧浏览器审核状态测试',
    updatedAt: oldUpdatedAt,
  };
  const existingRow = await store.getDataset(key);
  let existingRows: any[] = [];
  try {
    const parsed = JSON.parse(existingRow?.dataset_json || '[]');
    if (Array.isArray(parsed)) existingRows = parsed;
  } catch { /* 使用空基线 */ }
  await store.forceUpsertDataset(
    key,
    JSON.stringify([...existingRows.filter((row: any) => row?.key !== recordKey), legacyRow]),
    paymentOwner,
    Date.now() - 1000,
  );

  const migrated = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50`, paymentToken);
  assert.equal(migrated.status, 200, JSON.stringify(migrated.json));
  const rowVersion = Number(migrated.json.data.recordVersions?.[recordKey]) || 0;
  assert.ok(rowVersion > 0, '付款申请迁移后必须返回行版本');

  const paid = await POST('/api/records/sync', {
    key,
    operationId: `payment-paid-${Date.now()}`,
    upserts: [{
      ...legacyRow,
      status: 'paid',
      paidAt: new Date().toLocaleString('zh-CN'),
      updatedAt: paidUpdatedAt,
    }],
    rowVersions: { [recordKey]: rowVersion },
    positions: { [recordKey]: 0 },
  }, paymentToken);
  assert.equal(paid.status, 200, JSON.stringify(paid.json));

  const staleDirect = await POST('/api/records/sync', {
    key,
    operationId: `payment-stale-direct-${Date.now()}`,
    upserts: [legacyRow],
    positions: { [recordKey]: 0 },
  }, paymentToken);
  assert.equal(staleDirect.status, 409, '旧浏览器不能把 paid 覆盖回 pending_review');

  const staleLegacy = await putDataset(key, [legacyRow], paymentToken);
  assert.equal(staleLegacy.status, 409, '旧整表接口也必须识别付款申请的时间戳回退');

  const finalRead = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, paymentToken);
  assert.equal(finalRead.status, 200, JSON.stringify(finalRead.json));
  const finalRows = JSON.parse(finalRead.json.json);
  assert.equal(
    finalRows.find((row: any) => row.key === recordKey)?.status,
    'paid',
    '迁移后的权威读数必须保持最新支付状态',
  );
});

test('23d. 报销支付完成后，旧浏览器不能用待支付状态覆盖已支付记录', async () => {
  const owner = F;
  const token = await login(owner);
  const key = `reimbursement_${owner}`;
  const recordKey = `reim-stale-${Date.now()}`;
  const oldUpdatedAt = new Date(Date.now() - 60_000).toISOString();
  const approvedRow = {
    key: recordKey,
    reimbursementNo: `BX-${Date.now()}`,
    title: '旧浏览器报销状态测试',
    amount: 122.5,
    status: 'approved',
    updatedAt: oldUpdatedAt,
  };

  await store.forceUpsertDataset(key, JSON.stringify([approvedRow]), owner, Date.now() - 1000);
  const migrated = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=50`, token);
  assert.equal(migrated.status, 200, JSON.stringify(migrated.json));
  const rowVersion = Number(migrated.json.data.recordVersions?.[recordKey]) || 0;
  assert.ok(rowVersion > 0, '报销迁移后必须返回行版本');

  const paid = await POST('/api/records/sync', {
    key,
    operationId: `reimbursement-paid-${Date.now()}`,
    upserts: [{
      ...approvedRow,
      status: 'paid',
      payDate: '2026-12-13',
      payOperator: '出纳',
      updatedAt: new Date().toISOString(),
    }],
    rowVersions: { [recordKey]: rowVersion },
    positions: { [recordKey]: 0 },
  }, token);
  assert.equal(paid.status, 200, JSON.stringify(paid.json));

  const staleDirect = await POST('/api/records/sync', {
    key,
    operationId: `reimbursement-stale-direct-${Date.now()}`,
    upserts: [approvedRow],
    positions: { [recordKey]: 0 },
  }, token);
  assert.equal(staleDirect.status, 409, '旧页面不能把 paid 覆盖回 approved');

  const staleLegacy = await putDataset(key, [approvedRow], token);
  assert.equal(staleLegacy.status, 409, '旧整表接口也不能把已支付报销单回退');
});

test('23c. 生产单据与仓库统计迁移真表，加工订单跨租户写入要求合作关系', async () => {
  const productionKey = `pageData_production_production-order_${A}`;
  await store.forceUpsertDataset(
    productionKey,
    JSON.stringify([
      { key: 'po-a', id: 'PO-A', status: '待生产', updatedAt: new Date().toISOString() },
      { key: 'po-b', id: 'PO-B', status: '生产中', updatedAt: new Date().toISOString() },
    ]),
    A,
    Date.now() - 1000,
  );
  const productionMigrated = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(productionKey)}&limit=50`,
    tokA,
  );
  assert.equal(productionMigrated.status, 200, JSON.stringify(productionMigrated.json));
  assert.equal(productionMigrated.json.data.list.length, 2);

  const productionUpdate = await POST('/api/records/sync', {
    key: productionKey,
    operationId: `production-order-update-${Date.now()}`,
    upserts: [{
      key: 'po-a', id: 'PO-A', status: '已完工', updatedAt: new Date().toISOString(),
    }],
    positions: { 'po-a': 0, 'po-b': 1 },
  }, tokA);
  assert.equal(productionUpdate.status, 200, JSON.stringify(productionUpdate.json));
  const productionAfter = await GET(
    `/api/sync/dataset?key=${encodeURIComponent(productionKey)}`,
    tokA,
  );
  assert.equal(
    JSON.parse(productionAfter.json.json).find((row: any) => row.key === 'po-a')?.status,
    '已完工',
  );
  assert.ok(JSON.parse(productionAfter.json.json).some((row: any) => row.key === 'po-b'));

  const warehouseOwner = F;
  const warehouseToken = await login(warehouseOwner);
  const stockKey = `ws_stock_${warehouseOwner}`;
  await store.forceUpsertDataset(
    stockKey,
    JSON.stringify([
      { key: 'stock-legacy', orderNo: 'WS-LEGACY', quantity: 10, qcWage: 5 },
    ]),
    warehouseOwner,
    Date.now() - 1000,
  );
  const stockMigrated = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(stockKey)}&limit=50`,
    warehouseToken,
  );
  assert.equal(stockMigrated.status, 200, JSON.stringify(stockMigrated.json));
  assert.equal(stockMigrated.json.data.list[0]?.key, 'stock-legacy');

  const crossProcessingKey = `pageData_production_processing-order_${B}`;
  const crossOperation = {
    key: crossProcessingKey,
    operationId: `processing-cross-${Date.now()}`,
    upserts: [{
      key: `proc-${Date.now()}`,
      id: `JG-${Date.now()}`,
      status: '待加工',
      publisherUsername: A,
      updatedAt: new Date().toISOString(),
    }],
  };
  const unrelated = await POST('/api/records/sync', crossOperation, tokC);
  assert.equal(unrelated.status, 403, '无合作关系不得写对方加工订单');
  const cooperative = await POST('/api/records/sync', crossOperation, tokA);
  assert.equal(cooperative.status, 200, JSON.stringify(cooperative.json));
  const crossRead = await GET(
    `/api/records/snapshot?key=${encodeURIComponent(crossProcessingKey)}&limit=50`,
    tokB,
  );
  assert.equal(crossRead.status, 200);
  assert.equal(crossRead.json.data.list.some((row: any) => row.publisherUsername === A), true);
  const cooperativeLegacyRead = await GET(
    `/api/sync/dataset?key=${encodeURIComponent(crossProcessingKey)}`,
    tokA,
  );
  assert.equal(cooperativeLegacyRead.status, 200, '合作方旧读接口也应读取加工订单真表');
  const unrelatedLegacyRead = await GET(
    `/api/sync/dataset?key=${encodeURIComponent(crossProcessingKey)}`,
    tokC,
  );
  assert.equal(unrelatedLegacyRead.status, 403, '无合作关系不得读取对方加工订单');
});

test('24. 供应关系以采购商主体+供应商主体唯一成行，并向双方派生一致快照', async () => {
  const buyerIdentity = await getTenantIdentity(A);
  const supplierIdentity = await getTenantIdentity(B);
  assert.ok(buyerIdentity?.tenantId);
  assert.ok(supplierIdentity?.tenantId);

  const firstPush = await POST('/api/cooperation/push', {
    supplierDirectory: {
      owner: A,
      rows: [{
        id: 'relation-card-a',
        key: 'relation-card-a',
        supplierUsername: B,
        supplierNo: NO_B,
        supplierName: 'B公司',
        purchaserUsername: A,
        purchaserNo: NO_A,
        cooperationStatus: 'approved',
        statusTs: Date.now(),
      }],
      removedKeys: [],
    },
  }, tokA);
  assert.equal(firstPush.status, 200, JSON.stringify(firstPush.json));

  const duplicatePush = await POST('/api/cooperation/push', {
    supplierDirectory: {
      owner: A,
      rows: [{
        id: 'relation-card-a2',
        key: 'relation-card-a2',
        supplierUsername: B,
        supplierNo: NO_B,
        supplierName: 'B公司别名',
        purchaserUsername: A,
        purchaserNo: NO_A,
        cooperationStatus: 'approved',
        statusTs: Date.now() + 1,
      }],
      removedKeys: [],
    },
  }, tokA);
  assert.equal(duplicatePush.status, 200, JSON.stringify(duplicatePush.json));

  const relation = await getSupplierRelationship(
    buyerIdentity!.tenantId,
    supplierIdentity!.tenantId,
  );
  assert.ok(relation, '采购商的一条镜像必须收敛成唯一主体关系');
  assert.equal(relation?.status, 'active');

  const buyerSnapshot = await GET('/api/cooperation/snapshot', tokA);
  assert.equal(buyerSnapshot.status, 200);
  const buyerRelations = buyerSnapshot.json.data.suppliers
    .filter((row: any) => row.supplierUsername === B);
  assert.equal(buyerRelations.length, 1, '同一供应商多张旧卡片只能显示一条关系');
  assert.equal(buyerRelations[0].supplierName, 'B公司');

  const canonicalApi = await GET('/api/cooperation/relationships', tokA);
  assert.equal(canonicalApi.status, 200);
  assert.equal(canonicalApi.json.data.tenantId, buyerIdentity!.tenantId);
  assert.equal(
    canonicalApi.json.data.asBuyer.some((row: any) =>
      row.supplierTenantId === supplierIdentity!.tenantId
      && row.buyerTenantId === buyerIdentity!.tenantId),
    true,
    '新接口必须直接暴露买卖双方的稳定公司主体 ID',
  );

  const applicationId = 'relation-app-c-b';
  const pendingPush = await POST('/api/cooperation/push', {
    applications: {
      rows: [{
        applicationId,
        id: applicationId,
        type: 'cooperation',
        purchaserUsername: C,
        purchaserNo: 'NOC0003',
        supplierUsername: B,
        targetSupplierNo: NO_B,
        status: 'pending',
        applyDate: '2026-12-02 12:00:00',
      }],
      removedKeys: [],
    },
  }, tokC);
  assert.equal(pendingPush.status, 200, JSON.stringify(pendingPush.json));
  const approvedPush = await POST('/api/cooperation/push', {
    applications: {
      rows: [{
        applicationId,
        id: applicationId,
        type: 'cooperation',
        purchaserUsername: C,
        purchaserNo: 'NOC0003',
        supplierUsername: B,
        targetSupplierNo: NO_B,
        status: 'approved',
        applyDate: '2026-12-02 12:00:00',
        approveDate: '2026-12-02 12:05:00',
        statusTs: Date.now(),
      }],
      removedKeys: [],
    },
  }, tokB);
  assert.equal(approvedPush.status, 200, JSON.stringify(approvedPush.json));
  const billByCanonicalRelation = await POST('/api/bizdata/bills/batch', {
    owner: B,
    updatedAt: Date.now(),
    upserts: [{
      key: 'bill-relation-only',
      id: 'bill-relation-only',
      purchaserUsername: C,
      supplierUsername: B,
      billNo: 'BILL-REL-1',
      totalAmount: 1,
    }],
  }, tokC);
  assert.equal(
    billByCanonicalRelation.json.data.written,
    1,
    '唯一主体关系处于合作中时，业务数据授权不应再依赖旧申请或任一镜像表',
  );

  const supplierSnapshot = await GET('/api/cooperation/snapshot', tokB);
  assert.equal(supplierSnapshot.status, 200);
  const supplierRelations = supplierSnapshot.json.data.boundPurchasers
    .filter((row: any) => row.purchaserUsername === A);
  assert.equal(supplierRelations.length, 1, '供应商侧应能直接从同一关系行派生出采购商');
  assert.equal(supplierRelations[0].cooperationStatus, 'approved');
  assert.equal(supplierRelations[0].purchaserName, 'A公司');

  await POST('/api/cooperation/push', {
    supplierDirectory: {
      owner: A,
      rows: [{
        id: 'relation-card-a',
        key: 'relation-card-a',
        supplierUsername: B,
        supplierNo: NO_B,
        purchaserUsername: A,
        purchaserNo: NO_A,
        cooperationStatus: 'terminated',
        statusTs: Date.now() + 100,
      }],
      removedKeys: [],
    },
  }, tokA);
  const terminated = await getSupplierRelationship(
    buyerIdentity!.tenantId,
    supplierIdentity!.tenantId,
  );
  assert.equal(terminated?.status, 'terminated');

  await POST('/api/cooperation/push', {
    supplierDirectory: {
      owner: A,
      rows: [],
      removedKeys: ['relation-card-a', 'relation-card-a2'],
    },
  }, tokA);
  const afterDelete = await GET('/api/cooperation/snapshot', tokA);
  assert.equal(
    afterDelete.json.data.suppliers.some((row: any) =>
      row.supplierUsername === B && row.cooperationStatus !== 'terminated'),
    false,
    '删除采购商投影后，旧镜像里的另一张活动卡片不能重新显示成有效合作',
  );

  const tenantRows = await listSupplierRelationshipsForTenant(buyerIdentity!.tenantId);
  assert.equal(
    tenantRows.filter(row =>
      row.supplier_tenant_id === supplierIdentity!.tenantId).length,
    1,
    '关系表必须由数据库唯一主体对约束，而不是靠客户端数组去重',
  );
});

// ============ 登录后补绑设备凭证 /api/sms/bind-device（信任网络内签发，不开登录权限） ============
let boundTokenB = '';

test('bind-device 无 JWT 一律 401：补绑不得成为登录前的匿名自助通道', async () => {
  const r = await POST('/api/sms/bind-device', { deviceToken: 'a'.repeat(64) });
  assert.equal(r.status, 401, `无令牌应 401，实际 ${r.status}`);
});

test('bind-device 仅信任网络可签发：陌生 IP 返回 bound=false 且不落下 90 天凭证', async () => {
  // C 账号本轮未做任何短信验证，sys_trusted_ips_carolmain 不存在
  await store.deleteDataset('sys_trusted_ips_' + C).catch(() => undefined);
  await store.deleteDataset('sys_trusted_devices_' + C).catch(() => undefined);
  const r = await POST('/api/sms/bind-device', { deviceToken: '' }, tokC);
  assert.equal(r.status, 200);
  assert.equal(r.json.code, 0);
  assert.equal(r.json.data.bound, false, '陌生网络不得补绑');
  assert.ok(!r.json.data.deviceToken, '陌生网络不得返回设备凭证');
  const dev = await store.getDataset('sys_trusted_devices_' + C);
  assert.ok(!dev || JSON.parse(dev.dataset_json || '[]').length === 0, '陌生网络不得写入受信设备名单');
});

test('bind-device 在已短信验证过的网络内签发 64 位十六进制凭证，且服务端只存 sha256 摘要', async () => {
  const now = Date.now();
  // 测试进程的请求源地址随栈而异：三种回环写法全部预置为「已验证网络」
  await store.forceUpsertDataset('sys_trusted_ips_' + B, JSON.stringify([
    { ip: '127.0.0.1', until: now + 30 * 24 * 3600_000 },
    { ip: '::1', until: now + 30 * 24 * 3600_000 },
    { ip: '::ffff:127.0.0.1', until: now + 30 * 24 * 3600_000 },
  ]), '', now);
  await store.deleteDataset('sys_trusted_devices_' + B).catch(() => undefined);

  const r = await POST('/api/sms/bind-device', { deviceToken: '' }, tokB);
  assert.equal(r.status, 200);
  const tk = String(r.json?.data?.deviceToken || '');
  assert.ok(/^[0-9a-f]{64}$/.test(tk), `应签发 64 位十六进制凭证，实际 ${tk.slice(0, 12)}...`);
  boundTokenB = tk;
  const dev = await store.getDataset('sys_trusted_devices_' + B);
  const rows = JSON.parse(dev?.dataset_json || '[]');
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, tk, '服务端不得存明文凭证');
  assert.equal(rows[0].id, require('crypto').createHash('sha256').update(tk).digest('hex'), '存的就是 token 的 sha256 摘要');

  // 签发的凭证立即可用于免验证判定（与登录链路同一入口），且未签发过的自造 token 不被接受
  const ok = await POST('/api/sms/check-device-trust', { username: B, deviceToken: tk });
  assert.equal(ok.json?.data?.trusted, true, '刚签发的凭证应命中设备锚点');
  const forged = await POST('/api/sms/check-device-trust', { username: B, deviceToken: 'b'.repeat(64) });
  assert.equal(forged.json?.data?.trusted, false, '自造 token 不得命中');
});

test('bind-device 对已受信凭证只刷新不轮换：避免频繁登录把名单刷满误逐其他设备', async () => {
  assert.ok(/^[0-9a-f]{64}$/.test(boundTokenB), '依赖上一用例签发的凭证');
  const dev0 = await store.getDataset('sys_trusted_devices_' + B);
  const rows0 = JSON.parse(dev0?.dataset_json || '[]');
  assert.equal(rows0.length, 1);
  const until0 = Number(rows0[0].until);
  const r = await POST('/api/sms/bind-device', { deviceToken: boundTokenB }, tokB);
  assert.equal(r.status, 200);
  assert.equal(r.json?.data?.bound, true);
  assert.equal(r.json?.data?.refreshed, true, '给定 token 已受信时应只刷新，不再下发新凭证');
  assert.ok(!r.json?.data?.deviceToken, '已受信不得轮换凭证');
  const dev1 = await store.getDataset('sys_trusted_devices_' + B);
  const rows1 = JSON.parse(dev1?.dataset_json || '[]');
  assert.equal(rows1.length, 1, '不得因补绑追加第二条记录');
  assert.equal(Number(rows1[0].until), until0, '信任期不得被续期（90 天硬轮回）');
});

test('bind-device 自报的 deviceToken 不属于本人时不得借他人网络免验证', async () => {
  // 用 C 的令牌 + B 的受信凭证：C 从未验证过网络，不得因为携带了别人的凭证就拿到新凭证
  const r = await POST('/api/sms/bind-device', { deviceToken: boundTokenB }, tokC);
  assert.equal(r.status, 200);
  assert.equal(r.json?.data?.bound, false, '凭证归属由 JWT 账号决定，陌生网络仍不得补绑');
  assert.ok(!r.json?.data?.deviceToken);
});

test('银行对账对象按账户月份并集合并，旧副本不得覆盖较新的确认结果', () => {
  const existing = {
    'acctA_2026-12': { reconciledAt: '2026-12-31T02:00:00.000Z', endBalance: 200 },
    'acctB_2026-12': { reconciledAt: '2026-12-31T01:00:00.000Z', endBalance: 300 },
  };
  const incoming = {
    'acctA_2026-12': { reconciledAt: '2026-12-30T02:00:00.000Z', endBalance: 100 },
    'acctC_2026-12': { reconciledAt: '2026-12-31T03:00:00.000Z', endBalance: 400 },
  };
  const merged = JSON.parse(mergeBankReconciliationJson(JSON.stringify(existing), JSON.stringify(incoming)));
  assert.equal(merged['acctA_2026-12'].endBalance, 200, '同一账户旧确认不能覆盖新结果');
  assert.equal(merged['acctB_2026-12'].endBalance, 300, '其他电脑确认的账户必须保留');
  assert.equal(merged['acctC_2026-12'].endBalance, 400, '本次确认的新账户必须加入');
});

test('银行对账对象经服务器同步接口落库，陈旧电脑分别确认不同银行也能合并', async () => {
  const key = `bank_reconciliation_${A}`;
  await store.deleteDataset(key).catch(() => undefined);
  const acctA = {
    month: '2026-12', accountKey: 'acctA', accountName: '甲银行',
    reconciledAt: '2026-12-31T01:00:00.000Z', endBalance: 100,
  };
  const acctB = {
    month: '2026-12', accountKey: 'acctB', accountName: '乙银行',
    reconciledAt: '2026-12-31T02:00:00.000Z', endBalance: 200,
  };
  const first = await PUT('/api/sync/dataset', {
    key, json: JSON.stringify({ 'acctA_2026-12': acctA }), baseTs: 0, updatedAt: Date.now(),
  }, tokA);
  assert.equal(first.status, 200);
  assert.equal(first.json.saved, true);

  // 第二台电脑仍拿着空的旧副本（baseTs=0）确认另一家银行。
  const second = await PUT('/api/sync/dataset', {
    key, json: JSON.stringify({ 'acctB_2026-12': acctB }), baseTs: 0, updatedAt: Date.now() + 1,
  }, tokA);
  assert.equal(second.status, 200);
  assert.equal(second.json.saved, true);

  const read = await GET(`/api/sync/dataset?key=${encodeURIComponent(key)}`, tokA);
  assert.equal(read.status, 200);
  const saved = JSON.parse(read.json.json || '{}');
  assert.equal(saved['acctA_2026-12'].endBalance, 100, '第一台电脑的确认不能丢失');
  assert.equal(saved['acctB_2026-12'].endBalance, 200, '第二台电脑的确认必须落库');
});

test('付款申请列表投影隐藏历史 Base64 收款码，单条详情可读取且审核写回不会丢图', async () => {
  const key = `payment_requests_${A}`;
  const recKey = 'payreq-fast-load-qr';
  const qrData = 'data:image/jpeg;base64,QUJDRA==';
  const created = await POST('/api/records/sync', {
    key,
    operationId: 'payment-fast-load-qr-create-001',
    upserts: [{
      key: recKey, requestNo: 'FK-DIAG-QR', amount: 1, status: 'pending_review',
      recvQrcode: qrData, recvAccountName: '测试收款码',
      createdAt: '2026-12-31T01:00:00.000Z', updatedAt: '2026-12-31T01:00:00.000Z',
    }],
    deletes: [], positions: { [recKey]: 0 }, rowVersions: { [recKey]: 0 }, baseVersion: 0,
  }, tokA);
  assert.equal(created.status, 200);

  const list = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=2000&offset=0`, tokA);
  assert.equal(list.status, 200);
  const lightRow = (list.json.data.list || []).find((row: any) => row.key === recKey);
  assert.ok(lightRow, '列表应包含付款申请');
  assert.equal(lightRow.recvQrcode, undefined, '列表不得下发 Base64 收款码正文');
  assert.equal(lightRow._recvQrcodeOmitted, true);

  const item = await GET(`/api/records/item?key=${encodeURIComponent(key)}&recKey=${encodeURIComponent(recKey)}`, tokA);
  assert.equal(item.status, 200);
  assert.equal(item.json.data.item.recvQrcode, qrData, '详情接口按需返回完整收款码');

  const updated = await POST('/api/records/sync', {
    key,
    operationId: 'payment-fast-load-qr-approve-002',
    upserts: [{
      ...lightRow, status: 'approved', updatedAt: '2026-12-31T01:00:01.000Z',
    }],
    deletes: [], positions: { [recKey]: 0 },
    rowVersions: created.json.data.recordVersions || {},
    baseVersion: Number(created.json.data.updatedAt) || 0,
  }, tokA);
  assert.equal(updated.status, 200);
  const after = await GET(`/api/records/item?key=${encodeURIComponent(key)}&recKey=${encodeURIComponent(recKey)}`, tokA);
  assert.equal(after.json.data.item.status, 'approved');
  assert.equal(after.json.data.item.recvQrcode, qrData, '审核精简行写回时服务端必须保留原收款码');
  assert.equal(after.json.data.item._recvQrcodeOmitted, undefined, '内部投影标记不得落库');
});
