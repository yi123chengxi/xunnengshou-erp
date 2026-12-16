import React, { useEffect, useState } from 'react';
import { Alert } from 'antd';
import {
  formatRechargeCountdown,
  isUrgentRechargePlatform,
  rechargeDeadlineAt,
  rechargeUrgentAfterMs,
} from '../utils/rechargeCountdown';

interface RechargePaymentCountdownAlertProps {
  createdAtMs: number;
  platform?: string;
}

/** 充值支付弹窗内的实时倒计时，规则与充值记录表格完全一致。 */
const RechargePaymentCountdownAlert: React.FC<RechargePaymentCountdownAlertProps> = ({
  createdAtMs,
  platform,
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [createdAtMs, platform]);

  if (!(Number(createdAtMs) > 0)) return null;

  const urgentPlatform = isUrgentRechargePlatform(platform);
  const urgentAfter = rechargeUrgentAfterMs(platform);
  const deadlineAt = rechargeDeadlineAt(Number(createdAtMs), platform);
  const remaining = Math.max(0, deadlineAt - nowMs);
  const expired = remaining <= 0;
  const urgentStage = urgentAfter > 0 && nowMs >= Number(createdAtMs) + urgentAfter;
  const limitText = urgentPlatform ? '5 分钟' : '10 分钟';

  return (
    <Alert
      type={expired || urgentStage ? 'error' : 'info'}
      showIcon
      style={{ marginBottom: 12 }}
      message={expired
        ? '支付倒计时：00:00（已超时）'
        : (
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            支付倒计时：<strong>{formatRechargeCountdown(remaining)}</strong>
          </span>
        )}
      description={expired
        ? `已超过${urgentPlatform ? '拼多多/抖音' : '其他平台'}${limitText}支付时限，请刷新或重新发起申请。`
        : urgentStage
          ? '申请已超过 1 分钟仍未支付，财务端会持续红色催办；倒计时结束后自动停止提醒。'
          : `${urgentPlatform ? '拼多多/抖音' : '其他平台'}支付时限 ${limitText}，从充值申请创建时开始计算。`}
    />
  );
};

export default RechargePaymentCountdownAlert;
