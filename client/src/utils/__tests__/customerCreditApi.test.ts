import { resolveCustomerCreditRow } from '../customerCreditApi';
import type { CustomerCreditRow, CustomerCreditSummaryResponse } from '../customerCreditApi';

const row = (over: Partial<CustomerCreditRow> = {}): CustomerCreditRow => ({
  identity: 'u:yichengxi',
  customerId: 'SP-1795582889714',
  customerIds: ['SP-1795582889714'],
  customerUsername: 'yichengxi',
  customerUsernames: ['yichengxi'],
  customerNo: 'XW27L2R1',
  customerNos: ['XW27L2R1'],
  customerName: '瑞安市莱库鞋业有限公司',
  customerNames: ['瑞安市莱库鞋业有限公司'],
  purchaseAmount: 7685,
  receivedAmount: 393895,
  dueAmount: -386210,
  orderOccupied: 71214,
  baseCredit: 0,
  creditAdjustment: 1050000,
  effectiveCredit: 1050000,
  remainingCredit: 1364996,
  receiptRecords: [],
  occupyingOrders: [],
  ...over,
});

const summary = (rows: CustomerCreditRow[]): CustomerCreditSummaryResponse => ({
  generatedAt: '',
  rows,
  archivedRows: [],
  totals: { purchaseAmount: 0, receivedAmount: 0, dueAmount: 0, orderOccupied: 0 },
});

describe('新增订单剩余额度匹配', () => {
  it('客户ID命中时优先于改名前的旧名称', () => {
    const hit = resolveCustomerCreditRow(summary([row()]), {
      customerId: 'SP-1795582889714',
      customerName: '瑞安市测试鞋业有限公司',
    });
    expect(hit?.remainingCredit).toBe(1364996);
  });

  it('没有客户ID/账号/编号的历史订单，按本租户内唯一名称命中', () => {
    const hit = resolveCustomerCreditRow(summary([row()]), {
      customerName: '瑞安市莱库鞋业有限公司',
    });
    expect(hit?.identity).toBe('u:yichengxi');
  });

  it('显式账号指向其他客户时禁止退回按名称匹配', () => {
    const hit = resolveCustomerCreditRow(summary([row()]), {
      customerUsername: 'yichengxi1103',
      customerName: '瑞安市莱库鞋业有限公司',
    });
    expect(hit).toBeUndefined();
  });

  it('同名多客户时不做名称兜底，避免额度串账', () => {
    const hit = resolveCustomerCreditRow(summary([
      row(),
      row({ identity: 'u:other', customerId: 'SP-OTHER', customerIds: ['SP-OTHER'], customerUsername: 'other', customerUsernames: ['other'] }),
    ]), { customerName: '瑞安市莱库鞋业有限公司' });
    expect(hit).toBeUndefined();
  });
});
