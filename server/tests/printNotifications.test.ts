import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';

import app from '../src/app';
import { store } from '../src/database/store';
import { shouldFallbackPrintNotificationToRoot } from '../src/services/printNotificationInbox';

const PW = 'PrintTestPass123!';
const OWNER = 'printowner1';
const FINANCE = 'printfinance1';
const STAFF = 'printstaff1';
const OTHER = 'printother1';
const LEGACY = 'printlegacy1';
const LEGACY_FIN = 'printlegacyfin';
const SHOP_KEY = 'print-shop-1';
const RECHARGE_KEY = 'rech-print-1';
const BANK_KEY = 'bank-print-1';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let base = '';
let server: any;
let ownerToken = '';
let financeToken = '';
let staffToken = '';
let otherToken = '';
let legacyToken = '';
let legacyFinanceToken = '';

function call(method: string, path: string, opts: { token?: string; body?: any } = {}): Promise<{
  status: number;
  json: any;
}> {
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
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* 保留空值便于断言状态 */ }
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

async function login(username: string): Promise<string> {
  const res = await POST('/api/auth/login', { username, password: PW });
  assert.equal(res.status, 200, `登录失败: ${JSON.stringify(res.json)}`);
  return String(res.json?.data?.token || '');
}

async function syncRecords(key: string, upserts: any[], token: string, operationId: string) {
  const res = await POST('/api/records/sync', {
    key,
    operationId,
    upserts,
    positions: Object.fromEntries(upserts.map((row, index) => [row.key, index])),
  }, token);
  assert.equal(res.status, 200, `记录写入失败: ${JSON.stringify(res.json)}`);
}

async function snapshot(key: string, token: string): Promise<any[]> {
  const res = await GET(`/api/records/snapshot?key=${encodeURIComponent(key)}&limit=100`, token);
  assert.equal(res.status, 200, `记录读取失败: ${JSON.stringify(res.json)}`);
  return Array.isArray(res.json?.data?.list) ? res.json.data.list : [];
}

before(async () => {
  const hash = await bcrypt.hash(PW, 10);
  for (const username of [OWNER, FINANCE, STAFF, OTHER, LEGACY, LEGACY_FIN]) {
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
    { username: OWNER, passwordHash: hash, role: 'factory', companyName: '打印提醒测试公司', companyNo: 'PN000001', status: 'active' },
    // FINANCE 是报销审核负责人：小程序审批接口按网页版菜单点门禁放行，须具备「财务-报销」菜单权限
    { username: FINANCE, passwordHash: hash, role: 'factory', companyName: '打印提醒测试公司', companyNo: 'PN000001', isSubAccount: true, parentAccount: OWNER, customPermissions: ['finance/reimbursement'], status: 'active' },
    { username: STAFF, passwordHash: hash, role: 'factory', companyName: '打印提醒测试公司', companyNo: 'PN000001', isSubAccount: true, parentAccount: OWNER, status: 'active' },
    { username: OTHER, passwordHash: hash, role: 'factory', companyName: '其他公司', companyNo: 'PN000002', status: 'active' },
    { username: LEGACY, passwordHash: hash, role: 'factory', companyName: '历史充值测试公司', companyNo: 'PN000003', status: 'active' },
    { username: LEGACY_FIN, passwordHash: hash, role: 'factory', companyName: '历史充值测试公司', companyNo: 'PN000003', isSubAccount: true, parentAccount: LEGACY, status: 'active' },
  ]), '', Date.now());

  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ownerToken = await login(OWNER);
  financeToken = await login(FINANCE);
  staffToken = await login(STAFF);
  otherToken = await login(OTHER);
  legacyToken = await login(LEGACY);
  legacyFinanceToken = await login(LEGACY_FIN);
});

after(async () => {
  try {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  } catch { /* ignore */ }
});

