import { REMOTE_UPDATE_EVENT } from './chatSocket';

/**
 * 订阅服务端业务数据变更广播。
 *
 * 专用权威接口（模具、新款、图片、客户真表）不属于 /api/sync 数据集键，
 * 页面需要监听原始远端更新事件并调用自己的权威读取方法。这里统一做前缀过滤
 * 和短时防抖，避免一次整表保存产生多条通知时重复请求。
 */
export function subscribeRemoteDataset(
  prefixes: string[],
  refresh: (key: string) => void,
  debounceMs = 400,
): () => void {
  let timer: any = null;
  let pendingKey = '';
  const onRemote = (event: Event) => {
    const key = String((event as CustomEvent)?.detail?.key || '');
    if (!key || !prefixes.some(prefix => key.startsWith(prefix))) return;
    pendingKey = key;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      refresh(pendingKey);
    }, debounceMs);
  };
  window.addEventListener(REMOTE_UPDATE_EVENT, onRemote);
  return () => {
    window.removeEventListener(REMOTE_UPDATE_EVENT, onRemote);
    if (timer) clearTimeout(timer);
  };
}
