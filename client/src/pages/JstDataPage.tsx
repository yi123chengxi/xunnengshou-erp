import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Descriptions,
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
  SettingOutlined,
} from '@ant-design/icons';
import {
  jstErrorMessage,
  jstGet,
  type JstConnection,
} from '../utils/jstApi';
import FieldConfigModal from '../components/FieldConfigModal';
import useResizableColumns from '../hooks/useResizableColumns';
import { localizeJstStatus } from '../utils/jstStatus';

const { Text, Paragraph, Title } = Typography;
const { Search } = Input;
const JST_PAGE_SIZE_KEY = 'jstDataTablePageSize';
const JST_PAGE_SIZE_OPTIONS = ['10', '20', '50', '100', '200', '500'];

interface StoredColumnSettings {
  order: string[];
  visibility: Record<string, boolean>;
}

interface OrderSearchFilters {
  soId: string;
  oId: string;
  outerSoId: string;
  shop: string;
  platform: string;
  status: string;
  distributorSource: string;
}

const EMPTY_ORDER_FILTERS: OrderSearchFilters = {
  soId: '',
  oId: '',
  outerSoId: '',
  shop: '',
  platform: '',
  status: '',
  distributorSource: '',
};

const orderFilterValues = (value: OrderSearchFilters): OrderSearchFilters => ({
  soId: value.soId.trim(),
  oId: value.oId.trim(),
  outerSoId: value.outerSoId.trim(),
  shop: value.shop.trim(),
  platform: value.platform.trim(),
  status: value.status.trim(),
  distributorSource: value.distributorSource.trim(),
});

function readJstPageSize(): number {
  try {
    const value = Number(localStorage.getItem(JST_PAGE_SIZE_KEY));
    return JST_PAGE_SIZE_OPTIONS.includes(String(value)) ? value : 50;
  } catch {
    return 50;
  }
}

