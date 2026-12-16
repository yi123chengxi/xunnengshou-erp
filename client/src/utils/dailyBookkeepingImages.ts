export const DAILY_BOOKKEEPING_MAX_IMAGES = 5;

/** 统一读取账簿图片：优先新数组字段，兼容历史单图字段 image。 */
export const dailyBookkeepingRecordImages = (record: any): string[] => {
  const raw: unknown[] = Array.isArray(record?.images) ? record.images : [];
  const list: string[] = raw
    .map(item => String(item ?? '').trim())
    .filter(item => item.length > 0);
  if (list.length > 0) return Array.from(new Set(list)).slice(0, DAILY_BOOKKEEPING_MAX_IMAGES);
  const legacy = String(record?.image ?? '').trim();
  return legacy ? [legacy] : [];
};

export const appendDailyBookkeepingImage = (current: string[], next: string): string[] => {
  const value = String(next ?? '').trim();
  if (!value || current.length >= DAILY_BOOKKEEPING_MAX_IMAGES || current.includes(value)) {
    return current;
  }
  return [...current, value];
};
