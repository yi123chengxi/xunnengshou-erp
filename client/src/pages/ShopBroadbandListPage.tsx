import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Card, Descriptions, Empty, Image, Input, InputNumber, message, Modal, Popconfirm,
  Select, Space, Table, Tag, Tooltip, Typography,
} from 'antd';
import {
  DeleteOutlined, DollarOutlined, EditOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, WifiOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import useDataOwner from '../hooks/useDataOwner';
import useFillTableHeight from '../hooks/useFillTableHeight';
import useResizableColumns from '../hooks/useResizableColumns';
import { safeSetItem } from '../utils/storageQuota';
import { readFreshDataset, saveDataset } from '../utils/dataStore';
import { declareShrink, flushDatasetUploadAsync, reloadAfterPull } from '../utils/serverSync';
import { applyIfChanged } from '../utils/useDatasetSyncReload';
import { normalizeBroadbandAccount } from '../utils/broadbandAccount';
import { getSessionUsername } from '../utils/dataOwner';
import { hydrateGenericRecord, mutateGenericRecordsAtomic, peekGenericRecordSnapshot } from '../utils/genericRecordApi';
import { absoluteImageUrl } from '../utils/imageSpace';
import {
  broadbandAccountListKey,
  normalizeBroadbandRent,
  parseBroadbandAccountList,
  readBroadbandAccountList,
  readBroadbandSubaccountOptions,
  type BroadbandAccountRecord,
  type BroadbandSubaccountOption,
} from '../utils/broadbandAccountList';
import {
  buildBroadbandRechargeRequest,
  generatePaymentRequestNo,
  groupBroadbandRechargeDetails,
  isBroadbandAccountDeletable,
  normalizeBroadbandRechargeAmount,
  summarizeBroadbandRecharge,
  type BroadbandRechargeRequest,
} from '../utils/broadbandRecharge';

const { Text, Title } = Typography;
const { TextArea } = Input;
const PRIMARY = '#1e4a7e';

const normalizePaymentRequests = (rows: unknown): BroadbandRechargeRequest[] =>
  Array.isArray(rows)
    ? (rows.filter(row => row && typeof row === 'object' && !Array.isArray(row)) as BroadbandRechargeRequest[])
    : [];

/** 付款申请已经是记录级真表：有未上传本机改动时优先本机，否则优先记录同步层的内存快照。 */
const readCachedPaymentRequests = (storageKey: string): BroadbandRechargeRequest[] => {
  let localRows: BroadbandRechargeRequest[] | null = null;
  let localTs = 0;
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) localRows = normalizePaymentRequests(parsed);
    }
    localTs = Number(localStorage.getItem(`${storageKey}_ts`) || 0) || 0;
  } catch { /* 本地镜像损坏时继续使用记录同步层快照 */ }
  const memory = peekGenericRecordSnapshot(storageKey);
  if (memory) {
    if (localRows && localRows.length > 0 && localTs > Number(memory.updatedAt || 0)) return localRows;
    return normalizePaymentRequests(memory.list);
  }
  return localRows || [];
};