test('提醒会落服务端收件箱、按租户隔离，同内容重复推送不会恢复已读状态', async () => {
  await syncRecords(`shop_info_${OWNER}`, [{
    key: SHOP_KEY,
    shopName: '打印测试店铺',
    accountId: 'SHOP-PRINT-01',
    platform: '淘宝',
    person: FINANCE,
  }], ownerToken, `seed-shop-${Date.now()}`);

  const title = '销售额统计任务通知';
  const body = '店铺「打印测试店铺」有新的销售额统计任务（2026-12），请及时处理';
  const notify = await POST('/api/print/notify', {
    username: FINANCE,
    title,
    body,
    data: {
      type: 'sales-task',
      recordKey: SHOP_KEY,
      url: `${base}/purchaser/finance/shop-management`,
    },
  }, ownerToken);
  assert.equal(notify.status, 200, JSON.stringify(notify.json));
  assert.equal(notify.json.data.sent, 0, '离线时仍应成功持久化提醒');

  const pendingOwner = await GET('/api/print/notifications?status=pending', ownerToken);
  const pendingFinance = await GET('/api/print/notifications?status=pending', financeToken);
  const pendingOther = await GET('/api/print/notifications?status=all', otherToken);
  assert.equal(pendingOwner.status, 200);
  assert.equal(pendingFinance.status, 200);
  assert.equal(pendingOwner.json.data.list.some((item: any) => item.id === `sales-task:${SHOP_KEY}`), true);
  assert.equal(pendingFinance.json.data.list.some((item: any) => item.id === `sales-task:${SHOP_KEY}`), true);
  assert.equal(pendingOther.json.data.list.some((item: any) => item.id === `sales-task:${SHOP_KEY}`), false);

  const detail = await GET(`/api/print/notifications/${encodeURIComponent(`sales-task:${SHOP_KEY}`)}/detail`, financeToken);
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  assert.equal(detail.json.data.form.kind, 'sales-task');
  assert.equal(
    detail.json.data.form.summary.some((row: any) => row.label === '店铺名称' && row.value === '打印测试店铺'),
    true,
  );

  const forbiddenDetail = await GET(`/api/print/notifications/${encodeURIComponent(`sales-task:${SHOP_KEY}`)}/detail`, otherToken);
  assert.equal(forbiddenDetail.status, 404, '其他租户不能查看提醒详情');
  const forbiddenDismiss = await POST(`/api/print/notifications/${encodeURIComponent(`sales-task:${SHOP_KEY}`)}/dismiss`, {}, otherToken);
  assert.equal(forbiddenDismiss.status, 404, '其他租户不能操作提醒');

  const dismiss = await POST(`/api/print/notifications/${encodeURIComponent(`sales-task:${SHOP_KEY}`)}/dismiss`, {}, financeToken);
  assert.equal(dismiss.status, 200, JSON.stringify(dismiss.json));
  assert.equal(dismiss.json.data.status, 'dismissed');

  const duplicate = await POST('/api/print/notify', {
    username: FINANCE,
    title,
    body,
    data: {
      type: 'sales-task',
      recordKey: SHOP_KEY,
      url: `${base}/purchaser/finance/shop-management`,
    },
  }, ownerToken);
  assert.equal(duplicate.status, 200);
  const afterDuplicate = await GET('/api/print/notifications?status=all', ownerToken);
  const sameNotice = afterDuplicate.json.data.list.find((item: any) => item.id === `sales-task:${SHOP_KEY}`);
  assert.equal(sameNotice.status, 'dismissed', '内容相同的周期提醒不能把已忽略改回待处理');

  const changed = await POST('/api/print/notify', {
    username: FINANCE,
    title,
    body: '店铺「打印测试店铺」提现任务仍未完成，请及时处理',
    data: {
      type: 'sales-task',
      recordKey: SHOP_KEY,
      url: `${base}/purchaser/finance/shop-management`,
    },
  }, ownerToken);
  assert.equal(changed.status, 200);
  const afterChanged = await GET('/api/print/notifications?status=all', ownerToken);
  const reopened = afterChanged.json.data.list.find((item: any) => item.id === `sales-task:${SHOP_KEY}`);
  assert.equal(reopened.status, 'pending', '内容发生变化的新任务应重新回到待处理');
});

