// 账单对账状态与可操作性单测：锁定「按钮判据 = 逻辑校验」这条不变量，
// 并覆盖已入账行金额锁定（批次2）与行状态自愈两条容易被订单重建破坏的规则
import {
  RECON_BOOKED, RECON_IN_FLIGHT, RECON_PENDING, reconStateOf, isBookedRow, isOrderDerived,
  orderStatusOkForRecon, canInitRecon, canConfirmBill, canWithdrawRecon, canRevertConfirm,
  resolveBillAmountFields, deriveReconState, normalizeBillPriceLock, isPurchaseBillLocked,
  RECON_PUR_DONE, RECON_PUR_CONFIRMED, purReconStateOf, canPurConfirm, canPurRevertConfirm,
} from '../reconState';

const bill = (over: Record<string, any> = {}): any => ({
  id: 'ORD-1', billSource: '订单', orderStatus: '已完成', reconResult: RECON_PENDING, totalAmount: 1000, ...over,
});

describe('状态归一', () => {
  it('空状态视为待对账', () => {
    expect(reconStateOf({})).toBe(RECON_PENDING);
    expect(reconStateOf({ reconResult: '  ' })).toBe(RECON_PENDING);
    expect(reconStateOf(bill({ reconResult: RECON_IN_FLIGHT }))).toBe(RECON_IN_FLIGHT);
  });

  it('三个终态都算已入账（旧实现只认按采方入账）', () => {
    RECON_BOOKED.forEach(st => expect(isBookedRow(bill({ reconResult: st }))).toBe(true));
    expect(isBookedRow(bill({ reconResult: RECON_IN_FLIGHT }))).toBe(false);
    expect(RECON_BOOKED).toContain('确认无误');
    expect(RECON_BOOKED).toContain('对账完成');
    expect(RECON_BOOKED).toContain('按采方入账');
  });

  it('仅 billSource=订单 的行受订单状态门槛约束', () => {
    expect(isOrderDerived(bill())).toBe(true);
    expect(isOrderDerived(bill({ billSource: '手工新增' }))).toBe(false);
    expect(isOrderDerived(bill({ billSource: '退货登记' }))).toBe(false);
  });
});

describe('订单状态门槛', () => {
  it('已发货与已完成同样放行（发货路径实际写入已完成）', () => {
    expect(orderStatusOkForRecon(bill({ orderStatus: '已发货' }))).toBe(true);
    expect(orderStatusOkForRecon(bill({ orderStatus: '已完成' }))).toBe(true);
  });

  it('未发货/已取消的订单来源账单不放行', () => {
    ['待发货', '已审核待发货', '待付款', '已取消', ''].forEach(st => {
      expect(orderStatusOkForRecon(bill({ orderStatus: st }))).toBe(false);
    });
  });

  it('非订单来源账单不受订单状态影响', () => {
    expect(orderStatusOkForRecon(bill({ billSource: '手工新增', orderStatus: '' }))).toBe(true);
  });
});