const formatMoney = (value: unknown): string =>
  `¥${(Number(value) || 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const applicantDisplayName = (username: string): string => {
  try {
    const users = JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[];
    const user = Array.isArray(users) ? users.find((item: any) => item?.username === username) : null;
    return user?.displayName || user?.contactPerson || user?.name || username || '—';
  } catch {
    return username || '—';
  }
};

/** 店铺管理 → 宽带账号列表：JSON 数据集，使用人保存子账号 username 以稳定关联店铺负责人。 */
const ShopBroadbandListPage: React.FC = () => {
  const owner = useDataOwner();
  const broadbandKey = broadbandAccountListKey(owner);
  const accountsKey = `accounts_${owner}`;
  const paymentRequestsKey = `payment_requests_${owner}`;
  const { ref: tableRef, scrollY: tableScrollY } = useFillTableHeight<HTMLDivElement>();
  const { wrapColumns } = useResizableColumns<BroadbandAccountRecord>(`colWidths_shopBroadbandList_${owner}`);

  const [records, setRecords] = useState<BroadbandAccountRecord[]>([]);
  const [subaccounts, setSubaccounts] = useState<BroadbandSubaccountOption[]>([]);
  const [searchInput, setSearchInput] = useState('');
  const [searchApplied, setSearchApplied] = useState('');
  const [editVisible, setEditVisible] = useState(false);
  const [editingRecord, setEditingRecord] = useState<BroadbandAccountRecord | null>(null);
  const [formAccount, setFormAccount] = useState('');
  const [formName, setFormName] = useState('');
  const [formUsers, setFormUsers] = useState<string[]>([]);
  const [formMonthlyRent, setFormMonthlyRent] = useState('');
  const [formRemark, setFormRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [paymentRequests, setPaymentRequests] = useState<BroadbandRechargeRequest[]>([]);
  const [rechargeVisible, setRechargeVisible] = useState(false);
  const [rechargeRecordKey, setRechargeRecordKey] = useState('');
  const [rechargeAmount, setRechargeAmount] = useState<number | null>(null);
  const [rechargeRemark, setRechargeRemark] = useState('');
  const [rechargeSaving, setRechargeSaving] = useState(false);
  const [rechargeDetailKey, setRechargeDetailKey] = useState('');
  const reloadSeq = useRef(0);

  const reload = useCallback(() => {
    applyIfChanged(setRecords, readBroadbandAccountList(owner));
    applyIfChanged(setSubaccounts, readBroadbandSubaccountOptions(owner));
    applyIfChanged(setPaymentRequests, readCachedPaymentRequests(paymentRequestsKey));
    const seq = ++reloadSeq.current;
    void readFreshDataset(broadbandKey).then(raw => {
      if (seq === reloadSeq.current && raw) applyIfChanged(setRecords, parseBroadbandAccountList(raw));
    }).catch(() => { /* 保留本地缓存 */ });
    void readFreshDataset(accountsKey).then(() => {
      if (seq === reloadSeq.current) applyIfChanged(setSubaccounts, readBroadbandSubaccountOptions(owner));
    }).catch(() => { /* 保留本地缓存 */ });
  }, [owner, broadbandKey, accountsKey, paymentRequestsKey]);

  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    let active = true;
    void hydrateGenericRecord(paymentRequestsKey, true).then(snapshot => {
      if (active) applyIfChanged(setPaymentRequests, normalizePaymentRequests(snapshot.list));
    }).catch(() => { /* 保留本地缓存，等待后续同步 */ });
    return () => { active = false; };
  }, [paymentRequestsKey]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (!e.key
        || e.key === broadbandKey || e.key === accountsKey || e.key === paymentRequestsKey
        || e.key === `${broadbandKey}_ts` || e.key === `${accountsKey}_ts` || e.key === `${paymentRequestsKey}_ts`
        || e.key === 'registeredUsers') reload();
    };
    const onPaymentRequestsUpdated = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      if (detail.owner && detail.owner !== owner) return;
      if (detail.key && detail.key !== paymentRequestsKey) return;
      reload();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') reload(); };
    window.addEventListener('sync-data-updated', reload);
    window.addEventListener('payment-requests-updated', onPaymentRequestsUpdated);
    window.addEventListener('focus', reload);
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('sync-data-updated', reload);
      window.removeEventListener('payment-requests-updated', onPaymentRequestsUpdated);
      window.removeEventListener('focus', reload);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reload, broadbandKey, accountsKey, paymentRequestsKey, owner]);

  const userOptions = useMemo(
    () => subaccounts.map(item => ({
      value: item.username,
      label: `${item.name}（${item.username}）`,
      name: item.name,
      username: item.username,
    })),
    [subaccounts],
  );
  const userNameByUsername = useMemo(
    () => new Map(subaccounts.map(item => [item.username, item.name])),
    [subaccounts],
  );
  const rechargeDetailsByKey = useMemo(
    () => groupBroadbandRechargeDetails(paymentRequests),
    [paymentRequests],
  );
  const rechargeTarget = useMemo(
    () => records.find(record => record.key === rechargeRecordKey) || null,
    [records, rechargeRecordKey],
  );
  const rechargeDetailRecord = useMemo(
    () => records.find(record => record.key === rechargeDetailKey) || null,
    [records, rechargeDetailKey],
  );
  const rechargeDetails = rechargeDetailsByKey.get(rechargeDetailKey) || [];
  const rechargeSummary = useMemo(
    () => summarizeBroadbandRecharge(rechargeDetails),
    [rechargeDetails],
  );

  const filteredRecords = useMemo(() => {
    const q = searchApplied.trim().toLowerCase();
    return records.filter(record => {
      if (!q) return true;
      const userText = record.users.map(username => `${userNameByUsername.get(username) || ''} ${username}`).join(' ');
      return [record.account, record.name, userText, record.monthlyRent, record.remark]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [records, searchApplied, userNameByUsername]);

  const saveRecords = async (list: BroadbandAccountRecord[]): Promise<boolean> => {
    const json = JSON.stringify(list);
    safeSetItem(broadbandKey, json);
    safeSetItem(`${broadbandKey}_ts`, String(Date.now()));
    saveDataset(broadbandKey, json);
    setRecords(list);
    return flushDatasetUploadAsync(broadbandKey, json).catch(() => false);
  };

  const latestRecordsAfterPull = async (): Promise<BroadbandAccountRecord[]> => {
    await reloadAfterPull(reload, [broadbandKey, accountsKey]).catch(() => 0);
    return readBroadbandAccountList(owner);
  };

  const openAdd = () => {
    setEditingRecord(null);
    setFormAccount('');
    setFormName('');
    setFormUsers([]);
    setFormMonthlyRent('');
    setFormRemark('');
    setEditVisible(true);
  };

  const openEdit = (record: BroadbandAccountRecord) => {
    setEditingRecord(record);
    setFormAccount(record.account);
    setFormName(record.name);
    setFormUsers(record.users);
    setFormMonthlyRent(record.monthlyRent);
    setFormRemark(record.remark);
    setEditVisible(true);
  };

  const openRecharge = (record: BroadbandAccountRecord) => {
    setRechargeRecordKey(record.key);
    setRechargeAmount(null);
    setRechargeRemark('');
    setRechargeVisible(true);
  };

  const handleRechargeSave = async () => {
    if (!rechargeTarget) {
      message.error('宽带账号已不存在，请刷新后重试');
      return;
    }
    const amount = normalizeBroadbandRechargeAmount(rechargeAmount);
    if (!(amount > 0)) {
      message.warning('请输入大于 0 的充值金额');
      return;
    }
    setRechargeSaving(true);
    try {
      const applicant = getSessionUsername() || localStorage.getItem('username') || '';
      const now = new Date();
      const nowIso = now.toISOString();
      const applyDate = dayjs(now).format('YYYY-MM-DD');
      const key = `payreq-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`;
      const result = await mutateGenericRecordsAtomic<BroadbandRechargeRequest>(
        paymentRequestsKey,
        rows => {
          const request = buildBroadbandRechargeRequest({
            broadband: rechargeTarget,
            amount,
            remark: rechargeRemark,
            key,
            requestNo: generatePaymentRequestNo(rows as Array<{ requestNo?: unknown }>, now),
            applicant,
            applicantName: applicantDisplayName(applicant),
            applyDate,
            nowIso,
          });
          return { rows: [request, ...rows], result: request, changed: true };
        },
      );
      if (!result.ok || !result.result) {
        message.error(result.reason || '充值申请提交失败，请检查网络后重试');
        return;
      }
      const created = result.result;
      setPaymentRequests(current => [created, ...current.filter(item => item.key !== created.key)]);
      setRechargeVisible(false);
      setRechargeRecordKey('');
      setRechargeAmount(null);
      setRechargeRemark('');
      try {
        window.dispatchEvent(new CustomEvent('payment-requests-updated', {
          detail: { owner, key: paymentRequestsKey },
        }));
      } catch { /* 页面状态已更新 */ }
      message.success('充值申请已提交，请到“收/付申请 → 付款审核”处理');
    } catch (error: any) {
      message.error(error?.message || '充值申请提交失败，请检查网络后重试');
    } finally {
      setRechargeSaving(false);
    }
  };

  const handleSave = async () => {
    const account = formAccount.trim();
    const name = formName.trim();
    if (!account) { message.warning('请输入宽带账号'); return; }
    if (!normalizeBroadbandAccount(account)) { message.warning('宽带账号格式不正确'); return; }
    setSaving(true);
    try {
      const latest = await latestRecordsAfterPull();
      const normalized = normalizeBroadbandAccount(account);
      const duplicate = latest.find(item =>
        item.key !== editingRecord?.key && normalizeBroadbandAccount(item.account) === normalized);
      if (duplicate) {
        message.warning(`宽带账号“${account}”已存在`);
        return;
      }
      const rent = normalizeBroadbandRent(formMonthlyRent);
      if (formMonthlyRent.trim() !== '' && rent === '') {
        message.warning('月租费请输入不小于 0 的数字');
        return;
      }
      const now = Date.now();
      let next: BroadbandAccountRecord[];
      if (editingRecord) {
        if (!latest.some(item => item.key === editingRecord.key)) {
          message.error('该宽带记录已不存在，请刷新后重试');
          return;
        }
        next = latest.map(item => item.key === editingRecord.key ? {
          ...item,
          account,
          name,
          users: Array.from(new Set(formUsers.filter(Boolean))),
          monthlyRent: rent,
          remark: formRemark.trim(),
          updatedAt: now,
        } : item);
      } else {
        next = [{
          key: `broadband-${now}-${Math.random().toString(36).slice(2, 6)}`,
          account,
          name,
          users: Array.from(new Set(formUsers.filter(Boolean))),
          monthlyRent: rent,
          remark: formRemark.trim(),
          createdAt: new Date(now).toLocaleString('zh-CN'),
          updatedAt: now,
        }, ...latest];
      }
      const synced = await saveRecords(next);
      setEditVisible(false);
      setEditingRecord(null);
      message.success(editingRecord ? '宽带账号已更新' : '宽带账号已新增');
      if (!synced) message.warning('已保存到本机，服务器同步暂未成功，系统会自动重试');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (record: BroadbandAccountRecord) => {
    const latest = await latestRecordsAfterPull();
    const latestRecord = latest.find(item => item.key === record.key);
    if (!latestRecord) {
      message.info('该宽带记录已不存在');
      reload();
      return;
    }
    if (!isBroadbandAccountDeletable(latestRecord)) {
      setRecords(latest);
      message.warning('该宽带账号还有使用人，请先编辑并清空使用人后再删除');
      return;
    }
    declareShrink(broadbandKey, [record.key]);
    const synced = await saveRecords(latest.filter(item => item.key !== record.key));
    if (synced) message.success('宽带账号已删除');
    else message.warning('已从本机删除，服务器同步暂未成功，系统会自动重试');
  };

  const columns: ColumnsType<BroadbandAccountRecord> = [
    {
      title: '宽带账号', dataIndex: 'account', key: 'account', width: 190,
      render: (value: string) => <Text strong copyable>{value || '—'}</Text>,
    },
    {
      title: '宽带户名', dataIndex: 'name', key: 'name', width: 170,
      render: (value: string) => value || <Text type="secondary">—</Text>,
    },
    {
      title: '使用人', dataIndex: 'users', key: 'users', width: 260,
      render: (users: string[]) => users?.length ? (
        <Space size={[6, 4]} wrap>
          {users.map(username => {
            const name = userNameByUsername.get(username) || username;
            return (
              <Tooltip key={username} title={`账号：${username}`}>
                <Tag color="blue" style={{ margin: 0 }}>{name}</Tag>
              </Tooltip>
            );
          })}
        </Space>
      ) : <Text type="secondary">—</Text>,
    },
    {
      title: '月租费', dataIndex: 'monthlyRent', key: 'monthlyRent', width: 120, align: 'right',
      render: (value: string) => {
        if (value === '' || !Number.isFinite(Number(value))) return <Text type="secondary">—</Text>;
        return <Text>¥{Number(value).toFixed(2)}</Text>;
      },
    },
    {
      title: '充值明细', key: 'rechargeDetails', width: 180, align: 'center',
      render: (_: unknown, record) => {
        const summary = summarizeBroadbandRecharge(rechargeDetailsByKey.get(record.key) || []);
        return (
          <Tooltip title="查看支付成功的每笔充值记录">
            <Button
              type="link"
              size="small"
              style={{ paddingInline: 0, color: summary.count ? '#389e0d' : undefined }}
              onClick={() => setRechargeDetailKey(record.key)}
            >
              {summary.count ? `${summary.count} 笔 · ${formatMoney(summary.amount)}` : '暂无充值'}
            </Button>
          </Tooltip>
        );
      },
    },
    {
      title: '备注', dataIndex: 'remark', key: 'remark', width: 280, ellipsis: true,
      render: (value: string) => value || <Text type="secondary">—</Text>,
    },
    {
      title: '操作', key: 'action', width: 250, fixed: 'right', align: 'center',
      render: (_: unknown, record) => {
        const deletable = isBroadbandAccountDeletable(record);
        return (
          <Space size={0}>
            <Button type="link" size="small" icon={<DollarOutlined />} onClick={() => openRecharge(record)}>申请充值</Button>
            <Button type="link" size="small" icon={<EditOutlined />} onClick={() => openEdit(record)}>编辑</Button>
            {deletable ? (
              <Popconfirm
                title="确认删除该宽带账号？"
                description="删除后店铺列表将不再按负责人显示该宽带。"
                okText="确认删除"
                cancelText="取消"
                onConfirm={() => handleDelete(record)}
              >
                <Button type="link" size="small" danger icon={<DeleteOutlined />}>删除</Button>
              </Popconfirm>
            ) : (
              <Tooltip title="该宽带账号已有使用人，清空使用人后才能删除">
                <span>
                  <Button type="link" size="small" danger disabled icon={<DeleteOutlined />}>删除</Button>
                </span>
              </Tooltip>
            )}
          </Space>
        );
      },
    },
  ];

  const rechargeDetailColumns: ColumnsType<BroadbandRechargeRequest> = [
    { title: '序号', key: 'idx', width: 55, align: 'center', render: (_v, _r, index) => index + 1 },
    {
      title: '支付时间', key: 'paidAt', width: 170, align: 'center',
      render: (_v, record) => record.paidAt
        || (record.updatedAt ? dayjs(record.updatedAt).format('YYYY-MM-DD HH:mm:ss') : '—'),
    },
    {
      title: '申请编号', dataIndex: 'requestNo', key: 'requestNo', width: 140, align: 'center',
      render: (value: string) => <span style={{ fontFamily: 'monospace' }}>{value || '—'}</span>,
    },
    {
      title: '充值金额', dataIndex: 'amount', key: 'amount', width: 120, align: 'right',
      render: (value: number) => <Text strong style={{ color: '#389e0d' }}>{formatMoney(value)}</Text>,
    },
    {
      title: '付款账户', dataIndex: 'payAccount', key: 'payAccount', width: 150, ellipsis: true,
      render: (value: string) => value || '—',
    },
    {
      title: '支付人', dataIndex: 'payer', key: 'payer', width: 100, align: 'center',
      render: (value: string) => value || '—',
    },
    {
      title: '审核人', dataIndex: 'reviewer', key: 'reviewer', width: 100, align: 'center',
      render: (value: string) => value || '—',
    },
    {
      title: '充值备注', key: 'remark', width: 240, ellipsis: true,
      render: (_v, record) => record.broadbandRemark || record.description || '—',
    },
    {
      title: '支付截图', dataIndex: 'payScreenshot', key: 'payScreenshot', width: 100, align: 'center',
      render: (value: string) => value
        ? <Image src={absoluteImageUrl(value)} width={44} height={44} style={{ objectFit: 'cover', borderRadius: 4 }} preview={{ mask: '查看' }} />
        : <Text type="secondary">—</Text>,
    },
  ];

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
      <Card style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '14px 18px' }}>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space>
            <WifiOutlined style={{ fontSize: 22, color: PRIMARY }} />
            <Title level={4} style={{ margin: 0, color: PRIMARY }}>宽带账号列表</Title>
            <Tag color="blue">{records.length} 个账号</Tag>
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            使用人按子账号关联，店铺列表根据负责人自动显示对应宽带
          </Text>
        </Space>
      </Card>

      <Card style={{ marginBottom: 12, borderRadius: 8, flexShrink: 0 }} bodyStyle={{ padding: '12px 16px' }}>
        <Space wrap>
          <Input
            placeholder="搜索宽带账号/户名/使用人/备注"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            onPressEnter={() => setSearchApplied(searchInput)}
            allowClear
            style={{ width: 280 }}
          />
          <Button type="primary" icon={<SearchOutlined />} onClick={() => setSearchApplied(searchInput)}>查询</Button>
          <Button onClick={() => { setSearchInput(''); setSearchApplied(''); }}>重置</Button>
          <Button icon={<ReloadOutlined />} onClick={() => reloadAfterPull(reload, [broadbandKey, accountsKey, paymentRequestsKey])}>刷新</Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openAdd}>新增宽带账号</Button>
        </Space>
      </Card>

      <Card
        style={{ borderRadius: 8, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        bodyStyle={{ padding: 0, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        <div ref={tableRef} style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <Table<BroadbandAccountRecord>
            bordered
            rowKey="key"
            columns={wrapColumns(columns)}
            dataSource={filteredRecords}
            scroll={{ x: 1430, y: tableScrollY }}
            pagination={{ pageSize: 20, showTotal: total => `共 ${total} 条` }}
            locale={{ emptyText: '暂无宽带账号资料，点击“新增宽带账号”添加' }}
          />
        </div>
      </Card>

      <Modal
        title={editingRecord ? '编辑宽带账号' : '新增宽带账号'}
        open={editVisible}
        onCancel={() => { setEditVisible(false); setEditingRecord(null); }}
        onOk={() => { void handleSave(); }}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        width={560}
        destroyOnClose
      >
        <div style={{ padding: '6px 0' }}>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>宽带账号 <Text type="danger">*</Text></Text>
            <Input value={formAccount} onChange={e => setFormAccount(e.target.value)} placeholder="请输入宽带账号" />
          </div>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>宽带户名</Text>
            <Input value={formName} onChange={e => setFormName(e.target.value)} placeholder="请输入宽带户名" />
          </div>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>使用人</Text>
            <Select
              mode="multiple"
              value={formUsers}
              onChange={value => setFormUsers(Array.from(new Set(value)))}
              placeholder="点击选择子账号，可多选"
              allowClear
              showSearch
              optionFilterProp="label"
              options={userOptions}
              style={{ width: '100%' }}
              notFoundContent={<Text type="secondary">暂无可用子账号</Text>}
              maxTagTextLength={24}
            />
            <Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
              下拉列表显示“姓名（登录账号）”；店铺负责人命中后自动展示该宽带账号和户名。
            </Text>
          </div>
          <div style={{ marginBottom: 14 }}>
            <Text style={{ display: 'block', marginBottom: 6 }}>月租费</Text>
            <InputNumber
              value={formMonthlyRent === '' ? null : Number(formMonthlyRent)}
              onChange={value => setFormMonthlyRent(value === null || value === undefined ? '' : String(value))}
              min={0}
              precision={2}
              prefix="¥"
              placeholder="请输入月租费"
              style={{ width: '100%' }}
            />
          </div>
          <div>
            <Text style={{ display: 'block', marginBottom: 6 }}>备注</Text>
            <TextArea value={formRemark} onChange={e => setFormRemark(e.target.value)} placeholder="请输入备注" rows={3} />
          </div>
        </div>
      </Modal>

      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />申请宽带充值</span>}
        open={rechargeVisible && !!rechargeTarget}
        onCancel={() => { if (!rechargeSaving) { setRechargeVisible(false); setRechargeRecordKey(''); } }}
        onOk={() => { void handleRechargeSave(); }}
        okText="提交充值申请"
        cancelText="取消"
        confirmLoading={rechargeSaving}
        cancelButtonProps={{ disabled: rechargeSaving }}
        maskClosable={!rechargeSaving}
        width={560}
        destroyOnClose
      >
        {rechargeTarget && (
          <>
            <Descriptions bordered column={2} size="small" style={{ marginBottom: 14 }}>
              <Descriptions.Item label="宽带账号">{rechargeTarget.account || '—'}</Descriptions.Item>
              <Descriptions.Item label="宽带户名">{rechargeTarget.name || '—'}</Descriptions.Item>
              <Descriptions.Item label="使用人" span={2}>
                {rechargeTarget.users.length
                  ? rechargeTarget.users.map(username => userNameByUsername.get(username) || username).join('、')
                  : '—'}
              </Descriptions.Item>
            </Descriptions>
            <div style={{ marginBottom: 14 }}>
              <Text style={{ display: 'block', marginBottom: 6 }}>充值金额 <Text type="danger">*</Text></Text>
              <InputNumber
                autoFocus
                value={rechargeAmount}
                onChange={value => setRechargeAmount(value === null || value === undefined ? null : Number(value))}
                min={0.01}
                precision={2}
                prefix="¥"
                placeholder="请输入本次充值金额"
                style={{ width: '100%' }}
              />
            </div>
            <div style={{ marginBottom: 14 }}>
              <Text style={{ display: 'block', marginBottom: 6 }}>充值备注</Text>
              <TextArea
                value={rechargeRemark}
                onChange={event => setRechargeRemark(event.target.value)}
                placeholder="选填，例如：十一月宽带续费"
                rows={3}
                maxLength={200}
                showCount
              />
            </div>
            <Alert
              type="info"
              showIcon
              message="提交后进入财务管理 → 收/付申请 → 付款审核"
              description="经财务审核并由出纳选择付款账户支付后，系统自动写入银行明细、简易账薄或会计分录；只有支付成功的记录才会显示在此宽带账号的充值明细中。"
            />
          </>
        )}
      </Modal>

      <Modal
        title={<span style={{ color: PRIMARY }}><DollarOutlined style={{ marginRight: 8 }} />充值明细{rechargeDetailRecord ? ` — ${rechargeDetailRecord.account}` : ''}</span>}
        open={!!rechargeDetailRecord}
        onCancel={() => setRechargeDetailKey('')}
        footer={<Button onClick={() => setRechargeDetailKey('')}>关闭</Button>}
        width={1120}
        destroyOnClose
      >
        {rechargeDetailRecord ? (
          <>
            <Alert
              type={rechargeDetails.length ? 'success' : 'info'}
              showIcon
              style={{ marginBottom: 12 }}
              message={rechargeDetails.length
                ? `共 ${rechargeSummary.count} 笔已支付充值，累计 ${formatMoney(rechargeSummary.amount)}`
                : '该宽带账号暂无支付成功的充值记录'}
              description="充值明细直接读取收/付申请中的真实支付记录；申请撤销或支付撤销后会自动同步移除。"
            />
            <Table<BroadbandRechargeRequest>
              bordered
              rowKey="key"
              size="small"
              columns={rechargeDetailColumns}
              dataSource={rechargeDetails}
              pagination={false}
              scroll={{ x: 1170, y: 430 }}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无充值明细" /> }}
            />
          </>
        ) : null}
      </Modal>
    </div>
  );
};

export default ShopBroadbandListPage;
