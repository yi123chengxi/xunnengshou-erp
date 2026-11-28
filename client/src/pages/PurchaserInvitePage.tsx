import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Card, Descriptions, Result, Space, Typography } from 'antd';
import { LinkOutlined, ShopOutlined } from '@ant-design/icons';
import {
  decodeInviteToken, savePendingInvite, resolveUserByCompanyNo, verifyInviteToken,
} from '../utils/cooperationInvite';
import { INVITE_REGISTRY_KEY, findInviteRecord, rememberActiveInviteCode } from '../utils/inviteRegistry';
import { mergeDatasetFromServer } from '../utils/serverSync';

const { Title, Paragraph, Text } = Typography;

/**
 * 供应商邀约合作落地页（采购商打开邀约链接）：
 * - 链接 token 自包含，仅携带公司编号（不携带公司账户）；
 * - 已登录：写入待受理邀约后跳转采购商「供应商列表」页，由列表页弹窗显示邀约公司信息并可同意合作；
 * - 未登录：展示邀约公司信息并引导登录，登录后自动进入供应商列表受理。
 */
const PurchaserInvitePage: React.FC = () => {
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const payload = useMemo(() => decodeInviteToken(token || ''), [token]);
  const supplier = useMemo(() => (payload ? resolveUserByCompanyNo(payload.no) : null), [payload]);
  const logged = !!localStorage.getItem('username');
  // 一次性邀约链接失效态：登记簿中该邀约码已被使用（同意/拒绝）
  const [expired, setExpired] = useState(false);
  // 签名校验失败态：无签/坏签/旧版无签 token 一律无效（P1 加固：杜绝凭公司编号伪造邀约）
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    if (!payload) return;
    let alive = true;
    (async () => {
      const sigOk = await verifyInviteToken(token || '');
      if (!alive) return;
      if (!sigOk) { setInvalid(true); return; }
      const code = (payload as any).code as string | undefined;
      if (code) {
        // 拉取最新登记簿（全局同步键）校验一次性邀约码是否已被消耗
        try { await mergeDatasetFromServer(INVITE_REGISTRY_KEY); } catch { /* ignore */ }
        const rec = findInviteRecord(code);
        if (!alive) return;
        if (rec?.usedAt) { setExpired(true); return; }
      }
      // 记住当前邀约码（会话级）：受理完成事件据此消耗一次性链接
      rememberActiveInviteCode((payload as any).code);
      // 一并透传原始签名 token：受理时随申请回传服务端验签（防伪造 approved 握手）
      savePendingInvite(payload, token || '');
      if (localStorage.getItem('username')) {
        navigate('/purchaser/suppliers/list', { replace: true });
      }
    })();
    return () => { alive = false; };
  }, [payload, navigate, token]);

  if (!payload) {
    return (
      <div style={{ minHeight: '100vh', background: '#f0f2f5', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Result status="warning" title="邀约链接无效" subTitle="链接可能已损坏，请联系供应商重新发送邀约链接" />
      </div>
    );
  }

  if (invalid) {
    return (
      <div style={{ minHeight: '100vh', background: '#f0f2f5', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Result status="error" title="邀约链接校验失败" subTitle="链接签名无效或已被篡改，请联系供应商重新生成邀约链接" />
      </div>
    );
  }

  if (expired) {
    return (
      <div style={{ minHeight: '100vh', background: '#f0f2f5', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Result status="warning" title="邀约链接已失效" subTitle="该邀约链接为一次性链接，已被使用（合作已建立或已拒绝）；如需再次合作请联系供应商重新生成邀约链接" />
      </div>
    );
  }

  // 已登录：跳转供应商列表页受理（弹窗在该页显示）
  if (logged) return null;

  const address = supplier ? [supplier.province, supplier.city, supplier.district, supplier.addressDetail || supplier.businessAddress].filter(Boolean).join('') : '';
  return (
    <div style={{ minHeight: '100vh', background: 'linear-gradient(135deg, #1e4a7e 0%, #2d6bc4 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <Card style={{ width: 560, borderRadius: 12 }} bordered={false}>
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <div style={{ textAlign: 'center' }}>
            <ShopOutlined style={{ fontSize: 40, color: '#1890ff' }} />
            <Title level={4} style={{ marginTop: 12, marginBottom: 4 }}>供应商合作邀约</Title>
            <Paragraph type="secondary" style={{ marginBottom: 0 }}>以下供应商邀请您建立合作关系</Paragraph>
          </div>
          <Descriptions column={1} bordered size="small">
            <Descriptions.Item label="公司名称">{supplier?.companyName || '（未找到对应注册账号）'}</Descriptions.Item>
            <Descriptions.Item label="公司编号">{payload.no}</Descriptions.Item>
            <Descriptions.Item label="联系人">{supplier?.contactPerson || '-'}</Descriptions.Item>
            <Descriptions.Item label="联系电话">{supplier?.phone || '-'}</Descriptions.Item>
            {address && <Descriptions.Item label="公司地址">{address}</Descriptions.Item>}
            {payload.bind === 1 && (
              <Descriptions.Item label="合作负责人">合作建立后绑定供应商负责人「{payload.salesmanName || payload.salesman}」</Descriptions.Item>
            )}
          </Descriptions>
          <Paragraph style={{ marginBottom: 0, color: '#666', fontSize: 13 }}>
            <LinkOutlined style={{ marginRight: 6, color: '#1890ff' }} />
            请先以<Text strong>采购商账号</Text>登录，登录后将自动进入「供应商列表」页面，
            在弹窗中确认邀约公司信息后即可点击「同意合作」立即建立合作关系。
          </Paragraph>
          <Button type="primary" size="large" block onClick={() => navigate('/login')}>
            前往登录
          </Button>
        </Space>
      </Card>
    </div>
  );
};

export default PurchaserInvitePage;
