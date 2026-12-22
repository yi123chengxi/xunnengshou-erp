/**
 * 供应商/客户「本方编码」体系（供应商编码 supplierCode、客户编码 customerId）
 *
 * 背景：财务链路长期用「公司全称」做归属 join。平台已建立合作的对手方有账号/公司编号凭证可精确归属，
 * 但**没有建立合作**的供应商/客户只有名称——两家同名公司（甚至本方列表外的同名主体）会互相串数据：
 * 账单、付款台账、收付申请都会被按名称并进同一家，表现为「已付货款明细里冒出别家的钱」。
 *
 * 本模块给本方列表里的每个供应商/客户发一个**跨租户、全系统唯一**的编码：
 * - 新增时自动生成，存量记录挂载时幂等回填（只填空、不覆盖已有编码）；
 * - 客户编码使用「本公司公司编号 + 8位随机字符」，不同租户前缀即天然隔离；
 * - 编码同时登记在全局键 entity_codes（跨浏览器并集同步），生成时继续排除全网已占用编码；
 * - 业务写入（采购账单 / 付款台账 / 收付申请 / 账单明细 / 收款台账）一律随单落编码；
 * - 匹配侧「编码优先」：行上带编码则只认编码，编码不在本方列表 → 该行不归本方任何主体（不再按名称并入）。
 *
 * 编码只做归属，不做展示主键：条目 id、订单号、账单号等既有主键语义不变。
 */

import { safeSetItem } from './storageQuota';

/** 全局编码登记簿（跨浏览器同步键；服务端恒并集合并，见 sync.routes MERGE_ALWAYS_KEYS） */
export const ENTITY_CODES_KEY = 'entity_codes';

export type EntityCodeKind = 'supplier' | 'customer';

export interface EntityCodeRecord {
  /** 行主键（= code）：服务端并集合并按 key/id 认行，缺它整个登记簿无法安全合并 */
  key: string;
  /** 编码全文（含前缀），全系统唯一 */
  code: string;
  kind: EntityCodeKind;
  /** 编码归属的数据主账号（子账号归主账号） */
  owner: string;
  /** 登记时的主体名称，仅用于排查，不参与匹配 */
  name: string;
  ts: number;
}

/** 供应商编码前缀；客户仅在老账号缺少公司编号时沿用 CUST- 随机码兜底 */
export const SUPPLIER_CODE_PREFIX = 'SUP-';
export const CUSTOMER_CODE_PREFIX = 'CUST-';

// 去掉 0/O/1/I/4 等易混与忌讳字符；32^8 ≈ 1.1e12 组合，配合全局登记簿排重，实际不可能撞号
const CODE_ALPHABET = '2356789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_BODY_LEN = 8;

const trim = (v: any): string => String(v == null ? '' : v).trim();

const readRecords = (): EntityCodeRecord[] => {
  try {
    const list = JSON.parse(localStorage.getItem(ENTITY_CODES_KEY) || '[]');
    return Array.isArray(list) ? list.filter((r: any) => r && trim(r.code)) : [];
  } catch { return []; }
};

/**
 * 已占用编码全集：全局登记簿 + 调用方传入的本方列表现有编码。
 * 登记簿可能因另一端刚生成尚未同步到本机而滞后，故本地列表编码必须一并传入（extraUsed）。
 */
export const usedEntityCodes = (extraUsed?: Iterable<string>): Set<string> => {
  const used = new Set<string>();
  readRecords().forEach(r => used.add(trim(r.code)));
  if (extraUsed) Array.from(extraUsed).forEach(c => { const s = trim(c); if (s) used.add(s); });
  return used;
};

const randomBody = (): string => {
  let out = '';
  const cryptoObj: any = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const buf = new Uint32Array(CODE_BODY_LEN);
    cryptoObj.getRandomValues(buf);
    for (let i = 0; i < CODE_BODY_LEN; i++) out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
    return out;
  }
  for (let i = 0; i < CODE_BODY_LEN; i++) out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return out;
};

/** 当前租户自己的公司编号（主账号注册资料）；未配置时返回空串，由旧 CUST- 随机格式兜底 */
export const ownerCompanyNo = (owner: string): string => {
  const name = trim(owner);
  if (!name) return '';
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const list = Array.isArray(users) ? users : [];
    const me = list.find((u: any) => trim(u?.username) === name)
      || list.find((u: any) => !u?.isSubAccount && trim(u?.username) === name);
    return trim(me?.companyNo).replace(/[^A-Za-z0-9]/g, '');
  } catch { return ''; }
};

/**
 * 租户客户编码：本公司公司编号 + 8位随机字符。
 * 租户前缀天然隔离不同公司；随机体在本租户现有客户和全局登记簿中排重。
 */
