/**
 * 供应商邀约合作链接（采购商侧受理闭环）共享模块：
 * - 链接 token 自包含（base64url JSON），仅携带公司编号、不携带公司账户，天然支持跨浏览器；
 * - 采购商打开链接后落地供应商列表页并弹窗显示邀约公司信息，点「同意合作」立即建立合作；
 * - 同意时三处回写：采购商侧供应商条目（purchaser_suppliers_，同步键）+
 *   合作申请记录（cooperation_applications，全局同步键，供应商侧凭已批准申请兜底重建绑定客户）+
 *   供应商侧已绑定采购商（boundPurchasers_，同浏览器即时回写）。
 */
import dayjs from 'dayjs';
import { API_BASE } from './apiBase';
import { appMatchesSupplierEntry, noOfUser, noFromUsername, uniqueCompanyRootByName, rootOfUsername } from './cooperationCred';
import { unarchiveParty } from './customerArchive';
import { pushRemoteUnarchive } from './customerApi';

export const PENDING_INVITE_KEY = 'pending_cooperation_invite';
export const COOPERATION_APPLICATIONS_KEY = 'cooperation_applications';
const PURCHASER_SUPPLIERS_PREFIX = 'purchaser_suppliers_';

/** 邀约链接载荷：只含公司编号与绑定负责人信息，不含公司账户 */
export interface CooperationInvitePayload {
  v: 1;
  no: string;           // 供应商公司编号
  bind: 0 | 1;          // 是否绑定负责人
  salesman: string;     // 绑定负责人时的供应商账号
  salesmanName: string; // 绑定负责人的显示名称
  ts: number;
  r: string;
}

// ========== token 编解码（base64url，链接自包含；签名由服务端签发/验签）==========

/** 加密安全随机 hex（替代可预测的 Math.random 令牌/邀约码） */
export const cryptoRand = (bytes: number): string => {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
};

export const encodeInviteToken = (p: CooperationInvitePayload): string => {
  const bytes = new TextEncoder().encode(JSON.stringify(p));
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const decodeInviteToken = (token: string): CooperationInvitePayload | null => {
  try {
    // 剥离服务端签名后缀（base64url 字符集不含 '.'，按最后一个点切安全）；
    // 旧版无签 token 解码虽成功，但落地页验签必失败→一律无效
    const dot = String(token || '').lastIndexOf('.');
    const b64raw = dot > 0 ? String(token).slice(0, dot) : String(token || '');
    const b64 = b64raw.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const p = JSON.parse(new TextDecoder().decode(bytes));
    if (!p || p.v !== 1 || !p.no) return null;
    return p as CooperationInvitePayload;
  } catch { return null; }
};

/** 向服务端申请带签邀约 token（P1 加固：签名键仅服务端持有，杜绝凭公司编号伪造邀约） */
export const requestInviteToken = async (p: CooperationInvitePayload): Promise<string> => {
  const res = await fetch(`${API_BASE}/cooperation/invite-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('token') || ''}` },
    body: JSON.stringify({ payload: p }),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok || j?.code !== 0 || !j?.data?.token) throw new Error(j?.message || '邀约链接生成失败');
  return String(j.data.token);
};

/** 落地页公开验签（可未登录）：无签/坏签/旧版无签 token 一律 false */
export const verifyInviteToken = async (token: string): Promise<boolean> => {
  try {
    const res = await fetch(`${API_BASE}/cooperation/invite-verify?token=${encodeURIComponent(token)}`);
    const j = await res.json().catch(() => null);
    return !!j?.data?.valid;
  } catch { return false; }
};

export const buildInviteLink = async (p: CooperationInvitePayload): Promise<string> =>
  `${window.location.origin}/purchaser-invite/${await requestInviteToken(p)}`;

// ========== 注册账号解析 ==========
export const loadRegisteredUsers = (): any[] => {
  try {
    const u = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    return Array.isArray(u) ? u : [];
  } catch { return []; }
};

