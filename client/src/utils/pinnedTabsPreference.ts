/**
 * 固定标签的账号级云端偏好。
 *
 * - 云端按“当前登录账号 + supplier/purchaser”隔离保存；
 * - 本机缓存也按账号隔离，首次升级时兼容读取旧版全局 localStorage；
 * - 网络失败时界面仍保持本机结果，下一次固定/取消固定会继续尝试保存。
 */
import request from './request';

export type PinnedTabsScope = 'supplier' | 'purchaser';

export interface TabPreferenceLike {
  key: string;
  title: string;
  path: string;
  pinned?: boolean;
}

export interface PinnedTabPreference extends TabPreferenceLike {
  pinned: true;
}

export interface PinnedTabsPreferenceResult {
  exists: boolean;
  items: PinnedTabPreference[];
  updatedAt: number;
}

const LEGACY_STORAGE_KEYS: Record<PinnedTabsScope, string> = {
  supplier: 'supplier_pinned_tabs',
  purchaser: 'purchaser_pinned_tabs',
};
const CACHE_VERSION = 'v2';
const MAX_TABS = 80;
const MAX_KEY_LENGTH = 160;
const MAX_TITLE_LENGTH = 120;
const MAX_PATH_LENGTH = 500;

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

export function sanitizePinnedTabs(value: unknown): PinnedTabPreference[] {
  if (!Array.isArray(value)) return [];
  const out: PinnedTabPreference[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (out.length >= MAX_TABS) break;
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const key = cleanText(item.key, MAX_KEY_LENGTH);
    const title = cleanText(item.title, MAX_TITLE_LENGTH);
    const path = cleanText(item.path, MAX_PATH_LENGTH);
    if (!key || !title || !path || seen.has(key)) continue;
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) continue;
    seen.add(key);
    out.push({ key, title, path, pinned: true });
  }
  return out;
}

export function toPinnedTabPreferences(tabs: TabPreferenceLike[]): PinnedTabPreference[] {
  return sanitizePinnedTabs((tabs || []).filter(tab => tab?.pinned));
}

export function getTabsPreferenceUsername(): string {
  try {
    return String(localStorage.getItem('username') || '').trim();
  } catch {
    return '';
  }
}

function scopedCacheKey(scope: PinnedTabsScope, username: string): string {
  return `ui_pinned_tabs_${CACHE_VERSION}_${scope}_${encodeURIComponent(username)}`;
}

function legacyOwnerKey(scope: PinnedTabsScope): string {
  return `ui_pinned_tabs_${CACHE_VERSION}_${scope}_owner`;
}

function parseCachedTabs(
  raw: string,
  legacyToTab: (key: string) => TabPreferenceLike,
): PinnedTabPreference[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    if (parsed.length > 0 && typeof parsed[0] === 'string') {
      return sanitizePinnedTabs(parsed.map((key: string) => legacyToTab(key)));
    }
    return sanitizePinnedTabs(parsed);
  } catch {
    return [];
  }
}

/**
 * 读取当前账号的本机缓存。没有账号级缓存时，仅在旧版全局键尚未被其他账号认领时
 * 迁移一次，避免同一浏览器切换账号后把上一个账号的固定标签带给新账号。
 */
export function readCachedPinnedTabs(
  scope: PinnedTabsScope,
  username: string,
  legacyToTab: (key: string) => TabPreferenceLike,
): PinnedTabPreference[] {
  if (!username) return [];
  try {
    const scopedRaw = localStorage.getItem(scopedCacheKey(scope, username));
    if (scopedRaw !== null) return parseCachedTabs(scopedRaw, legacyToTab);

    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEYS[scope]);
    if (legacyRaw === null) return [];
    const owner = localStorage.getItem(legacyOwnerKey(scope));
    if (owner && owner !== username) return [];

    const migrated = parseCachedTabs(legacyRaw, legacyToTab);
    writeCachedPinnedTabs(scope, username, migrated);
    return migrated;
  } catch {
    return [];
  }
}

export function writeCachedPinnedTabs(
  scope: PinnedTabsScope,
  username: string,
  tabs: Array<TabPreferenceLike | PinnedTabPreference>,
): void {
  if (!username) return;
  try {
    localStorage.setItem(
      scopedCacheKey(scope, username),
      JSON.stringify(toPinnedTabPreferences(tabs)),
    );
    localStorage.setItem(legacyOwnerKey(scope), username);
  } catch {
    // 本地缓存失败不影响云端保存；界面内存状态仍然有效。
  }
}

export async function fetchPinnedTabsPreference(
  scope: PinnedTabsScope,
  signal?: AbortSignal,
): Promise<PinnedTabsPreferenceResult> {
  const response = await request.get('/user-preferences/pinned-tabs', {
    params: { scope },
    timeout: 15000,
    signal,
  });
  const data = response.data?.data;
  if (response.data?.code !== 200 || !data) {
    throw new Error(response.data?.message || '固定标签读取失败');
  }
  return {
    exists: data.exists === true,
    items: sanitizePinnedTabs(data.items),
    updatedAt: Number(data.updatedAt) || 0,
  };
}

export async function savePinnedTabsPreference(
  scope: PinnedTabsScope,
  tabs: Array<TabPreferenceLike | PinnedTabPreference>,
): Promise<void> {
  const items = sanitizePinnedTabs(tabs);
  const response = await request.put('/user-preferences/pinned-tabs', {
    scope,
    items,
  }, { timeout: 15000 });
  if (response.data?.code !== 200) {
    throw new Error(response.data?.message || '固定标签保存失败');
  }
}

/**
 * 用云端固定标签重建标签栏：
 * - 首页始终排第一；
 * - 云端固定项按顺序恢复；
 * - 加载期间用户手动固定/取消固定（overrides）优先于云端旧值；
 * - 加载期间已打开但未固定的页面继续保留在右侧，不因同步被关掉。
 */
export function applyRemotePinnedTabs<T extends TabPreferenceLike>(
  currentTabs: T[],
  remoteItems: PinnedTabPreference[],
  overrides?: Map<string, boolean>,
): { tabs: T[]; pinned: PinnedTabPreference[] } {
  const currentByKey = new Map(currentTabs.map(tab => [tab.key, tab]));
  const out: T[] = [];
  const seen = new Set<string>();

  const home = currentByKey.get('dashboard');
  if (home) {
    out.push({ ...home, pinned: true });
    seen.add(home.key);
  }

  for (const item of sanitizePinnedTabs(remoteItems)) {
    if (seen.has(item.key) || overrides?.get(item.key) === false) continue;
    const existing = currentByKey.get(item.key);
    out.push((existing ? { ...existing, pinned: true } : { ...item, pinned: true }) as T);
    seen.add(item.key);
  }

  if (overrides) {
    for (const [key, isPinned] of Array.from(overrides.entries())) {
      if (!isPinned || seen.has(key) || key === 'dashboard') continue;
      const existing = currentByKey.get(key);
      if (!existing) continue;
      out.push({ ...existing, pinned: true });
      seen.add(key);
    }
  }

  for (const tab of currentTabs) {
    if (seen.has(tab.key) || tab.pinned) continue;
    out.push(tab);
    seen.add(tab.key);
  }

  return { tabs: out, pinned: toPinnedTabPreferences(out) };
}
