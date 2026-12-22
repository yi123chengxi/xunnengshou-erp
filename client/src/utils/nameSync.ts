/**
 * 合作方公司名称变更传播与关联数据名称同步
 *
 * - recordCompanyRename：公司名称变更时追加全局改名记录（company_renames，跨浏览器同步），
 *   供各端把历史快照中的旧名称批量改写为新名称，避免改名后账单/对账/客户档案等数据联动断裂；
 * - repairCounterpartyNames：以 registeredUsers（全局同步键）为唯一可信来源，
 *   ① 按改名记录链（旧→新）改写各业务数据集内的名称快照字段；
 *   ② 把历史误存为账号名的名称快照修正为公司名称；
 *   ③ 按 supplierUsername / purchaserUsername 关联刷新合作卡片与客户档案的公司名称、联系人、电话、编号、法人、地址、微信码等信息；
 *   触发点：serverSync.pullAllDatasets 轮询、企业信息保存改名、企业认证通过回写公司名之后。
 */

const RENAME_KEY = 'company_renames';

import { upsertRecords } from './reconStore';

export interface CompanyRename {
  key: string;
  username: string;
  companyNo?: string;
  oldName: string;
  newName: string;
  ts: number;
}

/** 记录一次公司名称变更（全局键，跨浏览器同步；同旧→新去重） */
export const recordCompanyRename = (username: string, oldName: string, newName: string): void => {
  const on = String(oldName || '').trim();
  const nn = String(newName || '').trim();
  if (!username || !on || !nn || on === nn) return;
  let list: CompanyRename[] = [];
  try { list = JSON.parse(localStorage.getItem(RENAME_KEY) || '[]'); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  if (list.some(r => r && r.username === username && r.oldName === on && r.newName === nn)) return;
  let companyNo = '';
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const rec = (Array.isArray(users) ? users : []).find((u: any) => String(u?.username || '') === String(username));
    companyNo = String(rec?.companyNo || '').trim();
  } catch { /* ignore */ }
  list.push({ key: `${username}-${Date.now()}`, username, companyNo, oldName: on, newName: nn, ts: Date.now() });
  try { localStorage.setItem(RENAME_KEY, JSON.stringify(list)); } catch { /* ignore */ }
};

interface PartyNameIndex {
  users: any[];
  rootOf: (username: string) => string;
  resolveUserByNo: (no: any) => any | null;
  resolveUserByCred: (username?: any, no?: any) => any | null;
  resolveUserByName: (name: any) => any | null;
  resolveName: (name: any) => { roots: Set<string>; user: any | null; latestName: string; ambiguous: boolean };
  safeRename: (name: any) => string;
  currentNameOf: (name: any, username?: any) => string;
  knownKeys: string[];
}

/**
 * 改名链只能归属于“某家公司账号”，不能仅凭同名旧名称全局传播。
 * 同名公司中一家改名后，另一家及历史无凭证记录都不能被误改成新名称。
 */
