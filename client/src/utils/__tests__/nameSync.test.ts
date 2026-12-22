// 主体身份索引单测：保证「凭证优先、名称兜底」与「同名歧义不得误归一」两条不变量
import { buildCredIndex, buildCompanyCredMap, resolveCompanyCred, resolveLatestCompanyName, resolveRegisteredParty, repairCounterpartyNames } from '../nameSync';

/** 播种注册账号表与改名链：u1 经历 旧名→中间名→新名 两次改名；X 名为未注册主体的改名 */
const seed = () => {
  localStorage.clear();
  localStorage.setItem('registeredUsers', JSON.stringify([
    { username: 'u1', companyName: '甲公司新名', companyShortName: '甲公司', companyNo: 'N1' },
    { username: 'u2', companyName: '同名公司', companyNo: 'N2' },
    { username: 'u3', companyName: '同名公司', companyNo: 'N3' },
  ]));
  localStorage.setItem('company_renames', JSON.stringify([
    // 乱序写入，索引内部必须按 ts 排序后再折叠链
    { key: 'k2', username: 'u1', oldName: '中间甲公司', newName: '甲公司新名', ts: 2000 },
    { key: 'k1', username: 'u1', oldName: '甲公司旧名', newName: '中间甲公司', ts: 1000 },
    { key: 'k3', username: '', oldName: 'X旧名', newName: 'X新名', ts: 1500 },
  ]));
};

beforeEach(() => seed());

describe('buildCredIndex 身份键', () => {
  it('账号凭证优先于名称', () => {
    const idx = buildCredIndex();
    expect(idx.identity({ username: 'u1', name: '随手写的名字' })).toBe('u:u1');
  });

  it('公司编号可独立定位主体', () => {
    const idx = buildCredIndex();
    expect(idx.identity({ no: 'N1' })).toBe('u:u1');
  });

  it('改名链上任意旧名与新名归一为同一主体', () => {
    const idx = buildCredIndex();
    expect(idx.identityOfName('甲公司旧名')).toBe('u:u1');
    expect(idx.identityOfName('中间甲公司')).toBe('u:u1');
    expect(idx.identityOfName('甲公司新名')).toBe('u:u1');
    expect(idx.identityOfName('甲公司')).toBe('u:u1'); // 简称同样可解析
  });

  it('未注册主体退化为折叠名匹配，行为与旧实现一致', () => {
    const idx = buildCredIndex();
    expect(idx.identityOfName('路人公司')).toBe('n:路人公司');
    // 未注册但有改名链时，旧名与新名仍归一（链折叠生效）
    expect(idx.identityOfName('X旧名')).toBe('n:X新名');
    expect(idx.identityOfName('X旧名')).toBe(idx.identityOfName('X新名'));
  });

  it('同名多账号属歧义，禁止按名称归到任一账号', () => {
    const idx = buildCredIndex();
    expect(idx.identityOfName('同名公司')).toBe('n:同名公司');
    expect(idx.credOfName('同名公司')).toBeNull();
  });

  it('无任何可定位信息时返回空串', () => {
    const idx = buildCredIndex();
    expect(idx.identity({})).toBe('');
    expect(idx.identityOfName('   ')).toBe('');
  });

  it('重复构建索引结果稳定（无跨调用状态残留）', () => {
    const a = buildCredIndex();
    const b = buildCredIndex();
    expect(a.identityOfName('甲公司旧名')).toBe(b.identityOfName('甲公司新名'));
    expect(a.currentNameOf('X旧名')).toBe(b.currentNameOf('X旧名'));
  });
});

