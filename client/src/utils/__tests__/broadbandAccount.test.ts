import {
  isBroadbandCompanyConflict,
  normalizeBroadbandAccount,
} from '../broadbandAccount';

describe('店铺宽带账号公司冲突', () => {
  it('同一宽带账号关联不同公司时标记冲突', () => {
    const shops = [
      { key: 'a', companyName: '甲公司', broadbandAccount: '0577-123456' },
      { key: 'b', companyName: '乙公司', broadbandAccount: '0577 123456' },
    ];
    expect(isBroadbandCompanyConflict(shops[0], shops)).toBe(true);
  });

  it('同公司在多家店铺使用同一宽带时不算冲突', () => {
    const shops = [
      { key: 'a', companyName: '甲公司', broadbandAccount: '0577-123456' },
      { key: 'b', companyName: '甲 公司', broadbandAccount: '0577-123456' },
    ];
    expect(isBroadbandCompanyConflict(shops[0], shops)).toBe(false);
  });

  it('空宽带或不同宽带不标记冲突', () => {
    expect(isBroadbandCompanyConflict({ companyName: '甲', broadbandAccount: '' }, [])).toBe(false);
    expect(isBroadbandCompanyConflict(
      { companyName: '甲', broadbandAccount: 'A1' },
      [
        { companyName: '甲', broadbandAccount: 'A1' },
        { companyName: '乙', broadbandAccount: 'B2' },
      ],
    )).toBe(false);
  });

  it('宽带账号比对忽略大小写和空白', () => {
    expect(normalizeBroadbandAccount(' AB 12 ')).toBe('ab12');
  });
});

