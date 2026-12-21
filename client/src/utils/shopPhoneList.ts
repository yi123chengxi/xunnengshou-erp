export const SHOP_PHONE_LIST_PREFIX = 'shop_phone_list_';

export interface ShopPhoneRecord {
  key: string;
  phone: string;
  phoneOwner: string;
  user: string;
  remark: string;
  createdAt: string;
  updatedAt?: number;
}

export const shopPhoneListKey = (owner: string): string =>
  `${SHOP_PHONE_LIST_PREFIX}${owner}`;

/**
 * 比较号码时只保留核心号码：忽略空格、横线、括号，并兼容历史数据里
 * “18968738732（易总黑色苹果手机）”这种号码后附带说明的写法。
 * 展示与保存仍保留用户输入的原样。
 */
export const normalizeShopPhone = (value: unknown): string => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const phonePart = raw.match(/\+?\d[\d\s\-()（）]*/);
  return (phonePart ? phonePart[0] : raw).replace(/[\s\-()（）]/g, '');
};

const textOf = (value: unknown): string => String(value ?? '').trim();

export const parseShopPhoneList = (raw: string | null): ShopPhoneRecord[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(item => item && typeof item === 'object')
      .map((item: any, index: number) => {
        const phone = textOf(item.phone);
        return {
          key: textOf(item.key || item.id) || `phone-${normalizeShopPhone(phone) || index}`,
          phone,
          phoneOwner: textOf(item.phoneOwner ?? item.ownerName ?? item.owner),
          user: textOf(item.user ?? item.userName),
          remark: textOf(item.remark),
          createdAt: textOf(item.createdAt),
          ...(Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0
            ? { updatedAt: Number(item.updatedAt) }
            : {}),
        } as ShopPhoneRecord;
      });
  } catch {
    return [];
  }
};

export const readShopPhoneList = (owner: string): ShopPhoneRecord[] => {
  try {
    return parseShopPhoneList(localStorage.getItem(shopPhoneListKey(owner)));
  } catch {
    return [];
  }
};

/**
 * 按手机号汇总店铺列表引用的平台（去重、保持店铺列表顺序）。
 * 用于“手机号列表 → 使用平台”列，号码格式与店铺数量统计保持同一归一化口径。
 */
export const platformsByShopPhone = (
  shops: Array<{ shopPhone?: unknown; platform?: unknown }>,
): Map<string, string[]> => {
  const map = new Map<string, string[]>();
  (Array.isArray(shops) ? shops : []).forEach(shop => {
    const phone = normalizeShopPhone(shop?.shopPhone);
    const platform = textOf(shop?.platform);
    if (!phone || !platform) return;
    const list = map.get(phone) || [];
    if (!list.includes(platform)) list.push(platform);
    map.set(phone, list);
  });
  return map;
};
