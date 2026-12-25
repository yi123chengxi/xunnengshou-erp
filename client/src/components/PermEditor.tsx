/**
 * PERM_V2 三态权限编辑器（左菜单 + 右明细布局）
 * 左侧：系统菜单列表（按平台分组）；点击菜单后右侧展示该菜单的：
 *   ① 菜单进入权限（菜单点）② 按键权限（功能点 fn）③ 字段权限（字段点 field，查看/编辑双控）
 * 三态语义：允许/继承/禁止（inherit=不写入，沿 用户>分组>角色>默认 解析链下坠）
 * 供 角色管理 / 账号管理（个人覆写） / 账号管理（分组权限） 三入口复用
 * value: Record<pointKey, 'allow'|'deny'|'inherit'>
 */
import React, { useMemo, useState } from 'react';
import { Radio, Input, Space, Button, Tag, Typography, Empty, Checkbox, Dropdown } from 'antd';
import {
  SearchOutlined, AppstoreOutlined, SettingOutlined, DownOutlined, RightOutlined,
} from '@ant-design/icons';
import {
  PermScope, PermTri, menuGroupsOf, menuKeysOf, menuLabelOf,
  FN_ACTION_LABEL, FIELD_POINTS, FN_POINTS,
} from '../config/permRegistry';

const { Text } = Typography;

const SCOPE_LABEL: Record<PermScope, string> = {
  supplier: '供应商后台', purchaser: '采购商平台', factory: '加工厂平台', dev: '开发者后台',
};

interface Props {
  scopes: PermScope[];
  value: Record<string, PermTri>;
  onChange: (next: Record<string, PermTri>) => void;
  /** 菜单级授权清单（复选框勾选集）：传入时左侧供应商菜单前显示复选框，
   * 取代原“独立权限配置”区域（角色预设基础上额外追加，仅对该账号生效） */
  pageChecks?: string[];
  onPageChecksChange?: (next: string[]) => void;
  /** 分组权限模式：左侧每个菜单前显示复选框，直接映射三态——
   * 勾选=allow（组内成员拥有该页面权限）、取消勾选=deny（隐藏该页面）；未操作=继承（默认显示勾选） */
  menuCheckTri?: boolean;
  /** 当前角色预设已覆盖的菜单点（getMergedPermissions(roles) 结果）。
   * 传入时供应商菜单复选框按「实际生效值」回显（角色预设 ∪ 独立权限），
   * 取消勾选一个由角色预设带来的菜单时会写入显式 deny 覆写。
   * 背景：legacy 层是并集语义（角色 ∪ customPermissions），仅从独立权限清单里删除
   * 根本删不掉角色预设的菜单，用户取消勾选后子账号照样能看到该菜单——又一个「改了没生效」。 */
  rolePresetKeys?: string[];
  /** 上层（账号编辑时为所属分组）的三态权限；仅用于界面回显，不写入个人覆写。 */
  inheritedValue?: Record<string, PermTri>;
}

const STATE_META: Record<PermTri, { label: string; color: string; border: string; bg: string }> = {
  allow: { label: '允许', color: '#52c41a', border: '#b7eb8f', bg: '#f6ffed' },
  deny: { label: '禁止', color: '#ff4d4f', border: '#ffccc7', bg: '#fff2f0' },
  inherit: { label: '默认', color: '#8c8c8c', border: '#d9d9d9', bg: '#fafafa' },
};

const StateBadge: React.FC<{ value?: PermTri }> = ({ value }) => {
  const state = STATE_META[value || 'inherit'];
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: state.color, fontSize: 12, whiteSpace: 'nowrap' }}>
      <span style={{
        width: value === 'inherit' || !value ? 8 : 9,
        height: value === 'inherit' || !value ? 8 : 9,
        borderRadius: '50%',
        border: `2px solid ${state.color}`,
        background: value === 'inherit' || !value ? '#fff' : state.color,
        display: 'inline-block',
      }} />
      {state.label}
    </span>
  );
};

