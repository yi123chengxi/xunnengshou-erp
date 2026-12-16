export const RECENT_SALES_PROGRESS_MAX = 4_000_000;

export type RecentSalesProgressLevel = 'green' | 'orange' | 'red';

const LEVEL_STYLES: Record<RecentSalesProgressLevel, { fill: string; track: string; border: string }> = {
  green: { fill: '#52c41a', track: '#f6ffed', border: '#b7eb8f' },
  orange: { fill: '#fa8c16', track: '#fff7e6', border: '#ffd591' },
  red: { fill: '#ff4d4f', track: '#fff1f0', border: '#ffa39e' },
};

/**
 * 近12个月销售额进度条规则：
 * - 低于300万：绿色
 * - 300万（含）至400万（不含）：橙色
 * - 400万（含）及以上：红色
 * 进度条以400万为满格，超过400万按100%显示。
 */
export const getRecentSalesProgress = (total: number): {
  level: RecentSalesProgressLevel;
  percent: number;
  fill: string;
  track: string;
  border: string;
} => {
  const safe = Math.max(0, Number(total) || 0);
  const level: RecentSalesProgressLevel = safe >= 4_000_000
    ? 'red'
    : safe >= 3_000_000
      ? 'orange'
      : 'green';
  return {
    level,
    percent: Math.min(100, (safe / RECENT_SALES_PROGRESS_MAX) * 100),
    ...LEVEL_STYLES[level],
  };
};
