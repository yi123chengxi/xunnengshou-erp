import fs from 'fs';
import path from 'path';

const readPageSource = (name: string): string =>
  fs.readFileSync(path.join(__dirname, '../../pages', name), 'utf8');

describe('采购商采购账单只允许采购商手动新增', () => {
  it('供应商订单管理/账单明细发货路径不写入采购商 purchases 真表', () => {
    const source = readPageSource('ModuleChildPage.tsx');
    expect(source).not.toContain("upsertBusinessRecords('purchases'");
    expect(source).not.toContain('syncBalanceOrderToPurchaserBill');
  });

  it('采购商订单同步供应商发货状态时不补建采购账单', () => {
    const source = readPageSource('MarketOrdersPage.tsx');
    expect(source).not.toContain('pb-ord-');
    expect(source).not.toContain('MC-PUSH-');
  });
});
