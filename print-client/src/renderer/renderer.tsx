/**
 * 讯能手打印客户端 — 渲染进程 React 界面
 *
 * 登录页 + 主界面（连接状态 / 打印机列表 / 任务日志）
 */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';

// 类型声明（来自 preload.ts contextBridge）
declare global {
  interface Window {
    printAPI: {
      login(user: string, pass: string): Promise<{ ok: boolean; message?: string; username?: string; name?: string }>;
      getPrinters(): Promise<{ name: string; isDefault: boolean }[]>;
      getStatus(): Promise<{ connected: boolean; username: string; serverUrl: string }>;
      getJobLogs(): Promise<any[]>;
      logout(): Promise<{ ok: boolean }>;
      cancelJob(jobId: string): Promise<{ ok: boolean; message?: string }>;
      onStatusChange(cb: (s: string) => void): () => void;
      onJobLog(cb: (log: any) => void): () => void;
      onJobLogRemove(cb: (jobId: string) => void): () => void;
      onPrintersUpdated(cb: (p: any[]) => void): () => void;
      getSharedPrinters(): Promise<any[]>;
      onSharedPrinters(cb: (p: any[]) => void): () => void;
      onUpdateEvent(cb: (e: any) => void): () => void;
      onSwitchAccount(cb: () => void): () => void;
      checkUpdate(): Promise<{ ok: boolean }>;
      installUpdate(): Promise<{ ok: boolean; message?: string }>;
      setSharedPrinters(names: string[]): Promise<{ ok: boolean }>;
      getNotifications(status?: string): Promise<{ ok: boolean; list?: any[]; message?: string }>;
      getNotificationSettings(): Promise<{
        ok: boolean;
        items?: { key: string; label: string; description: string; group: string }[];
        settings?: Record<string, boolean>;
        message?: string;
      }>;
      saveNotificationSettings(settings: Record<string, boolean>): Promise<{
        ok: boolean;
        items?: { key: string; label: string; description: string; group: string }[];
        settings?: Record<string, boolean>;
        message?: string;
      }>;
      getNotificationDetail(id: string): Promise<{ ok: boolean; data?: any; message?: string }>;
      confirmRechargeNotification(id: string, payload: { bankAccountKey: string; debitSubject?: string; creditSubject?: string }): Promise<{ ok: boolean; data?: any; message?: string }>;
      dismissNotification(id: string): Promise<{ ok: boolean; message?: string }>;
      openNotificationUrl(url: string): Promise<{ ok: boolean; message?: string }>;
      onNotificationsUpdated(cb: (list: any[]) => void): () => void;
    };
  }
}

const api = window.printAPI;

// 本机共享标记持久化键（手动添加的共享打印机名单）
const SHARED_KEY = 'printclient_shared_printers';
// 记住密码持久化键（base64 编码，非加密，仅防窥屏）
const REMEMBER_KEY = 'printclient_remember';

