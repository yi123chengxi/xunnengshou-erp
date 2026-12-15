import { API_BASE } from './apiBase';

export interface ResolvedReimbursementReceivingImage {
  image: string;
  imageId?: string;
  type?: string;
  name?: string;
  account?: string;
  bankName?: string;
}

const resolving = new Map<string, Promise<ResolvedReimbursementReceivingImage | null>>();

/**
 * 历史报销单没有保存收款码快照时，由服务端按申请人+账户编号查找收款账户库。
 * 只返回当前租户内该报销单对应的收款码信息。
 */
export function fetchReimbursementReceivingImage(
  recordKey: string,
): Promise<ResolvedReimbursementReceivingImage | null> {
  const key = String(recordKey || '').trim();
  if (!key) return Promise.resolve(null);
  const existing = resolving.get(key);
  if (existing) return existing;
  const task = (async (): Promise<ResolvedReimbursementReceivingImage | null> => {
    const token = localStorage.getItem('token') || '';
    try {
      const res = await fetch(`${API_BASE}/wx/reimbursements/${encodeURIComponent(key)}/receiving-image`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || body?.code !== 200 || !body?.data) return null;
      const image = String(body.data.image || '').trim();
      if (!image) return null;
      return {
        image,
        imageId: String(body.data.imageId || '').trim(),
        type: String(body.data.type || '').trim(),
        name: String(body.data.name || '').trim(),
        account: String(body.data.account || '').trim(),
        bankName: String(body.data.bankName || '').trim(),
      };
    } catch {
      return null;
    }
  })().finally(() => {
    if (resolving.get(key) === task) resolving.delete(key);
  });
  resolving.set(key, task);
  return task;
}
