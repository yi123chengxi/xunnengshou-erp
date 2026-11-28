/**
 * 业务日期统一时区工具（P2 任务15）
 *
 * 背景：服务器可能部署在任意时区（生产为阿里云中国，本地时区 Asia/Shanghai；但 CI/开发机可能为 UTC 或其他）。
 * 此前业务单号与业务日期用两种方式计算，均不可靠：
 *  - new Date().toISOString().slice(0,10)（UTC）：中国时间 00:00–08:00 之间 UTC 仍是前一天，
 *    导致收款单号 RC/付款单号 PM/应收 AR/应付 AP、账期、日/年配额键归到错误的一天（跨月跨年尤甚）；
 *  - getFullYear()/getMonth()/getDate()（服务器本地）：结果随部署时区漂移，换机房即变。
 *
 * 统一口径：所有面向用户的业务日期（单号前缀、账期、注册日、日/年配额键、看板日分组）一律按 Asia/Shanghai
 * 计算，与部署时区无关。瞬时时间戳（createdAt/updatedAt 等）仍用 toISOString() 存 UTC 瞬时值，不受影响；
 * 本工具只负责「把某个瞬时/当前时刻渲染成中国时区下的业务日期」。
 */
import dayjs from 'dayjs';
import utcPlugin from 'dayjs/plugin/utc';
import tzPlugin from 'dayjs/plugin/timezone';

dayjs.extend(utcPlugin);
dayjs.extend(tzPlugin);

/** 全项目统一业务时区 */
export const BUSINESS_TZ = 'Asia/Shanghai';

/**
 * 业务日期（紧凑）：YYYYMMDD，用于单号前缀（如 RC20261128xxxx / AR20261128xxxx）。
 * @param d 瞬时（Date / 毫秒数 / ISO 串）；省略则取当前时刻。
 */
export function businessDateCompact(d?: dayjs.ConfigType): string {
  return dayjs(d).tz(BUSINESS_TZ).format('YYYYMMDD');
}

/** 业务日期（带横线）：YYYY-MM-DD，用于注册日、日/年配额键、看板日分组等。 */
export function businessDateDash(d?: dayjs.ConfigType): string {
  return dayjs(d).tz(BUSINESS_TZ).format('YYYY-MM-DD');
}

/** 业务日期时间（到分）：YYYY-MM-DD HH:mm，用于单据展示时间。 */
export function businessDateTime(d?: dayjs.ConfigType): string {
  return dayjs(d).tz(BUSINESS_TZ).format('YYYY-MM-DD HH:mm');
}

/** 业务日期时间（到秒）：YYYY-MM-DD HH:mm:ss。 */
export function businessDateTimeSec(d?: dayjs.ConfigType): string {
  return dayjs(d).tz(BUSINESS_TZ).format('YYYY-MM-DD HH:mm:ss');
}

/**
 * 业务日起点毫秒数：入参瞬时所在「中国时区自然日」的 00:00:00 对应的 UTC 毫秒。
 * 用于按自然日求差（如已用时天数）——两侧同按中国日起点归一，跨部署时区一致。
 */
export function businessDayStartMs(d?: dayjs.ConfigType): number {
  return dayjs(d).tz(BUSINESS_TZ).startOf('day').valueOf();
}

/** 相对当前（或指定）时刻，在中国时区加减若干自然日后的业务日期 YYYY-MM-DD（中国无夏令时，日历日加减安全）。 */
export function businessDateAddDays(days: number, d?: dayjs.ConfigType): string {
  return dayjs(d).tz(BUSINESS_TZ).add(days, 'day').format('YYYY-MM-DD');
}
