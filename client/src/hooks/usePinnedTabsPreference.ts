import { Dispatch, SetStateAction, useCallback, useEffect, useRef } from 'react';
import {
  applyRemotePinnedTabs,
  fetchPinnedTabsPreference,
  getTabsPreferenceUsername,
  PinnedTabPreference,
  PinnedTabsScope,
  savePinnedTabsPreference,
  TabPreferenceLike,
  toPinnedTabPreferences,
  writeCachedPinnedTabs,
} from '../utils/pinnedTabsPreference';

interface UsePinnedTabsPreferenceOptions<T extends TabPreferenceLike> {
  scope: PinnedTabsScope;
  tabs: T[];
  setTabs: Dispatch<SetStateAction<T[]>>;
  onSaveError?: (error: unknown) => void;
}

/**
 * 固定标签云端同步：
 * 1. 挂载时读取当前账号的云端偏好并合并到已打开标签；
 * 2. 首次升级且云端尚无记录时，将本机旧固定标签自动迁移上去；
 * 3. 固定/取消固定时先即时写本机，再按调用顺序串行保存到服务器。
 */
export function usePinnedTabsPreference<T extends TabPreferenceLike>({
  scope,
  tabs,
  setTabs,
  onSaveError,
}: UsePinnedTabsPreferenceOptions<T>): (
  nextTabs: T[],
  change?: { key: string; pinned: boolean },
) => void {
  const usernameRef = useRef(getTabsPreferenceUsername());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const hydratedRef = useRef(false);
  const pendingPinsRef = useRef<PinnedTabPreference[] | null>(null);
  const overridesRef = useRef(new Map<string, boolean>());
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const onSaveErrorRef = useRef(onSaveError);
  onSaveErrorRef.current = onSaveError;

  const writeCache = useCallback((items: PinnedTabPreference[]) => {
    if (!usernameRef.current) return;
    writeCachedPinnedTabs(scope, usernameRef.current, items);
  }, [scope]);

  const enqueueSave = useCallback((items: PinnedTabPreference[]) => {
    if (!usernameRef.current) return;
    const snapshot = toPinnedTabPreferences(items);
    const task = saveChainRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await savePinnedTabsPreference(scope, snapshot);
        } catch (error) {
          onSaveErrorRef.current?.(error);
          throw error;
        }
      });
    saveChainRef.current = task.catch(() => undefined);
  }, [scope]);

  useEffect(() => {
    if (!usernameRef.current) {
      hydratedRef.current = true;
      return;
    }
    let cancelled = false;
    const hydrate = async () => {
      let remote;
      try {
        remote = await fetchPinnedTabsPreference(scope);
      } catch {
        if (cancelled) return;
        hydratedRef.current = true;
        // 读取失败时不拿本机旧值盲覆盖云端；只补发用户本次明确操作过的变更。
        if (pendingPinsRef.current) enqueueSave(pendingPinsRef.current);
        pendingPinsRef.current = null;
        return;
      }
      if (cancelled) return;
      hydratedRef.current = true;

      if (remote.exists) {
        const applied = applyRemotePinnedTabs(
          tabsRef.current,
          remote.items,
          overridesRef.current,
        );
        tabsRef.current = applied.tabs;
        setTabs(applied.tabs);
        writeCache(applied.pinned);
        if (overridesRef.current.size > 0 || pendingPinsRef.current) {
          enqueueSave(applied.pinned);
        }
        pendingPinsRef.current = null;
        return;
      }

      const desired = pendingPinsRef.current || toPinnedTabPreferences(tabsRef.current);
      const hasOptionalPinned = desired.some(item => item.key !== 'dashboard');
      if (pendingPinsRef.current || hasOptionalPinned) enqueueSave(desired);
      pendingPinsRef.current = null;
    };
    void hydrate();
    return () => {
      cancelled = true;
    };
  }, [enqueueSave, scope, setTabs, writeCache]);

  return useCallback((
    nextTabs: T[],
    change?: { key: string; pinned: boolean },
  ) => {
    if (change) overridesRef.current.set(change.key, change.pinned);
    tabsRef.current = nextTabs;
    const pinned = toPinnedTabPreferences(nextTabs);
    writeCache(pinned);
    if (hydratedRef.current) {
      enqueueSave(pinned);
    } else {
      pendingPinsRef.current = pinned;
    }
  }, [enqueueSave, writeCache]);
}
