import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button, Card, Empty, Input, message, Modal, Popconfirm, Space, Table, Tag, Tooltip, Typography,
} from 'antd';
import {
  DeleteOutlined, EditOutlined, MobileOutlined, PlusOutlined, ReloadOutlined, SearchOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import useDataOwner from '../hooks/useDataOwner';
import useFillTableHeight from '../hooks/useFillTableHeight';
import { PlatformBadge, type PlatformOption } from '../components/PlatformBadge';
import { safeSetItem } from '../utils/storageQuota';
import { readFreshDataset, saveDataset } from '../utils/dataStore';
import { declareShrink, flushDatasetUploadAsync, reloadAfterPull } from '../utils/serverSync';
import { applyIfChanged } from '../utils/useDatasetSyncReload';
import { resolveShopPersonDisplayName } from '../utils/shopScope';
import {
  normalizeShopPhone,
  parseShopPhoneList,
  platformsByShopPhone,
  readShopPhoneList,
  shopPhoneListKey,
  type ShopPhoneRecord,
} from '../utils/shopPhoneList';

const { Text, Title } = Typography;
const { TextArea } = Input;
const PRIMARY = '#1e4a7e';

interface ShopUsageInfo {
  key: string;
  shopName: string;
  platform: string;
  person: string;
  shopPhone: string;
}

const parseShops = (raw: string | null): ShopUsageInfo[] => {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return [];
  }
};

const parsePlatforms = (raw: string | null): PlatformOption[] => {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed)
      ? parsed.filter((item: any) => item && String(item.name || '').trim())
      : [];
  } catch {
    return [];
  }
};

const countPhoneUsage = (shops: ShopUsageInfo[], phone: string): number => {
  const normalized = normalizeShopPhone(phone);
  if (!normalized) return 0;
  return shops.filter(shop => normalizeShopPhone(shop.shopPhone) === normalized).length;
};

