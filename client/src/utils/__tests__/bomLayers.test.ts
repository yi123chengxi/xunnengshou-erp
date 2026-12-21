import {
  bomColorDatasetKey,
  appendBomPath,
  bomStyleDatasetKey,
  canonicalBomSignature,
  getProductBomKeys,
  loadProductBomLayers,
  mergeBomLayers,
  planBomMigration,
  removeBomOverrideSubtree,
  resolveScopedSubBom,
  updateBomOverride,
} from '../bomLayers';

const empty = () => ({ semiProducts: [], rawMaterials: [], processes: [] });

describe('BOM 三层（公共 / 颜色专属 / 规格专属）', () => {
  it('分层数据集键归当前租户且不同货号/颜色互不冲突', () => {
    const styleKey = bomStyleDatasetKey('018_2 测试', 'tenantA');
    const colorYellow = bomColorDatasetKey('018_2 测试', '黄色', 'tenantA');
    const colorApricot = bomColorDatasetKey('018_2 测试', '杏色', 'tenantA');
    const otherStyleSameColor = bomColorDatasetKey('019', '黄色', 'tenantA');
    expect(styleKey.startsWith('bom_scope_style_')).toBe(true);
    expect(colorYellow.startsWith('bom_scope_color_')).toBe(true);
    expect(styleKey.endsWith('_tenantA')).toBe(true);
    expect(colorYellow.endsWith('_tenantA')).toBe(true);
    expect(new Set([styleKey, colorYellow, colorApricot, otherStyleSameColor]).size).toBe(4);
    expect(bomStyleDatasetKey('018', '')).toBe('');
    // 与 server/tests/bomLayers.test.ts 使用同一组固定向量，防止前后端哈希口径漂移
    expect(bomStyleDatasetKey('018-2', 'tenantA')).toBe('bom_scope_style_49de2b2b106dbd87_tenantA');
    expect(bomColorDatasetKey('018-2', '黄色', 'tenantA')).toBe('bom_scope_color_dc11ad71b90d247d_tenantA');
  });

  it('成品读取自动合并三层并累加同物料数量，不修改原始层数据', () => {
    const owner = 'tenantA';
    const product = { key: 'p-yellow-35', productType: '成品', styleCode: '018-2', color: '黄色', spec: '35' };
    const keys = getProductBomKeys(product, owner);
    const common = {
      semiProducts: [],
      rawMaterials: [{ key: 'glue', name: '胶水', price: 2, qty: 1 }],
      processes: [{ key: 'proc-1', name: '成型', price: 5, qty: 1 }],
    };
    const color = {
      semiProducts: [],
      rawMaterials: [{ key: 'yellow-leather', name: '黄色皮料', price: 20, qty: 2 }],
      processes: [],
    };
    const spec = {
      semiProducts: [],
      rawMaterials: [
        { key: 'glue', name: '胶水', price: 2, qty: 0.5 },
        { key: 'size-35-pad', name: '35码鞋垫', price: 3, qty: 1 },
      ],
      processes: [],
    };
    const store: Record<string, string> = {
      [keys.commonKey]: JSON.stringify(common),
      [keys.colorKey]: JSON.stringify(color),
      [keys.specKey]: JSON.stringify(spec),
    };
    const loaded = loadProductBomLayers(product, owner, key => store[key] ?? null);
    expect(loaded.effective.rawMaterials.map((item: any) => item.key)).toEqual(['glue', 'yellow-leather', 'size-35-pad']);
    expect(loaded.effective.rawMaterials.find((item: any) => item.key === 'glue').qty).toBe(1.5);
    expect(loaded.effective.rawMaterials.find((item: any) => item.key === 'glue')._bomSourceScopes).toEqual(['common', 'spec']);
    expect(loaded.effective.processes).toHaveLength(1);
    // 原始层保存的仍是各自数量，没有被合并结果回写
    expect(common.rawMaterials[0].qty).toBe(1);
    expect(spec.rawMaterials[0].qty).toBe(0.5);
  });

  it('半成品、原材料不套用成品的货号公共层', () => {
    const owner = 'tenantA';
    const styleKey = bomStyleDatasetKey('018-2', owner);
    const semi = { key: 'semi-1', productType: '半成品', styleCode: '018-2', color: '黄色', level: '1' };
    const keys = getProductBomKeys(semi, owner);
    expect(keys.scoped).toBe(false);
    expect(keys.commonKey).toBe('');
    const loaded = loadProductBomLayers(semi, owner, key => {
      if (key === styleKey) return JSON.stringify({ semiProducts: [], rawMaterials: [{ key: 'x', qty: 1 }], processes: [] });
      if (key === keys.specKey) return JSON.stringify({ semiProducts: [], rawMaterials: [{ key: 'y', qty: 1 }], processes: [] });
      return null;
    });
    expect(loaded.effective.rawMaterials.map((item: any) => item.key)).toEqual(['y']);
  });

  it('合并空层和数量不同的同 key 物料时只累加该类别，不串类别', () => {
    const merged = mergeBomLayers([
      { scope: 'common', bom: { semiProducts: [{ key: 'same', qty: 1 }], rawMaterials: [], processes: [] } },
      { scope: 'spec', bom: { semiProducts: [], rawMaterials: [{ key: 'same', qty: 2 }], processes: [] } },
    ]);
    expect(merged.semiProducts).toHaveLength(1);
    expect(merged.semiProducts[0].key).toBe('same');
    expect(merged.semiProducts[0].qty).toBe(1);
    expect(merged.rawMaterials).toHaveLength(1);
    expect(merged.rawMaterials[0].key).toBe('same');
    expect(merged.rawMaterials[0].qty).toBe(2);
  });

  it('历史 BOM 整理能提取公共项、颜色专属项，并保留规格差异且生效结果完全一致', () => {
    const colors = ['黄色', '杏色', '紫色'];
    const variants = colors.flatMap(color => ['35', '36'].map(spec => {
      const product = {
        key: `${color}-${spec}`, productCode: `018-2-${color}-${spec}`,
        productType: '成品', styleCode: '018-2', color, spec,
      };
      const bom = {
        semiProducts: [],
        rawMaterials: [
          { key: 'glue', name: '胶水', price: 2, qty: 1 },
          { key: `leather-${color}`, name: `${color}皮料`, price: 10, qty: 2 },
          // 不同尺码数量不同，不应被提升到公共/颜色层
          { key: 'lining', name: '内里', price: 3, qty: spec === '35' ? 1 : 2 },
          ...(color === '黄色' && spec === '35' ? [{ key: 'special-pad', name: '特殊鞋垫', price: 4, qty: 1 }] : []),
        ],
        processes: [{ key: 'forming', name: '成型', price: 5, qty: 1 }],
      };
      return { product, bom };
    }));
    const before = variants.map(v => canonicalBomSignature(v.bom));
    const plan = planBomMigration(variants);
    expect(plan.valid).toBe(true);
    expect(plan.stats).toMatchObject({ variantCount: 6, colorCount: 3, commonItems: 2, colorItems: 3, specItems: 7 });
    expect(plan.common.rawMaterials.map((item: any) => item.key)).toEqual(['glue']);
    expect(plan.common.processes.map((item: any) => item.key)).toEqual(['forming']);
    expect(plan.colors['黄色'].rawMaterials.map((item: any) => item.key)).toEqual(['leather-黄色']);
    expect(plan.colors['杏色'].rawMaterials.map((item: any) => item.key)).toEqual(['leather-杏色']);
    expect(plan.specs['黄色-35'].rawMaterials.map((item: any) => item.key)).toEqual(['lining', 'special-pad']);
    expect(plan.specs['黄色-36'].rawMaterials.map((item: any) => item.key)).toEqual(['lining']);
    // 各规格迁移前生效 BOM = 迁移后三层合并结果
    variants.forEach((variant, index) => {
      const colorBom = plan.colors[variant.product.color] || empty();
      const rebuilt = mergeBomLayers([
        { scope: 'common', bom: plan.common },
        { scope: 'color', bom: colorBom },
        { scope: 'spec', bom: plan.specs[variant.product.key] },
      ]);
      expect(canonicalBomSignature(rebuilt)).toBe(before[index]);
    });
  });

  it('只有一个规格的货号不冒险提取公共层；重复整理结果幂等', () => {
    const product = { key: 'only', productCode: 'ONLY-1', productType: '成品', styleCode: 'ONLY', color: '黑色', spec: '40' };
    const bom = { semiProducts: [], rawMaterials: [{ key: 'raw', qty: 1 }], processes: [] };
    const plan = planBomMigration([{ product, bom }]);
    expect(plan.valid).toBe(true);
    expect(plan.stats.commonItems).toBe(0);
    expect(plan.stats.colorItems).toBe(0);
    expect(plan.specs.only.rawMaterials).toHaveLength(1);
  });

  it('白灰颜色专属补充只叠加到公共半成品 A 的白灰上下文，不污染公共层或其他颜色', () => {
    const baseA = {
      semiProducts: [],
      rawMaterials: [{ key: 'raw-a', name: '公共原材料甲', price: 1, qty: 1 }],
      processes: [],
    };
    const pathA = appendBomPath('', 'semi', 'SEMI-A');
    const common = updateBomOverride(empty(), pathA, () => empty());
    const color = updateBomOverride(empty(), pathA, () => ({
      semiProducts: [{ key: 'SEMI-B', name: '白灰专属半成品乙', price: 2, qty: 1 }],
      rawMaterials: [{ key: 'raw-a', name: '公共原材料甲', price: 1, qty: 0.5 }],
      processes: [{ key: 'proc-white', name: '白灰专属工序', price: 0.5, qty: 1 }],
    }));
    const otherColor = empty();
    const whiteEffective = resolveScopedSubBom(baseA, [
      { scope: 'common', bom: common },
      { scope: 'color', bom: color },
    ], pathA);
    const blackEffective = resolveScopedSubBom(baseA, [
      { scope: 'common', bom: common },
      { scope: 'color', bom: otherColor },
    ], pathA);

    expect(whiteEffective.semiProducts.map(item => item.key)).toEqual(['SEMI-B']);
    expect(whiteEffective.processes.map(item => item.key)).toEqual(['proc-white']);
    expect(whiteEffective.rawMaterials.find(item => item.key === 'raw-a').qty).toBe(1.5);
    expect(blackEffective.rawMaterials).toHaveLength(1);
    expect(blackEffective.rawMaterials[0].qty).toBe(1);
    expect(blackEffective.semiProducts).toHaveLength(0);
    expect(baseA.rawMaterials[0].qty).toBe(1);
  });

  it('嵌套半成品使用完整路径保存，公共/颜色/规格逐层叠加且序列化后不丢 overrides', () => {
    const pathA = appendBomPath('', 'semi', 'SEMI-A');
    const pathAC = appendBomPath(pathA, 'semi', 'SEMI-C');
    const common = updateBomOverride(empty(), pathAC, () => ({
      semiProducts: [], rawMaterials: [{ key: 'raw-common', qty: 1 }], processes: [],
    }));
    const color = updateBomOverride(common, pathAC, current => ({
      ...current,
      rawMaterials: [...current.rawMaterials, { key: 'raw-color', qty: 2 }],
    }));
    const spec = updateBomOverride(empty(), pathAC, () => ({
      semiProducts: [], rawMaterials: [{ key: 'raw-spec', qty: 3 }], processes: [],
    }));
    const restoredColor = JSON.parse(JSON.stringify(color));
    const effective = resolveScopedSubBom({ semiProducts: [], rawMaterials: [], processes: [] }, [
      { scope: 'common', bom: common },
      { scope: 'color', bom: restoredColor },
      { scope: 'spec', bom: spec },
    ], pathAC);
    expect(effective.rawMaterials.map(item => [item.key, item.qty])).toEqual([
      ['raw-common', 2], ['raw-color', 2], ['raw-spec', 3],
    ]);
    expect(restoredColor.overrides[pathAC].rawMaterials.map((item: any) => item.key)).toEqual(['raw-common', 'raw-color']);
  });

  it('删除专属半成品节点时同时清理它下面的嵌套路径，不影响其他路径', () => {
    const pathA = appendBomPath('', 'semi', 'SEMI-A');
    const pathAC = appendBomPath(pathA, 'semi', 'SEMI-C');
    const pathB = appendBomPath('', 'semi', 'SEMI-B');
    let layer = updateBomOverride(empty(), pathA, () => ({
      semiProducts: [{ key: 'SEMI-C', qty: 1 }], rawMaterials: [], processes: [],
    }));
    layer = updateBomOverride(layer, pathAC, () => ({
      semiProducts: [], rawMaterials: [{ key: 'raw-c', qty: 1 }], processes: [],
    }));
    layer = updateBomOverride(layer, pathB, () => ({
      semiProducts: [], rawMaterials: [{ key: 'raw-b', qty: 1 }], processes: [],
    }));
    const cleaned = removeBomOverrideSubtree(layer, pathA);
    expect(Object.keys(cleaned.overrides || {})).toEqual([pathB]);
  });
});
