// 本机设备凭证持久化单测（登录频繁弹验证码的回归护栏）：
// 核心不变量是「凭证只要有一份真正落盘就算成功，且下次必须读得回来」——
// 早期只写 localStorage，配额写满时静默失败，于是同一台电脑同一个浏览器隔天又要短信验证。
export {};

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
// storageQuota 在模块加载时就捕获了原生 setItem（见其 originalSetItem），
// 因此打桩必须早于 require，且每个用例前重置模块注册表，否则桩子对 safeSetItem 无效
const REAL_SET_ITEM = Storage.prototype.setItem;
const USERS = ['alice', 'bob', 'carol', 'a', 'a.b'];
// 本仓库未装 @types/jest（见 src/types/jest-globals.d.ts），这里不用 jest.spyOn，
// 直接包一层 document.cookie 的访问器来控制“Cookie 能不能写”
const COOKIE_DESC = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')
  || Object.getOwnPropertyDescriptor(document, 'cookie')!;
let cookieDisabled = false;
Object.defineProperty(document, 'cookie', {
  configurable: true,
  get(this: Document) { return (COOKIE_DESC.get as any).call(this); },
  set(this: Document, v: string) { if (!cookieDisabled) (COOKIE_DESC.set as any).call(this, v); },
});

const readCookie = (username: string) => {
  const name = `login_dt_${encodeURIComponent(username)}`;
  const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
  return m ? m[1] : '';
};

/** 只让设备凭证键写不进（模拟 localStorage 被业务数据占满后的定向失败） */
const makeDeviceKeyUnwritable = () => {
  Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
    if (String(key).startsWith('login_device_token_')) throw new Error('QuotaExceededError: simulated');
    return REAL_SET_ITEM.call(this, key, value);
  } as any;
};

beforeEach(() => {
  jest.resetModules();
});

afterEach(() => {
  cookieDisabled = false;
  Storage.prototype.setItem = REAL_SET_ITEM as any;
  localStorage.clear();
  // 清掉 Cookie 副本，避免用例串味
  USERS.forEach((u) => { document.cookie = `login_dt_${encodeURIComponent(u)}=; path=/; max-age=0`; });
});

describe('deviceTrust 设备凭证双写', () => {
  it('正常情况双写 localStorage 与 Cookie，读取以 localStorage 为准', () => {
    const { saveDeviceToken, getDeviceToken } = require('../deviceTrust');
    expect(saveDeviceToken('alice', TOKEN_A)).toBe(true);
    expect(localStorage.getItem('login_device_token_alice')).toBe(TOKEN_A);
    expect(readCookie('alice')).toBe(TOKEN_A);
    expect(getDeviceToken('alice')).toBe(TOKEN_A);
  });

  it('localStorage 写不进时仍算落盘成功：Cookie 副本可跨清理存活', () => {
    makeDeviceKeyUnwritable();
    const { saveDeviceToken } = require('../deviceTrust');
    expect(saveDeviceToken('alice', TOKEN_A)).toBe(true);
    expect(localStorage.getItem('login_device_token_alice')).toBeNull();
    expect(readCookie('alice')).toBe(TOKEN_A);
  });

  it('两份都落不下去时如实返回 false，绝不谎报「已记住本机」', () => {
    makeDeviceKeyUnwritable();
    cookieDisabled = true; // 模拟浏览器禁用 Cookie
    const { saveDeviceToken } = require('../deviceTrust');
    expect(saveDeviceToken('alice', TOKEN_A)).toBe(false);
  });

  it('localStorage 被清后能从 Cookie 回落并回填', () => {
    const { saveDeviceToken, getDeviceToken } = require('../deviceTrust');
    saveDeviceToken('alice', TOKEN_A);
    localStorage.clear();
    expect(getDeviceToken('alice')).toBe(TOKEN_A);
    // 读到 Cookie 后回填 localStorage，避免每次都走 Cookie 分支
    expect(localStorage.getItem('login_device_token_alice')).toBe(TOKEN_A);
  });

  it('两份都没有时返回空串（交由调用方走短信验证，不在本机自造可信）', () => {
    const { getDeviceToken } = require('../deviceTrust');
    expect(getDeviceToken('alice')).toBe('');
  });

  it('拒绝畸形凭证：非十六进制、过短、超长都不落盘', () => {
    const { saveDeviceToken } = require('../deviceTrust');
    ['short', 'Z'.repeat(64), '', null, undefined, TOKEN_A + 'c'.repeat(200)].forEach((bad) => {
      expect(saveDeviceToken('alice', bad as any)).toBe(false);
    });
    expect(localStorage.getItem('login_device_token_alice')).toBeNull();
    expect(readCookie('alice')).toBe('');
  });

  it('按账号隔离：同一浏览器登录两个账号不会互串凭证', () => {
    const { saveDeviceToken, getDeviceToken } = require('../deviceTrust');
    saveDeviceToken('alice', TOKEN_A);
    saveDeviceToken('bob', TOKEN_B);
    expect(getDeviceToken('alice')).toBe(TOKEN_A);
    expect(getDeviceToken('bob')).toBe(TOKEN_B);
    expect(getDeviceToken('carol')).toBe('');
  });

  it('账号名含特殊字符时 Cookie 仍能精确匹配（不得前缀误命中）', () => {
    const { saveDeviceToken, getDeviceToken } = require('../deviceTrust');
    saveDeviceToken('a', TOKEN_A);
    saveDeviceToken('a.b', TOKEN_B);
    localStorage.removeItem('login_device_token_a.b');
    expect(getDeviceToken('a.b')).toBe(TOKEN_B); // 回落 Cookie 精确键
    expect(getDeviceToken('a')).toBe(TOKEN_A);
  });
});
