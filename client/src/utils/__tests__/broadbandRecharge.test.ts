import { parseBroadbandAccountList } from '../broadbandAccountList';
import {
  BROADBAND_RECHARGE_CATEGORY,
  BROADBAND_RECHARGE_CREDIT_SUBJECT,
  BROADBAND_RECHARGE_DEBIT_SUBJECT,
  broadbandRechargeDetailsFor,
  buildBroadbandRechargeRequest,
  generatePaymentRequestNo,
  groupBroadbandRechargeDetails,
  isBroadbandAccountDeletable,
  normalizeBroadbandRechargeAmount,
  summarizeBroadbandRecharge,
  type BroadbandRechargeRequest,
} from '../broadbandRecharge';

describe('宽带账号充值', () => {
  const broadband = parseBroadbandAccountList(JSON.stringify([{
    key: 'broadband-1',
    account: '0577-1000001',
    name: '仓库宽带',
    users: ['zhangsan01'],
  }]))[0];

  it('仅无使用人的宽带账号可以删除', () => {
    expect(isBroadbandAccountDeletable(broadband)).toBe(false);
    expect(isBroadbandAccountDeletable({ ...broadband, users: [] })).toBe(true);
    expect(isBroadbandAccountDeletable({ ...broadband, users: ['  '] })).toBe(true);
  });

  it('充值申请进入付款审核，并带好宽带关联和账簿默认科目', () => {
    const req = buildBroadbandRechargeRequest({
      broadband,
      amount: 199.999,
      remark: '十一月宽带续费',
      key: 'payreq-test-1',
      requestNo: 'FK20261218001',
      applicant: 'lisi',
      applicantName: '李四',
      applyDate: '2026-12-18',
      nowIso: '2026-12-18T08:00:00.000Z',
    });

    expect(req).toMatchObject({
      key: 'payreq-test-1',
      amount: 200,
      source: 'broadband',
      status: 'pending_review',
      category: BROADBAND_RECHARGE_CATEGORY,
      debitSubject: BROADBAND_RECHARGE_DEBIT_SUBJECT,
      creditSubject: BROADBAND_RECHARGE_CREDIT_SUBJECT,
      broadbandRecordKey: 'broadband-1',
      broadbandAccount: '0577-1000001',
      broadbandName: '仓库宽带',
      broadbandRemark: '十一月宽带续费',
    });
    expect(req.description).toContain('宽带充值-0577-1000001（仓库宽带）');
  });

  it('充值明细只展示该宽带真实支付成功的申请，并按最新支付在前排序', () => {
    const rows: BroadbandRechargeRequest[] = [
      { key: 'paid-old', requestNo: 'FK001', amount: 100, source: 'broadband', status: 'paid', broadbandRecordKey: 'broadband-1', updatedAt: '2026-10-01T01:00:00.000Z' },
      { key: 'pending', requestNo: 'FK002', amount: 200, source: 'broadband', status: 'pending_review', broadbandRecordKey: 'broadband-1', updatedAt: '2026-12-03T01:00:00.000Z' },
      { key: 'revoked', requestNo: 'FK003', amount: 300, source: 'broadband', status: 'revoked', broadbandRecordKey: 'broadband-1', updatedAt: '2026-12-04T01:00:00.000Z' },
      { key: 'paid-new', requestNo: 'FK004', amount: 150, source: 'broadband', status: 'paid', broadbandRecordKey: 'broadband-1', updatedAt: '2026-12-02T01:00:00.000Z' },
      { key: 'other', requestNo: 'FK005', amount: 50, source: 'broadband', status: 'paid', broadbandRecordKey: 'broadband-2', updatedAt: '2026-12-05T01:00:00.000Z' },
      { key: 'receipt', requestNo: 'SK001', amount: 10, source: 'broadband', status: 'paid', recordType: 'receipt', broadbandRecordKey: 'broadband-1', updatedAt: '2026-12-06T01:00:00.000Z' },
    ];

    const detail = broadbandRechargeDetailsFor(rows, 'broadband-1');
    expect(detail.map(item => item.key)).toEqual(['paid-new', 'paid-old']);
    expect(summarizeBroadbandRecharge(detail)).toEqual({ count: 2, amount: 250 });
    expect(groupBroadbandRechargeDetails(rows).get('broadband-2')?.map(item => item.key)).toEqual(['other']);
  });

  it('金额最多保留两位小数，申请编号在当天最大序号后递增', () => {
    expect(normalizeBroadbandRechargeAmount('0.129')).toBe(0.13);
    expect(normalizeBroadbandRechargeAmount(0)).toBe(0);
    expect(normalizeBroadbandRechargeAmount('abc')).toBe(0);
    expect(generatePaymentRequestNo([
      { requestNo: 'FK20261218001' },
      { requestNo: 'FK20261218002' },
      { requestNo: 'FK20261217099' },
    ], new Date(2026, 11, 18, 10, 0, 0))).toBe('FK20261218003');
  });
});
