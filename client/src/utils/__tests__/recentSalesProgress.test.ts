import { getRecentSalesProgress } from '../recentSalesProgress';

describe('近12个月销售额进度条', () => {
  it('低于300万显示绿色', () => {
    expect(getRecentSalesProgress(0)).toMatchObject({ level: 'green', percent: 0, fill: '#52c41a' });
    expect(getRecentSalesProgress(2_999_999.99)).toMatchObject({ level: 'green', fill: '#52c41a' });
  });

  it('300万至400万之间显示橙色', () => {
    expect(getRecentSalesProgress(3_000_000)).toMatchObject({ level: 'orange', percent: 75, fill: '#fa8c16' });
    expect(getRecentSalesProgress(3_999_999.99)).toMatchObject({ level: 'orange', fill: '#fa8c16' });
  });

  it('400万及以上显示红色且进度条不超过100%', () => {
    expect(getRecentSalesProgress(4_000_000)).toMatchObject({ level: 'red', percent: 100, fill: '#ff4d4f' });
    expect(getRecentSalesProgress(5_000_000)).toMatchObject({ level: 'red', percent: 100, fill: '#ff4d4f' });
  });
});
