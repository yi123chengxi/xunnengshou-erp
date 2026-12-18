import {
  resolveBarcodeOrderPrefix4,
  resolveCompanyOrderPrefix,
  resolveOutboundOrderPrefix,
} from '../orderPrefix';

describe('orderPrefix 公司前缀继承', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('registeredUsers', JSON.stringify([
      { username: 'wangli', orderPrefix: '106' },
      { username: 'yichengxi09', parentAccount: 'wangli', isSubAccount: true },
      { username: 'nested_sub', parentAccount: 'yichengxi09', isSubAccount: true },
      { username: 'no_prefix_main' },
      { username: 'no_prefix_sub', parentAccount: 'no_prefix_main', isSubAccount: true },
    ]));
  });

  it('子账号和更深层子账号都继承主账号的公司前缀', () => {
    expect(resolveCompanyOrderPrefix('wangli')).toBe('106');
    expect(resolveCompanyOrderPrefix('yichengxi09')).toBe('106');
    expect(resolveCompanyOrderPrefix('nested_sub')).toBe('106');
  });

  it('当前登录子账号无前缀时，出库单号直接使用主账号的 106 而不是 0000', () => {
    localStorage.setItem('username', 'yichengxi09');
    expect(resolveOutboundOrderPrefix()).toBe('106');
    expect(resolveOutboundOrderPrefix('no_prefix_sub')).toBe('0000');
  });

  it('条形码前缀同样继承主账号，并保留原有四位数字归一化规则', () => {
    expect(resolveBarcodeOrderPrefix4('yichengxi09')).toBe('1060');
    expect(resolveBarcodeOrderPrefix4('no_prefix_sub')).toBe('0000');
  });
});