interface ColumnDef {
  key: string;
  label: string;
  money?: boolean;
  fallbackKeys?: string[];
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
      { key: 'shop_price', label: '店铺售价', money: true, fallbackKeys: ['sale_price_min', 'sale_price_max'] },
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
      { key: 'drp_from', label: '分销商来源' },
      { key: 'order_date', label: '订单时间' },
      { key: 'pay_amount', label: '应付金额', money: true, fallbackKeys: ['amount', 'total_amount'] },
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
      { key: 'pay_amount', label: '金额', money: true, fallbackKeys: ['amount'] },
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
      { key: 'drp_from', label: '分销商来源' },
      { key: 'type', label: '类型' },
      { key: 'status_zh', label: '状态' },
      { key: 'refund', label: '退款金额', money: true, fallbackKeys: ['refund_fee', 'refund_amount', 'seller_real_refund', 'payment'] },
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

const FIELD_LABELS: Record<string, string> = {
  o_id: '内部订单号', so_id: '线上订单号', io_id: '出库单号', as_id: '售后单号',
  refund_id: '退款单号', outer_so_id: '外部订单号', outer_as_id: '外部售后单号',
  outer_pay_id: '外部支付单号', shop_id: '店铺编号', shop_name: '店铺名称',
  shop_site: '所属平台', co_id: '公司编号', wms_co_id: '发货仓编号', real_co_id: '实际公司编号',
  status: '状态编码', status_zh: '状态', shop_status: '平台订单状态', good_status: '货物状态',
  order_status: '订单状态', refund_status: '退款状态', item_status: '商品状态',
  order_date: '下单时间', pay_date: '付款时间', send_date: '发货时间', sign_time: '签收时间',
  created: '创建时间', modified: '修改时间', as_date: '售后时间', io_date: '出库时间',
  confirm_date: '确认时间', plan_delivery_date: '计划发货时间', end_time: '结束时间',
  pay_amount: '应付金额', paid_amount: '已付金额', freight: '运费', free_amount: '优惠金额',
  amount: '订单金额', total_amount: '总金额', refund: '退款金额', refund_fee: '退款金额',
  refund_amount: '退款金额', seller_real_refund: '卖家实退金额', payment: '实付/退款金额',
  urefund: '未退金额', shop_free_amount: '店铺优惠', platform_free_amount: '平台优惠',
  pay_free_amount: '支付优惠', referrer_free_amount: '推荐人优惠', government_free_amount: '政府补贴',
  online_origin_amount: '线上原金额', seller_income_amount: '卖家实收金额',
  invoice_amount: '发票金额', service_charge: '服务费', shop_freight: '店铺运费',
  shop_price: '店铺售价', sale_price_min: '最低售价', sale_price_max: '最高售价',
  discount_rate: '折扣率', currency: '币种', type: '订单类型', order_type: '订单类型',
  logistics_company: '物流公司', l_id: '快递单号', lc_id: '物流公司编码',
  creator_name: '创建人', modifier_name: '修改人', remark: '备注', tag: '标签',
  labels: '订单标签', order_labels: '订单标签', invoice_title: '发票抬头', invoice_type: '发票类型',
  question_type: '异常类型', question_desc: '异常说明', weight: '重量',
  skus: '商品编码汇总', node: '节点', shipment: '发货方式', is_cod: '是否货到付款',
  is_merge: '是否合并', is_split: '是否拆分', merge_so_id: '合并订单号', link_o_id: '关联订单号',
  drp_from: '分销商来源', drp_to: '分销去向', drp_co_id_from: '来源分销商编号', drp_co_id_to: '去向分销商编号',
  outer_drp_co_id: '外部分销商编号', referrer_id: '推荐人ID', referrer_name: '推荐人',
  creator: '创建人账号', warehouse: '仓库', shop_type: '店铺类型', result: '处理结果',
  open_id: '平台OpenID', f_freight: '预估运费', seller_flag: '卖家旗帜', glasses: '扩展字段',
  order_from: '订单来源', raw_so_id: '原始订单号',
  business_staff: '业务员', order_staff_id: '业务员编号', order_staff_name: '业务员姓名',
  wave_id: '波次号', is_print_express: '是否打印快递单', is_print: '是否打印',
  stock_enabled: '是否启用库存', refund_version: '退款版本', intercept_status: '拦截状态',
  logistics_status: '物流状态', drp_submit: '是否提交分销', wh_id: '仓库编号',
  refund_phase: '退款阶段', drp_refund_status: '分销退款状态', platform_promotion: '平台活动',
  intercept_time: '拦截时间', question_reason: '异常原因', shop_logo: '店铺Logo',
  pic_big: '大图', sale_price: '销售单价', sale_amount: '销售金额',
  pays: '支付记录', order_imgs: '订单图片', images: '图片',
  i_id: '款式编码', sku_id: '商品编码', shop_sku_id: '平台商品编码', shop_i_id: '平台款式编码',
  name: '商品名称', short_name: '商品简称', properties_value: '规格属性', qty: '数量',
  price: '单价', base_price: '基础单价', item_pay_amount: '商品实付金额', pic: '图片',
  oi_id: '明细编号', outer_oi_id: '外部明细编号', refund_qty: '退款数量',
  is_gift: '是否赠品', is_presale: '是否预售', sku_type: '商品类型', send_warehouse: '发货仓',
  enabled: '启用状态', shop_qty: '店铺库存', qty_stock: '库存数量',
};

const MONEY_KEYS = new Set([
  'pay_amount', 'paid_amount', 'freight', 'f_freight', 'free_amount', 'amount', 'total_amount',
  'refund', 'refund_fee', 'refund_amount', 'seller_real_refund', 'payment', 'urefund',
  'shop_free_amount', 'platform_free_amount', 'pay_free_amount', 'referrer_free_amount',
  'government_free_amount', 'online_origin_amount', 'seller_income_amount', 'invoice_amount',
  'service_charge', 'shop_freight', 'shop_price', 'sale_price_min', 'sale_price_max',
  'price', 'base_price', 'item_pay_amount', 'seller_income_amount',
]);

const HIDDEN_DETAIL_KEYS = new Set([
  'items', 'pays', 'order_imgs', 'images', '__raw_so_ids__', 'raw_so_id', 'raw_sku_id',
  'ext_datas', 'item_ext_data', 'ts', 'raw_pay_id', 'raw_oi_id',
]);

const DETAIL_EXTRA_KEYS: Record<string, string[]> = {
  order: ['pay_date', 'paid_amount', 'free_amount', 'type', 'shop_site', 'outer_so_id', 'remark', 'invoice_title', 'logistics_company', 'l_id', 'creator_name'],
  outbound: ['io_date', 'freight', 'free_amount', 'logistics_company', 'l_id', 'creator_name', 'remark'],
  refund: ['created', 'as_date', 'type', 'good_status', 'payment', 'seller_real_refund', 'urefund', 'remark', 'result'],
};

function formatYuan(value: any, currency?: any): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? '-');
  const cur = String(currency || '').trim();
  const prefix = cur && !/^(cny|rmb|人民币)$/i.test(cur) ? `${cur} ` : '¥';
  return `${prefix}${n.toFixed(2)}`;
}