describe('buildCredIndex 展示名与同主体判定', () => {
  it('currentNameOf 取注册账号表的当前公司全称', () => {
    const idx = buildCredIndex();
    expect(idx.currentNameOf('甲公司旧名')).toBe('甲公司新名');
    expect(idx.currentNameOf('甲公司新名')).toBe('甲公司新名');
  });

  it('currentNameOf 对未注册主体返回链尾名', () => {
    const idx = buildCredIndex();
    expect(idx.currentNameOf('X旧名')).toBe('X新名');
  });

  it('currentNameOf 对无链可折的名称保持原样', () => {
    const idx = buildCredIndex();
    expect(idx.currentNameOf('路人公司')).toBe('路人公司');
    expect(idx.currentNameOf('')).toBe('');
  });

  it('isSameParty 认得改名前后的同一主体', () => {
    const idx = buildCredIndex();
    expect(idx.isSameParty('甲公司旧名', '甲公司新名')).toBe(true);
    expect(idx.isSameParty('甲公司', '甲公司新名')).toBe(true);
    expect(idx.isSameParty('X旧名', 'X新名')).toBe(true);
  });

  it('isSameParty 对明确不同或空白的主体返回 false', () => {
    const idx = buildCredIndex();
    expect(idx.isSameParty('甲公司新名', '路人公司')).toBe(false);
    expect(idx.isSameParty('', '甲公司新名')).toBe(false);
    expect(idx.isSameParty('甲公司新名', '  ')).toBe(false);
  });
});

describe('buildCredIndex 主/子账号同一主体归一（生产回归：客户公司含子账号致采购总额全为0）', () => {
  /** m1 主账号 + s1（子）+ s2（孙，多级链）共用公司名；orphan 父账号不在表内（断链） */
  const seedFamily = () => {
    localStorage.clear();
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'm1', companyName: '丙公司', companyNo: 'N9' },
      { username: 's1', isSubAccount: true, parentAccount: 'm1', companyName: '丙公司' },
      { username: 's2', isSubAccount: true, parentAccount: 's1', companyName: '丙公司' },
      { username: 'orphan', isSubAccount: true, parentAccount: 'ghost', companyName: '断链公司' },
    ]));
    localStorage.setItem('company_renames', '[]');
  };

  it('同名候选全在同一主账号链下不再判歧义，解析为主账号', () => {
    seedFamily();
    const idx = buildCredIndex();
    expect(idx.identityOfName('丙公司')).toBe('u:m1');
    expect(idx.credOfName('丙公司')).toEqual({ username: 'm1', companyNo: 'N9' });
  });

  it('子账号/多级孙账号凭证归一为主账号身份键', () => {
    seedFamily();
    const idx = buildCredIndex();
    expect(idx.identity({ username: 's1' })).toBe('u:m1');
    expect(idx.identity({ username: 's2' })).toBe('u:m1');
    expect(idx.identity({ username: 's1' })).toBe(idx.identityOfName('丙公司'));
    expect(idx.isSameParty('丙公司', '断链公司')).toBe(false);
  });

  it('断链子账号（父账号不在表内）就地停止不归一，身份键仍为自身', () => {
    seedFamily();
    const idx = buildCredIndex();
    expect(idx.identity({ username: 'orphan' })).toBe('u:orphan');
    expect(idx.identityOfName('断链公司')).toBe('u:orphan');
  });

  it('同公司名下混合独立账号与家族账号仍判歧义，禁止归到任一账号', () => {
    localStorage.clear();
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'm1', companyName: '丁公司' },
      { username: 's1', isSubAccount: true, parentAccount: 'm1', companyName: '丁公司' },
      { username: 'x9', companyName: '丁公司' },
    ]));
    localStorage.setItem('company_renames', '[]');
    const idx = buildCredIndex();
    expect(idx.identityOfName('丁公司')).toBe('n:丁公司');
  });
});

