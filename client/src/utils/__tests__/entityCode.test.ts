// 供应商/客户编码体系单测：随机发号全系统不重复、存量幂等回填、同名拦截、
// 以及匹配层「编码优先、编码不在本方列表则不按名称并入」的归属口径
import {
  ENTITY_CODES_KEY, SUPPLIER_CODE_PREFIX, CUSTOMER_CODE_PREFIX,
  genEntityCode, genSupplierCode, genCustomerCode, registerEntityCode, usedEntityCodes,
  ensureEntityCodes, findSameNameEntry, uniqueCodeByName, resolveCustomerCode,
} from '../entityCode';
import {
  refreshSupplierPurchase, refreshSupplierPaid, loadSupplierSummary, loadSupplierPayments,
} from '../paySummary';

const OWNER = 'purA';
const K_SUP_LIST = `purchaser_suppliers_${OWNER}`;
const K_SUP_BILLS = `purchaser_bills_${OWNER}`;
const K_SUP_PAY = `supplier_payments_${OWNER}`;
const K_CUST_LIST = `customers_${OWNER}`;

const put = (key: string, val: any) => localStorage.setItem(key, JSON.stringify(val));
const readCodes = (): any[] => JSON.parse(localStorage.getItem(ENTITY_CODES_KEY) || '[]');

beforeEach(() => {
  localStorage.clear();
  // 两家同名供应商都未在平台注册（无账号/公司编号）：身份键只能解析出 n:同名，
  // 这正是编码层要解决的场景
  localStorage.setItem('registeredUsers', JSON.stringify([]));
  localStorage.setItem('company_renames', '[]');
});

describe('编码发号：随机、带前缀、全系统不重复', () => {
  it('供应商/客户编码各带自己的前缀 + 8 位随机体', () => {
    const s = genEntityCode(SUPPLIER_CODE_PREFIX);
    const c = genEntityCode(CUSTOMER_CODE_PREFIX);
    expect(s).toMatch(/^SUP-[2356789A-HJ-NP-Z]{8}$/);
    expect(c).toMatch(/^CUST-[2356789A-HJ-NP-Z]{8}$/);
  });

  it('连续发号互不重复，且避开登记簿里已被他人占用的编码', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const code = genEntityCode(SUPPLIER_CODE_PREFIX);
      expect(seen.has(code)).toBe(false);
      seen.add(code);
    }
    // 登记簿里已占用的编码不得再发出去
    registerEntityCode({ code: 'SUP-AAAAAAAA', kind: 'supplier', owner: 'other', name: '别家供应商' });
    expect(usedEntityCodes().has('SUP-AAAAAAAA')).toBe(true);
    for (let i = 0; i < 200; i++) expect(genEntityCode(SUPPLIER_CODE_PREFIX)).not.toBe('SUP-AAAAAAAA');
  });

  it('本列表现有编码（尚未同步到登记簿）也参与排重', () => {
    const local = ['SUP-BBBBBBBB'];
    for (let i = 0; i < 200; i++) {
      expect(genEntityCode(SUPPLIER_CODE_PREFIX, local)).not.toBe('SUP-BBBBBBBB');
    }
  });

  it('genSupplierCode/genCustomerCode 发号即登记，同码重复登记幂等', () => {
    const s = genSupplierCode(OWNER, '星尚鞋业');
    const c = genCustomerCode(OWNER, '某客户');
    expect(readCodes().map(r => r.code)).toEqual([s, c]);
    expect(readCodes()[0]).toMatchObject({ key: s, kind: 'supplier', owner: OWNER, name: '星尚鞋业' });
    registerEntityCode({ code: s, kind: 'supplier', owner: OWNER, name: '星尚鞋业' });
    expect(readCodes().filter(r => r.code === s).length).toBe(1);
  });
});