// ============ 登录页 ============
function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [autoLogin, setAutoLogin] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // 启动时恢复记住的凭据
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(REMEMBER_KEY) || 'null');
      if (saved && saved.username && saved.password) {
        setUsername(saved.username);
        setPassword(atob(saved.password));
        setRemember(true);
        setAutoLogin(!!saved.autoLogin);
      }
    } catch { /* ignore */ }
  }, []);

  // 凭据就绪且勾选自动登录时，自动触发登录
  useEffect(() => {
    if (autoLogin && username && password && !loading) {
      handleLogin();
    }
  }, []);

  const handleLogin = async () => {
    if (!username || !password) {
      setError('请填写所有字段');
      return;
    }
    setLoading(true);
    setError('');
    // 持久化记住密码
    try {
      if (remember) {
        localStorage.setItem(REMEMBER_KEY, JSON.stringify({ username, password: btoa(password), autoLogin }));
      } else {
        localStorage.removeItem(REMEMBER_KEY);
      }
    } catch { /* ignore */ }
    const result = await api.login(username, password);
    setLoading(false);
    if (result.ok) {
      onLogin();
    } else {
      setError(result.message || '登录失败');
    }
  };

  return (
    <div className="login-container">
      <div className="login-card">
        <div className="login-title">讯能手打印客户端</div>
        <div className="login-field">
          <label>用户名</label>
          <input value={username} onChange={e => setUsername(e.target.value)} placeholder="登录账号" />
        </div>
        <div className="login-field">
          <label>密码</label>
          <input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="登录密码"
            onKeyDown={e => e.key === 'Enter' && handleLogin()} />
        </div>
        <div style={{ display: 'flex', gap: 16, marginBottom: 12, fontSize: 12, color: '#555' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> 记住密码
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={autoLogin} onChange={e => { setAutoLogin(e.target.checked); if (e.target.checked) setRemember(true); }} /> 自动登录
          </label>
        </div>
        <button className="login-btn" onClick={handleLogin} disabled={loading}>
          {loading ? '登录中...' : '登 录'}
        </button>
        {error && <div className="login-error">{error}</div>}
      </div>
    </div>
  );
}

// ============ 待处理通知中心 ============
const NOTICE_TYPE_LABELS: Record<string, string> = {
  recharge: '充值审批',
  'recharge-paid': '充值已支付',
  'recharge-rejected': '充值被驳回',
  'withdraw-task': '提现任务',
  'inventory-task': '盘点任务',
  'sales-task': '销售额任务',
  'reimbursement-review': '报销待审核',
  'reimbursement-pay': '报销待支付',
  'payment-request-receipt': '收款确认',
  'payment-request-review': '付款审核',
  'payment-request-pay': '待支付申请',
};

const noticeTypeLabel = (type: unknown): string => NOTICE_TYPE_LABELS[String(type || '')] || '业务提醒';

const noticeStatusLabel = (status: unknown): string => {
  if (status === 'pending') return '待处理';
  if (status === 'done') return '已处理';
  if (status === 'dismissed') return '已忽略';
  return '未知状态';
};

const formatNoticeTime = (value: unknown): string => {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return new Date(numeric).toLocaleString('zh-CN');
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString('zh-CN') : '—';
};

type NoticeMessage = { kind: 'success' | 'error' | 'info'; text: string } | null;

function NotificationsPage() {
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const [list, setList] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<any>(null);
  const [listLoading, setListLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<NoticeMessage>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [bankKey, setBankKey] = useState('');
  const [debitSubject, setDebitSubject] = useState('销售费用');
  const [creditSubject, setCreditSubject] = useState('银行存款');
  const [previewImage, setPreviewImage] = useState('');
  const selectedIdRef = useRef('');
  const detailSeqRef = useRef(0);
  const listSeqRef = useRef(0);

  const clearSelection = useCallback(() => {
    detailSeqRef.current += 1;
    selectedIdRef.current = '';
    setSelectedId('');
    setDetail(null);
  }, []);

  const openDetail = useCallback(async (id: string, options: { clearMessage?: boolean } = {}) => {
    if (!id) return;
    const seq = ++detailSeqRef.current;
    selectedIdRef.current = id;
    setSelectedId(id);
    if (options.clearMessage !== false) setMessage(null);
    setDetailLoading(true);
    try {
      const result = await api.getNotificationDetail(id);
      if (seq !== detailSeqRef.current) return;
      if (!result.ok || !result.data) {
        setDetail(null);
        setMessage({ kind: 'error', text: result.message || '表单加载失败' });
        return;
      }
      setDetail(result.data);
      const form = result.data.form || {};
      const banks = Array.isArray(form.banks) ? form.banks : [];
      setBankKey(prev => banks.some((bank: any) => String(bank.key) === prev) ? prev : String(banks[0]?.key || ''));
      setDebitSubject(String(form.defaultDebitSubject || '销售费用'));
      setCreditSubject(String(form.defaultCreditSubject || '银行存款'));
    } catch (err: any) {
      if (seq !== detailSeqRef.current) return;
      setDetail(null);
      setMessage({ kind: 'error', text: err?.message || '表单加载失败，请检查网络后重试' });
    } finally {
      if (seq === detailSeqRef.current) setDetailLoading(false);
    }
  }, []);

  const loadList = useCallback(async (nextFilter: 'pending' | 'all' = filter) => {
    const seq = ++listSeqRef.current;
    setListLoading(true);
    try {
      const result = await api.getNotifications(nextFilter);
      if (seq !== listSeqRef.current) return;
      if (!result.ok) {
        setMessage({ kind: 'error', text: result.message || '提醒列表加载失败' });
        return;
      }
      const next = Array.isArray(result.list) ? result.list : [];
      setList(next);
      if (selectedIdRef.current && !next.some(item => String(item.id) === selectedIdRef.current)) {
        detailSeqRef.current += 1;
        selectedIdRef.current = '';
        setSelectedId('');
        setDetail(null);
      }
    } catch (err: any) {
      if (seq !== listSeqRef.current) return;
      setMessage({ kind: 'error', text: err?.message || '提醒列表加载失败，请检查网络连接' });
    } finally {
      if (seq === listSeqRef.current) setListLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    let active = true;
    void loadList(filter);
    api.getStatus()
      .then(status => { if (active) setServerUrl(status.serverUrl || ''); })
      .catch(() => { /* 图片地址会回落到正式服务器 */ });
    const unsubscribe = api.onNotificationsUpdated(() => { void loadList(filter); });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [filter, loadList]);

  useEffect(() => {
    if (!selectedId && list.length > 0) {
      void openDetail(String(list[0].id));
    }
  }, [list, selectedId, openDetail]);

  const changeFilter = (next: 'pending' | 'all') => {
    if (next === filter) return;
    listSeqRef.current += 1;
    clearSelection();
    setList([]);
    setMessage(null);
    setFilter(next);
  };

  const confirmRecharge = async () => {
    if (!selectedId) return;
    if (!bankKey) {
      setMessage({ kind: 'error', text: '请选择付款银行账户' });
      return;
    }
    const targetId = selectedId;
    setSubmitting(true);
    setMessage({ kind: 'info', text: '正在确认支付，请稍候…' });
    try {
      const result = await api.confirmRechargeNotification(targetId, {
        bankAccountKey: bankKey,
        debitSubject,
        creditSubject,
      });
      if (!result.ok) {
        setMessage({ kind: 'error', text: result.message || '确认支付失败' });
        return;
      }
      const warning = String(result.data?.warning || '');
      setMessage({
        kind: warning ? 'info' : 'success',
        text: warning || (result.data?.alreadyPaid
          ? '这笔充值已支付，相关提醒已更新为已处理'
          : '支付已确认，充值状态、银行流水和记账已同步'),
      });
      if (filter === 'pending') {
        setFilter('all');
      } else {
        await loadList('all');
      }
      await openDetail(targetId, { clearMessage: false });
    } catch (err: any) {
      setMessage({ kind: 'error', text: err?.message || '确认支付失败，请重试' });
    } finally {
      setSubmitting(false);
    }
  };

  const dismiss = async (id: string) => {
    if (!id) return;
    setSubmitting(true);
    try {
      const result = await api.dismissNotification(id);
      if (!result.ok) {
        setMessage({ kind: 'error', text: result.message || '操作失败' });
        return;
      }
      setMessage(null);
      await loadList(filter);
      if (filter === 'all') await openDetail(id, { clearMessage: false });
    } catch (err: any) {
      setMessage({ kind: 'error', text: err?.message || '操作失败，请重试' });
    } finally {
      setSubmitting(false);
    }
  };

  const openBusinessPage = async () => {
    const url = String(detail?.form?.url || '');
    if (!url) {
      setMessage({ kind: 'error', text: '这条提醒没有可打开的业务页面' });
      return;
    }
    const result = await api.openNotificationUrl(url);
    if (!result.ok) setMessage({ kind: 'error', text: result.message || '无法打开业务页面' });
  };

  const imageUrl = (() => {
    const raw = String(detail?.form?.image || '');
    if (!raw || /^data:/i.test(raw) || /^https?:\/\//i.test(raw)) return raw;
    try { return new URL(raw, serverUrl || 'https://www.xns114.com').toString(); } catch { return raw; }
  })();
  const form = detail?.form || {};
  const fields = form.fields || {};
  const summary = Array.isArray(form.summary) ? form.summary : [];
  const isRecharge = form.kind === 'recharge';
  const actionable = detail && isRecharge && form.actionable === true;
  const canDismiss = detail?.notification?.status === 'pending';
  const noticeType = String(detail?.notification?.data?.type || form.kind || 'notice');

  return (
    <div className="notifications-page">
      <div className="notifications-toolbar">
        <div>
          <div className="section-title" style={{ margin: 0 }}>业务提醒与待处理表单</div>
          <div style={{ fontSize: 12, color: '#8c8c8c', marginTop: 3 }}>
            与右下角系统弹窗共用同一份服务端待处理数据
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className={`tab-btn ${filter === 'pending' ? 'active' : ''}`} onClick={() => changeFilter('pending')}>待处理</button>
          <button type="button" className={`tab-btn ${filter === 'all' ? 'active' : ''}`} onClick={() => changeFilter('all')}>全部</button>
          <button type="button" className="tab-btn" onClick={() => { void loadList(filter); }} disabled={listLoading}>{listLoading ? '刷新中' : '刷新'}</button>
        </div>
      </div>

      <div className="notifications-layout">
        <div className="notification-list">
          {list.length === 0 ? (
            <div className="empty-text">{listLoading ? '正在加载…' : (filter === 'all' ? '暂无提醒记录' : '暂无待处理提醒')}</div>
          ) : list.map(item => (
            <button
              type="button"
              key={item.id}
              className={`notification-card ${selectedId === item.id ? 'active' : ''}`}
              onClick={() => { void openDetail(String(item.id)); }}
            >
              <div className="notification-card-top">
                <span className={`notice-type type-${String(item.data?.type || 'notice').replace(/[^a-z0-9_-]/gi, '')}`}>
                  {noticeTypeLabel(item.data?.type)}
                </span>
                <span className={`notice-status status-${item.status}`}>{noticeStatusLabel(item.status)}</span>
              </div>
              <div className="notification-card-title">{item.title}</div>
              <div className="notification-card-body">{item.body}</div>
              <div className="notification-card-time">{formatNoticeTime(item.updatedAt || item.createdAt)}</div>
            </button>
          ))}
        </div>

        <div className="notification-detail">
          {detailLoading && !detail ? (
            <div className="empty-text" style={{ paddingTop: 80 }}>正在加载表单…</div>
          ) : !detail ? (
            <div className="empty-text" style={{ paddingTop: 80 }}>请选择左侧一条提醒查看表单</div>
          ) : (
            <>
              <div className="detail-head">
                <div>
                  <div className="detail-type">{noticeTypeLabel(noticeType)}</div>
                  <div className="detail-title">{detail.notification?.title}</div>
                  <div className="detail-body">{detail.notification?.body}</div>
                </div>
                <span className={`notice-status status-${detail.notification?.status}`}>
                  {noticeStatusLabel(detail.notification?.status)}
                </span>
              </div>

              {isRecharge && (
                <div className="detail-form">
                  <div className="form-grid">
                    <label><span>店铺名称</span><b>{fields.shopName || '—'}</b></label>
                    <label><span>店铺编码</span><b>{fields.shopCode || '—'}</b></label>
                    <label><span>所属平台</span><b>{fields.platform || '—'}</b></label>
                    <label><span>充值金额</span><b style={{ color: '#1677ff', fontSize: 18 }}>¥{Number(fields.amount || 0).toFixed(2)}</b></label>
                    <label><span>申请人</span><b>{fields.applicant || '—'}</b></label>
                    <label><span>申请时间</span><b>{fields.createdAt || '—'}</b></label>
                    <label><span>当前状态</span><b>{fields.status === 'pending' ? '待支付' : fields.status === 'paid' ? '已支付' : fields.status === 'rejected' ? '已驳回' : (fields.status || '—')}</b></label>
                  </div>
                  {imageUrl && (
                    <div className="receipt-preview">
                      <div className="section-title">充值二维码 / 申请图片</div>
                      <img src={imageUrl} alt="充值申请图片" title="点击放大查看" onClick={() => setPreviewImage(imageUrl)} />
                      <div className="receipt-hint">点击图片可放大查看</div>
                    </div>
                  )}
                  {actionable && (
                    <div className="action-form">
                      <label>
                        <span>付款银行账户 *</span>
                        <select value={bankKey} onChange={e => setBankKey(e.target.value)}>
                          {(!form.banks || form.banks.length === 0) && <option value="">暂无可用银行账户</option>}
                          {(form.banks || []).map((bank: any) => (
                            <option key={bank.key} value={bank.key}>
                              {bank.name} {bank.accountNoMasked}（{bank.bankName}）余额 ¥{Number(bank.balance || 0).toFixed(2)}
                            </option>
                          ))}
                        </select>
                      </label>
                      {(!form.banks || form.banks.length === 0) && (
                        <div className="notice-message error">暂无可用付款银行账户，请先到财务页面维护银行账户。</div>
                      )}
                      {form.accounting && (
                        <div className="form-grid two">
                          <label>
                            <span>借方科目</span>
                            <select value={debitSubject} onChange={e => setDebitSubject(e.target.value)}>
                              {(form.subjects || []).map((subject: any) => (
                                <option key={subject.value} value={subject.value}>{subject.label}</option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>贷方科目</span>
                            <select value={creditSubject} onChange={e => setCreditSubject(e.target.value)}>
                              {(form.subjects || []).map((subject: any) => (
                                <option key={subject.value} value={subject.value}>{subject.label}</option>
                              ))}
                            </select>
                          </label>
                        </div>
                      )}
                      <div className="detail-actions">
                        <button type="button" className="primary-btn" disabled={submitting || !bankKey} onClick={() => { void confirmRecharge(); }}>
                          {submitting ? '处理中…' : '确认支付'}
                        </button>
                        <button type="button" className="secondary-btn" disabled={submitting} onClick={() => { void dismiss(selectedId); }}>忽略</button>
                      </div>
                    </div>
                  )}
                  {!actionable && form.message && <div className="notice-message error">{form.message}</div>}
                </div>
              )}

              {!isRecharge && (
                <div className="detail-form">
                  {summary.length > 0 ? (
                    <div className="summary-list">
                      {summary.map((item: any, index: number) => (
                        <div className="summary-row" key={`${item.label}-${index}`}>
                          <span>{item.label}</span>
                          <b>{item.value || '—'}</b>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="detail-body" style={{ color: '#4b5563' }}>{detail.notification?.body}</div>
                  )}
                  {imageUrl && (
                    <div className="receipt-preview">
                      <div className="section-title">申请图片</div>
                      <img src={imageUrl} alt="申请图片" title="点击放大查看" onClick={() => setPreviewImage(imageUrl)} />
                    </div>
                  )}
                  {form.missing && <div className="notice-message error">{form.message || '对应业务单据不存在或已删除'}</div>}
                </div>
              )}

              {message && <div className={`notice-message ${message.kind}`}>{message.text}</div>}

              {(form.url || (canDismiss && !actionable)) && (
                <div className="detail-actions detail-footer-actions">
                  {form.url && (
                    <button type="button" className="secondary-btn" disabled={submitting} onClick={() => { void openBusinessPage(); }}>
                      打开业务页面
                    </button>
                  )}
                  {canDismiss && !actionable && (
                    <button type="button" className="secondary-btn" disabled={submitting} onClick={() => { void dismiss(selectedId); }}>
                      {isRecharge ? '忽略提醒' : '标记已读'}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {previewImage && (
        <div className="image-modal" onClick={e => { if (e.target === e.currentTarget) setPreviewImage(''); }}>
          <button type="button" className="image-modal-close" onClick={() => setPreviewImage('')}>关闭预览</button>
          <img src={previewImage} alt="申请图片放大预览" />
        </div>
      )}
    </div>
  );
}

// ============ 弹窗设置 ============
type PrintNotificationSettingItem = {
  key: string;
  label: string;
  description: string;
  group: string;
};

function NotificationSettingsPage() {
  const [items, setItems] = useState<PrintNotificationSettingItem[]>([]);
  const [settings, setSettings] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await api.getNotificationSettings();
      if (!result.ok) {
        setError(result.message || '弹窗设置加载失败');
        return;
      }
      setItems(Array.isArray(result.items) ? result.items : []);
      setSettings(result.settings && typeof result.settings === 'object' ? result.settings : {});
    } catch (err: any) {
      setError(err?.message || '弹窗设置加载失败，请检查网络');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const persist = async (next: Record<string, boolean>) => {
    if (saving) return;
    setSaving(true);
    setError('');
    const previous = settings;
    setSettings(next);
    try {
      const result = await api.saveNotificationSettings(next);
      if (!result.ok) {
        setSettings(previous);
        setError(result.message || '弹窗设置保存失败');
        return;
      }
      if (Array.isArray(result.items) && result.items.length > 0) setItems(result.items);
      setSettings(result.settings && typeof result.settings === 'object' ? result.settings : next);
    } catch (err: any) {
      setSettings(previous);
      setError(err?.message || '弹窗设置保存失败，请检查网络');
    } finally {
      setSaving(false);
    }
  };

  const groups = Array.from(new Set(items.map(item => item.group || '其他通知')));
  const enabledCount = items.filter(item => settings[item.key] !== false).length;

  return (
    <div className="main-body">
      <div className="settings-hero">
        <div>
          <div className="settings-title">弹窗设置</div>
          <div className="settings-subtitle">按当前登录账号保存，换电脑登录后仍然生效。关闭后对应事项不再弹窗，也不会进入待处理事项。</div>
        </div>
        <div className="settings-actions">
          <span className="settings-count">{enabledCount}/{items.length} 项已开启</span>
          <button type="button" className="tab-btn" disabled={loading || saving} onClick={() => {
            const next: Record<string, boolean> = {};
            items.forEach(item => { next[item.key] = true; });
            void persist(next);
          }}>全部开启</button>
          <button type="button" className="tab-btn" disabled={loading || saving} onClick={() => {
            const next: Record<string, boolean> = {};
            items.forEach(item => { next[item.key] = false; });
            void persist(next);
          }}>全部关闭</button>
          <button type="button" className="tab-btn" disabled={loading || saving} onClick={() => {
            const next: Record<string, boolean> = {};
            items.forEach(item => { next[item.key] = true; });
            void persist(next);
          }}>恢复默认</button>
          <button type="button" className="tab-btn" disabled={loading || saving} onClick={() => { void loadSettings(); }}>刷新</button>
        </div>
      </div>

      {error && <div className="settings-error">{error}</div>}
      {loading ? (
        <div className="settings-empty">正在读取弹窗设置…</div>
      ) : items.length === 0 ? (
        <div className="settings-empty">暂无可配置的弹窗通知</div>
      ) : (
        groups.map(group => (
          <div key={group} className="settings-group">
            <div className="settings-group-title">{group}</div>
            <div className="settings-list">
              {items.filter(item => (item.group || '其他通知') === group).map(item => {
                const checked = settings[item.key] !== false;
                return (
                  <div key={item.key} className={`settings-item ${checked ? '' : 'off'}`}>
                    <div className="settings-item-copy">
                      <div className="settings-item-title">{item.label}</div>
                      <div className="settings-item-desc">{item.description}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      aria-label={item.label}
                      className={`setting-switch ${checked ? 'on' : ''}`}
                      disabled={saving}
                      onClick={() => { void persist({ ...settings, [item.key]: !checked }); }}
                    >
                      <span />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}
      <div className="settings-tip">网页端「系统设置 → 弹窗设置」与这里使用的是同一份账号配置。</div>
    </div>
  );
}

// ============ 主界面 ============
function MainPage() {
  const [status, setStatus] = useState('connecting');
  const [username, setUsername] = useState('');
  const [page, setPage] = useState<'printers' | 'notifications' | 'settings'>('printers');
  const [printers, setPrinters] = useState<{ name: string; isDefault: boolean }[]>([]);
  const [sharedPrinters, setSharedPrinters] = useState<any[]>([]);
  const [sharedNames, setSharedNames] = useState<string[]>([]);
  const [logs, setLogs] = useState<any[]>([]);
  const [update, setUpdate] = useState<any>(null);

  // 共享/取消共享本机打印机：持久化到本地并通知主进程重新上报（仅共享名单进入同租户共享池）
  const toggleShare = (name: string) => {
    const next = sharedNames.includes(name) ? sharedNames.filter(n => n !== name) : [...sharedNames, name];
    setSharedNames(next);
    try { localStorage.setItem(SHARED_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    api.setSharedPrinters(next);
  };

  useEffect(() => {
    // 获取初始状态
    api.getStatus().then(s => {
      setUsername(s.username);
      setStatus(s.connected ? 'connected' : 'disconnected');
    });
    api.getPrinters().then(setPrinters);
    api.getJobLogs().then(setLogs);
    api.getSharedPrinters().then(list => { if (Array.isArray(list)) setSharedPrinters(list); });
    // 恢复本机共享标记并同步给主进程（主进程据此过滤上报）
    let savedShared: string[] = [];
    try { savedShared = JSON.parse(localStorage.getItem(SHARED_KEY) || '[]'); } catch { savedShared = []; }
    setSharedNames(Array.isArray(savedShared) ? savedShared : []);
    api.setSharedPrinters(Array.isArray(savedShared) ? savedShared : []);

    // 监听变化
    const unsubStatus = api.onStatusChange(setStatus);
    const unsubLog = api.onJobLog((log) => setLogs(prev => {
      // 同一任务状态更新时原位替换，避免重复行
      const idx = prev.findIndex(l => l.id === log.id);
      if (idx >= 0) {
        const next = prev.slice();
        next[idx] = log;
        return next;
      }
      return [log, ...prev].slice(0, 100);
    }));
    const unsubLogRemove = api.onJobLogRemove((jobId) => setLogs(prev => prev.filter(l => l.id !== jobId)));
    const unsubPrinters = api.onPrintersUpdated(setPrinters);
    const unsubShared = api.onSharedPrinters((list) => setSharedPrinters(Array.isArray(list) ? list : []));
    const unsubUpdate = api.onUpdateEvent((e: any) => {
      if (e.type === 'checking') { setUpdate({ stage: 'checking' }); return; }
      if (e.type === 'available') { setUpdate({ stage: 'available', version: e.version }); return; }
      if (e.type === 'progress') { setUpdate({ stage: 'progress', percent: e.percent }); return; }
      if (e.type === 'downloaded') { setUpdate({ stage: 'downloaded', version: e.version }); return; }
      if (e.type === 'not-available') { setUpdate({ stage: 'not-available' }); setTimeout(() => setUpdate(null), 3000); return; }
      if (e.type === 'error') { setUpdate({ stage: 'error', message: e.message }); setTimeout(() => setUpdate(null), 4000); return; }
    });

    return () => {
      unsubStatus(); unsubLog(); unsubLogRemove();
      unsubPrinters(); unsubShared(); unsubUpdate();
    };
  }, []);

  const statusLabel: Record<string, string> = {
    connected: '已连接',
    disconnected: '已断开',
    reconnecting: '重连中...',
    auth_failed: '认证失败',
    connecting: '连接中...',
  };

  const handleLogout = async () => {
    await api.logout();
    window.location.reload();
  };

  return (
    <div className="main-container">
      <div className="main-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <span className="title">{username} - 打印客户端</span>
          <div className="main-nav">
            <button className={page === 'printers' ? 'active' : ''} onClick={() => setPage('printers')}>打印机与任务</button>
            <button className={page === 'notifications' ? 'active' : ''} onClick={() => setPage('notifications')}>待处理事项</button>
            <button className={page === 'settings' ? 'active' : ''} onClick={() => setPage('settings')}>弹窗设置</button>
          </div>
        </div>
        <span className="status">
          <span className={`status-dot ${status === 'connected' ? 'connected' : status === 'reconnecting' ? 'reconnecting' : 'disconnected'}`} />
          {statusLabel[status] || status}
        </span>
      </div>

      {/* 客户端更新提示条 */}
      {update && (
        <div style={{
          margin: '10px 14px 0', padding: '10px 12px', borderRadius: 8, fontSize: 12, color: '#1a2b45',
          background: update.stage === 'error' ? '#fff1f0' : '#e6f4ff',
          border: `1px solid ${update.stage === 'error' ? '#ffa39e' : '#91caff'}`,
        }}>
          {update.stage === 'checking' && <span>正在检查更新…</span>}
          {update.stage === 'not-available' && <span>当前已是最新版本</span>}
          {update.stage === 'available' && <span>发现新版本 v{update.version}，正在后台下载更新…</span>}
          {update.stage === 'progress' && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ flex: 1, height: 6, background: '#d6e4ff', borderRadius: 3, overflow: 'hidden', display: 'block' }}>
                <span style={{ display: 'block', height: '100%', width: `${update.percent}%`, background: '#1677ff' }} />
              </span>
              <span>下载中 {update.percent}%</span>
            </span>
          )}
          {update.stage === 'downloaded' && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ flex: 1 }}>新版本 v{update.version} 已下载，是否立即安装并重启？</span>
              <button className="login-btn" style={{ padding: '4px 12px', fontSize: 12, width: 'auto' }} onClick={() => api.installUpdate()}>立即安装</button>
            </span>
          )}
          {update.stage === 'error' && <span>更新失败：{update.message}</span>}
        </div>
      )}

      {page === 'notifications' ? <NotificationsPage /> : page === 'settings' ? <NotificationSettingsPage /> : <div className="main-body">
        <div className="section">
          <div className="section-title">本机打印机 ({printers.length}) · 点“共享”才加入同租户共享池</div>
          {printers.length === 0 ? (
            <div className="empty-text">暂无打印机</div>
          ) : (
            <ul className="printer-list">
              {printers.map((p, i) => {
                const shared = sharedNames.includes(p.name);
                return (
                  <li key={i} className="printer-item">
                    <span className="name">{p.name}</span>
                    {p.isDefault && <span className="badge">默认</span>}
                    {shared && <span className="badge" style={{ background: '#f6ffed', color: '#389e0d' }}>共享中</span>}
                    <button
                      style={{
                        flexShrink: 0, fontSize: 11, padding: '2px 10px', borderRadius: 4, cursor: 'pointer', border: '1px solid',
                        background: shared ? '#fff1f0' : '#f6ffed',
                        color: shared ? '#cf1322' : '#389e0d',
                        borderColor: shared ? '#ffa39e' : '#b7eb8f',
                      }}
                      onClick={() => toggleShare(p.name)}
                    >{shared ? '取消共享' : '共享'}</button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="section">
          <div className="section-title">共享打印机（同租户 {sharedPrinters.filter(p => !p.isLocal).length}）</div>
          {sharedPrinters.filter(p => !p.isLocal).length === 0 ? (
            <div className="empty-text">暂无共享打印机：本机打印机需在上方点“共享”手动加入；同租户其他电脑共享的打印机将出现在这里供本机使用</div>
          ) : (
            <ul className="printer-list">
              {sharedPrinters.filter(p => !p.isLocal).map((p, i) => (
                <li key={i} className="printer-item">
                  <span className="name">{p.name}</span>
                  <span className="badge">来自 {p.clientName || '其他电脑'}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="section">
          <div className="section-title">打印任务日志</div>
          {logs.length === 0 ? (
            <div className="empty-text">暂无打印任务</div>
          ) : (
            <div className="log-list">
              {logs.map((log) => (
                <div key={log.id} className="log-item">
                  <span className="time">{log.time}</span>
                  <span className={`status-tag ${log.status}`}>{log.status}</span>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {log.jobType === 'url' ? 'URL' : 'PDF'} → {log.printerName}
                  </span>
                  {log.error && <span style={{ color: '#f5222d', fontSize: 11 }}>{log.error}</span>}
                  {(log.status === 'pending' || log.status === 'printing' || log.status === 'failed') && (
                    <button
                      style={{
                        flexShrink: 0, fontSize: 11, padding: '2px 10px', borderRadius: 4, cursor: 'pointer',
                        border: '1px solid #ffa39e', background: '#fff1f0', color: '#cf1322', marginLeft: 6,
                      }}
                      onClick={async () => {
                        const r = await api.cancelJob(log.id);
                        if (r.ok) {
                          // 手动取消的任务直接从日志移除
                          setLogs(prev => prev.filter(l => l.id !== log.id));
                        } else {
                          alert(`取消失败：${r.message || '未知错误'}`);
                        }
                      }}
                    >取消</button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>}

      <div className="main-footer">
        <button className="logout-btn" style={{ background: '#f0f5ff', color: '#1e4a7e', border: '1px solid #91caff' }} onClick={() => api.checkUpdate()}>检查更新</button>
        <button className="logout-btn" onClick={handleLogout}>退出登录</button>
      </div>

    </div>
  );
}

// ============ 根组件 ============
function App() {
  const [loggedIn, setLoggedIn] = useState(false);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    api.getStatus().then(s => {
      setLoggedIn(s.connected);
      setChecking(false);
    });
    // 监听托盘“切换账户”：强制回到登录页
    const unsubSwitch = api.onSwitchAccount(() => {
      setLoggedIn(false);
    });
    return () => { unsubSwitch(); };
  }, []);

  if (checking) return null;
  return loggedIn ? <MainPage /> : <LoginPage onLogin={() => setLoggedIn(true)} />;
}

// 挂载
const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<App />);
}
