'use strict';
/**
 * 状态变更请求的 CSRF 来源校验回归护栏（node:test）
 *
 * 守护的契约：网页端会话从 localStorage 的 Bearer 改为 HttpOnly Cookie 后，
 * 「浏览器会自动携带凭证」这一事实必须被来源校验封住，否则任意第三方页面都能
 * 以登录者身份发起写操作；同时绝不能误杀不带 Origin 的存量客户端。
 *
 * 关键回归边界（四条放行进路都在生产真实在用）：
 *   - 小程序 / 打印客户端 / curl 不发 Origin，必须照常放行（否则全站写接口瘫痪）；
 *   - 携带 Bearer 的请求无法被跨站自动附加，不必再按 Origin 拒绝；
 *   - Cookie 不按端口隔离，所以同主机不同端口必须算同源（本地 3000 页面调 3001 接口）；
 *   - localhost 豁免只在本站自己被回环地址访问时成立，生产域名下必须走 CORS_ORIGINS 声明。
 */
const test = require('node:test');
const assert = require('node:assert');
const { isCsrfAllowed, isAllowedOrigin } = require('../src/middleware/security');

const PROD: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
const HOST = 'www.xns114.com';

test('核心洞：跨站来源的状态变更请求必须被拒绝', () => {
  const r = isCsrfAllowed(PROD, { method: 'POST', path: '/api/sync/dataset', host: HOST, origin: 'https://evil.example' });
  assert.equal(r.ok, false, '第三方页面带着受害者 Cookie 调写接口就是 CSRF，必须拦');
  assert.equal(r.reason, 'cross-site-origin');
});

test('同源状态变更必须放行（正常业务）', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'PUT', path: '/api/sync/dataset', host: HOST, origin: 'https://www.xns114.com' }).ok, true);
  assert.equal(isCsrfAllowed(PROD, { method: 'DELETE', path: '/api/orders/1', host: HOST, origin: 'http://www.xns114.com' }).ok, true,
    '协议不同不影响同主机判定：Cookie 本身也不按协议以外的维度隔离到端口');
});

test('同主机不同端口算同源：Cookie 不按端口隔离', () => {
  const r = isCsrfAllowed(PROD, { method: 'POST', path: '/api/sync/dataset', host: 'www.xns114.com', origin: 'https://www.xns114.com:8443' });
  assert.equal(r.ok, true, '强校端口会把同机的合法入口打掉，而端口差异并不构成 CSRF 攻击面');
});

test('携带 Bearer 时不按 Origin 拒绝：小程序与打印客户端照常工作', () => {
  const r = isCsrfAllowed(PROD, { method: 'POST', path: '/api/print/settings', host: HOST, origin: 'https://evil.example', hasBearer: true });
  assert.equal(r.ok, true, 'Bearer 不会被浏览器跨站自动附加，不存在 CSRF 可利用性');
  assert.equal(r.reason, 'bearer-not-auto-attached');
});

test('无 Origin 头必须放行：微信小程序/Electron 主进程/curl 均不发 Origin', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/auth/login', host: HOST }).ok, true);
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/sync/dataset', host: HOST, origin: '   ' }).ok, true,
    '空串与纯空白都视为非浏览器来源');
});

test('安全方法不校验来源', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'GET', path: '/api/sync/dataset', host: HOST, origin: 'https://evil.example' }).ok, true);
  assert.equal(isCsrfAllowed(PROD, { method: 'OPTIONS', path: '/api/sync/dataset', host: HOST, origin: 'https://evil.example' }).ok, true);
});

test('Origin: null 只放行打印与安装包路径，其余一律拒绝', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/print/job', host: HOST, origin: 'null' }).ok, true,
    '打印客户端（Electron file://）走不透明来源，须与 corsGuard 同口径放行');
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/sync/dataset', host: HOST, origin: 'null' }).ok, false,
    '无条件放行 null 等于向任意 sandboxed iframe 开放写权');
});

test('localhost 开发豁免，避免本地调试被拦', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: '127.0.0.1:3000', origin: 'http://localhost:3005' }).ok, true);
  // 裸 Host 头带尾随端口时必须只按主机名比对，否则拿不到 req.hostname 的兜底路径会误判跨站
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: 'www.xns114.com:3000', origin: 'https://www.xns114.com' }).ok, true);
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: '[::1]:3000', origin: 'http://localhost:3005' }).ok, true,
    '中括号 IPv6 不能被当成端口切坏');
});