/** 店铺管理 → 手机号列表：JSON 数据集，店铺数量与使用明细均从店铺列表实时统计。 */
const ShopPhoneListPage: React.FC = () => {
  const owner = useDataOwner();
  const phoneKey = shopPhoneListKey(owner);
  const shopKey = `shop_info_${owner}`;
  const platformKey = `custom_platforms_${owner}`;
  const { ref: tableRef, scrollY: tableScrollY } = useFillTableHeight<HTMLDivElement>();

  const [records, setRecords] = useState<ShopPhoneRecord[]>([]);
  const [shops, setShops] = useState<ShopUsageInfo[]>([]);
  const [customPlatforms, setCustomPlatforms] = useState<PlatformOption[]>([]);
  const [searchInput, setSearchInput] = useState('');
  const [searchApplied, setSearchApplied] = useState('');

  const [editVisible, setEditVisible] = useState(false);
  const [editingRecord, setEditingRecord] = useState<ShopPhoneRecord | null>(null);
  const [formPhone, setFormPhone] = useState('');
  const [formPhoneOwner, setFormPhoneOwner] = useState('');
  const [formUser, setFormUser] = useState('');
  const [formRemark, setFormRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [usageRecord, setUsageRecord] = useState<ShopPhoneRecord | null>(null);

  const reload = useCallback(() => {
    applyIfChanged(setRecords, readShopPhoneList(owner));
    applyIfChanged(setShops, parseShops(localStorage.getItem(shopKey)));
    applyIfChanged(setCustomPlatforms, parsePlatforms(localStorage.getItem(platformKey)));
    void readFreshDataset(phoneKey).then(raw => {
      if (raw) applyIfChanged(setRecords, parseShopPhoneList(raw));
    }).catch(() => { /* 保留本地缓存 */ });
    void readFreshDataset(shopKey).then(raw => {
      if (raw) applyIfChanged(setShops, parseShops(raw));
    }).catch(() => { /* 保留本地缓存 */ });
    void readFreshDataset(platformKey).then(raw => {
      if (raw) applyIfChanged(setCustomPlatforms, parsePlatforms(raw));
    }).catch(() => { /* 保留本地自定义平台缓存 */ });
  }, [owner, phoneKey, shopKey, platformKey]);

  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (
        !e.key
        || e.key === phoneKey || e.key === shopKey || e.key === platformKey
        || e.key === `${phoneKey}_ts` || e.key === `${shopKey}_ts` || e.key === `${platformKey}_ts`
      ) {
        reload();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    window.addEventListener('sync-data-updated', reload);
    window.addEventListener('focus', reload);
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('sync-data-updated', reload);
      window.removeEventListener('focus', reload);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reload, phoneKey, shopKey, platformKey]);

  const usageByPhone = useMemo(() => {
    const map = new Map<string, ShopUsageInfo[]>();
    shops.forEach(shop => {
      const normalized = normalizeShopPhone(shop.shopPhone);
      if (!normalized) return;
      const list = map.get(normalized) || [];
      list.push(shop);
      map.set(normalized, list);
    });
    return map;
  }, [shops]);

  const filteredRecords = useMemo(() => {
    const q = searchApplied.trim().toLowerCase();
    return records.filter(record => {
      if (!q) return true;
      return [record.phone, record.phoneOwner, record.user, record.remark]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [records, searchApplied]);

  const usageShops = useMemo(() => {
    if (!usageRecord) return [];
    return usageByPhone.get(normalizeShopPhone(usageRecord.phone)) || [];
  }, [usageByPhone, usageRecord]);

  /** 每个手机号在店铺列表中被引用的平台（去重后用于“使用平台”列）。 */
  const platformsByPhone = useMemo(() => platformsByShopPhone(shops), [shops]);

  const savePhoneRecords = async (list: ShopPhoneRecord[]): Promise<boolean> => {
    const json = JSON.stringify(list);
    safeSetItem(phoneKey, json);
    safeSetItem(`${phoneKey}_ts`, String(Date.now()));
    saveDataset(phoneKey, json);
    setRecords(list);
    return flushDatasetUploadAsync(phoneKey, json).catch(() => false);
  };

  const latestRecordsAfterPull = async (): Promise<ShopPhoneRecord[]> => {
    await reloadAfterPull(reload, [phoneKey, shopKey]).catch(() => 0);
    return parseShopPhoneList(localStorage.getItem(phoneKey));
  };

  const openAdd = () => {
    setEditingRecord(null);
    setFormPhone('');
    setFormPhoneOwner('');
    setFormUser('');
    setFormRemark('');
    setEditVisible(true);
  };

  const openEdit = (record: ShopPhoneRecord) => {
    setEditingRecord(record);
    setFormPhone(record.phone);
    setFormPhoneOwner(record.phoneOwner);
    setFormUser(record.user);
    setFormRemark(record.remark);
    setEditVisible(true);
  };

  const editingShopCount = editingRecord
    ? (usageByPhone.get(normalizeShopPhone(editingRecord.phone)) || []).length
    : 0;

  const handleSave = async () => {
    const phone = formPhone.trim();
    const normalized = normalizeShopPhone(phone);
    if (!normalized) {
      message.warning('请输入手机号码');
      return;
    }
    setSaving(true);
    try {
      const latest = await latestRecordsAfterPull();
      const duplicate = latest.find(item =>
        item.key !== editingRecord?.key && normalizeShopPhone(item.phone) === normalized);
      if (duplicate) {
        message.warning(`手机号码“${phone}”已存在于手机号列表`);
        return;
      }

      let next: ShopPhoneRecord[];
      const now = Date.now();
      if (editingRecord) {
        const index = latest.findIndex(item => item.key === editingRecord.key);
        if (index < 0) {
          message.error('该手机号记录已不存在，请刷新列表后重试');
          return;
        }
        const existing = latest[index];
        const latestShopCount = countPhoneUsage(parseShops(localStorage.getItem(shopKey)), existing.phone);
        if (normalizeShopPhone(existing.phone) !== normalized && latestShopCount > 0) {
          message.warning(`该号码正在被 ${latestShopCount} 家店铺使用，不能直接修改号码，请先修改店铺手机号`);
          return;
        }
        next = latest.map(item => item.key === editingRecord.key ? {
          ...item,
          phone,
          phoneOwner: formPhoneOwner.trim(),
          user: formUser.trim(),
          remark: formRemark.trim(),
          updatedAt: now,
        } : item);
      } else {
        next = [{
          key: `shop-phone-${now}-${Math.random().toString(36).slice(2, 6)}`,
          phone,
          phoneOwner: formPhoneOwner.trim(),
          user: formUser.trim(),
          remark: formRemark.trim(),
          createdAt: new Date(now).toLocaleString('zh-CN'),
          updatedAt: now,
        }, ...latest];
      }

      const synced = await savePhoneRecords(next);
      setEditVisible(false);
      setEditingRecord(null);
      message.success(editingRecord ? '手机号已更新' : '手机号已新增');
      if (!synced) message.warning('已保存到本机，服务器同步暂未成功，系统会自动重试');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (record: ShopPhoneRecord) => {
    const latest = await latestRecordsAfterPull();
    const usedCount = countPhoneUsage(parseShops(localStorage.getItem(shopKey)), record.phone);
    if (usedCount > 0) {
      message.warning(`该号码正在被 ${usedCount} 家店铺使用，请先修改这些店铺的手机号后再删除`);
      return;
    }
    if (!latest.some(item => item.key === record.key)) {
      message.info('该手机号记录已不存在');
      reload();
      return;
    }
    declareShrink(phoneKey, [record.key]);
    const synced = await savePhoneRecords(latest.filter(item => item.key !== record.key));
    if (synced) message.success('手机号已删除');
    else message.warning('已从本机删除，服务器同步暂未成功，系统会自动重试');
  };

  const columns: ColumnsType<ShopPhoneRecord> = [
    {
      title: '手机号码', dataIndex: 'phone', key: 'phone', width: 170,
      render: (value: string) => <Text strong copyable>{value || '—'}</Text>,
    },
    {
      title: '手机号权属人', dataIndex: 'phoneOwner', key: 'phoneOwner', width: 150,
      render: (value: string) => value || <Text type="secondary">—</Text>,
    },
    {
      title: '使用人', dataIndex: 'user', key: 'user', width: 140,
      render: (value: string) => value || <Text type="secondary">—</Text>,
    },
    {
      title: '使用平台', key: 'platforms', width: 230,
      render: (_: unknown, record: ShopPhoneRecord) => {
        const platforms = platformsByPhone.get(normalizeShopPhone(record.phone)) || [];
        if (platforms.length === 0) return <Text type="secondary">—</Text>;
        return (
          <Space size={[10, 4]} wrap>
            {platforms.map(name => (
              <PlatformBadge key={name} name={name} extraPlatforms={customPlatforms} />
            ))}
          </Space>
        );
      },
    },
    {
      title: '店铺数量', key: 'shopCount', width: 120, align: 'center',
      render: (_: unknown, record: ShopPhoneRecord) => {
        const count = (usageByPhone.get(normalizeShopPhone(record.phone)) || []).length;
        return (
          <Tooltip title="点击查看使用明细">
            <div
              role="button"
              tabIndex={0}
              style={{ cursor: 'pointer', padding: '8px 0', color: '#1677ff', fontWeight: 700 }}
              onClick={() => setUsageRecord(record)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setUsageRecord(record);
                }
              }}
            >
              {count} 家
            </div>
          </Tooltip>
        );
      },
    },
    {
      title: '备注', dataIndex: 'remark', key: 'remark', width: 260, ellipsis: true,
      render: (value: string) => value || <Text type="secondary">—</Text>,
    },
    {
      title: '操作', key: 'action', width: 150, fixed: 'right', align: 'center',
      render: (_: unknown, record: ShopPhoneRecord) => (
        <Space size="small">
          <Button type="link" size="small" icon={<EditOutlined />} onClick={() => openEdit(record)}>编辑</Button>
          <Popconfirm
            title="确认删除该手机号？"
            description="删除后店铺列表将无法再选择该号码。"
            okText="确认删除"
            cancelText="取消"
            onConfirm={() => handleDelete(record)}
          >
            <Button type="link" size="small" danger icon={<DeleteOutlined />}>删除</Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const usageColumns: ColumnsType<ShopUsageInfo> = [
    { title: '店铺名称', dataIndex: 'shopName', key: 'shopName', ellipsis: true },
    {
      title: '所属平台', dataIndex: 'platform', key: 'platform', width: 150,
      render: (value: string) => value
        ? <PlatformBadge name={value} extraPlatforms={customPlatforms} />
        : <Text type="secondary">—</Text>,
    },
    {
      title: '负责人', dataIndex: 'person', key: 'person', width: 150,
      render: (value: string) => resolveShopPersonDisplayName(owner, value) || <Text type="secondary">—</Text>,
    },
  ];

  const editingPhoneLocked = !!editingRecord && editingShopCount > 0;

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
      <Card style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '14px 18px' }}>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space>
            <MobileOutlined style={{ fontSize: 22, color: PRIMARY }} />
            <Title level={4} style={{ margin: 0, color: PRIMARY }}>手机号列表</Title>
            <Tag color="blue">{records.length} 个号码</Tag>
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            采用 JSON 格式存储，店铺数量根据店铺列表实时统计
          </Text>
        </Space>
      </Card>

      <Card style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '12px 16px' }}>
        <Space wrap>
          <Input
            placeholder="搜索手机号/权属人/使用人/备注"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            onPressEnter={() => setSearchApplied(searchInput)}
            allowClear
            style={{ width: 260 }}
          />
          <Button type="primary" icon={<SearchOutlined />} onClick={() => setSearchApplied(searchInput)}>查询</Button>
          <Button onClick={() => { setSearchInput(''); setSearchApplied(''); }}>重置</Button>
          <Button icon={<ReloadOutlined />} onClick={() => reloadAfterPull(reload, [phoneKey, shopKey])}>刷新</Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openAdd}>新增手机号</Button>
        </Space>
      </Card>

      <Card
        style={{ borderRadius: 8, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        bodyStyle={{ padding: 0, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        <div ref={tableRef} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <Table<ShopPhoneRecord>
            bordered
            rowKey="key"
            columns={columns}
            dataSource={filteredRecords}
            scroll={{ x: 1240, y: tableScrollY }}
            pagination={{ pageSize: 20, showTotal: total => `共 ${total} 条` }}
            locale={{ emptyText: '暂无手机号资料，点击“新增手机号”添加' }}
          />
        </div>
      </Card>

      <Modal
        title={editingRecord ? '编辑手机号' : '新增手机号'}
        open={editVisible}
        onCancel={() => { setEditVisible(false); setEditingRecord(null); }}
        onOk={() => { void handleSave(); }}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        width={480}
        destroyOnClose
      >
        <div style={{ padding: '6px 0' }}>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>手机号码 <Text type="danger">*</Text></Text>
            <Input
              value={formPhone}
              onChange={e => setFormPhone(e.target.value)}
              placeholder="请输入手机号码"
              disabled={editingPhoneLocked}
              onPressEnter={() => { void handleSave(); }}
            />
            {editingPhoneLocked && (
              <Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                该号码已被 {editingShopCount} 家店铺使用，不能直接修改号码；可以先修改店铺手机号，再回来编辑。
              </Text>
            )}
          </div>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>手机号权属人</Text>
            <Input value={formPhoneOwner} onChange={e => setFormPhoneOwner(e.target.value)} placeholder="请输入手机号权属人" />
          </div>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>使用人</Text>
            <Input value={formUser} onChange={e => setFormUser(e.target.value)} placeholder="请输入使用人" />
          </div>
          <div>
            <Text style={{ display: 'block', marginBottom: 6 }}>备注</Text>
            <TextArea value={formRemark} onChange={e => setFormRemark(e.target.value)} placeholder="请输入备注" rows={3} />
          </div>
        </div>
      </Modal>

      <Modal
        title={<span><MobileOutlined style={{ marginRight: 8, color: PRIMARY }} />手机号使用明细</span>}
        open={!!usageRecord}
        onCancel={() => setUsageRecord(null)}
        footer={<Button onClick={() => setUsageRecord(null)}>关闭</Button>}
        width={720}
        destroyOnClose
      >
        {usageRecord && (
          <div>
            <Space wrap style={{ marginBottom: 12 }}>
              <Tag color="blue">手机号码：{usageRecord.phone}</Tag>
              <Tag>使用人：{usageRecord.user || '—'}</Tag>
              <Tag color={usageShops.length > 0 ? 'green' : 'default'}>使用店铺：{usageShops.length} 家</Tag>
            </Space>
            <Table<ShopUsageInfo>
              bordered
              size="small"
              rowKey="key"
              columns={usageColumns}
              dataSource={usageShops}
              pagination={false}
              scroll={{ y: 320 }}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无店铺使用该手机号" /> }}
            />
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ShopPhoneListPage;