/** 按公司编号解析注册账号（兼容老账号回退公司简称）：只做唯一主体命中——
 *  同编号多主体时 find-first 会把合作写到第一个命中的公司（同名歧义纪律），歧义视为未找到；
 *  同一公司的主/子账号同号不算歧义（沿 parentAccount 归主后只有一个主体），优先返回主账号行 */
export const resolveUserByCompanyNo = (no: string): any | null => {
  const users = loadRegisteredUsers();
  const hits = users.filter((u: any) => String(u.companyNo || '') === no || String(u.companyShortName || '') === no);
  if (hits.length === 0) return null;
  if (hits.length === 1) return hits[0];
  const roots = new Set(hits.map((u: any) => rootOfUsername(u.username)));
  if (roots.size !== 1) return null;
  const [root] = Array.from(roots);
  return hits.find((u: any) => u.username === root) || hits[0];
};

/** 公开邀约页只取最小公司资料；不得把 registeredUsers 全量账号表暴露给匿名访客。 */
export async function fetchPublicCompanyProfile(companyNo: string): Promise<{
  companyNo: string;
  companyName: string;
  status: string;
} | null> {
  const no = String(companyNo || '').trim();
  if (!no) return null;
  try {
    const res = await fetch(
      `${API_BASE}/cooperation/public-company?no=${encodeURIComponent(no)}`,
      { cache: 'no-store' },
    );
    if (!res.ok) return null;
    const body = await res.json();
    if (body?.code !== 200 || !body?.data) return null;
    return {
      companyNo: String(body.data.companyNo || no),
      companyName: String(body.data.companyName || ''),
      status: String(body.data.status || ''),
    };
  } catch {
    return null;
  }
}

// ========== 待受理邀约（落地页写入 → 供应商列表页弹窗读取）==========
export const savePendingInvite = (p: CooperationInvitePayload, rawToken?: string): void => {
  // 一并保存服务端签名的原始 token：受理时随合作申请回传服务端验签，杜绝凭客户端字段自造 approved 握手
  try { localStorage.setItem(PENDING_INVITE_KEY, JSON.stringify({ ...p, _raw: rawToken || '' })); } catch { /* ignore */ }
};

export const takePendingInvite = (): CooperationInvitePayload | null => {
  try {
    const raw = localStorage.getItem(PENDING_INVITE_KEY);
    if (!raw) return null;
    localStorage.removeItem(PENDING_INVITE_KEY);
    const p = JSON.parse(raw) as CooperationInvitePayload;
    return p && p.v === 1 && p.no ? p : null;
  } catch { return null; }
};

