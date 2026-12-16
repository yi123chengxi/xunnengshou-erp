import {
  DAILY_BOOKKEEPING_MAX_IMAGES,
  appendDailyBookkeepingImage,
  dailyBookkeepingRecordImages,
} from '../dailyBookkeepingImages';

describe('日常记账多图附件', () => {
  it('统一读取 images 数组并兼容历史单图 image', () => {
    expect(dailyBookkeepingRecordImages({ images: ['/uploads/images/a.jpg', '/uploads/images/b.jpg'] }))
      .toEqual(['/uploads/images/a.jpg', '/uploads/images/b.jpg']);
    expect(dailyBookkeepingRecordImages({ image: '/uploads/images/legacy.jpg' }))
      .toEqual(['/uploads/images/legacy.jpg']);
    expect(dailyBookkeepingRecordImages({})).toEqual([]);
  });

  it('最多追加到 5 张并自动去重', () => {
    let list: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      list = appendDailyBookkeepingImage(list, `/uploads/images/${i}.jpg`);
    }
    expect(list).toHaveLength(DAILY_BOOKKEEPING_MAX_IMAGES);
    expect(appendDailyBookkeepingImage(list, '/uploads/images/0.jpg')).toBe(list);
  });

  it('读取历史异常数据时也只保留最多 5 张', () => {
    const many = Array.from({ length: 9 }, (_, i) => `/img/${i}.jpg`);
    expect(dailyBookkeepingRecordImages({ images: many })).toHaveLength(5);
  });
});