/** 聚水潭式紧凑权限控件：平时显示“允许/禁止/默认”，点击当前项后在原位展开选择。 */
const TriStatePicker: React.FC<{ value?: PermTri; onChange: (v: PermTri) => void }> = ({ value, onChange }) => {
  const [open, setOpen] = useState(false);
  const current = value || 'inherit';
  const meta = STATE_META[current];
  if (open) {
    return (
      <span onClick={e => e.stopPropagation()} style={{ display: 'inline-flex', alignItems: 'center' }}>
        <Radio.Group
          size="small"
          value={current}
          optionType="button"
          buttonStyle="solid"
          onChange={e => {
            onChange(e.target.value as PermTri);
            setOpen(false);
          }}
          options={[
            { label: '允许', value: 'allow' },
            { label: '禁止', value: 'deny' },
            { label: '默认', value: 'inherit' },
          ]}
        />
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={e => { e.stopPropagation(); setOpen(true); }}
      title="点击设置允许、禁止或继承默认权限"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 7px',
        borderRadius: 12, border: `1px solid ${meta.border}`, background: meta.bg,
        color: meta.color, fontSize: 12, lineHeight: '20px', cursor: 'pointer', whiteSpace: 'nowrap',
      }}
    >
      <StateBadge value={current} />
    </button>
  );
};

