'use strict';
/**
 * 会话 Cookie 的 Secure 判定回归护栏（node:test）
 *
 * 守护的契约：Secure 只能来自「本次请求实际是否走 HTTPS」，不得来自 NODE_ENV。
 * 事故原型：网页端会话改为 Cookie-only 后，测试机（NODE_ENV=production 但只有 HTTP 入口）
 * 收到带 Secure 的 Set-Cookie 被浏览器直接丢弃，导致登录成功却无任何凭证，
 * 后续接口 401 → 前端清会话跳 /login，表现为「登录后立马被弹回登录页」。
 * 同时须保证生产（HTTPS）仍下发 Secure，安全语义不因修复而下降。
 */
const test = require('node:test');
const assert = require('node:assert');
const { resolveCookieSecure } = require('../src/utils/sessionCookie');

const envOf = (nodeEnv: string, cookieSecure?: string) => {
  const env: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv };
  if (cookieSecure !== undefined) env.COOKIE_SECURE = cookieSecure;
  return env;
};

test('测试机真实组合：NODE_ENV=production 且走 HTTP，必须不下发 Secure', () => {
  assert.equal(
    resolveCookieSecure(envOf('production'), false),
    false,
    '按 NODE_ENV 判 Secure 会让 HTTP 站点丢掉会话 Cookie，登录后立马被弹回登录页'
  );
});

test('生产机走 HTTPS：必须仍然下发 Secure', () => {
  assert.equal(
    resolveCookieSecure(envOf('production'), true),
    true,
    '修复丢 Cookie 问题时不能顺带把生产的 Secure 语义降级'
  );
});

test('开发环境 HTTP：不下发 Secure（本地可登录）', () => {
  assert.equal(resolveCookieSecure(envOf('development'), false), false);
});

test('显式 COOKIE_SECURE=true 时即使 HTTP 也强制 Secure（fail-safe 到更安全）', () => {
  assert.equal(resolveCookieSecure(envOf('production', 'true'), false), true);
});

test('显式 COOKIE_SECURE=false 时即使 HTTPS 也关闭（内网/临时排障可用）', () => {
  assert.equal(resolveCookieSecure(envOf('production', 'false'), true), false);
});

test('覆盖值大小写与首尾空格鲁棒', () => {
  assert.equal(resolveCookieSecure(envOf('production', '  TRUE  '), false), true);
  assert.equal(resolveCookieSecure(envOf('production', 'False'), true), false);
});

test('覆盖值写错（0/yes/空串）时不得生效，回落按实际协议判定', () => {
  assert.equal(resolveCookieSecure(envOf('production', '0'), true), true);
  assert.equal(resolveCookieSecure(envOf('production', 'yes'), false), false);
  assert.equal(resolveCookieSecure(envOf('production', ''), false), false);
});
