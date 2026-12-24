import {
  hasCompletionTombstoneForBill,
  healReconTerminalLinks,
} from '../reconHeal';

const owner = 'wangli';
const billKey = `pageData_customer_bill-detail_${owner}`;
const reconKey = `recon_db_supplier_${owner}`;

const completionTomb = {
  key: 'recon-MC000004-1797931451849',
  docNo: '0000-2612171',
  orderNo: 'MC000004',
  source: 'bill',
  delisted: true,
  reconResult: 'matched',
  supResult: '对账完成',
  supDiff: '金额一致，双方对账完成',
  purPerson: '易承翕1',
  ourAmount: 7052.5,
  theirAmount: 7052.5,
  details: [
    { itemNo: 'ZGSX-28721-卡黑-34', ourQty: 30, ourPrice: 26.5 },
  ],
};

const makeBill = (over: Record<string, any> = {}) => ({
  key: 'bill-MC000004',
  id: 'MC000004',
  outboundNo: '0000-2612171',
  billSource: '订单',
  orderStatus: '已完成',
  reconResult: '待对账',
  totalAmount: 7685,
  totalCount: 265,
  items: [{ productCode: 'ZGSX-28721-卡黑-34', quantity: 30, price: 26.5 }],
  createdAt: '2026-12-17 16:23:53',
  ...over,
});

describe('reconHeal 完成记录恢复', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('识别账单存在完成墓碑', () => {
    expect(hasCompletionTombstoneForBill({ id: 'MC000004', outboundNo: '0000-2612171' }, [completionTomb])).toBe(true);
    expect(hasCompletionTombstoneForBill({ id: 'MC999999' }, [completionTomb])).toBe(false);
  });

  it('自动发起的新对账不能阻断旧完成墓碑恢复账单终态', () => {
    const autoAlive = {
      key: 'recon-MC000004-1798083588581',
      docNo: '0000-2612171',
      orderNo: 'MC000004',
      source: 'bill',
      autoInitiated: true,
      reconResult: 'amount_diff',
    };
    localStorage.setItem(billKey, JSON.stringify([makeBill()]));
    localStorage.setItem(reconKey, JSON.stringify([completionTomb, autoAlive]));

    expect(healReconTerminalLinks()).toBe(true);
    const row = JSON.parse(localStorage.getItem(billKey) || '[]')[0];
    expect(row.reconResult).toBe('对账完成');
    expect(row.totalAmount).toBe(7052.5);
    expect(row._priceLock.totalAmount).toBe(7052.5);
    expect(row.purchaserReconPerson).toBe('易承翕1');
  });

  it('服务器完成历史记录（不再使用删除墓碑）仍能恢复账单终态', () => {
    const completedHistory = {
      ...completionTomb,
      delisted: false,
      _workflowStatus: 'completed',
      _completionAction: 'entryBySupplier',
      supDiff: '按供方入账，采购商已确认',
    };
    localStorage.setItem(billKey, JSON.stringify([makeBill()]));
    localStorage.setItem(reconKey, JSON.stringify([completedHistory]));

    expect(healReconTerminalLinks()).toBe(true);
    const row = JSON.parse(localStorage.getItem(billKey) || '[]')[0];
    expect(row.reconResult).toBe('对账完成');
    expect(row.diffDesc).toBe('按供方入账，采购商已确认');
    expect(row._priceLock.totalAmount).toBe(7052.5);
  });

  it('用户新发起的存活对账周期仍受保护', () => {
    const manualAlive = {
      key: 'recon-MC000004-1798083588581',
      docNo: '0000-2612171',
      orderNo: 'MC000004',
      source: 'bill',
      reconResult: 'pending',
    };
    localStorage.setItem(billKey, JSON.stringify([makeBill()]));
    localStorage.setItem(reconKey, JSON.stringify([completionTomb, manualAlive]));

    healReconTerminalLinks();
    const row = JSON.parse(localStorage.getItem(billKey) || '[]')[0];
    expect(row.reconResult).toBe('待对账');
  });

  it('同单号存在旧终态账单时，不再由浏览器自动隐藏新发起的对账记录', () => {
    const active = {
      key: 'recon-SD-99594497-1798099999999',
      docNo: '69-6511995',
      orderNo: 'SD-99594497',
      source: 'bill',
      reconResult: 'pending',
      supplierUsername: owner,
      customerName: '测试2',
    };
    localStorage.setItem(`recon_db_supplier_${owner}`, JSON.stringify([active]));
    localStorage.setItem(`purchaser_bills_${owner}`, JSON.stringify([{
      key: 'old-bill',
      outboundNo: '69-6511995',
      reconcileResult: '对账完成',
    }]));

    healReconTerminalLinks();
    const remain = JSON.parse(localStorage.getItem(`recon_db_supplier_${owner}`) || '[]');
    expect(remain).toHaveLength(1);
    expect(remain[0].key).toBe(active.key);
    expect(remain[0].delisted).not.toBe(true);
  });
});
