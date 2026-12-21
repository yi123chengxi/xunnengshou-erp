const mockState: Record<string, any[]> = {};
let mockMutateGenericRecordsAtomic: any;

jest.mock('../genericRecordApi', () => ({
  mutateGenericRecordsAtomic: (...args: any[]) => mockMutateGenericRecordsAtomic(...args),
}));
jest.mock('../dataStore', () => ({
  saveDataset: jest.fn(),
}));
jest.mock('../serverSync', () => ({
  fetchServerDataset: jest.fn(async () => null),
}));

import { rejectReceiptRequest } from '../receiptReject';
import { baKeys } from '../brandAuth';
import { sumPayRecords } from '../receiptWrite';

describe('收款确认单驳回及申请页反馈', () => {
  const owner = 'company01';
  const requestKey = `payment_requests_${owner}`;

  beforeEach(() => {
    Object.keys(mockState).forEach(key => delete mockState[key]);
    localStorage.clear();
    mockState[requestKey] = [{
      key: 'recv-1',
      requestNo: 'SK20261219001',
      amount: 1000,
      category: '收款',
      description: '客户货款',
      payerName: '测试客户',
      recordType: 'receipt',
      status: 'pending_confirm',
      applicant: 'sales01',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    }];
    mockMutateGenericRecordsAtomic = jest.fn(async (datasetKey: string, mutate: any) => {
      const result = mutate(JSON.parse(JSON.stringify(mockState[datasetKey] || [])));
      if (result.changed) mockState[datasetKey] = result.rows;
      return { ok: true, changed: result.changed, result: result.result };
    });
  });

  it('驳回原因必填，且只允许待确认的收款单驳回', async () => {
    const missing = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '  ' });
    expect(missing.ok).toBe(false);
    expect(missing.msg).toBe('请填写驳回原因');
    expect(mockMutateGenericRecordsAtomic).not.toHaveBeenCalled();

    mockState[requestKey][0].status = 'confirmed';
    const confirmed = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '未到账' });
    expect(confirmed.ok).toBe(false);
    expect(String(confirmed.msg)).toContain('仅待确认的收款单可以驳回');
    expect(mockState[requestKey][0].status).toBe('confirmed');
  });

  it('驳回后同步反馈到授权品牌保证金记录', async () => {
    mockState[requestKey][0].brandAuthKey = 'brandauth-1';
    const recordsKey = baKeys(owner).records;
    localStorage.setItem(recordsKey, JSON.stringify([{
      key: 'brandauth-1',
      companyName: '测试客户',
      depositStatus: 'pending_confirm',
      depositReceiptKey: 'recv-1',
    }]));

    const result = await rejectReceiptRequest({
      owner,
      requestKey: 'recv-1',
      reason: '银行未查到该笔到账',
      operator: '财务甲',
    });

    expect(result.ok).toBe(true);
    expect(result.receipt.status).toBe('rejected');
    expect(result.receipt.rejectReason).toBe('银行未查到该笔到账');
    expect(result.receipt.rejectedBy).toBe('财务甲');
    expect(result.feedback?.brandAuth).toBe(true);
    const record = JSON.parse(localStorage.getItem(recordsKey) || '[]')[0];
    expect(record.depositStatus).toBe('rejected');
    expect(record.depositRejectReason).toBe('银行未查到该笔到账');
    expect(record.depositRejectedBy).toBe('财务甲');
  });

  it('驳回保证金退回收款单时，也能回写使用旧占位键的授权品牌记录', async () => {
    mockState[requestKey][0].brandAuthKey = 'brandauth-return';
    const recordsKey = baKeys(owner).records;
    localStorage.setItem(recordsKey, JSON.stringify([{
      key: 'brandauth-return',
      depositStatus: 'pending_confirm',
      depositReceiptKey: 'ba-deposit-brandauth-return',
    }]));

    const result = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '退回截图无法核对' });

    expect(result.ok).toBe(true);
    expect(result.feedback?.brandAuth).toBe(true);
    const record = JSON.parse(localStorage.getItem(recordsKey) || '[]')[0];
    expect(record.depositStatus).toBe('rejected');
    expect(record.depositReceiptKey).toBe('recv-1');
    expect(record.depositRejectReason).toBe('退回截图无法核对');
  });

  it('重新登记后的新收款单不受旧收款单驳回影响', async () => {
    mockState[requestKey][0].brandAuthKey = 'brandauth-1';
    const recordsKey = baKeys(owner).records;
    localStorage.setItem(recordsKey, JSON.stringify([{
      key: 'brandauth-1',
      depositStatus: 'pending_confirm',
      depositReceiptKey: 'recv-new',
    }]));

    const result = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '旧单信息有误' });
    expect(result.ok).toBe(true);
    expect(result.feedback?.brandAuth).toBe(false);
    expect(JSON.parse(localStorage.getItem(recordsKey) || '[]')[0].depositStatus).toBe('pending_confirm');
  });

  it('驳回品牌授权申请单的收款确认后，申请与本端镜像均显示已驳回和原因', async () => {
    mockState[requestKey][0].brandAppKey = 'app-1';
    const appsKey = baKeys(owner).apps;
    localStorage.setItem(appsKey, JSON.stringify([{
      key: 'app-1',
      companyName: '申请公司',
      agentUsername: 'agent01',
      status: '待确认',
      deposit: '1000',
    }]));

    const result = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '到账金额不符' });

    expect(result.ok).toBe(true);
    expect(result.feedback?.brandApplication).toBe(true);
    const app = JSON.parse(localStorage.getItem(appsKey) || '[]')[0];
    expect(app.status).toBe('已驳回');
    expect(app.rejectReason).toBe('到账金额不符');
    expect(app.rejectAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const mirror = JSON.parse(localStorage.getItem('brandauth_appmir_agent01') || '[]');
    expect(mirror).toHaveLength(1);
    expect(mirror[0].status).toBe('已驳回');
    expect(mirror[0].rejectReason).toBe('到账金额不符');
  });

  it('驳回订单分期收款后，明细反馈已驳回且不再计入累计已收', async () => {
    const orderKey = `pageData_sales_order-manage_${owner}`;
    mockState[requestKey][0] = {
      ...mockState[requestKey][0],
      source: 'order-installment',
      orderId: 'SO001',
      installRecordKey: 'pay-1',
    };
    localStorage.setItem(orderKey, JSON.stringify([{
      id: 'SO001',
      payMethod: '分段付款',
      payRecords: [
        { key: 'pay-0', amount: 500, status: 'confirmed', time: '2026-12-18 10:00:00' },
        { key: 'pay-1', amount: 1000, status: 'pending_confirm', time: '2026-12-19 10:00:00' },
      ],
    }]));
    localStorage.setItem('purchaser_pushed_orders', JSON.stringify([{
      id: 'SO001',
      payRecords: [{ key: 'pay-1', amount: 1000, status: 'pending_confirm' }],
    }]));

    const result = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '付款凭证不清晰' });

    expect(result.ok).toBe(true);
    expect(result.feedback?.orderInstallment).toBe(true);
    expect(result.feedback?.purchaserMirror).toBe(true);
    const order = JSON.parse(localStorage.getItem(orderKey) || '[]')[0];
    const pay = order.payRecords.find((item: any) => item.key === 'pay-1');
    expect(pay.status).toBe('rejected');
    expect(pay.rejectReason).toBe('付款凭证不清晰');
    expect(sumPayRecords(order.payRecords)).toBe(500);
    expect(JSON.parse(order.orderLog).pop().action).toBe('收款驳回');
    const pushed = JSON.parse(localStorage.getItem('purchaser_pushed_orders') || '[]')[0];
    expect(pushed.payRecords.find((item: any) => item.key === 'pay-1').status).toBe('rejected');
  });

  it('驳回订单银行转账收款后，订单及采购商推送单保留待付款并显示驳回原因', async () => {
    const orderKey = `pageData_sales_order-manage_${owner}`;
    mockState[requestKey][0] = {
      ...mockState[requestKey][0],
      source: 'order-bank-transfer',
      orderId: 'SO002',
      amount: 2000,
    };
    localStorage.setItem(orderKey, JSON.stringify([{
      id: 'SO002',
      orderStatus: '待付款',
      payMethod: '银行转账',
      payConfirmed: false,
    }]));
    localStorage.setItem('purchaser_pushed_orders', JSON.stringify([{
      id: 'SO002',
      orderStatus: '待付款',
      payMethod: '银行转账',
    }]));

    const result = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '未收到银行转账' });

    expect(result.ok).toBe(true);
    expect(result.feedback?.orderBankTransfer).toBe(true);
    const order = JSON.parse(localStorage.getItem(orderKey) || '[]')[0];
    expect(order.orderStatus).toBe('待付款');
    expect(order.payConfirmed).toBe(false);
    expect(order.payConfirmRejected).toBe(true);
    expect(order.payConfirmRejectReason).toBe('未收到银行转账');
    const pushed = JSON.parse(localStorage.getItem('purchaser_pushed_orders') || '[]')[0];
    expect(pushed.payConfirmRejected).toBe(true);
    expect(pushed.payConfirmRejectReason).toBe('未收到银行转账');
  });

  it('已驳回的同一收款单重试为空操作，但可补偿此前未写入的申请页反馈', async () => {
    mockState[requestKey][0].brandAuthKey = 'brandauth-1';
    const recordsKey = baKeys(owner).records;
    localStorage.setItem(recordsKey, JSON.stringify([{
      key: 'brandauth-1',
      depositStatus: 'pending_confirm',
      depositReceiptKey: 'recv-1',
    }]));
    await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '未到账' });
    // 模拟上次反馈未成功落盘，重试时应继续补齐
    localStorage.setItem(recordsKey, JSON.stringify([{
      key: 'brandauth-1',
      depositStatus: 'pending_confirm',
      depositReceiptKey: 'recv-1',
    }]));

    const retry = await rejectReceiptRequest({ owner, requestKey: 'recv-1', reason: '未到账' });
    expect(retry.ok).toBe(true);
    expect(retry.alreadyRejected).toBe(true);
    expect(retry.feedback?.brandAuth).toBe(true);
    expect(JSON.parse(localStorage.getItem(recordsKey) || '[]')[0].depositStatus).toBe('rejected');
  });
});
