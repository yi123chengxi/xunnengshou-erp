/**
 * 打印客户端 — Preload 脚本
 *
 * 通过 contextBridge 将主进程能力安全暴露给渲染进程
 */
import { contextBridge, ipcRenderer } from 'electron';

export interface PrintAPI {
  login(username: string, password: string): Promise<{ ok: boolean; message?: string; username?: string; name?: string }>;
  getPrinters(): Promise<{ name: string; isDefault: boolean }[]>;
  getStatus(): Promise<{ connected: boolean; username: string; serverUrl: string }>;
  getJobLogs(): Promise<any[]>;
  logout(): Promise<{ ok: boolean }>;
  cancelJob(jobId: string): Promise<{ ok: boolean; message?: string }>;
  onStatusChange(callback: (status: string) => void): () => void;
  onJobLog(callback: (log: any) => void): () => void;
  onJobLogRemove(callback: (jobId: string) => void): () => void;
  onPrintersUpdated(callback: (printers: { name: string; isDefault: boolean }[]) => void): () => void;
  getSharedPrinters(): Promise<any[]>;
  onSharedPrinters(callback: (printers: any[]) => void): () => void;
  onUpdateEvent(callback: (e: any) => void): () => void;
  onSwitchAccount(callback: () => void): () => void;
  checkUpdate(): Promise<{ ok: boolean }>;
  installUpdate(): Promise<{ ok: boolean; message?: string }>;
  setSharedPrinters(names: string[]): Promise<{ ok: boolean }>;
  getNotifications(status?: string): Promise<{ ok: boolean; list?: any[]; message?: string }>;
  getNotificationSettings(): Promise<{ ok: boolean; items?: PrintNotificationSettingItem[]; settings?: Record<string, boolean>; message?: string }>;
  saveNotificationSettings(settings: Record<string, boolean>): Promise<{ ok: boolean; items?: PrintNotificationSettingItem[]; settings?: Record<string, boolean>; message?: string }>;
  getNotificationDetail(id: string): Promise<{ ok: boolean; data?: any; message?: string }>;
  confirmRechargeNotification(id: string, payload: { bankAccountKey: string; debitSubject?: string; creditSubject?: string }): Promise<{ ok: boolean; data?: any; message?: string }>;
  dismissNotification(id: string): Promise<{ ok: boolean; message?: string }>;
  openNotificationUrl(url: string): Promise<{ ok: boolean; message?: string }>;
  onNotificationsUpdated(callback: (list: any[]) => void): () => void;
}

export interface PrintNotificationSettingItem {
  key: string;
  label: string;
  description: string;
  group: string;
}

contextBridge.exposeInMainWorld('printAPI', {
  login: (user: string, pass: string) => ipcRenderer.invoke('login', user, pass),
  getPrinters: () => ipcRenderer.invoke('get-printers'),
  getStatus: () => ipcRenderer.invoke('get-status'),
  getJobLogs: () => ipcRenderer.invoke('get-job-logs'),
  logout: () => ipcRenderer.invoke('logout'),
  cancelJob: (jobId: string) => ipcRenderer.invoke('cancel-job', jobId),

  onStatusChange: (callback: (status: string) => void) => {
    const handler = (_event: any, status: string) => callback(status);
    ipcRenderer.on('status-change', handler);
    return () => ipcRenderer.removeListener('status-change', handler);
  },

  onJobLog: (callback: (log: any) => void) => {
    const handler = (_event: any, log: any) => callback(log);
    ipcRenderer.on('job-log', handler);
    return () => ipcRenderer.removeListener('job-log', handler);
  },

  onJobLogRemove: (callback: (jobId: string) => void) => {
    const handler = (_event: any, jobId: string) => callback(jobId);
    ipcRenderer.on('job-log-remove', handler);
    return () => ipcRenderer.removeListener('job-log-remove', handler);
  },

  onPrintersUpdated: (callback: (printers: { name: string; isDefault: boolean }[]) => void) => {
    const handler = (_event: any, printers: any[]) => callback(printers);
    ipcRenderer.on('printers-updated', handler);
    return () => ipcRenderer.removeListener('printers-updated', handler);
  },

  getSharedPrinters: () => ipcRenderer.invoke('get-shared-printers'),

  onSharedPrinters: (callback: (printers: any[]) => void) => {
    const handler = (_event: any, printers: any[]) => callback(printers);
    ipcRenderer.on('shared-printers', handler);
    return () => ipcRenderer.removeListener('shared-printers', handler);
  },

  onUpdateEvent: (callback: (e: any) => void) => {
    const handler = (_event: any, payload: any) => callback(payload);
    ipcRenderer.on('update-event', handler);
    return () => ipcRenderer.removeListener('update-event', handler);
  },

  onSwitchAccount: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('switch-account', handler);
    return () => ipcRenderer.removeListener('switch-account', handler);
  },

  checkUpdate: () => ipcRenderer.invoke('check-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  setSharedPrinters: (names: string[]) => ipcRenderer.invoke('set-shared-printers', names),

  getNotifications: (status = 'pending') => ipcRenderer.invoke('get-notifications', status),
  getNotificationSettings: () => ipcRenderer.invoke('get-notification-settings'),
  saveNotificationSettings: (settings: Record<string, boolean>) => ipcRenderer.invoke('save-notification-settings', settings),
  getNotificationDetail: (id: string) => ipcRenderer.invoke('get-notification-detail', id),
  confirmRechargeNotification: (id: string, payload: any) => ipcRenderer.invoke('confirm-recharge-notification', id, payload),
  dismissNotification: (id: string) => ipcRenderer.invoke('dismiss-notification', id),
  openNotificationUrl: (url: string) => ipcRenderer.invoke('open-notification-url', url),

  onNotificationsUpdated: (callback: (list: any[]) => void) => {
    const handler = (_event: any, list: any[]) => callback(list);
    ipcRenderer.on('notifications-updated', handler);
    return () => ipcRenderer.removeListener('notifications-updated', handler);
  },
} satisfies PrintAPI);
