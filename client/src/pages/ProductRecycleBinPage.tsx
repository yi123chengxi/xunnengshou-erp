import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Card, Image, Input, message, Modal, Pagination, Popconfirm, Space, Table, Tag, Typography,
} from 'antd';
import { DeleteOutlined, ReloadOutlined, RollbackOutlined, SearchOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import useDataOwner from '../hooks/useDataOwner';
import { upsertBusinessRecords } from '../utils/businessRecordApi';
import { runProductMutation } from '../utils/productMutationGate';
import {
  loadProductRecycleBin,
  permanentlyRemoveRecycleBinRows,
  productIdentity,
  removeRestoredRowsFromRecycleBin,
  stripRecycleMetadata,
} from '../utils/productRecycleBin';
import { sortByProductCodeAsc } from '../utils/productCodeSort';

const { Text, Title } = Typography;

const ProductRecycleBinPage: React.FC = () => {
  const owner = useDataOwner();
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const loadVersionRef = useRef(0);
  const restoringRef = useRef(false);

  const load = useCallback(async () => {
    if (!owner || restoringRef.current) return;
    const version = ++loadVersionRef.current;
    setLoading(true);
    try {
      const next = await loadProductRecycleBin(owner);
      if (version !== loadVersionRef.current) return;
      setRows(next);
      setSelectedRowKeys([]);
    } finally {
      if (version === loadVersionRef.current) setLoading(false);
    }
  }, [owner]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const onSync = () => {
      if (restoringRef.current) return;
      void load();
    };
    window.addEventListener('sync-data-updated', onSync);
    window.addEventListener('focus', onSync);
    document.addEventListener('visibilitychange', onSync);
    return () => {
      window.removeEventListener('sync-data-updated', onSync);
      window.removeEventListener('focus', onSync);
      document.removeEventListener('visibilitychange', onSync);
    };
  }, [load]);

  const filtered = useMemo(() => {
    const q = appliedSearch.trim().toLowerCase();
    const matched = !q ? rows : rows.filter(row => [
      row.productCode, row.styleCode, row.shortName, row.name, row.productType,
      row.supplierName, row.unit,
    ].some(value => String(value || '').toLowerCase().includes(q)));
    return sortByProductCodeAsc(matched);
  }, [rows, appliedSearch]);
  const pagedRows = useMemo(
    () => filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [filtered, currentPage, pageSize],
  );
  useEffect(() => {
    const maxPage = Math.max(1, Math.ceil(filtered.length / pageSize));
    if (currentPage > maxPage) setCurrentPage(maxPage);
  }, [filtered.length, currentPage, pageSize]);

  const restore = useCallback(async (targetRows: any[]) => {
    const targets = targetRows.filter(row => productIdentity(row));
    if (!owner || targets.length === 0 || restoring) return;
    restoringRef.current = true;
    loadVersionRef.current += 1;
    setLoading(false);
    setRestoring(true);
    try {
      const outcome = await runProductMutation(async () => {
        const restored = targets.map(stripRecycleMetadata);
        // revive=true：这条商品在正式记录表里是墓碑行，服务端墓碑守卫只放行显式恢复请求
        const uploaded = await upsertBusinessRecords('products', owner, restored, { revive: true });
        if (!uploaded) return { uploaded: false, cleared: false, keys: [] as string[] };
        const keys = targets.map(productIdentity).filter(Boolean);
        const cleared = await removeRestoredRowsFromRecycleBin(owner, keys);
        return { uploaded: true, cleared, keys };
      });
      const { uploaded, cleared, keys } = outcome;
      if (!uploaded) {
        message.warning('服务器尚未确认恢复，回收站副本继续保留。请检查网络后重试', 8);
        return;
      }
      if (cleared) {
        const restoredKeys = new Set(keys);
        setRows(prev => prev.filter(row => !restoredKeys.has(productIdentity(row))));
        setSelectedRowKeys(prev => prev.filter(key => !restoredKeys.has(String(key))));
        message.success(`已恢复 ${keys.length} 条商品`);
      } else {
        message.warning('商品已恢复到正式列表，但回收站清理尚未确认；请稍后刷新重试', 8);
      }
    } finally {
      restoringRef.current = false;
      setRestoring(false);
    }
  }, [owner, restoring]);

  const permanentDelete = useCallback(async (targetRows: any[]) => {
    const keys = targetRows.map(productIdentity).filter(Boolean);
    if (!owner || keys.length === 0) return;
    const uploaded = await runProductMutation(() => permanentlyRemoveRecycleBinRows(owner, keys));
    if (uploaded) {
      const deletedKeys = new Set(keys);
      setRows(prev => prev.filter(row => !deletedKeys.has(productIdentity(row))));
      setSelectedRowKeys(prev => prev.filter(key => !deletedKeys.has(String(key))));
      message.success(`已永久删除 ${keys.length} 条商品`);
    } else {
      message.warning('服务器尚未确认永久删除，请检查网络后重试', 8);
    }
  }, [owner]);

  const columns: ColumnsType<any> = [
    {
      title: '图片', dataIndex: 'image', width: 72, align: 'center',
      render: (value: string, row: any) => {
        const src = value || row.imageUrl || '';
        return src ? <Image src={src} width={42} height={42} style={{ objectFit: 'cover', borderRadius: 6 }} /> : '—';
      },
    },
    { title: '商品编码', dataIndex: 'productCode', width: 140, render: value => <Text strong>{value || '—'}</Text> },
    { title: '款式编码', dataIndex: 'styleCode', width: 130, render: value => value || '—' },
    { title: '商品简称', dataIndex: 'shortName', width: 140, ellipsis: true, render: value => value || '—' },
    {
      title: '类型', dataIndex: 'productType', width: 90, align: 'center',
      render: value => <Tag color={value === '原材料' ? 'orange' : value === '半成品' ? 'blue' : 'green'}>{value || '商品'}</Tag>,
    },
    { title: '规格', key: 'spec', width: 130, render: (_, row) => [row.color, row.spec].filter(Boolean).join(' / ') || '—' },
    { title: '转入时间', dataIndex: '_recycledAt', width: 170, render: value => String(value || '').replace('T', ' ').slice(0, 19) || '—' },
    { title: '转入人', dataIndex: '_recycledBy', width: 120, render: value => value || '—' },
    { title: '来源页面', dataIndex: '_recycleSource', width: 160, ellipsis: true, render: value => value || '—' },
    {
      title: '操作', key: 'actions', width: 190, fixed: 'right',
      render: (_, row) => (
        <Space size={2}>
          <Button
            type="link"
            size="small"
            icon={<RollbackOutlined />}
            loading={restoring}
            onClick={() => void restore([row])}
          >
            恢复
          </Button>
          <Popconfirm
            title="永久删除这条商品？"
            description="永久删除后无法从回收站恢复，确定继续吗？"
            okText="永久删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => permanentDelete([row])}
          >
            <Button type="link" danger size="small" icon={<DeleteOutlined />}>永久删除</Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const selectedRows = rows.filter(row => selectedRowKeys.includes(productIdentity(row)));

  return (
    <div style={{ padding: 16, background: '#f0f2f5', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <Card
        title={<Title level={4} style={{ margin: 0 }}>商品回收站</Title>}
        extra={<Text type="secondary">只能在这里永久删除；正式商品页面只能转入回收站</Text>}
        style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
        styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } }}
      >
        <Alert
          type="info"
          showIcon
          message="回收站中的商品不会出现在成品、半成品和原材料列表，也不会参与生产、采购和库存计算；转入超过10天后由服务器自动永久清除。"
          style={{ marginBottom: 12 }}
        />
        <Space wrap style={{ marginBottom: 12 }}>
          <Input
            allowClear
            value={search}
            onChange={event => setSearch(event.target.value)}
            onPressEnter={() => { setAppliedSearch(search); setCurrentPage(1); }}
            prefix={<SearchOutlined />}
            placeholder="搜索商品编码、款式编码、名称、类型、供应商"
            style={{ width: 360 }}
          />
          <Button type="primary" icon={<SearchOutlined />} onClick={() => { setAppliedSearch(search); setCurrentPage(1); }}>查询</Button>
          <Button onClick={() => { setSearch(''); setAppliedSearch(''); setCurrentPage(1); }}>重置</Button>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>刷新</Button>
          <Button
            icon={<RollbackOutlined />}
            loading={restoring}
            disabled={selectedRows.length === 0}
            onClick={() => void restore(selectedRows)}
          >
            恢复选中（{selectedRows.length}）
          </Button>
          <Button
            danger
            icon={<DeleteOutlined />}
            disabled={selectedRows.length === 0}
            onClick={() => {
              if (selectedRows.length === 0) return;
              Modal.confirm({
                title: `永久删除选中的 ${selectedRows.length} 条商品？`,
                content: '永久删除后无法恢复，确定继续吗？',
                okText: '永久删除',
                cancelText: '取消',
                okButtonProps: { danger: true },
                onOk: () => permanentDelete(selectedRows),
              });
            }}
          >
            永久删除选中
          </Button>
        </Space>
        <Table
          rowKey={productIdentity}
          loading={loading}
          size="small"
          bordered
          columns={columns}
          dataSource={pagedRows}
          rowSelection={{ selectedRowKeys, onChange: setSelectedRowKeys }}
          pagination={false}
          scroll={{ x: 1400, y: 'calc(100vh - 385px)' }}
          locale={{ emptyText: '回收站为空' }}
        />
        <div style={{
          position: 'sticky', bottom: 0, zIndex: 5, flexShrink: 0,
          display: 'flex', justifyContent: 'flex-end', alignItems: 'center',
          marginTop: 12, padding: '10px 14px', background: '#fff',
          border: '1px solid #e8e8e8', borderRadius: 8,
          boxShadow: '0 -2px 8px rgba(0,0,0,0.06)',
        }}>
          <Pagination
            current={currentPage}
            pageSize={pageSize}
            total={filtered.length}
            showSizeChanger
            showQuickJumper
            pageSizeOptions={['20', '50', '100', '200']}
            showTotal={(total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条回收记录`}
            onChange={(page, size) => {
              if (size !== pageSize) {
                setPageSize(size);
                setCurrentPage(1);
              } else {
                setCurrentPage(page);
              }
            }}
          />
        </div>
      </Card>
    </div>
  );
};

export default ProductRecycleBinPage;
