import {
  normalizeShopPhone,
  parseShopPhoneList,
  platformsByShopPhone,
  readShopPhoneList,
  shopPhoneListKey,
} from '../shopPhoneList';

describe('店铺手机号列表 JSON 数据', () => {
  const owner = 'phoneowner1';

  beforeEach(() => localStorage.clear());

  it('手机号比较忽略空格、横线和括号', () => {
    expect(normalizeShopPhone(' 138-0013-8000 ')).toBe('13800138000');
    expect(normalizeShopPhone('（0571）8888 6666')).toBe('057188886666');
  });

  it('历史“手机号（使用人或备注）”格式仍能关联到手机号列表', () => {
    expect(normalizeShopPhone('18968738732（易总黑色苹果手机）')).toBe('18968738732');
    expect(normalizeShopPhone('17121083308(财务手机)')).toBe('17121083308');
  });

  it('能从 JSON 解析完整字段并兼容旧字段名', () => {
    const list = parseShopPhoneList(JSON.stringify([
      { key: 'p1', phone: '13800138000', phoneOwner: '张三', user: '李四', remark: '主号', createdAt: '2026-12-16' },
      { id: 'p2', phone: '13900139000', ownerName: '王五', userName: '赵六', remark: '备用' },
    ]));
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ phone: '13800138000', phoneOwner: '张三', user: '李四', remark: '主号' });
    expect(list[1]).toMatchObject({ key: 'p2', phoneOwner: '王五', user: '赵六' });
  });

  it('按主账号保存到独立的 JSON 数据键', () => {
    const key = shopPhoneListKey(owner);
    const json = JSON.stringify([{ key: 'p1', phone: '13800138000', phoneOwner: '张三', user: '李四', remark: '' }]);
    localStorage.setItem(key, json);
    expect(key).toBe(`shop_phone_list_${owner}`);
    expect(readShopPhoneList(owner)).toHaveLength(1);
  });

  it('按手机号汇总店铺引用平台，自动去重并保持店铺顺序', () => {
    const map = platformsByShopPhone([
      { shopPhone: '138-0013-8000', platform: '淘宝' },
      { shopPhone: '13800138000（主号）', platform: '拼多多' },
      { shopPhone: '13800138000', platform: '淘宝' },
      { shopPhone: '13900139000', platform: '' },
      { shopPhone: '', platform: '抖音' },
    ]);
    expect(map.get('13800138000')).toEqual(['淘宝', '拼多多']);
    expect(map.has('13900139000')).toBe(false);
  });
});