test('生产域名下 localhost 不再无条件豁免：防本机其它页面借用会话', () => {
  const r = isCsrfAllowed(PROD, { method: 'POST', path: '/api/sync/dataset', host: HOST, origin: 'http://localhost:3005' });
  assert.equal(r.ok, false, '本站不是回环地址时，受害者机器上任一本地页面都能拿 localhost 当来源发起写操作');
  assert.equal(r.reason, 'cross-site-origin');
  // 确实需要这种调试入口时，必须显式写进白名单
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', CORS_ORIGINS: 'http://localhost:3005' };
  assert.equal(isCsrfAllowed(env, { method: 'POST', path: '/api/sync/dataset', host: HOST, origin: 'http://localhost:3005' }).ok, true);
});

test('CORS 侧同口径：不得向本机页面反射生产域名的 Allow-Origin', () => {
  const prev = { env: process.env.NODE_ENV, any: process.env.CORS_ALLOW_ANY, list: process.env.CORS_ORIGINS };
  process.env.NODE_ENV = 'production';
  delete process.env.CORS_ALLOW_ANY;
  delete process.env.CORS_ORIGINS;
  try {
    const req = (host: string, path = '/api/orders'): any => ({ path, hostname: host, headers: { host } });
    assert.equal(isAllowedOrigin('http://localhost:3005', req('www.xns114.com')), false,
      '公网域名下不得把 Access-Control-Allow-Origin 反射给本机页面');
    assert.equal(isAllowedOrigin('http://localhost:3005', req('127.0.0.1')), true,
      '本地/自建实例仍按开发豁免放行');
    assert.equal(isAllowedOrigin('https://evil.example', req('www.xns114.com')), false);
    assert.equal(isAllowedOrigin('https://app.example', { path: '/api/orders', hostname: 'www.xns114.com', headers: { host: 'www.xns114.com' } } as any), false,
      '未配白名单的第三方域名一律不反射');
  } finally {
    if (prev.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev.env;
    if (prev.any === undefined) delete process.env.CORS_ALLOW_ANY; else process.env.CORS_ALLOW_ANY = prev.any;
    if (prev.list === undefined) delete process.env.CORS_ORIGINS; else process.env.CORS_ORIGINS = prev.list;
  }
});

test('CORS_ORIGINS 白名单命中即放行', () => {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', CORS_ORIGINS: 'https://partner.example,https://app.example/' };
  assert.equal(isCsrfAllowed(env, { method: 'POST', path: '/api/market/order', host: HOST, origin: 'https://partner.example' }).ok, true);
  assert.equal(isCsrfAllowed(env, { method: 'POST', path: '/api/market/order', host: HOST, origin: 'https://app.example' }).ok, true,
    '白名单里的尾斜杠应被忽略');
});

test('非生产环境与应急开关保持宽松，与 isAllowedOrigin 同口径', () => {
  assert.equal(isCsrfAllowed({ NODE_ENV: 'development' }, { method: 'POST', path: '/api/orders', host: HOST, origin: 'https://evil.example' }).ok, true);
  assert.equal(isCsrfAllowed({ NODE_ENV: 'production', CORS_ALLOW_ANY: '1' }, { method: 'POST', path: '/api/orders', host: HOST, origin: 'https://evil.example' }).ok, true);
});

test('畸形 Origin 直接拒绝，不因解析失败而回退放行', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: HOST, origin: 'https://' }).ok, false);
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: HOST, origin: 'javascript:alert(1)' }).ok, false);
});

test('来源大小写与首尾空白不影响判定', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: HOST, origin: 'HTTPS://WWW.XNS114.COM' }).ok, true);
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: HOST, origin: ' https://evil.example ' }).ok, false);
});

test('本站 host 缺失时不放宽：仍按跨站拒绝', () => {
  assert.equal(isCsrfAllowed(PROD, { method: 'POST', path: '/api/orders', host: '', origin: 'https://evil.example' }).ok, false,
    '拿不到本站主机名不能当成同源，否则伪造 Host 即可绕过');
});