describe('存量回填 ensureEntityCodes：幂等、只补缺、列表内重复才重发', () => {
  const opts = {
    kind: 'supplier' as const,
    owner: OWNER,
    prefix: SUPPLIER_CODE_PREFIX,
    codeOf: (x: any) => String(x?.supplierCode || ''),
    setCode: (x: any, code: string) => ({ ...x, supplierCode: code }),
    nameOf: (x: any) => String(x?.supplierName || ''),
  };

  it('缺编码的条目补发新号并登记，已有编码原样保留且不重复登记', () => {
    const list = [
      { id: '1', supplierName: '老供应商', supplierCode: 'SUP-OLD00001' },
      { id: '2', supplierName: '新供应商' },
    ];
    const res = ensureEntityCodes(list, opts);
    expect(res.changed).toBe(true);
    expect(res.list[0].supplierCode).toBe('SUP-OLD00001');
    expect(res.list[1].supplierCode).toMatch(/^SUP-[2356789A-HJ-NP-Z]{8}$/);
    // 只登记新发的号：历史编码不进全局登记簿（避免全局键无谓撞大）
    expect(readCodes().map(r => r.code)).toEqual([res.list[1].supplierCode]);
    expect(res.registered).toBe(1);
  });

  it('重复调用幂等：第二次不再改写任何条目', () => {
    const first = ensureEntityCodes([{ id: '1', supplierName: '甲' }, { id: '2', supplierName: '乙' }], opts);
    const second = ensureEntityCodes(first.list, opts);
    expect(second.changed).toBe(false);
    expect(second.list.map((x: any) => x.supplierCode)).toEqual(first.list.map((x: any) => x.supplierCode));
  });

  it('列表内编码撞号时给后一条重发（同名供应商各自成一条）', () => {
    const list = [
      { id: '1', supplierName: '同名鞋业', supplierCode: 'SUP-DUP00001' },
      { id: '2', supplierName: '同名鞋业', supplierCode: 'SUP-DUP00001' },
    ];
    const res = ensureEntityCodes(list, opts);
    expect(res.changed).toBe(true);
    expect(res.list[0].supplierCode).toBe('SUP-DUP00001');
    expect(res.list[1].supplierCode).not.toBe('SUP-DUP00001');
  });

  it('客户编码回填：客户编码即条目 id，缺 id 或 id 重复才发新号', () => {
    const custOpts = {
      kind: 'customer' as const,
      owner: OWNER,
      prefix: CUSTOMER_CODE_PREFIX,
      codeOf: (x: any) => String(x?.id || ''),
      setCode: (x: any, code: string) => ({ ...x, id: code }),
      nameOf: (x: any) => String(x?.name || ''),
    };
    const res = ensureEntityCodes([
      { id: 'CUST-1795599618851', name: '老客户' },
      { id: '', name: '无编码客户' },
    ], custOpts);
    expect(res.list[0].id).toBe('CUST-1795599618851');
    expect(res.list[1].id).toMatch(/^CUST-[2356789A-HJ-NP-Z]{8}$/);
  });
});

