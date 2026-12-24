import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Drawer,
  Input,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  CloudSyncOutlined,
  EyeOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import {
  jstErrorMessage,
  jstGet,
  type JstConnection,
} from '../utils/jstApi';

const { Text, Paragraph } = Typography;
const { Search } = Input;

interface ColumnDef {
  key: string;
  label: string;
  money?: boolean;
}

interface DataConfig {
  resource: string;
  title: string;
  description: string;
  preferred: ColumnDef[];
}

const DATA_CONFIG: Record<string, DataConfig> = {
  'data-shop': {
    resource: 'shop',
    title: '店铺',
    description: '聚水潭授权公司下的店铺资料',
    preferred: [
      { key: 'shop_id', label: '店铺编号' },
      { key: 'shop_name', label: '店铺名称' },
      { key: 'nick', label: '平台昵称' },
      { key: 'shop_site', label: '所属平台' },
      { key: 'co_id', label: '公司编号' },
      { key: 'enabled', label: '启用状态' },
    ],
  },
  'data-product': {
    resource: 'product',
    title: '普通商品',
    description: '聚水潭普通商品资料',
    preferred: [
      { key: 'i_id', label: '款式编码' },
      { key: 'sku_id', label: '商品编码' },
      { key: 'name', label: '商品名称' },
      { key: 'short_name', label: '商品简称' },
      { key: 'properties_value', label: '规格属性' },
      { key: 'enabled', label: '启用状态' },
    ],
  },
  'shop-product': {
    resource: 'shop_sku',
    title: '店铺商品',
    description: '聚水潭店铺商品与平台商品编码映射',
    preferred: [
      { key: 'shop_id', label: '店铺编号' },
      { key: 'i_id', label: '款式编码' },
      { key: 'sku_id', label: '商品编码' },
      { key: 'shop_sku_id', label: '平台商品编码' },
      { key: 'name', label: '商品名称' },
      { key: 'shop_price', label: '店铺售价', money: true },
      { key: 'shop_qty', label: '店铺库存' },
      { key: 'enabled', label: '启用状态' },
    ],
  },
  'data-inventory': {
    resource: 'inventory',
    title: '库存',
    description: '聚水潭库存快照（只读）',
    preferred: [
      { key: 'wms_name', label: '仓库' },
      { key: 'i_id', label: '款式编码' },
      { key: 'sku_id', label: '商品编码' },
      { key: 'name', label: '商品名称' },
      { key: 'qty', label: '库存数量' },
      { key: 'lock_qty', label: '锁定数量' },
    ],
  },
  'data-order': {
    resource: 'order',
    title: '电商订单',
    description: '聚水潭电商订单只读暂存；不保存买家姓名、电话和收货地址',
    preferred: [
      { key: 'so_id', label: '线上订单号' },
      { key: 'o_id', label: '内部订单号' },
      { key: 'shop_name', label: '店铺' },
      { key: 'order_date', label: '订单时间' },
      { key: 'pay_amount', label: '应付金额', money: true },
      { key: 'freight', label: '运费', money: true },
      { key: 'status_zh', label: '状态' },
      { key: 'status', label: '状态编码' },
      { key: 'items', label: '商品明细' },
    ],
  },
  'data-outbound': {
    resource: 'outbound',
    title: '销售出库',
    description: '聚水潭销售出库单（只读）',
    preferred: [
      { key: 'io_id', label: '出库单号' },
      { key: 'o_id', label: '内部订单号' },
      { key: 'so_id', label: '线上订单号' },
      { key: 'shop_name', label: '店铺' },
      { key: 'io_date', label: '出库时间' },
      { key: 'logistics_company', label: '物流公司' },
      { key: 'l_id', label: '运单号' },
      { key: 'pay_amount', label: '金额', money: true },
      { key: 'status_zh', label: '状态' },
      { key: 'status', label: '状态编码' },
    ],
  },
  'data-refund': {
    resource: 'refund',
    title: '退款售后',
    description: '聚水潭退款/售后单（只读）',
    preferred: [
      { key: 'as_id', label: '售后单号' },
      { key: 'refund_id', label: '退款单号' },
      { key: 'o_id', label: '内部订单号' },
      { key: 'so_id', label: '线上订单号' },
      { key: 'shop_name', label: '店铺' },
      { key: 'type', label: '类型' },
      { key: 'status_zh', label: '状态' },
      { key: 'refund_fee', label: '退款金额', money: true },
      { key: 'created', label: '申请时间' },
    ],
  },
};

