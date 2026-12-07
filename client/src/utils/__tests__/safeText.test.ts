import { safeSearchText, safeText } from '../safeText';

describe('safeText', () => {
  it('数字和空值不会导致搜索崩溃', () => {
    expect(safeSearchText(6044)).toBe('6044');
    expect(safeSearchText(null)).toBe('');
    expect(safeSearchText(undefined)).toBe('');
  });

  it('保留款式编码字符串', () => {
    expect(safeText('00120')).toBe('00120');
  });
});
