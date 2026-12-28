import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Popconfirm,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  DisconnectOutlined,
  LinkOutlined,
  ReloadOutlined,
  SettingOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import {
  jstErrorMessage,
  jstGet,
  jstPost,
  type JstConnection,
  type JstSyncLog,
} from '../utils/jstApi';
import FieldConfigModal from '../components/FieldConfigModal';
import useResizableColumns from '../hooks/useResizableColumns';

const { Title, Text, Paragraph } = Typography;

interface JstStatus {
  appConfigured: boolean;
  encryptionConfigured: boolean;
  ready: boolean;
  canManage: boolean;
  apiBase: string;
  callbackUrl: string;
  syncIntervalMinutes: number;
  initialSyncDays: number;
  orderBackfillDays: number;
  activeConnectionCount: number;
  connectionCount: number;
  resources: Array<{ key: string; label: string }>;
}

const RESOURCE_LABELS: Record<string, string> = {
  all: '全部数据',
  shop: '店铺',
  product: '普通商品',
  shop_sku: '店铺商品',
  inventory: '库存',
  order: '电商订单',
  outbound: '销售出库',
  refund: '退款售后',
  distributor: '分销商',
};
const CONNECTION_PAGE_SIZE_KEY = 'jstConnectionsPageSize';
const LOG_PAGE_SIZE_KEY = 'jstSyncLogsPageSize';
const CONNECTION_PAGE_SIZE_OPTIONS = ['5', '10', '20', '50'];
const LOG_PAGE_SIZE_OPTIONS = ['10', '20', '50', '100'];
const RESOURCE_KEYS = ['shop', 'product', 'shop_sku', 'inventory', 'order', 'outbound', 'refund', 'distributor'];

function syncSettingsOf(connection: JstConnection | null | undefined): Record<string, boolean> {
  return Object.fromEntries(RESOURCE_KEYS.map(key => [key, connection?.syncSettings?.[key] !== false]));
}

function enabledResourcesOf(connection: JstConnection | null | undefined): string[] {
  const settings = syncSettingsOf(connection);
  return RESOURCE_KEYS.filter(key => settings[key]);
}
const JST_CONNECTION_COLUMN_KEY = 'jstConnectionColumns';
const JST_LOG_COLUMN_KEY = 'jstSyncLogColumns';

interface StoredColumnSettings {
  order: string[];
  visibility: Record<string, boolean>;
}

function readColumnSettings(key: string): StoredColumnSettings | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null');
    return parsed && Array.isArray(parsed.order) && parsed.visibility && typeof parsed.visibility === 'object'
      ? parsed as StoredColumnSettings
      : null;
  } catch {
    return null;
  }
}

function fieldDefsOf(columns: any[]): Array<{ key: string; label: string }> {
  return columns
    .filter(column => column.key !== 'actions')
    .map(column => ({
      key: String(column.key),
      label: typeof column.title === 'string' ? column.title : String(column.key),
    }));
}

function fieldOrderOf(fields: Array<{ key: string }>, settings: StoredColumnSettings | null): string[] {
  const known = new Set(fields.map(field => field.key));
  const order = (settings?.order || []).filter(key => known.has(key));
  fields.forEach(field => { if (!order.includes(field.key)) order.push(field.key); });
  return order;
}

function fieldVisibilityOf(fields: Array<{ key: string }>, settings: StoredColumnSettings | null): Record<string, boolean> {
  return Object.fromEntries(fields.map(field => [
    field.key,
    settings ? !!settings.visibility[field.key] : true,
  ]));
}

function visibleColumnsOf(columns: any[], settings: StoredColumnSettings | null, order: string[]): any[] {
  if (!settings) return columns;
  const action = columns.find(column => column.key === 'actions');
  const configurable = columns.filter(column => column.key !== 'actions');
  const byKey = new Map(configurable.map(column => [String(column.key), column]));
  const shown = order
    .filter(key => settings.visibility[key] !== false)
    .map(key => byKey.get(key))
    .filter(Boolean);
  return action ? [...shown, action] : shown;
}

