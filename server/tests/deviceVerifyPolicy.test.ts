'use strict';
/**
 * 新设备验证策略回归护栏（node:test）
 *
 * 守护两条不可退让的契约：
 *   A. 生产机（已配置阿里云短信四键）必须始终要求新设备验证 —— 测试机免验证不得外溢到生产；
 *   B. 生产机即使短信配置意外丢失，只要设了 DEVICE_VERIFY_STRICT=true 也必须要求验证，
 *      否则客户端拿到 required=false 后根本不会调 /send-device-code，那道 503 硬锁成为不可达代码。
 * 两台服务器的 NODE_ENV 都是 production，环境差异只能由服务端配置表达，故用表驱动穷举组合。
 */
const test = require('node:test');
const assert = require('node:assert');
const { resolveDeviceVerifyPolicy } = require('../src/routes/sms.routes');

/** 造一份最小 env，只关心三个开关 */
const envOf = (nodeEnv: string, opts: { verify?: string; strict?: string } = {}) => {
  const env: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv };
  if (opts.verify !== undefined) env.DEVICE_VERIFY = opts.verify;
  if (opts.strict !== undefined) env.DEVICE_VERIFY_STRICT = opts.strict;
  return env;
};

test('生产机已配置短信：必须要求新设备验证（与新增策略端点前逐字一致）', () => {
  const p = resolveDeviceVerifyPolicy(envOf('production'), true);
  assert.equal(p.required, true, '生产配了短信却免验证，测试机的豁免外溢到了生产');
  assert.equal(p.reason, '');
});

test('生产机已配置短信 + 显式 DEVICE_VERIFY=false：显式关闭优先（运维逃生阀）', () => {
  const p = resolveDeviceVerifyPolicy(envOf('production', { verify: 'false' }), true);
  assert.equal(p.required, false);
  assert.match(p.reason, /DEVICE_VERIFY=false/);
});

test('测试机未配置短信（生产 NODE_ENV）：按既有契约回退免验证，否则无手机号账号被锁死', () => {
  const p = resolveDeviceVerifyPolicy(envOf('production'), false);
  assert.equal(p.required, false);
  assert.match(p.reason, /未配置短信/);
});

test('生产机未配短信但设了 DEVICE_VERIFY_STRICT=true：必须仍要求验证（宁锁定不放开）', () => {
  const p = resolveDeviceVerifyPolicy(envOf('production', { strict: 'true' }), false);
  assert.equal(p.required, true, 'STRICT 被策略端点绕过，503 硬锁退化为不可达代码');
});

test('STRICT=true 但短信已配置：验证要求不变，且不得因 STRICT 关闭豁免能力', () => {
  const p = resolveDeviceVerifyPolicy(envOf('production', { strict: 'true' }), true);
  assert.equal(p.required, true);
});

test('本地开发（NODE_ENV 非 production）未配短信：免验证，不受 STRICT 影响', () => {
  assert.equal(resolveDeviceVerifyPolicy(envOf('development'), false).required, false);
  assert.equal(resolveDeviceVerifyPolicy(envOf('development', { strict: 'true' }), false).required, false);
});

test('开关取值大小写与空格鲁棒：FALSE / True 等写法按语义生效', () => {
  assert.equal(resolveDeviceVerifyPolicy(envOf('production', { verify: ' FALSE ' }), true).required, false);
  assert.equal(resolveDeviceVerifyPolicy(envOf('production', { strict: 'TRUE' }), false).required, true);
  // 非约定值不得被当作生效，避免误写 0/no 就把生产安全门放开
  assert.equal(resolveDeviceVerifyPolicy(envOf('production', { verify: '0' }), true).required, true);
  assert.equal(resolveDeviceVerifyPolicy(envOf('production', { strict: 'yes' }), false).required, false);
});
