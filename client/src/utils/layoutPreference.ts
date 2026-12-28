/**
 * 页面布局偏好（列显隐/顺序、列宽、每页条数等）。
 *
 * 基础数据等页面的布局按“当前登录账号”保存：主账号用自身用户名，子账号用子账号用户名。
 * 数据归属仍按租户主账号隔离，只有这些界面偏好需要主账号与子账号各自独立。
 */
import { getSessionOwner, getSessionUsername } from './dataOwner';
import { safeSetItem } from './storageQuota';

/** 允许按当前登录账号独立同步的布局键前缀。 */
export const PERSONAL_LAYOUT_PREFIXES = [
  'visible_columns_',
  'vc_merged_',
  'colWidths_',
  'mainTablePageSize_',
  'detail_bom_name_fields_',
  'moldFieldOrder_',
  'moldFieldVis_',
];

/** 当前登录账号；会话极端缺失时回落到租户主账号，避免写到空桶。 */
export function getLayoutOwner(): string {
  return String(getSessionUsername() || getSessionOwner() || '').trim();
}

export function isPersonalLayoutKey(key: string): boolean {
  return PERSONAL_LAYOUT_PREFIXES.some(prefix => String(key || '').startsWith(prefix));
}

/**
 * 是否属于当前登录账号自己的布局键。
 * 同步层据此放行“子账号后缀”的键；其他业务数据仍只允许主账号后缀。
 */
export function isOwnPersonalLayoutKey(key: string): boolean {
  if (!isPersonalLayoutKey(key)) return false;
  const username = String(getSessionUsername() || '').trim();
  if (!username) return false;
  const idx = String(key).lastIndexOf('_');
  return idx >= 0 && String(key).slice(idx + 1) === username;
}

/**
 * 读取布局：优先当前账号自己的键；没有时回退到旧版按主账号共享的键。
 * 只读不写，调用方可在服务端拉取完成后再调用 ensureOwnLayoutPreference 固化个人副本。
 */
export function readLayoutPreference(key: string, legacyKey?: string): string | null {
  try {
    const own = localStorage.getItem(key);
    if (own !== null) return own;
    if (legacyKey && legacyKey !== key) {
      const legacy = localStorage.getItem(legacyKey);
      if (legacy !== null) return legacy;
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 首次为子账号建立独立布局副本：服务端确认/拉取完成后调用。
 * 若自己的键已存在则不动；否则把旧共享值写入自己的键，后续调整互不影响。
 */
export function ensureOwnLayoutPreference(key: string, legacyKey?: string): string | null {
  const value = readLayoutPreference(key, legacyKey);
  if (value === null) return null;
  try {
    if (localStorage.getItem(key) === null) safeSetItem(key, value);
  } catch { /* ignore */ }
  return value;
}

export function writeLayoutPreference(key: string, value: string): boolean {
  try { return safeSetItem(key, value); } catch { return false; }
}
