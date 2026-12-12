/**
 * 报销单「最近新增置顶」的排序口径。
 *
 * 报销记录的写入方有三处，用的时间字段并不统一：
 * - 网页端「申请报销」与日常记账自动生成的单写 createdAt；
 * - 小程序提交走服务端接口，历史上只写 createTime；
 * - 更早的存量数据可能两者皆无，只剩主键尾段嵌的 Date.now()（reim-/reim-auto-/rb- 前缀）
 *   或报销编号 BX+YYYYMMDD、申请日期里的日粒度。
 *
 * 直接按单一字段做字符串比较会带来两类可见问题：缺 createdAt 的小程序单被排到列表最底部
 * （明明是最晚新增），以及带 T 的 ISO 串与 'YYYY/M/D H:m:s' 这类斜杠格式互比时顺序颠倒。
 * 因此先把所有可能来源归一成同一个毫秒数，再按数值排序。
 */

/** 把时间字段解析成毫秒；无时区标记的 'YYYY-MM-DD HH:mm:ss' 在部分浏览器解析失败，改按本地时区手工构造 */
export function parseTimeMs(value: any): number {
  const s = String(value || '').trim();
  if (!s) return NaN;
  const direct = Date.parse(s);
  if (!Number.isNaN(direct)) return direct;
  const hm = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (hm) return new Date(+hm[1], +hm[2] - 1, +hm[3], +hm[4], +hm[5], +(hm[6] || 0)).getTime();
  const dm = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (dm) return new Date(+dm[1], +dm[2] - 1, +dm[3]).getTime();
  return NaN;
}

/** 取报销单真正的创建时刻（毫秒），按 createdAt → createTime → 主键时间戳 → 申请日期 → 报销编号逐级回退 */
export function reimCreatedMs(r: any): number {
  for (const v of [r?.createdAt, r?.createTime]) {
    const ms = parseTimeMs(v);
    if (!Number.isNaN(ms)) return ms;
  }
  const km = String(r?.key || '').match(/-(\d{13})/);
  if (km) return Number(km[1]);
  const apply = parseTimeMs(r?.applyDate);
  if (!Number.isNaN(apply)) return apply;
  const nm = String(r?.reimbursementNo || '').match(/^BX(\d{4})(\d{2})(\d{2})/);
  if (nm) return new Date(+nm[1], +nm[2] - 1, +nm[3]).getTime();
  return 0;
}

/** 创建时间倒序（最近新增在前）；同一时刻的单再靠报销编号、主键兜底，保证翻页顺序稳定 */
export function reimByCreatedDesc(a: any, b: any): number {
  const diff = reimCreatedMs(b) - reimCreatedMs(a);
  if (diff !== 0) return diff;
  const no = String(b?.reimbursementNo || '').localeCompare(String(a?.reimbursementNo || ''));
  if (no !== 0) return no;
  return String(b?.key || '').localeCompare(String(a?.key || ''));
}

/** 创建时间正序（先申请先处理），供待审核队列使用 */
export function reimByCreatedAsc(a: any, b: any): number {
  return -reimByCreatedDesc(a, b);
}
