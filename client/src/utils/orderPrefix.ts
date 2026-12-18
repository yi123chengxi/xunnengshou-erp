/**
 * 公司单号前缀解析。
 *
 * 注册时 orderPrefix 只写在主账号上，子账号记录通常只有 parentAccount。
 * 企业信息弹窗、采购商订单号、出库单号和条形码基数必须统一沿父子链继承，
 * 否则子账号会把前缀读成空并回退到 0000。
 */
import { getSessionUsername } from './dataOwner';

function readRegisteredUsers(): any[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * 解析当前账号所属公司的原始单号前缀：本账号有值优先，否则沿 parentAccount
 * 一直查到主账号。找不到时返回空字符串。
 */
export function resolveCompanyOrderPrefix(username?: string, users?: any[]): string {
  const start = String(username || getSessionUsername() || '').trim();
  if (!start) return '';
  const list = Array.isArray(users) ? users : readRegisteredUsers();
  const byName = new Map<string, any>();
  list.forEach(user => {
    const name = String(user?.username || '').trim();
    if (name) byName.set(name, user);
  });
  const visited = new Set<string>();
  let current = start;
  while (current && !visited.has(current)) {
    visited.add(current);
    const user = byName.get(current);
    const prefix = String(user?.orderPrefix || '').trim();
    if (prefix) return prefix;
    let parent = String(user?.parentAccount || '').trim();
    if (!parent && current === start) {
      try { parent = String(localStorage.getItem('parentAccount') || '').trim(); } catch { parent = ''; }
    }
    current = parent;
  }
  return '';
}

/** 销售出库/打单拣货前缀：直接使用公司注册前缀，缺失才回退 0000。 */
export function resolveOutboundOrderPrefix(username?: string, users?: any[]): string {
  const prefix = resolveCompanyOrderPrefix(username, users)
    .replace(/\s+/g, '');
  return prefix || '0000';
}

/**
 * 商品条码使用的 4 位数字前缀：保留历史规则（只取数字，不足 4 位保留旧的
 * 四位归一化口径），但修正为可以从主账号继承。
 */
export function resolveBarcodeOrderPrefix4(username?: string, users?: any[]): string {
  const digits = resolveCompanyOrderPrefix(username, users).replace(/\D/g, '');
  return digits ? digits.padEnd(4, '0').slice(0, 4) : '0000';
}