describe('按钮可见性', () => {
  it('待对账 + 订单已完成：可发起、可确认无误、不可撤回', () => {
    const r = bill();
    expect(canInitRecon(r)).toBe(true);
    expect(canConfirmBill(r)).toBe(true);
    expect(canWithdrawRecon(r)).toBe(false);
  });

  it('已发起对账后隐藏确认无误（用户要求：发起即不可本端单方确认）', () => {
    const r = bill({ reconResult: RECON_IN_FLIGHT });
    expect(canConfirmBill(r)).toBe(false);
    expect(canInitRecon(r)).toBe(false);
    expect(canWithdrawRecon(r)).toBe(true);
  });

  it('作废门槛：在途/已确认必须先撤回，待对账与已闭环终态可直接作废（判据与 canWithdrawRecon 同源）', () => {
    expect(canWithdrawRecon(bill())).toBe(false);
    expect(canWithdrawRecon(bill({ reconResult: RECON_IN_FLIGHT }))).toBe(true);
    expect(canWithdrawRecon(bill({ reconResult: '确认无误' }))).toBe(true);
    expect(canWithdrawRecon(bill({ reconResult: '对账完成' }))).toBe(false);
    // 行状态滞后但对账库仍有存活记录时同样拦截，防止绕过撤回直接作废
    expect(canWithdrawRecon(bill({ reconResult: RECON_PENDING }), true)).toBe(true);
  });

  it('撤回后行退回待对账且订单已完成时仍可再次发起', () => {
    // 回归：旧渲染判据只认「已发货」，撤回后按钮永久隐藏
    const r = bill({ reconResult: RECON_PENDING, orderStatus: '已完成' });
    expect(canInitRecon(r)).toBe(true);
  });

  it('三个终态均不可再发起，且仅「确认无误」保留撤回入口', () => {
    expect(canInitRecon(bill({ reconResult: '对账完成' }))).toBe(false);
    expect(canInitRecon(bill({ reconResult: '确认无误' }))).toBe(false);
    expect(canInitRecon(bill({ reconResult: '按采方入账' }))).toBe(false);
    expect(canWithdrawRecon(bill({ reconResult: '确认无误' }))).toBe(true);
    expect(canWithdrawRecon(bill({ reconResult: '对账完成' }))).toBe(false);
    expect(canWithdrawRecon(bill({ reconResult: '按采方入账' }))).toBe(false);
  });

  it('行状态滞后但对账库仍有存活记录时放行撤回（自动发起未落库的兜底）', () => {
    const r = bill({ reconResult: RECON_PENDING });
    expect(canWithdrawRecon(r, true)).toBe(true);
    expect(canWithdrawRecon(bill({ reconResult: '对账完成' }), true)).toBe(false);
  });

  it('撤回确认：仅本端单方「确认无误」可撤销，在途与两个合意终态都不放行', () => {
    // 状态阶梯：确认无误 →（撤回确认）→ 已发起对账 →（撤回对账）→ 待对账
    expect(canRevertConfirm(bill({ reconResult: '确认无误' }))).toBe(true);
    expect(canRevertConfirm(bill({ reconResult: RECON_IN_FLIGHT }))).toBe(false);
    expect(canRevertConfirm(bill({ reconResult: RECON_PENDING }))).toBe(false);
    expect(canRevertConfirm(bill({ reconResult: '对账完成' }))).toBe(false);
    expect(canRevertConfirm(bill({ reconResult: '按采方入账' }))).toBe(false);
    expect(canRevertConfirm(bill({ reconResult: '不相符' }))).toBe(false);
    // 空状态归一为待对账后同样不放行
    expect(canRevertConfirm({})).toBe(false);
  });
});

