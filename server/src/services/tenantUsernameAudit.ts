import { store } from '../database/store';
import { isUnsafeLegacyTenantUsername } from '../utils/tenantUsername';

export interface UnsafeTenantUsername {
  username: string;
  sources: Array<'registered_users' | 'registeredUsers'>;
}

/**
 * 扫描历史上已创建、但用户名含下划线的租户账号。
 *
 * 这里只告警不改名：用户名会出现在大量数据集键和业务字段中，自动改名必须在
 * staging 环境完成数据迁移与回滚演练。新账号已由写入准入统一拒绝。
 */
export async function findUnsafeLegacyTenantUsernames(): Promise<UnsafeTenantUsername[]> {
  const found = new Map<string, Set<'registered_users' | 'registeredUsers'>>();
  const add = (value: unknown, source: 'registered_users' | 'registeredUsers') => {
    const username = String(value ?? '').trim();
    if (!isUnsafeLegacyTenantUsername(username)) return;
    const sources = found.get(username) || new Set<'registered_users' | 'registeredUsers'>();
    sources.add(source);
    found.set(username, sources);
  };

  const [tableUsers, registry] = await Promise.all([
    store.getAllUsers(),
    store.getDataset('registeredUsers'),
  ]);

  for (const user of tableUsers || []) {
    if ((user as any)?.role === 'dev') continue;
    add((user as any)?.username, 'registered_users');
  }

  try {
    const rows = JSON.parse(registry?.dataset_json || '[]');
    if (Array.isArray(rows)) {
      for (const user of rows) {
        if (user?.role === 'dev') continue;
        add(user?.username, 'registeredUsers');
      }
    }
  } catch {
    // 注册表损坏会由正常的数据集读写链路报错；这里不阻断服务启动。
  }

  return Array.from(found.entries())
    .map(([username, sources]) => ({ username, sources: Array.from(sources) }))
    .sort((a, b) => a.username.localeCompare(b.username));
}

export async function auditUnsafeLegacyTenantUsernames(): Promise<UnsafeTenantUsername[]> {
  const unsafe = await findUnsafeLegacyTenantUsernames();
  if (unsafe.length > 0) {
    console.warn(
      `[security] 发现 ${unsafe.length} 个历史租户账号含下划线，存在数据归属串桶风险：` +
      unsafe.map(item => `${item.username}(${item.sources.join(',')})`).join('、') +
      '。新账号已被禁止；存量账号请安排人工更名和数据迁移。'
    );
  }
  return unsafe;
}
