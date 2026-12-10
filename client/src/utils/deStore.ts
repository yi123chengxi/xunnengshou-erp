export type DeStoreStatus = 'applying' | 'completed';

export interface DeStoreRefundAccountSnapshot {
  key: string;
  name: string;
  tail: string;
  bankName: string;
  accountType: string;
}

export interface ShopDeStoreState {
  deStoreStatus?: DeStoreStatus;
  deStoreAppliedAt?: string;
  deStoreExpectedCompleteAt?: string;
  deStoreScreenshot?: string;
  deStoreScreenshotId?: string;
  deStoreRefundAccount?: DeStoreRefundAccountSnapshot;
  deStoreAppliedBy?: string;
  deStoreCompletedAt?: string;
  deStoreCompletedBy?: string;
}

export const canApplyDeStore = (shop: ShopDeStoreState): boolean => !shop.deStoreStatus;

export const isDeStoreApplying = (shop: ShopDeStoreState): boolean =>
  shop.deStoreStatus === 'applying';

export const canCompleteDeStore = (
  shop: ShopDeStoreState,
  hasPermission: boolean,
  canEdit: boolean,
): boolean => hasPermission && canEdit && isDeStoreApplying(shop);

export const canDeleteShopAfterDeStore = (shop: ShopDeStoreState): boolean =>
  shop.deStoreStatus === 'completed';

export const deStoreRefundAccountSnapshotOf = (account: any): DeStoreRefundAccountSnapshot => ({
  key: String(account?.key ?? account?.id ?? ''),
  name: String(account?.name || account?.shortName || '').trim(),
  tail: String(account?.bankAccountNo || '').replace(/\s+/g, '').slice(-4),
  bankName: String(account?.bankName || '').trim(),
  accountType: String(account?.accountType || '').trim(),
});
