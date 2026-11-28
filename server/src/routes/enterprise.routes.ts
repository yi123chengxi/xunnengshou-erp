/**
 * 企业认证路由（三要素核验 + 法人活体刷脸，服务端权威）
 *
 * POST /api/sms 同风格限频+配额控成本，但身份强制 JWT（安全加固：认证提交/刷脸/撤销
 *   均能改写企业权威状态，匿名可调属 P1 风险面；客户端调用侧已同步补 Bearer 头）：
 *   POST /verify          { username, companyName, creditCode, legalPerson, idCard } 提交认证
 *   GET  /status?username=              单账号认证状态（徽章展示）
 *   POST /status-batch    { usernames } 批量状态（对账单/列表徽章）
 *   POST /recheck         { username }  立即复核（开发者后台/事件触发）
 *   POST /revoke          { username, reason } 撤销认证（开发者后台）
 *   POST /face/init       { username }  发起法人刷脸（InitFaceVerify → CertifyId+CertifyUrl）
 *   POST /face/describe   { username, certifyId } 查询刷脸结果（DescribeFaceVerify）
 *
 * 认证状态机：三要素通过 → pending（待刷脸）→ 刷脸通过（Passed=T）→ certified。
 * 控费：certified 同三要素 24h 内直接返回；pending 同要素不重复调三要素接口；
 *       face/init 10 分钟内复用同一 CertifyId（InitFaceVerify 按次计费，30 分钟有效期）；失败 3 次/天、间隔 60s。
 */
import { Router, Request, Response } from 'express';
import { verifyThreeElements, getEnterpriseConfig, testEnterpriseConfig, isInternalHost } from '../services/enterpriseVerify';
import { initFaceVerify, describeFaceVerify } from '../services/aliyunFaceVerify';
import { store } from '../database/store';
import { resolveCompanyRoot } from '../services/storageUsage';
import { verifyJWT, requireDev, requireSelfOrDev } from './auth.routes';
import { businessDateDash } from '../utils/businessDate';

const router = Router();
// 安全加固：企业认证状态机写入须登录（调用侧 EnterpriseCertModal/DevIntegrationSettings 已带 Bearer）
router.use(verifyJWT);

const nowStr = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const maskCode = (code: string) => (code && code.length >= 8 ? `${code.slice(0, 4)}********${code.slice(-4)}` : code);
const maskIdCard = (s: string) => (s && s.length >= 8 ? `${s.slice(0, 3)}********${s.slice(-4)}` : s);
// 密钥脱敏：仅回显首尾各 2 位，不回明文
const maskSecret = (s: string) => (s && s.length >= 4 ? `${s.slice(0, 2)}****${s.slice(-2)}` : (s ? '****' : ''));

// 目标账号解析：dev 可指定他人，其余一律取令牌本人（防越权操作他人认证状态）
const targetUsername = (req: Request): string => {
  const me = (req as any).user as { username?: string; role?: string } | undefined;
  if (me?.role === 'dev') return String(req.body?.username || '').trim();
  return String(me?.username || '').trim();
};

// SSRF 防护：apiUrl 必须 https 且不得指向回环/内网/云元数据地址（防改配置后服务端 fetch 打内网）
const assertSafeApiUrl = (apiUrl: string): string | null => {
  if (!apiUrl) return null;
  let u: URL;
  try { u = new URL(apiUrl); } catch { return '接口地址格式不正确'; }
  if (u.protocol !== 'https:') return '接口地址必须使用 https://';
  // 复用出站防护的内网识别（含 169.254.169.254/100.100.100.200 元数据、IPv6 回环/ULA/链路本地等）；
  // 保存期为同步字符串校验，真正 fetch 前还会在 enterpriseVerify 做 DNS 解析级二次校验并禁跟随重定向
  if (isInternalHost(u.hostname)) return '接口地址不得指向内网/回环/云元数据地址';
  return null;
};

// certifyId ↔ 发起账号 绑定（内存 + system_settings 持久化），防重放自己的 certifyId 去认证他人账号
const faceCertifyOwner = new Map<string, string>();
const CERTIFY_BIND_PREFIX = 'enterprise_face_certify_';
const bindCertify = (certifyId: string, username: string) => {
  faceCertifyOwner.set(certifyId, username);
  store.setSetting(CERTIFY_BIND_PREFIX + certifyId, username).catch(() => { /* ignore */ });
};
const certifyOwnerOf = async (certifyId: string): Promise<string> => {
  const mem = faceCertifyOwner.get(certifyId);
  if (mem) return mem;
  try {
    const v = await store.getSetting(CERTIFY_BIND_PREFIX + certifyId);
    if (v) { faceCertifyOwner.set(certifyId, v); return v; }
  } catch { /* ignore */ }
  return '';
};

