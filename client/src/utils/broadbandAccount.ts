export interface BroadbandShopLike {
  key?: string;
  companyName?: string;
  broadbandAccount?: string;
}

export const normalizeBroadbandAccount = (value: unknown): string =>
  String(value || '').trim().toLowerCase().replace(/[\s\-—–()（）]+/g, '');

export const normalizeBroadbandCompany = (value: unknown): string =>
  String(value || '').trim().replace(/\s+/g, '');

/** 同一宽带账号被不同公司名称的店铺使用时，需要提示可能串店。 */
export const isBroadbandCompanyConflict = (
  target: BroadbandShopLike,
  shops: BroadbandShopLike[],
): boolean => {
  const account = normalizeBroadbandAccount(target.broadbandAccount);
  if (!account) return false;
  const companies = new Set(
    (shops || [])
      .filter(shop => normalizeBroadbandAccount(shop.broadbandAccount) === account)
      .map(shop => normalizeBroadbandCompany(shop.companyName)),
  );
  return companies.size > 1;
};