const PermEditor: React.FC<Props> = ({ scopes, value, onChange, pageChecks, onPageChecksChange, menuCheckTri, rolePresetKeys, inheritedValue }) => {
  const [search, setSearch] = useState('');
  const [activeScope, setActiveScope] = useState<PermScope>(scopes[0] || 'supplier');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const currentScope = scopes.includes(activeScope) ? activeScope : (scopes[0] || 'supplier');
  const scopeMenuKeys = useMemo(() => menuKeysOf(currentScope), [currentScope]);
  const [selMenu, setSelMenu] = useState<string>(scopeMenuKeys[0] || '');
  const activeMenu = scopeMenuKeys.includes(selMenu) ? selMenu : (scopeMenuKeys[0] || '');

  // 菜单级复选框：供应商菜单点走 legacy 白名单（pageChecks，勾选=追加授权）；
  // 采购商/加工厂菜单点默认放行，复选框映射三态覆写（取消勾选=写入 deny 隐藏，勾选=恢复继承）
  // 分组模式（menuCheckTri）：全平台菜单复选框直接映射三态（勾选=allow 拥有页面权限，取消=deny 隐藏）
  const showPageChecks = menuCheckTri || (pageChecks !== undefined && !!onPageChecksChange);
  const effectiveTri = (key: string): PermTri => value[key] || inheritedValue?.[key] || 'inherit';
  const inRolePreset = (key: string): boolean => !!rolePresetKeys && rolePresetKeys.includes(key);
  const togglePage = (key: string, checked: boolean) => {
    const cur = new Set(pageChecks || []);
    if (checked) cur.add(key); else cur.delete(key);
    onPageChecksChange?.(Array.from(cur));
    // 取消勾选角色预设已覆盖的菜单：并集语义下光删独立权限无效，必须写显式 deny；
    // 重新勾选则清除 deny，回到继承链
    if (checked) {
      if (inheritedValue?.[key] === 'deny') set(key, 'allow');
      else if ((rolePresetKeys && inRolePreset(key)) || inheritedValue?.[key] === 'allow' || value[key] === 'deny') {
        set(key, 'inherit');
      }
    } else if ((rolePresetKeys && inRolePreset(key)) || inheritedValue?.[key] === 'allow' || value[key] === 'allow') {
      set(key, 'deny');
    }
  };
  const toggleGroupPages = (keys: string[], checked: boolean) => {
    const cur = new Set(pageChecks || []);
    keys.forEach(k => { if (checked) cur.add(k); else cur.delete(k); });
    onPageChecksChange?.(Array.from(cur));
    if (rolePresetKeys || inheritedValue) {
      const next = { ...value };
      keys.forEach(k => {
        const inherited = inheritedValue?.[k];
        if (checked) {
          if (inherited === 'deny') next[k] = 'allow';
          else if (inRolePreset(k) || inherited === 'allow' || value[k] === 'deny') delete next[k];
        } else if (inRolePreset(k) || inherited === 'allow' || value[k] === 'allow') {
          next[k] = 'deny';
        }
      });
      onChange(next);
    }
  };
  const isPageChecked = (scope: PermScope, key: string): boolean => {
    if (menuCheckTri) return value[key] !== 'deny';
    const inherited = inheritedValue?.[key];
    if (scope === 'supplier') {
      // 有角色预设清单时按实际生效值回显（否则用户看到“未勾选”但菜单仍可见）
      const effective = value[key] === 'allow' || (rolePresetKeys
        ? rolePresetKeys.includes(key) || (pageChecks || []).includes(key)
        : (pageChecks || []).includes(key));
      return effective && (value[key] || inherited || 'inherit') !== 'deny';
    }
    return effectiveTri(key) !== 'deny';
  };
  const togglePageByScope = (scope: PermScope, key: string, checked: boolean) => {
    if (menuCheckTri) { set(key, checked ? 'allow' : 'deny'); return; }
    if (scope === 'supplier') togglePage(key, checked);
    else set(key, checked ? (inheritedValue?.[key] === 'allow' ? 'inherit' : 'allow') : 'deny');
  };
  const toggleGroupPagesByScope = (scope: PermScope, keys: string[], checked: boolean) => {
    if (menuCheckTri) { batch(keys, checked ? 'allow' : 'deny'); return; }
    if (scope === 'supplier') toggleGroupPages(keys, checked);
    else {
      const next = { ...value };
      keys.forEach(k => {
        if (!checked) next[k] = 'deny';
        else if (inheritedValue?.[k] === 'allow') delete next[k];
        else next[k] = 'allow';
      });
      onChange(next);
    }
  };

  const set = (key: string, tri: PermTri) => {
    const next = { ...value };
    if (tri === 'inherit' || tri === inheritedValue?.[key]) delete next[key];
    else next[key] = tri;
    onChange(next);
  };
  const batch = (keys: string[], tri: PermTri) => {
    const next = { ...value };
    keys.forEach(k => { if (tri === 'inherit') delete next[k]; else next[k] = tri; });
    onChange(next);
  };

  const kw = search.trim().toLowerCase();
  const totalSet = Object.keys(value).filter(k => value[k] && value[k] !== 'inherit').length;

  // 每个菜单的已显式设置数（菜单点 + fn + field）
  const setCountOf = (mk: string): number => Object.keys(value).filter(k =>
    value[k] && value[k] !== 'inherit' && (k === mk || k.startsWith(`fn:${mk}:`) || k.startsWith(`field:${mk}:`))).length;

  // 当前菜单的字段点（按 group=页面 分组）
  const fieldGroups = useMemo(() => {
    const pts = FIELD_POINTS.filter(p => p.key.startsWith(`field:${activeMenu}:`));
    const map = new Map<string, typeof pts>();
    pts.forEach(p => {
      const arr = map.get(p.group) || [];
      arr.push(p);
      map.set(p.group, arr);
    });
    return Array.from(map.entries());
  }, [activeMenu]);

  const fnRows = useMemo(() => FN_POINTS
    .filter(p => p.key.startsWith(`fn:${activeMenu}:`))
    .map(p => ({ action: p.key.slice(`fn:${activeMenu}:`.length), key: p.key, label: p.label })), [activeMenu]);
  const hasFnPoints = fnRows.length > 0;
  const menuGroups = menuGroupsOf(currentScope);
  const allGroupIds = menuGroups.map(g => `${currentScope}:${g.key}`);
  const toggleGroupCollapsed = (groupId: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
      return next;
    });
  };
  const batchMenuItems = (keys: string[]) => ({
    items: [
      { key: 'allow', label: '全部允许' },
      { key: 'deny', label: '全部禁止' },
      { key: 'inherit', label: '全部默认/继承' },
    ],
    onClick: ({ key }: { key: string }) => batch(keys, key as PermTri),
  });

  return (
    <div style={{ fontSize: 13 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <Space size={8}>
          <Text strong>菜单权限</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>权限优先级：用户 &gt; 用户组 &gt; 角色</Text>
        </Space>
        <Text type="secondary" style={{ fontSize: 12 }}>已显式设置 {totalSet} 项</Text>
      </div>
      <div style={{
        padding: '8px 10px', background: '#e6f4ff', border: '1px solid #91caff',
        borderRadius: 6, color: '#0958d9', fontSize: 12, marginBottom: 10,
      }}>
        默认表示继承用户组和角色的菜单权限（红色代表禁止、绿色代表允许）
      </div>
      {scopes.length > 1 && (
        <div style={{ display: 'flex', gap: 4, borderBottom: '1px solid #f0f0f0', marginBottom: 10 }}>
          {scopes.map(scope => {
            const active = scope === currentScope;
            return (
              <button
                key={scope}
                type="button"
                onClick={() => {
                  setActiveScope(scope);
                  setSelMenu(menuKeysOf(scope)[0] || '');
                }}
                style={{
                  border: 'none', background: 'transparent', padding: '6px 14px', cursor: 'pointer',
                  color: active ? PRIMARY_BLUE : '#666', fontWeight: active ? 700 : 400,
                  borderBottom: active ? `2px solid ${PRIMARY_BLUE}` : '2px solid transparent',
                }}
              >
                {SCOPE_LABEL[scope]}
              </button>
            );
          })}
        </div>
      )}
      <div style={{ display: 'flex', gap: 12, border: '1px solid #f0f0f0', borderRadius: 8, overflow: 'hidden', background: '#fff' }}>
        {/* 左侧：平台菜单树 */}
        <div style={{ width: 270, flexShrink: 0, borderRight: '1px solid #f0f0f0', background: '#fafcfd', maxHeight: 500, display: 'flex', flexDirection: 'column' }}>
          <div style={{ padding: '8px 8px 6px', borderBottom: '1px solid #f0f0f0', display: 'flex', gap: 6, alignItems: 'center' }}>
            <Input
              allowClear
              size="small"
              prefix={<SearchOutlined />}
              placeholder="搜索菜单"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
            <Button
              size="small"
              type="text"
              title="全部展开"
              icon={<DownOutlined />}
              onClick={() => setCollapsedGroups(new Set())}
            />
            <Button
              size="small"
              type="text"
              title="全部收起"
              icon={<RightOutlined />}
              onClick={() => setCollapsedGroups(new Set(allGroupIds))}
            />
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {menuGroups.map(g => {
              const items = g.items.filter(i => !kw || i.label.toLowerCase().includes(kw) || i.key.toLowerCase().includes(kw));
              if (kw && items.length === 0) return null;
              const groupId = `${currentScope}:${g.key}`;
              const collapsed = collapsedGroups.has(groupId);
              const groupKeys = g.items.map(i => i.key);
              const checkedCount = showPageChecks ? groupKeys.filter(k => isPageChecked(currentScope, k)).length : 0;
              return (
                <div key={groupId}>
                  <div style={{
                    padding: '7px 10px', background: '#f0f5ff', color: '#1d39c4', fontSize: 12,
                    fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer',
                  }} onClick={() => toggleGroupCollapsed(groupId)}>
                    {collapsed ? <RightOutlined style={{ fontSize: 10 }} /> : <DownOutlined style={{ fontSize: 10 }} />}
                    {showPageChecks && (
                      <span onClick={e => e.stopPropagation()}>
                        <Checkbox
                          checked={checkedCount === groupKeys.length && groupKeys.length > 0}
                          indeterminate={checkedCount > 0 && checkedCount < groupKeys.length}
                          onChange={e => toggleGroupPagesByScope(currentScope, groupKeys, e.target.checked)}
                        />
                      </span>
                    )}
                    <span style={{ flex: 1 }}>{g.label}</span>
                    {showPageChecks && <Text type="secondary" style={{ fontSize: 11 }}>{checkedCount}/{groupKeys.length}</Text>}
                  </div>
                  {!collapsed && items.map(i => {
                    const cnt = setCountOf(i.key);
                    const active = i.key === activeMenu;
                    return (
                      <div
                        key={i.key}
                        onClick={() => setSelMenu(i.key)}
                        style={{
                          padding: '7px 10px 7px 28px', cursor: 'pointer', fontSize: 13,
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6,
                          background: active ? '#e6f4ff' : 'transparent',
                          borderLeft: active ? `3px solid ${PRIMARY_BLUE}` : '3px solid transparent',
                          color: active ? PRIMARY_BLUE : undefined, fontWeight: active ? 600 : 400,
                        }}
                      >
                        <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                          {showPageChecks && (
                            <span onClick={e => e.stopPropagation()}>
                              <Checkbox checked={isPageChecked(currentScope, i.key)} onChange={e => togglePageByScope(currentScope, i.key, e.target.checked)} />
                            </span>
                          )}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{i.label}</span>
                        </span>
                        <Space size={4}>
                          {cnt > 0 && <Tag color="orange" style={{ marginRight: 0, fontSize: 11 }}>{cnt}</Tag>}
                          <StateBadge value={effectiveTri(i.key)} />
                        </Space>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>

        {/* 右侧：当前页面功能与字段权限 */}
        <div style={{ flex: 1, minWidth: 0, maxHeight: 500, overflowY: 'auto', padding: '8px 10px 12px' }}>
          {!activeMenu ? <Empty description="无菜单点" /> : (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <Space size={8}>
                  <AppstoreOutlined style={{ color: PRIMARY_BLUE }} />
                  <Text strong>{menuLabelOf(currentScope, activeMenu)}功能权限</Text>
                </Space>
                <Dropdown trigger={['click']} menu={batchMenuItems([activeMenu, ...fnRows.map(r => r.key)])}>
                  <Button size="small" type="text" icon={<SettingOutlined />} title="批量设置当前页面功能权限" />
                </Dropdown>
              </div>
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                padding: '7px 10px', border: '1px solid #f0f0f0', borderRadius: 6, marginBottom: 6,
                background: '#fcfcfc',
              }}>
                <Text strong>进入页面</Text>
                <TriStatePicker value={effectiveTri(activeMenu)} onChange={v => set(activeMenu, v)} />
              </div>
              {hasFnPoints ? fnRows.map(r => (
                <div
                  key={r.key}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                    minHeight: 32, padding: '4px 10px', borderBottom: '1px solid #f5f5f5',
                  }}
                >
                  <Text style={{ fontSize: 13 }}>{FN_ACTION_LABEL[r.action as keyof typeof FN_ACTION_LABEL] || r.label}</Text>
                  <TriStatePicker value={effectiveTri(r.key)} onChange={v => set(r.key, v)} />
                </div>
              )) : <Text type="secondary" style={{ fontSize: 12 }}>该菜单暂无功能权限点</Text>}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, marginBottom: 6 }}>
                <Space size={8}>
                  <Text strong>字段权限</Text>
                  <Text type="secondary" style={{ fontSize: 11 }}>查看=列/表单可见；编辑=表单可修改</Text>
                </Space>
                <Dropdown
                  trigger={['click']}
                  menu={batchMenuItems(fieldGroups.flatMap(([, pts]) => pts.flatMap(p => [p.key])))}
                >
                  <Button size="small" type="text" icon={<SettingOutlined />} title="批量设置当前页面字段权限" />
                </Dropdown>
              </div>
              {fieldGroups.length === 0 ? (
                <Text type="secondary" style={{ fontSize: 12 }}>该菜单暂无字段权限点</Text>
              ) : fieldGroups.map(([group, pts]) => (
                <div key={group} style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, color: '#666', marginBottom: 4, fontWeight: 600 }}>{group}（{pts.length / 2} 字段）</div>
                  {pts.filter(p => p.key.endsWith(':view')).map(p => {
                    const dataIndex = p.key.slice(`field:${activeMenu}:`.length, -':view'.length);
                    const editKey = `field:${activeMenu}:${dataIndex}:edit`;
                    return (
                      <div
                        key={p.key}
                        style={{
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                          flexWrap: 'wrap', minHeight: 34, padding: '4px 10px', borderBottom: '1px solid #f5f5f5',
                        }}
                      >
                        <Text style={{ fontSize: 13 }} ellipsis={{ tooltip: dataIndex }}>{p.label.replace('·查看', '')}</Text>
                        <Space size={8}>
                          <Space size={4}>
                            <Text type="secondary" style={{ fontSize: 11 }}>查看</Text>
                            <TriStatePicker value={effectiveTri(p.key)} onChange={v => set(p.key, v)} />
                          </Space>
                          <Space size={4}>
                            <Text type="secondary" style={{ fontSize: 11 }}>编辑</Text>
                            <TriStatePicker value={effectiveTri(editKey)} onChange={v => set(editKey, v)} />
                          </Space>
                        </Space>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const PRIMARY_BLUE = '#1e4a7e';

export default PermEditor;
