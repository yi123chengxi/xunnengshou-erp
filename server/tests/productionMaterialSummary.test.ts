import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateProductionMaterialSummary } from '../src/services/productionMaterialSummary';

test('生产物料清单由商品与 BOM 数据计算，不依赖浏览器缓存', async () => {
  const products = [
    { key: 'finish-1', productCode: 'FIN-1', shortName: '成品' },
    { key: 'semi-1', productCode: 'SEMI-1', shortName: '半成品' },
    { key: 'raw-1', productCode: 'RAW-1', shortName: '原材料1', costPrice: 10 },
    { key: 'raw-2', productCode: 'RAW-2', shortName: '原材料2', costPrice: 4 },
  ];
  const boms: Record<string, any> = {
    'finish-1': {
      semiProducts: [{ key: 'semi-1', shortName: '半成品', qty: 1 }],
      rawMaterials: [{ key: 'raw-1', shortName: '原材料1', qty: 2 }],
      processes: [{ key: 'proc-main', name: '主工序', price: 1, qty: 1 }],
    },
    'semi-1': {
      semiProducts: [],
      rawMaterials: [{ key: 'raw-2', shortName: '原材料2', qty: 0.5 }],
      processes: [{ key: 'proc-semi', name: '半成品工序', price: 2, qty: 1 }],
    },
    'raw-1': {
      semiProducts: [],
      rawMaterials: [],
      processes: [{ key: 'proc-raw', name: '原材料工序', price: 3, qty: 1 }],
    },
  };
  const result = await calculateProductionMaterialSummary(
    { key: 'po-1', id: 'PO-1', planItems: [{ productCode: 'FIN-1', productionQty: 100 }] },
    products,
    async key => boms[key] || { semiProducts: [], rawMaterials: [], processes: [] },
  );

  assert.equal(result.planQty, 100);
  assert.equal(result.semiProducts.length, 1);
  assert.equal(result.semiProducts[0].totalQty, 100);
  assert.equal(result.rawMaterials.find(row => row.key === 'raw-1')?.totalQty, 200);
  assert.equal(result.rawMaterials.find(row => row.key === 'raw-2')?.totalQty, 50);
  assert.equal(result.processes.find(row => row.key === 'finish-1::proc-main')?.totalQty, 100);
  assert.equal(result.processes.find(row => row.key === 'semi-1::proc-semi')?.totalQty, 100);
  assert.equal(result.processes.find(row => row.key === 'raw-1::proc-raw')?.totalQty, 100);
});

test('计划商品找不到规格时返回明确警告', async () => {
  const result = await calculateProductionMaterialSummary(
    { key: 'po-2', id: 'PO-2', planItems: [{ productCode: 'MISSING', productionQty: 8 }] },
    [],
    async () => ({ semiProducts: [], rawMaterials: [], processes: [] }),
  );
  assert.equal(result.planQty, 8);
  assert.equal(result.semiProducts.length, 0);
  assert.match(result.warnings.join('；'), /MISSING/);
});
