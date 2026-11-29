import React, { useEffect, useState } from 'react';
import { Card, Table, Button, Image, Space, Modal, Input, message, Tag, Tooltip, Typography } from 'antd';
import { ReloadOutlined, CheckCircleOutlined, FormOutlined, PlusOutlined } from '@ant-design/icons';
import ImageSlot from '../../components/ImageSlot';
import useResizableColumns from '../../hooks/useResizableColumns';
import { getDevIdentity } from '../../utils/devStore';
import { saveDataset } from '../../utils/dataStore';
import { pullDatasetsForPath, flushDatasetUploadAsync } from '../../utils/serverSync';
import { FEEDBACK_KEY_PREFIX, FeedbackEntry, FeedbackHandleInfo, loadFeedbackRecords } from '../../components/FeedbackPanel';
import { addUserNotice } from '../../utils/userNotice';

const { Text } = Typography;

interface FeedbackRow extends FeedbackEntry {
  handled?: FeedbackHandleInfo;
}

/**
 * 开发者后台 · 意见反馈：汇总所有租户在首页「意见反馈」面板提交的内容与截图；
 * 开发者可点「已处理」填写处理说明/截图，提交后列表显示处理完成状态、处理人与时间。
 * 表格带列边线，列宽可拖拽表头右边缘自由调整（按开发者账号持久化）。
 */
