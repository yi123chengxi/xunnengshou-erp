import { API_BASE } from './apiBase';

export interface WithdrawalRecordDto {
  key: string;
  shopId: string;
  shopName: string;
  amount: number;
  accountName: string;
  bankName: string;
  bankAccountNo: string;
  bankAccountKey: string;
  bankPerson: string;
  screenshotImageId: string;
  screenshot: string;
  screenshotUrl: string;
  screenshotThumbUrl: string;
  inputBy: string;
  inputByName: string;
  createdAt: string;
  withdrawalDate: string;
  confirmed: boolean;
  confirmedAt: string;
  confirmedBy: string;
  status: string;
  version: number;
  updatedAt: number;
}

export interface WithdrawalPayload {
  recordKey?: string;
  shopId: string;
  shopName: string;
  amount: number;
  bankAccountId: string;
  accountName: string;
  bankName: string;
  bankAccountNo: string;
  bankPerson?: string;
  screenshotImageId?: string;
  withdrawalDate: string;
  expectedVersion?: number;
}

function authHeaders(): Record<string, string> {
  let token = '';
  try { token = localStorage.getItem('token') || ''; } catch { /* ignore */ }
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_BASE}/withdrawals${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
      ...(init.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.code !== 200) {
    const err = new Error(body?.message || `提现记录服务异常(${response.status})`);
    (err as any).status = response.status;
    throw err;
  }
  return body.data as T;
}

export async function listWithdrawals(params: Record<string, string | number | undefined> = {}): Promise<{ list: WithdrawalRecordDto[]; total: number }> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value) !== '') query.set(key, String(value));
  }
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return request<{ list: WithdrawalRecordDto[]; total: number }>(`/${suffix}`);
}

export async function listAllWithdrawals(params: Record<string, string | number | undefined> = {}): Promise<WithdrawalRecordDto[]> {
  const pageSize = 500;
  const all: WithdrawalRecordDto[] = [];
  let offset = 0;
  let total = Infinity;
  while (all.length < total && all.length < 10_000) {
    const page = await listWithdrawals({ ...params, limit: pageSize, offset });
    all.push(...(page.list || []));
    total = Number(page.total) || 0;
    if (!page.list?.length) break;
    offset += page.list.length;
  }
  return all;
}

export async function createWithdrawal(payload: WithdrawalPayload): Promise<WithdrawalRecordDto> {
  return request<WithdrawalRecordDto>('/', { method: 'POST', body: JSON.stringify(payload) });
}

export async function updateWithdrawal(recordKey: string, payload: WithdrawalPayload): Promise<WithdrawalRecordDto> {
  return request<WithdrawalRecordDto>(`/${encodeURIComponent(recordKey)}`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function confirmWithdrawal(recordKey: string): Promise<WithdrawalRecordDto> {
  return request<WithdrawalRecordDto>(`/${encodeURIComponent(recordKey)}/confirm`, { method: 'POST', body: '{}' });
}

export async function revokeWithdrawal(recordKey: string): Promise<WithdrawalRecordDto> {
  return request<WithdrawalRecordDto>(`/${encodeURIComponent(recordKey)}/revoke`, { method: 'POST', body: '{}' });
}

export async function deleteWithdrawal(recordKey: string): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>(`/${encodeURIComponent(recordKey)}`, { method: 'DELETE' });
}
