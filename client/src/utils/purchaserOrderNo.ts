/**
 * 采购商平台订单编号：日期(YYMMDD) + 本公司单号前缀 + 当日序号（从 01 起，超 99 自动进位）
 * 例：单号前缀 101 的公司，2026-12-10 当日第 1 单 → 26121010101
 *
 * 口径
 * - 「公司编号」取注册时分配的单号前缀（orderPrefix，全平台唯一）；子账号沿用父账号前缀，
 *   老账号缺字段时回退 '000'（仍按当日已有最大值续排，不会重号）。
 * - 只对新单生效：历史 PO- / PO-MKT- 编号一律保留原值。订单号是推送、账单、对账、拆分的查找主键，
 *   改写历史号等于串改已关联交易。
 * - 取号集合同时读 purchaser_pushed_orders（手动新增）与 market_trade_orders（商城/分享下单）：
 *   两类订单出现在同一个「订单管理」列表，漏读任一个都会把当天已用序号再发一次。
 * - 尾号一律按 \d+ 取数值最大值，绝不用固定位数正则——历史尾号位数与假定不符时序号会静默归零，
 *   持续产出重号且全程无报错（本项目出库单号已踩过该坑）。
 */
import dayjs from 'dayjs';

/** 编号会出现在订单管理列表的两个全局订单键（跨租户共享、随同步落地，本机可见当日全部本方订单） */
const ORDER_NO_KEYS = ['purchaser_pushed_orders', 'market_trade_orders'];

const readIds = (key: string): string[] => {
  try {
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(arr) ? arr.map((r: any) => String(r?.id ?? '')).filter(Boolean) : [];
  } catch { return []; }
};

/** 已占用订单编号集合（两个订单键的现有 id 合并） */
export const collectTakenOrderNos = (): string[] =>
  ORDER_NO_KEYS.reduce((all: string[], key) => all.concat(readIds(key)), []);

/** 账号所属公司的单号前缀：本账号 > 父账号（子账号不单独分配）> 缺失回退 '000' */
export const resolveOrderPrefix = (username: string): string => {
  const wanted = String(username || '').trim();
  if (!wanted) return '000';
  try {
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const list = Array.isArray(users) ? users : [];
    const me = list.find((u: any) => String(u?.username || '') === wanted);
    const parent = me?.parentAccount
      ? list.find((u: any) => String(u?.username || '') === String(me.parentAccount)) : null;
    const prefix = String(me?.orderPrefix || parent?.orderPrefix || '').replace(/[^0-9A-Za-z]/g, '');
    if (prefix) return prefix;
  } catch { /* ignore */ }
  return '000';
};

/**
 * 当日订单编号生成器：每调用一次返回下一个未占用编号，同批多单序号连续。
 * existingIds 缺省取两个订单键的现有编号；调用方另有列表数据（如尚未落库的本批订单）时自行并入。
 */
export const createOrderNoGenerator = (username: string, existingIds?: Iterable<any>): (() => string) => {
  const head = `${dayjs().format('YYMMDD')}${resolveOrderPrefix(username)}`;
  const taken = new Set<string>();
  let max = 0;
  Array.from(existingIds ?? collectTakenOrderNos()).forEach((raw) => {
    const id = String(raw ?? '').trim();
    if (!id) return;
    taken.add(id);
    if (!id.startsWith(head)) return;
    const tail = id.slice(head.length);
    if (!/^\d+$/.test(tail)) return; // 拆分子单（尾号带 -1）等非序号尾号不参与计数
    const n = parseInt(tail, 10);
    if (n > max) max = n;
  });
  return () => {
    let n = max + 1;
    let no = `${head}${String(n).padStart(2, '0')}`;
    while (taken.has(no)) { n += 1; no = `${head}${String(n).padStart(2, '0')}`; }
    max = Math.max(max, n);
    taken.add(no);
    return no;
  };
};

/** 单个新订单编号（同批要多单请改用 createOrderNoGenerator，避免都取到同一个号） */
export const nextPurchaserOrderNo = (username: string, existingIds?: Iterable<any>): string =>
  createOrderNoGenerator(username, existingIds)();