const tenantCustomerCode = (owner: string, used: Set<string>): string => {
  const companyNo = ownerCompanyNo(owner);
  if (!companyNo) return '';
  let guard = 0;
  let code = `${companyNo}${randomBody()}`;
  while (used.has(code) && guard++ < 500) code = `${companyNo}${randomBody()}`;
  return used.has(code) ? '' : code;
};

/**
 * 生成一个全系统未占用的编码（前缀 + 8 位随机）。
 * @param prefix SUPPLIER_CODE_PREFIX / CUSTOMER_CODE_PREFIX
 * @param extraUsed 本方列表已有编码（登记簿之外的补充排重来源）
 */
export const genEntityCode = (prefix: string, extraUsed?: Iterable<string>): string => {
  const used = usedEntityCodes(extraUsed);
  let code = `${prefix}${randomBody()}`;
  let guard = 0;
  while (used.has(code) && guard++ < 200) code = `${prefix}${randomBody()}`;
  return code;
};

/** 登记编码到全局登记簿（同码去重；写入失败不阻断业务，编码仍随条目落库） */
export const registerEntityCode = (rec: { code: string; kind: EntityCodeKind; owner: string; name?: string }): void => {
  const code = trim(rec.code);
  if (!code) return;
  const list = readRecords();
  if (list.some(r => trim(r.code) === code)) return;
  list.push({ key: code, code, kind: rec.kind, owner: trim(rec.owner), name: trim(rec.name), ts: Date.now() });
  // 走 safeSetItem（而非原生 setItem）：它才会触发同步写入钩子，登记簿能上传到服务端供全网排重
  safeSetItem(ENTITY_CODES_KEY, JSON.stringify(list));
};

/** 批量登记（回填存量时用，只写一次盘） */
export const registerEntityCodes = (recs: Array<{ code: string; kind: EntityCodeKind; owner: string; name?: string }>): void => {
  const list = readRecords();
  const have = new Set(list.map(r => trim(r.code)));
  let dirty = false;
  recs.forEach((rec) => {
    const code = trim(rec.code);
    if (!code || have.has(code)) return;
    have.add(code);
    list.push({ key: code, code, kind: rec.kind, owner: trim(rec.owner), name: trim(rec.name), ts: Date.now() });
    dirty = true;
  });
  if (dirty) safeSetItem(ENTITY_CODES_KEY, JSON.stringify(list));
};

/** 生成供应商编码（自动登记） */
export const genSupplierCode = (owner: string, name: string, extraUsed?: Iterable<string>): string => {
  const code = genEntityCode(SUPPLIER_CODE_PREFIX, extraUsed);
  registerEntityCode({ code, kind: 'supplier', owner, name });
  return code;
};

/** 生成客户编码（自动登记） */
export const genCustomerCode = (owner: string, name: string, extraUsed?: Iterable<string>): string => {
  const used = usedEntityCodes(extraUsed);
  const code = tenantCustomerCode(owner, used) || genEntityCode(CUSTOMER_CODE_PREFIX, extraUsed);
  registerEntityCode({ code, kind: 'customer', owner, name });
  return code;
};

/**
 * 同名拦截：本方列表内是否已存在同名主体（去空格后全等，不做子串/包含匹配）。
 * @param excludeId 编辑场景排除自身
 * @returns 命中的既有记录；无同名返回 null
 */
export const findSameNameEntry = <T>(
  list: T[] | null | undefined,
  name: string,
  nameOf: (item: T) => string,
  excludeId?: string,
  idOf?: (item: T) => string,
): T | null => {
  const want = trim(name);
  if (!want || !Array.isArray(list)) return null;
  for (const item of list) {
    if (!item) continue;
    if (excludeId && idOf && trim(idOf(item)) === excludeId) continue;
    if (trim(nameOf(item)) === want) return item;
  }
  return null;
};

/**
 * 存量编码回填（幂等）：给缺编码或列表内重复的记录补发新编码，新发的编码登记进全局登记簿。
 * 已有且不重复的编码保持不变（编码一旦随账单/台账落库就不应再变，否则历史行会失去归属）。
 * @returns changed=条目被改写（调用方需持久化列表）；registered=本次新发并登记的编码数
 */
