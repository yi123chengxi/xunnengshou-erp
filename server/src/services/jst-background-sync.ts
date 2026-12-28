import {
  getJstSyncSwitches,
  listActiveJstConnections,
  pruneJstSyncLogs,
  type JstConnectionRow,
} from '../database/jst-store';
import { JST_RESOURCES, syncJstConnection } from './jst-sync';

let runningPass: Promise<void> | null = null;
let intervalHandle: NodeJS.Timeout | null = null;
let initialHandle: NodeJS.Timeout | null = null;
let lastLogPruneAt = 0;

/**
 * 后台按连接同步一轮。每个连接独立 try/catch，单个租户授权或网络异常不会阻断其他租户。
 */
export async function runJstBackgroundPass(): Promise<void> {
  if (runningPass) return runningPass;
  runningPass = (async () => {
    if (Date.now() - lastLogPruneAt > 24 * 60 * 60_000) {
      try {
        await pruneJstSyncLogs(Date.now() - 30 * 24 * 60 * 60_000);
        lastLogPruneAt = Date.now();
      } catch (err: any) {
        console.warn('[jst-sync] 清理旧同步日志失败:', err?.message || err);
      }
    }
    let connections: JstConnectionRow[] = [];
    try {
      connections = await listActiveJstConnections();
    } catch (err: any) {
      console.error('[jst-sync] 读取待同步连接失败:', err?.message || err);
      return;
    }
    for (const connection of connections) {
      try {
        const switches = await getJstSyncSwitches(connection.tenant_owner, connection.connection_id);
        const resources = JST_RESOURCES.filter(resource => switches[resource] !== false);
        if (resources.length === 0) continue;
        const result = await syncJstConnection(
          connection.tenant_owner,
          connection,
          { action: 'background', resources },
        );
        if (result.status !== 'success') {
          const failed = result.resources
            .filter(item => item.status === 'error')
            .map(item => `${item.resource}: ${item.error || '同步失败'}`)
            .join('；');
          console.warn(
            `[jst-sync] 连接 ${connection.connection_id} 同步${result.status === 'partial' ? '部分成功' : '失败'}`,
            failed.slice(0, 800),
          );
        }
      } catch (err: any) {
        // 不输出请求参数、Token 或签名。
        console.error(`[jst-sync] 连接 ${connection.connection_id} 同步异常:`, err?.message || err);
      }
    }
  })().finally(() => {
    runningPass = null;
  });
  return runningPass;
}

export function startJstBackgroundSync(): void {
  if (process.env.JST_BACKGROUND_SYNC_DISABLED === '1') return;
  if (intervalHandle || initialHandle) return;
  const minutesRaw = Number(process.env.JST_SYNC_INTERVAL_MINUTES);
  const minutes = Number.isFinite(minutesRaw)
    ? Math.max(1, Math.min(1440, Math.floor(minutesRaw)))
    : 5;
  const intervalMs = minutes * 60_000;

  // 给服务启动迁移与数据库探针留出稳定时间，再执行第一轮。
  initialHandle = setTimeout(() => {
    initialHandle = null;
    void runJstBackgroundPass();
  }, 20_000);
  initialHandle.unref?.();

  intervalHandle = setInterval(() => {
    void runJstBackgroundPass();
  }, intervalMs);
  intervalHandle.unref?.();
  console.log(`[jst-sync] 后台增量同步已启动：每 ${minutes} 分钟检查活跃连接`);
}

export function stopJstBackgroundSync(): void {
  if (initialHandle) clearTimeout(initialHandle);
  if (intervalHandle) clearInterval(intervalHandle);
  initialHandle = null;
  intervalHandle = null;
}