describe('租户客户编码：本公司公司编号 + 8位随机字符', () => {
  it('新客户编码带本公司公司编号前缀和 8 位随机字符，连续发号互不重复', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: OWNER, companyName: '测试公司', companyNo: 'XW27L2R1' },
    ]));
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const code = genCustomerCode(OWNER, `客户${i}`, seen);
      expect(code).toMatch(/^XW27L2R1[2356789A-HJ-NP-Z]{8}$/);
      expect(seen.has(code)).toBe(false);
      seen.add(code);
    }
  });

  it('不同租户使用各自公司编号前缀，不会生成相同的客户编码空间', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'ownerA', companyName: '甲公司', companyNo: 'AAAA1111' },
      { username: 'ownerB', companyName: '乙公司', companyNo: 'BBBB2222' },
    ]));
    const a = genCustomerCode('ownerA', '共同客户');
    const b = genCustomerCode('ownerB', '共同客户');
    expect(a).toMatch(/^AAAA1111[2356789A-HJ-NP-Z]{8}$/);
    expect(b).toMatch(/^BBBB2222[2356789A-HJ-NP-Z]{8}$/);
    expect(a.slice(0, 8)).toBe('AAAA1111');
    expect(b.slice(0, 8)).toBe('BBBB2222');
  });

  it('存量补号同样使用租户格式，历史客户编码原样保留', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: OWNER, companyName: '测试公司', companyNo: 'XW27L2R1' },
    ]));
    const res = ensureEntityCodes([
      { id: 'CUST-1795599618851', name: '老客户' },
      { id: '', name: '待补号客户' },
    ], {
      kind: 'customer' as const,
      owner: OWNER,
      prefix: CUSTOMER_CODE_PREFIX,
      codeOf: (x: any) => String(x?.id || ''),
      setCode: (x: any, code: string) => ({ ...x, id: code }),
      nameOf: (x: any) => String(x?.name || ''),
    });
    expect(res.list[0].id).toBe('CUST-1795599618851');
    expect(res.list[1].id).toMatch(/^XW27L2R1[2356789A-HJ-NP-Z]{8}$/);
    expect(readCodes().map(r => r.code)).toEqual([res.list[1].id]);
  });

  it('老账号没有公司编号时继续使用 CUST- 随机码兜底', () => {
    localStorage.setItem('registeredUsers', JSON.stringify([{ username: OWNER, companyName: '老公司' }]));
    expect(genCustomerCode(OWNER, '客户')).toMatch(/^CUST-[2356789A-HJ-NP-Z]{8}$/);
  });
});

describe('同名拦截 findSameNameEntry', () => {
  const list = [
    { id: 'a', supplierName: '瑞安市星尚鞋业' },
    { id: 'b', supplierName: ' 莱库鞋业 ' },
  ];
  const nameOf = (x: any) => String(x?.supplierName || '');

  it('同名（去空格后全等）命中既有记录', () => {
    expect(findSameNameEntry(list, '瑞安市星尚鞋业', nameOf)?.id).toBe('a');
    expect(findSameNameEntry(list, '莱库鞋业', nameOf)?.id).toBe('b');
  });

  it('不做子串/包含匹配：部分同名不算重复', () => {
    expect(findSameNameEntry(list, '星尚鞋业', nameOf)).toBeNull();
    expect(findSameNameEntry(list, '瑞安市星尚鞋业有限公司', nameOf)).toBeNull();
  });

  it('编辑场景排除自身；空名称不拦截', () => {
    expect(findSameNameEntry(list, '瑞安市星尚鞋业', nameOf, 'a', (x: any) => x.id)).toBeNull();
    expect(findSameNameEntry(list, '', nameOf)).toBeNull();
    expect(findSameNameEntry(null, '瑞安市星尚鞋业', nameOf)).toBeNull();
  });
});

describe('写入侧按名称唯一命中取编码（同名多条宁缺毋滥）', () => {
  it('唯一命中返回编码，同名多条返回空串', () => {
    put(K_SUP_LIST, [
      { id: '1', supplierName: '唯一供应商', supplierCode: 'SUP-UNIQ0001' },
      { id: '2', supplierName: '同名鞋业', supplierCode: 'SUP-SAME0001' },
      { id: '3', supplierName: '同名鞋业', supplierCode: 'SUP-SAME0002' },
    ]);
    expect(uniqueCodeByName(K_SUP_LIST, '唯一供应商', (r: any) => r.supplierCode, (r: any) => r.supplierName)).toBe('SUP-UNIQ0001');
    expect(uniqueCodeByName(K_SUP_LIST, '同名鞋业', (r: any) => r.supplierCode, (r: any) => r.supplierName)).toBe('');
    expect(uniqueCodeByName(K_SUP_LIST, '不存在的供应商', (r: any) => r.supplierCode, (r: any) => r.supplierName)).toBe('');
  });

  it('resolveCustomerCode：已知档案 id 能对上就直接用，否则按名称唯一命中', () => {
    put(K_CUST_LIST, [
      { id: 'CUST-KEEP0001', name: '客户甲' },
      { id: 'CUST-KEEP0002', name: '客户乙' },
    ]);
    expect(resolveCustomerCode(OWNER, '客户甲', 'CUST-KEEP0001')).toBe('CUST-KEEP0001');
    // 传入的 id 不在客户列表（如已绑定采购商的 BIND-* 行）→ 不按它落编码，改按名称唯一命中
    expect(resolveCustomerCode(OWNER, '客户乙', 'BIND-001')).toBe('CUST-KEEP0002');
    expect(resolveCustomerCode(OWNER, '查无此客户', 'BIND-002')).toBe('');
  });
});