export const ensureEntityCodes = <T>(
  list: T[] | null | undefined,
  opts: {
    kind: EntityCodeKind;
    owner: string;
    prefix: string;
    codeOf: (item: T) => string;
    setCode: (item: T, code: string) => T;
    nameOf: (item: T) => string;
  },
): { list: T[]; changed: boolean; registered: number } => {
  const src = Array.isArray(list) ? list : [];
  if (!src.length) return { list: src, changed: false, registered: 0 };
  const globalUsed = usedEntityCodes();
  const taken = new Set<string>();
  const queue: Array<{ code: string; kind: EntityCodeKind; owner: string; name?: string }> = [];
  let changed = false;
  const next = src.map((item) => {
    if (!item) return item;
    const code = trim(opts.codeOf(item));
    // 已有且不重复：原样保留，也不往登记簿里补行
    // （历史客户编码形如 CUST-<13 位时间戳>，与新发号的 8 位随机体长度不同、不可能相撞，
    //   把它们全量登记只会把全局键无谓撞大，而全局键是每个端启动都要拉的）
    if (code && !taken.has(code)) {
      taken.add(code);
      return item;
    }
    // 缺编码，或编码在本列表内已被别的记录占用 → 发新号（同时避开本租户与全局已占用编码）
    const candidateUsed = () => new Set<string>([...Array.from(globalUsed), ...Array.from(taken)]);
    let fresh = '';
    if (opts.kind === 'customer') {
      fresh = tenantCustomerCode(opts.owner, candidateUsed());
    }
    if (!fresh) fresh = `${opts.prefix}${randomBody()}`;
    let guard = 0;
    while ((globalUsed.has(fresh) || taken.has(fresh)) && guard++ < 200) {
      fresh = opts.kind === 'customer'
        ? (tenantCustomerCode(opts.owner, candidateUsed()) || `${opts.prefix}${randomBody()}`)
        : `${opts.prefix}${randomBody()}`;
    }
    taken.add(fresh);
    globalUsed.add(fresh);
    queue.push({ code: fresh, kind: opts.kind, owner: opts.owner, name: opts.nameOf(item) });
    changed = true;
    return opts.setCode(item, fresh);
  });
  if (queue.length) registerEntityCodes(queue);
  return { list: next, changed, registered: queue.length };
};

/** 编码 → 名称 映射（本方列表口径）；匹配侧「编码优先、列表外编码不并入」的数据源 */
export const buildCodeNameMap = <T>(
  list: T[] | null | undefined,
  codeOf: (item: T) => string,
  nameOf: (item: T) => string,
): Map<string, string> => {
  const m = new Map<string, string>();
  (Array.isArray(list) ? list : []).forEach((item) => {
    if (!item) return;
    const code = trim(codeOf(item));
    const name = trim(nameOf(item));
    if (code && name && !m.has(code)) m.set(code, name);
  });
  return m;
};

const readList = (key: string): any[] => {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
};

/**
 * 按名称在本方列表【唯一】命中时取其编码（写入侧补号用）。
 * 同名多条或读不到列表时返回 ''：缺编码仅退化到凭证/名称口径，
 * 而挂错编码会把数据永久归到别家（写侧污染比读侧串号更难回滚）。
 */
export const uniqueCodeByName = (
  listKey: string, name: string,
  codeOf: (row: any) => string, nameOf: (row: any) => string,
): string => {
  const nm = trim(name);
  if (!nm) return '';
  const hits = readList(listKey)
    .map((row) => ({ code: trim(codeOf(row)), name: trim(nameOf(row)) }))
    .filter(x => x.code && x.name === nm);
  return hits.length === 1 ? hits[0].code : '';
};

/** 按客户名称在客户基础信息（customers_<主账号>）唯一命中时取其客户编码（客户编码即条目 id） */
export const uniqueCustomerCodeByName = (owner: string, name: string): string =>
  uniqueCodeByName(`customers_${trim(owner)}`, name, (r) => r?.customerCode || r?.id, (r) => r?.name || r?.customerName);

/** 按供应商名称在供应商列表（purchaser_suppliers_<主账号>）唯一命中时取其供应商编码 */
export const uniqueSupplierCodeByName = (owner: string, name: string): string =>
  uniqueCodeByName(`purchaser_suppliers_${trim(owner)}`, name, (r) => r?.supplierCode, (r) => r?.supplierName);

/**
 * 解析某客户的客户编码：已知档案 id 能在客户列表里对上就直接用（避免改名窗口里按名称解不到），
 * 否则按名称唯一命中。两者都解不出时返回 ''（调用方保持无编码，匹配侧退回凭证/名称口径）。
 */
export const resolveCustomerCode = (owner: string, name: string, knownId?: string): string => {
  const id = trim(knownId);
  if (id) {
    const list = readList(`customers_${trim(owner)}`);
    if (list.some((r) => trim(r?.id) === id || trim(r?.customerCode) === id)) return id;
  }
  return uniqueCustomerCodeByName(owner, name);
};
