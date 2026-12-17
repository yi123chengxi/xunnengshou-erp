/**
 * 打印模板的租户级存储键。
 *
 * 旧键（print_template_<type> / print_template_list_<type>）没有租户后缀，
 * 被当作全系统共享数据，任何公司保存都会覆盖其他公司。新键统一把租户主账号
 * 放在最后一段，供客户端与服务端按归属隔离：
 *   print_template_<type>[_<id>]_<owner>
 *   print_template_list_<type>_<owner>
 *   print_template_<scope>_<type>[_<id>]_<owner>
 */
import { getSessionOwner, getSessionUsername } from './dataOwner';

export const PRINT_TEMPLATE_OWNER_PREFIX = 'print_template_';
export const PRINT_TEMPLATE_TYPES = [
  'picking', 'tag', 'carton', 'shipping', 'barcode', 'bom', 'wash',
] as const;

/** 用户名编码为单个键段：下划线也编码，避免破坏“最后一段=租户”的同步归属规则。 */
export function encodePrintTemplateOwner(owner?: string): string {
  const raw = String(owner ?? '').trim();
  return encodeURIComponent(raw || 'local').replace(/_/g, '%5F');
}

export function decodePrintTemplateOwnerSegment(segment: string): string {
  try {
    return decodeURIComponent(String(segment || ''));
  } catch {
    return String(segment || '');
  }
}

export function resolvePrintTemplateOwner(owner?: string): string {
  const explicit = String(owner ?? '').trim();
  if (explicit) return explicit;
  return String(getSessionOwner() || getSessionUsername() || 'local').trim() || 'local';
}

export function printTemplateDataKey(
  type: string,
  id = 'default',
  owner?: string,
  scope = '',
): string {
  const parts = ['print_template'];
  if (scope) parts.push(scope);
  parts.push(type);
  if (id && id !== 'default') parts.push(id);
  parts.push(encodePrintTemplateOwner(resolvePrintTemplateOwner(owner)));
  return parts.join('_');
}

export function printTemplateListKey(
  type: string,
  owner?: string,
  scope = '',
): string {
  const parts = ['print_template', 'list'];
  if (scope) parts.push(scope);
  parts.push(type, encodePrintTemplateOwner(resolvePrintTemplateOwner(owner)));
  return parts.join('_');
}

export function printTemplateLastKey(
  type: string,
  owner?: string,
  scope = '',
): string {
  const parts = ['print_template', 'last'];
  if (scope) parts.push(scope);
  parts.push(type, encodePrintTemplateOwner(resolvePrintTemplateOwner(owner)));
  return parts.join('_');
}

export function legacyPrintTemplateDataKey(type: string, id = 'default', scope = ''): string {
  return `print_template_${scope ? `${scope}_` : ''}${type}${id && id !== 'default' ? `_${id}` : ''}`;
}

export function legacyPrintTemplateListKey(type: string, scope = ''): string {
  return `print_template_list_${scope ? `${scope}_` : ''}${type}`;
}

export function legacyPrintTemplateLastKey(type: string, scope = ''): string {
  return `print_template_last_${scope ? `${scope}_` : ''}${type}`;
}

/** 判断键是否为当前租户的打印模板键（清理/对账扫描时跳过其他租户与旧全局键）。 */
export function isPrintTemplateKeyForOwner(key: string, owner?: string): boolean {
  if (!String(key || '').startsWith(PRINT_TEMPLATE_OWNER_PREFIX)) return false;
  return String(key).endsWith(`_${encodePrintTemplateOwner(resolvePrintTemplateOwner(owner))}`);
}

/**
 * 将旧版没有租户后缀的本机模板复制到当前租户的键。
 * 只补目标缺失的数据，不覆盖当前租户已经保存的新模板；旧键保留，
 * 以便同一浏览器上其他公司的账号首次升级时也能各自迁移一份基线。
 */
export function migrateLegacyPrintTemplateKeys(
  type: string,
  owner?: string,
  scope = '',
): void {
  try {
    const resolvedOwner = resolvePrintTemplateOwner(owner);
    const newListKey = printTemplateListKey(type, resolvedOwner, scope);
    const oldListKey = legacyPrintTemplateListKey(type, scope);
    const oldListRaw = localStorage.getItem(oldListKey);
    let list: { id?: string; name?: string }[] = [];
    if (oldListRaw !== null) {
      try {
        const parsed = JSON.parse(oldListRaw);
        if (Array.isArray(parsed)) list = parsed.filter((item: any) => item && typeof item === 'object');
      } catch { /* ignore corrupt legacy list */ }
      if (localStorage.getItem(newListKey) === null) {
        localStorage.setItem(newListKey, oldListRaw);
      }
    }

    const ids = new Set<string>(['default']);
    list.forEach(item => {
      const id = String(item?.id || '').trim();
      if (id) ids.add(id);
    });
    ids.forEach(id => {
      const oldKey = legacyPrintTemplateDataKey(type, id, scope);
      const newKey = printTemplateDataKey(type, id, resolvedOwner, scope);
      const raw = localStorage.getItem(oldKey);
      if (raw !== null && localStorage.getItem(newKey) === null) {
        localStorage.setItem(newKey, raw);
      }
    });

    const oldLastKey = legacyPrintTemplateLastKey(type, scope);
    const newLastKey = printTemplateLastKey(type, resolvedOwner, scope);
    const lastRaw = localStorage.getItem(oldLastKey);
    if (lastRaw !== null && localStorage.getItem(newLastKey) === null) {
      localStorage.setItem(newLastKey, lastRaw);
    }
  } catch {
    // 本地存储配额不足等异常不阻断页面；已有本机数据仍可读取。
  }
}
