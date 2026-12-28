const JST_STATUS_LABELS: Record<string, string> = {
  waitconfirm: '待确认',
  waitpay: '待付款',
  waitouter: '等待外仓发货',
  waitoutersent: '等供销商发货',
  paid: '已付款',
  confirmed: '已确认',
  delivering: '发货中',
  sent: '已发货',
  question: '异常',
  cancelled: '已取消',
  canceled: '已取消',
  merged: '已合并',
  split: '已拆分',
  waitlogistics: '等待物流',
  printed: '已打印',
  picked: '已拣货',
  outbound: '已出库',
  finish: '已完成',
  finished: '已完成',
  completed: '已完成',
  closed: '已关闭',
};

function statusKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

export function localizeJstStatus(code: unknown, zh?: unknown): string {
  const explicitZh = String(zh ?? '').trim();
  if (explicitZh) return explicitZh;
  const rawCode = String(code ?? '').trim();
  if (!rawCode) return '';
  return JST_STATUS_LABELS[statusKey(rawCode)] || rawCode;
}
