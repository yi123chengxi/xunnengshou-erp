import { useEffect, useState } from 'react';
import { getSessionOwner } from '../utils/dataOwner';

/**
 * 响应式读取当前登录账号的数据归属主账号。
 *
 * 子账号登录后，服务端可能会在页面挂载后才校正 owner（例如本地登录信息陈旧）。
 * 页面不能只在挂载时读取一次，否则会一直使用子账号自己的存储键，写出的数据主账号看不到。
 */
export default function useDataOwner(): string {
  const [owner, setOwner] = useState<string>(() => getSessionOwner());

  useEffect(() => {
    const refresh = () => {
      const next = getSessionOwner();
      setOwner(current => current === next ? current : next);
    };

    refresh();
    const events = ['session-owner-changed', 'perm-changed', 'sync-data-updated'];
    events.forEach(event => window.addEventListener(event, refresh));
    window.addEventListener('focus', refresh);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      events.forEach(event => window.removeEventListener(event, refresh));
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return owner;
}