const buildPartyNameIndex = (): PartyNameIndex => {
  let users: any[] = [];
  let renames: CompanyRename[] = [];
  try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { users = []; }
  try { renames = JSON.parse(localStorage.getItem(RENAME_KEY) || '[]'); } catch { renames = []; }
  if (!Array.isArray(users)) users = [];
  if (!Array.isArray(renames)) renames = [];
  const rootOf = makeRootResolver(users);
  const u2c = new Map<string, any>();
  users.forEach((u: any) => { if (u && u.username) u2c.set(String(u.username), u); });
  const info = new Map<string, { chain: Map<string, string>; names: Set<string> }>();
  const currentCompanyRoots = new Map<string, Set<string>>();
  const touch = (root: string) => {
    if (!info.has(root)) info.set(root, { chain: new Map<string, string>(), names: new Set<string>() });
    return info.get(root)!;
  };
  users.forEach((u: any) => {
    if (!u || !u.username) return;
    const root = rootOf(String(u.username));
    const rec = touch(root);
    const companyName = String(u.companyName || '').trim();
    if (companyName) {
      if (!currentCompanyRoots.has(companyName)) currentCompanyRoots.set(companyName, new Set<string>());
      currentCompanyRoots.get(companyName)!.add(root);
    }
    [u.companyName, u.companyShortName, u.companyNo, u.username].forEach((v: any) => {
      const s = String(v || '').trim();
      if (s) rec.names.add(s);
    });
  });
  const globalChain = new Map<string, string>();
  const applyRename = (chain: Map<string, string>, oldName: string, newName: string) => {
    chain.forEach((value, key) => { if (value === oldName) chain.set(key, newName); });
    chain.set(oldName, newName);
  };
  renames.slice().sort((a: any, b: any) => (Number(a?.ts) || 0) - (Number(b?.ts) || 0)).forEach((r: any) => {
    const on = String(r?.oldName || '').trim();
    const nn = String(r?.newName || '').trim();
    if (!on || !nn || on === nn) return;
    const un = String(r?.username || '').trim();
    const root = un && u2c.has(un) ? rootOf(un) : '';
    if (root) {
      const rec = touch(root);
      rec.names.add(on);
      rec.names.add(nn);
      applyRename(rec.chain, on, nn);
    } else {
      applyRename(globalChain, on, nn);
    }
  });
  // 兼容历史上注册表账号名已变化/缺失、但新公司名仍唯一对应现存主体的改名记录
  globalChain.forEach((tail, oldName) => {
    const roots = currentCompanyRoots.get(String(tail || '').trim());
    if (!roots || roots.size !== 1) return;
    const rec = touch(Array.from(roots)[0]);
    rec.names.add(oldName);
    applyRename(rec.chain, oldName, tail);
  });
  const follow = (chain: Map<string, string>, start: string): string => {
    let t = String(start || '').trim();
    let guard = 0;
    while (t && chain.has(t) && guard++ < 10) t = chain.get(t) as string;
    return t;
  };
  const userOfRoot = (root: string): any | null => u2c.get(root) || users.find((u: any) => u && u.username && rootOf(String(u.username)) === root) || null;
  const latestNameForRoot = (root: string): string => {
    const rec = info.get(root);
    const user = userOfRoot(root);
    const cur = String(user?.companyName || '').trim();
    if (cur) return follow(rec?.chain || new Map(), cur);
    return cur || root;
  };
  const rootsForName = (name: any): Set<string> => {
    const key = String(name || '').trim();
    const roots = new Set<string>();
    if (!key) return roots;
    info.forEach((rec, root) => { if (rec.names.has(key)) roots.add(root); });
    return roots;
  };
  const resolveName = (name: any) => {
    const raw = String(name || '').trim();
    const roots = rootsForName(raw);
    if (roots.size === 1) {
      const root = Array.from(roots)[0];
      return { roots, user: userOfRoot(root), latestName: latestNameForRoot(root), ambiguous: false };
    }
    if (roots.size > 1) return { roots, user: null, latestName: raw, ambiguous: true };
    // 仅无注册账号参与的旧外部改名记录保留原按名称折叠能力
    return { roots, user: null, latestName: follow(globalChain, raw) || raw, ambiguous: false };
  };
  const resolveUserByNo = (no: any): any | null => {
    const key = String(no || '').trim();
    if (!key) return null;
    const exactNo = users.filter((u: any) => u && u.username && String(u.companyNo || '').trim() === key);
    const candidates = exactNo.length ? exactNo : users.filter((u: any) => u && u.username && !u.companyNo && String(u.companyShortName || '').trim() === key);
    const roots = new Set(candidates.map((u: any) => rootOf(String(u.username))));
    return roots.size === 1 ? userOfRoot(Array.from(roots)[0]) : null;
  };
  const resolveUserByCred = (username?: any, no?: any): any | null => {
    const byNo = resolveUserByNo(no);
    if (byNo) return byNo;
    const un = String(username || '').trim();
    if (!un || !u2c.has(un)) return null;
    return userOfRoot(rootOf(un));
  };
  const resolveUserByName = (name: any): any | null => {
    const res = resolveName(name);
    return res.roots.size === 1 ? res.user : null;
  };
  const knownKeys = new Set<string>();
  info.forEach((rec, root) => {
    rec.names.forEach(name => knownKeys.add(name));
    const user = userOfRoot(root);
    if (user?.companyNo) knownKeys.add(String(user.companyNo).trim());
  });
  globalChain.forEach((_v, key) => knownKeys.add(key));
  return {
    users, rootOf, resolveUserByNo, resolveUserByCred, resolveUserByName, resolveName,
    safeRename: (name: any) => resolveName(name).latestName,
    currentNameOf: (name: any, username?: any) => {
      const explicit = username ? resolveUserByCred(username) : null;
      if (explicit) return latestNameForRoot(rootOf(String(explicit.username)));
      return resolveName(name).latestName;
    },
    knownKeys: Array.from(knownKeys),
  };
};

