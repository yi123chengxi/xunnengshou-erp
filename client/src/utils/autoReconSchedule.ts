/**
 * 自动发起对账计时：
 * - 首次发起以账单创建时间为起点；
 * - 撤回对账后以撤回时间为新起点，重新等待设置中的延时；
 * - 修改延时设置后，下一次检查会自然按新设置重算。
 */
export const parseAutoReconTimeMs = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (/^\d{10,}$/.test(text)) {
    const numeric = Number(text);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
  }
  const parsed = Date.parse(text.replace(/\//g, '-'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

export const autoReconCountdownStart = (record: any): number => {
  const created = parseAutoReconTimeMs(record?.createdAt || record?.createTime);
  const withdrawn = parseAutoReconTimeMs(record?.lastReconWithdrawAt);
  return Math.max(created, withdrawn);
};

export const isAutoReconDue = (record: any, delayHours: number, now = Date.now()): boolean => {
  const start = autoReconCountdownStart(record);
  if (!start) return false;
  const delayMs = Math.max(0, Number(delayHours) || 0) * 60 * 60 * 1000;
  return now - start >= delayMs;
};

export const formatAutoReconDelay = (delayHours: number): string => {
  const hours = Math.max(0, Number(delayHours) || 0);
  if (hours === 0) return '下一次检查时';
  if (hours < 1) return `${Math.round(hours * 60)} 分钟`;
  return `${hours} 小时`;
};

/**
 * 账单是否已有存活的对账记录。
 * 自动发起必须同时看账单行和对账库：账单行可能因旧端覆盖/派生重建短暂退回“待对账”，
 * 此时对账库里的存活记录才是已经发起的真值，不能再重复请求服务器。
 */
export const hasAliveReconForBill = (bill: any, aliveRecords: any[]): boolean => {
  if (!bill || !Array.isArray(aliveRecords) || aliveRecords.length === 0) return false;
  const orderNo = String(bill.id || bill.orderNo || '').trim();
  const docNo = String(bill.outboundNo || bill.docNo || '').trim();
  return aliveRecords.some(record => {
    if (!record || record.source !== 'bill') return false;
    const workflowStatus = String(record._workflowStatus || '').trim();
    if (record.delisted === true || record.withdrawn === true
      || workflowStatus === 'withdrawn' || workflowStatus === 'completed') return false;
    const recordOrderNo = String(record.orderNo || '').trim();
    if (orderNo) return recordOrderNo === orderNo;
    // 仅兼容没有 orderNo 的旧记录；正常记录必须按账单行 id 精确匹配，避免同单号误伤。
    if (recordOrderNo) return false;
    return !!docNo && String(record.docNo || '').trim() === docNo;
  });
};