interface CertRow {
  username: string; company_name: string; credit_code: string; legal_person: string; id_card: string;
  status: string; fail_reason: string; check_result: string; attempts: number;
  verified_at: string; last_verify_at: string; last_check_at: string; face_certify_id: string;
  last_change_at: string;
}

// 变更认证限制：已认证企业每 365 天仅可申请变更一次（受理变更申请时落时间戳）
const CHANGE_INTERVAL_MS = 365 * 24 * 3600_000;
const dayStr = (t: number) => businessDateDash(t);

const verifyThrottle = new Map<string, { last: number; day: string; fails: number }>();
// 限频策略：连续失败达 COOLDOWN_AFTER_FAILS 次后才冷却 COOLDOWN_MS（此前可立即重试）；每日失败上限 DAILY_FAIL_MAX 作配额保护
const COOLDOWN_AFTER_FAILS = 3;
const COOLDOWN_MS = 60_000;
const DAILY_FAIL_MAX = 10;

function publicView(r: CertRow) {
  return {
    username: r.username,
    status: r.status,
    companyName: r.company_name,
    creditCodeMasked: maskCode(r.credit_code),
    legalPerson: r.legal_person,
    idCardMasked: maskIdCard(r.id_card),
    verifiedAt: r.verified_at,
    lastCheckAt: r.last_check_at,
    lastChangeAt: r.last_change_at,
    checkResult: r.check_result,
    failReason: r.fail_reason,
  };
}

/** P0 任务7：认证徽章视图（非本租户/非 dev 可见）——只回状态与企业名等公开信息，
 *  绝不含法人姓名/身份证/失败原因/核验结果等 PII */
function badgeView(r: CertRow) {
  return {
    username: r.username,
    status: r.status,
    companyName: r.company_name,
    creditCodeMasked: maskCode(r.credit_code),
    verifiedAt: r.verified_at,
  };
}

/** P0 任务7：认证信息可见级别——full=本人/本租户（主账号或子账号）/开发者，可看全部含 PII；
 *  badge=其他（含合作方），仅公开徽章。杜绝任意登录者读取他人法人·身份证·核验详情 */
async function certVisibility(req: Request, target: string): Promise<'full' | 'badge'> {
  const me = (req as any).user as { username?: string; role?: string; owner?: string } | undefined;
  if (!me) return 'badge';
  if (me.role === 'dev') return 'full';
  const t = String(target || '').trim();
  if (!t) return 'badge';
  if (t === me.username) return 'full';
  const myRoot = String(me.owner || me.username || '');
  if (t === myRoot) return 'full';
  const targetRoot = await resolveCompanyRoot(t).catch(() => t);
  return targetRoot === myRoot ? 'full' : 'badge';
}