// ========== 采购商同意邀约：立即建立合作 ==========
export const acceptCooperationInvite = (p: CooperationInvitePayload, purchaserOwner: string): { ok: boolean; msg: string } => {
  const users = loadRegisteredUsers();
  const me = users.find((u: any) => u.username === purchaserOwner);
  const myCompany = me?.companyName || purchaserOwner;
  const supplierUser = resolveUserByCompanyNo(p.no);
  if (!supplierUser) return { ok: false, msg: '未找到邀约公司编号对应的供应商账号，请联系供应商核实' };
  const myNo = noOfUser(me);
  const supplierCompany = supplierUser.companyName || supplierUser.username;
  const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
  const today = dayjs().format('YYYY-MM-DD');

  // 1. 采购商侧供应商条目：公司编号/公司名命中已有条目则自动更新，否则新建
  const pKey = PURCHASER_SUPPLIERS_PREFIX + purchaserOwner;
  let list: any[] = [];
  try { list = JSON.parse(localStorage.getItem(pKey) || '[]'); } catch { /* ignore */ }
  const profile: any = {
    contactPerson: supplierUser.contactPerson || '',
    contactPhone: supplierUser.phone || '',
    email: supplierUser.email || '',
    legalPerson: supplierUser.legalPerson || '',
    province: supplierUser.province || '',
    city: supplierUser.city || '',
    district: supplierUser.district || '',
    address: supplierUser.addressDetail || supplierUser.businessAddress || '',
  };
  // 条目定位：编号/账号等值优先，名称档只在全库唯一主体命中时才认
  // （两家独立公司同名时，按名称认领会把别家条目改写成自己的供应商 = 劫持合作关系）
  const supplierNameUnique = !!uniqueCompanyRootByName(supplierCompany);
  const idx = list.findIndex((s: any) => {
    const sNo = String(s.supplierNo || '').trim() || noFromUsername(s.supplierUsername);
    const wantNo = String(p.no || '').trim();
    if (sNo && wantNo) return sNo === wantNo;
    if (String(s.supplierUsername || '').trim() === String(supplierUser.username || '')) return true;
    return String(s.supplierName || '').trim() === String(supplierCompany || '').trim() && supplierNameUnique;
  });
  let entry: any;
  if (idx >= 0) {
    entry = {
      ...list[idx],
      ...profile,
      supplierNo: p.no,
      supplierUsername: supplierUser.username,
      cooperationStatus: 'approved',
      cooperationDate: today,
      // 刷新状态时间戳并清除终止残留，避免 reconcile/加载归一化按旧时间戳回滚为已解除
      statusTs: Date.now(),
      terminateAt: undefined,
      terminateBy: undefined,
      supplierInitiated: false,
      remark: list[idx].remark || '通过供应商邀约链接建立合作',
    };
    list[idx] = entry;
  } else {
    entry = {
      id: `SP-${Date.now()}`,
      supplierName: supplierCompany,
      shortName: '',
      ...profile,
      supplierNo: p.no,
      supplierUsername: supplierUser.username,
      cooperationStatus: 'approved',
      addedDate: now,
      cooperationDate: today,
      remark: '通过供应商邀约链接建立合作',
    };
    list.unshift(entry);
  }
  localStorage.setItem(pKey, JSON.stringify(list));

  // 2. 合作申请记录（全局同步键）：供应商侧凭已批准申请兜底重建绑定客户（含负责人）
  const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
  // 作废旧的在途合作申请（含供应商按编号发起的待确认申请），避免受理后仍残留待审核按钮
  apps.forEach((a: any) => {
    if (
      (a.type || 'cooperation') === 'cooperation' && a.status === 'pending' && !a.superseded &&
      a.purchaserUsername === purchaserOwner &&
      appMatchesSupplierEntry(a, entry)
    ) {
      a.superseded = true;
      a.status = 'rejected';
      a.remark = `${a.remark || ''}（采购商已通过邀约链接建立合作，本申请作废）`;
    }
  });
  const appId = `COOP-INV-${Date.now()}`;
  apps.push({
    id: appId,
    applicationId: appId,
    purchaserUsername: purchaserOwner,
    purchaserCompanyName: myCompany,
    purchaserCompanyId: me?.companyId || '',
    purchaserContact: me?.contactPerson || '',
    purchaserPhone: me?.phone || '',
    targetSupplierName: supplierCompany,
    targetSupplierNo: String(p.no || '').trim(),
    purchaserNo: myNo,
    targetSupplierId: entry.id,
    purchaserSupplierEntryId: entry.id,
    supplierUsername: supplierUser.username,
    supplierInitiated: true,
    canDirectApprove: false,
    applyDate: now,
    approveDate: now,
    status: 'approved',
    // 服务端签名的原始邀约 token（落地页写入 _raw）：受理时回传，服务端据此验签放行 approved（防伪造握手）
    inviteToken: String((p as any)._raw || ''),
    type: 'cooperation',
    salesman: p.bind === 1 ? p.salesman : '',
    salesmanName: p.bind === 1 ? p.salesmanName : '',
    remark: `采购商「${myCompany}」同意供应商「${supplierCompany}」邀约链接合作`,
  });
  localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(apps));

  // 3. 回写供应商侧已绑定采购商（同浏览器即时生效；跨浏览器由供应商侧兜底重建）
  // 显式解除归档：同意邀约 = 重新合作，供应商侧曾归档的采购商主体须恢复（批准写点唯一解除出口之一）
  unarchiveParty(supplierUser.username, { username: purchaserOwner, no: myNo, name: myCompany });
  // 服务端权威真表：显式解除供应商侧归档（本机可能无对方 customer_archive_ 镜像，本地写会落空）
  void pushRemoteUnarchive(supplierUser.username, { username: purchaserOwner, no: myNo, name: myCompany });
  const boundKey = 'boundPurchasers_' + supplierUser.username;
  try {
    const bound: any[] = JSON.parse(localStorage.getItem(boundKey) || '[]');
    // 同一采购商判定：账号 > 编号 > 名称唯一主体命中（不得按名称全等把同名另一家的绑定行改成已合作）
    const myNameUnique = !!uniqueCompanyRootByName(myCompany);
    const bi = bound.findIndex((bp: any) => {
      if (String(bp.purchaserUsername || '').trim() === String(purchaserOwner || '')) return true;
      const bpNo = String(bp.purchaserNo || '').trim() || noFromUsername(bp.purchaserUsername);
      if (myNo && bpNo) return bpNo === myNo;
      return String(bp.purchaserName || '').trim() === String(myCompany || '').trim() && myNameUnique;
    });
    if (bi >= 0) {
      bound[bi] = {
        ...bound[bi],
        status: 'approved',
        bindDate: today,
        statusTs: Date.now(),
        terminateAt: undefined,
        terminateBy: undefined,
        salesman: p.bind === 1 ? (p.salesmanName || p.salesman) : (bound[bi].salesman || ''),
      };
    } else {
      bound.unshift({
        key: `bp-${Date.now()}`,
        id: `BIND-${Date.now()}`,
        purchaserName: myCompany,
        purchaserContact: me?.contactPerson || '',
        purchaserPhone: me?.phone || '',
        bindDate: today,
        status: 'approved',
        purchaserUsername: purchaserOwner,
        purchaserNo: myNo,
        salesman: p.bind === 1 ? (p.salesmanName || p.salesman) : '',
      });
    }
    localStorage.setItem(boundKey, JSON.stringify(bound));
  } catch { /* ignore */ }

  try { window.dispatchEvent(new Event('cooperation-applications-changed')); } catch { /* ignore */ }
  return { ok: true, msg: `已与「${supplierCompany}」建立合作关系` };
};