// 业务数据集中的名称快照字段（按对手方/本公司公司名存储，改名时需同步改写）
const NAME_FIELDS = ['customerName', 'supplierName', 'purchaserName', 'applicantCompany', 'counterparty', 'supplier', 'customer', 'companyName', 'purchaserCompanyName', 'targetSupplierName'];

// 需要名称同步的数据集（合作方镜像卡片 / 客户档案 / 双端账单 / 订单 / 开票 / 营业执照 / 对账记录）
const SWEEP_PREFIXES = [
  'purchaser_suppliers_', 'boundPurchasers_', 'customers_', 'purchaser_bills_',
  'pageData_customer_bill-detail_', 'pageData_sales_order-manage_',
  'invoice_record_', 'invoice_apply_requests_', 'business_license_',
  'recon_db_', 'customerReceipts_',
];
const SWEEP_EXACT = ['recon_records'];

/**
 * 账号 → 归属主账号解析器：沿 isSubAccount/parentAccount 链上溯（最多 10 层、断链就地停），
 * 保证归一结果一定是表内真实存在的账号。主账号与其名下子账号是同一主体，不算同名歧义。
 */
const makeRootResolver = (users: any[]): ((un: string) => string) => {
  const byUn = new Map<string, any>();
  (Array.isArray(users) ? users : []).forEach((u: any) => { if (u && u.username) byUn.set(String(u.username), u); });
  return (un: string): string => {
    let cur = String(un || '');
    const seen = new Set<string>();
    let g = 0;
    while (g++ < 10 && !seen.has(cur)) {
      const u = byUn.get(cur);
      if (!u || !u.isSubAccount || !u.parentAccount) break;
      const next = String(u.parentAccount);
      if (!byUn.has(next)) break;
      seen.add(cur);
      cur = next;
    }
    return cur;
  };
};

/**
 * 全称/简称/编号 → 唯一主体账号；归一后仍命中多个主体（两家独立公司恰好同名）时返回 null。
 * 名称解析一律走此口径：宁可解析不出退回名称兼容，也绝不 find-first 猜成别家公司。
 */
const uniqueUserByKey = (users: any[], key: string, rootOf: (un: string) => string): any => {
  const t = String(key || '').trim();
  if (!t) return null;
  const hits = (Array.isArray(users) ? users : []).filter((u: any) => u && u.username
    && (String(u.companyName || '').trim() === t || String(u.companyShortName || '').trim() === t || String(u.companyNo || '').trim() === t));
  if (!hits.length) return null;
  const roots = new Set<string>(hits.map((u: any) => rootOf(String(u.username))));
  if (roots.size !== 1) return null;
  const root = Array.from(roots)[0];
  return users.find((u: any) => u && String(u.username) === root) || hits[0];
};

/** 公司凭证映射：全称/简称/编号 → { username, companyNo（老账号无 companyNo 时回退 companyShortName） }；歧义名不建映射 */
export const buildCompanyCredMap = (): Map<string, { username: string; companyNo: string }> => {
  const m = new Map<string, { username: string; companyNo: string }>();
  const idx = buildPartyNameIndex();
  // 只映射能唯一归属的名称/编号。同名公司中一家改名的旧名称会同时命中历史与现存账号，
  // 该歧义名称不建映射，避免把另一家公司的账号写成当前行凭证。
  idx.knownKeys.forEach((key) => {
    const u = idx.resolveUserByName(key);
    if (!u) return;
    m.set(key, { username: String(u.username), companyNo: String(u.companyNo || u.companyShortName || '') });
  });
  return m;
};

