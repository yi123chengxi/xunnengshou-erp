import { Router, Request, Response } from 'express';
import crypto from 'crypto';

import { verifyJWT } from './auth.routes';
const router = Router();
// 安全加固：全路由强制 JWT（历史匿名可读写的遗留接口面）
router.use(verifyJWT);

// ============ 聚水潭开放平台配置（凭据仅从环境变量读取，绝不再硬编码默认值） ============
// P1 任务12：删除源码内置的沙箱 appKey/appSecret/access_token 默认值——内置值随仓库泄露即等同凭据外泄，
// 且会把“未配置”误当“已配置”而用内置 Token 出站。未配置时相关接口一律 503，绝不回退内置凭据。网关地址非机密，保留默认便于联调。
const JST_SERVER_URL = process.env.JST_SERVER_URL || 'https://dev-api.jushuitan.com';
const JST_OPENWEB_URL = process.env.JST_OPENWEB_URL || 'https://openweb.jushuitan.com';
const JST_APP_KEY = String(process.env.JST_APP_KEY || '');
const JST_APP_SECRET = String(process.env.JST_APP_SECRET || '');
const JST_ACCESS_TOKEN = String(process.env.JST_ACCESS_TOKEN || '');
// appKey + appSecret 齐全才算已配置（签名依赖二者）
const jstConfigured = (): boolean => !!(JST_APP_KEY && JST_APP_SECRET);

// 兼容 Node18+ 全局 fetch
const doFetch: any = (globalThis as any).fetch;

// ============ 签名算法（与聚水潭开放平台一致） ============
// 规则：参数名 ASCII 升序排序，拼接 secret + key1 + value1 + key2 + value2 ...，MD5 32位小写
function jstSign(params: Record<string, string>, secret: string): string {
  const keys = Object.keys(params).sort();
  let s = secret;
  for (const k of keys) {
    const v = params[k];
    if (k && v) s += k + v;
  }
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function nowSec(): string {
  return String(Math.floor(Date.now() / 1000));
}

// 表单编码 POST
async function postForm(url: string, params: Record<string, string>): Promise<any> {
  const body = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text, status: res.status }; }
}

// ============ 接口 ============

// 返回当前配置（供前端展示，secret 打码）
router.get('/config', (_req: Request, res: Response) => {
  const configured = jstConfigured();
  res.json({
    code: 200,
    data: {
      configured,
      serverUrl: JST_SERVER_URL,
      openWebUrl: JST_OPENWEB_URL,
      // 未配置时不回显任何 appKey/secret；已配置时 appKey 非机密可回显，secret 仅打码
      appKey: configured ? JST_APP_KEY : '',
      appSecretMasked: configured ? (JST_APP_SECRET.slice(0, 6) + '******' + JST_APP_SECRET.slice(-4)) : '',
      hasDefaultToken: !!JST_ACCESS_TOKEN,
      env: configured ? '已配置' : '未配置(需在 server/.env 设置 JST_APP_KEY/JST_APP_SECRET)',
    },
  });
});

// 生成业务授权 URL（商家登录授权后回调返回 code）
router.post('/authUrl', (req: Request, res: Response) => {
  if (!jstConfigured()) { res.status(503).json({ code: 503, message: '未配置聚水潭凭据（JST_APP_KEY/JST_APP_SECRET）' }); return; }
  try {
    const state = req.body?.state || 'factory-erp';
    const params: Record<string, string> = {
      app_key: JST_APP_KEY,
      timestamp: nowSec(),
      charset: 'utf-8',
      state,
    };
    params.sign = jstSign(params, JST_APP_SECRET);
    const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    res.json({ code: 200, data: { url: `${JST_OPENWEB_URL}/auth?${qs}` } });
  } catch (e: any) {
    res.status(500).json({ code: 500, message: e.message });
  }
});

// 用授权 code 换取 access_token
router.post('/token', async (req: Request, res: Response) => {
  if (!jstConfigured()) { res.status(503).json({ code: 503, message: '未配置聚水潭凭据（JST_APP_KEY/JST_APP_SECRET）' }); return; }
  try {
    const { code } = req.body || {};
    if (!code) return res.status(400).json({ code: 400, message: '缺少授权 code' });
    const params: Record<string, string> = {
      app_key: JST_APP_KEY,
      timestamp: nowSec(),
      grant_type: 'authorization_code',
      charset: 'utf-8',
      code,
    };
    params.sign = jstSign(params, JST_APP_SECRET);
    const data = await postForm(`${JST_SERVER_URL}/openWeb/auth/accessToken`, params);
    res.json({ code: 200, data });
  } catch (e: any) {
    res.status(500).json({ code: 500, message: e.message });
  }
});

// 通用业务接口代理：{ path, biz, accessToken }
router.post('/call', async (req: Request, res: Response) => {
  if (!jstConfigured()) { res.status(503).json({ code: 503, message: '未配置聚水潭凭据（JST_APP_KEY/JST_APP_SECRET）' }); return; }
  try {
    const { path, biz, accessToken } = req.body || {};
    if (!path) return res.status(400).json({ code: 400, message: '缺少接口路径 path' });
    // SSRF 加固：path 必须是单斜杠开头的相对路径，禁止 //host、\、@ 等改写目标主机与 .. 穿越
    if (typeof path !== 'string' || !/^\/[^/\\@]/.test(path) || path.includes('..')) {
      return res.status(400).json({ code: 400, message: 'path 非法：仅允许 / 开头的聚水潭接口路径' });
    }
    // P1 任务12：未传 accessToken 且服务端未配置 JST_ACCESS_TOKEN 时 503，绝不用内置 Token
    const tok = String(accessToken || JST_ACCESS_TOKEN || '');
    if (!tok) return res.status(503).json({ code: 503, message: '缺少 access_token（未传入且服务端未配置 JST_ACCESS_TOKEN）' });
    const bizStr = typeof biz === 'string' ? biz : JSON.stringify(biz || {});
    const params: Record<string, string> = {
      app_key: JST_APP_KEY,
      access_token: tok,
      timestamp: nowSec(),
      version: '2',
      charset: 'utf-8',
      biz: bizStr,
    };
    params.sign = jstSign(params, JST_APP_SECRET);
    const data = await postForm(`${JST_SERVER_URL}${path}`, params);
    res.json({ code: 200, data });
  } catch (e: any) {
    res.status(500).json({ code: 500, message: e.message });
  }
});

export default router;
