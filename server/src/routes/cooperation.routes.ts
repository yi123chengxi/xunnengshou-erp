/**
 * 供应商菜单 / 合作握手权威真表接口（/api/cooperation/*）
 *
 * 架构口径：服务端三张真表（supplier_directory / bound_purchasers / cooperation_apps）是唯一权威源，
 * 每条记录一行，写路径只 upsert/删除目标行；客户端经本组接口读写，本地 localStorage 同名键退化为
 * 只读镜像缓存（供既有同步读逻辑与跨页消费），三键退出全局键同步（serverSync EXCLUDE_PREFIXES）。
 * - 全部接口必须 JWT；归属（owner）由服务端令牌解析（marketOwnerOf，子账号归主账号）。
 * - 跨租户代写授权：供应商可把自己写进采购商的 supplier_directory（行的 supplierUsername 必须=actor），
 *   采购商可把自己写进供应商的 bound_purchasers（行的 purchaserUsername 必须=actor）；跨租户一律只 upsert、不删除。
 * - 首次注入门禁（同名公司串号根治）：跨租户「新增一行」必须持有握手凭证——cooperation_apps 里存在
 *   (purchaser=目标账号, supplier=actor) 的未作废合作申请（pending/approved，账号等值或公司编号等值）。
 *   仅「对方目录里已存在指向 actor 的行」时放行无申请的更新（镜像补全/状态收敛/历史数据），
 *   因为那说明对方早已接纳过该主体。缺此门禁时，任何账号只要在自己浏览器里点一次「同意」，
 *   就能把一行 supplierUsername=自己 的卡片塞进任意采购商的目录（公司名称重名时表现为
 *   「同名新账号自动出现在我的供应商列表」）。
 * - cooperation_apps 沿用历史「全局共享」语义（今日 cooperation_applications 即全局并集键，客户端按编号自过滤），
 *   快照读返回全量，写不限制发起方，保持行为 1:1；可见性收紧在客户端凭证谓词侧完成。
 */
import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { requireDev, verifyJWT } from './auth.routes';
import { getJwtSecret } from '../utils/jwtSecret';
import { store } from '../database/store';
import {
  listSupplierDirectory, listSupplierDirectoryKeys, upsertSupplierDirectoryRow, deleteSupplierDirectoryRow,
  listBoundPurchasers, listBoundPurchaserKeys, upsertBoundPurchaserRow, deleteBoundPurchaserRow,
  listAllCoopApps, upsertCoopApp, deleteCoopApp,
} from '../database/cooperation-store';
import { marketOwnerOf } from '../services/market-listings';
import {
  backfillOwnerRelationships,
  auditAndRepairUnverifiedRelationships,
  dedupeMirrorAgainstRelationships,
  hasActiveRelationshipBetween,
  markRelationshipRemoved,
  organizationConflictReport,
  relationshipViewsForOwner,
  upsertRelationshipFromApplication,
  upsertRelationshipFromBuyer,
  upsertRelationshipFromSupplier,
} from '../services/supplier-relationships';
import { notifyDatasetUpdated } from '../ws/chat-ws';

const router = Router();

const actorOf = (req: Request): string => String((req as any).user?.username || '');

/** 公开公司查找只返回展示所需的最小字段，不返回账号、联系人、手机号或权限。 */
router.get('/public-company', async (req: Request, res: Response) => {
  try {
    const companyNo = String(req.query.no || '').trim();
    if (!companyNo) {
      res.status(400).json({ code: 400, message: '缺少公司编号' });
      return;
    }
    const registry = await store.getDataset('registeredUsers');
    let users: any[] = [];
    try {
      const parsed = JSON.parse(registry?.dataset_json || '[]');
      if (Array.isArray(parsed)) users = parsed;
    } catch { users = []; }
    const company = users.find((user: any) =>
      !user?.isSubAccount
      && String(user?.companyNo || user?.companyShortName || '').trim() === companyNo);
    if (!company) {
      res.status(404).json({ code: 404, message: '未找到对应公司' });
      return;
    }
    res.json({
      code: 200,
      data: {
        companyNo,
        companyName: String(company.companyName || company.company_name || '').trim(),
        status: String(company.accountStatus || company.status || '').trim(),
      },
    });
  } catch (err: any) {
    console.error('[cooperation] public-company error:', err?.message || err);
    res.status(500).json({ code: 500, message: '公司资料读取失败' });
  }
});

// ============ 邀约链接服务端签名（P1 加固） ============
// 旧自包含 base64url token 无签名：拿到公司编号（注册表匿名可读）即可伪造邀约，
// 去掉 code 字段还能绕过一次性登记簿。现签名键仅服务端持有：
// 生成方（登录态）POST /invite-token 取带签 token；落地页（可未登录）GET /invite-verify 验签。
const inviteHmac = (b64: string): string =>
  crypto.createHmac('sha256', getJwtSecret() + ':invite').update(b64).digest('base64url');

