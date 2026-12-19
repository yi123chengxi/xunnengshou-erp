import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bomColorDatasetKey,
  bomStyleDatasetKey,
  isScopedBomProduct,
  mergeBomLayers,
  productBomDatasetKeys,
} from '../src/services/bomLayers';
import { calculateProductionMaterialSummary } from '../src/services/productionMaterialSummary';

test('服务端 BOM 分层键与客户端口径一致且归属当前租户', () => {
  const styleKey = bomStyleDatasetKey('018-2', 'tenantA');
  const colorKey = bomColorDatasetKey('018-2', '黄色', 'tenantA');
  assert.match(styleKey, /^bom_scope_style_[0-9a-f]{16}_tenantA$/);
  assert.match(colorKey, /^bom_scope_color_[0-9a-f]{16}_tenantA$/);
  // 与 client/src/utils/__tests__/bomLayers.test.ts 的固定向量一致
  assert.equal(styleKey, 'bom_scope_style_49de2b2b106dbd87_tenantA');
  assert.equal(colorKey, 'bom_scope_color_dc11ad71b90d247d_tenantA');
  assert.notEqual(colorKey, bomColorDatasetKey('018-2', '杏色', 'tenantA'));
  assert.equal(isScopedBomProduct({ productType: '成品' }), true);
  assert.equal(isScopedBomProduct({ productType: '半成品' }), false);
  assert.equal(productBomDatasetKeys({ key: 'p1', productType: '成品', styleCode: '018-2', color: '黄色' }, 'tenantA').commonKey, styleKey);
});

test('生产物料清单自动合并公共、颜色专属和规格专属 BOM 并累加同物料数量', async () => {
  const common = {
    semiProducts: [],
    rawMaterials: [{ key: 'glue', shortName: '胶水', price: 2, qty: 1 }],
    processes: [{ key: 'forming', name: '成型', price: 5, qty: 1 }],
  };
  const color = {
    semiProducts: [],
    rawMaterials: [{ key: 'yellow-leather', shortName: '黄色皮料', price: 20, qty: 2 }],
    processes: [],
  };
  const spec = {
    semiProducts: [],
    rawMaterials: [
      { key: 'glue', shortName: '胶水', price: 2, qty: 0.5 },
      { key: 'size-pad', shortName: '35码鞋垫', price: 3, qty: 1 },
    ],
    processes: [],
  };
  const merged = mergeBomLayers(common, color, spec);
  const products = [
    { key: 'p-yellow-35', productCode: '018-2-黄色-35', shortName: '成品', productType: '成品', styleCode: '018-2', color: '黄色', spec: '35' },
    { key: 'glue', productCode: 'RAW-GLUE', shortName: '胶水', costPrice: 2 },
    { key: 'yellow-leather', productCode: 'RAW-LEATHER', shortName: '黄色皮料', costPrice: 20 },
    { key: 'size-pad', productCode: 'RAW-PAD', shortName: '35码鞋垫', costPrice: 3 },
  ];
  const result = await calculateProductionMaterialSummary(
    { key: 'po-layer', id: 'PO-LAYER', planItems: [{ productCode: '018-2-黄色-35', productionQty: 10 }] },
    products,
    async key => key === 'p-yellow-35' ? merged : { semiProducts: [], rawMaterials: [], processes: [] },
  );
  const glue = result.rawMaterials.find(row => row.key === 'glue');
  assert.equal(glue?.perPair, 1.5);
  assert.equal(glue?.totalQty, 15);
  assert.equal(result.rawMaterials.find(row => row.key === 'yellow-leather')?.totalQty, 20);
  assert.equal(result.rawMaterials.find(row => row.key === 'size-pad')?.totalQty, 10);
  assert.equal(result.processes.find(row => row.key.endsWith('::forming'))?.totalQty, 10);
});