describe('匹配层：编码优先，编码不在本方列表则不按名称并入', () => {
  /** 本方列表：一家在册供应商「星尚鞋业」，编码 SUP-MINE0001 */
  const seedMyList = () => put(K_SUP_LIST, [
    { id: 'sp-1', supplierName: '星尚鞋业', supplierCode: 'SUP-MINE0001', cooperationStatus: 'pending' },
  ]);

  it('账单行带本方编码 → 计入该供应商采购金额', async () => {
    seedMyList();
    put(K_SUP_BILLS, [{ supplier: '星尚鞋业', supplierCode: 'SUP-MINE0001', totalAmount: 100 }]);
    await refreshSupplierPurchase(OWNER, ['星尚鞋业']);
    expect(loadSupplierSummary(OWNER)['星尚鞋业'].purchaseTotal).toBe(10000);
  });

  it('账单行带的是别家编码（名称与我列表里的供应商相同）→ 一分钱都不并入', async () => {
    seedMyList();
    put(K_SUP_BILLS, [
      { supplier: '星尚鞋业', supplierCode: 'SUP-MINE0001', totalAmount: 100 },
      { supplier: '星尚鞋业', supplierCode: 'SUP-OTHER999', totalAmount: 888 },
    ]);
    await refreshSupplierPurchase(OWNER, ['星尚鞋业']);
    expect(loadSupplierSummary(OWNER)['星尚鞋业'].purchaseTotal).toBe(10000);
  });

  it('付款台账同理：列表外编码的付款不计入已付货款，也不出现在明细里', () => {
    seedMyList();
    put(K_SUP_PAY, [
      { key: 'p1', supplierName: '星尚鞋业', supplierCode: 'SUP-MINE0001', amountCents: 5000 },
      { key: 'p2', supplierName: '星尚鞋业', supplierCode: 'SUP-OTHER999', amountCents: 77700 },
    ]);
    refreshSupplierPaid(OWNER, ['星尚鞋业']);
    const entry = loadSupplierSummary(OWNER)['星尚鞋业'];
    expect(entry.paidTotal).toBe(5000);
    expect(entry.paidCount).toBe(1);
    const rows = loadSupplierPayments(OWNER, '星尚鞋业', 'SUP-MINE0001');
    expect(rows.map(r => r.key)).toEqual(['p1']);
  });

  it('未带编码的历史行仍按名称口径计入（向后兼容，不因上线编码而丢历史数据）', async () => {
    seedMyList();
    put(K_SUP_BILLS, [{ supplier: '星尚鞋业', totalAmount: 60 }]);
    put(K_SUP_PAY, [{ key: 'p9', supplierName: '星尚鞋业', amountCents: 6000 }]);
    await refreshSupplierPurchase(OWNER, ['星尚鞋业']);
    refreshSupplierPaid(OWNER, ['星尚鞋业']);
    const entry = loadSupplierSummary(OWNER)['星尚鞋业'];
    expect(entry.purchaseTotal).toBe(6000);
    expect(entry.paidTotal).toBe(6000);
  });

  it('本方列表读不到编码体系时禁用编码层：带编码的行退回名称口径，不得把汇总算成 0', async () => {
    // 列表镜像未水合（键不存在）：编码层关闭
    put(K_SUP_BILLS, [{ supplier: '星尚鞋业', supplierCode: 'SUP-MINE0001', totalAmount: 42 }]);
    await refreshSupplierPurchase(OWNER, ['星尚鞋业']);
    expect(loadSupplierSummary(OWNER)['星尚鞋业'].purchaseTotal).toBe(4200);
  });
});