function readPageSize(key: string, options: string[], fallback: number): number {
  try {
    const value = Number(localStorage.getItem(key));
    return options.includes(String(value)) ? value : fallback;
  } catch {
    return fallback;
  }
}

function formatTime(value?: number): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function statusTag(connection: JstConnection): React.ReactNode {
  if (connection.status === 'active' && !connection.tokenExpired) {
    return <Tag color="green">已授权</Tag>;
  }
  if (connection.status === 'expired' || connection.tokenExpired) {
    return <Tag color="orange">授权已过期</Tag>;
  }
  if (connection.status === 'revoked') return <Tag>已解除</Tag>;
  return <Tag color="red">异常</Tag>;
}

async function waitForJstSync(
  connectionId: string,
  startedAt: number,
  maxWaitMs = 20 * 60_000,
): Promise<{ main: JstSyncLog; resources: JstSyncLog[] } | null> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise<void>(resolve => window.setTimeout(resolve, 1_500));
    try {
      const response = await jstGet<{ data: JstSyncLog[] }>('/jst/logs', {
        connectionId,
        limit: 80,
      });
      const rows = response.data || [];
      const latestMain = rows.find(log => log.resource_type === 'all');
      if (!latestMain) continue;
      // 手动请求可能与正在运行的后台任务合并；只要主任务尚未结束就继续等。
      if (latestMain.status === 'running') continue;
      if (Number(latestMain.finished_at) < startedAt) continue;
      const resources = rows.filter(log => (
        log.resource_type !== 'all'
        && Number(log.started_at) >= Number(latestMain.started_at)
        && Number(log.started_at) <= Number(latestMain.finished_at || Date.now())
      ));
      return { main: latestMain, resources };
    } catch (error: any) {
      const status = Number(error?.response?.status);
      if (status === 401 || status === 403) throw error;
      // 短暂网络抖动时继续轮询。
    }
  }
  return null;
}

