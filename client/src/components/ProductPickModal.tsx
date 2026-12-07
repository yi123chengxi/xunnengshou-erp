/**
 * 商品/款式编码多选弹窗（订单管理筛选栏 / 退货登记添加商品用）：
 * - mode='code' 商品编码列表（去重）；mode='style' 款式编码列表（去重）；
 * - 每页默认 20 行，表体固定高度，超出 20 行出现上下滚动条；
 * - 复选多选 + 搜索过滤，确定后回传所选编码数组。
 * - enhanced=true（退货登记添加商品）：成品/原材料分页签 + 款式/编码/供应商/简称四字段独立搜索
 *   + 供应商/成本价/单位列 + 整行点击即勾选，确定时回传所选完整记录（含 raw 原始主数据）。
 *   商品清单以 IndexedDB 为权威、localStorage 只是可淘汰缓存，故增强模式取数走三级兜底
 *   loadSupplierProducts(owner)（LS → IndexedDB → 服务端记录快照），否则跨浏览器恒「暂无商品」。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Input, Table, Button, Segmented } from 'antd';
import { SearchOutlined, ShopOutlined } from '@ant-design/icons';
import { loadSupplierProducts, loadSupplierFinishedProducts } from '../utils/supplierProducts';
import { productStoredShortName } from '../utils/productShortName';

export interface ProductPickRow {
  key: string;
  code: string;
  name: string;
  style: string;
  supplier?: string;
  cost?: number;
  unit?: string;
  ptype?: string;
  raw?: any;
}

type PickCategory = 'finished' | 'raw';

const ProductPickModal: React.FC<{
  open: boolean;
  title: string;
  mode: 'code' | 'style';
  owner: string;
  selected: string[];
  setSelected: (v: string[]) => void;
  search: string;
  setSearch: (v: string) => void;
  onClose: () => void;
  onOk: (rows?: ProductPickRow[]) => void;
  /** 可选：对应供应商账号；提供时弹窗内显示“供应商货品”切换按键，点击加载该供应商成品列表 */
  supplierUsername?: string;
  onSourceChange?: (src: 'own' | 'supplier') => void;
  /** 增强模式：成品/原材料页签 + 供应商/成本价/单位列 + 四字段独立搜索 + 整行点击勾选 */
  enhanced?: boolean;
}> = ({ open, title, mode, owner, selected, setSelected, search, setSearch, onClose, onOk, supplierUsername, onSourceChange, enhanced }) => {
  const [useSupplier, setUseSupplier] = useState(false);
  const [supplierProds, setSupplierProds] = useState<any[]>([]);
  const [ownProds, setOwnProds] = useState<any[]>([]);
  const [category, setCategory] = useState<PickCategory>('finished');
  // 增强模式的四个独立搜索关键字（款式编码 / 商品编码 / 供应商 / 商品简称，AND 即时过滤）
  const [kwStyle, setKwStyle] = useState('');
  const [kwCode, setKwCode] = useState('');
  const [kwSupplier, setKwSupplier] = useState('');
  const [kwName, setKwName] = useState('');
  // 异步取数（三级兜底可能走服务端）期间不展示“暂无商品”，避免误判为未关联商品列表
  const [loading, setLoading] = useState(false);
  // 打开或切换供应商时重置为本方商品，避免残留上一供应商货品
  useEffect(() => {
    setUseSupplier(false); setSupplierProds([]); setOwnProds([]);
    setCategory('finished'); setKwStyle(''); setKwCode(''); setKwSupplier(''); setKwName('');
  }, [open, supplierUsername]);
  // 本方商品（增强模式）：三级兜底取数，解决大表装不进 localStorage 导致的空列表
  useEffect(() => {
    let alive = true;
    if (!open || !enhanced || !owner) { setOwnProds([]); return; }
    setLoading(true);
    loadSupplierProducts(owner).then(list => {
      if (!alive) return;
      setOwnProds(Array.isArray(list) ? list : []); setLoading(false);
    }).catch(() => { if (alive) { setOwnProds([]); setLoading(false); } });
    // 卸载时兼清 loading：否则旧请求被新一轮代替后永远停在加载中
    return () => { alive = false; setLoading(false); };
  }, [open, enhanced, owner]);
  useEffect(() => {
    let alive = true;
    if (!useSupplier || !supplierUsername) { setSupplierProds([]); return; }
    // 增强模式还需原材料页签，故取对方全量产品列表（非仅成品）
    const task = enhanced ? loadSupplierProducts(supplierUsername) : loadSupplierFinishedProducts(supplierUsername);
    setLoading(true);
    task.then(list => {
      if (!alive) return;
      setSupplierProds(Array.isArray(list) ? list : []); setLoading(false);
    }).catch(() => { if (alive) { setSupplierProds([]); setLoading(false); } });
    return () => { alive = false; setLoading(false); };
  }, [useSupplier, supplierUsername, enhanced]);
  const sourceProds = useMemo<any[]>(() => {
    if (useSupplier && supplierUsername) return supplierProds;
    if (enhanced) return ownProds;
    try {
      const list = JSON.parse(localStorage.getItem(`pageData_basic-data_product-list_${owner}`) || '[]');
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }, [owner, useSupplier, supplierUsername, supplierProds, ownProds, enhanced]);
  // 页签计数（成品排除 SEMI- 前缀的半成品脏数据，与盘点/收货页签口径一致）
  const catCounts = useMemo(() => {
    if (!enhanced) return { finished: 0, raw: 0 };
    let finished = 0; let raw = 0;
    sourceProds.forEach((p: any) => {
      if (!p) return;
      if (p.productType === '成品' && !String(p.productCode || '').startsWith('SEMI-')) finished++;
      else if (p.productType === '原材料') raw++;
    });
    return { finished, raw };
  }, [sourceProds, enhanced]);
  const allRows = useMemo<ProductPickRow[]>(() => {
    const seen = new Set<string>();
    const out: ProductPickRow[] = [];
    sourceProds.forEach((p: any) => {
      const code = String(mode === 'code' ? (p?.productCode || '') : (p?.styleCode || '')).trim();
      if (!code || seen.has(code)) return;
      seen.add(code);
      out.push({
        key: code, code,
        // 商品简称只取商品主数据中的 shortName；导入商品未填简称时必须留空，
        // 不能再回退到自动生成的 name“产品-编码”。
        name: productStoredShortName(p),
        style: p.styleCode || '',
        supplier: p.supplierName || p.supplier || '',
        cost: Number(p.costPrice) || 0,
        unit: p.unit || '',
        ptype: p.productType || '',
        raw: p,
      });
    });
    return out;
  }, [sourceProds, mode]);
  // 当前页签可见行（切换页签不影响已勾选项，确定时从 allRows 取回）
  const rows = useMemo<ProductPickRow[]>(() => {
    if (!enhanced) return allRows;
    return allRows.filter(r => (category === 'finished'
      ? (r.ptype === '成品' && !String(r.code || '').startsWith('SEMI-'))
      : r.ptype === '原材料'));
  }, [allRows, enhanced, category]);

  const filtered = useMemo(() => {
    if (enhanced) {
      const s = kwStyle.trim().toLowerCase();
      const c = kwCode.trim().toLowerCase();
      const u = kwSupplier.trim().toLowerCase();
      const n = kwName.trim().toLowerCase();
      return rows.filter(r =>
        (!s || String(r.style || '').toLowerCase().includes(s)) &&
        (!c || String(r.code || '').toLowerCase().includes(c)) &&
        (!u || String(r.supplier || '').toLowerCase().includes(u)) &&
        (!n || String(r.name || '').toLowerCase().includes(n)));
    }
    const kw = search.trim().toLowerCase();
    if (!kw) return rows;
    return rows.filter(r => `${r.code}${r.name}${r.style}`.toLowerCase().includes(kw));
  }, [rows, search, enhanced, kwStyle, kwCode, kwSupplier, kwName]);

  const toggleRow = (key: string) => {
    if (selected.includes(key)) setSelected(selected.filter(k => k !== key));
    else setSelected([...selected, key]);
  };

  const handleOk = () => {
    if (!enhanced) { onOk(); return; }
    // 切换数据源后旧勾选可能不在当前列表：回退为仅带编码的行，由调用方按主数据补全
    const byKey = new Map(allRows.map(r => [r.key, r] as [string, ProductPickRow]));
    onOk(selected.map(k => byKey.get(k) || { key: k, code: k, name: '', style: '' }));
  };

  // 当前页签无数据时提示另一分类条数，避免用户误判为「没有关联商品列表」
  const emptyText = !enhanced ? '暂无商品'
    : loading ? '商品列表加载中…'
      : rows.length === 0
        ? (category === 'finished'
          ? `暂无成品${catCounts.raw ? `，原材料分类共 ${catCounts.raw} 条` : ''}`
          : `暂无原材料${catCounts.finished ? `，成品分类共 ${catCounts.finished} 条` : ''}`)
        : '无匹配结果，请调整搜索条件';

  return (
    <Modal title={title} open={open} onCancel={onClose} onOk={handleOk} okText="确定" cancelText="取消"
      width={enhanced ? 1000 : 600} zIndex={1200}>
      {enhanced && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
          <Segmented value={category} onChange={v => setCategory(v as PickCategory)}
            options={[
              { label: `成品（${catCounts.finished}）`, value: 'finished' },
              { label: `原材料（${catCounts.raw}）`, value: 'raw' },
            ]} />
          <span style={{ fontSize: 12, color: '#888' }}>已选 {selected.length} 项，点击行即可勾选</span>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
        {enhanced ? (
          <>
            <Input placeholder="搜索款式编码" allowClear prefix={<SearchOutlined style={{ color: '#b0bec5' }} />}
              value={kwStyle} onChange={e => setKwStyle(e.target.value)} style={{ width: 160 }} />
            <Input placeholder="搜索商品编码" allowClear prefix={<SearchOutlined style={{ color: '#b0bec5' }} />}
              value={kwCode} onChange={e => setKwCode(e.target.value)} style={{ width: 180 }} />
            <Input placeholder="搜索供应商" allowClear prefix={<SearchOutlined style={{ color: '#b0bec5' }} />}
              value={kwSupplier} onChange={e => setKwSupplier(e.target.value)} style={{ width: 160 }} />
            <Input placeholder="搜索商品简称" allowClear prefix={<SearchOutlined style={{ color: '#b0bec5' }} />}
              value={kwName} onChange={e => setKwName(e.target.value)} style={{ width: 160 }} />
          </>
        ) : (
          <Input placeholder="搜索编码/名称" allowClear prefix={<SearchOutlined style={{ color: '#b0bec5' }} />}
            value={search} onChange={e => setSearch(e.target.value)} style={{ flex: 1 }} />
        )}
        {supplierUsername && (
          <Button size="small" type={useSupplier ? 'primary' : 'default'} icon={<ShopOutlined />}
            onClick={() => { const next = !useSupplier; setUseSupplier(next); if (onSourceChange) onSourceChange(next ? 'supplier' : 'own'); }}>
            {useSupplier ? '本方商品' : '供应商货品'}
          </Button>
        )}
      </div>
      <Table size="small" bordered rowKey="key" loading={enhanced ? loading : false}
        pagination={{ defaultPageSize: 20, pageSizeOptions: ['20', '50', '100'], showSizeChanger: true, size: 'small', showTotal: t => `共 ${t} 条` }}
        scroll={{ y: enhanced ? 700 : 780 }}
        dataSource={filtered}
        onRow={enhanced ? (record: ProductPickRow) => ({
          style: { cursor: 'pointer' },
          // 勾选列内点击交由 checkbox 本身处理，避免与整行点击叠加抵消
          onClick: (e: any) => {
            const t = e && e.target;
            if (t && t.closest && t.closest('.ant-table-selection-column')) return;
            toggleRow(record.key);
          },
        }) : undefined}
        rowSelection={{ type: 'checkbox', columnWidth: 44, preserveSelectedRowKeys: true, selectedRowKeys: selected, onChange: keys => setSelected(keys as string[]) }}
        columns={enhanced ? [
          { title: '商品编码', dataIndex: 'code', key: 'code', width: 160 },
          { title: '商品简称', dataIndex: 'name', key: 'name', width: 150 },
          { title: '款式编码', dataIndex: 'style', key: 'style', width: 120 },
          { title: '供应商', dataIndex: 'supplier', key: 'supplier', width: 130, render: (v: string) => v || '-' },
          { title: '成本价', dataIndex: 'cost', key: 'cost', width: 90, align: 'right' as const, render: (v: number) => (Number(v) || 0).toFixed(2) },
          { title: '单位', dataIndex: 'unit', key: 'unit', width: 70, align: 'center' as const, render: (v: string) => v || '-' },
        ] : mode === 'code' ? [
          { title: '商品编码', dataIndex: 'code', key: 'code' },
          { title: '商品简称', dataIndex: 'name', key: 'name' },
          { title: '款式编码', dataIndex: 'style', key: 'style' },
        ] : [
          { title: '款式编码', dataIndex: 'code', key: 'code' },
          { title: '示例商品', dataIndex: 'name', key: 'name' },
        ]}
        locale={{ emptyText }}
      />
    </Modal>
  );
};

export default ProductPickModal;