/** 邀约 token 有效期（30 天）：产品语义为可复用通用链接（见 /invite-token 注释），故不设一次性 usedAt；
 *  但超期 token 一律失效，限制链接泄露后的可重放窗口（到期需重新生成）。 */
const INVITE_TOKEN_TTL_MS = 30 * 24 * 3600_000;

/** 校验邀约 token：服务端签名有效、token 内公司编号 === 目标供应商公司编号（受理时随申请回传）、且未超期。
 *  用于 push 放行「邀约受理」的 approved，替代此前对 supplierInitiated/canDirectApprove 等客户端可控字段的信任。 */
const verifyInviteTokenForSupplier = (token: string, supplierNo: string): boolean => {
  const t = String(token || '');
  const i = t.lastIndexOf('.');
  if (i <= 0 || !supplierNo) return false;
  const b64 = t.slice(0, i);
  const sig = t.slice(i + 1);
  const expect = inviteHmac(b64);
  if (sig.length !== expect.length) return false;
  let sigOk = false;
  try { sigOk = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect)); } catch { sigOk = false; }
  if (!sigOk) return false;
  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (String(payload?.no || '').trim() !== String(supplierNo).trim()) return false;
    // P0 任务8：有效期校验——ts 缺失或超过 TTL 一律失效
    const ts = Number(payload?.ts) || 0;
    if (!ts || Date.now() - ts > INVITE_TOKEN_TTL_MS) return false;
    return true;
  } catch { return false; }
};

/** POST /api/cooperation/invite-token —— 签发带签邀约 token（须登录）；payload 必含公司编号 no；
 *  code（一次性邀约码）可选：客户行级邀约携带，通用链接按产品语义可复用；防伪由签名承担 */
router.post('/invite-token', verifyJWT, async (req: Request, res: Response) => {
  const p = req.body?.payload;
  if (!p || typeof p !== 'object' || !String(p.no || '').trim()) {
    res.status(400).json({ code: 400, message: '邀约载荷缺公司编号' });
    return;
  }
  // 绑定本人公司：只能为「自己所属公司编号」签发邀约。否则任意登录者可为受害者公司编号签发合法签名 token，
  // 再据此伪造 approved 握手（push 验签只认签名+编号，故签发口必须锁死到本人公司编号）
  const actor = actorOf(req);
  const owner = await marketOwnerOf(actor);
  const idx = await companyIndex();
  const actorRoot = rootOfAccount(idx, owner) || owner;
  const actorNo = idx.noOf.get(actorRoot) || '';
  if (!actorNo || String(p.no).trim() !== actorNo) {
    res.status(403).json({ code: 403, message: '只能为本人所属公司签发邀约链接' });
    return;
  }
  const payload: Record<string, any> = { v: 1, ...p, ts: Number(p.ts) || Date.now() };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  res.json({ code: 0, data: { token: `${b64}.${inviteHmac(b64)}` } });
});

/** GET /api/cooperation/invite-verify?token= —— 公开验签（落地页可能未登录）；无签/坏签/旧版无签 token 一律 valid=false */
router.get('/invite-verify', (req: Request, res: Response) => {
  const t = String(req.query.token || '');
  const i = t.lastIndexOf('.');
  if (i <= 0) { res.json({ code: 0, data: { valid: false } }); return; }
  const b64 = t.slice(0, i);
  const sig = t.slice(i + 1);
  const expect = inviteHmac(b64);
  const ok = sig.length === expect.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
  res.json({ code: 0, data: { valid: ok } });
});