function fieldLabel(key: string): string {
  return FIELD_LABELS[key] || key;
}

function detailDisplayValue(key: string, value: any): React.ReactNode {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (key === 'enabled') {
    const text = String(value).toLowerCase();
    if (['true', '1', 'y', 'yes'].includes(text)) return '启用';
    if (['false', '0', 'n', 'no'].includes(text)) return '停用';
  }
  if (MONEY_KEYS.has(key)) return formatYuan(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '-';
    if (value.every(item => typeof item !== 'object')) return value.join('、');
    return `${value.length} 项`;
  }
  if (typeof value === 'object') return `${Object.keys(value).length} 项数据`;
  return String(value);
}

function valueOfColumn(raw: Record<string, any>, column: ColumnDef): any {
  if (column.key === 'status_zh') {
    const localized = localizeJstStatus(raw?.status || raw?.good_status, raw?.status_zh);
    if (localized) return localized;
  }
  for (const key of [column.key, ...(column.fallbackKeys || [])]) {
    const value = raw?.[key];
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return undefined;
}

function formatValue(value: any, column: ColumnDef, raw: Record<string, any>): React.ReactNode {
  if (value === null || value === undefined || value === '') return <Text type="secondary">-</Text>;
  if (Array.isArray(value)) return <Tag>{value.length} 项</Tag>;
  if (typeof value === 'object') {
    return <Text type="secondary">{Object.keys(value).length} 项数据</Text>;
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (column.money) {
    const n = Number(value);
    if (Number.isFinite(n)) {
      return formatYuan(n, raw?.currency || raw?.currency_code);
    }
  }
  if (column.key === 'enabled') {
    const text = String(value).toLowerCase();
    if (['true', '1', 'y', 'yes'].includes(text)) return <Tag color="green">启用</Tag>;
    if (['false', '0', 'n', 'no'].includes(text)) return <Tag>停用</Tag>;
  }
  return String(value);
}

const ITEM_COLUMNS = [
  {
    title: '图片', dataIndex: 'pic', key: 'pic', width: 64, align: 'center' as const,
    render: (value: any) => value ? (
      <img src={String(value)} alt="" referrerPolicy="no-referrer"
        style={{ width: 42, height: 42, objectFit: 'cover', borderRadius: 4, border: '1px solid #eee' }}
        onError={(event) => { (event.currentTarget as HTMLImageElement).style.visibility = 'hidden'; }} />
    ) : '-',
  },
  { title: '款式编码', dataIndex: 'i_id', key: 'i_id', width: 120, ellipsis: true, render: (v: any) => v || '-' },
  { title: '商品编码', dataIndex: 'sku_id', key: 'sku_id', width: 160, ellipsis: true, render: (v: any) => v || '-' },
  { title: '平台商品编码', dataIndex: 'shop_sku_id', key: 'shop_sku_id', width: 140, ellipsis: true, render: (v: any) => v || '-' },
  { title: '商品名称', dataIndex: 'name', key: 'name', width: 280, ellipsis: true, render: (v: any) => v || '-' },
  { title: '规格属性', dataIndex: 'properties_value', key: 'properties_value', width: 140, ellipsis: true, render: (v: any) => v || '-' },
  { title: '数量', dataIndex: 'qty', key: 'qty', width: 72, align: 'right' as const, render: (v: any) => v ?? '-' },
  { title: '单价', dataIndex: 'price', key: 'price', width: 92, align: 'right' as const, render: (v: any, row: any) => { const price = v ?? row?.sale_price ?? row?.base_price; return price === null || price === undefined || price === '' ? '-' : formatYuan(price); } },
  { title: '金额', dataIndex: 'amount', key: 'amount', width: 92, align: 'right' as const, render: (v: any, row: any) => { const amount = v ?? row?.sale_amount; return amount === null || amount === undefined || amount === '' ? '-' : formatYuan(amount); } },
  { title: '折扣率', dataIndex: 'discount_rate', key: 'discount_rate', width: 76, align: 'right' as const, render: (v: any) => v ?? '-' },
  { title: '退款数量', dataIndex: 'refund_qty', key: 'refund_qty', width: 86, align: 'right' as const, render: (v: any) => v ?? '-' },
  { title: '备注', dataIndex: 'remark', key: 'remark', width: 150, ellipsis: true, render: (v: any) => v || '-' },
];

const PAY_COLUMNS = [
  { title: '支付方式', dataIndex: 'payment', key: 'payment', width: 110, render: (v: any) => v || '-' },
  { title: '支付金额', dataIndex: 'amount', key: 'amount', width: 110, align: 'right' as const, render: (v: any) => v === null || v === undefined || v === '' ? '-' : formatYuan(v) },
  { title: '支付时间', dataIndex: 'pay_date', key: 'pay_date', width: 170, render: (v: any) => v || '-' },
  { title: '支付状态', dataIndex: 'status', key: 'status', width: 110, render: (v: any) => v || '-' },
  { title: '交易流水号', dataIndex: 'outer_pay_id', key: 'outer_pay_id', width: 200, ellipsis: true, render: (v: any) => v || '-' },
];

const JstRecordDetail: React.FC<{ selected: JstRecordRow; cfg: DataConfig }> = ({ selected, cfg }) => {
  const raw = selected.raw || {};
  const primaryDefs: ColumnDef[] = [
    ...cfg.preferred.filter(column => column.key !== 'items'),
    ...(DETAIL_EXTRA_KEYS[cfg.resource] || []).map(key => ({ key, label: fieldLabel(key), money: MONEY_KEYS.has(key) })),
  ];
  const seen = new Set<string>();
  const primary = primaryDefs.filter(column => {
    if (seen.has(column.key)) return false;
    seen.add(column.key);
    const value = valueOfColumn(raw, column);
    return value !== undefined && !Array.isArray(value) && (typeof value !== 'object' || value === null);
  });
  const extraEntries = Object.entries(raw).filter(([key, value]) => (
    !seen.has(key)
    && !HIDDEN_DETAIL_KEYS.has(key)
    && value !== null
    && value !== undefined
    && value !== ''
    && !(Array.isArray(value) && value.some(item => item && typeof item === 'object'))
  ));
  const itemRows = Array.isArray(raw.items) ? raw.items.filter((item: any) => item && typeof item === 'object') : [];
  const payRows = Array.isArray(raw.pays) ? raw.pays.filter((pay: any) => pay && typeof pay === 'object') : [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Space wrap>
        <Tag>连接：{selected.connectionId}</Tag>
        {selected.coId && <Tag>公司编号：{selected.coId}</Tag>}
        <Tag>最近同步：{new Date(selected.updatedAt).toLocaleString('zh-CN', { hour12: false })}</Tag>
      </Space>

      <Descriptions
        title={`${cfg.title}基本信息`}
        size="small"
        bordered
        column={2}
        labelStyle={{ width: 150, whiteSpace: 'nowrap', color: '#5a6d85' }}
        contentStyle={{ wordBreak: 'break-all' }}
      >
        {primary.map(column => (
          <Descriptions.Item key={column.key} label={column.label}>
            {detailDisplayValue(column.key, valueOfColumn(raw, column))}
          </Descriptions.Item>
        ))}
      </Descriptions>

      {itemRows.length > 0 && (
        <div>
          <Title level={5} style={{ margin: '4px 0 8px' }}>商品明细（{itemRows.length} 项）</Title>
          <Table
            bordered
            size="small"
            rowKey={(row: any, index?: number) => String(row.oi_id || row.outer_oi_id || index)}
            columns={ITEM_COLUMNS as any}
            dataSource={itemRows}
            pagination={false}
            scroll={{ x: 1250, y: 300 }}
          />
        </div>
      )}

      {payRows.length > 0 && (
        <div>
          <Title level={5} style={{ margin: '4px 0 8px' }}>支付信息（{payRows.length} 笔）</Title>
          <Table
            bordered
            size="small"
            rowKey={(row: any, index?: number) => String(row.pay_id || row.outer_pay_id || index)}
            columns={PAY_COLUMNS as any}
            dataSource={payRows}
            pagination={false}
            scroll={{ x: 760, y: 220 }}
          />
        </div>
      )}

      {extraEntries.length > 0 && (
        <details style={{ border: '1px solid #e8edf3', borderRadius: 6, padding: '8px 12px', background: '#fafcff' }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600, color: '#1e4a7e' }}>
            查看其他返回字段（{extraEntries.length} 项）
          </summary>
          <Descriptions
            size="small"
            bordered
            column={2}
            style={{ marginTop: 10 }}
            labelStyle={{ width: 170, whiteSpace: 'nowrap', color: '#5a6d85' }}
            contentStyle={{ wordBreak: 'break-all' }}
          >
            {extraEntries.map(([key, value]) => (
              <Descriptions.Item key={key} label={fieldLabel(key)}>
                {detailDisplayValue(key, value)}
              </Descriptions.Item>
            ))}
          </Descriptions>
        </details>
      )}
    </div>
  );
};

const JstDataPage: React.FC<{ type: string }> = ({ type }) => {
  const navigate = useNavigate();
  const cfg = DATA_CONFIG[type] || DATA_CONFIG['data-order'];
  const [connections, setConnections] = useState<JstConnection[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [orderFilterInput, setOrderFilterInput] = useState<OrderSearchFilters>({ ...EMPTY_ORDER_FILTERS });
  const [orderFilterApplied, setOrderFilterApplied] = useState<OrderSearchFilters>({ ...EMPTY_ORDER_FILTERS });
  const [queryNonce, setQueryNonce] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(readJstPageSize);
  const [rows, setRows] = useState<JstRecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<JstRecordRow | null>(null);
  const [fieldConfigVisible, setFieldConfigVisible] = useState(false);
  const [columnSettings, setColumnSettings] = useState<StoredColumnSettings | null>(null);
  const columnSettingsKey = `jstDataColumnSettings_${cfg.resource}`;
  const { wrapColumns } = useResizableColumns<any>(`jstDataColWidths_${cfg.resource}`);
  // 表格铺满窗口底部：以卡片真实底边为基准，扣掉表头和分页器，剩余高度全部给表体内部滚动
  const tableCardRef = useRef<HTMLDivElement>(null);
  const [tableBodyHeight, setTableBodyHeight] = useState(() => Math.max(window.innerHeight - 360, 180));
  useEffect(() => {
    const calcTableHeight = () => {
      const card = tableCardRef.current;
      if (!card) return;
      const headerEl = (card.querySelector('.ant-table-header') || card.querySelector('.ant-table-thead')) as HTMLElement | null;
      const bodyEl = card.querySelector('.ant-table-body') as HTMLElement | null;
      const pagEl = card.querySelector('.ant-pagination') as HTMLElement | null;
      const cardRect = card.getBoundingClientRect();
      const bodyTop = headerEl ? headerEl.getBoundingClientRect().bottom
        : (bodyEl ? bodyEl.getBoundingClientRect().top : cardRect.top);
      const pagReserve = pagEl ? pagEl.getBoundingClientRect().height + 8 : 40;
      const cardBased = Math.round(cardRect.bottom - bodyTop - pagReserve);
      const viewportBased = Math.round(window.innerHeight - bodyTop - pagReserve - 12);
      const next = Math.max(cardRect.height >= 300 ? cardBased : Math.max(cardBased, viewportBased), 160);
      setTableBodyHeight(prev => (Math.abs(prev - next) > 1 ? next : prev));
    };
    calcTableHeight();
    const raf = requestAnimationFrame(() => calcTableHeight());
    const t1 = setTimeout(() => calcTableHeight(), 300);
    window.addEventListener('resize', calcTableHeight);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => calcTableHeight());
      ro.observe(document.body);
      if (tableCardRef.current) ro.observe(tableCardRef.current);
    }
    return () => {
      window.removeEventListener('resize', calcTableHeight);
      cancelAnimationFrame(raf);
      clearTimeout(t1);
      if (ro) ro.disconnect();
    };
  }, [pageSize]);
  useEffect(() => {
    const card = tableCardRef.current;
    if (!card) return;
    const bodyEl = card.querySelector('.ant-table-body') as HTMLElement | null;
    if (bodyEl) bodyEl.style.minHeight = `${tableBodyHeight}px`;
  }, [tableBodyHeight, rows.length, loading]);

  useEffect(() => {
    setSearchInput('');
    setAppliedSearch('');
    setOrderFilterInput({ ...EMPTY_ORDER_FILTERS });
    setOrderFilterApplied({ ...EMPTY_ORDER_FILTERS });
    setConnectionId('');
    setPage(1);
    setRows([]);
    setTotal(0);
    setSelected(null);
    setFieldConfigVisible(false);
    try {
      const raw = localStorage.getItem(columnSettingsKey);
      const parsed = raw ? JSON.parse(raw) : null;
      setColumnSettings(
        parsed && Array.isArray(parsed.order) && parsed.visibility && typeof parsed.visibility === 'object'
          ? parsed as StoredColumnSettings
          : null,
      );
    } catch {
      setColumnSettings(null);
    }
  }, [cfg.resource, columnSettingsKey]);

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
        ...(cfg.resource === 'order'
          ? Object.fromEntries(Object.entries(orderFilterApplied).filter(([, value]) => value))
          : { search: appliedSearch || undefined }),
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
  }, [cfg.resource, connectionId, appliedSearch, orderFilterApplied, page, pageSize, queryNonce]);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const submitSearch = (value: string) => {
    setPage(1);
    setAppliedSearch(String(value || '').trim());
    setQueryNonce(nonce => nonce + 1);
  };

  const submitOrderSearch = () => {
    setPage(1);
    setOrderFilterApplied(orderFilterValues(orderFilterInput));
    setQueryNonce(nonce => nonce + 1);
  };

  const resetOrderSearch = () => {
    setOrderFilterInput({ ...EMPTY_ORDER_FILTERS });
    setOrderFilterApplied({ ...EMPTY_ORDER_FILTERS });
    setPage(1);
    setQueryNonce(nonce => nonce + 1);
  };

  const allColumns = useMemo(() => {
    // 已同步返回的字段全部展示：优先列在前，接口实际返回的其他字段自动补列。
    const preferredByKey = new Map(cfg.preferred.map(column => [column.key, column]));
    const preferredOrder = new Map(cfg.preferred.map((column, index) => [column.key, index]));
    const labelOrder = new Map(Object.keys(FIELD_LABELS).map((key, index) => [key, index]));
    const keySet = new Set(cfg.preferred.map(column => column.key));
    rows.forEach(row => {
      Object.keys(row.raw || {}).forEach(key => {
        if (key && !key.startsWith('__')) keySet.add(key);
      });
    });
    const orderedKeys = Array.from(keySet).sort((a, b) => {
      const pa = preferredOrder.get(a);
      const pb = preferredOrder.get(b);
      if (pa !== undefined || pb !== undefined) return (pa ?? 9999) - (pb ?? 9999);
      const la = labelOrder.get(a) ?? 9999;
      const lb = labelOrder.get(b) ?? 9999;
      return la - lb || a.localeCompare(b);
    });
    const base: any[] = orderedKeys.map(key => {
      const column: ColumnDef = preferredByKey.get(key)
        || { key, label: fieldLabel(key), money: MONEY_KEYS.has(key) };
      const wide = ['name', 'shop_name', 'title', 'remark', 'question_desc', 'invoice_title', 'node'].includes(key);
      const width = key === 'items' ? 100
        : (key === 'pays' || key === 'order_imgs') ? 90
          : wide ? 220 : 140;
      return {
        title: column.label,
        key,
        width,
        ellipsis: true,
        render: (_: any, row: JstRecordRow) => formatValue(valueOfColumn(row.raw || {}, column), column, row.raw || {}),
      };
    });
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
  }, [cfg, rows]);

  const configurableFields = useMemo(() => allColumns
    .filter((column: any) => column.key !== 'action')
    .map((column: any) => ({
      key: String(column.key),
      label: typeof column.title === 'string' ? column.title : fieldLabel(String(column.key)),
    })), [allColumns]);

  const fieldOrder = useMemo(() => {
    const known = new Set(configurableFields.map(field => field.key));
    const order = (columnSettings?.order || []).filter(key => known.has(key));
    configurableFields.forEach(field => { if (!order.includes(field.key)) order.push(field.key); });
    return order;
  }, [configurableFields, columnSettings]);

  const fieldVisibility = useMemo(() => {
    const out: Record<string, boolean> = {};
    configurableFields.forEach(field => {
      out[field.key] = columnSettings ? !!columnSettings.visibility[field.key] : true;
    });
    return out;
  }, [configurableFields, columnSettings]);

  const visibleColumns = useMemo(() => {
    const action = allColumns.find((column: any) => column.key === 'action');
    const configurable = allColumns.filter((column: any) => column.key !== 'action');
    if (!columnSettings) return allColumns;
    const byKey = new Map(configurable.map((column: any) => [String(column.key), column]));
    const shown = fieldOrder
      .filter(key => columnSettings.visibility[key] !== false)
      .map(key => byKey.get(key))
      .filter(Boolean);
    return action ? [...shown, action] : shown;
  }, [allColumns, columnSettings, fieldOrder]);

  const columns = useMemo(
    () => wrapColumns(visibleColumns as any),
    [visibleColumns, wrapColumns],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden', padding: 8, background: '#f0f2f5' }}>
      <style>{`
        .jst-table-card { display: flex; flex-direction: column; }
        .jst-table-card > .ant-card-body { flex: 1; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
        .jst-table-card .ant-table-wrapper { flex: 1; min-height: 0; display: flex; flex-direction: column; }
        .jst-table-card .ant-spin-nested-loading,
        .jst-table-card .ant-spin-container { flex: 1; min-height: 0; display: flex; flex-direction: column; }
        .jst-table-card .ant-table { flex: 1; display: flex; flex-direction: column; min-height: 0; }
        .jst-table-card .ant-table-container { flex: 1; display: flex; flex-direction: column; min-height: 0; }
        .jst-table-card .ant-table-header { flex-shrink: 0; }
        .jst-table-card .ant-table-thead > tr > th { position: relative; }
        .jst-table-card .ant-table-body { flex: 1; min-height: 0; overflow: auto !important; }
        .jst-table-card .ant-table-footer,
        .jst-table-card .ant-pagination { flex-shrink: 0; }
        .jst-table-card .ant-table-pagination { margin: 4px 0 !important; padding: 0 8px !important; }
      `}</style>
      <Card size="small" style={{ marginBottom: 8, flexShrink: 0 }}>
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

      <Card
        ref={tableCardRef}
        className="jst-table-card"
        size="small"
        style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}
        bodyStyle={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', overflow: 'hidden', flex: 1, minHeight: 0 }}
      >
        <Space wrap style={{ marginBottom: 10, flexShrink: 0 }}>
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
          {cfg.resource === 'order' ? (
            <>
              <Input allowClear style={{ width: 170 }} value={orderFilterInput.soId}
                placeholder="线上订单号" onChange={e => setOrderFilterInput(prev => ({ ...prev, soId: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Input allowClear style={{ width: 160 }} value={orderFilterInput.oId}
                placeholder="内部订单号" onChange={e => setOrderFilterInput(prev => ({ ...prev, oId: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Input allowClear style={{ width: 170 }} value={orderFilterInput.outerSoId}
                placeholder="外部订单号" onChange={e => setOrderFilterInput(prev => ({ ...prev, outerSoId: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Input allowClear style={{ width: 170 }} value={orderFilterInput.shop}
                placeholder="店铺名称/编号" onChange={e => setOrderFilterInput(prev => ({ ...prev, shop: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Input allowClear style={{ width: 130 }} value={orderFilterInput.platform}
                placeholder="所属平台" onChange={e => setOrderFilterInput(prev => ({ ...prev, platform: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Input allowClear style={{ width: 150 }} value={orderFilterInput.status}
                placeholder="状态/状态编码" onChange={e => setOrderFilterInput(prev => ({ ...prev, status: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Input allowClear style={{ width: 190 }} value={orderFilterInput.distributorSource}
                placeholder="分销商来源（名称/编号）" onChange={e => setOrderFilterInput(prev => ({ ...prev, distributorSource: e.target.value }))}
                onPressEnter={submitOrderSearch} />
              <Button type="primary" onClick={submitOrderSearch}>查询</Button>
              <Button onClick={resetOrderSearch}>重置</Button>
            </>
          ) : (
            <Search
              allowClear
              enterButton="查询"
              style={{ width: 360 }}
              value={searchInput}
              placeholder="搜索单号、名称、状态或店铺编号，按回车查询"
              onChange={event => setSearchInput(event.target.value)}
              onSearch={submitSearch}
            />
          )}
          <Button icon={<SettingOutlined />} onClick={() => setFieldConfigVisible(true)}>
            显示字段
          </Button>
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
          style={{ marginBottom: 10, flexShrink: 0 }}
          message="这是聚水潭同步的独立只读数据"
          description="买家姓名、手机号、收货地址等个人信息在服务端入库前已主动剔除；金额按聚水潭接口返回的元展示并保留两位小数，币种以接口返回为准。点击“查看”可看完整业务字段和商品明细。"
        />
        {cfg.resource === 'order' && (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: -4, marginBottom: 10, flexShrink: 0 }}
            message="聚水潭订单接口覆盖范围说明"
            description="聚水潭官方 orders.single.query 接口不返回淘系和拼多多订单，需另接奇门或通过销售出库查询已出库部分；抖音、1688 等接口支持返回的平台会按订单修改时间回补。"
          />
        )}
        {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 10, flexShrink: 0 }} />}

        <Table
          bordered
          size="small"
          rowKey="key"
          loading={loading}
          columns={columns as any}
          dataSource={rows}
          scroll={{ x: Math.max(1000, (columns as any[]).reduce((sum, column) => sum + (Number(column.width) || 140), 0)), y: tableBodyHeight }}
          onRow={row => ({
            onClick: () => setSelected(row),
            style: { cursor: 'pointer' },
          })}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            pageSizeOptions: JST_PAGE_SIZE_OPTIONS,
            showQuickJumper: true,
            showTotal: count => `共 ${count} 条`,
            onChange: (nextPage, nextSize) => {
              if (nextSize !== pageSize) {
                setPageSize(nextSize);
                setPage(1);
                try { localStorage.setItem(JST_PAGE_SIZE_KEY, String(nextSize)); } catch { /* ignore */ }
              } else {
                setPage(nextPage);
              }
            },
          }}
          locale={{
            emptyText: connections.length === 0
              ? '尚未授权聚水潭，请先到“授权与同步”页面连接'
              : '暂无已同步记录（后台默认每 5 分钟同步，也可在主账号授权页面点击立即同步）',
          }}
        />
      </Card>

      <FieldConfigModal
        open={fieldConfigVisible}
        fields={configurableFields}
        order={fieldOrder}
        visibility={fieldVisibility}
        title={`${cfg.title}显示字段设置`}
        hint="勾选要显示的字段，使用上下箭头或鼠标拖动调整顺序；列宽可直接拖动表头边缘调整"
        onCancel={() => setFieldConfigVisible(false)}
        onSave={(order, visibility) => {
          const next = { order, visibility };
          setColumnSettings(next);
          try { localStorage.setItem(columnSettingsKey, JSON.stringify(next)); } catch { /* ignore */ }
          setFieldConfigVisible(false);
        }}
      />

      <Drawer
        width="min(1120px, 94vw)"
        title={`${cfg.title}详情${selected?.docNo ? ` — ${selected.docNo}` : ''}`}
        open={!!selected}
        onClose={() => setSelected(null)}
      >
        {selected && <JstRecordDetail selected={selected} cfg={cfg} />}
      </Drawer>
    </div>
  );
};

export default JstDataPage;