const DevFeedbackPage: React.FC = () => {
  const [rows, setRows] = useState<FeedbackRow[]>([]);
  const identity = getDevIdentity();
  const { wrapColumns } = useResizableColumns<FeedbackRow>(`colWidths_devFeedback_${identity.user}`);

  // 已处理弹窗
  const [handleVisible, setHandleVisible] = useState(false);
  const [handleTarget, setHandleTarget] = useState<FeedbackRow | null>(null);
  const [handleNote, setHandleNote] = useState('');
  const [handleImages, setHandleImages] = useState<string[]>(['']);

  const load = () => {
    // 历史条目的 company 是在提交端读 localStorage.companyName 得到的（该键从未写入，恒为空）：
    // 显示时按反馈账号反查 registeredUsers.companyName 补全，避免公司名称列显示「-」
    let users: any[] = [];
    try { users = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { users = []; }
    const usersArr = Array.isArray(users) ? users : [];
    // 子账号反馈沿 parentAccount 链向上找主账号的公司名称
    const companyOf = (username: string): string => {
      const seen = new Set<string>();
      let cur = usersArr.find((x: any) => x.username === username);
      while (cur && !seen.has(cur.username)) {
        seen.add(cur.username);
        const c = String(cur.companyName || '').trim();
        if (c) return c;
        cur = cur.parentAccount ? usersArr.find((x: any) => x.username === cur.parentAccount) : undefined;
      }
      return '';
    };
    const list: FeedbackRow[] = loadFeedbackRecords().map(r => {
      const stored = String(r.company || '').trim();
      return { ...r, company: stored || companyOf(r.username) };
    });
    setRows(list);
  };

  useEffect(() => {
    load();
    // 打开页面即从服务端拉取最新反馈（dev-login 已签发令牌，dev_ 共享键登录即可读），
    // 避免页面先于拉取渲染时只显示本机旧副本；落地后 sync-data-updated 会触发重载
    void pullDatasetsForPath(window.location.pathname).catch(() => { /* 离线时静默降级为本机副本 */ });
    const onStorage = (e: StorageEvent) => { if (e.key && e.key.startsWith(FEEDBACK_KEY_PREFIX)) load(); };
    // 同步轮询落地新反馈后自动刷新列表（此前只监听跨标签 storage，同标签拉取落地不会触发）
    const onSync = () => load();
    window.addEventListener('storage', onStorage);
    window.addEventListener('sync-data-updated', onSync);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('sync-data-updated', onSync);
    };
  }, []);

  // 刷新按钮：准确优先——先等服务器拉取完成再重载（最多 4 秒，弱网回退本机副本）
  const handleRefresh = () => {
    const hide = message.loading('正在同步最新反馈…', 0);
    void (async () => {
      try { await Promise.race([pullDatasetsForPath(window.location.pathname), new Promise<void>(resolve => setTimeout(resolve, 4000))]); } catch { /* ignore */ }
      load();
      hide();
    })();
  };

  const openHandle = (r: FeedbackRow) => {
    setHandleTarget(r);
    setHandleNote(r.handled?.note || '');
    setHandleImages(r.handled?.images?.length ? [...r.handled.images] : ['']);
    setHandleVisible(true);
  };

  const submitHandle = () => {
    if (!handleTarget) return;
    const note = handleNote.trim();
    if (!note) { message.warning('请填写处理说明'); return; }
    const info: FeedbackHandleInfo = {
      by: identity.name || identity.user || '开发者',
      at: new Date().toLocaleString('zh-CN'),
      note,
      images: handleImages.map(s => (s || '').trim()).filter(Boolean),
    };
    try {
      const raw = JSON.parse(localStorage.getItem(handleTarget.key) || '{}');
      const next = { ...raw, handled: info };
      const json = JSON.stringify(next);
      localStorage.setItem(handleTarget.key, json);
      saveDataset(handleTarget.key, json);
      // 处理结果立即上传（不再只靠 800ms 防抖钩子），提交端尽快看到处理回复
      void flushDatasetUploadAsync(handleTarget.key, json);
    } catch { message.error('保存失败（存储空间不足），请减少截图后重试'); return; }
    // 回复提醒：写入反馈提交账号的站内通知（顶栏铃铛消息中心，跨浏览器同步）
    addUserNotice(handleTarget.username, {
      title: '意见反馈已处理',
      content: `您的反馈已由开发团队处理：${note}`,
      feedbackKey: handleTarget.key,
    });
    message.success('已标记处理完成');
    setHandleVisible(false);
    setHandleTarget(null);
    load();
  };

  const columns: any[] = [
    { title: '反馈时间', dataIndex: 'createdAt', key: 'createdAt', width: 170 },
    { title: '反馈账号', dataIndex: 'username', key: 'username', width: 140, render: (v: string) => v || '-' },
    { title: '公司名称', dataIndex: 'company', key: 'company', width: 200, render: (v: string) => v || '-' },
    { title: '平台', dataIndex: 'platform', key: 'platform', width: 100, render: (v: string) => <Tag color={v === '采购商平台' ? 'purple' : 'blue'}>{v || '-'}</Tag> },
    { title: '分类', dataIndex: 'category', key: 'category', width: 90, render: (v: string) => v || '-' },
    { title: '联系电话', dataIndex: 'phone', key: 'phone', width: 130, render: (v: string) => v || '-' },
    {
      title: '反馈内容', dataIndex: 'content', key: 'content', width: 360, ellipsis: { showTitle: false },
      render: (v: string) => <Tooltip title={v} placement="topLeft"><span style={{ whiteSpace: 'pre-wrap' }}>{v}</span></Tooltip>,
    },
    {
      title: '截图', dataIndex: 'images', key: 'images', width: 180,
      render: (imgs: string[]) => imgs?.length
        ? <Space size={4}><Image.PreviewGroup>{imgs.map((src, i) => <Image key={i} src={src} width={40} height={40} style={{ objectFit: 'cover', borderRadius: 4 }} />)}</Image.PreviewGroup></Space>
        : <Text type="secondary">-</Text>,
    },
    {
      title: '处理状态', key: 'handledState', width: 110, align: 'center',
      render: (_: any, r: FeedbackRow) => r.handled
        ? <Tag color="green" icon={<CheckCircleOutlined />}>处理完成</Tag>
        : <Tag color="orange">待处理</Tag>,
    },
    { title: '处理人', key: 'handledBy', width: 110, render: (_: any, r: FeedbackRow) => r.handled?.by || '-' },
    { title: '处理时间', key: 'handledAt', width: 170, render: (_: any, r: FeedbackRow) => r.handled?.at || '-' },
    {
      title: '处理回复', key: 'handledNote', width: 240, ellipsis: { showTitle: false },
      render: (_: any, r: FeedbackRow) => {
        if (!r.handled) return <Text type="secondary">-</Text>;
        return (
          <Tooltip title={r.handled.note} placement="topLeft">
            <Space size={4}>
              <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 140, display: 'inline-block' }}>{r.handled.note}</span>
              {r.handled.images?.length > 0 && (
                <Image.PreviewGroup>
                  {r.handled.images.map((src, i) => <Image key={i} src={src} width={28} height={28} style={{ objectFit: 'cover', borderRadius: 4 }} />)}
                </Image.PreviewGroup>
              )}
            </Space>
          </Tooltip>
        );
      },
    },
    {
      title: '操作', key: 'action', width: 90, fixed: 'right' as const,
      render: (_: any, r: FeedbackRow) => (r.handled ? (
        <Button type="link" size="small" icon={<CheckCircleOutlined />} style={{ color: '#8c8c8c' }}
          onClick={() => openHandle(r)}>查看/更新</Button>
      ) : (
        // 未处理的反馈：操作列显示橙色「未处理」（可点击打开处理弹窗，保留处理入口）
        <Text style={{ color: '#fa8c16', fontWeight: 600, cursor: 'pointer' }} onClick={() => openHandle(r)}>未处理</Text>
      )),
    },
  ];

  return (
    <div style={{ padding: 12 }}>
      <Card size="small" style={{ borderRadius: 10 }}
        title={<span style={{ fontSize: 15 }}><FormOutlined style={{ marginRight: 8, color: '#1677ff' }} />意见反馈</span>}
        extra={<Space><Text type="secondary" style={{ fontSize: 12 }}>共 {rows.length} 条</Text><Button size="small" icon={<ReloadOutlined />} onClick={handleRefresh}>刷新</Button></Space>}>
        <Text type="secondary" style={{ fontSize: 12 }}>各租户首页「意见反馈」面板提交的内容与截图，按条汇总、提交时间倒序展示；图片点击可放大（同组可左右切换）；列宽可拖拽表头右边缘调整。</Text>
        <Table size="small" bordered rowKey="key" columns={wrapColumns(columns)} dataSource={rows} scroll={{ x: 2090 }} style={{ marginTop: 10 }}
          pagination={{ pageSize: 20, showTotal: (t: number) => `共 ${t} 条` }} />
      </Card>

      {/* 已处理弹窗：处理说明 + 截图（ImageSlot 槽内自带粘贴按键） */}
      <Modal title={`处理反馈${handleTarget ? `（${handleTarget.username || '未知账号'} · ${handleTarget.createdAt}）` : ''}`}
        open={handleVisible} onCancel={() => setHandleVisible(false)} onOk={submitHandle}
        okText="提交处理完成" cancelText="取消" width={560}>
        <div style={{ marginTop: 8 }}>
          {handleTarget && (
            <div style={{ background: '#f6f8fa', border: '1px solid #e3e8ee', borderRadius: 6, padding: '8px 10px', marginBottom: 12, fontSize: 12, color: '#5a6d85', maxHeight: 96, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
              {handleTarget.content}
            </div>
          )}
          <div style={{ marginBottom: 6, fontSize: 13 }}>处理说明 <span style={{ color: '#ff4d4f' }}>*</span></div>
          <Input.TextArea rows={4} maxLength={300} showCount value={handleNote} onChange={e => setHandleNote(e.target.value)}
            placeholder="请填写处理结果说明（如：已修复并上线 / 已联系客户说明 / 排期中）" />
          <div style={{ margin: '12px 0 6px', fontSize: 13 }}>处理截图（可选，最多 3 张，槽内支持粘贴按键）</div>
          <Space wrap size={10}>
            {handleImages.map((img, i) => (
              <ImageSlot key={i} value={img} size={80} tip={`截图${i + 1}`}
                onChange={v => setHandleImages(prev => {
                  if (v) { const next = [...prev]; next[i] = v; return next; }
                  const next = prev.filter((_, x) => x !== i);
                  return next.length ? next : [''];
                })} />
            ))}
            {handleImages.filter(Boolean).length < 3 && handleImages[handleImages.length - 1] !== '' && (
              <Button type="dashed" icon={<PlusOutlined />} style={{ width: 80, height: 80 }}
                onClick={() => setHandleImages(prev => [...prev, ''])}>添加图片</Button>
            )}
          </Space>
          {handleTarget?.handled && (
            <div style={{ marginTop: 12, fontSize: 12, color: '#8c8c8c' }}>
              上次处理：{handleTarget.handled.by} · {handleTarget.handled.at}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
};

export default DevFeedbackPage;
