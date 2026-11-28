/**
 * 打印 / 富文本 HTML 安全工具（P1 任务11）
 *
 * 背景：多个打印页把业务字段或模板样式直接拼进 HTML（document.write / iframe srcDoc /
 * dangerouslySetInnerHTML），存在存储型 XSS（如商品名、客户名、备注含 `<img onerror>`）。
 * 本模块提供统一的 escapeHtml 与模板字段白名单校验，供各打印/证书/协议页复用。
 *
 * 原则：对合法值原样放行（不改变既有版式），仅对含注入特征的非法值回退到安全默认。
 */

/** HTML 文本转义：& < > " ' 全部实体化，适用于文本节点与双引号属性值插值 */
export const escapeHtml = (s: any): string =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string),
  );

/**
 * 颜色白名单：仅允许 #hex（3/4/6/8 位）与 rgb()/rgba()，其余（含带引号/分号/尖括号的注入片段）回退 fallback。
 * 用于模板 color / borderColor 等被拼进 style="..." 的字段。
 */
export function safeColor(c: any, fallback = ''): string {
  const v = String(c == null ? '' : c).trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v)) return v;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/.test(v)) return v;
  return fallback;
}

/**
 * 字体族白名单：仅允许字母/数字/空格/逗号/连字符（真实字体名特征，如 "Microsoft YaHei" / "SimSun, serif"）。
 * 含引号、分号、尖括号、括号、冒号等注入字符一律回退 fallback，杜绝 font-family 处 breakout。
 * 说明：编辑器字体来自本机枚举，故不做固定名单，改用字符集校验，既放行合法本机字体又挡住注入。
 */
export function safeFontFamily(f: any, fallback = 'inherit'): string {
  const v = String(f == null ? '' : f).trim();
  if (!v) return fallback;
  return /^[a-zA-Z0-9,\- ]+$/.test(v) ? v : fallback;
}

/**
 * 图片 URL 白名单：仅允许 data:image/*、站内相对路径（/api/images、/uploads）、同源 http(s)，
 * 其余（外链、javascript:、file: 等）返回 ''，满足“图片 URL 只允许 data:image 或本站图片”。
 */
export function safeImageUrl(url: any): string {
  const v = String(url == null ? '' : url).trim();
  if (!v) return '';
  // 属性上下文安全：含引号/尖括号/反引号等可从 src="..." breakout 的字符一律拒绝
  // （否则形如 `x" onerror="alert(1)` 会被 URL 解析为同源相对路径而原样返回，造成注入）
  if (/["'`<>]/.test(v)) return '';
  if (/^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);base64,/i.test(v)) return v;
  if (/^\/(api\/images|uploads)\//.test(v)) return v; // 站内相对路径
  try {
    const u = new URL(v, window.location.origin);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin === window.location.origin) return u.href;
  } catch {
    /* 非法 URL */
  }
  return '';
}

/** 有限数字校验：非有限数字回退 fallback（用于坐标/宽高/字号等模板数值字段，杜绝 NaN/Infinity/字符串注入） */
export function safeNum(n: any, fallback = 0): number {
  const v = Number(n);
  return Number.isFinite(v) ? v : fallback;
}