/** 按公司名称解析注册凭证（账号+公司编号）；未注册对手方返回 null，调用方保持名称兼容 */
export const resolveCompanyCred = (name: string, map?: Map<string, { username: string; companyNo: string }>): { username: string; companyNo: string } | null => {
  const n = String(name || '').trim();
  if (!n) return null;
  return (map || buildCompanyCredMap()).get(n) || null;
};

/** 按账号/公司编号优先解析注册主体，名称仅在无凭证且全库唯一时兜底 */
export const resolveRegisteredParty = (opts: { username?: any; no?: any; name?: any }): {
  username: string; companyNo: string; companyName: string;
} | null => {
  const idx = buildPartyNameIndex();
  const user = idx.resolveUserByCred(opts?.username, opts?.no)
    || (!String(opts?.username || '').trim() && !String(opts?.no || '').trim() ? idx.resolveUserByName(opts?.name) : null);
  if (!user?.username) return null;
  return {
    username: String(user.username),
    companyNo: String(user.companyNo || user.companyShortName || '').trim(),
    companyName: String(idx.currentNameOf(user.companyName, user.username) || '').trim(),
  };
};

// ================= 主体身份索引（凭证优先、名称兜底） =================
// 背景：财务链路长期用公司全称做 join，对方改名后历史行与当前档案名称不再全等，
// 导致同一主体被拆成两半（采购总额/已收货款/额度取不到数）。
// 本索引把「一行数据的归属主体」归一为一个身份键：账号 > 公司编号 > 改名链折叠后的名称，
// 名称字段保留原样仅用于展示，匹配一律走身份键；未能解析出凭证的行退回名称，行为与旧实现一致。
// 主体=企业（公司）而非登录账号：主账号与其名下全部子账号（含多级链）归一为主账号身份键，
// 否则同名主/子账号会让「账单行凭证=u:子账号」与「客户档案名→身份键」分叉，采购总额等汇总恒为 0。
export interface PartyParts { username?: any; no?: any; name?: any; }
export interface CredIndex {
  /** 行 → 身份键（'u:账号' 或 'n:折叠名'）；无法定位主体时返回 '' */
  identity: (p: PartyParts) => string;
  /** 仅名称 → 身份键 */
  identityOfName: (name: string) => string;
  /** 名称 → 凭证（全称/简称/编号均可）；歧义或未注册返回 null */
  credOfName: (name: string) => { username: string; companyNo: string } | null;
  /** 名称 → 当前展示名（可解析到账号时取公司全称，否则返回折叠名）；用于同一身份多候选名时选基准条目 */
  currentNameOf: (name: string) => string;
  /** 两个名称是否同一主体（身份键相同，或去空后全等） */
  isSameParty: (a: any, b: any) => boolean;
}

/** 构建主体身份索引：一次性解析 registeredUsers + company_renames，循环体内使用勿重复调用 */
export const buildCredIndex = (): CredIndex => {
  const idx = buildPartyNameIndex();
  const rootOf = idx.rootOf;
  const u2c = new Map<string, any>();
  idx.users.forEach((u: any) => { if (u && u.username) u2c.set(String(u.username), u); });
  const identity = (p: PartyParts): string => {
    const un = String(p?.username || '').trim();
    if (un && u2c.has(un)) return 'u:' + rootOf(un);
    const no = String(p?.no || '').trim();
    if (no) { const u = idx.resolveUserByNo(no); if (u) return 'u:' + rootOf(String(u.username)); }
    const raw = String(p?.name || '').trim();
    if (!raw) return '';
    const resolved = idx.resolveName(raw);
    if (resolved.roots.size === 1 && resolved.user) return 'u:' + rootOf(String(resolved.user.username));
    // 同名旧名同时命中历史改名账号与现存同名账号时按歧义处理，绝不按名称猜成其中一家
    if (resolved.ambiguous) return 'n:' + raw;
    return 'n:' + resolved.latestName;
  };
  return {
    identity,
    identityOfName: (name: string) => identity({ name }),
    credOfName: (name: string) => {
      const u = idx.resolveUserByName(name);
      return u ? { username: String(u.username), companyNo: String(u.companyNo || u.companyShortName || '') } : null;
    },
    currentNameOf: (name: string) => {
      return idx.currentNameOf(name);
    },
    isSameParty: (a: any, b: any) => {
      const sa = String(a || '').trim();
      const sb = String(b || '').trim();
      if (!sa || !sb) return false;
      if (sa === sb) return true;
      const ia = identity({ name: sa });
      const ib = identity({ name: sb });
      return !!ia && ia === ib;
    },
  };
};
    