const JstPage: React.FC = () => {
  const [status, setStatus] = useState<JstStatus | null>(null);
  const [connections, setConnections] = useState<JstConnection[]>([]);
  const [logs, setLogs] = useState<JstSyncLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [authorizing, setAuthorizing] = useState(false);
  const [authLink, setAuthLink] = useState('');
  const [awaitingAuthSince, setAwaitingAuthSince] = useState(0);
  const [authWaitClientStart, setAuthWaitClientStart] = useState(0);
  const [busyAction, setBusyAction] = useState('');
  const [connectionPageSize, setConnectionPageSize] = useState(() => readPageSize(CONNECTION_PAGE_SIZE_KEY, CONNECTION_PAGE_SIZE_OPTIONS, 10));
  const [logPageSize, setLogPageSize] = useState(() => readPageSize(LOG_PAGE_SIZE_KEY, LOG_PAGE_SIZE_OPTIONS, 20));
  const [fieldConfigTarget, setFieldConfigTarget] = useState<'' | 'connections' | 'logs'>('');
  const [connectionColumnSettings, setConnectionColumnSettings] = useState<StoredColumnSettings | null>(() => readColumnSettings(JST_CONNECTION_COLUMN_KEY));
  const [logColumnSettings, setLogColumnSettings] = useState<StoredColumnSettings | null>(() => readColumnSettings(JST_LOG_COLUMN_KEY));
  const { wrapColumns: wrapConnectionColumns } = useResizableColumns<any>('jstConnectionColWidths');
  const { wrapColumns: wrapLogColumns } = useResizableColumns<any>('jstSyncLogColWidths');

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [statusRes, connectionRes, logRes] = await Promise.all([
        jstGet<{ data: JstStatus }>('/jst/status'),
        jstGet<{ data: JstConnection[] }>('/jst/connections'),
        jstGet<{ data: JstSyncLog[] }>('/jst/logs', { limit: 100 }),
      ]);
      setStatus(statusRes.data);
      setConnections(connectionRes.data || []);
      setLogs(logRes.data || []);
      setLoadError('');
      return connectionRes.data || [];
    } catch (error: any) {
      setLoadError(jstErrorMessage(error, '加载聚水潭对接状态失败'));
      return null;
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    try { localStorage.removeItem('jst_access_token'); } catch { /* ignore */ }
    void loadAll();
    const refresh = () => {
      if (document.visibilityState === 'visible') void loadAll(true);
    };
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [loadAll]);

  // 授权完成后无需手动刷新：原页面每 5 秒检查一次新连接，最长等待 3 分钟。
  useEffect(() => {
    if (!awaitingAuthSince) return undefined;
    let cancelled = false;
    const check = async () => {
      const rows = await loadAll(true);
      if (cancelled || !rows) return;
      const finished = rows.some(item => Number(item.authorizedAt) >= awaitingAuthSince);
      if (finished) {
        setAwaitingAuthSince(0);
        setAuthWaitClientStart(0);
        message.success('聚水潭授权成功，已可以开始同步');
      } else if (Date.now() - authWaitClientStart > 3 * 60_000) {
        setAwaitingAuthSince(0);
        setAuthWaitClientStart(0);
      }
    };
    const timer = window.setInterval(() => { void check(); }, 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [awaitingAuthSince, authWaitClientStart, loadAll]);

  const handleAuthorize = async () => {
    setAuthorizing(true);
    setAuthLink('');
    const popup = window.open('about:blank', '_blank');
    if (popup) {
      try {
        popup.document.title = '正在连接聚水潭…';
        popup.document.body.innerText = '正在生成聚水潭授权链接，请稍候…';
      } catch { /* about:blank 之外无法访问时忽略 */ }
    }
    try {
      const result = await jstPost<{
        data: { url: string; expiresAt: number; requestedAt: number; connectionId: string };
      }>(
        '/jst/connections/authorize-url',
      );
      const url = result?.data?.url;
      if (!url) throw new Error('服务器未返回授权链接');
      setAuthLink(url);
      setAwaitingAuthSince(Number(result.data.requestedAt) || Date.now());
      setAuthWaitClientStart(Date.now());
      if (popup) {
        popup.opener = null;
        popup.location.href = url;
      } else {
        message.info('浏览器拦截了新窗口，请点击页面中的“打开聚水潭授权页”');
      }
    } catch (error: any) {
      popup?.close();
      message.error(jstErrorMessage(error, '生成聚水潭授权链接失败'));
    } finally {
      setAuthorizing(false);
    }
  };

  const runAction = async (id: string, action: 'sync' | 'test', resources?: string[]) => {
    setBusyAction(`${id}:${action}`);
    try {
      if (action === 'test') {
        const result = await jstPost<any>(
          `/jst/connections/${encodeURIComponent(id)}/test`,
          {},
          120_000,
        );
        message.success(
          `连接正常${result?.data?.firstShopName ? `，店铺：${result.data.firstShopName}` : ''}`,
        );
      } else {
        if (!resources || resources.length === 0) {
          message.warning('请先至少打开一个同步分类开关');
          return;
        }
        const started = await jstPost<any>(
          `/jst/connections/${encodeURIComponent(id)}/sync`,
          { wait: false, resources },
          30_000,
        );
        const startedAt = Number(started?.data?.startedAt) || Date.now();
        message.info('同步任务已启动，正在拉取数据…');
        const outcome = await waitForJstSync(id, startedAt);
        if (!outcome) {
          message.warning('同步仍在后台执行，可稍后在同步日志中查看结果');
          await loadAll(true);
          return;
        }
        const fetched = outcome.resources.reduce((sum, log) => sum + Number(log.fetched || 0), 0);
        const upserted = outcome.resources.reduce((sum, log) => sum + Number(log.upserted || 0), 0);
        const failed = outcome.resources
          .filter(log => log.status === 'error')
          .map(log => `${RESOURCE_LABELS[log.resource_type] || log.resource_type}：${log.error}`)
          .join('；');
        if (outcome.main.status === 'success' && failed.length === 0) {
          message.success(`同步完成：读取 ${fetched} 条，写入 ${upserted} 条`);
        } else {
          message.warning(`同步部分完成或失败${failed ? `：${failed}` : ''}`);
        }
      }
      await loadAll(true);
    } catch (error: any) {
      message.error(jstErrorMessage(error, action === 'test' ? '连接测试失败' : '立即同步失败'));
      await loadAll(true);
    } finally {
      setBusyAction('');
    }
  };

  const handleSyncSwitch = async (connection: JstConnection, resource: string, enabled: boolean) => {
    const busyKey = `${connection.connectionId}:switch:${resource}`;
    setBusyAction(busyKey);
    try {
      const result = await jstPost<{ data: { syncSettings: Record<string, boolean> } }>(
        `/jst/connections/${encodeURIComponent(connection.connectionId)}/sync-settings`,
        { resource, enabled },
        30_000,
      );
      const settings = result?.data?.syncSettings || { ...syncSettingsOf(connection), [resource]: enabled };
      setConnections(prev => prev.map(item => (
        item.connectionId === connection.connectionId ? { ...item, syncSettings: settings } : item
      )));
      message.success(`${RESOURCE_LABELS[resource] || resource}同步已${enabled ? '开启' : '关闭'}`);
    } catch (error: any) {
      message.error(jstErrorMessage(error, '保存同步分类开关失败'));
      await loadAll(true);
    } finally {
      setBusyAction('');
    }
  };

  const handleRevoke = async (connection: JstConnection) => {
    setBusyAction(`${connection.connectionId}:revoke`);
    try {
      await jstPost(`/jst/connections/${encodeURIComponent(connection.connectionId)}/revoke`);
      message.success('已解除本租户的聚水潭连接');
      await loadAll(true);
    } catch (error: any) {
      message.error(jstErrorMessage(error, '解除连接失败'));
    } finally {
      setBusyAction('');
    }
  };

  const connectionColumns = useMemo(() => [
    {
      title: '聚水潭公司',
      key: 'company',
      render: (_: any, row: JstConnection) => (
        <div>
          <Text strong>{row.companyName || '聚水潭授权公司'}</Text>
          <div><Text type="secondary" style={{ fontSize: 12 }}>co_id：{row.coId || '待同步补齐'}</Text></div>
        </div>
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 120,
      render: (_: any, row: JstConnection) => statusTag(row),
    },
    {
      title: '授权到期时间',
      dataIndex: 'tokenExpiresAt',
      key: 'tokenExpiresAt',
      width: 180,
      render: (value: number) => formatTime(value),
    },
    {
      title: '已同步记录',
      key: 'stats',
      render: (_: any, row: JstConnection) => {
        const entries = Object.entries(row.stats || {});
        if (entries.length === 0) return <Text type="secondary">尚未同步</Text>;
        return (
          <Space size={[4, 4]} wrap>
            {entries.map(([key, count]) => (
              <Tag key={key}>{RESOURCE_LABELS[key] || key} {count}</Tag>
            ))}
          </Space>
        );
      },
    },
    {
      title: '最近同步',
      key: 'lastSync',
      width: 220,
      render: (_: any, row: JstConnection) => row.lastSync ? (
        <div>
          <Tag color={row.lastSync.status === 'success' ? 'green' : row.lastSync.status === 'running' ? 'blue' : 'red'}>
            {row.lastSync.status === 'success' ? '成功' : row.lastSync.status === 'running' ? '同步中' : '失败'}
          </Tag>
          <Text style={{ fontSize: 12 }}>{formatTime(row.lastSync.started_at)}</Text>
          {row.lastSync.error && (
            <div><Text type="danger" style={{ fontSize: 12 }}>{row.lastSync.error}</Text></div>
          )}
        </div>
      ) : <Text type="secondary">-</Text>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 270,
      render: (_: any, row: JstConnection) => {
        const disabled = row.status !== 'active' || row.tokenExpired || !status?.canManage;
        const enabledResources = enabledResourcesOf(row);
        return (
          <Space size={4} wrap>
            <Button
              size="small"
              type="primary"
              icon={<SyncOutlined />}
              disabled={disabled}
              loading={busyAction === `${row.connectionId}:sync`}
              onClick={() => void runAction(row.connectionId, 'sync', enabledResources)}
            >
              同步已开启项
            </Button>
            <Button
              size="small"
              icon={<CheckCircleOutlined />}
              disabled={disabled}
              loading={busyAction === `${row.connectionId}:test`}
              onClick={() => runAction(row.connectionId, 'test')}
            >
              测试
            </Button>
            <Popconfirm
              title="解除聚水潭连接？"
              description="会删除本软件保存的授权令牌，已同步的只读记录仍保留。"
              okText="确认解除"
              cancelText="取消"
              onConfirm={() => handleRevoke(row)}
            >
              <Button
                size="small"
                danger
                icon={<DisconnectOutlined />}
                disabled={row.status === 'revoked'}
                loading={busyAction === `${row.connectionId}:revoke`}
              >
                解除
              </Button>
            </Popconfirm>
          </Space>
        );
      },
    },
  ], [busyAction, status?.canManage]);

  const logColumns = [
    {
      title: '时间',
      dataIndex: 'started_at',
      key: 'started_at',
      width: 180,
      render: (value: number) => formatTime(value),
    },
    {
      title: '数据',
      dataIndex: 'resource_type',
      key: 'resource_type',
      width: 110,
      render: (value: string) => RESOURCE_LABELS[value] || value,
    },
    {
      title: '触发',
      dataIndex: 'action',
      key: 'actionType',
      width: 90,
      render: (value: string) => value === 'background' ? '后台' : '手动',
    },
    {
      title: '结果',
      dataIndex: 'status',
      key: 'status',
      width: 90,
      render: (value: string) => (
        <Tag color={value === 'success' ? 'green' : value === 'running' ? 'blue' : 'red'}>
          {value === 'success' ? '成功' : value === 'running' ? '进行中' : '失败'}
        </Tag>
      ),
    },
    { title: '读取', dataIndex: 'fetched', key: 'fetched', width: 80 },
    { title: '写入', dataIndex: 'upserted', key: 'upserted', width: 80 },
    {
      title: '说明',
      key: 'message',
      render: (_: any, row: JstSyncLog) => row.error || row.message || '-',
    },
  ];

  const connectionFields = fieldDefsOf(connectionColumns as any[]);
  const connectionFieldOrder = fieldOrderOf(connectionFields, connectionColumnSettings);
  const connectionFieldVisibility = fieldVisibilityOf(connectionFields, connectionColumnSettings);
  const wrappedConnectionColumns = wrapConnectionColumns(
    visibleColumnsOf(connectionColumns as any[], connectionColumnSettings, connectionFieldOrder) as any,
  );
  const logFields = fieldDefsOf(logColumns as any[]);
  const logFieldOrder = fieldOrderOf(logFields, logColumnSettings);
  const logFieldVisibility = fieldVisibilityOf(logFields, logColumnSettings);
  const wrappedLogColumns = wrapLogColumns(
    visibleColumnsOf(logColumns as any[], logColumnSettings, logFieldOrder) as any,
  );

  const configMissing = status && !status.ready;

  return (
    <div style={{ padding: 8, background: '#f0f2f5', height: '100%', overflowY: 'auto' }}>
      <Card size="small" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <ApiOutlined style={{ fontSize: 21, color: '#1e4a7e' }} />
          <Title level={4} style={{ margin: 0, color: '#1e4a7e' }}>聚水潭授权与同步</Title>
          <Tag color="blue">多租户独立授权</Tag>
          <Tag color="green">第一阶段只读</Tag>
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void loadAll()}
            style={{ marginLeft: 'auto' }}
          >
            刷新
          </Button>
        </div>
        <Paragraph type="secondary" style={{ margin: '8px 0 0' }}>
          每个租户分别授权自己的聚水潭公司。同步数据只展示在“同步数据”页面，不会直接写入现有销售订单、库存或财务账目。
        </Paragraph>
      </Card>

      {loadError && <Alert type="error" showIcon message={loadError} style={{ marginBottom: 12 }} />}
      {configMissing && (
        <Alert
          type="warning"
          showIcon
          message="服务器尚未完成聚水潭环境配置"
          description={`请在服务器环境变量配置 JST_APP_KEY、JST_APP_SECRET 和 32 字节的 JST_TOKEN_ENCRYPTION_KEY 后重启后端。`}
          style={{ marginBottom: 12 }}
        />
      )}
      {status && !status.canManage && (
        <Alert
          type="info"
          showIcon
          message="当前是子账号"
          description="可以查看本租户已同步的数据；新增授权、立即同步、连接测试和解除连接仅租户主账号可操作。"
          style={{ marginBottom: 12 }}
        />
      )}

      <Card size="small" title="授权信息" style={{ marginBottom: 12 }}>
        <Descriptions size="small" column={{ xs: 1, md: 2 }} bordered>
          <Descriptions.Item label="应用凭据">
            {status?.appConfigured ? <Tag color="green">已配置</Tag> : <Tag color="red">未配置</Tag>}
          </Descriptions.Item>
          <Descriptions.Item label="令牌加密密钥">
            {status?.encryptionConfigured ? <Tag color="green">已配置</Tag> : <Tag color="red">未配置</Tag>}
          </Descriptions.Item>
          <Descriptions.Item label="聚水潭回调地址" span={2}>
            <Text copyable={{ text: status?.callbackUrl || '' }}>{status?.callbackUrl || '-'}</Text>
          </Descriptions.Item>
          <Descriptions.Item label="后台同步频率">
            每 {status?.syncIntervalMinutes || 5} 分钟
          </Descriptions.Item>
          <Descriptions.Item label="出库/售后首次回补">
            最近 {status?.initialSyncDays || 7} 天
          </Descriptions.Item>
          <Descriptions.Item label="订单平台历史补漏">
            首次/升级后回补最近 {status?.orderBackfillDays || 90} 天，并自动按 7 天分段
          </Descriptions.Item>
        </Descriptions>
        <Space wrap style={{ marginTop: 12 }}>
          <Button
            type="primary"
            icon={<LinkOutlined />}
            loading={authorizing}
            disabled={!status?.ready || !status?.canManage}
            onClick={handleAuthorize}
          >
            新增/重新授权聚水潭
          </Button>
          {authLink && (
            <Button onClick={() => window.open(authLink, '_blank', 'noopener,noreferrer')}>
              打开聚水潭授权页
            </Button>
          )}
          {awaitingAuthSince > 0 && (
            <Text type="secondary">等待商家完成授权，完成后本页会自动刷新…</Text>
          )}
        </Space>
        {authLink && (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 10 }}
            message="授权链接 15 分钟内有效"
            description="如果新窗口没有自动打开，请点击上方“打开聚水潭授权页”。请使用聚水潭 ERP 主账号登录并确认授权。"
          />
        )}
      </Card>

      <Card
        size="small"
        title={`已授权公司（${connections.length}，展开行可设置分类同步开关）`}
        extra={(
          <Button size="small" icon={<SettingOutlined />} onClick={() => setFieldConfigTarget('connections')}>
            显示字段
          </Button>
        )}
        style={{ marginBottom: 12 }}
      >
        <Table
          bordered
          size="small"
          rowKey="connectionId"
          loading={loading}
          columns={wrappedConnectionColumns as any}
          dataSource={connections}
          expandable={{
            expandedRowRender: row => (
              <div style={{ padding: '4px 8px' }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                  按分类控制后台定时同步与“同步已开启项”的范围；关闭后不会删除已经同步的数据。
                </Text>
                <Space size={[18, 10]} wrap>
                  {RESOURCE_KEYS.map(resourceKey => {
                    const checked = syncSettingsOf(row)[resourceKey];
                    return (
                      <Space key={resourceKey} size={6}>
                        <Switch
                          size="small"
                          checked={checked}
                          loading={busyAction === `${row.connectionId}:switch:${resourceKey}`}
                          disabled={!status?.canManage || row.status !== 'active' || row.tokenExpired}
                          onChange={value => void handleSyncSwitch(row, resourceKey, value)}
                        />
                        <Text>{RESOURCE_LABELS[resourceKey] || resourceKey}</Text>
                      </Space>
                    );
                  })}
                </Space>
              </div>
            ),
          }}
          pagination={{
            pageSize: connectionPageSize,
            showSizeChanger: true,
            pageSizeOptions: CONNECTION_PAGE_SIZE_OPTIONS,
            showTotal: count => `共 ${count} 条`,
            onChange: (_, size) => {
              setConnectionPageSize(size);
              try { localStorage.setItem(CONNECTION_PAGE_SIZE_KEY, String(size)); } catch { /* ignore */ }
            },
          }}
          scroll={{
            x: Math.max(1100, (wrappedConnectionColumns as any[]).reduce((sum, column) => sum + (Number(column.width) || 120), 0)),
            y: connections.length > 0 ? Math.min(240, Math.max(80, connections.length * 40)) : 80,
          }}
          locale={{ emptyText: '还没有聚水潭授权连接，请点击上方“新增/重新授权聚水潭”' }}
        />
      </Card>

      <Card
        size="small"
        title="最近同步日志（最多 100 条）"
        extra={(
          <Button size="small" icon={<SettingOutlined />} onClick={() => setFieldConfigTarget('logs')}>
            显示字段
          </Button>
        )}
      >
        <Table
          bordered
          size="small"
          rowKey="log_id"
          loading={loading}
          columns={wrappedLogColumns as any}
          dataSource={logs}
          pagination={{
            pageSize: logPageSize,
            showSizeChanger: true,
            showQuickJumper: true,
            pageSizeOptions: LOG_PAGE_SIZE_OPTIONS,
            showTotal: count => `共 ${count} 条`,
            onChange: (_, size) => {
              setLogPageSize(size);
              try { localStorage.setItem(LOG_PAGE_SIZE_KEY, String(size)); } catch { /* ignore */ }
            },
          }}
          scroll={{
            x: Math.max(900, (wrappedLogColumns as any[]).reduce((sum, column) => sum + (Number(column.width) || 120), 0)),
            y: 300,
          }}
          locale={{ emptyText: '暂无同步记录' }}
        />
      </Card>

      <FieldConfigModal
        open={fieldConfigTarget === 'connections'}
        fields={connectionFields}
        order={connectionFieldOrder}
        visibility={connectionFieldVisibility}
        title="已授权公司显示字段设置"
        hint="勾选要显示的字段，使用上下箭头或拖动调整顺序；列宽可拖动表头边缘调整"
        onCancel={() => setFieldConfigTarget('')}
        onSave={(order, visibility) => {
          const next = { order, visibility };
          setConnectionColumnSettings(next);
          try { localStorage.setItem(JST_CONNECTION_COLUMN_KEY, JSON.stringify(next)); } catch { /* ignore */ }
          setFieldConfigTarget('');
        }}
      />
      <FieldConfigModal
        open={fieldConfigTarget === 'logs'}
        fields={logFields}
        order={logFieldOrder}
        visibility={logFieldVisibility}
        title="同步日志显示字段设置"
        hint="勾选要显示的字段，使用上下箭头或拖动调整顺序；列宽可拖动表头边缘调整"
        onCancel={() => setFieldConfigTarget('')}
        onSave={(order, visibility) => {
          const next = { order, visibility };
          setLogColumnSettings(next);
          try { localStorage.setItem(JST_LOG_COLUMN_KEY, JSON.stringify(next)); } catch { /* ignore */ }
          setFieldConfigTarget('');
        }}
      />
    </div>
  );
};

export default JstPage;
