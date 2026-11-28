/**
 * P1 任务11：打印/富文本 HTML 安全工具回归
 * 覆盖 spec 验收：业务字段（title/备注/客户名/商品名）含 <img onerror> 时不执行；
 * 模板 color/fontFamily/image 不能注入事件属性；合法值原样放行（正常打印布局不变）。
 */
import { escapeHtml, safeColor, safeFontFamily, safeImageUrl, safeNum } from '../printSafe';

describe('printSafe.escapeHtml', () => {
  it('商品名/客户名含 <img onerror> 被转义为文本，不再是可执行标签', () => {
    const out = escapeHtml('<img src=x onerror=alert(1)>');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('<');
    expect(out).toContain('&lt;img');
  });
  it('备注中的尖括号与引号全部实体化', () => {
    expect(escapeHtml('客户"a"<b>')).toBe('客户&quot;a&quot;&lt;b&gt;');
  });
  it('null/undefined/数字安全处理', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(123)).toBe('123');
  });
  it('普通中文文本保持不变（正常打印布局不受影响）', () => {
    expect(escapeHtml('商品名称 ABC-123')).toBe('商品名称 ABC-123');
  });
});

describe('printSafe.safeColor', () => {
  it('放行合法 hex 与 rgb/rgba', () => {
    expect(safeColor('#ff0000')).toBe('#ff0000');
    expect(safeColor('#fff')).toBe('#fff');
    expect(safeColor('rgb(1,2,3)')).toBe('rgb(1,2,3)');
    expect(safeColor('rgba(1,2,3,0.5)')).toBe('rgba(1,2,3,0.5)');
  });
  it('拒绝注入事件属性/标签/CSS expression 并回退', () => {
    expect(safeColor('red" onmouseover="alert(1)', '#000')).toBe('#000');
    expect(safeColor('<script>alert(1)</script>', '#000')).toBe('#000');
    expect(safeColor('expression(alert(1))', '#000')).toBe('#000');
  });
});

describe('printSafe.safeFontFamily', () => {
  it('放行常见与本机字体名', () => {
    expect(safeFontFamily('Microsoft YaHei')).toBe('Microsoft YaHei');
    expect(safeFontFamily('SimSun, serif')).toBe('SimSun, serif');
    expect(safeFontFamily('Times New Roman')).toBe('Times New Roman');
  });
  it('拒绝含引号/尖括号/url() 的注入并回退', () => {
    expect(safeFontFamily('x"; background:url(javascript:alert(1))', 'inherit')).toBe('inherit');
    expect(safeFontFamily('a</style><script>alert(1)</script>', 'inherit')).toBe('inherit');
  });
  it('空值回退 fallback', () => {
    expect(safeFontFamily('', 'inherit')).toBe('inherit');
    expect(safeFontFamily(null)).toBe('inherit');
  });
});

describe('printSafe.safeImageUrl', () => {
  it('放行 data:image 与站内相对路径', () => {
    expect(safeImageUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(safeImageUrl('/api/images/file/u_1/img_x')).toBe('/api/images/file/u_1/img_x');
    expect(safeImageUrl('/uploads/images/u_1/img_x.jpg')).toBe('/uploads/images/u_1/img_x.jpg');
  });
  it('拒绝 javascript: / data:text/html / 外站地址', () => {
    expect(safeImageUrl('javascript:alert(1)')).toBe('');
    expect(safeImageUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(safeImageUrl('http://evil.com/x.png')).toBe('');
  });
  it('img onerror 属性 breakout 载荷无法作为 URL 通过', () => {
    expect(safeImageUrl('x" onerror="alert(1)')).toBe('');
    expect(safeImageUrl("/api/images/x' onload='alert(1)")).toBe('');
  });
  it('空值返回空串', () => {
    expect(safeImageUrl('')).toBe('');
    expect(safeImageUrl(null)).toBe('');
    expect(safeImageUrl(undefined)).toBe('');
  });
});

describe('printSafe.safeNum', () => {
  it('有限数字放行，非数字/Infinity/NaN 回退', () => {
    expect(safeNum(12.5)).toBe(12.5);
    expect(safeNum('3')).toBe(3);
    expect(safeNum('abc', 0)).toBe(0);
    expect(safeNum(Infinity, 9)).toBe(9);
    expect(safeNum(NaN, 7)).toBe(7);
  });
});