describe('resolveBillAmountFields 金额锁定', () => {
  const derived = {
    totalCount: 10, productDetail: 'A×10', totalAmount: 1000, paidAmount: 300,
    items: [{ productCode: 'A', quantity: 10, price: 100 }],
  };

  it('未入账且未人工编辑的行跟随订单当前值', () => {
    const out = resolveBillAmountFields(bill({ totalAmount: 800 }), { ...derived, totalAmount: 1000 });
    expect(out.totalAmount).toBe(1000);
    expect(out.paidAmount).toBe(300);
    expect(out.items).toEqual(derived.items);
    expect(out._orderDiff).toBeUndefined();
  });

  it('未入账但已人工编辑的账单保留修改后的数量/单价，不再被订单重建覆盖', () => {
    const prev = bill({
      _billEdited: true,
      totalCount: 8,
      totalAmount: 720,
      productDetail: 'A×8',
      items: [{ productCode: 'A', quantity: 8, price: 90 }],
    });
    const out = resolveBillAmountFields(prev, derived);
    expect(out.items).toEqual([{ productCode: 'A', quantity: 8, price: 90 }]);
    expect(out.totalCount).toBe(8);
    expect(out.totalAmount).toBe(720);
    expect(out.productDetail).toBe('A×8');
    expect(out.paidAmount).toBe(300);
    expect(out._orderDiff).toBeUndefined();
  });

  it('已入账行锁定入账时金额，订单改数只挂差额标记', () => {
    RECON_BOOKED.forEach(st => {
      const out = resolveBillAmountFields(bill({ reconResult: st, totalAmount: 1000, paidAmount: 300, items: derived.items }), { ...derived, totalAmount: 1240 });
      expect(out.totalAmount).toBe(1000);
      expect(out._orderAmount).toBe(1240);
      expect(out._orderDiff).toBe(240);
    });
  });

  it('金额一致时不留差额标记（防止存储堆积脏标记）', () => {
    const out = resolveBillAmountFields(bill({ reconResult: '对账完成', totalAmount: 1000, items: derived.items }), derived);
    expect(out._orderDiff).toBeUndefined();
    expect(out._orderAmount).toBeUndefined();
  });

  it('已付金额不锁定：对账后新收款仍要体现在账单上', () => {
    const out = resolveBillAmountFields(bill({ reconResult: '确认无误', totalAmount: 1000, paidAmount: 50, items: derived.items }), { ...derived, paidAmount: 900 });
    expect(out.paidAmount).toBe(900);
    expect(out.totalAmount).toBe(1000);
  });

  it('锁定明细与汇总，不被订单拆分后的新明细覆盖', () => {
    const prev = bill({
      reconResult: '按采方入账', totalAmount: 1000, totalCount: 0, productDetail: '',
      items: [{ productCode: 'A', quantity: 4 }, { productCode: 'B', quantity: 6 }],
    });
    const out = resolveBillAmountFields(prev, { ...derived, totalCount: 99, productDetail: 'A×99' });
    expect(out.items).toEqual(prev.items);
    expect(out.totalCount).toBe(10);
    expect(out.productDetail).toBe('A×4，B×6');
  });

  it('终态行缺 items 时回退订单明细（不因锁定而丢明细）', () => {
    const out = resolveBillAmountFields(bill({ reconResult: '确认无误', totalAmount: 1000 }), derived);
    expect(out.items).toEqual(derived.items);
  });

  it('不可变快照存在时，即使旧明细被外部同步改写，金额与单价仍保持原值', () => {
    const locked = resolveBillAmountFields(
      bill({ reconResult: '对账完成', totalAmount: 1000, items: [{ productCode: 'A', quantity: 10, price: 100 }] }),
      derived,
    );
    const tampered = {
      ...bill({
        reconResult: '对账完成', totalAmount: 1200, paidAmount: 300,
        items: [{ productCode: 'A', quantity: 10, price: 120 }],
      }),
      _priceLock: locked._priceLock,
    };
    const out = resolveBillAmountFields(tampered, {
      ...derived,
      totalAmount: 1200,
      items: [{ productCode: 'A', quantity: 10, price: 120 }],
    });
    expect(out.totalAmount).toBe(1000);
    expect(out.items).toEqual([{ productCode: 'A', quantity: 10, price: 100 }]);
    expect(out._priceLock?.totalAmount).toBe(1000);
  });
});

describe('采购账单价格锁', () => {
  const base = {
    key: 'p1', reconcileResult: '确认无误', totalAmount: 1000, totalQty: 10,
    items: [{ productCode: 'A', quantity: 10, unitPrice: 100 }],
    productDetail: 'A×10',
  };

  it('确认无误/已对账后首次读取会生成价格快照', () => {
    expect(isPurchaseBillLocked(base)).toBe(true);
    const locked = normalizeBillPriceLock(base, 'purchaser');
    expect(locked._priceLock.totalAmount).toBe(1000);
    expect(locked._priceLock.items[0].unitPrice).toBe(100);
  });

  it('后续明细被改价时按快照恢复，不被同步或商品资料影响', () => {
    const locked = normalizeBillPriceLock(base, 'purchaser');
    const changed = {
      ...locked,
      totalAmount: 1200,
      items: [{ productCode: 'A', quantity: 10, unitPrice: 120 }],
    };
    const restored = normalizeBillPriceLock(changed, 'purchaser');
    expect(restored.totalAmount).toBe(1000);
    expect(restored.items[0].unitPrice).toBe(100);
  });

  it('撤回确认或撤回对账后释放价格锁', () => {
    const locked = normalizeBillPriceLock(base, 'purchaser');
    const released = normalizeBillPriceLock({ ...locked, reconcileResult: '已发起对账' }, 'purchaser');
    expect(released._priceLock).toBeNull();
  });
});