// ========== 采购商拒绝邀约：留痕供供应商侧可见 ==========
export const rejectCooperationInvite = (p: CooperationInvitePayload, purchaserOwner: string): { ok: boolean; msg: string } => {
  const users = loadRegisteredUsers();
  const me = users.find((u: any) => u.username === purchaserOwner);
  const myCompany = me?.companyName || purchaserOwner;
  const supplierUser = resolveUserByCompanyNo(p.no);
  const supplierCompany = supplierUser?.companyName || p.no;
  const myNo = noOfUser(me);
  const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
  const apps: any[] = JSON.parse(localStorage.getItem(COOPERATION_APPLICATIONS_KEY) || '[]');
  const appId = `COOP-INV-${Date.now()}`;
  apps.push({
    id: appId,
    applicationId: appId,
    purchaserUsername: purchaserOwner,
    purchaserCompanyName: myCompany,
    purchaserCompanyId: me?.companyId || '',
    purchaserContact: me?.contactPerson || '',
    purchaserPhone: me?.phone || '',
    targetSupplierName: supplierCompany,
    targetSupplierNo: String(p.no || '').trim(),
    purchaserNo: myNo,
    targetSupplierId: '',
    purchaserSupplierEntryId: '',
    supplierUsername: supplierUser?.username || '',
    supplierInitiated: true,
    canDirectApprove: false,
    applyDate: now,
    status: 'rejected',
    type: 'cooperation',
    remark: `采购商「${myCompany}」拒绝供应商「${supplierCompany}」邀约链接合作`,
  });
  localStorage.setItem(COOPERATION_APPLICATIONS_KEY, JSON.stringify(apps));
  try { window.dispatchEvent(new Event('cooperation-applications-changed')); } catch { /* ignore */ }
  return { ok: true, msg: `已拒绝「${supplierCompany}」的合作邀约` };
};
