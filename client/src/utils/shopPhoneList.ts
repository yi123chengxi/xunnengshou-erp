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

/** 比较号码时忽略空格、横线和括号，展示与保存仍保留用户输入格式。 */
export const normalizeShopPhone = (value: unknown): string =>
  String(value ?? '').trim().replace(/[\s\-()（）]/g, '');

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
