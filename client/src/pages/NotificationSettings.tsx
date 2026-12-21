import React, { useState, useEffect } from 'react';
import { Card, Switch, Typography, Space, Row, Col, message, Tag, Button, Divider } from 'antd';
import { BellOutlined, SettingOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  fetchPrintNotificationSettings,
  getNotificationSettings,
  saveNotificationSettings,
  updatePrintNotificationSettings,
  PrintNotificationSettingItem,
} from '../utils/pushNotification';

const { Text, Title } = Typography;

const PRIMARY = '#1677ff';

interface NotifItem {
  key: string;
  label: string;
  description: string;
  group?: string;
  tag?: string;
  tagColor?: string;
}

const DEFAULT_NOTIFICATION_ITEMS: NotifItem[] = [
  {
    key: 'recharge-apply',
    label: '充值待审批提醒',
    description: '提交、重新申请或更新充值申请后，提醒财务负责人及时审批和支付',
    tag: '财务',
    tagColor: '#722ed1',
  },
  {
    key: 'recharge-result',
    label: '充值结果提醒',
    description: '充值确认支付或被驳回后，提醒申请人处理结果',
    tag: '财务',
    tagColor: '#722ed1',
  },
  {
    key: 'reimbursement-review',
    label: '报销待审核提醒',
    description: '新报销申请、重新提交或进入待审核时，提醒审核负责人',
    tag: '财务',
    tagColor: '#722ed1',
  },
  {
    key: 'reimbursement-pay',
    label: '报销待支付提醒',
    description: '报销审核通过进入待支付后，提醒付款负责人及时处理',
    tag: '财务',
    tagColor: '#722ed1',
  },
  {
    key: 'withdraw-task',
    label: '提现任务通知',
    description: '发起提现任务后，通知店铺负责人及时办理提现，直到提现完成',
    tag: '财务',
    tagColor: '#722ed1',
  },
  {
    key: 'inventory-task',
    label: '盘点任务通知',
    description: '发布月末盘点任务后，通知店铺负责人及时录入对应月份的盘点记录，直到盘点完成',
    tag: '财务',
    tagColor: '#722ed1',
  },
  {
    key: 'pay-request',
    label: '收/付申请待处理提醒',
    description: '收款确认、付款审核、待支付出现新记录时，提醒对应负责人',
    tag: '财务',
    tagColor: '#722ed1',
  },
];

const NotificationSettingsPage: React.FC = () => {
  const username = localStorage.getItem('username') || '';

  const [items, setItems] = useState<NotifItem[]>(DEFAULT_NOTIFICATION_ITEMS);
  const [settings, setSettings] = useState<Record<string, boolean>>(() => getNotificationSettings(username));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchPrintNotificationSettings().then(data => {
      if (!alive) return;
      if (data.items.length > 0) {
        setItems(data.items.map((item: PrintNotificationSettingItem) => ({
          ...item,
          tag: item.group === '财务审批' ? '财务' : item.group,
          tagColor: item.group === '财务审批' ? '#722ed1' : '#1677ff',
        })));
      }
      setSettings(data.settings);
      saveNotificationSettings(data.settings, username);
    }).catch(() => {
      if (alive) message.warning('服务器弹窗设置读取失败，当前显示本机缓存');
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [username]);

  const persist = async (next: Record<string, boolean>, successText: string) => {
    const previous = settings;
    setSettings(next);
    setSaving(true);
    try {
      const saved = await updatePrintNotificationSettings(next);
      const effective = saved.settings || next;
      setSettings(effective);
      saveNotificationSettings(effective, username);
      message.success(successText);
    } catch (error: any) {
      setSettings(previous);
      message.error(error?.message || '弹窗设置保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = (key: string, value: boolean) => {
    const newSettings = { ...settings, [key]: value };
    void persist(newSettings, value ? '已开启' : '已关闭');
  };

  const handleToggleAll = (value: boolean) => {
    const newSettings: Record<string, boolean> = {};
    items.forEach(item => { newSettings[item.key] = value; });
    void persist(newSettings, value ? '已全部开启' : '已全部关闭');
  };

  const handleReset = () => {
    const defaults: Record<string, boolean> = {};
    items.forEach(item => { defaults[item.key] = true; });
    void persist(defaults, '已恢复默认设置');
  };

  const enabledCount = items.filter(item => settings[item.key] !== false).length;

  return (
    <div style={{ padding: 0 }}>
      {/* 页面头部 */}
      <Card style={{ marginBottom: 16, borderRadius: 8 }} bodyStyle={{ padding: '20px 24px' }}>
        <Row justify="space-between" align="middle">
          <Col>
            <Space>
              <BellOutlined style={{ fontSize: 24, color: PRIMARY }} />
              <div>
                <Title level={4} style={{ margin: 0 }}>弹窗设置</Title>
                <Text type="secondary">管理系统各类弹窗通知的开关，关闭后不再弹出对应类型的提醒</Text>
              </div>
            </Space>
          </Col>
          <Col>
            <Space>
                <Tag color="blue">{enabledCount}/{items.length} 项已开启</Tag>
                <Button icon={<ReloadOutlined />} loading={saving} disabled={loading} onClick={handleReset}>恢复默认</Button>
            </Space>
          </Col>
        </Row>
      </Card>

      {/* 全局控制 */}
      <Card size="small" style={{ marginBottom: 16, borderRadius: 8 }} bodyStyle={{ padding: '12px 24px' }}>
        <Row justify="space-between" align="middle">
          <Col>
            <Space>
              <SettingOutlined style={{ color: PRIMARY }} />
              <Text strong>全局控制</Text>
            </Space>
          </Col>
          <Col>
            <Space>
              <Button size="small" disabled={loading || saving} onClick={() => handleToggleAll(true)}>全部开启</Button>
              <Button size="small" disabled={loading || saving} onClick={() => handleToggleAll(false)}>全部关闭</Button>
            </Space>
          </Col>
        </Row>
      </Card>

      {/* 通知列表 */}
      <Card bodyStyle={{ padding: 0 }} style={{ borderRadius: 8 }}>
        {items.map((item, idx) => (
          <div
            key={item.key}
            style={{
              padding: '18px 24px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              borderBottom: idx < items.length - 1 ? '1px solid #f0f0f0' : 'none',
              background: settings[item.key] !== false ? '#fff' : '#fafafa',
              transition: 'background 0.3s',
            }}
          >
            <div style={{ flex: 1 }}>
              <Space>
                <Text strong style={{ fontSize: 15, color: '#1a2b45' }}>{item.label}</Text>
                {item.tag && <Tag style={{ background: item.tagColor, color: '#fff', border: 'none', fontSize: 11 }}>{item.tag}</Tag>}
              </Space>
              <br />
              <Text type="secondary" style={{ fontSize: 13 }}>{item.description}</Text>
            </div>
            <Switch
              checked={settings[item.key] !== false}
              disabled={loading || saving}
              onChange={(val) => handleToggle(item.key, val)}
              checkedChildren="开"
              unCheckedChildren="关"
            />
          </div>
        ))}
      </Card>

      {/* 说明 */}
      <div style={{ marginTop: 12, padding: '0 24px' }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          * 此处与讯能手打印客户端「弹窗设置」共用同一份账号配置。关闭某类提醒后，新产生的该类事项不再弹窗，
          也不会进入打印客户端待处理事项；原有待处理记录不受影响。
        </Text>
      </div>
    </div>
  );
};

export default NotificationSettingsPage;
