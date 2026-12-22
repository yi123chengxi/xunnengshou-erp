import React from 'react';
import { Button, Empty, Modal, Space, Tag, Typography } from 'antd';
import { ClockCircleOutlined, FileTextOutlined } from '@ant-design/icons';
import { billLogColor, readBillLog, resolveOperatorName } from '../utils/billLog';

const { Text } = Typography;

interface BillLogModalProps {
  open: boolean;
  record: any;
  title?: string;
  onClose: () => void;
}

/** 账单全过程日志：按时间倒序展示新增、修改前后值、对账、撤回、作废及系统操作。 */
const BillLogModal: React.FC<BillLogModalProps> = ({ open, record, title, onClose }) => {
  const logs = readBillLog(record).slice().reverse();
  const docNo = String(record?.outboundNo || record?.id || record?.key || '');

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={[<Button key="close" onClick={onClose}>关闭</Button>]}
      width={720}
      destroyOnClose
      title={(
        <Space>
          <ClockCircleOutlined />
          <span>{title || '账单操作日志'}{docNo ? ` - ${docNo}` : ''}</span>
        </Space>
      )}
    >
      {record && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
          padding: '8px 12px', marginBottom: 12, background: '#f7f9fc', border: '1px solid #eef2f7',
          borderRadius: 6, fontSize: 12, color: '#5a6d85',
        }}>
          <span>单据：{docNo || '—'}</span>
          <Space size={16}>
            <span>创建人：{record.creator || record.recorder || '—'}</span>
            <span>共 {logs.length} 条操作记录</span>
          </Space>
        </div>
      )}
      {logs.length === 0 ? (
        <Empty description="暂无操作日志" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <div style={{ maxHeight: '62vh', overflowY: 'auto', paddingRight: 4 }}>
          {logs.map((log, i) => (
            <div
              key={`${log.time}-${log.action}-${i}`}
              style={{
                padding: '10px 12px',
                background: '#fff',
                border: '1px solid #edf0f5',
                borderLeft: `3px solid ${billLogColor(log.action)}`,
                borderRadius: 6,
                marginBottom: 8,
                fontSize: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Space size={6}>
                  <FileTextOutlined style={{ color: billLogColor(log.action) }} />
                  <Text style={{ color: billLogColor(log.action), fontWeight: 600 }}>{log.action}</Text>
                </Space>
                <Tag style={{ margin: 0 }}>{resolveOperatorName(log.operator) || '系统'}</Tag>
              </div>
              {log.detail && (
                <div style={{ color: '#3f4a5a', marginTop: 6, whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
                  {log.detail}
                </div>
              )}
              <div style={{ color: '#9aa3ad', fontSize: 11, marginTop: 6 }}>{log.time}</div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
};

export default BillLogModal;