describe('公司凭证映射与展示名：同名两家独立公司不得 find-first', () => {
  it('歧义公司名不建凭证映射，编号键仍可独立定位', () => {
    const m = buildCompanyCredMap();
    expect(m.get('同名公司')).toBeUndefined();
    expect(resolveCompanyCred('同名公司')).toBeNull();
    expect(m.get('N2')).toEqual({ username: 'u2', companyNo: 'N2' });
    expect(m.get('N3')).toEqual({ username: 'u3', companyNo: 'N3' });
    expect(m.get('甲公司')).toEqual({ username: 'u1', companyNo: 'N1' });
  });

  it('主/子账号共用公司名不算歧义，仍解析出凭证', () => {
    localStorage.clear();
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'm1', companyName: '丙公司', companyNo: 'N9' },
      { username: 's1', isSubAccount: true, parentAccount: 'm1', companyName: '丙公司' },
    ]));
    localStorage.setItem('company_renames', '[]');
    expect(buildCompanyCredMap().get('丙公司')).toEqual({ username: 'm1', companyNo: 'N9' });
  });

  it('resolveLatestCompanyName 账号凭证优先，歧义名不得显示别家全称', () => {
    expect(resolveLatestCompanyName('随手写的名字', 'u1')).toBe('甲公司新名');
    // 同名两家公司：无账号凭证时宁可退回原名/改名链，也不能猜成 u2 或 u3
    expect(resolveLatestCompanyName('同名公司', '')).toBe('同名公司');
    expect(resolveLatestCompanyName('甲公司旧名', '')).toBe('甲公司新名');
  });
});

describe('repairCounterpartyNames 凭证回填：歧义名宁缺不错', () => {
  const seedBills = (rows: any[]) => {
    localStorage.setItem('purchaser_bills_shop-owner-1', JSON.stringify(rows));
  };

  it('唯一公司名回填账号+编号', () => {
    seedBills([{ key: 'b1', supplier: '甲公司新名', supplierName: '甲公司新名', totalAmount: 100 }]);
    repairCounterpartyNames();
    const list = JSON.parse(localStorage.getItem('purchaser_bills_shop-owner-1') || '[]');
    expect(list[0].supplierUsername).toBe('u1');
    expect(list[0].supplierNo).toBe('N1');
  });

  it('同名两家公司时绝不回填凭证（否则把别家账号写进本行，商品/账单/额度全串号）', () => {
    seedBills([{ key: 'b2', supplier: '同名公司', supplierName: '同名公司', totalAmount: 200 }]);
    repairCounterpartyNames();
    const list = JSON.parse(localStorage.getItem('purchaser_bills_shop-owner-1') || '[]');
    expect(list[0].supplierUsername).toBeUndefined();
    expect(list[0].supplierNo).toBeUndefined();
    expect(list[0].supplierName).toBe('同名公司');
  });

  it('已有凭证的行按账号刷新名称，不受同名歧义影响', () => {
    seedBills([{ key: 'b3', supplier: '同名公司', supplierName: '同名公司', supplierUsername: 'u3', totalAmount: 300 }]);
    repairCounterpartyNames();
    const list = JSON.parse(localStorage.getItem('purchaser_bills_shop-owner-1') || '[]');
    expect(list[0].supplierUsername).toBe('u3');
    expect(list[0].supplierNo).toBe('N3');
  });
});

