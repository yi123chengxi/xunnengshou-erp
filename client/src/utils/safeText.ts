/** 将历史数据中的数字、null、对象等统一转换成可安全参与搜索的文本。 */
export function safeText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

export function safeSearchText(value: unknown): string {
  return safeText(value).trim().toLowerCase();
}