describe('deriveReconState 行状态自愈', () => {
  it('待对账 + 存活记录 → 补回在途态', () => {
    const d = deriveReconState(bill({ reconResult: RECON_PENDING }), true);
    expect(d).toEqual({ reconResult: RECON_IN_FLIGHT, changed: true });
  });

  it('其余状态保持原样，避免把已入账行打回在途', () => {
    ['对账完成', '确认无误', '按采方入账', RECON_IN_FLIGHT].forEach(st => {
      const d = deriveReconState(bill({ reconResult: st }), true);
      expect(d.changed).toBe(false);
      expect(d.reconResult).toBe(st);
    });
  });

  it('无存活记录时不动（撤回后不得被自愈复活）', () => {
    const d = deriveReconState(bill({ reconResult: RECON_PENDING }), false);
    expect(d).toEqual({ reconResult: RECON_PENDING, changed: false });
  });
});

// 采购商平台「采购账单」操作列（查看 + 确认 + 更多）的判据：行状态字段是 reconcileResult，
// 终态值域与供应商侧不同，两侧不得互套
const purBill = (over: Record<string, any> = {}): any => ({
  key: 'PB-1', outboundNo: 'CK-1', supplier: '供应商A', totalAmount: 1000, reconcileResult: '', ...over,
});

describe('采购商侧确认无误判据', () => {
  it('采购商终态集不含「确认无误」（并入会提前生成会计分录）', () => {
    expect(RECON_PUR_DONE).toEqual(['对账完成', '已对账', '按供方入账']);
    expect(RECON_PUR_DONE).not.toContain(RECON_PUR_CONFIRMED);
    expect(RECON_PUR_DONE).not.toContain(RECON_IN_FLIGHT);
    expect(RECON_PUR_DONE).not.toContain(RECON_PENDING);
  });

  it('行状态归一：空串保持为空（未发起对账），不像供应商侧那样归一为待对账', () => {
    expect(purReconStateOf({})).toBe('');
    expect(purReconStateOf(purBill())).toBe('');
    expect(purReconStateOf(purBill({ reconcileResult: '  已发起对账  ' }))).toBe(RECON_IN_FLIGHT);
  });

  it('未发起/在途/不相符均可确认（与供应商侧不同：采购账单常由供方先发起）', () => {
    expect(canPurConfirm(purBill())).toBe(true);
    expect(canPurConfirm(purBill({ reconcileResult: RECON_IN_FLIGHT }))).toBe(true);
    expect(canPurConfirm(purBill({ reconcileResult: '不相符' }))).toBe(true);
  });

  it('三个终态与已确认行不可重复确认，作废行一律不放行', () => {
    RECON_PUR_DONE.forEach(st => expect(canPurConfirm(purBill({ reconcileResult: st }))).toBe(false));
    expect(canPurConfirm(purBill({ reconcileResult: RECON_PUR_CONFIRMED }))).toBe(false);
    expect(canPurConfirm(purBill({ voided: true }))).toBe(false);
  });

  it('撤回确认仅对本端单方「确认无误」开放，且作废行不保留该入口（避免自锁）', () => {
    expect(canPurRevertConfirm(purBill({ reconcileResult: RECON_PUR_CONFIRMED }))).toBe(true);
    ['', RECON_IN_FLIGHT, '不相符', '对账完成', '已对账', '按供方入账'].forEach(st => {
      expect(canPurRevertConfirm(purBill({ reconcileResult: st }))).toBe(false);
    });
    expect(canPurRevertConfirm(purBill({ reconcileResult: RECON_PUR_CONFIRMED, voided: true }))).toBe(false);
  });
});