describe('同名公司改名隔离与客户编码归属回归', () => {
  const owner = 'shop-owner-1';
  const seedDuplicate = () => {
    localStorage.clear();
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'laiku-renamed', companyName: '瑞安市测试3鞋业有限公司', companyNo: 'N1' },
      { username: 'laiku-real', companyName: '瑞安市莱库鞋业有限公司', companyNo: 'N2' },
    ]));
    localStorage.setItem('company_renames', JSON.stringify([
      { key: 'r1', username: 'laiku-renamed', companyNo: 'N1', oldName: '瑞安市莱库鞋业有限公司', newName: '瑞安市测试3鞋业有限公司', ts: 1000 },
    ]));
    localStorage.setItem(`customers_${owner}`, JSON.stringify([
      { key: 'c2', id: 'CUST-2', name: '瑞安市莱库鞋业有限公司', purchaserUsername: 'laiku-real', purchaserNo: 'N2' },
      { key: 'c3', id: 'CUST-DIRECT', name: '直接客户旧名' },
    ]));
  };

  it('同名旧名称同时命中历史改名账号和现存同名账号时按歧义处理', () => {
    seedDuplicate();
    const idx = buildCredIndex();
    expect(idx.identity({ name: '瑞安市莱库鞋业有限公司' })).toBe('n:瑞安市莱库鞋业有限公司');
    expect(idx.identity({ no: 'N2', name: '瑞安市测试3鞋业有限公司' })).toBe('u:laiku-real');
    expect(idx.identity({ no: 'N1', name: '瑞安市莱库鞋业有限公司' })).toBe('u:laiku-renamed');
    expect(resolveLatestCompanyName('瑞安市莱库鞋业有限公司', '')).toBe('瑞安市莱库鞋业有限公司');
    expect(resolveLatestCompanyName('瑞安市莱库鞋业有限公司', 'laiku-real')).toBe('瑞安市莱库鞋业有限公司');
    expect(resolveLatestCompanyName('瑞安市莱库鞋业有限公司', 'laiku-renamed')).toBe('瑞安市测试3鞋业有限公司');
    expect(buildCompanyCredMap().get('瑞安市莱库鞋业有限公司')).toBeUndefined();
    expect(resolveRegisteredParty({ no: 'N2', name: '瑞安市测试3鞋业有限公司' })).toEqual({
      username: 'laiku-real', companyNo: 'N2', companyName: '瑞安市莱库鞋业有限公司',
    });
    expect(resolveRegisteredParty({ no: 'N1' })?.companyName).toBe('瑞安市测试3鞋业有限公司');
  });

  it('订单名称按客户编码/凭证纠偏，不把同名另一家的旧名批量改成测试3', () => {
    seedDuplicate();
    const ordersKey = `pageData_sales_order-manage_${owner}`;
    localStorage.setItem(ordersKey, JSON.stringify([
      { id: 'o1', customerCode: 'CUST-2', customerName: '瑞安市测试3鞋业有限公司', customerUsername: 'laiku-renamed', customerNo: 'N1' },
      { id: 'o2', customerName: '瑞安市莱库鞋业有限公司', customerUsername: 'laiku-real', customerNo: 'N2' },
      { id: 'o3', customerName: '瑞安市莱库鞋业有限公司', customerUsername: 'laiku-renamed', customerNo: 'N1' },
      { id: 'o4', customerName: '瑞安市莱库鞋业有限公司' },
    ]));
    repairCounterpartyNames();
    const orders = JSON.parse(localStorage.getItem(ordersKey) || '[]');
    expect(orders.find((o: any) => o.id === 'o1').customerName).toBe('瑞安市莱库鞋业有限公司');
    expect(orders.find((o: any) => o.id === 'o1').customerUsername).toBe('laiku-real');
    expect(orders.find((o: any) => o.id === 'o1').customerNo).toBe('N2');
    expect(orders.find((o: any) => o.id === 'o2').customerName).toBe('瑞安市莱库鞋业有限公司');
    expect(orders.find((o: any) => o.id === 'o3').customerName).toBe('瑞安市测试3鞋业有限公司');
    expect(orders.find((o: any) => o.id === 'o4').customerName).toBe('瑞安市莱库鞋业有限公司');
    expect(orders.find((o: any) => o.id === 'o4').customerNo).toBeUndefined();
  });

  it('未合作直接客户无公司编号时按客户编码回填客户档案的最新名称', () => {
    seedDuplicate();
    const customersKey = `customers_${owner}`;
    const customers = JSON.parse(localStorage.getItem(customersKey) || '[]');
    customers[1].name = '直接客户新名';
    localStorage.setItem(customersKey, JSON.stringify(customers));
    const ordersKey = `pageData_sales_order-manage_${owner}`;
    localStorage.setItem(ordersKey, JSON.stringify([
      { id: 'o-direct', customerCode: 'CUST-DIRECT', customerName: '直接客户旧名' },
    ]));
    repairCounterpartyNames();
    const order = JSON.parse(localStorage.getItem(ordersKey) || '[]')[0];
    expect(order.customerCode).toBe('CUST-DIRECT');
    expect(order.customerName).toBe('直接客户新名');
    expect(order.customerNo).toBeUndefined();
    expect(order.customerUsername).toBeUndefined();
  });
});
