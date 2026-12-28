import axios from 'axios';
import { API_BASE } from './apiBase';

export interface JstSyncLog {
  log_id: string;
  connection_id: string;
  resource_type: string;
  action: string;
  status: string;
  started_at: number;
  finished_at: number;
  fetched: number;
  upserted: number;
  message: string;
  error: string;
}

export interface JstConnection {
  connectionId: string;
  coId: string;
  companyName: string;
  status: string;
  tokenExpiresAt: number;
  tokenExpired: boolean;
  scope: string;
  authorizedBy: string;
  authorizedAt: number;
  updatedAt: number;
  lastError: string;
  stats?: Record<string, number>;
  syncSettings?: Record<string, boolean>;
  lastSync?: JstSyncLog | null;
}

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem('token') || '';
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function jstErrorMessage(error: any, fallback = '请求失败'): string {
  return String(
    error?.response?.data?.message
    || error?.message
    || fallback,
  );
}

export async function jstGet<T = any>(path: string, params?: Record<string, any>): Promise<T> {
  const response = await axios.get(`${API_BASE}${path}`, {
    headers: authHeaders(),
    params,
    timeout: 30_000,
  });
  return response.data as T;
}

export async function jstPost<T = any>(
  path: string,
  body?: Record<string, any>,
  timeout = 120_000,
): Promise<T> {
  const response = await axios.post(`${API_BASE}${path}`, body || {}, {
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    timeout,
  });
  return response.data as T;
}