/** 行转记录：record_json 解析失败的行跳过（坏行不阻断整列表） */
function rowsToRecords(rows: { record_json: string }[]): any[] {
  const out: any[] = [];
  rows.forEach((r) => {
    try {
      const rec = JSON.parse(r.record_json);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch { /* ignore */ }
  });
  return out;
}

// ============ 公司身份索引（跨租户代写凭证校验用） ============
// registeredUsers 为全局键：账号 → 归属主账号（子账号沿 parentAccount 上溯，与客户端 getDataOwner 同口径）
// 与公司编号。30s 缓存，避免每次 push 都 parse 数百 KB JSON。
interface CompanyIndex { rootOf: Map<string, string>; noOf: Map<string, string>; }
let companyIdxCache: { ts: number; idx: CompanyIndex } | null = null;

export async function companyIndex(): Promise<CompanyIndex> {
  const now = Date.now();
  if (companyIdxCache && now - companyIdxCache.ts < 30000) return companyIdxCache.idx;
  const rootOf = new Map<string, string>();
  const noOf = new Map<string, string>();
  try {
    const rec = await store.getDataset('registeredUsers');
    const parsed = rec ? JSON.parse(rec.dataset_json || '[]') : [];
    const users: any[] = Array.isArray(parsed) ? parsed : [];
    const byName = new Map<string, any>();
    users.forEach((u: any) => { if (u && u.username) byName.set(String(u.username), u); });
    byName.forEach((u: any, un: string) => {
      noOf.set(un, String(u.companyNo || u.companyShortName || '').trim());
      let cur = un;
      const seen = new Set<string>();
      let g = 0;
      while (g++ < 10 && !seen.has(cur)) {
        const h = byName.get(cur);
        if (!h || !h.isSubAccount || !h.parentAccount) break;
        const next = String(h.parentAccount);
        if (!byName.has(next)) break;
        seen.add(cur);
        cur = next;
      }
      rootOf.set(un, cur);
    });
  } catch (err: any) {
    console.error('[cooperation] 公司身份索引读取失败:', err?.message || err);
  }
  const idx: CompanyIndex = { rootOf, noOf };
  companyIdxCache = { ts: now, idx };
  return idx;
}

export type { CompanyIndex };

export const rootOfAccount = (idx: CompanyIndex, un: string): string => {
  const s = String(un || '').trim();
  return s ? (idx.rootOf.get(s) || s) : '';
};

// P0 任务8：仅 approved（对方已确认）才构成可用于跨租户写入的握手凭证。
// pending 只是「待对方处理」的申请，绝不可作为写授权——否则任意登录者建一条 pending 申请
// 即可经 hasCooperationRelation 向他人财务/目录键注入数据。pending 仅供 snapshot 查看待处理申请。
const HANDSHAKE_STATUS = new Set(['approved']);

/**
 * 握手凭证判定：是否存在 (purchaser, supplier) 这一对的未作废合作申请。
 * 账号等值优先（子账号归主账号），编号等值兜底历史无账号记录；
 * 名称一律不参与——公司名称既不唯一也不稳定，同名两家公司的申请不得互相认领。
 * incomingApps 为本次请求同时携带的申请行（客户端按键分别推送，通常为空，保留以兼容合并推送）。
 */
export async function hasHandshake(purchaser: string, supplier: string, incomingApps: any[], idx: CompanyIndex): Promise<boolean> {
  const pRoot = rootOfAccount(idx, purchaser);
  const sRoot = rootOfAccount(idx, supplier);
  if (!pRoot || !sRoot || pRoot === sRoot) return false;
  const pNo = idx.noOf.get(pRoot) || '';
  const sNo = idx.noOf.get(sRoot) || '';
  const match = (a: any): boolean => {
    if (!a || typeof a !== 'object' || a.superseded) return false;
    if ((a.type || 'cooperation') !== 'cooperation') return false;
    if (!HANDSHAKE_STATUS.has(String(a.status || ''))) return false;
    const ap = rootOfAccount(idx, a.purchaserUsername);
    const as = rootOfAccount(idx, a.supplierUsername);
    const pOk = (!!ap && ap === pRoot) || (!!pNo && String(a.purchaserNo || '').trim() === pNo);
    const sOk = (!!as && as === sRoot) || (!!sNo && String(a.targetSupplierNo || '').trim() === sNo);
    return pOk && sOk;
  };
  if (incomingApps.some(match)) return true;
  const rows = await listAllCoopApps();
  return rows.some((r) => { try { return match(JSON.parse(r.record_json)); } catch { return false; } });
}

/**
 * 已绑定关系判定（握手申请的补充）：target 的已绑定采购商名单中是否存在 actor。
 * 覆盖合作申请已终止/被取代但绑定镜像仍在（如 7 天宽限期）的场景，避免合法信用额度显示被误伤。
 * 调用前应确保已 migrateBound(target)（否则真表为空时漏判）。
 */
export async function isBoundCounterparty(actorRoot: string, targetRoot: string, idx: CompanyIndex): Promise<boolean> {
  if (!actorRoot || !targetRoot || actorRoot === targetRoot) return false;
  try {
    await migrateBound(targetRoot); // 真表为空时先从旧同步键迁移，避免漏判（幂等）
    const rows = await listBoundPurchasers(targetRoot);
    for (const r of rows) {
      try {
        const rec = JSON.parse(r.record_json);
        const pRoot = rootOfAccount(idx, rec?.purchaserUsername);
        if (pRoot && pRoot === actorRoot) return true;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * 方向无关的合作关系判定（跨租户写门禁用）：hasHandshake 是有方向的（purchaser, supplier），
 * 而财务协作键的跨租户写方向不一（供应商→采购商写账单、采购商→供应商写收件箱），
 * 故双向都试：任一方向存在未作废合作申请，或任一方在另一方的已绑定名单中，即视为有合作关系。
 */
export async function hasCooperationRelation(rootA: string, rootB: string, idx: CompanyIndex): Promise<boolean> {
  if (!rootA || !rootB || rootA === rootB) return false;
  // 新主体关系表是业务数据授权首选；旧申请/镜像仅作为未迁移数据的兼容回退。
  if (await hasActiveRelationshipBetween(rootA, rootB)) return true;
  if (await hasHandshake(rootA, rootB, [], idx)) return true;
  if (await hasHandshake(rootB, rootA, [], idx)) return true;
  if (await isBoundCounterparty(rootA, rootB, idx)) return true;
  if (await isBoundCounterparty(rootB, rootA, idx)) return true;
  return false;
}

/** 一次性迁移：真表为空时从旧全局同步键导入历史数据 */
async function migrateSuppliers(owner: string): Promise<void> {
  try {
    if ((await listSupplierDirectoryKeys(owner)).length) return;
    const legacy = await store.getDataset(`purchaser_suppliers_${owner}`);
    const parsed = legacy ? JSON.parse(legacy.dataset_json || '[]') : [];
    if (Array.isArray(parsed) && parsed.length) {
      const ts = Date.now();
      let i = 0;
      for (const rec of parsed) {
        const key = String(rec?.id || rec?.key || '');
        if (!rec || !key) continue;
        await upsertSupplierDirectoryRow(owner, key, JSON.stringify(rec), ts + (i++));
      }
      console.log(`[cooperation] 迁移 purchaser_suppliers_${owner} → supplier_directory ${i} 行`);
    }
  } catch (err: any) {
    console.error('[cooperation] supplier_directory 迁移失败:', err?.message || err);
  }
}

async function migrateBound(owner: string): Promise<void> {
  try {
    if ((await listBoundPurchaserKeys(owner)).length) return;
    const legacy = await store.getDataset(`boundPurchasers_${owner}`);
    const parsed = legacy ? JSON.parse(legacy.dataset_json || '[]') : [];
    if (Array.isArray(parsed) && parsed.length) {
      const ts = Date.now();
      let i = 0;
      for (const rec of parsed) {
        const key = String(rec?.key || rec?.id || '');
        if (!rec || !key) continue;
        await upsertBoundPurchaserRow(owner, key, JSON.stringify(rec), ts + (i++));
      }
      console.log(`[cooperation] 迁移 boundPurchasers_${owner} → bound_purchasers ${i} 行`);
    }
  } catch (err: any) {
    console.error('[cooperation] bound_purchasers 迁移失败:', err?.message || err);
  }
}

// cooperation_applications 是单个全局键：整表迁移仅执行一次（表非空即视为已迁移）
let appsMigrated = false;
async function migrateApps(): Promise<void> {
  if (appsMigrated) return;
  try {
    if ((await listAllCoopApps()).length) { appsMigrated = true; return; }
    const legacy = await store.getDataset('cooperation_applications');
    const parsed = legacy ? JSON.parse(legacy.dataset_json || '[]') : [];
    if (Array.isArray(parsed) && parsed.length) {
      const ts = Date.now();
      let i = 0;
      for (const rec of parsed) {
        const key = String(rec?.applicationId || rec?.id || '');
        if (!rec || !key) continue;
        await upsertCoopApp(key, String(rec.purchaserUsername || ''), String(rec.supplierUsername || ''), String(rec.status || ''), JSON.stringify(rec), ts + (i++));
      }
      console.log(`[cooperation] 迁移 cooperation_applications → cooperation_apps ${i} 行`);
    }
    appsMigrated = true;
  } catch (err: any) {
    console.error('[cooperation] cooperation_apps 迁移失败:', err?.message || err);
  }
}

const relationBackfilled = new Set<string>();
async function ensureRelationsBackfilled(owner: string): Promise<void> {
  if (relationBackfilled.has(owner)) return;
  const result = await backfillOwnerRelationships(owner);
  relationBackfilled.add(owner);
  if (result.buyerRows > 0 || result.supplierRows > 0) {
    console.log(
      `[cooperation] ${owner} 供应关系收敛：buyer=${result.buyerRows} supplier=${result.supplierRows}`,
    );
  }
}

/**
 * 组装 actor 的权威快照（读前先迁移）
 * 导出供小程序供应商列表等入口复用：这是网页端 /snapshot 的唯一口径——
 * 关系视图主导 + 旧真表按账号/编号去重补充 + hiddenForBuyer/_relationHidden 软隐藏过滤。
 * 任何"供应商列表"类读取都必须走这里，否则会直接读到旧真表里已被软隐藏的终止残留行
 * （网页端看不到、小程序却显示，表现为两端列表信息不一致）。
 */
export async function buildSnapshot(owner: string): Promise<{ suppliers: any[]; boundPurchasers: any[]; applications: any[] }> {
  await migrateSuppliers(owner);
  await migrateBound(owner);
  await migrateApps();
  await ensureRelationsBackfilled(owner);
  const [sup, bound, apps, idx] = await Promise.all([
    listSupplierDirectory(owner),
    listBoundPurchasers(owner),
    listAllCoopApps(),
    companyIndex(),
  ]);
  // P0 任务8：合作申请仅返回与本租户相关的行（本人作为采购商或供应商一方，子账号经 rootOf 归一到主账号），
  // 不再把全站合作申请下发给任意登录者（杜绝枚举他司合作关系/公司编号）
  const ownerRoot = rootOfAccount(idx, owner) || owner;
  const applications = rowsToRecords(apps).filter((a: any) =>
    rootOfAccount(idx, a?.purchaserUsername) === ownerRoot || rootOfAccount(idx, a?.supplierUsername) === ownerRoot);
  const canonical = await relationshipViewsForOwner(owner, true);
  const legacySuppliers = dedupeMirrorAgainstRelationships(
    rowsToRecords(sup),
    'buyer',
    canonical.suppliers,
  );
  const legacyBound = dedupeMirrorAgainstRelationships(
    rowsToRecords(bound),
    'supplier',
    canonical.boundPurchasers,
  );
  return {
    suppliers: [...canonical.suppliers, ...legacySuppliers]
      .filter((row: any) => row?._relationHidden !== true && row?.hiddenForBuyer !== true)
      .map(({ _relationHidden, ...row }: any) => row),
    boundPurchasers: [...canonical.boundPurchasers, ...legacyBound]
      .filter((row: any) => row?._relationHidden !== true && row?.hiddenForSupplier !== true)
      .map(({ _relationHidden, ...row }: any) => row),
    applications,
  };
}

/** GET /api/cooperation/snapshot —— 拉取本人供应商目录 + 已绑定采购商 + 本租户相关合作申请（首访自动迁移旧键） */
router.get('/snapshot', verifyJWT, async (req: Request, res: Response) => {
  try {
    const owner = await marketOwnerOf(actorOf(req));
    res.json({ code: 200, data: await buildSnapshot(owner) });
  } catch (err: any) {
    console.error('[cooperation] snapshot error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * GET /api/cooperation/relationships
 * 新页面应优先使用主体 ID 关系视图；旧页面仍通过 /snapshot 使用兼容镜像字段。
 */
router.get('/relationships', verifyJWT, async (req: Request, res: Response) => {
  try {
    const owner = await marketOwnerOf(actorOf(req));
    await migrateSuppliers(owner);
    await migrateBound(owner);
    await ensureRelationsBackfilled(owner);
    const view = await relationshipViewsForOwner(owner);
    res.json({
      code: 200,
      data: {
        tenantId: view.tenantId,
        asBuyer: view.suppliers,
        asSupplier: view.boundPurchasers,
      },
    });
  } catch (err: any) {
    console.error('[cooperation] relationships error:', err?.message || err);
    res.status(500).json({ code: 500, message: '供应关系读取失败' });
  }
});

/** GET /api/cooperation/organization-conflicts — 开发者核对历史重复主账号。 */
router.get('/organization-conflicts', verifyJWT, requireDev, async (_req: Request, res: Response) => {
  try {
    res.json({ code: 200, data: await organizationConflictReport() });
  } catch (err: any) {
    console.error('[cooperation] organization-conflicts error:', err?.message || err);
    res.status(500).json({ code: 500, message: '公司主体冲突读取失败' });
  }
});

/** GET /api/cooperation/integrity-audit —— 全量检查无依据或同主体关系（开发者只读审计） */
router.get('/integrity-audit', verifyJWT, requireDev, async (_req: Request, res: Response) => {
  try {
    res.json({ code: 200, data: await auditAndRepairUnverifiedRelationships(false) });
  } catch (err: any) {
    console.error('[cooperation] integrity audit error:', err?.message || err);
    res.status(500).json({ code: 500, message: '合作关系完整性检查失败' });
  }
});

/** POST /api/cooperation/integrity-repair —— 软终止并隐藏无依据关系（开发者显式触发） */
router.post('/integrity-repair', verifyJWT, requireDev, async (_req: Request, res: Response) => {
  try {
    res.json({ code: 200, data: await auditAndRepairUnverifiedRelationships(true) });
  } catch (err: any) {
    console.error('[cooperation] integrity repair error:', err?.message || err);
    res.status(500).json({ code: 500, message: '合作关系完整性修复失败' });
  }
});

/**
 * GET /api/cooperation/bound-purchasers?owner=<账号> —— 跨租户读某账号的已绑定采购商。
 * 安全收口：仅限本人，或与目标存在握手凭证（未作废合作申请）的合作方——
 * 任意登录者可读任意租户客户名单会泄露合作力情报；无凭证时 fail-closed 返回空列表。
 */
router.get('/bound-purchasers', verifyJWT, async (req: Request, res: Response) => {
  try {
    const target = String(req.query.owner || '');
    if (!target) { res.json({ code: 200, data: { list: [] } }); return; }
    const actor = actorOf(req);
    const idx = await companyIndex();
    const actorRoot = rootOfAccount(idx, actor);
    const targetRoot = rootOfAccount(idx, target);
    await migrateBound(target);
    // 门禁：本人 / 握手凭证（未作废合作申请） / 已在对方绑定名单（覆盖终止宽限期）三者之一；否则 fail-closed 空列表
    if (actorRoot !== targetRoot
      && !(await hasHandshake(actorRoot, targetRoot, [], idx))
      && !(await isBoundCounterparty(actorRoot, targetRoot, idx))) {
      res.json({ code: 200, data: { list: [] } });
      return;
    }
    res.json({ code: 200, data: { list: rowsToRecords(await listBoundPurchasers(target)) } });
  } catch (err: any) {
    console.error('[cooperation] bound-purchasers error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

/**
 * POST /api/cooperation/push —— 授权写入（可只带其中若干段），返回 actor 最新完整快照。
 * body:
 *   supplierDirectory?: { owner, rows, removedKeys? }  // owner=目标采购商账号；跨租户仅 upsert 指向 actor 的行
 *   boundPurchasers?:   { owner, rows, removedKeys? }  // owner=目标供应商账号；跨租户仅 upsert 指向 actor 的行
 *   applications?:      { rows, removedKeys? }         // 全局合作申请
 */
router.post('/push', verifyJWT, async (req: Request, res: Response) => {
  try {
    const actor = actorOf(req);
    const owner = await marketOwnerOf(actor);
    const body = req.body || {};
    const idx = await companyIndex();
    const actorRoot = rootOfAccount(idx, owner) || owner;
    const actorNo = idx.noOf.get(actorRoot) || '';
    const incomingApps: any[] = Array.isArray(body?.applications?.rows) ? body.applications.rows : [];
    // 被门禁拦下的行：随响应回传供客户端诊断（不静默丢弃，否则同名串号排查无从下手）
    const rejected: { section: string; owner: string; key: string; reason: string }[] = [];

    // ---- supplier_directory ----
    const sd = body.supplierDirectory;
    if (sd && typeof sd === 'object') {
      const target = String(sd.owner || owner);
      await migrateSuppliers(target);
      const own = target === owner;
      const rows: any[] = Array.isArray(sd.rows) ? sd.rows : [];
      const removed: string[] = Array.isArray(sd.removedKeys) ? sd.removedKeys.map((k: any) => String(k)) : [];
      const existingRecords = rowsToRecords(await listSupplierDirectory(target));
      const existingByKey = new Map(
        existingRecords.map((record: any) => [String(record?.id || record?.key || ''), record]),
      );
      const ts = Date.now();
      let i = 0;
      let targetRoot = '';
      let targetNo = '';
      let handshake = false;
      let acceptedRefs = new Set<string>();
      if (!own && rows.length) {
        targetRoot = rootOfAccount(idx, target);
        targetNo = idx.noOf.get(targetRoot) || '';
        handshake = await hasHandshake(targetRoot, actorRoot, incomingApps, idx);
        // 对方目录里已存在的「指向我的行」：允许无申请更新（镜像补全/状态收敛/存量历史数据）
        acceptedRefs = new Set(
          existingRecords
            .map((r: any) => rootOfAccount(idx, r?.supplierUsername))
            .filter(Boolean)
        );
      }
      for (const r of rows) {
        const key = String(r?.id || r?.key || '');
        if (!r || !key) continue;
        if (!own) {
          // 跨租户代写守卫：只能写入指向自己的行（供应商把自己写进采购商目录）
          const ref = String(r.supplierUsername || '');
          const refRoot = rootOfAccount(idx, ref);
          if (!ref || (refRoot !== actorRoot && ref !== actor)) {
            rejected.push({ section: 'supplierDirectory', owner: target, key, reason: '行内供应商账号不是当前登录主体' });
            continue;
          }
          // 行内凭证不得指向第三方：同名公司串号的直接成因就是把别人的编号/账号写进本行
          const rowPurchaser = rootOfAccount(idx, r.purchaserUsername);
          if (rowPurchaser && rowPurchaser !== targetRoot) {
            rejected.push({ section: 'supplierDirectory', owner: target, key, reason: '行内采购商账号与目标目录不一致' });
            continue;
          }
          const rowPNo = String(r.purchaserNo || '').trim();
          if (rowPNo && targetNo && rowPNo !== targetNo) {
            rejected.push({ section: 'supplierDirectory', owner: target, key, reason: '行内采购商编号与目标公司编号不一致' });
            continue;
          }
          const rowSNo = String(r.supplierNo || '').trim();
          if (rowSNo && actorNo && rowSNo !== actorNo) {
            rejected.push({ section: 'supplierDirectory', owner: target, key, reason: '行内供应商编号与当前主体公司编号不一致' });
            continue;
          }
          // 首次注入门禁：无握手申请且对方目录里从未接纳过我 → 拒写
          if (!handshake && !acceptedRefs.has(actorRoot)) {
            rejected.push({ section: 'supplierDirectory', owner: target, key, reason: '无双方合作申请凭证，不得新增供应商条目' });
            continue;
          }
        }
        await upsertRelationshipFromBuyer(target, r, ts + i);
        await upsertSupplierDirectoryRow(target, key, JSON.stringify(r), ts + (i++));
      }
      if (own) {
        for (const k of removed) {
          if (!k) continue;
          const existing = existingByKey.get(k);
          if (existing) await markRelationshipRemoved(target, 'buyer', existing, ts + i);
          await deleteSupplierDirectoryRow(target, k);
        }
      }
    }

    // ---- bound_purchasers ----
    const bp = body.boundPurchasers;
    if (bp && typeof bp === 'object') {
      const target = String(bp.owner || owner);
      await migrateBound(target);
      const own = target === owner;
      const rows: any[] = Array.isArray(bp.rows) ? bp.rows : [];
      const removed: string[] = Array.isArray(bp.removedKeys) ? bp.removedKeys.map((k: any) => String(k)) : [];
      const existingRecords = rowsToRecords(await listBoundPurchasers(target));
      const existingByKey = new Map(
        existingRecords.map((record: any) => [String(record?.key || record?.id || ''), record]),
      );
      const ts = Date.now();
      let i = 0;
      let targetRoot = '';
      let targetNo = '';
      let handshake = false;
      let acceptedRefs = new Set<string>();
      if (!own && rows.length) {
        targetRoot = rootOfAccount(idx, target);
        targetNo = idx.noOf.get(targetRoot) || '';
        handshake = await hasHandshake(actorRoot, targetRoot, incomingApps, idx);
        acceptedRefs = new Set(
          existingRecords
            .map((r: any) => rootOfAccount(idx, r?.purchaserUsername))
            .filter(Boolean)
        );
      }
      for (const r of rows) {
        const key = String(r?.key || r?.id || '');
        if (!r || !key) continue;
        if (!own) {
          // 跨租户代写守卫：只能写入指向自己的行（采购商把自己写进供应商已绑定列表）
          const ref = String(r.purchaserUsername || '');
          const refRoot = rootOfAccount(idx, ref);
          if (!ref || (refRoot !== actorRoot && ref !== actor)) {
            rejected.push({ section: 'boundPurchasers', owner: target, key, reason: '行内采购商账号不是当前登录主体' });
            continue;
          }
          const rowSupplier = rootOfAccount(idx, r.supplierUsername);
          if (rowSupplier && rowSupplier !== targetRoot) {
            rejected.push({ section: 'boundPurchasers', owner: target, key, reason: '行内供应商账号与目标列表不一致' });
            continue;
          }
          const rowSNo = String(r.supplierNo || '').trim();
          if (rowSNo && targetNo && rowSNo !== targetNo) {
            rejected.push({ section: 'boundPurchasers', owner: target, key, reason: '行内供应商编号与目标公司编号不一致' });
            continue;
          }
          const rowPNo = String(r.purchaserNo || '').trim();
          if (rowPNo && actorNo && rowPNo !== actorNo) {
            rejected.push({ section: 'boundPurchasers', owner: target, key, reason: '行内采购商编号与当前主体公司编号不一致' });
            continue;
          }
          if (!handshake && !acceptedRefs.has(actorRoot)) {
            rejected.push({ section: 'boundPurchasers', owner: target, key, reason: '无双方合作申请凭证，不得新增绑定采购商' });
            continue;
          }
        }
        await upsertRelationshipFromSupplier(target, r, ts + i);
        await upsertBoundPurchaserRow(target, key, JSON.stringify(r), ts + (i++));
      }
      if (own) {
        for (const k of removed) {
          if (!k) continue;
          const existing = existingByKey.get(k);
          if (existing) await markRelationshipRemoved(target, 'supplier', existing, ts + i);
          await deleteBoundPurchaserRow(target, k);
        }
      }
    }

    // ---- cooperation_apps（全局共享）：加归属门禁，防任意登录者自造握手凭证 ----
    const ap = body.applications;
    if (ap && typeof ap === 'object') {
      await migrateApps();
      const rows: any[] = Array.isArray(ap.rows) ? ap.rows : [];
      const removed: string[] = Array.isArray(ap.removedKeys) ? ap.removedKeys.map((k: any) => String(k)) : [];
      const ts = Date.now();
      let i = 0;
      // 存量申请索引：用于状态收敛与删除归属校验
      const existingApps = new Map<string, any>();
      try { (await listAllCoopApps()).forEach((r: any) => existingApps.set(String(r.app_key || ''), r)); } catch { /* ignore */ }
      for (const r of rows) {
        const key = String(r?.applicationId || r?.id || '');
        if (!r || !key) continue;
        // 归属门禁： purchaser/supplier 任一方 root 必须等于当前登录主体，否则拒绝（防代他人发起/改申请）
        const pRoot = rootOfAccount(idx, String(r.purchaserUsername || ''));
        const sRoot = rootOfAccount(idx, String(r.supplierUsername || ''));
        const touchesActor = pRoot === actorRoot || sRoot === actorRoot
          || String(r.purchaserUsername || '') === actor || String(r.supplierUsername || '') === actor;
        if (!touchesActor) {
          rejected.push({ section: 'applications', owner: 'global', key, reason: '申请双方均非当前登录主体，不得代他人发起/修改合作申请' });
          continue;
        }
        const prev = existingApps.get(key);
        let prevRec: any = null;
        if (prev?.record_json) { try { prevRec = JSON.parse(prev.record_json); } catch { prevRec = null; } }
        const prevStatus = prev ? String(prev.status || '') : '';
        const creator = String(prevRec?._creatorRoot || '');
        const status = String(r.status || '');
        // approved 只能由对方确认产生：发起方不得单方面置 approved，也不得凭空新建 approved
        if (status === 'approved' && prevStatus !== 'approved') {
          // 邀约链接受理例外：必须携带「服务端验签通过、且编号与本行供应商一致」的邀约 token，且由采购商侧受理。
          // 不再信任 supplierInitiated/canDirectApprove 等客户端可控字段，杜绝自造 approved 握手凭证。
          const supplierNo = idx.noOf.get(sRoot) || '';
          const inviteAccepted = pRoot === actorRoot && !!sRoot && verifyInviteTokenForSupplier(String(r.inviteToken || ''), supplierNo);
          if (inviteAccepted) {
            // 放行邀约受理（服务端已验签）
          } else if (!prev) {
            rejected.push({ section: 'applications', owner: 'global', key, reason: '不得直接新建 approved 申请，须先经对方确认' });
            continue;
          } else if (creator && creator === actorRoot) {
            rejected.push({ section: 'applications', owner: 'global', key, reason: '发起方不得单方面将申请置为 approved' });
            continue;
          } else if (prevStatus !== 'pending') {
            rejected.push({ section: 'applications', owner: 'global', key, reason: '仅 pending 状态的申请可被对方确认' });
            continue;
          }
        }
        const rec: any = { ...r, status };
        // 记录首创主体，供后续 approved 归属判定
        rec._creatorRoot = creator || actorRoot;
        await upsertCoopApp(key, String(r.purchaserUsername || ''), String(r.supplierUsername || ''), status, JSON.stringify(rec), ts + (i++));
        await upsertRelationshipFromApplication(rec, ts + i);
      }
      for (const k of removed) {
        if (!k) continue;
        // 删除归属门禁：非申请当事方不得删除该申请
        const prev = existingApps.get(k);
        const pR = rootOfAccount(idx, String(prev?.purchaser || ''));
        const sR = rootOfAccount(idx, String(prev?.supplier || ''));
        if (prev && pR !== actorRoot && sR !== actorRoot) {
          rejected.push({ section: 'applications', owner: 'global', key: k, reason: '非申请当事方不得删除该申请' });
          continue;
        }
        await deleteCoopApp(k);
      }
    }

    if (rejected.length) {
      console.warn(`[cooperation] 跨租户代写被门禁拦下 ${rejected.length} 行（actor=${actor}）:`,
        rejected.slice(0, 5).map(r => `${r.section}/${r.owner}/${r.key}: ${r.reason}`).join(' | '));
    }
    const notifyOwners = new Set<string>([owner]);
    [body.supplierDirectory, body.boundPurchasers].forEach((section: any) => {
      const target = String(section?.owner || '').trim();
      if (target) notifyOwners.add(target);
    });
    incomingApps.forEach((app: any) => {
      [app?.purchaserUsername, app?.supplierUsername].forEach((value: any) => {
        const target = rootOfAccount(idx, String(value || ''));
        if (target) notifyOwners.add(target);
      });
    });
    notifyOwners.forEach(target => {
      try { notifyDatasetUpdated([target], `purchaser_suppliers_${target}`); } catch { /* 聚焦刷新兜底 */ }
    });
    res.json({ code: 200, data: await buildSnapshot(owner), rejected });
  } catch (err: any) {
    console.error('[cooperation] push error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
