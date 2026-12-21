/**
 * 收款确认单驳回。
 *
 * 收款单尚未确认到账时没有产生银行流水、账簿或客户已收货款，因此驳回只做状态流转：
 * 1) 收款确认单由 pending_confirm 变为 rejected，并记录驳回人、时间和原因；
 * 2) 回写来源业务单，让申请页面能看到驳回结果：
 *    - 授权品牌保证金登记单（brandAuthKey）；
 *    - 品牌授权申请单（brandAppKey）；
 *    - 订单分期收款明细（orderId + installRecordKey）；
 *    - 订单银行转账收款（source = order-bank-transfer）。
 *
 * 已经确认到账的收款单不能走此接口，必须先按已收货款撤销流程回退资金和账务。
 */
import dayjs from 'dayjs';
import { mutateGenericRecordsAtomic } from './genericRecordApi';
import { safeSetItem } from './storageQuota';
import { saveDataset } from './dataStore';
import { fetchServerDataset } from './serverSync';
import {
  baKeys,
  publishAppMirror,
  safeJson,
  type BrandApplication,
} from './brandAuth';

export interface RejectReceiptParams {
  owner: string;
  requestKey: string;
  reason: string;
  operator?: string;
}

export interface RejectReceiptFeedback {
  brandAuth: boolean;
  brandApplication: boolean;
  orderInstallment: boolean;
  orderBankTransfer: boolean;
  purchaserMirror: boolean;
}

export interface RejectReceiptResult {
  ok: boolean;
  changed?: boolean;
  alreadyRejected?: boolean;
  msg?: string;
  receipt?: any;
  feedback?: RejectReceiptFeedback;
  syncIssues?: string[];
}

const text = (value: any): string => String(value ?? '').trim();

const emptyFeedback = (): RejectReceiptFeedback => ({
  brandAuth: false,
  brandApplication: false,
  orderInstallment: false,
  orderBankTransfer: false,
  purchaserMirror: false,
});

const persistSyncedList = (key: string, list: any[]): boolean => {
  const json = JSON.stringify(list);
  let localOk = false;
  try {
    localOk = safeSetItem(key, json);
    safeSetItem(`${key}_ts`, String(Date.now()));
  } catch {
    localOk = false;
  }
  try {
    saveDataset(key, json);
  } catch { /* 本机回源仍会从服务端快照恢复 */ }
  return localOk;
};

/** 读取服务端最新列表后再改关联业务单，避免财务电脑上的旧缓存覆盖其他电脑新增的行。 */
const readLatestList = async (key: string): Promise<any[]> => {
  try {
    const remote = await fetchServerDataset(key, 3000);
    if (remote?.json) {
      const parsed = JSON.parse(remote.json);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch { /* 离线时使用本机镜像，待同步恢复后自动补传 */ }
  return safeJson<any[]>(key, []);
};

const appendOrderLog = (order: any, log: { time: string; action: string; operator: string; detail: string }): any[] => {
  let logs: any[] = [];
  try {
    const parsed = typeof order?.orderLog === 'string' ? JSON.parse(order.orderLog) : order?.orderLog;
    if (Array.isArray(parsed)) logs = parsed;
  } catch { /* ignore broken historical log */ }
  logs.push(log);
  return logs;
};

const emitRefresh = (owner: string, requestKey: string, orderKeys: string[]): void => {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('payment-requests-updated', {
      detail: { owner, key: requestKey },
    }));
  } catch { /* ignore */ }
  orderKeys.forEach(key => {
    try {
      window.dispatchEvent(new CustomEvent('order-data-updated', { detail: { owner, key } }));
    } catch { /* ignore */ }
  });
  try { window.dispatchEvent(new Event('sync-data-updated')); } catch { /* ignore */ }
};

