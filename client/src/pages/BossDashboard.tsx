/**
 * 老板看板（财务管理-老板看板）：汇总老板日常最关心的经营指标
 * 指标全部由服务端现算（/analytics/summary?scope=boss）：
 * - 银行账户余额总和：pageData_finance_bank-account_<owner> 的 balance 合计；
 * - 客户欠款总和：与「客户管理-客户基础信息」顶部应收欠款总额同源（服务端按主体身份归组的
 *   采购总额−已收货款，已归档/已删主体不计，作废账单不计，负数参与冲减）；
 * - 供应商应付总和：与「供应商-供应商列表」应付欠款同源（采购金额−已付货款，只计在册供应商）；
 *   家数只数欠款为正的主体；
 * - 原材料/半成品/成品库存总和：产品列表 actualStock × costPrice（含数量合计）；
 * - 上月工资发放总额：hr_salary_<owner> 上月 netPay 合计；
 * - 本月销售收入（供应商）：订单管理本月订单的货品总额，排除已取消/待付款（与首页「本月销售额」同一判定）；
 *   本月采购金额（采购商）：本月采购账单 totalAmount 合计；
 * - 本月银行收支：银行账户明细本月 in/out 合计（含笔数）。
 * 页面不自行取数，只随同步事件/可见性/60 秒轮询拉取服务端结果。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Col, Row, Space, Statistic, Typography } from 'antd';
import {
  ReloadOutlined, BankOutlined, WalletOutlined, ShoppingCartOutlined,
  InboxOutlined, GoldOutlined, ExperimentOutlined, TeamOutlined, FundOutlined,
  ArrowUpOutlined, ArrowDownOutlined,
} from '@ant-design/icons';
import { useLocation } from 'react-router-dom';
import { fetchAnalyticsSummary } from '../utils/analyticsApi';

const { Title, Text } = Typography;

interface StockAgg { amount: number; qty: number; count: number; }
interface Metrics {
  bankBalance: number; bankCount: number;
  arTotal: number; arCount: number;
  apTotal: number; apCount: number;
  raw: StockAgg; semi: StockAgg; finished: StockAgg;
  lastMonthSalary: number; lastMonthSalaryCount: number; lastMonthLabel: string;
  monthSales: number; monthSalesCount: number;
  monthPurchases: number; monthPurchasesCount: number;
  monthIn: number; monthInCount: number; monthOut: number; monthOutCount: number;
  curMonthLabel: string;
  sourcesAvailable?: boolean;
  arAvailable?: boolean;
  apAvailable?: boolean;
  warnings?: string[];
}

const emptyStock = (): StockAgg => ({ amount: 0, qty: 0, count: 0 });

const emptyMetrics = (): Metrics => {
  const m: Metrics = {
    bankBalance: 0, bankCount: 0,
    arTotal: 0, arCount: 0,
    apTotal: 0, apCount: 0,
    raw: emptyStock(), semi: emptyStock(), finished: emptyStock(),
    lastMonthSalary: 0, lastMonthSalaryCount: 0, lastMonthLabel: '',
    monthSales: 0, monthSalesCount: 0,
    monthPurchases: 0, monthPurchasesCount: 0,
    monthIn: 0, monthInCount: 0, monthOut: 0, monthOutCount: 0,
    curMonthLabel: '', sourcesAvailable: true, arAvailable: true, apAvailable: true, warnings: [],
  };
  return m;
};

const CARD_BODY: React.CSSProperties = { padding: '16px 20px' };

const BossDashboard: React.FC = () => {
  const location = useLocation();
  const isPurchaser = location.pathname.startsWith('/purchaser');
  const [metrics, setMetrics] = useState<Metrics>(emptyMetrics);
  const [updatedAt, setUpdatedAt] = useState<string>('');
  const [syncNotice, setSyncNotice] = useState<{ type: 'warning' | 'error'; text: string } | null>(null);
  // 欠款/应付改为服务端现算后单次请求变重，事件风暴（storage 与 sync 连发）时限流，
  // 手动刷新不受限；漏掉的刷新由 60 秒轮询与回焦刷新兜底
  const lastFetchRef = useRef(0);
  const refresh = useCallback((force = false) => {
    const now = Date.now();
    if (!force && now - lastFetchRef.current < 5000) return;
    lastFetchRef.current = now;
    void fetchAnalyticsSummary<Metrics>('boss')
      .then(data => {
        setMetrics(prev => {
          const sourceFallback = data.sourcesAvailable === false ? {
            bankBalance: prev.bankBalance,
            bankCount: prev.bankCount,
            raw: prev.raw,
            semi: prev.semi,
            finished: prev.finished,
            lastMonthSalary: prev.lastMonthSalary,
            lastMonthSalaryCount: prev.lastMonthSalaryCount,
            lastMonthLabel: prev.lastMonthLabel,
            monthSales: prev.monthSales,
            monthSalesCount: prev.monthSalesCount,
            monthPurchases: prev.monthPurchases,
            monthPurchasesCount: prev.monthPurchasesCount,
            monthIn: prev.monthIn,
            monthInCount: prev.monthInCount,
            monthOut: prev.monthOut,
            monthOutCount: prev.monthOutCount,
            curMonthLabel: prev.curMonthLabel,
          } : {};
          const debtFallback = {
            ...(data.arAvailable === false ? { arTotal: prev.arTotal, arCount: prev.arCount } : {}),
            ...(data.apAvailable === false ? { apTotal: prev.apTotal, apCount: prev.apCount } : {}),
          };
          return { ...prev, ...data, ...sourceFallback, ...debtFallback };
        });
        setUpdatedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        const warningText = Array.isArray(data.warnings) && data.warnings.length > 0
          ? data.warnings.join('；')
          : '';
        setSyncNotice(warningText ? { type: 'warning', text: warningText } : null);
      })
      .catch((error: any) => {
        // 保留上一次成功结果，但必须让用户知道当前不是最新数据，不能静默假装刷新成功。
        setSyncNotice({
          type: 'error',
          text: error?.response?.data?.message || error?.message || '老板看板统计加载失败，当前显示上次成功结果',
        });
      });
  }, []);
  useEffect(() => {
    refresh();
    const onUpd = () => refresh();
    const onVis = () => { if (document.visibilityState === 'visible') refresh(true); };
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener('sync-data-updated', onUpd);
    window.addEventListener('storage', onUpd);
    window.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('sync-data-updated', onUpd);
      window.removeEventListener('storage', onUpd);
      window.removeEventListener('visibilitychange', onVis);
    };
  }, [refresh]);
  const fmt = (v: number) => `¥${v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <div style={{ padding: 16, background: '#f0f2f5', minHeight: '100%' }}>
      <Card bodyStyle={{ padding: '12px 16px' }} style={{ marginBottom: 12 }}>
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space align="center">
            <FundOutlined style={{ fontSize: 20, color: '#1677ff' }} />
            <Title level={4} style={{ margin: 0 }}>老板看板</Title>
            <Text type="secondary" style={{ fontSize: 12 }}>经营核心指标一览（{isPurchaser ? '采购商平台' : '供应商平台'}）{updatedAt ? ` · 更新于 ${updatedAt}` : ''}</Text>
          </Space>
          <Button icon={<ReloadOutlined />} onClick={() => refresh(true)}>刷新</Button>
        </Space>
      </Card>
      {syncNotice && (
        <Alert
          type={syncNotice.type}
          showIcon
          message={syncNotice.text}
          action={<Button size="small" onClick={() => refresh(true)}>重试</Button>}
          style={{ marginBottom: 12 }}
        />
      )}
      <Row gutter={[12, 12]}>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><BankOutlined style={{ color: '#1677ff' }} />银行账户余额总和</Space>} value={metrics.bankBalance} precision={2} prefix="¥" valueStyle={{ color: '#1677ff' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>共 {metrics.bankCount} 个账户</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><WalletOutlined style={{ color: '#f5222d' }} />客户欠款总和</Space>} value={metrics.arTotal} precision={2} prefix="¥" valueStyle={{ color: '#f5222d' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>{metrics.arCount} 家客户存在欠款</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><ShoppingCartOutlined style={{ color: '#fa8c16' }} />供应商应付总和</Space>} value={metrics.apTotal} precision={2} prefix="¥" valueStyle={{ color: '#fa8c16' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>{metrics.apCount} 家供应商待付款</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><TeamOutlined style={{ color: '#722ed1' }} />上月工资发放总额</Space>} value={metrics.lastMonthSalary} precision={2} prefix="¥" valueStyle={{ color: '#722ed1' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>{metrics.lastMonthLabel} · {metrics.lastMonthSalaryCount} 条发放记录</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><InboxOutlined style={{ color: '#13c2c2' }} />原材料库存总和</Space>} value={metrics.raw.amount} precision={2} prefix="¥" valueStyle={{ color: '#13c2c2' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>数量合计 {metrics.raw.qty.toLocaleString('zh-CN')} · {metrics.raw.count} 种物料</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><ExperimentOutlined style={{ color: '#2f54eb' }} />半成品库存总和</Space>} value={metrics.semi.amount} precision={2} prefix="¥" valueStyle={{ color: '#2f54eb' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>数量合计 {metrics.semi.qty.toLocaleString('zh-CN')} · {metrics.semi.count} 种半成品</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><GoldOutlined style={{ color: '#faad14' }} />库存商品总和</Space>} value={metrics.finished.amount} precision={2} prefix="¥" valueStyle={{ color: '#faad14' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>数量合计 {metrics.finished.qty.toLocaleString('zh-CN')} · {metrics.finished.count} 种成品</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><FundOutlined style={{ color: '#52c41a' }} />{isPurchaser ? '本月采购金额' : '本月销售收入'}</Space>} value={isPurchaser ? metrics.monthPurchases : metrics.monthSales} precision={2} prefix="¥" valueStyle={{ color: '#52c41a' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>{metrics.curMonthLabel} · {isPurchaser ? `${metrics.monthPurchasesCount} 笔采购单` : `${metrics.monthSalesCount} 笔订单`}</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><ArrowUpOutlined style={{ color: '#52c41a' }} />本月银行收入</Space>} value={metrics.monthIn} precision={2} prefix="¥" valueStyle={{ color: '#52c41a' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>{metrics.curMonthLabel} · {metrics.monthInCount} 笔收入</Text></Card>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <Card bodyStyle={CARD_BODY}><Statistic title={<Space><ArrowDownOutlined style={{ color: '#ff4d4f' }} />本月银行支出</Space>} value={metrics.monthOut} precision={2} prefix="¥" valueStyle={{ color: '#ff4d4f' }} />
            <Text type="secondary" style={{ fontSize: 12 }}>{metrics.curMonthLabel} · {metrics.monthOutCount} 笔支出</Text></Card>
        </Col>
      </Row>
      <Card bodyStyle={{ padding: '10px 16px' }} style={{ marginTop: 12 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          指标口径：银行余额/收支取银行账户与流水；客户欠款=在册客户的（采购总额−已收货款）合计，已归档客户不计，与客户基础信息顶部「应收欠款总额」一致；供应商应付=在册供应商的（采购金额−已付货款）合计，与供应商列表「应付欠款」一致；库存金额=实际库存×成本价；上月工资=工资表上月实发合计；本月销售收入=订单管理本月订单货品总额（排除已取消/待付款，与首页本月销售额同源），采购商端本月采购金额=本月采购账单合计。数据随同步自动刷新，也可点击右上「刷新」。
        </Text>
      </Card>
    </div>
  );
};

export default BossDashboard;