router.post('/verify', async (req: Request, res: Response) => {
  try {
    // P0 任务7：目标账号严格由 JWT 推导——dev 可指定他人；普通用户只能为本人提交，
    // body.username 指向他人/他司账号一律 403（杜绝越权改写、覆盖他人企业认证状态机）
    const me = (req as any).user as { username?: string; role?: string } | undefined;
    const requested = String(req.body?.username || '').trim();
    let username: string;
    if (me?.role === 'dev') {
      username = requested || String(me?.username || '');
    } else {
      if (requested && requested !== String(me?.username || '')) {
        res.status(403).json({ code: 403, message: '无权为其他账号提交企业认证' }); return;
      }
      username = String(me?.username || '');
    }
    const companyName = String(req.body?.companyName || '').trim();
    const creditCode = String(req.body?.creditCode || '').trim();
    const legalPerson = String(req.body?.legalPerson || '').trim();
    const idCard = String(req.body?.idCard || '').trim().toUpperCase();
    if (!username) { res.json({ code: 400, message: '缺少账号信息' }); return; }
    if (!companyName || !creditCode || !legalPerson) { res.json({ code: 400, message: '企业名称、统一社会信用代码、法人姓名均需填写' }); return; }
    if (!/^\d{17}[\dX]$/.test(idCard)) { res.json({ code: 400, message: '法人身份证号格式不正确（18 位）' }); return; }

    const sameProfile = (r: CertRow) => r.company_name === companyName && r.credit_code === creditCode && r.legal_person === legalPerson && r.id_card === idCard;

    // 待刷脸短路（优先于限频）：同三要素+身份证且仍在 pending → 不重复调三要素接口，直接引导刷脸
    const exist0 = await store.getCert(username) as CertRow | undefined;
    if (exist0 && exist0.status === 'pending' && sameProfile(exist0)) {
      res.json({ code: 0, data: { ...publicView(exist0), cached: true }, message: '三要素已核验通过，请继续完成法人刷脸' });
      return;
    }

    // 年度变更限制：已认证企业提交的三要素/身份证与在册不同即为变更申请，365 天内仅受理一次
    const isChangeApply = !!exist0 && exist0.status === 'certified' && !sameProfile(exist0);
    if (isChangeApply && exist0!.last_change_at) {
      // 落库为 UTC 字符串（nowStr），解析须补 Z 后缀按 UTC 读回，否则东八区会偏差一天
      const lastTs = new Date(exist0!.last_change_at.replace(' ', 'T') + 'Z').getTime();
      const nextTs = lastTs + CHANGE_INTERVAL_MS;
      if (Date.now() < nextTs) {
        res.json({ code: 429, message: `企业认证信息每年仅可变更一次：上次变更 ${dayStr(lastTs)}，请于 ${dayStr(nextTs)} 后再申请` });
        return;
      }
    }

    // 限频：前 3 次失败可立即重试；连续 3 次未通过后冷却 60 秒；每日失败上限作配额保护
    const day = businessDateDash();
    const now = Date.now();
    const th = verifyThrottle.get(username);
    const failsToday = th && th.day === day ? th.fails : 0;
    if (th && failsToday >= COOLDOWN_AFTER_FAILS && now - th.last < COOLDOWN_MS) { res.json({ code: 429, message: `已连续 ${COOLDOWN_AFTER_FAILS} 次核验未通过，请 60 秒后再试` }); return; }
    if (failsToday >= DAILY_FAIL_MAX) { res.json({ code: 429, message: '今日核验失败次数已达上限，请明天再试' }); return; }

    // 控费缓存：已认证且同三要素（含身份证）24h 内 → 直接返回，不重复调接口
    const exist = await store.getCert(username) as CertRow | undefined;
    if (exist && exist.status === 'certified' && sameProfile(exist)
      && exist.last_verify_at && Date.now() - new Date(exist.last_verify_at.replace(' ', 'T')).getTime() < 24 * 3600_000) {
      res.json({ code: 0, data: { ...publicView(exist), cached: true }, message: '该企业已完成认证' });
      return;
    }

    const r = await verifyThreeElements({ companyName, creditCode, legalPerson });
    // 失败计数：核验通过则清零（恢复可立即重试）；未通过则累加（达 3 次触发 60 秒冷却）
    verifyThrottle.set(username, { last: now, day, fails: r.ok && r.matched ? 0 : failsToday + 1 });

    if (r.ok && r.matched) {
      const ts = nowStr();
      // 三要素通过 → pending（待法人刷脸）；刷脸通过后由 face/describe 置为 certified
      await store.upsertCert({
        username, company_name: companyName, credit_code: creditCode, legal_person: legalPerson, id_card: idCard,
        status: 'pending', fail_reason: '等待法人刷脸认证', check_result: r.devMode ? 'devMode' : 'match', attempts: 0,
        verified_at: exist && exist.status === 'certified' ? exist.verified_at : '', last_verify_at: ts, last_check_at: ts,
        // 变更申请受理即占用年度变更名额；非变更（首次/异常重认证）保留原时间戳
        last_change_at: isChangeApply ? ts : (exist?.last_change_at || ''),
      });
      const row = await store.getCert(username) as CertRow;
      res.json({ code: 0, data: publicView(row), message: '三要素核验通过，请完成法人刷脸认证' });
      return;
    }
    // 核验不通过：记录失败原因；已有认证不立即撤销（以巡检/复核为准）
    if (r.ok) {
      if (exist) {
        await store.upsertCert({
          username: exist.username, company_name: companyName, credit_code: creditCode, legal_person: legalPerson, id_card: idCard,
          status: exist.status, fail_reason: r.message || '三要素不一致', check_result: r.reason || 'mismatch', attempts: exist.attempts + 1,
          verified_at: exist.verified_at, last_verify_at: nowStr(), last_check_at: exist.last_check_at,
          last_change_at: exist.last_change_at || '',
        });
      }
      res.json({ code: 400, message: r.message || '三要素与工商登记信息不一致，请核对后重试' });
      return;
    }
    res.json({ code: 500, message: r.message || '核验服务暂时不可用，请稍后重试' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/status', async (req: Request, res: Response) => {
  try {
    const username = String(req.query.username || '').trim();
    if (!username) { res.json({ code: 400, message: '缺少 username' }); return; }
    const row = await store.getCert(username) as CertRow | undefined;
    if (!row) { res.json({ code: 0, data: null }); return; }
    // P0 任务7：仅本人/本租户/dev 可见完整认证信息（含法人·身份证·核验详情）；其他（含合作方）仅公开徽章
    const vis = await certVisibility(req, username);
    res.json({ code: 0, data: vis === 'full' ? publicView(row) : badgeView(row) });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/status-batch', async (req: Request, res: Response) => {
  try {
    const usernames: string[] = Array.isArray(req.body?.usernames) ? req.body.usernames.map((x: any) => String(x || '').trim()).filter(Boolean) : [];
    const map: Record<string, any> = {};
    for (const u of usernames.slice(0, 200)) {
      const row = await store.getCert(u) as CertRow | undefined;
      // P0 任务7：逐个按可见级别返回——非本人/本租户/dev 只给公开徽章，杜绝批量枚举全站法人·身份证信息
      if (row) map[u] = (await certVisibility(req, u)) === 'full' ? publicView(row) : badgeView(row);
    }
    res.json({ code: 0, data: { map } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/recheck', requireSelfOrDev, async (req: Request, res: Response) => {
  try {
    const username = targetUsername(req);
    const row = await store.getCert(username) as CertRow | undefined;
    if (!row) { res.json({ code: 404, message: '该账号无认证记录' }); return; }
    const r = await verifyThreeElements({ companyName: row.company_name, creditCode: row.credit_code, legalPerson: row.legal_person });
    if (!r.ok) { res.json({ code: 500, message: r.message || '核验服务暂时不可用' }); return; }
    const ts = nowStr();
    if (r.matched) {
      await store.updateCertStatus('certified', '', r.devMode ? 'devMode' : 'match', ts, username);
      res.json({ code: 0, message: '复核通过，认证状态正常' });
    } else {
      await store.updateCertStatus('abnormal', r.message || '三要素不一致', r.reason || 'mismatch', ts, username);
      res.json({ code: 0, message: `复核不通过：${r.message || '三要素与工商登记不一致'}，已标记为异常` });
    }
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/revoke', requireSelfOrDev, async (req: Request, res: Response) => {
  try {
    const username = targetUsername(req);
    const reason = String(req.body?.reason || '开发者后台撤销').trim();
    const row = await store.getCert(username) as CertRow | undefined;
    if (!row) { res.json({ code: 404, message: '该账号无认证记录' }); return; }
    await store.updateCertStatus('revoked', reason, 'revoked', nowStr(), username);
    res.json({ code: 0, message: '已撤销认证' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 法人活体刷脸（阿里云金融级实人认证，H5 扫码） ============

// face/init 复用缓存：10 分钟内同账号复用同一 CertifyId（InitFaceVerify 按次计费且 30 分钟有效期）
const faceInitCache = new Map<string, { certifyId: string; certifyUrl: string; devMode?: boolean; createdAt: number }>();
const faceInitThrottle = new Map<string, number>();
const faceQueryThrottle = new Map<string, number>();

router.post('/face/init', requireSelfOrDev, async (req: Request, res: Response) => {
  try {
    const username = targetUsername(req);
    if (!username) { res.json({ code: 400, message: '缺少账号信息' }); return; }
    const row = await store.getCert(username) as CertRow | undefined;
    if (!row || !row.legal_person || !row.id_card) { res.json({ code: 400, message: '请先提交企业认证信息（含法人身份证号）' }); return; }
    const now = Date.now();
    const cached = faceInitCache.get(username);
    if (cached && now - cached.createdAt < 10 * 60_000) {
      res.json({ code: 0, data: { certifyId: cached.certifyId, certifyUrl: cached.certifyUrl, devMode: !!cached.devMode, expireMinutes: 30 } });
      return;
    }
    const th = faceInitThrottle.get(username) || 0;
    if (now - th < 60_000) { res.json({ code: 429, message: '发起过于频繁，请稍后再试' }); return; }
    const outerOrderNo = `F${Date.now()}${Math.random().toString(36).slice(2, 8)}`.toUpperCase().slice(0, 32);
    const metaInfo = String(req.body?.metaInfo || '').trim();
    // 前置校验 MetaInfo：浏览器 SDK 未加载时前端传空，直接调阿里云只会得到晦涩的 401 参数非法(metaInfo)
    if (!metaInfo.startsWith('{') || metaInfo.length < 20) {
      res.json({ code: 400, message: '浏览器刷脸环境信息（MetaInfo）缺失或无效：请刷新页面重试，仍失败请改用 Chrome/Edge 浏览器并确认网络可访问 o.alicdn.com' });
      return;
    }
    const r = await initFaceVerify({ certName: row.legal_person, certNo: row.id_card, outerOrderNo, metaInfo });
    if (!r.ok || !r.certifyId || !r.certifyUrl) {
      res.json({ code: 500, message: r.message || (r.certifyId ? '阿里云未返回认证链接（MetaInfo 无效或缺失），请刷新页面后重试' : '发起刷脸认证失败，请稍后重试') });
      return;
    }
    faceInitCache.set(username, { certifyId: r.certifyId, certifyUrl: r.certifyUrl, devMode: r.devMode, createdAt: now });
    faceInitThrottle.set(username, now);
    // 记录 certifyId ↔ 发起账号 绑定，供 describe 校验归属（防重放他人认证）
    bindCertify(r.certifyId, username);
    res.json({ code: 0, data: { certifyId: r.certifyId, certifyUrl: r.certifyUrl, devMode: !!r.devMode, expireMinutes: 30 } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/face/describe', requireSelfOrDev, async (req: Request, res: Response) => {
  try {
    const username = targetUsername(req);
    const certifyId = String(req.body?.certifyId || '').trim();
    if (!username || !certifyId) { res.json({ code: 400, message: '缺少账号或认证标识' }); return; }
    const now = Date.now();
    if (now - (faceQueryThrottle.get(username) || 0) < 800) { res.json({ code: 429, message: '查询过于频繁，请稍候' }); return; }
    faceQueryThrottle.set(username, now);
    const row = await store.getCert(username) as CertRow | undefined;
    if (!row) { res.json({ code: 404, message: '该账号无认证记录' }); return; }
    // certifyId 归属校验：必须是该账号自己 face/init 签发的（或档案记录的 face_certify_id），
    // 否则拿自己的 certifyId 指定他人 username 即可重放认证他人账号
    const boundOwner = await certifyOwnerOf(certifyId);
    if (boundOwner ? boundOwner !== username : row.face_certify_id !== certifyId) {
      res.status(403).json({ code: 403, message: '认证标识与账号不匹配，无权为他人账号刷脸' });
      return;
    }
    const r = await describeFaceVerify(certifyId);
    if (!r.ok) { res.json({ code: 500, message: r.message || '查询刷脸结果失败' }); return; }
    if (r.passed) {
      // 刷脸通过：置为 certified 并记录刷脸时间（verified_at 刷新，巡检周期重新起算）
      await store.certFacePass(certifyId, username);
      const fresh = await store.getCert(username) as CertRow;
      res.json({ code: 0, data: { passed: true, devMode: !!r.devMode, cert: publicView(fresh) }, message: '法人刷脸认证通过' });
    } else {
      // 未通过/未完成：保持 pending，记录失败原因供前端展示；可重新生成二维码重试
      await store.certFaceFail(r.message || '刷脸未通过', certifyId, username);
      res.json({ code: 0, data: { passed: false, subCode: r.subCode || '', message: r.message || '刷脸未通过' } });
    }
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 开发者后台：企业三要素核验接口配置（存 system_settings，保存后即时生效，无需重部署） ============

const CFG_KEYS = {
  apiUrl: 'enterprise_api_url',
  appCode: 'enterprise_appcode',
  appKey: 'enterprise_app_key',
  appSecret: 'enterprise_app_secret',
};

/** 读取当前生效配置（仅 dev；不回 appSecret 明文，只回脱敏值与 configured 布尔） */
router.get('/config', requireDev, async (_req: Request, res: Response) => {
  try {
    const c = await getEnterpriseConfig();
    res.json({ code: 0, data: {
      apiUrl: c.apiUrl,
      appCode: '', // P0 任务7：AppCode 属敏感凭据，即便对 dev 也不回明文，只回脱敏值
      appCodeMasked: c.appCode ? maskCode(c.appCode) : '',
      appKey: c.appKey ? maskSecret(c.appKey) : '',
      appSecret: '', // 明文不下发
      appSecretMasked: c.appSecret ? maskSecret(c.appSecret) : '',
      source: c.source, configured: !!(c.apiUrl && c.appCode),
    } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 保存配置（仅 dev；写入 system_settings；下一次核验即时读取新值） */
router.put('/config', requireDev, async (req: Request, res: Response) => {
  try {
    const apiUrl = String(req.body?.apiUrl ?? '').trim();
    const appCode = String(req.body?.appCode ?? '').trim();
    const appKey = String(req.body?.appKey ?? '').trim();
    const appSecret = String(req.body?.appSecret ?? '').trim();
    if (appCode && !/^[a-f0-9]{16,64}$/i.test(appCode)) { res.json({ code: 400, message: 'AppCode 格式不正确（应为 16-64 位十六进制字符串）' }); return; }
    // SSRF 防护：apiUrl 必须 https 且不得指向内网/回环/元数据地址
    const urlErr = assertSafeApiUrl(apiUrl);
    if (urlErr) { res.status(400).json({ code: 400, message: urlErr }); return; }
    // 脱敏后回写保护：appKey/appSecret 留空表示不修改（避免把脱敏值/空值擦除原密钥）
    const curBefore = await getEnterpriseConfig();
    const finalAppKey = appKey || curBefore.appKey;
    const finalAppSecret = appSecret || curBefore.appSecret;
    // P0 任务7：AppCode 留空表示不修改（GET 不再回明文，与 appKey/appSecret 同口径，防脱敏值/空值擦除原凭据）
    const finalAppCode = appCode || curBefore.appCode;
    await store.setSetting(CFG_KEYS.apiUrl, apiUrl);
    await store.setSetting(CFG_KEYS.appCode, finalAppCode);
    await store.setSetting(CFG_KEYS.appKey, finalAppKey);
    await store.setSetting(CFG_KEYS.appSecret, finalAppSecret);
    const c = await getEnterpriseConfig();
    res.json({ code: 0, message: c.appCode ? '配置已保存并即时生效' : '配置已保存（AppCode 为空，核验将回退未配置状态）', data: { configured: !!(c.apiUrl && c.appCode), source: c.source } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 测试连通（仅 dev）：用样例真实调用一次（消耗 1 次套餐配额），返回解析结论 + 上游原始响应；支持用表单待保存值直接测 */
router.post('/config/test', requireDev, async (req: Request, res: Response) => {
  try {
    const companyName = String(req.body?.companyName ?? '').trim();
    const creditCode = String(req.body?.creditCode ?? '').trim();
    const legalPerson = String(req.body?.legalPerson ?? '').trim();
    const bodyApiUrl = String(req.body?.apiUrl ?? '').trim();
    // 表单待保存的 apiUrl 同样须过 SSRF 白名单
    const urlErr = assertSafeApiUrl(bodyApiUrl);
    if (urlErr) { res.status(400).json({ code: 400, message: urlErr }); return; }
    const cur = await getEnterpriseConfig();
    const cfg = {
      apiUrl: String(req.body?.apiUrl ?? '').trim() || cur.apiUrl,
      appCode: String(req.body?.appCode ?? '').trim() || cur.appCode,
      appKey: '', appSecret: '', source: 'db' as const,
    };
    if (!companyName || !creditCode || !legalPerson) { res.json({ code: 400, message: '请填写企业名称、统一社会信用代码、法人姓名三项测试样例' }); return; }
    const { result, raw } = await testEnterpriseConfig({ companyName, creditCode, legalPerson }, cfg);
    res.json({ code: 0, data: { result, raw } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

export default router;