interface JstRecordRow {
  key: string;
  connectionId: string;
  coId: string;
  resource: string;
  shopId: string;
  docNo: string;
  status: string;
  title: string;
  amountCents: number;
  currency: string;
  occurredAt: string;
  modifiedAt: string;
  updatedAt: number;
  raw: Record<string, any>;
}

function formatValue(value: any, column: ColumnDef, raw: Record<string, any>): React.ReactNode {
  if (value === null || value === undefined || value === '') return <Text type="secondary">-</Text>;
  if (Array.isArray(value)) return <Tag>{value.length} 项</Tag>;
  if (typeof value === 'object') {
    return <Text type="secondary">{JSON.stringify(value).slice(0, 80)}</Text>;
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (column.money) {
    const n = Number(value);
    if (Number.isFinite(n)) {
      const currency = String(raw?.currency || raw?.currency_code || '').trim();
      return `${currency ? `${currency} ` : ''}${(n / 100).toFixed(2)}`;
    }
  }
  if ((column.key === 'enabled') && typeof value === 'string') {
    if (['true', '1', 'y', 'yes'].includes(value.toLowerCase())) return <Tag color="green">启用</Tag>;
    if (['false', '0', 'n', 'no'].includes(value.toLowerCase())) return <Tag>停用</Tag>;
  }
  return String(value);
}

const JstDataPage: React.FC<{ type: string }> = ({ type }) => {
  const navigate = useNavigate();
  const cfg = DATA_CONFIG[type] || DATA_CONFIG['data-order'];
  const [connections, setConnections] = useState<JstConnection[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [queryNonce, setQueryNonce] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [rows, setRows] = useState<JstRecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<JstRecordRow | null>(null);

  useEffect(() => {
    setSearchInput('');
    setAppliedSearch('');
    setConnectionId('');
    setPage(1);
    setRows([]);
    setTotal(0);
    setSelected(null);
  }, [cfg.resource]);

  useEffect(() => {
    try { localStorage.removeItem('jst_access_token'); } catch { /* ignore */ }
    jstGet<{ data: JstConnection[] }>('/jst/connections')
      .then(result => setConnections(result.data || []))
      .catch(() => setConnections([]));
  }, []);

  const loadRecords = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await jstGet<{ data: { rows: JstRecordRow[]; total: number } }>('/jst/records', {
        resource: cfg.resource,
        connectionId: connectionId || undefined,
        search: appliedSearch || undefined,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      setRows(result.data?.rows || []);
      setTotal(Number(result.data?.total) || 0);
    } catch (err: any) {
      setError(jstErrorMessage(err, '加载聚水潭同步数据失败'));
    } finally {
      setLoading(false);
    }
  }, [cfg.resource, connectionId, appliedSearch, page, pageSize, queryNonce]);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const submitSearch = (value: string) => {
    setPage(1);
    setAppliedSearch(String(value || '').trim());
    setQueryNonce(nonce => nonce + 1);
  };

  const columns = useMemo(() => {
    const base: any[] = cfg.preferred.map(column => ({
      title: column.label,
      key: column.key,
      width: column.key === 'items' ? 100 : undefined,
      ellipsis: true,
      render: (_: any, row: JstRecordRow) => formatValue(row.raw?.[column.key], column, row.raw || {}),
    }));
    base.push({
      title: '操作',
      key: 'action',
      width: 85,
      fixed: 'right',
      render: (_: any, row: JstRecordRow) => (
        <Button size="small" type="link" icon={<EyeOutlined />} onClick={() => setSelected(row)}>
          查看
        </Button>
      ),
    });
    return base;
  }, [cfg]);

  return (
    <div style={{ padding: 16, background: '#f0f2f5', minHeight: '100%' }}>
      <Card size="small" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <CloudSyncOutlined style={{ fontSize: 20, color: '#1e4a7e' }} />
          <span style={{ fontWeight: 700, fontSize: 16, color: '#1e4a7e' }}>
            聚水潭同步数据 — {cfg.title}
          </span>
          <Tag color="blue">只读暂存</Tag>
        </div>
        <Paragraph type="secondary" style={{ margin: '6px 0 0', fontSize: 12 }}>
          {cfg.description}。此处数据不会自动改动本软件的销售订单、库存或财务账目。
        </Paragraph>
      </Card>

      <Card size="small">
        <Space wrap style={{ marginBottom: 12 }}>
          <Select
            allowClear
            style={{ width: 260 }}
            placeholder="全部聚水潭公司"
            value={connectionId || undefined}
            onChange={value => {
              setConnectionId(value || '');
              setPage(1);
            }}
            options={connections.map(item => ({
              value: item.connectionId,
              label: `${item.companyName || '聚水潭公司'}${item.coId ? `（${item.coId}）` : ''}`,
            }))}
          />
          <Search
            allowClear
            enterButton="查询"
            style={{ width: 360 }}
            value={searchInput}
            placeholder="搜索单号、名称、状态或店铺编号，按回车查询"
            onChange={event => setSearchInput(event.target.value)}
            onSearch={submitSearch}
          />
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadRecords()}>
            刷新
          </Button>
          {connections.length === 0 && !loading && (
            <Button type="link" onClick={() => navigate('/jst/order')}>
              去授权聚水潭
            </Button>
          )}
        </Space>

        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="这是聚水潭同步的独立只读数据"
          description="买家姓名、手机号、收货地址等个人信息在服务端入库前已主动剔除；金额按聚水潭分值除以 100 展示，币种以接口返回为准。点击“查看”可看完整业务字段和商品明细。"
        />
        {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}

        <Table
          size="small"
          rowKey="key"
          loading={loading}
          columns={columns as any}
          dataSource={rows}
          scroll={{ x: Math.max(1000, cfg.preferred.length * 150) }}
          onRow={row => ({
            onClick: () => setSelected(row),
            style: { cursor: 'pointer' },
          })}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            pageSizeOptions: ['20', '50', '100', '200'],
            showTotal: count => `共 ${count} 条`,
            onChange: (nextPage, nextSize) => {
              setPage(nextPage);
              setPageSize(nextSize);
            },
          }}
          locale={{
            emptyText: connections.length === 0
              ? '尚未授权聚水潭，请先到“授权与同步”页面连接'
              : '暂无已同步记录（后台默认每 5 分钟同步，也可在主账号授权页面点击立即同步）',
          }}
        />
      </Card>

      <Drawer
        width={760}
        title={`${cfg.title}详情${selected?.docNo ? ` — ${selected.docNo}` : ''}`}
        open={!!selected}
        onClose={() => setSelected(null)}
      >
        {selected && (
          <>
            <Space wrap style={{ marginBottom: 12 }}>
              <Tag>连接：{selected.connectionId}</Tag>
              {selected.coId && <Tag>公司编号：{selected.coId}</Tag>}
              <Tag>最近同步：{new Date(selected.updatedAt).toLocaleString('zh-CN', { hour12: false })}</Tag>
            </Space>
            <pre style={{
              background: '#0f1e33',
              color: '#d6e4ff',
              borderRadius: 6,
              padding: 12,
              fontSize: 12,
              maxHeight: 'calc(100vh - 180px)',
              overflow: 'auto',
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}>
              {JSON.stringify(selected.raw, null, 2)}
            </pre>
          </>
        )}
      </Drawer>
    </div>
  );
};

export default JstDataPage;
