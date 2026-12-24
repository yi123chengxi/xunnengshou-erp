/**
 * 基础信息商品表单统一默认排序：商品编码自然升序，空编码放最后。
 * 使用 numeric 比较，确保 6910-2 排在 6910-10 前面，同时保持同编码记录的原始相对顺序。
 */
export function compareProductCodeAsc(a: any, b: any): number {
  const left = String(a?.productCode ?? '').trim();
  const right = String(b?.productCode ?? '').trim();
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  return left.localeCompare(right, 'zh-CN', { numeric: true, sensitivity: 'base' });
}

export function sortByProductCodeAsc<T>(rows: T[]): T[] {
  if (!Array.isArray(rows) || rows.length < 2) return Array.isArray(rows) ? rows : [];
  return rows.slice().sort(compareProductCodeAsc);
}