test('充值提醒可在客户端查看图片并确认支付，银行流水/状态/记账幂等且只扣一次款', async () => {
  await syncRecords(`pageData_finance_bank-account_${OWNER}`, [{
    key: BANK_KEY,
    name: '测试基本户',
    bankName: '中国银行',
    branchName: '测试支行',
    bankAccountNo: '6222000012345678',
    balance: 1000,
    status: 'active',
    transactions: [],
  }], ownerToken, `seed-bank-${Date.now()}`);

  await syncRecords(`recharge_record_${OWNER}`, [{
    key: RECHARGE_KEY,
    shopName: '打印测试店铺',
    shopCode: 'SHOP-PRINT-01',
    platform: '淘宝',
    amount: 120.5,
    qrcode: PNG,
    applicant: FINANCE,
    financePerson: FINANCE,
    status: 'pending',
    createdAt: '2026-12-14 09:00:00',
  }], ownerToken, `seed-recharge-${Date.now()}`);

  await store.forceUpsertDataset(`ledger_mode_${OWNER}`, JSON.stringify('accounting'), OWNER, Date.now());
  await store.forceUpsertDataset(`general_ledger_subjects_${OWNER}`, JSON.stringify([
    { key: 'LS-6601', code: '6601', name: '销售费用', category: 'expense', direction: 'debit', parentId: '' },
    { key: 'LS-1002', code: '1002', name: '银行存款', category: 'asset', direction: 'debit', parentId: '' },
  ]), OWNER, Date.now());

  const title = '【充值审批】打印测试店铺';
  const body = '打印测试店铺 申请充值 ¥120.50，请及时处理';
  const forged = await POST('/api/print/notify', {
    username: STAFF,
    title,
    body,
    data: { type: 'recharge', recordKey: RECHARGE_KEY, applicant: '伪造提醒' },
  }, staffToken);
  assert.equal(forged.status, 200);
  const forgedDetail = await GET(
    `/api/print/notifications/${encodeURIComponent(`recharge:${RECHARGE_KEY}`)}/detail`,
    staffToken,
  );
  assert.equal(forgedDetail.status, 403, '普通子账号不能借自建提醒查看充值表单和银行账户');
  const forgedConfirm = await POST(
    `/api/print/notifications/${encodeURIComponent(`recharge:${RECHARGE_KEY}`)}/confirm-recharge`,
    { bankAccountKey: BANK_KEY },
    staffToken,
  );
  assert.equal(forgedConfirm.status, 403, '普通子账号不能借自建提醒确认付款');

  const notify = await POST('/api/print/notify', {
    username: FINANCE,
    title,
    body,
    data: {
      type: 'recharge',
      recordKey: RECHARGE_KEY,
      applicant: '财务申请人',
      url: `${base}/purchaser/finance/shop-management`,
    },
  }, ownerToken);
  assert.equal(notify.status, 200, JSON.stringify(notify.json));

  const noticeId = `recharge:${RECHARGE_KEY}`;
  const detail = await GET(`/api/print/notifications/${encodeURIComponent(noticeId)}/detail`, financeToken);
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  assert.equal(detail.json.data.form.actionable, true);
  assert.equal(detail.json.data.form.image, PNG);
  assert.equal(detail.json.data.form.fields.applicant, '财务申请人');
  assert.equal(detail.json.data.form.banks[0].key, BANK_KEY);
  assert.equal(detail.json.data.form.banks[0].balance, 1000);
  assert.equal(detail.json.data.form.accounting, true);
  assert.equal(detail.json.data.form.subjects.some((item: any) => item.value === '销售费用'), true);

  const forbidden = await POST(
    `/api/print/notifications/${encodeURIComponent(noticeId)}/confirm-recharge`,
    { bankAccountKey: BANK_KEY },
    otherToken,
  );
  assert.equal(forbidden.status, 404, '其他租户不能确认支付');

  const [first, second] = await Promise.all([
    POST(`/api/print/notifications/${encodeURIComponent(noticeId)}/confirm-recharge`, {
      bankAccountKey: BANK_KEY,
      debitSubject: '销售费用',
      creditSubject: '银行存款',
    }, ownerToken),
    POST(`/api/print/notifications/${encodeURIComponent(noticeId)}/confirm-recharge`, {
      bankAccountKey: BANK_KEY,
      debitSubject: '销售费用',
      creditSubject: '银行存款',
    }, financeToken),
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(
    Boolean(first.json?.data?.alreadyPaid || second.json?.data?.alreadyPaid),
    true,
    '并发确认时第二次应识别为已支付',
  );

  const banks = await snapshot(`pageData_finance_bank-account_${OWNER}`, ownerToken);
  const bank = banks.find((row: any) => row.key === BANK_KEY);
  assert.equal(bank.balance, 879.5);
  const activeTxns = (bank.transactions || []).filter((txn: any) =>
    txn.sourceKey === `recharge-payment:${RECHARGE_KEY}` && !txn.voided);
  assert.equal(activeTxns.length, 1, '同一充值只能产生一条有效银行支出');
  assert.equal(activeTxns[0].amount, 120.5);

  const recharges = await snapshot(`recharge_record_${OWNER}`, ownerToken);
  const recharge = recharges.find((row: any) => row.key === RECHARGE_KEY);
  assert.equal(recharge.status, 'paid');
  assert.equal(recharge.bankAccountKey, BANK_KEY);

  const dailyRows = await snapshot(`daily_bookkeeping_${OWNER}`, ownerToken);
  const daily = dailyRows.find((row: any) => row.key === `bk-rech-${RECHARGE_KEY}`);
  assert.ok(daily, '确认支付后必须写入日常记账');
  assert.equal(daily.amount, 120.5);
  assert.equal(daily.isVoided, false);
  assert.equal(daily.linkedRechargeKey, RECHARGE_KEY);

  const ledgerRows = await snapshot(`general_ledger_entries_${OWNER}`, ownerToken);
  const entries = ledgerRows.filter((row: any) => row.autoSourceKey === `recharge-${RECHARGE_KEY}`);
  assert.equal(entries.length, 2, '会计账簿模式应生成一借一贷两条分录');
  assert.equal(entries.filter((row: any) => row.debitAmount === 120.5).length, 1);
  assert.equal(entries.filter((row: any) => row.creditAmount === 120.5).length, 1);
  assert.equal(entries[0].voucherNo, entries[1].voucherNo);

  const doneList = await GET('/api/print/notifications?status=all', ownerToken);
  const doneNotice = doneList.json.data.list.find((item: any) => item.id === noticeId);
  assert.equal(doneNotice.status, 'done');

  const financeList = await GET('/api/print/notifications?status=all', financeToken);
  assert.equal(
    financeList.json.data.list.some((item: any) => item.data?.type === 'recharge-paid' && item.data?.recordKey === RECHARGE_KEY),
    true,
    '确认后应给申请人生成一条已支付提醒',
  );

  const retry = await POST(`/api/print/notifications/${encodeURIComponent(noticeId)}/confirm-recharge`, {
    bankAccountKey: BANK_KEY,
    debitSubject: '销售费用',
    creditSubject: '银行存款',
  }, ownerToken);
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  assert.equal(retry.json.data.alreadyPaid, true);
  const banksAfterRetry = await snapshot(`pageData_finance_bank-account_${OWNER}`, ownerToken);
  const bankAfterRetry = banksAfterRetry.find((row: any) => row.key === BANK_KEY);
  assert.equal(
    (bankAfterRetry.transactions || []).filter((txn: any) =>
      txn.sourceKey === `recharge-payment:${RECHARGE_KEY}` && !txn.voided).length,
    1,
    '重复确认不能再次扣款',
  );
  const ledgerAfterRetry = await snapshot(`general_ledger_entries_${OWNER}`, ownerToken);
  assert.equal(
    ledgerAfterRetry.filter((row: any) => row.autoSourceKey === `recharge-${RECHARGE_KEY}`).length,
    2,
  );

  const redeliver = await POST('/api/print/notify', {
    username: FINANCE,
    title,
    body,
    data: {
      type: 'recharge',
      recordKey: RECHARGE_KEY,
      applicant: '财务申请人',
      url: `${base}/purchaser/finance/shop-management`,
    },
  }, ownerToken);
  assert.equal(redeliver.status, 200);
  const afterRedeliver = await GET('/api/print/notifications?status=all', ownerToken);
  assert.equal(
    afterRedeliver.json.data.list.find((item: any) => item.id === noticeId).status,
    'done',
    '已支付后重复投递旧审批提醒，不能重新变成待处理',
  );

  const dismissDone = await POST(`/api/print/notifications/${encodeURIComponent(noticeId)}/dismiss`, {}, financeToken);
  assert.equal(dismissDone.status, 200);
  const afterDismissDone = await GET('/api/print/notifications?status=all', ownerToken);
  assert.equal(
    afterDismissDone.json.data.list.find((item: any) => item.id === noticeId).status,
    'done',
    '已处理是终态，不能被忽略操作降级',
  );
});

test('充值撤回后再次确认支付会复用原银行流水键，不产生重复流水', async () => {
  const rechargeKey = 'rech-repay-1';
  await syncRecords(`pageData_finance_bank-account_${OWNER}`, [{
    key: BANK_KEY,
    name: '测试基本户',
    bankName: '中国银行',
    branchName: '测试支行',
    bankAccountNo: '6222000012345678',
    balance: 1000,
    status: 'active',
    transactions: [{
      key: `txn-src-recharge-payment:${rechargeKey}`,
      time: '2026-12-14 09:10:00',
      type: 'out',
      amount: 80,
      sourceKey: `recharge-payment:${rechargeKey}`,
      remark: '历史已撤回充值',
      voided: true,
    }],
  }], ownerToken, `seed-repay-bank-${Date.now()}`);
  await syncRecords(`recharge_record_${OWNER}`, [{
    key: rechargeKey,
    shopName: '打印测试店铺',
    amount: 80,
    applicant: FINANCE,
    financePerson: FINANCE,
    status: 'pending',
  }], ownerToken, `seed-repay-recharge-${Date.now()}`);
  const notify = await POST('/api/print/notify', {
    username: FINANCE,
    title: '【充值审批】打印测试店铺',
    body: '打印测试店铺 重新申请充值 ¥80.00，请及时处理',
    data: { type: 'recharge', recordKey: rechargeKey, applicant: '财务申请人' },
  }, ownerToken);
  assert.equal(notify.status, 200);

  const confirm = await POST(`/api/print/notifications/${encodeURIComponent(`recharge:${rechargeKey}`)}/confirm-recharge`, {
    bankAccountKey: BANK_KEY,
    debitSubject: '销售费用',
    creditSubject: '银行存款',
  }, financeToken);
  assert.equal(confirm.status, 200, JSON.stringify(confirm.json));

  const banks = await snapshot(`pageData_finance_bank-account_${OWNER}`, ownerToken);
  const bank = banks.find((row: any) => row.key === BANK_KEY);
  const sameSource = (bank.transactions || []).filter((txn: any) => txn.sourceKey === `recharge-payment:${rechargeKey}`);
  assert.equal(sameSource.length, 1, '再次支付应复用原流水，而不是追加第二条同来源记录');
  assert.equal(sameSource[0].voided, false);
  assert.equal(bank.balance, 920);
});

test('升级前已存在但没进收件箱的待支付充值，会在首次打开页面时补录', async () => {
  const rechargeKey = 'rech-legacy-1';
  const expiredKey = 'rech-legacy-expired-1';
  const createdAtMs = Date.now() - 5_000;
  await syncRecords(`pageData_finance_bank-account_${LEGACY}`, [{
    key: 'bank-legacy-1',
    name: '历史测试账户',
    bankName: '工商银行',
    bankAccountNo: '6222000087654321',
    balance: 500,
    status: 'active',
    transactions: [],
  }], legacyToken, `seed-legacy-bank-${Date.now()}`);
  await syncRecords(`recharge_record_${LEGACY}`, [{
    key: rechargeKey,
    shopName: '历史待充值店铺',
    amount: 66,
    applicant: LEGACY,
    financePerson: LEGACY_FIN,
    status: 'pending',
    platform: '拼多多',
    createdAt: new Date(createdAtMs).toLocaleString('zh-CN'),
    createdAtMs,
  }, {
    key: expiredKey,
    shopName: '已超时店铺',
    amount: 88,
    applicant: LEGACY,
    financePerson: LEGACY_FIN,
    status: 'pending',
    platform: '淘宝',
    createdAtMs: Date.now() - 11 * 60 * 1000,
  }], legacyToken, `seed-legacy-recharge-${Date.now()}`);

  const list = await GET('/api/print/notifications?status=pending', legacyFinanceToken);
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const notice = list.json.data.list.find((item: any) =>
    item.id === `recharge:${rechargeKey}` && item.data?.type === 'recharge');
  assert.ok(notice, '历史待支付充值应在客户端页面出现');
  assert.equal(notice.data.deadlineAt, createdAtMs + 5 * 60 * 1000);
  assert.equal(notice.data.escalateAt, createdAtMs + 60 * 1000);
  assert.equal(
    list.json.data.list.some((item: any) => item.id === `recharge:${expiredKey}`),
    false,
    '超过支付倒计时的旧记录不应再补弹提醒',
  );
  const detail = await GET(
    `/api/print/notifications/${encodeURIComponent(`recharge:${rechargeKey}`)}/detail`,
    legacyFinanceToken,
  );
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  assert.equal(detail.json.data.form.actionable, true);
  assert.equal(detail.json.data.form.fields.amount, 66);
});

test('提现任务只通知店铺负责人，主账号不接收也不可代看子账号的任务弹窗', async () => {
  const shopKey = 'shop-wd-owner-only-1';
  const notify = await POST('/api/print/notify', {
    username: FINANCE,
    title: '提现任务通知',
    body: '店铺「负责人专属测试店」有新的提现任务，请及时处理',
    data: {
      type: 'withdraw-task',
      recordKey: shopKey,
      url: `${base}/purchaser/finance/shop-management`,
    },
  }, ownerToken);
  assert.equal(notify.status, 200, JSON.stringify(notify.json));
  assert.equal(notify.json.data.sent, 0, '负责人离线时不得回退投递主账号');

  const noticeId = `withdraw-task:${shopKey}`;
  const ownerList = await GET('/api/print/notifications?status=all', ownerToken);
  const financeList = await GET('/api/print/notifications?status=all', financeToken);
  assert.equal(ownerList.status, 200);
  assert.equal(financeList.status, 200);
  assert.equal(
    ownerList.json.data.list.some((item: any) => item.id === noticeId),
    false,
    '主账号提醒列表不能显示发给店铺负责人的提现任务',
  );
  assert.equal(
    financeList.json.data.list.some((item: any) => item.id === noticeId),
    true,
    '店铺负责人必须收到自己的提现任务提醒',
  );
  const ownerDetail = await GET(`/api/print/notifications/${encodeURIComponent(noticeId)}/detail`, ownerToken);
  const ownerDismiss = await POST(`/api/print/notifications/${encodeURIComponent(noticeId)}/dismiss`, {}, ownerToken);
  assert.equal(ownerDetail.status, 404, '主账号不能打开发给子账号的提现任务详情');
  assert.equal(ownerDismiss.status, 404, '主账号不能处理发给子账号的提现任务');

  assert.equal(shouldFallbackPrintNotificationToRoot('withdraw-task', 0, OWNER, FINANCE), false);
  assert.equal(shouldFallbackPrintNotificationToRoot('recharge', 0, OWNER, FINANCE), false);
  assert.equal(shouldFallbackPrintNotificationToRoot('recharge-paid', 0, OWNER, FINANCE), false);
  assert.equal(shouldFallbackPrintNotificationToRoot('recharge-rejected', 0, OWNER, FINANCE), false);
});

test('报销进入待审核和审核通过进入待支付时，分别通知审核负责人和付款负责人', async () => {
  await store.forceUpsertDataset(
    `reimbursement_managers_${OWNER}`,
    JSON.stringify({ review: [FINANCE], payment: [STAFF] }),
    OWNER,
    Date.now(),
  );
  const reimKey = 'reim-print-1';
  await syncRecords(`reimbursement_${OWNER}`, [{
    key: reimKey,
    reimbursementNo: 'BX20261215001',
    title: '客户拜访差旅费',
    category: '差旅费',
    amount: 321.5,
    applicant: OWNER,
    applicantName: '打印提醒测试公司',
    applyDate: '2026-12-15',
    status: 'pending_review',
    updatedAt: '2026-12-15T10:00:00.000Z',
  }], ownerToken, `seed-reim-review-${Date.now()}`);

  const reviewId = `reimbursement-review:${reimKey}`;
  const reviewList = await GET('/api/print/notifications?status=pending', financeToken);
  assert.equal(reviewList.status, 200, JSON.stringify(reviewList.json));
  const reviewNotice = reviewList.json.data.list.find((item: any) => item.id === reviewId);
  assert.ok(reviewNotice, '审核负责人应收到报销待审核提醒');
  assert.equal(reviewNotice.data.type, 'reimbursement-review');
  assert.match(reviewNotice.title, /报销待审核/);
  assert.match(reviewNotice.body, /客户拜访差旅费.*321\.50/);
  assert.match(reviewNotice.data.url, /^\/finance\/reimbursement\?tab=review/);

  const staffBeforePay = await GET('/api/print/notifications?status=all', staffToken);
  assert.equal(
    staffBeforePay.json.data.list.some((item: any) => item.id === reviewId),
    false,
    '待审核阶段不应提前通知付款负责人',
  );

  const detail = await GET(`/api/print/notifications/${encodeURIComponent(reviewId)}/detail`, financeToken);
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  assert.equal(detail.json.data.form.kind, 'reimbursement-review');
  assert.equal(
    detail.json.data.form.summary.some((row: any) => row.label === '报销编号' && row.value === 'BX20261215001'),
    true,
  );
  assert.equal(
    detail.json.data.form.summary.some((row: any) => row.label === '当前状态' && row.value === '待审核'),
    true,
  );

  // 无「财务-报销」菜单权限的子账号不得绕过网页版可见性直接调审批接口（STAFF 仅负责付款）
  const auditDenied = await POST(`/api/wx/approvals/reimbursement/${reimKey}/audit`, {
    approved: true,
    comment: '越权尝试',
  }, staffToken);
  assert.equal(auditDenied.status, 403, `无菜单权限的子账号审批应被拒绝: ${JSON.stringify(auditDenied.json)}`);

  const audit = await POST(`/api/wx/approvals/reimbursement/${reimKey}/audit`, {
    approved: true,
    comment: '同意报销',
    mainCategory: '管理费用',
  }, financeToken);
  assert.equal(audit.status, 200, JSON.stringify(audit.json));

  const reviewAfterAudit = await GET('/api/print/notifications?status=all', financeToken);
  assert.equal(
    reviewAfterAudit.json.data.list.find((item: any) => item.id === reviewId)?.status,
    'done',
    '审核完成后原待审核提醒应自动收口',
  );

  const payId = `reimbursement-pay:${reimKey}`;
  const payList = await GET('/api/print/notifications?status=pending', staffToken);
  assert.equal(payList.status, 200, JSON.stringify(payList.json));
  const payNotice = payList.json.data.list.find((item: any) => item.id === payId);
  assert.ok(payNotice, '审核通过进入待支付后，付款负责人应收到提醒');
  assert.equal(payNotice.data.type, 'reimbursement-pay');
  assert.match(payNotice.title, /报销待支付/);
  assert.match(payNotice.body, /已审核通过，请及时支付/);
  assert.match(payNotice.data.url, /tab=payment/);
});

test('打印客户端弹窗设置按账号保存，关闭报销待支付后不再生成该类提醒', async () => {
  const initial = await GET('/api/print/settings', staffToken);
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  const keys = (initial.json.data.items || []).map((item: any) => item.key);
  assert.equal(keys.includes('reimbursement-review'), true);
  assert.equal(keys.includes('reimbursement-pay'), true);
  assert.equal(keys.includes('pay-request'), true);
  assert.equal(initial.json.data.settings['reimbursement-pay'], true);

  const disabled = await call('PUT', '/api/print/settings', {
    token: staffToken,
    body: { settings: { 'reimbursement-pay': false } },
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.json));
  assert.equal(disabled.json.data.settings['reimbursement-pay'], false);
  assert.equal(disabled.json.data.settings['reimbursement-review'], true, '未修改的开关应保持默认开启');

  const createAndApprove = async (recordKey: string, reimbursementNo: string) => {
    await syncRecords(`reimbursement_${OWNER}`, [{
      key: recordKey,
      reimbursementNo,
      title: '办公用品采购',
      category: '办公用品',
      amount: 98,
      applicant: OWNER,
      applicantName: '打印提醒测试公司',
      applyDate: '2026-12-15',
      status: 'pending_review',
      updatedAt: `${new Date().toISOString()}#${recordKey}`,
    }], ownerToken, `seed-reim-setting-${recordKey}-${Date.now()}`);
    const audit = await POST(`/api/wx/approvals/reimbursement/${recordKey}/audit`, {
      approved: true,
      comment: '同意',
      mainCategory: '管理费用',
    }, financeToken);
    assert.equal(audit.status, 200, JSON.stringify(audit.json));
  };

  await createAndApprove('reim-print-disabled', 'BX20261215002');
  const staffAfterDisabled = await GET('/api/print/notifications?status=all', staffToken);
  assert.equal(
    staffAfterDisabled.json.data.list.some((item: any) => item.id === 'reimbursement-pay:reim-print-disabled'),
    false,
    '关闭报销待支付后，不应再生成对应弹窗提醒',
  );

  const enabled = await call('PUT', '/api/print/settings', {
    token: staffToken,
    body: { settings: { 'reimbursement-pay': true } },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.json));
  await createAndApprove('reim-print-enabled', 'BX20261215003');
  const staffAfterEnabled = await GET('/api/print/notifications?status=all', staffToken);
  assert.equal(
    staffAfterEnabled.json.data.list.some((item: any) => item.id === 'reimbursement-pay:reim-print-enabled'),
    true,
    '重新开启后新产生的待支付报销应恢复通知',
  );

  const ownerOff = await call('PUT', '/api/print/settings', {
    token: ownerToken,
    body: { settings: { 'recharge-apply': false } },
  });
  assert.equal(ownerOff.status, 200, JSON.stringify(ownerOff.json));
  const suppressed = await POST('/api/print/notify', {
    username: OWNER,
    title: '【充值审批】开关测试店',
    body: '开关测试店 申请充值 ¥1.00，请及时处理',
    data: { type: 'recharge', recordKey: 'rech-suppressed-test' },
  }, ownerToken);
  assert.equal(suppressed.status, 200, JSON.stringify(suppressed.json));
  assert.equal(suppressed.json.data.disabled, true);
  const ownerList = await GET('/api/print/notifications?status=all', ownerToken);
  assert.equal(
    ownerList.json.data.list.some((item: any) => item.id === 'recharge:rech-suppressed-test'),
    false,
    '统一弹窗接口也必须遵守打印客户端开关',
  );
  await call('PUT', '/api/print/settings', {
    token: ownerToken,
    body: { settings: { 'recharge-apply': true } },
  });
});