export async function rejectReceiptRequest(params: RejectReceiptParams): Promise<RejectReceiptResult> {
  const owner = text(params.owner);
  const requestKey = text(params.requestKey);
  const reason = text(params.reason);
  const operator = text(params.operator) || '财务';
  if (!owner || !requestKey) return { ok: false, msg: '缺少收款确认单标识' };
  if (!reason) return { ok: false, msg: '请填写驳回原因' };

  const requestListKey = `payment_requests_${owner}`;
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const today = dayjs(nowMs).format('YYYY-MM-DD');

  const mutation = await mutateGenericRecordsAtomic<any>(requestListKey, rows => {
    const idx = rows.findIndex(row => text(row?.key || row?.id) === requestKey);
    if (idx < 0) {
      return { rows, changed: false, result: { error: '未找到该收款确认单，可能已被处理' } };
    }
    const old = rows[idx];
    if (text(old.recordType) !== 'receipt') {
      return { rows, changed: false, result: { error: '只能驳回收款确认单' } };
    }
    if (text(old.status) === 'rejected') {
      return { rows, changed: false, result: { already: true, receipt: old } };
    }
    if (text(old.status) !== 'pending_confirm') {
      return { rows, changed: false, result: { error: '仅待确认的收款单可以驳回，已确认到账的收款单请使用撤销流程' } };
    }
    const next = {
      ...old,
      status: 'rejected',
      rejectReason: reason,
      rejectedBy: operator,
      rejectedAt: now,
      reviewer: operator,
      reviewedAt: now,
      updatedAt: now,
      rejectHistory: [
        ...(Array.isArray(old.rejectHistory) ? old.rejectHistory : []),
        { reason, rejectedBy: operator, rejectedAt: now },
      ],
    };
    rows[idx] = next;
    return { rows, changed: true, result: { already: false, receipt: next } };
  });

  if (!mutation.ok) return { ok: false, msg: mutation.reason || '收款确认单保存失败，请重试' };
  const mutationResult: any = mutation.result || {};
  if (mutationResult.error) return { ok: false, msg: mutationResult.error };
  const receipt = mutationResult.receipt;
  if (!receipt) return { ok: false, msg: '收款确认单状态更新失败，请重试' };

  const feedback = emptyFeedback();
  const syncIssues: string[] = [];
  const orderKeys: string[] = [];

  // 1) 授权品牌登记（品牌管理 → 授权品牌）：保证金单元格反馈“已驳回”及原因
  if (receipt.brandAuthKey) {
    try {
      const recordsKey = baKeys(owner).records;
      const list = await readLatestList(recordsKey);
      let matched = false;
      let changed = false;
      const next = list.map((row: any) => {
        if (text(row?.key || row?.id) !== text(receipt.brandAuthKey)) return row;
        // 重新登记后，旧收款单的驳回不能覆盖新收款单对应的待确认状态。
        // “ba-deposit-”是退回流旧版的占位键，实际以 brandAuthKey 关联，不作为新收款单判据。
        const currentReceiptKey = text(row.depositReceiptKey);
        if (currentReceiptKey && !currentReceiptKey.startsWith('ba-deposit-') && currentReceiptKey !== text(receipt.key || receipt.id)) return row;
        if (row.depositStatus && !['pending_confirm', 'applied', 'rejected'].includes(text(row.depositStatus))) return row;
        matched = true;
        const updated = {
          ...row,
          depositStatus: 'rejected',
          depositReceiptKey: text(receipt.key || receipt.id),
          depositRejectReason: reason,
          depositRejectedAt: now,
          depositRejectedBy: operator,
          updatedAt: now,
        };
        if (JSON.stringify(updated) !== JSON.stringify(row)) changed = true;
        return updated;
      });
      if (matched) {
        feedback.brandAuth = true;
        if (changed && !persistSyncedList(recordsKey, next)) syncIssues.push('授权品牌记录');
      }
    } catch {
      syncIssues.push('授权品牌记录');
    }
  }

  // 2) 品牌授权申请单：申请状态和代理商端的镜像同步反馈“已驳回”及原因
  if (receipt.brandAppKey) {
    try {
      const appsKey = baKeys(owner).apps;
      const apps = await readLatestList(appsKey);
      const matchedApp: { changed: boolean; value: BrandApplication | null } = { changed: false, value: null };
      const next = apps.map((row: any) => {
        if (text(row?.key || row?.id) !== text(receipt.brandAppKey)) return row;
        if (text(row.status) === '已驳回') {
          matchedApp.value = row as BrandApplication;
          return row;
        }
        if (text(row.status) !== '待确认') return row;
        matchedApp.value = {
          ...row,
          status: '已驳回',
          rejectReason: reason,
          rejectAt: today,
          depositRejectReason: reason,
          depositRejectedAt: now,
          depositRejectedBy: operator,
          depositRejectReceiptKey: text(receipt.key || receipt.id),
        } as BrandApplication;
        matchedApp.changed = true;
        return matchedApp.value;
      });
      if (matchedApp.value) {
        feedback.brandApplication = true;
        if (matchedApp.changed && !persistSyncedList(appsKey, next)) syncIssues.push('品牌授权申请');
        try {
          const users = safeJson<any[]>('registeredUsers', []);
          const ownerUser = users.find((user: any) => text(user?.username) === owner);
          const appToPublish: BrandApplication = matchedApp.value;
          publishAppMirror(appToPublish, ownerUser?.companyName || '', owner);
        } catch { /* 代理商镜像由后台同步补偿 */ }
      }
    } catch {
      syncIssues.push('品牌授权申请');
    }
  }

  // 3) 订单：分期收款明细 / 银行转账收款分别回写对应申请页面
  if (receipt.orderId) {
    try {
      const orderKey = `pageData_sales_order-manage_${owner}`;
      const orders = await readLatestList(orderKey);
      const orderId = text(receipt.orderId);
      const matchedOrder: { kind: 'installment' | 'bank' | ''; order: any } = { kind: '', order: null };

      if (receipt.source === 'order-bank-transfer') {
        const next = orders.map((order: any) => {
          if (text(order?.id || order?.key) !== orderId) return order;
          matchedOrder.kind = 'bank';
          const logs = appendOrderLog(order, {
            time: now,
            action: '收款驳回',
            operator,
            detail: `银行转账收款 ¥${Number(receipt.amount || 0).toFixed(2)} 被驳回：${reason}`,
          });
          matchedOrder.order = {
            ...order,
            payConfirmRejected: true,
            payConfirmRejectReason: reason,
            payConfirmRejectedAt: now,
            payConfirmRejectedBy: operator,
            payConfirmRejectReceiptKey: text(receipt.key || receipt.id),
            orderLog: JSON.stringify(logs),
          };
          return matchedOrder.order;
        });
        if (matchedOrder.kind === 'bank') {
          feedback.orderBankTransfer = true;
          orderKeys.push(orderKey);
          if (!persistSyncedList(orderKey, next)) syncIssues.push('订单收款状态');
        }
      } else if (receipt.source === 'order-installment' || receipt.installRecordKey) {
        const next = orders.map((order: any) => {
          if (text(order?.id || order?.key) !== orderId) return order;
          const payRecords0: any[] = Array.isArray(order.payRecords) ? order.payRecords : [];
          let targetKey = receipt.installRecordKey
            && payRecords0.some((item: any) => text(item?.key) === text(receipt.installRecordKey))
            ? text(receipt.installRecordKey)
            : '';
          if (!targetKey) {
            const candidates = payRecords0.filter((item: any) =>
              text(item?.status) === 'pending_confirm'
              && Math.abs((Number(item?.amount) || 0) - (Number(receipt.amount) || 0)) < 0.01);
            if (candidates.length === 1) targetKey = text(candidates[0].key);
          }
          const target = payRecords0.find((item: any) => text(item?.key) === targetKey);
          if (!target || (target.status && !['pending_confirm', 'rejected'].includes(text(target.status)))) return order;
          const payRecords = payRecords0.map((item: any) => item.key === targetKey ? {
            ...item,
            status: 'rejected',
            rejectReason: reason,
            rejectedAt: now,
            rejectedBy: operator,
            rejectReceiptKey: text(receipt.key || receipt.id),
          } : item);
          matchedOrder.kind = 'installment';
          const logs = appendOrderLog(order, {
            time: now,
            action: '收款驳回',
            operator,
            detail: `分段付款待确认收款 ¥${Number(receipt.amount || 0).toFixed(2)} 被驳回：${reason}`,
          });
          matchedOrder.order = { ...order, payRecords, orderLog: JSON.stringify(logs) };
          return matchedOrder.order;
        });
        if (matchedOrder.kind === 'installment') {
          feedback.orderInstallment = true;
          orderKeys.push(orderKey);
          if (!persistSyncedList(orderKey, next)) syncIssues.push('订单分期收款状态');
        }
      }

      // 采购商推送单镜像：采购商端的收款/申请明细看到同一驳回结果
      if (matchedOrder.order) {
        try {
          const pushedKey = 'purchaser_pushed_orders';
          const pushed = safeJson<any[]>(pushedKey, []);
          if (pushed.some((order: any) => text(order?.id || order?.key) === orderId)) {
            const changedOrder = matchedOrder.order;
            const nextPushed = pushed.map((order: any) => {
              if (text(order?.id || order?.key) !== orderId) return order;
              if (feedback.orderInstallment) {
                return {
                  ...order,
                  payRecords: changedOrder.payRecords,
                  orderLog: changedOrder.orderLog,
                };
              }
              return {
                ...order,
                payConfirmRejected: true,
                payConfirmRejectReason: reason,
                payConfirmRejectedAt: now,
                payConfirmRejectedBy: operator,
                payConfirmRejectReceiptKey: text(receipt.key || receipt.id),
                orderLog: changedOrder.orderLog,
              };
            });
            persistSyncedList(pushedKey, nextPushed);
            feedback.purchaserMirror = true;
          }
        } catch { /* 推送单镜像不是驳回成立的前提 */ }
      }
    } catch {
      syncIssues.push('订单收款状态');
    }
  }

  emitRefresh(owner, requestListKey, orderKeys);
  return {
    ok: true,
    changed: !!mutation.changed,
    alreadyRejected: !!mutationResult.already,
    receipt,
    feedback,
    syncIssues: Array.from(new Set(syncIssues)),
  };
}