/**
 * 解析某公司名称/账号的最新公司名称（注册账号表为唯一真源，其次按改名链归一取链尾）。
 * 用于列表展示：即使本地镜像/账单快照仍是旧名，也能显示改名后的公司全称。
 */
export const resolveLatestCompanyName = (name: string, username?: string): string => {
  const idx = buildPartyNameIndex();
  return idx.currentNameOf(String(name || '').trim(), String(username || '').trim() || undefined);
};

/** 全量名称同步修复：改名链改写 + 账号名快照修正 + 关联账号信息刷新；返回被改写的键 */
export const repairCounterpartyNames = (): string[] => {
  try {
    const partyIdx = buildPartyNameIndex();
    const users = partyIdx.users;
    if (!Array.isArray(users) || !users.length) return [];
    const u2c = new Map<string, any>();
    users.forEach(u => { if (u && u.username) u2c.set(String(u.username), u); });
    // 名称修正：仅当改名链可唯一归属时才按名称折叠；历史误存账号名的按账号反查公司名
    const fix = (v: any): any => {
      if (typeof v !== 'string' || !v) return v;
      const u = u2c.get(v);
      if (u && u.companyName && u.companyName !== v) return u.companyName;
      return partyIdx.safeRename(v);
    };
    // 按名称反查账号：同名历史/现存账号存在歧义时返回 null，绝不 find-first 写错凭证
    const resolveUserByName = (n: string): any => partyIdx.resolveUserByName(n);
    const customerIndexCache = new Map<string, { byCode: Map<string, any>; list: any[] }>();
    const customerIndexFor = (ownerKey: string) => {
      if (customerIndexCache.has(ownerKey)) return customerIndexCache.get(ownerKey)!;
      const byCode = new Map<string, any>();
      const list: any[] = [];
      try {
        let rows: any[] = JSON.parse(localStorage.getItem(`customers_${ownerKey}`) || '[]');
        if (!Array.isArray(rows)) rows = [];
        rows.forEach((row: any) => {
          if (!row) return;
          const code = String(row.customerCode || row.id || row.key || '').trim();
          const registered = partyIdx.resolveUserByCred(row.purchaserUsername, row.purchaserNo || row.companyNo);
          const item = {
            ...row,
            _customerCode: code,
            _customerName: String(registered?.companyName || row.name || row.customerName || '').trim(),
          };
          list.push(item);
          if (code) byCode.set(code, item);
        });
      } catch { /* ignore */ }
      try {
        let rows: any[] = JSON.parse(localStorage.getItem(`boundPurchasers_${ownerKey}`) || '[]');
        if (!Array.isArray(rows)) rows = [];
        rows.forEach((row: any) => {
          if (!row) return;
          const code = String(row.customerCode || row.id || row.key || '').trim();
          const item = {
            ...row,
            _customerCode: code,
            _customerName: partyIdx.currentNameOf(row.purchaserName, row.purchaserUsername),
          };
          list.push(item);
          if (code && !byCode.has(code)) byCode.set(code, item);
        });
      } catch { /* ignore */ }
      const out = { byCode, list };
      customerIndexCache.set(ownerKey, out);
      return out;
    };

    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (SWEEP_EXACT.includes(k) || SWEEP_PREFIXES.some(p => k.startsWith(p))) keys.push(k);
    }
    const changed = new Set<string>();
    const reconChanged: any[] = [];
    keys.forEach(key => {
      let list: any[] = [];
      try { list = JSON.parse(localStorage.getItem(key) || '[]'); } catch { return; }
      if (!Array.isArray(list)) return;
      let ch = false;
      const next = list.map(rec => {
        if (!rec || typeof rec !== 'object') return rec;
        const nr: any = { ...rec };
        let rc = false;
        const keyOwnerM = key.match(/^(?:purchaser_bills|pageData_customer_bill-detail|boundPurchasers|purchaser_suppliers|pageData_sales_order-manage|customerReceipts)_(.+)$/);
        const keyOwner = keyOwnerM ? keyOwnerM[1] : '';
        const custIdx = keyOwner ? customerIndexFor(keyOwner) : { byCode: new Map<string, any>(), list: [] as any[] };
        // 客户编码是本方客户档案的稳定归属键（未合作直接客户没有平台公司编号，只能靠客户编码）。
        // 先按客户编码取客户档案，再结合合作采购商账号/公司编号解析当前客户名称。
        let custByCode = nr.customerCode ? custIdx.byCode.get(String(nr.customerCode).trim()) || null : null;
        const cuByCred = partyIdx.resolveUserByCred(nr.customerUsername, nr.customerNo);
        if (!nr.customerCode) {
          try {
            if (cuByCred) {
              const hits = custIdx.list.filter((c: any) => (
                String(c.purchaserUsername || '').trim() === String(cuByCred.username || '').trim()
                || (!!cuByCred.companyNo && String(c.purchaserNo || '').trim() === String(cuByCred.companyNo).trim())
                || String(c._customerCode || '').trim() === String(cuByCred.username || '').trim()
              ));
              const codes = Array.from(new Set(hits.map((c: any) => String(c._customerCode || '').trim()).filter(Boolean)));
              if (codes.length === 1) nr.customerCode = codes[0];
            } else if (typeof nr.customerName === 'string' && nr.customerName && !partyIdx.resolveName(nr.customerName).ambiguous) {
              const hits = custIdx.list.filter((c: any) => c._customerName === String(nr.customerName).trim());
              const codes = Array.from(new Set(hits.map((c: any) => String(c._customerCode || '').trim()).filter(Boolean)));
              if (codes.length === 1) nr.customerCode = codes[0];
            }
            if (nr.customerCode) custByCode = custIdx.byCode.get(String(nr.customerCode).trim()) || null;
          } catch { /* ignore */ }
          if (nr.customerCode) rc = true;
        }
        // 合作凭证回填：仅存名称快照的历史记录按唯一名称反查账号；同名歧义名不猜
        if (!nr.purchaserUsername && typeof nr.purchaserName === 'string' && nr.purchaserName) {
          const u = resolveUserByName(nr.purchaserName);
          if (u && u.username !== keyOwner) { nr.purchaserUsername = u.username; if (!nr.purchaserNo && u.companyNo) nr.purchaserNo = u.companyNo; rc = true; }
        }
        if (!nr.supplierUsername && typeof nr.supplierName === 'string' && nr.supplierName) {
          const u = resolveUserByName(nr.supplierName);
          if (u && u.username !== keyOwner) { nr.supplierUsername = u.username; if (!nr.supplierNo && u.companyNo) nr.supplierNo = u.companyNo; rc = true; }
        }
        // 由客户编码/客户档案回填合作采购商凭证（仅补空，不改已有凭证）
        if (custByCode) {
          if (!nr.customerUsername && custByCode.purchaserUsername) { nr.customerUsername = String(custByCode.purchaserUsername); rc = true; }
          if (!nr.customerNo && custByCode.purchaserNo) { nr.customerNo = String(custByCode.purchaserNo); rc = true; }
        }
        if (key.startsWith('pageData_customer_bill-detail_') && !nr.customerUsername && typeof nr.customerName === 'string' && nr.customerName) {
          const u = resolveUserByName(nr.customerName);
          if (u && u.username !== keyOwner) { nr.customerUsername = u.username; if (!nr.customerNo && (u.companyNo || u.companyShortName)) nr.customerNo = u.companyNo || u.companyShortName; rc = true; }
        }
        // 第一阶段凭证铺垫：订单行/收款台账行存量补号（仅填空不覆盖），后续 join 换轨以凭证为准
        if (key.startsWith('pageData_sales_order-manage_') && !nr.customerUsername && typeof nr.customerName === 'string' && nr.customerName) {
          const u = resolveUserByName(nr.customerName);
          if (u && u.username !== keyOwner) { nr.customerUsername = u.username; if (!nr.customerNo && (u.companyNo || u.companyShortName)) nr.customerNo = u.companyNo || u.companyShortName; rc = true; }
        }
        if (key.startsWith('customerReceipts_') && !nr.customerUsername && typeof nr.customerName === 'string' && nr.customerName) {
          const u = resolveUserByName(nr.customerName);
          if (u && u.username !== keyOwner) { nr.customerUsername = u.username; if (!nr.customerNo && (u.companyNo || u.companyShortName)) nr.customerNo = u.companyNo || u.companyShortName; rc = true; }
        }
        if (key.startsWith('purchaser_bills_') && !nr.supplierUsername && typeof nr.supplier === 'string' && nr.supplier) {
          const u = resolveUserByName(nr.supplier);
          if (u && u.username !== keyOwner) { nr.supplierUsername = u.username; rc = true; }
        }
        // 合作镜像卡片/客户档案：按关联账号刷新公司名称与联系信息等信息
        // 人工编辑保护（_supEdited/_custEdited）：账单行被人工改过供应商/客户后，
        // 不得按残留凭据把名称改写回旧账号公司名（否则编辑刷新后回退）
        const su = !nr._supEdited ? partyIdx.resolveUserByCred(nr.supplierUsername, nr.supplierNo) : null;
        if (su) {
          if (su.companyName && nr.supplierName !== su.companyName) { nr.supplierName = su.companyName; rc = true; }
          if (su.contactPerson && nr.contactPerson !== su.contactPerson) { nr.contactPerson = su.contactPerson; rc = true; }
          if (su.phone && nr.contactPhone !== su.phone) { nr.contactPhone = su.phone; rc = true; }
          if (su.companyNo && nr.supplierNo !== su.companyNo) { nr.supplierNo = su.companyNo; rc = true; }
        }
        const pu = !nr._purEdited ? partyIdx.resolveUserByCred(nr.purchaserUsername, nr.purchaserNo) : null;
        if (pu) {
          if (pu.companyName && nr.purchaserName !== pu.companyName) { nr.purchaserName = pu.companyName; rc = true; }
          if (pu.companyName && key.startsWith('customers_') && nr.name !== pu.companyName) { nr.name = pu.companyName; rc = true; }
          if (pu.contactPerson && nr.purchaserContact !== pu.contactPerson) { nr.purchaserContact = pu.contactPerson; rc = true; }
          if (pu.phone && nr.purchaserPhone !== pu.phone) { nr.purchaserPhone = pu.phone; rc = true; }
          if (pu.companyNo && nr.purchaserNo !== pu.companyNo) { nr.purchaserNo = pu.companyNo; rc = true; }
          if (pu.companyName && nr.purchaserCompanyName && nr.purchaserCompanyName !== pu.companyName) { nr.purchaserCompanyName = pu.companyName; rc = true; }
          if (key.startsWith('customers_')) {
            if (pu.legalPerson && nr.legalPerson !== pu.legalPerson) { nr.legalPerson = pu.legalPerson; rc = true; }
            if (pu.businessAddress && nr.businessAddress !== pu.businessAddress) { nr.businessAddress = pu.businessAddress; rc = true; }
            if (pu.wechatQr && nr.wechatQr !== pu.wechatQr) { nr.wechatQr = pu.wechatQr; rc = true; }
          }
        }
        if (su && su.companyName && nr.targetSupplierName && nr.targetSupplierName !== su.companyName) { nr.targetSupplierName = su.companyName; rc = true; }
        // 客户名称：客户编码对应的客户档案/合作账号优先；没有客户编码时才做无歧义的账号名修正
        const cuFromCustomerRow = custByCode
          ? partyIdx.resolveUserByCred(custByCode.purchaserUsername, custByCode.purchaserNo || custByCode.companyNo)
          : null;
        const noteCustomerName = (name: string) => {
          if (name && nr.customerName !== name) { nr.customerName = name; rc = true; }
        };
        if (!nr._custEdited) {
          if (custByCode) {
            const codeName = cuFromCustomerRow?.companyName || custByCode._customerName;
            if (codeName) noteCustomerName(String(codeName));
          } else if (cuByCred?.companyName) noteCustomerName(String(cuByCred.companyName));
          else if (typeof nr.customerName === 'string' && nr.customerName) noteCustomerName(partyIdx.safeRename(nr.customerName));
        }
        // 订单/账单已有客户编码时，纠偏旧同步可能写错的合作凭证；未合作直接客户应保持无平台凭证
        if (custByCode) {
          if (cuFromCustomerRow) {
            if (nr.customerUsername !== cuFromCustomerRow.username) { nr.customerUsername = cuFromCustomerRow.username; rc = true; }
            if (cuFromCustomerRow.companyNo && nr.customerNo !== cuFromCustomerRow.companyNo) { nr.customerNo = cuFromCustomerRow.companyNo; rc = true; }
          } else if (!custByCode.purchaserUsername && !custByCode.purchaserNo) {
            if (nr.customerUsername) { nr.customerUsername = ''; rc = true; }
            if (nr.customerNo) { nr.customerNo = ''; rc = true; }
          }
        }
        // 其余名称快照按“可唯一归属的改名链”修正；同名歧义旧名保持原样，不串到别家公司
        NAME_FIELDS.forEach(f => {
          if (f === 'customerName' || f === 'supplierName' || f === 'purchaserName') return;
          const nv = fix(nr[f]);
          if (nv !== nr[f]) { nr[f] = nv; rc = true; }
        });
        if (!nr._supEdited && !su && typeof nr.supplierName === 'string' && nr.supplierName) {
          const fixed = partyIdx.safeRename(nr.supplierName);
          if (fixed !== nr.supplierName) { nr.supplierName = fixed; rc = true; }
        }
        if (!nr._purEdited && !pu && typeof nr.purchaserName === 'string' && nr.purchaserName) {
          const fixed = partyIdx.safeRename(nr.purchaserName);
          if (fixed !== nr.purchaserName) { nr.purchaserName = fixed; rc = true; }
        }
        // 对账记录：双方名称与 counterparty 按凭证刷新（counterparty 语义=发起方的对手方）
        if (key === 'recon_records' || key.indexOf('recon_db_') === 0) {
          if (su && su.companyName && nr.supplierName !== su.companyName) { nr.supplierName = su.companyName; rc = true; }
          if (pu && pu.companyName && nr.customerName !== pu.companyName) { nr.customerName = pu.companyName; rc = true; }
          const cp = nr.initiator === 'purchaser' ? nr.supplierName : nr.customerName;
          if (cp && nr.counterparty !== cp) { nr.counterparty = cp; rc = true; }
          // 凭证回填：缺账号的对账记录按名称（含改名链）反查补全，保证分平台库归属可解析
          if (!nr.supplierUsername && typeof nr.supplierName === 'string' && nr.supplierName) {
            const u = resolveUserByName(nr.supplierName);
            if (u) { nr.supplierUsername = u.username; rc = true; }
          }
          if (!nr.customerUsername && typeof nr.customerName === 'string' && nr.customerName) {
            const u = resolveUserByName(nr.customerName) || (nr.customerNo ? partyIdx.resolveUserByNo(nr.customerNo) : null);
            if (u) { nr.customerUsername = u.username; rc = true; }
          }
        }
        if (rc) {
          ch = true;
          if (key === 'recon_records' || key.indexOf('recon_db_') === 0) reconChanged.push(nr);
        }
        return rc ? nr : rec;
      });
      if (ch) {
        try { localStorage.setItem(key, JSON.stringify(next)); changed.add(key); } catch { /* ignore */ }
      }
    });
    // 通知已挂载页面重读存储（账单/对账/客户列表立即呈现新名称）
    if (changed.size > 0) {
      try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
    }
    // 对账记录凭证/名称变更后重新投递分平台库：改名后的记录补投到对方身份库，闭环跨库可见性
    if (reconChanged.length > 0) {
      try { upsertRecords(reconChanged); } catch { /* ignore */ }
    }
    return Array.from(changed);
  } catch { return []; }
};
