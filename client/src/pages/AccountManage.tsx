import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import {
  Card, Row, Col, Typography, Table, Input, Select, Button,
  Space, Tag, message, Modal, Form, Drawer, Descriptions, Dropdown,
  Popconfirm, DatePicker, Badge, Tooltip, Checkbox, Divider, Upload, Alert,
} from 'antd';
import { reloadAfterPull, fetchServerDataset, flushDatasetUpload, flushDatasetUploadAsync, takeRegisteredUsersRejections } from '../utils/serverSync';
import { validatePassword } from '../utils/passwordPolicy';
import { validateTenantUsername } from '../utils/tenantUsername';
import { saveDataset } from '../utils/dataStore';
import { API_BASE } from '../utils/apiBase';
import { declareShrink } from '../utils/shrinkRegistry';
import { stampGroupChange } from '../utils/accountGroupStamp';
import { applyIfChanged } from '../utils/useDatasetSyncReload';
import {
  PlusOutlined,
  SearchOutlined,
  ReloadOutlined,
  ExportOutlined,
  UserOutlined,
  UserAddOutlined,
  EditOutlined,
  DeleteOutlined,
  EyeOutlined,
  KeyOutlined,
  LockOutlined,
  TeamOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  CopyOutlined,
  StopOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  WarningOutlined,
  InfoCircleOutlined,
  UploadOutlined,
  DownloadOutlined,
  MobileOutlined,
  DisconnectOutlined,
  MoreOutlined,
} from '@ant-design/icons';
import { useParams, useNavigate } from 'react-router-dom';
import { modules } from '../layouts/MainLayout';
import { getAllRoles, permissionModules, getMergedPermissions, getRolesStorageKey, loadPresetOverrides, savePresetOverride } from '../config/permissions';
import * as XLSX from 'xlsx';
import PermEditor from '../components/PermEditor';
import { loadUserPermOverrides, saveUserPermOverrides, clearUserPermOverrides, setPreviewUser, loadRolePermSettings, saveRolePermSettings } from '../utils/perm';
import { withPresetGroups, menuAllowSeed, presetGroupNames, accountManageDenySeed, denyAccountManageInPresets } from '../utils/presetGroups';
import type { PermTri } from '../config/permRegistry';
import type { ColumnsType } from 'antd/es/table';
import {
  effectiveGroupPermissions,
  mergeInheritedPermissions,
  switchInheritedPermissions,
} from '../utils/accountGroupPermissions';

const { Title, Text, Paragraph } = Typography;
const { Option } = Select;

const PRIMARY = '#1e4a7e';

// 解析真正的数据归属账号（如 parentAccount 链追溯到主账号）
const resolveDataOwner = (): string => {
  const isSub = localStorage.getItem('isSubAccount') === 'true';
  if (!isSub) return localStorage.getItem('username') || '';
  let parent = localStorage.getItem('parentAccount') || localStorage.getItem('username') || '';
  try {
    const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const visited = new Set<string>();
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const p = regUsers.find((u: any) => u.username === parent);
      if (!p || !p.isSubAccount) break;
      parent = p.parentAccount || '';
    }
  } catch { /* ignore */ }
  return parent;
};

// 主账号注册时的联系人（主账号姓名固定为该值，不可修改）
const getRegisteredContact = (): string => {
  try {
    const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    const owner = resolveDataOwner();
    const reg = regUsers.find((u: any) => u.username === owner && !u.isSubAccount) || regUsers.find((u: any) => u.username === owner);
    return reg?.contactPerson || '';
  } catch { return ''; }
};

// 账号数据 localStorage 持久化 key（按主账号隔离，子账号共享主账号数据）
const getAccountsStorageKey = () => 'accounts_' + resolveDataOwner();

// 从 localStorage 加载账号数据，无数据时用初始模拟数据
const loadAccountsFromStorage = (): AccountRecord[] => {
  try {
    const data = localStorage.getItem(getAccountsStorageKey());
    if (data) {
      const parsed = JSON.parse(data) as AccountRecord[];
      if (parsed.length > 0) return parsed;
    }
  } catch { /* ignore */ }
  return initialAccounts;
};

interface AccountRecord {
  key: string;
  id: string;
  username: string;
  displayName: string;
  role: string;
  roles: string[]; // 多角色数组
  customPermissions?: string[]; // 独立分配的权限
  accountType: string;
  status: string;
  date: string;
  lastLogin: string;
  remark: string;
  person: string;
  notificationBlocked?: boolean; // 屏蔽弹窗通知
  group?: string; // 所属部门（原“分组”）
  groupPermissions?: string[]; // 最近一次从所属分组继承的完整权限快照
  _groupTs?: number; // 分组变更版本戳（服务端据此拦住陈旧副本回滚分组，见 utils/accountGroupStamp）
  phone?: string; // 手机号码（可用于登录；同号多账号时禁用手机号登录）
}

/** registeredUsers 写入并同步上传：setItem 会经写入钩子推到服务端共享数据集。
 * 子账号会话也必须上传——子账号在「账号管理」新建的子账号若只落本机，
 * 其它浏览器拉不到注册表，登录时服务端也会判为「用户名或密码错误」。
 * 陈旧副本的回滚风险由服务端 mergeRegisteredUsersJson（行级并集 + _permTs 保护）兜底。 */
const persistRegisteredUsers = (list: any[]) => {
  const json = JSON.stringify(list);
  localStorage.setItem('registeredUsers', json);
  saveDataset('registeredUsers', json);
};

/** 读注册表里的账号行——菜单勾选（customPermissions）与角色（roles）的权威解析源。
 *  resolvePerm 的 legacy 白名单层读的就是这一份，所以上界面回显必须读同一份，
 *  否则会出现「账号列表行是旧副本 → 编辑弹窗永远显示修改前的勾选」。 */
const readRegisteredUserRow = (username: string): any | null => {
  try {
    const users: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
    return users.find((u: any) => u.username === username) || null;
  } catch { return null; }
};

/** 三态映射内容比对（键序无关）：用于保存后的回读校验 */
const samePermTriMap = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  return ka.every(k => a[k] === b[k]);
};

// 分组数据持久化
export interface GroupRecord {
  name: string;
  permissions: string[]; // 组权限列表（与个人权限叠加）
}

// 账号导入行（预览校验结果）
interface ImportAccountRow {
  rowNo: number;
  group: string;
  username: string;
  displayName: string;
  phone: string;
  password: string;
  remark: string;
  error: string;
}
const getGroupsStorageKey = () => 'account_groups_' + resolveDataOwner();
const loadGroups = (): GroupRecord[] => {
  try {
    const data = localStorage.getItem(getGroupsStorageKey());
    if (data) {
      const parsed = JSON.parse(data);
      // 向后兼容：旧数据为 string[]，迁移为 GroupRecord[]
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'string') {
        return (parsed as string[]).map(name => ({ name, permissions: [] }));
      }
      return parsed as GroupRecord[];
    }
  } catch { /* ignore */ }
  return [];
};
const saveGroups = (groups: GroupRecord[]) => {
  localStorage.setItem(getGroupsStorageKey(), JSON.stringify(groups));
};


// 初始账号数据（仅保留主账号，子账号由管理员手动创建）
const initialAccounts: AccountRecord[] = [
  { key: '1', id: 'ACC-001', username: 'admin', displayName: '系统管理员', role: 'super_admin', roles: [], accountType: '主账号', status: 'normal', date: '2024-01-01', lastLogin: '2024-06-26', remark: '系统超级管理员', person: '管理员' },
];

const roleOptions = [
  { label: '超级管理员', value: 'super_admin' },
  { label: '管理员', value: 'admin' },
  { label: '普通用户', value: 'user' },
  { label: '只读用户', value: 'viewer' },
];


const roleColorMap: Record<string, string> = {
  super_admin: 'red',
  admin: 'blue',
  user: 'green',
  viewer: 'default',
};

const roleLabelMap: Record<string, string> = {
  super_admin: '超级管理员',
  admin: '管理员',
  user: '普通用户',
  viewer: '只读用户',
};

// 独立权限选择器组件（最高权限编辑，可控制所有权限项包括角色预设）
const CustomPermSelector: React.FC<{
  value: string[];
  onChange: (perms: string[]) => void;
  roles: string[];
}> = ({ value, onChange, roles }) => {


  // 用 ref 跟踪最新 value，避免闭包问题
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  const allPerms = new Set(value);
  const rolePerms = new Set(getMergedPermissions(roles || []));

  const togglePerm = (permKey: string, checked: boolean) => {

    const current = new Set(valueRef.current);
    if (checked) current.add(permKey);
    else current.delete(permKey);
    const result = Array.from(current);

    onChangeRef.current(result);
  };

  const toggleModule = (modPerms: string[], checked: boolean) => {
    const current = new Set(valueRef.current);
    modPerms.forEach(p => {
      if (checked) current.add(p);
      else current.delete(p);
    });
    onChangeRef.current(Array.from(current));
  };

  return (
    <div>
      <Form.Item label="独立权限配置" style={{ marginBottom: 0 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          <SafetyCertificateOutlined style={{ marginRight: 4, color: '#1677ff' }} />
          此处配置具有最高优先级，可覆盖角色预设权限
        </Text>
      </Form.Item>
      {permissionModules.map(mod => {
        const modPerms = mod.children.map(c => `${mod.key}/${c.key}`);
        const checkedCount = modPerms.filter(p => allPerms.has(p)).length;
        const allChecked = checkedCount === modPerms.length && modPerms.length > 0;
        const someChecked = checkedCount > 0 && checkedCount < modPerms.length;
        return (
          <div key={mod.key} style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
              <Checkbox
                checked={allChecked}
                indeterminate={someChecked}
                onChange={(e) => toggleModule(modPerms, e.target.checked)}
              >
                <Text strong style={{ fontSize: 13 }}>{mod.label}</Text>
              </Checkbox>
              <Tag color="blue" style={{ marginLeft: 6 }}>{modPerms.length}</Tag>
            </div>
            <Row gutter={[8, 4]} style={{ marginLeft: 24 }}>
              {mod.children.map(child => {
                const permKey = `${mod.key}/${child.key}`;
                const isChecked = allPerms.has(permKey);
                const isFromRole = rolePerms.has(permKey);
                return (
                  <Col span={8} key={permKey}>
                    <Checkbox
                      checked={isChecked}
                      onChange={(e) => togglePerm(permKey, e.target.checked)}
                    >
                      {child.label}
                      {isFromRole && <Tag color="processing" style={{ fontSize: 10, marginLeft: 4, lineHeight: '16px', padding: '0 4px' }}>预设</Tag>}
                    </Checkbox>
                  </Col>
                );
              })}
            </Row>
            <Divider style={{ margin: '6px 0' }} />
          </div>
        );
      })}
    </div>
  );
};

const AccountManage: React.FC = () => {
  const { moduleKey = 'settings', childKey = 'account-manage' } = useParams<{ moduleKey: string; childKey: string }>();
  const navigate = useNavigate();

  const [dataSource, setDataSource] = useState<AccountRecord[]>(loadAccountsFromStorage);
  const [searchText, setSearchText] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [roleFilter, setRoleFilter] = useState<string>('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);

  // 分组管理
  const [groups, setGroups] = useState<GroupRecord[]>(loadGroups);
  const [permRevision, setPermRevision] = useState(0);
  const [selectedGroup, setSelectedGroup] = useState<string>(''); // '' = 全部
  const [groupModalVisible, setGroupModalVisible] = useState(false);
  const [groupForm] = Form.useForm();
  const [editingGroup, setEditingGroup] = useState<string>(''); // 编辑中的旧分组名
  const [groupPerms, setGroupPerms] = useState<string[]>([]); // 当前编辑分组的权限
  const [groupPermDraft, setGroupPermDraft] = useState<Record<string, PermTri>>({}); // 分组三态权限草稿（与个人同编辑器）

  // 登录日志弹窗
  const [logVisible, setLogVisible] = useState(false);
  const [loginLogs, setLoginLogs] = useState<any[]>([]);

  const handleViewLogs = useCallback(() => {
    try {
      const logs = JSON.parse(localStorage.getItem('login_audit_log') || '[]');
      setLoginLogs(logs);
    } catch { setLoginLogs([]); }
    setLogVisible(true);
  }, []);

  const handleClearLogs = useCallback(() => {
    Modal.confirm({
      title: '确认清除',
      content: '确定要清除所有登录日志吗',
      okText: '确定',
      cancelText: '取消',
      onOk: () => {
        localStorage.removeItem('login_audit_log');
        setLoginLogs([]);
        message.success('登录日志已清除');
      },
    });
  }, []);

  // 详情抽屉
  const [detailVisible, setDetailVisible] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<AccountRecord | null>(null);

  // 编辑模态框
  const [editVisible, setEditVisible] = useState(false);
  const [editForm] = Form.useForm();

  // 新增子账号模态框
  const [addVisible, setAddVisible] = useState(false);
  const [addForm] = Form.useForm();

  // 重置密码模态框
  const [pwdVisible, setPwdVisible] = useState(false);
  const [pwdForm] = Form.useForm();
  const [pwdAccount, setPwdAccount] = useState<AccountRecord | null>(null);

  // 权限展开状态（新建子账号弹窗的独立权限配置）
  const [addPermExpanded, setAddPermExpanded] = useState(false);
  // PERM_V2 个人三态覆写草稿
  const [overrideDraft, setOverrideDraft] = useState<Record<string, PermTri>>({});

  // 权限数据（完全由组件状态管理，不依赖 Form
  const [editPerms, setEditPerms] = useState<string[]>([]);
  const editPermsRef = React.useRef<string[]>([]);
  const editGroupPermsRef = React.useRef<string[]>([]);
  const [addPerms, setAddPerms] = useState<string[]>([]);
  const addPermsRef = React.useRef<string[]>([]);
  const addGroupPermsRef = React.useRef<string[]>([]); // 新建窗自动继承的部门权限快照（切换部门时替换赋
  const copyFromRef = React.useRef<string>(''); // 复制建号源账号 username

  // 使用 Form.useWatch 获取当前角色（用于传递给权限选择器）
  // 编辑弹窗当前角色的预设菜单清单：传给 PermEditor 后，供应商菜单复选框按
  // 「角色预设 ∪ 独立权限」的实际生效值回显，取消勾选角色预设菜单时写显式 deny
  const editWatchedRoles: string[] = Form.useWatch('roles', editForm) || [];
  const editWatchedGroup: string = Form.useWatch('group', editForm) || selectedRecord?.group || '';
  const editRolePresetKeys = useMemo(
    () => (editWatchedRoles.length ? getMergedPermissions(editWatchedRoles) : []),
    [editWatchedRoles]
  );
  const editGroupBaseValue = useMemo(
    () => loadRolePermSettings()[`__group__${editWatchedGroup}`] || {},
    [editWatchedGroup, groups, permRevision],
  );

  // 同步 ref 到 state
  const updateEditPerms = (perms: string[]) => {

    editPermsRef.current = perms;
    setEditPerms(perms);
  };
  const updateAddPerms = (perms: string[]) => {
    addPermsRef.current = perms;
    setAddPerms(perms);
  };

  // 数据变化时自动持久化到 localStorage
  // 内容相同不重复写入：写入钩子会上传服务端并广播，而拉取落地也会触发重载，
  // 无差异写入会让两个浏览器之间来回镜像（隐患：同步事件风暴）
  useEffect(() => {
    const json = JSON.stringify(dataSource);
    try {
      const stored = localStorage.getItem(getAccountsStorageKey());
      if (stored === json) return;
      // 本地还没有账号存储时（首次打开 / 云端尚未拉到）内存里只是 initialAccounts 演示行，
      // 直接上传会把其他浏览器已经建好的账号列表整键覆盖掉
      if (!stored && json === JSON.stringify(initialAccounts)) return;
    } catch { /* ignore */ }
    localStorage.setItem(getAccountsStorageKey(), json);
  }, [dataSource]);

  // 账号列表唯一写入口：先同步落盘、再更新内存态。
  // 【为什么必须这个顺序】本组件同时挂着「perm-changed / storage / sync-data-updated / focus
  //  → 从 localStorage 重读并覆盖 dataSource」的跨端 reload 监听，而保存链路里的
  //  saveUserPermOverrides / saveRolePermSettings / persistRegisteredUsers 都会同步广播这些事件。
  //  旧写法是「setDataSource(带副作用的 updater) → 广播事件 → 靠 useEffect 才写盘」：
  //  React 18 会把同一批次内的 setState 延后到微任务结束才结算，事件却在这行代码之后立即同步触发，
  //  reload 读到的是「还没落盘的旧快照」，紧随其后的第二个 setState 就把刚编辑的结果整体覆盖回旧值，
  //  随后的持久化 effect 又因内容相同直接跳过——用户看到的就是「提示保存成功，重开编辑毫无变化」。
  //  现在落盘在前：事件触发的 reload 回读到的必然是新值，覆盖变成幂等。
  const dataSourceRef = useRef<AccountRecord[]>(dataSource);
  useEffect(() => { dataSourceRef.current = dataSource; }, [dataSource]);
  const commitRows = useCallback((rows: AccountRecord[]): boolean => {
    // 分组真正变化的行在此统一打 _groupTs（本页是 accounts_ 的唯一写入口）：
    // 陈旧浏览器整表上传时，服务端 protectStaleGroup 靠这个戳认出「你这份分组比我旧」，
    // 只回保分组字段，避免登录/自愈等无关写入把刚改好的分组盖回去
    const next = stampGroupChange(dataSourceRef.current, rows);
    const json = JSON.stringify(next);
    try { localStorage.setItem(getAccountsStorageKey(), json); } catch { /* 配额满/隐私模式：下面回读校验会给出明确报错 */ }
    let stored: string | null = null;
    try { stored = localStorage.getItem(getAccountsStorageKey()); } catch { stored = null; }
    if (stored !== json) return false;
    dataSourceRef.current = next;
    setDataSource(next);
    return true;
  }, []);

  // 预设分组：按角色管理的预设角色补同名同权限分组（幂等：只补缺失的），并同时写入
  // 分组三态设置（菜单点→allow，再叠加该角色已有三态），使分组层生效口径与预设角色一致。
  // 新增子账号窗口移除「权限角色」后，分组是子账号唯一的预设权限载体。
  useEffect(() => {
    try {
      const roles = getAllRoles();
      const { groups: merged, added } = withPresetGroups(loadGroups(), roles);
      if (added.length) {
        saveGroups(merged);
        const settingsAll = loadRolePermSettings();
        added.forEach(g => {
          const role = roles.find(r => r.isPreset && r.name === g.name);
          const roleTri = (role && role.key && settingsAll[role.key]) || {};
          // 预设不授予账号管理：三平台菜单点叠加 deny 种子（复选框未勾选）
          saveRolePermSettings(`__group__${g.name}`, { ...menuAllowSeed(g.permissions), ...roleTri, ...accountManageDenySeed() });
        });
        setGroups(merged);
      }
      // 预设取消账号管理勾选：存量一次性迁移（哨兵幂等；管理员此后显式改勾不会被回改）
      const base = getRolesStorageKey().slice('roles_'.length);
      const sentinel = `preset_acct_deny_rev_${base}`;
      if (localStorage.getItem(sentinel) !== '1') {
        const before = loadRolePermSettings();
        const groupsBefore = loadGroups();
        const overridesBefore = loadPresetOverrides();
        const patch = denyAccountManageInPresets(roles, before, groupsBefore, overridesBefore);
        if (patch.changed) {
          Object.keys(patch.settings).forEach(k => {
            if (JSON.stringify(patch.settings[k]) !== JSON.stringify(before[k])) {
              saveRolePermSettings(k, patch.settings[k] as Record<string, 'allow' | 'deny' | 'inherit'>);
            }
          });
          if (JSON.stringify(patch.groups) !== JSON.stringify(groupsBefore)) { saveGroups(patch.groups); setGroups(patch.groups); }
          patch.overrides.forEach((o, i) => {
            if (JSON.stringify(o) !== JSON.stringify(overridesBefore[i])) savePresetOverride(o.key, o.permissions);
          });
        }
        localStorage.setItem(sentinel, '1');
      }
    } catch { /* ignore */ }
  }, []);

  // 预设分组名集合（与预设角色一一对应：不可改名/删除，列表上打「预设」标）
  const presetGroupSet = useMemo(() => new Set(presetGroupNames(getAllRoles())), []);
  const permissionsOfGroup = useCallback((groupName: string): string[] => {
    if (!groupName) return [];
    const group = groups.find(g => g.name === groupName);
    const settings = loadRolePermSettings()[`__group__${groupName}`] || {};
    return effectiveGroupPermissions(group, settings);
  }, [groups, permRevision]);

  useEffect(() => {
    const bump = () => setPermRevision(v => v + 1);
    window.addEventListener('perm-changed', bump);
    return () => window.removeEventListener('perm-changed', bump);
  }, []);

  // 存量账号自愈：旧导入只保存了分组菜单点，缺少按钮/字段继承；
  // 进入页面后按当前分组完整权限重算，并把分组继承项单独记入 groupPermissions。
  useEffect(() => {
    let changed = false;
    const next = dataSourceRef.current.map(item => {
      const inherited = permissionsOfGroup(item.group || '');
      const previous: string[] = Array.isArray(item.groupPermissions)
        ? item.groupPermissions
        : inherited;
      const previousSet = new Set(previous);
      const own = (item.customPermissions || []).filter(key => !previousSet.has(key));
      const merged = mergeInheritedPermissions(own, inherited);
      if (
        JSON.stringify(merged) === JSON.stringify(item.customPermissions || [])
        && JSON.stringify(inherited) === JSON.stringify(item.groupPermissions || [])
      ) return item;
      changed = true;
      return { ...item, customPermissions: merged, groupPermissions: inherited };
    });
    if (changed) commitRows(next);
  }, [permissionsOfGroup, commitRows]);

  // 跨浏览器同步：其他浏览器/其他电脑改了账号、分组或子账号权限 → 自动刷新列表
  // （仅在存储里确实有数据时重载，避免回退到初始演示数据）
  useEffect(() => {
    const reload = () => {
      try {
        const raw = localStorage.getItem(getAccountsStorageKey());
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || parsed.length === 0) return;
        applyIfChanged(setDataSource, parsed as AccountRecord[]);
        applyIfChanged(setGroups, loadGroups());
      } catch { /* ignore */ }
    };
    const onStorage = (e: StorageEvent) => {
      const k = e.key || '';
      if (!k || k === getAccountsStorageKey() || k === getGroupsStorageKey() || k === 'registeredUsers') reload();
    };
    window.addEventListener('perm-changed', reload);
    window.addEventListener('storage', onStorage);
    // 服务端拉取落地 / 窗口重新可见时也要重读：storage 事件只在其他标签页写入时触发，
    // 同步拉取写本地走的是原生 setItem，不会通知本页，保活页面就会一直拿陈旧账号表回写
    window.addEventListener('sync-data-updated', reload);
    window.addEventListener('focus', reload);
    const onVisible = () => { if (document.visibilityState === 'visible') reload(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('perm-changed', reload);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('sync-data-updated', reload);
      window.removeEventListener('focus', reload);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // 自愈：历史上子账号会话的注册表写入被客户端拦截，新建的子账号只留在本机，
  // 其它浏览器看不到、服务端登录也判「用户名或密码错误」。进入账号管理时比对
  // 服务端注册表，把本地独有的账号补传一次（服务端按行并集，不会擦除他人记录）。
  useEffect(() => {
    const heal = async () => {
      try {
        const localRaw = localStorage.getItem('registeredUsers');
        if (!localRaw) return;
        const local: any[] = JSON.parse(localRaw);
        if (!Array.isArray(local) || local.length === 0) return;
        const rec = await fetchServerDataset('registeredUsers');
        if (!rec) return;
        const remote = JSON.parse(rec.json || '[]');
        const remoteNames = new Set(
          (Array.isArray(remote) ? remote : []).map((u: any) => String((u && u.username) || ''))
        );
        const missing = local.filter(u => u && u.username && !remoteNames.has(String(u.username)));
        if (missing.length === 0) return;
        flushDatasetUpload('registeredUsers', localRaw);
        message.info(`检测到 ${missing.length} 个账号尚未同步到云端，正在补传`);
      } catch { /* 服务端不可用：交给写入钩子/补传队列下次重试 */ }
    };
    void heal();
  }, []);

  // 存量幽灵账号清理（删除墓碑机制上线前删掉的账号，注册表里仍残留）：
  // 本租户子账号行只存在于 registeredUsers、不在账号列表 accounts_<主账号> 里 → 视为已删除的残留。
  // 两轮 10 分钟宽限：首次发现只打时间戳标记，下次进入仍孤儿且已过宽限才申报删除，
  // 避免误杀「刚在别的浏览器新建、两表写入存在瞬时差」的账号。
  // 申报后服务端会把它记入墓碑 sys_deleted_users，其他陈旧副本再也无法复活它。
  useEffect(() => {
    try {
      if (localStorage.getItem('isSubAccount') === 'true') return; // 账号列表仅管理端权威
      const accountsRaw = localStorage.getItem(getAccountsStorageKey());
      if (!accountsRaw) return; // 本地账号列表尚未建立（首次打开/云端未拉到）：无从判断孤儿
      const accounts: AccountRecord[] = JSON.parse(accountsRaw);
      if (!Array.isArray(accounts) || accounts.length === 0) return;
      const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      if (!Array.isArray(regUsers) || regUsers.length === 0) return;
      const owner = resolveDataOwner();
      if (!owner) return;
      const accountNames = new Set(accounts.map(a => String(a.username || '')));
      const MARK_PFX = 'orphan_reguser_mark_';
      const now = Date.now();
      const GRACE_MS = 10 * 60 * 1000;
      const orphanNames: string[] = [];
      regUsers.forEach((u: any) => {
        // 仅限本租户子账号行：主账号/其他租户行一概不碰，把误杀面压到最小
        if (!u || u.isSubAccount !== true) return;
        if (String(u.parentAccount || '') !== owner) return;
        const name = String(u.username || '');
        if (!name || accountNames.has(name)) return;
        orphanNames.push(name);
      });
      // 清理已不再是孤儿的旧标记（账号后来出现在列表里 → 撤销候选）
      const removeKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(MARK_PFX) && !orphanNames.includes(k.slice(MARK_PFX.length))) removeKeys.push(k);
      }
      removeKeys.forEach(k => { try { localStorage.removeItem(k); } catch { /* ignore */ } });
      const due = orphanNames.filter(name => {
        const firstSeen = Number(localStorage.getItem(MARK_PFX + name) || 0) || 0;
        if (!firstSeen) { try { localStorage.setItem(MARK_PFX + name, String(now)); } catch { /* ignore */ } return false; }
        return now - firstSeen >= GRACE_MS;
      });
      if (due.length === 0) return;
      const dueSet = new Set(due);
      const updated = regUsers.filter((u: any) => !(u && dueSet.has(String(u.username || ''))));
      if (updated.length === regUsers.length) return;
      // 与 handleDelete 同口径：先显式申报缩水，再写注册表（写入钩子携带 removedIds 上传）
      declareShrink('registeredUsers', due);
      persistRegisteredUsers(updated);
      due.forEach(name => {
        clearUserPermOverrides(name);
        try { localStorage.removeItem(MARK_PFX + name); } catch { /* ignore */ }
      });
      message.info(`已清理 ${due.length} 个已删除但注册表残留的账号：${due.join('、')}`);
    } catch { /* ignore */ }
  }, []);

  // 自动修正：主账号姓名固定为注册时的联系人（历史数据可能仍为“系统管理员”）
  useEffect(() => {
    const contact = getRegisteredContact();
    if (!contact) return;
    setDataSource(prev => {
      const changed = prev.some(a => a.accountType === '主账号' && a.displayName !== contact);
      if (!changed) return prev;
      return prev.map(a => (a.accountType === '主账号' ? { ...a, displayName: contact } : a));
    });
  }, []);

  // 自动修复：扫描 registeredUsers，修正所有子账号的 parentAccount 指向真正的主账号
  useEffect(() => {
    try {
      const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      let changed = false;
      regUsers.forEach((u: any) => {
        if (!u.isSubAccount || !u.parentAccount) return;
        let cur = u.parentAccount;
        const visited = new Set<string>();
        while (cur && !visited.has(cur)) {
          visited.add(cur);
          const p = regUsers.find((r: any) => r.username === cur);
          if (!p || !p.isSubAccount) break;
          cur = p.parentAccount || '';
        }
        if (cur && cur !== u.parentAccount) {
          u.parentAccount = cur;
          changed = true;
        }
      });
      if (changed) {
        persistRegisteredUsers(regUsers);
      }
    } catch { /* ignore */ }
  // eslint-disable-line
  }, []);

  // 筛选后的数据
  const filteredData = useMemo(() => {
    return dataSource.filter(item => {
      const matchSearch = !searchText ||
        item.username.toLowerCase().includes(searchText.toLowerCase()) ||
        item.displayName.includes(searchText) ||
        item.id.toLowerCase().includes(searchText.toLowerCase());
      const matchStatus = !statusFilter || item.status === statusFilter;
      const matchRole = !roleFilter || item.role === roleFilter;
      // 分组筛选：'' = 全部，__ungrouped__' = 未指定分组，其他 = 匹配分组名
      const matchGroup = !selectedGroup
        ? true
        : selectedGroup === '__ungrouped__'
          ? !item.group || item.group === ''
          : item.group === selectedGroup;
      return matchSearch && matchStatus && matchRole && matchGroup;
    });
  }, [dataSource, searchText, statusFilter, roleFilter, selectedGroup]);

  // 查看详情
  const handleView = useCallback((record: AccountRecord) => {
    setSelectedRecord(record);
    setDetailVisible(true);
  }, []);

  // 编辑账号
  const handleEdit = useCallback((record: AccountRecord) => {
    setSelectedRecord(record);
    // 回显单一权威源：菜单勾选优先取注册表（resolvePerm 解析的就是这一份），
    // 账号列表行仅作展示副本（历史缺陷：列表行被旧副本回灌后，重开弹窗永远显示修改前的勾选）
    const reg = readRegisteredUserRow(record.username);
    const regPerms: string[] | null = Array.isArray(reg?.customPermissions) ? reg.customPermissions : null;
    let initPerms = regPerms && regPerms.length > 0
      ? regPerms
      : (Array.isArray(record.customPermissions) && record.customPermissions.length > 0 ? record.customPermissions : []);
    // 两处都没独立权限时（从未单独勾过）退回角色预设合并值
    if (initPerms.length === 0 && record.roles && record.roles.length > 0) {
      initPerms = getMergedPermissions(record.roles);
    }
    const currentGroupPerms = permissionsOfGroup(record.group || '');
    const previousGroupPerms: string[] = Array.isArray(reg?.groupPermissions)
      ? reg.groupPermissions
      : (Array.isArray(record.groupPermissions) ? record.groupPermissions : currentGroupPerms);
    const previousGroupSet = new Set(previousGroupPerms);
    initPerms = mergeInheritedPermissions(
      initPerms.filter(key => !previousGroupSet.has(key)),
      currentGroupPerms,
    );
    editGroupPermsRef.current = currentGroupPerms;
    editForm.setFieldsValue({
      displayName: record.displayName,
      roles: record.roles || [],
      remark: record.remark,
      phone: record.phone || reg?.phone || '',
      // 必须回填所属部门：不回填时下拉为空，保存会把 group 写成 ''，
      // 子账号会静默退出分组，分组权限层（role_permsettings__group__）随之失效
      group: record.group || '',
    });
    updateEditPerms(initPerms);
    setOverrideDraft(loadUserPermOverrides(record.username));

    setEditVisible(true);
  }, [editForm, permissionsOfGroup]);

  const handleEditConfirm = useCallback(() => {
    editForm.validateFields().then(values => {
      // 主账号姓名锁定为注册联系人，编辑窗口不可修改
      if (selectedRecord?.accountType === '主账号') {
        const contact = getRegisteredContact();
        if (contact) values.displayName = contact;
      }
      // 手机号码：同号多账号提示（同号并存时手机号登录将被禁用），并同步 registeredUsers 供手机号登录
      const inputPhone = String(values.phone || '').trim();
      if (inputPhone && selectedRecord) {
        try {
          const regUsers0: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          const dupPhones = regUsers0.filter((u: any) => u.username !== selectedRecord.username && String(u.phone || '').trim() === inputPhone);
          if (dupPhones.length > 0) {
            message.warning(`注意：该手机号已绑定 ${dupPhones.length} 个其他账号；同一号码绑定多个租户/子账号时，手机号登录将被禁用，请使用用户名登录`);
          }
        } catch { /* ignore */ }
      }
      if (!selectedRecord) return;

      const nextRoles: string[] = values.roles || [];
      const nextPerms: string[] = editPermsRef.current;
      const nextGroupPerms: string[] = permissionsOfGroup(values.group || '');
      const groupChanged = (selectedRecord.group || '') !== (values.group || '');
      const nextRows = dataSourceRef.current.map(item =>
        item.key === selectedRecord.key
          ? {
              ...item,
              ...values,
              roles: nextRoles,
              customPermissions: nextPerms,
              remark: values.remark || '',
              group: values.group || '',
              groupPermissions: nextGroupPerms,
              phone: inputPhone,
            }
          : item
      );

      // ① 账号列表先同步落盘（commitRows 内部会回读校验），在任何广播之前
      if (!commitRows(nextRows)) {
        message.error('保存失败：本地存储写入未成功（通常是浏览器存储空间已满或处于隐私模式），请清理后重试');
        return;
      }
      // ② 同步注册表中的角色/独立权限/手机号（权限解析与手机号登录的真实数据源）
      let regWritten = false;
      try {
        const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
        const idx = regUsers.findIndex((u: any) => u.username === selectedRecord.username);
        if (idx >= 0) {
          regUsers[idx].roles = nextRoles;
          regUsers[idx].customPermissions = nextPerms;
          regUsers[idx].groupPermissions = nextGroupPerms;
          // 分组同步进注册表：此前只同步角色/独立权限，注册表行的 group 永远停在导入值，
          // 与服务端按 _permTs 做权限字段保护（syncGuard REGISTERED_USER_PERM_FIELDS 含 group）
          // 的口径对不上。仅在分组真变化时写，避免用一份可能陈旧的列表行去覆盖注册表
          if (groupChanged) regUsers[idx].group = values.group || '';
          regUsers[idx].phone = inputPhone;
          // 权限编辑版本戳：子账号设备合并层按 _permTs 采纳服务端新版权限（防停留在新增时快照）
          regUsers[idx]._permTs = Date.now();
          persistRegisteredUsers(regUsers);
          regWritten = true;
        }
      } catch { /* ignore */ }
      // ③ 三态覆写（会同步广播 perm-changed；此时本地存储已是新值，回灌不再丢编辑）
      const overridesOk = saveUserPermOverrides(selectedRecord.username, overrideDraft);

      // ④ 回读校验：宁可报错也不报「成功」。旧实现无条件 message.success，
      //    把配额写失败/静默 no-op 全部掩盖成了「提示成功但重开毫无变化」
      const verifyReg = readRegisteredUserRow(selectedRecord.username);
      const permsApplied = !!verifyReg
        && Array.isArray(verifyReg.customPermissions)
        && JSON.stringify(verifyReg.customPermissions) === JSON.stringify(nextPerms)
        && JSON.stringify(verifyReg.roles || []) === JSON.stringify(nextRoles);
      const overridesApplied = samePermTriMap(loadUserPermOverrides(selectedRecord.username), overrideDraft);
      if (!overridesOk || !overridesApplied) {
        message.error('权限未保存：本地存储写入未成功（通常是浏览器存储空间已满或处于隐私模式），请清理后重试');
        return;
      }
      if (!regWritten || !permsApplied) {
        message.error('菜单勾选/角色未写入注册表（可能本地存储已满或该账号尚未同步到云端），请重试或先同步账号');
        return;
      }
      message.success('账号信息更新成功（已本地落盘，云端同步由系统自动重试）');
      // 后台确认云端：不阻塞弹窗，失败只降级为明确警告。旧行为是“本地写成功就当全部端已生效”，
      //  导致用户在其他电脑上看不到修改时完全无从判断原因
      void flushDatasetUploadAsync('registeredUsers', localStorage.getItem('registeredUsers') || '[]').then((cloudOk) => {
        if (!cloudOk) {
          message.warning('权限已在本机保存，但云端同步暂时失败（服务器当前不可写）：同步成功前其他电脑/浏览器看到的仍是旧权限，系统将自动重试');
        }
      });
      setEditVisible(false);
      updateEditPerms([]);
      editForm.resetFields();
    }).catch(() => { /* 校验失败：表单行内提示并滚动到首个错误项 */ message.warning('保存已取消：请检查表单中标红的必填项后重试'); });
  }, [editForm, selectedRecord, overrideDraft, commitRows, permissionsOfGroup]);

  // 删除账号
  const handleDelete = useCallback((record: AccountRecord) => {
    if (record.accountType === '主账号') {
      message.warning('主账号不可删除');
      return;
    }
    const currentUser = localStorage.getItem('username') || '';
    if (record.username === currentUser) {
      message.warning('不能删除当前登录的账号');
      return;
    }
    // 账号列表也按行并集保留：删除必须在写存储前显式申报，否则刷新后被删账号复活
    declareShrink(getAccountsStorageKey(), [String(record.key)]);
    if (!commitRows(dataSourceRef.current.filter(item => item.key !== record.key))) {
      message.error('删除失败：本地存储写入未成功（通常是浏览器存储空间已满）');
      return;
    }
    // 个人三态覆写独立键一并清理，否则同名新账号会继承旧覆写
    clearUserPermOverrides(record.username);
    // 同步到 registeredUsers 中移除该子账号，使其无法再登录
    try {
      const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const updated = regUsers.filter((u: any) => u.username !== record.username);
      // 显式申报删除：服务端注册表按行并集保留，不申报会导致被删账号刷新后复活
      declareShrink('registeredUsers', [record.username]);
      persistRegisteredUsers(updated);
    } catch { /* ignore */ }
    message.success(`账号 ${record.displayName} 已删除`);
  }, [commitRows]);

  // 启用/禁用账号
  const handleToggleStatus = useCallback((record: AccountRecord) => {
    if (record.accountType === '主账号') {
      message.warning('主账号不可禁用');
      return;
    }
    const currentUser = localStorage.getItem('username') || '';
    if (record.username === currentUser) {
      message.warning('不能禁用当前登录的账号');
      return;
    }
    const newStatus = record.status === 'normal' ? 'disabled' : 'normal';
    // 先落盘再写注册表：避免中间被 focus/storage 等 reload 事件用旧快照覆盖回原来的启用状态
    if (!commitRows(dataSourceRef.current.map(item =>
      item.key === record.key ? { ...item, status: newStatus } : item
    ))) {
      message.error('操作失败：本地存储写入未成功');
      return;
    }
    // 同步更新 registeredUsers 中的账号状态，禁用后无法登录
    try {
      const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
      const idx = regUsers.findIndex((u: any) => u.username === record.username);
      if (idx >= 0) {
        regUsers[idx].accountStatus = newStatus;
        // 版本戳：启用/禁用也属于管理端权威变更，需同步到子账号所在的其他浏览器
        regUsers[idx]._permTs = Date.now();
        persistRegisteredUsers(regUsers);
      }
    } catch { /* ignore */ }
    message.success(newStatus === 'normal' ? `账号 ${record.displayName} 已启用` : `账号 ${record.displayName} 已禁用`);
  }, [commitRows]);

  // 切换屏蔽弹窗状态
  const handleToggleNotificationBlock = useCallback((record: AccountRecord) => {
    const newVal = !record.notificationBlocked;
    commitRows(dataSourceRef.current.map(item =>
      item.key === record.key ? { ...item, notificationBlocked: newVal } : item
    ));
    message.success(`账号 ${record.displayName} ${newVal ? '已屏蔽' : '已取消屏蔽'}弹窗通知`);
  }, [commitRows]);

  // ========== 分组管理 ==========
  const handleAddGroup = useCallback(() => {
    setEditingGroup('');
    setGroupPerms([]);
    groupForm.resetFields();
    setGroupPermDraft({});
    setGroupModalVisible(true);
  }, [groupForm]);

  const handleEditGroup = useCallback((name: string) => {
    setEditingGroup(name);
    const grp = groups.find(g => g.name === name);
    setGroupPerms(grp?.permissions || []);
    groupForm.setFieldsValue({ name });
    const savedDraft = loadRolePermSettings()[`__group__${name}`] || {};
    const draft: Record<string, PermTri> = { ...savedDraft };
    (grp?.permissions || []).forEach((k: string) => { if (!draft[k]) draft[k] = 'allow'; });
    setGroupPermDraft(draft);
    setGroupModalVisible(true);
  }, [groupForm, groups]);

  const handleDeleteGroup = useCallback((name: string) => {
    if (presetGroupSet.has(name)) {
      message.warning('预设分组与角色管理的预设角色一一对应，不可删除；如需收紧权限请在分组编辑中调整');
      return;
    }
    Modal.confirm({
      title: `确认删除分组「{name}」？`,
      content: '删除后该分组下的账号将变为“未指定分组」',
      okText: '确认删除', okType: 'danger', cancelText: '取消',
      onOk: () => {
        const newGroups = groups.filter(g => g.name !== name);
        setGroups(newGroups); saveGroups(newGroups);
        // 清除账号中的分组标记（先落盘，避免随后的 reload 事件用旧列表覆盖）
        commitRows(dataSourceRef.current.map(item =>
          item.group === name ? { ...item, group: '' } : item
        ));
        if (selectedGroup === name) setSelectedGroup('');
        message.success(`分组「{name}」已删除`);
      },
    });
  }, [groups, selectedGroup, commitRows, presetGroupSet]);

  const handleGroupModalOk = useCallback(() => {
    groupForm.validateFields().then(values => {
      const newName = values.name.trim();
      if (!newName) return;
      // 三态编辑器中显式允许的菜单点同步为分组 legacy 权限清单
      const menuAllow = Object.keys(groupPermDraft).filter(k => groupPermDraft[k] === 'allow' && !k.startsWith('fn:') && !k.startsWith('field:'));
      if (editingGroup) {
        // 编辑模式：重命名分组
        if (newName !== editingGroup && presetGroupSet.has(editingGroup)) {
          message.warning('预设分组不可改名（与角色管理的预设角色一一对应）'); return;
        }
        if (newName !== editingGroup && groups.some(g => g.name === newName)) {
          message.warning('该分组名称已存在'); return;
        }
        const newGroups = groups.map(g =>
          g.name === editingGroup ? { name: newName, permissions: menuAllow } : g
        );
        setGroups(newGroups); saveGroups(newGroups);
        // 组名变更后成员账号的 group 必须先落盘：紧随其后的 saveRolePermSettings 会同步广播
        // perm-changed，本页 reload 若读到尚未写盘的旧列表，会把成员刚刚改好的分组覆盖回旧组名，
        // 表现为「改了没生效」且分组权限层（__group__）静默失效
        commitRows(dataSourceRef.current.map(item =>
          item.group === editingGroup ? { ...item, group: newName } : item
        ));
        if (selectedGroup === editingGroup) setSelectedGroup(newName);
        message.success(`分组「{newName}」已保存`);
      } else {
        // 新增模式
        if (groups.some(g => g.name === newName)) {
          message.warning('该分组名称已存在'); return;
        }
        const newGroups = [...groups, { name: newName, permissions: menuAllow }];
        setGroups(newGroups); saveGroups(newGroups);
        message.success(`分组「{newName}」已创建`);
      }
      saveRolePermSettings(`__group__${newName}`, groupPermDraft);
      setGroupModalVisible(false); groupForm.resetFields(); setGroupPerms([]); setGroupPermDraft({});
    }).catch(() => { /* 校验失败：表单行内提交*/ });
  }, [editingGroup, groups, selectedGroup, groupForm, groupPerms, groupPermDraft, commitRows, presetGroupSet]);

  // 重置密码
  const handleResetPwd = useCallback((record: AccountRecord) => {
    setPwdAccount(record);
    pwdForm.resetFields();
    setPwdVisible(true);
  }, [pwdForm]);

  // 解除微信绑定：确认弹窗 → 服务端把该账号从各微信绑定桶中移除（同租户隔离）；
  // 未绑定时服务端返回 removed=0，提示而非报错
  const handleUnbindWx = useCallback((record: AccountRecord) => {
    Modal.confirm({
      title: '解除微信绑定',
      content: `解除后账号「${record.displayName || record.username}」将无法再通过微信扫码登录（可重新绑定）。确认解除其现有微信绑定？`,
      okText: '确认解除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          const res = await fetch(`${API_BASE}/wx/bind/remove-by-user`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('token') || ''}` },
            body: JSON.stringify({ username: record.username }),
          });
          const j = await res.json().catch(() => null);
          if (res.ok && j?.code === 0) {
            const n = Number(j?.data?.removed) || 0;
            if (n > 0) message.success(`已解除 ${record.displayName || record.username} 的微信绑定（共移除 ${n} 条绑定关系）`);
            else message.info(`${record.displayName || record.username} 当前未绑定微信`);
          } else {
            message.error(j?.message || '解除绑定失败');
          }
        } catch (e: any) {
          message.error(e?.message || '解除绑定失败');
        }
      },
    });
  }, []);

  const handlePwdConfirm = useCallback(() => {
    pwdForm.validateFields().then(values => {
      // 同步更新 registeredUsers 中的密码
      if (pwdAccount) {
        try {
          const registeredUsers: any[] = JSON.parse(
            localStorage.getItem('registeredUsers') || '[]'
          );
          const idx = registeredUsers.findIndex(
            (u: any) => u.username === pwdAccount.username
          );
          if (idx >= 0) {
            registeredUsers[idx].password = values.newPassword;
            persistRegisteredUsers(registeredUsers);
          }
        } catch { /* ignore */ }
      }
      message.success(`账号 ${pwdAccount?.displayName} 的密码已重置`);
      setPwdVisible(false);
      pwdForm.resetFields();
    }).catch(() => { /* 校验失败：表单行内提交*/ });
  }, [pwdForm, pwdAccount]);

  // 新建子账号
  const handleAdd = useCallback(() => {
    addForm.resetFields();
    updateAddPerms([]);
    addGroupPermsRef.current = [];
    copyFromRef.current = '';
    setAddVisible(true);
  }, [addForm]);

  // 复制账号：复用源账号的独立权限/个人三态覆写/分组，快速创建新子账号
  const handleCopy = useCallback((record: AccountRecord) => {
    copyFromRef.current = record.username;
    addForm.resetFields();
    addForm.setFieldsValue({ group: record.group || '', remark: `复制自 ${record.displayName}` });
    updateAddPerms(record.customPermissions || []);
    addGroupPermsRef.current = permissionsOfGroup(record.group || '');
    setAddVisible(true);
    message.info(`已复制「${record.displayName}」的部门与独立权限，请为新账号填写用户名/姓名/密码`);
  }, [addForm, permissionsOfGroup]);

  const handleAddConfirm = useCallback(() => {
    addForm.validateFields().then(async values => {
      // 校验用户名是否已存在（子账号列表 + 已注册账号）
      const inputUsername = values.username.trim();
      const usernameCheck = validateTenantUsername(inputUsername);
      if (!usernameCheck.ok) {
        message.error(usernameCheck.message);
        return;
      }
      const existsInList = dataSource.some(
        (a) => a.username.toLowerCase() === inputUsername.toLowerCase()
      );
      if (existsInList) {
        message.error(`用户名「${inputUsername}」已存在，请换一个用户名`);
        return;
      }
      let registeredUsers: any[] = [];
      try {
        registeredUsers = JSON.parse(
          localStorage.getItem('registeredUsers') || '[]'
        );
        const existsInRegistered = registeredUsers.some(
          (u: any) => u.username?.toLowerCase() === inputUsername.toLowerCase()
        );
        if (existsInRegistered) {
          message.error(`用户名「${inputUsername}」已被注册，请换一个用户名`);
          return;
        }
      } catch { /* ignore */ }
      // 服务端权威去重：本地副本可能缺其他租户的账号（拉取失败/新机器/数据库故障期），
      // 必须以服务端注册表为准，否则两个租户能建出同名子账号且后建方覆盖先建方密码
      try {
        const rec = await fetchServerDataset('registeredUsers');
        if (rec) {
          const remote = JSON.parse(rec.json || '[]');
          if (Array.isArray(remote) && remote.some((u: any) => String(u?.username || '').toLowerCase() === inputUsername.toLowerCase())) {
            message.error(`用户名「${inputUsername}」已存在（含其他租户），请换一个用户名`);
            return;
          }
        }
      } catch { /* 服务端不可用时退化为本地校验，提交后仍有服务端准入兑底 */ }

      // 手机号码：必填 + 格式校验 + 同号多账号提示（同号并存时手机号登录将被禁用）
      const inputPhone = String(values.phone || '').trim();
      if (!inputPhone) {
        message.error('请输入手机号码（子账号必填，用于登录验证码接收）');
        return;
      }
      if (!/^1[3-9]\d{9}$/.test(inputPhone)) {
        message.error('手机号码格式不正确（须为 11 位有效手机号）');
        return;
      }
      if (inputPhone) {
        const dupPhones = registeredUsers.filter((u: any) => String(u.phone || '').trim() === inputPhone);
        if (dupPhones.length > 0) {
          message.warning(`注意：该手机号已绑定 ${dupPhones.length} 个其他账号；同一号码绑定多个租户/子账号时，手机号登录将被禁用，请使用用户名登录`);
        }
      }

      // 获取当前登录用户的角色信息，子账号继承主账号的角色信息
      const currentUsername = localStorage.getItem('username') || '';
      const currentUserRole = localStorage.getItem('userRole') || 'supplier';
      const isSub = localStorage.getItem('isSubAccount') === 'true';
      // 新创建的子账号的父账号应该是主账号，而不是当前登录的子账号
      const parentAccount = isSub
        ? (localStorage.getItem('parentAccount') || currentUsername)
        : currentUsername;
      const currentUser = registeredUsers.find((u: any) => u.username === currentUsername);

      // 账号行主键必须跨端唯一：多端各自按「列表长度+1」会撞出同一个 key/id，
      // 服务端并集合并按 key 去重时会把另一端刚建的账号覆盖掉
      const newKey = `acc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const nextIdNo = dataSource.reduce((m, a) => {
        const n = Number(String(a.id || '').replace('ACC-', ''));
        return Number.isFinite(n) ? Math.max(m, n) : m;
      }, 0) + 1;
      const newAccount: AccountRecord = {
        key: newKey,
        id: `ACC-${String(nextIdNo).padStart(3, '0')}`,
        username: inputUsername,
        displayName: values.displayName,
        role: values.role,
        // 新建窗已移除「权限角色」：子账号权限由所属部门（分组）预设承载
        roles: [],
        customPermissions: addPermsRef.current,
        accountType: '子账号',
        status: 'normal',
        date: new Date().toISOString().split('T')[0],
        lastLogin: '-',
        remark: values.remark || '',
        person: values.displayName,
        group: values.group || '',
        groupPermissions: addGroupPermsRef.current,
        phone: inputPhone,
      };
      // 先同步落盘再写注册表：下面的复制建号分支会广播 perm-changed，本页 reload 若读到
      // 尚未写盘的旧列表，会把刚创建的行直接从内存态抹掉（表现为新建的子账号刷新又没了）
      if (!commitRows([newAccount, ...dataSourceRef.current])) {
        message.error('创建失败：本地存储写入未成功（通常是浏览器存储空间已满）');
        return;
      }

      // 同时写入 registeredUsers，使子账号可以登录
      registeredUsers.push({
        username: inputUsername,
        password: values.password,
        role: currentUserRole,
        roles: [], // 新建窗已移除「权限角色」：权限由分组预设承载（customPermissions 已含分组权限快照）
        customPermissions: addPermsRef.current,
        groupPermissions: addGroupPermsRef.current,
        _permTs: Date.now(),
        _createTs: Date.now(), // 创建事件标记：服务端据此识别重复创建（含跨租户撞名）并拒绝后建方
        companyName: currentUser?.companyName || currentUsername,
        contactPerson: values.displayName,
        email: '',
        phone: inputPhone,
        isSubAccount: true,
        parentAccount: parentAccount,  // 使用主账号作为父账号
        needsPasswordChange: true,
      });
      persistRegisteredUsers(registeredUsers);
  
      // 复制建号：同步复制源账号的个人三态覆写
      if (copyFromRef.current) {
        saveUserPermOverrides(inputUsername, loadUserPermOverrides(copyFromRef.current));
        copyFromRef.current = '';
      }
      // 本机账号与注册表已落盘，创建动作即成功。弹窗立即关闭，云端确认在后台继续；
      // 云端若拒绝，下面仍会回滚本地账号并提示，不阻塞用户继续操作。
      setAddVisible(false);
      updateAddPerms([]);
      addForm.resetFields();
      message.success(`子账号「${values.displayName}」创建成功！初始密码为：${values.password}`);

      // 等待服务端确认：失败要明确告知「账号尚未上云、暂不能登录」，
      // 被拒（重名/不足8位）则回滚本地行，避免留下「本地有号、服务端无号」的登不上账号
      const jsonNow = localStorage.getItem('registeredUsers') || '[]';
      const ok = await flushDatasetUploadAsync('registeredUsers', jsonNow);
      const rejected = takeRegisteredUsersRejections().filter(r => r.username === inputUsername);
      if (rejected.length) {
        try {
          const rest = (JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[]).filter(u => u.username !== inputUsername);
          persistRegisteredUsers(rest);
        } catch { /* ignore */ }
        commitRows(dataSourceRef.current.filter(a => a.username !== inputUsername));
        message.error(rejected[0].reason);
        return;
      }
      if (!ok) {
        message.warning(`子账号「${values.displayName}」已在本机创建，但云端同步失败（服务器当前不可写）：同步成功前该账号无法登录，系统将自动重试`);
      }
    }).catch(() => { /* 校验失败：表单行内提示并滚动到首个错误项 */ });
  }, [addForm, dataSource, commitRows]);

  // ==================== 账号导入 ====================
  const [importVisible, setImportVisible] = useState(false);
  const [importRows, setImportRows] = useState<ImportAccountRow[]>([]);

  // 下载导入模板
  const handleImportTemplate = useCallback(() => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['所属分组', '用户名', '姓名*', '手机号码*', '初始密码', '备注'],
      ['销售部', 'zhangsan01', '张三', '13800138000', 'abc123456', '示例行可删除'],
    ]);
    ws['!cols'] = [{ wch: 14 }, { wch: 16 }, { wch: 12 }, { wch: 16 }, { wch: 14 }, { wch: 20 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '账号');
    XLSX.writeFile(wb, '账号导入模板.xlsx');
  }, []);

  // 解析导入文件：所属分组/用户名/姓名/手机号码必填；权限自动继承分组；首登须改密
  const handleImportFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const wb = XLSX.read(new Uint8Array(reader.result as ArrayBuffer), { type: 'array' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const raw: any[] = ws ? XLSX.utils.sheet_to_json(ws, { defval: '' }) : [];
        const pick = (r: any, keys: string[]) => {
          for (const k of keys) { const v = r[k]; if (v !== undefined && String(v).trim() !== '') return String(v).trim(); }
          return '';
        };
        let registered: any[] = [];
        try { registered = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { /* ignore */ }
        const seen = new Set<string>();
        const rows: ImportAccountRow[] = raw.map((r, i) => {
          const group = pick(r, ['所属分组', '所属分组', '分组', '所属部门']);
          const username = pick(r, ['用户名', '用户名', '账号']);
          const displayName = pick(r, ['姓名*', '姓名', '名称']);
          const phone = pick(r, ['手机号码*', '手机号码', '手机号', '手机', '联系电话', '电话']);
          const password = pick(r, ['初始密码', '密码']) || 'Xns@2026init';
          const remark = pick(r, ['备注', '说明']);
          const row: ImportAccountRow = { rowNo: i + 2, group, username, displayName, phone, password, remark, error: '' };
          if (!group) row.error = '缺少所属分组（必填）';
          else if (!groups.some(g => g.name === group)) row.error = `分组「{group}」不存在，请先在分组管理中创建`;
          if (!row.error) {
            if (!username) row.error = '缺少用户名（必填）';
            else {
              const usernameCheck = validateTenantUsername(username);
              if (!usernameCheck.ok) row.error = usernameCheck.message;
            }
            if (!row.error && seen.has(username.toLowerCase())) row.error = '文件内用户名重复';
            else if (!row.error && dataSource.some(a => a.username.toLowerCase() === username.toLowerCase())) row.error = '用户名已存在于账号列表';
            else if (!row.error && registered.some((u: any) => String(u.username || '').toLowerCase() === username.toLowerCase())) row.error = '用户名已被注册';
          }
          if (!row.error && !displayName) row.error = '缺少姓名（必填）';
          if (!row.error && !phone) row.error = '缺少手机号码（必填）';
          if (!row.error && !/^1[3-9]\d{9}$/.test(phone)) row.error = '手机号码格式不正确（须为 11 位有效手机号）';
          if (!row.error && !validatePassword(password, { username }).ok) row.error = validatePassword(password, { username }).message;
          if (!row.error) seen.add(username.toLowerCase());
          return row;
        }).filter(r => r.group || r.username || r.displayName || r.phone || r.remark); // 忽略全空行
        if (!rows.length) { message.warning('未从文件中读取到有效账号行，请按模板填写'); return; }
        setImportRows(rows);
        setImportVisible(true);
      } catch {
        message.error('文件解析失败，请导入模板导出的 Excel/CSV 文件');
      }
    };
    reader.readAsArrayBuffer(file);
    return false; // 阻止默认上传行为
  }, [groups, dataSource]);

  // 确认导入：批量创建子账号（权限继承分组、首登必须修改密码）
  const handleImportConfirm = useCallback(() => {
    const okRows = importRows.filter(r => !r.error);
    if (!okRows.length) { message.warning('没有可导入的账号数'); return; }
    const currentUsername = localStorage.getItem('username') || '';
    const currentUserRole = localStorage.getItem('userRole') || 'supplier';
    const isSub = localStorage.getItem('isSubAccount') === 'true';
    const parentAccount = isSub ? (localStorage.getItem('parentAccount') || currentUsername) : currentUsername;
    let registeredUsers: any[] = [];
    try { registeredUsers = JSON.parse(localStorage.getItem('registeredUsers') || '[]'); } catch { /* ignore */ }
    const currentUser = registeredUsers.find((u: any) => u.username === currentUsername);
    let maxId = dataSource.reduce((m, a) => {
      const n = Number(String(a.id || '').replace('ACC-', ''));
      return Number.isFinite(n) ? Math.max(m, n) : m;
    }, 0);
    const today = new Date().toISOString().split('T')[0];
    const newAccounts: AccountRecord[] = [];
    okRows.forEach(r => {
      maxId += 1;
      const groupPerms = permissionsOfGroup(r.group);
      newAccounts.push({
        // 行主键必须跨端唯一：用「列表长度/maxId」做 key 在多浏览器并发导入时会撞车，
        // 服务端并集合并按 key 去重会互相抹除（与新建子账号处同一口径）
        key: `acc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        id: `ACC-${String(maxId).padStart(3, '0')}`,
        username: r.username,
        displayName: r.displayName,
        role: '',
        roles: [],
        customPermissions: groupPerms, // 权限自动继承所属分组
        accountType: '子账号',
        status: 'normal',
        date: today,
        lastLogin: '-',
        remark: r.remark || '账号导入',
        person: r.displayName,
        group: r.group,
        groupPermissions: groupPerms,
        phone: r.phone,
      });
      registeredUsers.push({
        username: r.username,
        password: r.password,
        role: currentUserRole,
        roles: [],
        customPermissions: groupPerms,
        groupPermissions: groupPerms,
        // 版本戳：后续陈旧副本上传时服务端据此保留本次导入的权限/启用状态
        _permTs: Date.now(),
        companyName: currentUser?.companyName || currentUsername,
        contactPerson: r.displayName,
        email: '',
        phone: r.phone,
        isSubAccount: true,
        parentAccount,
        _createTs: Date.now(), // 创建事件标记：服务端据此拒绝重复创建（含跨租户撞名）
        needsPasswordChange: true, // 首次登录必须修改密码
      });
    });
    // 先落盘账号列表再写注册表（与新建/编辑同一口径：任何广播前回读到的都是新值）
    if (!commitRows([...newAccounts, ...dataSourceRef.current])) {
      message.error('导入失败：本地存储写入未成功（通常是浏览器存储空间已满）');
      return;
    }
    persistRegisteredUsers(registeredUsers);
    setImportVisible(false);
    setImportRows([]);
    message.success(`成功导入 ${newAccounts.length} 个账号：权限继承所属分组，首次登录须修改密码`);
    // 云端确认：失败时明确告知导入的账号暂不能登录（服务器不可写期间）
    void flushDatasetUploadAsync('registeredUsers', localStorage.getItem('registeredUsers') || '[]').then(ok => {
      const rejected = takeRegisteredUsersRejections();
      if (rejected.length) {
        const names = new Set(rejected.map(r => r.username));
        try {
          const rest = (JSON.parse(localStorage.getItem('registeredUsers') || '[]') as any[]).filter(u => !names.has(String(u.username)));
          persistRegisteredUsers(rest);
        } catch { /* ignore */ }
        commitRows(dataSourceRef.current.filter(a => !names.has(a.username)));
        message.error(`以下账号被服务端拒绝并已回滚：${rejected.map(r => `${r.username}（${r.reason}）`).join('；')}`);
      } else if (!ok) {
        message.warning('导入账号已写入本机，但云端同步失败（服务器当前不可写）：同步成功前这些账号无法登录，系统将自动重试');
      }
    });
  }, [importRows, groups, dataSource, commitRows, permissionsOfGroup]);

  // 服务端拒绝清单（后台队列补传被拒）→ 回滚本地行并提示，避免留下登不上的账号
  useEffect(() => {
    const onRejected = (e: Event) => {
      const list = (e as CustomEvent)?.detail;
      if (!Array.isArray(list) || !list.length) return;
      const names = new Set(list.map((r: any) => String(r.username)));
      try {
        const reg = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
        const rest = reg.filter((u: any) => !names.has(String(u.username)));
        if (rest.length !== reg.length) {
          persistRegisteredUsers(rest);
          commitRows(dataSourceRef.current.filter(a => !names.has(a.username)));
          message.error(`账号 ${Array.from(names).join('、')} 被服务端拒绝（用户名不合规或重复），已本地回滚`);
        }
      } catch { /* ignore */ }
    };
    window.addEventListener('registered-users-rejected', onRejected);
    return () => window.removeEventListener('registered-users-rejected', onRejected);
  }, [commitRows]);

  // 搜索和重置（查询时自动刷新表单数据）
  const handleSearch = useCallback(() => {
    reloadAfterPull(() => setDataSource(loadAccountsFromStorage())); // 查询时先本地重载再拉服务端
    message.info(`找到 ${filteredData.length} 条记录`);
  }, [filteredData.length]);

  const handleReset = useCallback(() => {
    setSearchText('');
    setStatusFilter('');
    setRoleFilter('');
  }, []);

  // 导出
  const handleExport = useCallback(() => {
    const headers = ['账号ID', '用户名', '姓名', '角色', '账号类型', '状态', '所属部门', '创建时间', '最近登录', '备注'];
    const rows = filteredData.map(item => [
      item.id, item.username, item.displayName,
      (item.roles || []).join('; ') || item.role,
      item.accountType,
      item.status === 'normal' ? '正常' : '禁用',
      item.group || '', item.date, item.lastLogin, item.remark,
    ]);
    const csvContent = '\uFEFF' + [headers, ...rows].map(row => row.join(',')).join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = '账号管理_导出.csv';
    link.click();
    URL.revokeObjectURL(url);
    message.success('导出成功');
  }, [filteredData]);

  // 批量操作
  const handleBatchAction = useCallback(({ key }: { key: string }) => {
    if (selectedRowKeys.length === 0) {
      message.warning('请先选择账号');
      return;
    }
    const currentUser = localStorage.getItem('username') || '';
    switch (key) {
      case 'batch-enable': {
        // 先落盘再写注册表（与其他写入口同一口径，避免中间事件用旧快照回灌内存态）
        commitRows(dataSourceRef.current.map(item =>
          selectedRowKeys.includes(item.key) && item.accountType !== '主账号'
            ? { ...item, status: 'normal' } : item
        ));
        // 同步 registeredUsers
        try {
          const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          const targetUsernames = dataSource
            .filter(d => selectedRowKeys.includes(d.key) && d.accountType !== '主账号')
            .map(d => d.username);
          regUsers.forEach((u: any) => {
            if (targetUsernames.includes(u.username)) {
              u.accountStatus = 'normal';
              // 版本戳：批量启用也是管理端权威变更，不打戳会被服务端按旧版本保护回去
              u._permTs = Date.now();
            }
          });
          persistRegisteredUsers(regUsers);
        } catch { /* ignore */ }
        message.success(`已启用 ${selectedRowKeys.length} 个账号`);
        break;
      }
      case 'batch-disable': {
        commitRows(dataSourceRef.current.map(item =>
          selectedRowKeys.includes(item.key) && item.accountType !== '主账号' && item.username !== currentUser
            ? { ...item, status: 'disabled' } : item
        ));
        // 同步 registeredUsers
        try {
          const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
          const targetUsernames = dataSource
            .filter(d => selectedRowKeys.includes(d.key) && d.accountType !== '主账号' && d.username !== currentUser)
            .map(d => d.username);
          regUsers.forEach((u: any) => {
            if (targetUsernames.includes(u.username)) {
              u.accountStatus = 'disabled';
              u._permTs = Date.now();
            }
          });
          persistRegisteredUsers(regUsers);
        } catch { /* ignore */ }
        message.success(`已禁用 ${selectedRowKeys.length} 个账号`);
        break;
      }
      case 'batch-delete':
        Modal.confirm({
          title: '确认批量删除',
          icon: <WarningOutlined style={{ color: '#ff4d4f' }} />,
          content: `确定要删除选中的 ${selectedRowKeys.length} 个账号吗？主账号和当前登录账号不会被删除。`,
          okText: '确认删除',
          okType: 'danger',
          cancelText: '取消',
          onOk: () => {
            // 找出将被删除的账号用户名
            const deleteRows = dataSourceRef.current.filter(
              item => selectedRowKeys.includes(item.key) && item.accountType !== '主账号' && item.username !== currentUser
            );
            const deleteTargets = deleteRows.map(d => d.username);
            commitRows(dataSourceRef.current.filter(item =>
              (!selectedRowKeys.includes(item.key) || item.accountType === '主账号' || item.username === currentUser)
            ));
            // 个人三态覆写独立键一并清理，避免同名新账号继承旧覆写
            deleteRows.forEach(d => clearUserPermOverrides(d.username));
            // 账号列表按行并集保留，批量删除同样需显式申报
            declareShrink(getAccountsStorageKey(), selectedRowKeys.map(String));
            // 同步到 registeredUsers 中移除
            try {
              const regUsers: any[] = JSON.parse(localStorage.getItem('registeredUsers') || '[]');
              const updated = regUsers.filter((u: any) => !deleteTargets.includes(u.username));
              // 显式申报删除：服务端注册表按行并集保留，不申报会导致被删账号刷新后复活
              declareShrink('registeredUsers', deleteTargets);
              persistRegisteredUsers(updated);
            } catch { /* ignore */ }
            setSelectedRowKeys([]);
            message.success('批量删除完成');
          },
        });
        break;
    }
  }, [selectedRowKeys, commitRows]);

  const batchMenuItems = [
    { key: 'batch-enable', icon: <CheckCircleOutlined />, label: '批量启用' },
    { key: 'batch-disable', icon: <StopOutlined />, label: '批量禁用' },
    { type: 'divider' as const },
    { key: 'batch-delete', icon: <DeleteOutlined />, label: '批量删除', danger: true },
  ];

  const handleAccountMoreAction = (record: AccountRecord, key: string) => {
    switch (key) {
      case 'view':
        handleView(record);
        break;
      case 'preview':
        setPreviewUser(record.username);
        message.success(`已切换为「${record.displayName}」预览视角，页面顶部横幅可退出`);
        break;
      case 'reset-password':
        handleResetPwd(record);
        break;
      case 'unbind-wx':
        handleUnbindWx(record);
        break;
      case 'toggle-status':
        Modal.confirm({
          title: record.status === 'normal'
            ? `确定要禁用「${record.displayName}」吗？`
            : `确定要启用「${record.displayName}」吗？`,
          okText: '确认',
          cancelText: '取消',
          okButtonProps: { danger: record.status === 'normal' },
          onOk: () => handleToggleStatus(record),
        });
        break;
      case 'delete':
        Modal.confirm({
          title: `确定要删除「${record.displayName}」吗？`,
          content: '删除后数据不可恢复。',
          okText: '确认删除',
          okType: 'danger',
          cancelText: '取消',
          onOk: () => handleDelete(record),
        });
        break;
    }
  };

  const accountMoreItems = (record: AccountRecord): any[] => {
    const isMain = record.accountType === '主账号';
    return [
      { key: 'view', icon: <EyeOutlined />, label: '查看' },
      ...(!isMain ? [{ key: 'preview', icon: <EyeOutlined />, label: '预览视角' }] : []),
      { type: 'divider' as const },
      { key: 'reset-password', icon: <KeyOutlined />, label: '重置密码' },
      { key: 'unbind-wx', icon: <DisconnectOutlined />, label: '解除绑定' },
      { type: 'divider' as const },
      {
        key: 'toggle-status',
        icon: record.status === 'normal' ? <StopOutlined /> : <CheckCircleOutlined />,
        label: record.status === 'normal' ? '禁用' : '启用',
        danger: record.status === 'normal',
        disabled: isMain,
      },
      ...(!isMain ? [{
        key: 'delete',
        icon: <DeleteOutlined />,
        label: '删除',
        danger: true,
      }] : []),
    ];
  };

  // 表格列定义
  const columns: ColumnsType<AccountRecord> = [
    { title: '账号ID', dataIndex: 'id', key: 'id', width: 100 },
    { title: '用户名', dataIndex: 'username', key: 'username', width: 110 },
    { title: '姓名', dataIndex: 'displayName', key: 'displayName', width: 120 },
    {
      title: '所属分组', dataIndex: 'group', key: 'group', width: 100,
      render: (g: string | undefined, record: AccountRecord) => {
        if (record.accountType === '主账号') return <Tag color="gold">-</Tag>;
        return g ? <Tag color="blue">{g}</Tag> : <Text type="secondary">未指定</Text>;
      },
    },
    {
      title: '权限角色', dataIndex: 'roles', key: 'roles', width: 180,
      render: (roles: string[], record) => {
        if (!roles || roles.length === 0) {
          // 无角色且无单独角色标签：导入账号等继承分组权限的回退显示
          if (!record.role && record.group) return <Tag color="cyan">继承「{record.group}」权限</Tag>;
          return <Tag color={roleColorMap[record.role] || 'default'}>{roleLabelMap[record.role] || record.role}</Tag>;
        }
        return (
          <Space size={[0, 4]} wrap>
            {roles.map(r => (
              <Tag key={r} color={r === '全部权限' ? 'gold' : r === '生产管理' ? 'blue' : r === '销售管理' ? 'green' : r === '财务管理' ? 'purple' : r === '采购管理' ? 'cyan' : 'default'}>{r}</Tag>
            ))}
          </Space>
        );
      },
    },
    {
      title: '账号类型', dataIndex: 'accountType', key: 'accountType', width: 90,
      render: (type: string) => (
        <Tag color={type === '主账号' ? 'gold' : 'blue'}>{type}</Tag>
      ),
    },
    {
      title: '状态', dataIndex: 'status', key: 'status', width: 80,
      render: (status: string) => (
        <Badge
          status={status === 'normal' ? 'success' : 'error'}
          text={status === 'normal' ? '正常' : '禁用'}
        />
      ),
    },
    {
      title: '屏蔽弹窗', dataIndex: 'notificationBlocked', key: 'notificationBlocked', width: 90,
      render: (v: boolean | undefined, record: AccountRecord) => (
        <Tag
          color={v ? 'red' : 'green'}
          style={{ cursor: record.accountType !== '主账号' ? 'pointer' : 'default' }}
          onClick={() => {
            if (record.accountType === '主账号') { message.warning('主账号不可设置屏蔽'); return; }
            handleToggleNotificationBlock(record);
          }}
        >{v ? '是' : '否'}</Tag>
      ),
    },
    { title: '所属部门', dataIndex: 'group', key: 'group', width: 110, render: (v: string) => v || '无' },
    { title: '创建时间', dataIndex: 'date', key: 'date', width: 110 },
    {
      title: '最近登录', dataIndex: 'lastLogin', key: 'lastLogin', width: 110,
      render: (v: string) => v === '-' ? <Text type="secondary">从未登录</Text> : v,
    },
    { title: '备注', dataIndex: 'remark', key: 'remark', width: 160, ellipsis: true },
    {
      title: '操作', key: 'action', width: 170, fixed: 'right',
      render: (_, record) => (
        <Space size={2} wrap={false}>
          <Button type="link" size="small" style={{ paddingInline: 4 }} icon={<EditOutlined />} onClick={() => handleEdit(record)}>编辑</Button>
          <Button type="link" size="small" style={{ paddingInline: 4 }} icon={<CopyOutlined />} onClick={() => handleCopy(record)}>复制</Button>
          <Dropdown
            trigger={['click']}
            menu={{ items: accountMoreItems(record), onClick: ({ key }) => handleAccountMoreAction(record, key) }}
          >
            <Tooltip title="更多操作">
              <Button type="text" size="small" style={{ paddingInline: 4 }} icon={<MoreOutlined />} />
            </Tooltip>
          </Dropdown>
        </Space>
      ),
    },
  ];

  // 统计每个分组下的账号数量
  const groupCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    let ungrouped = 0;
    dataSource.forEach(item => {
      if (item.accountType === '主账号') return;
      if (item.group) { counts[item.group] = (counts[item.group] || 0) + 1; }
      else { ungrouped++; }
    });
    return { counts, ungrouped, total: dataSource.filter(d => d.accountType !== '主账号').length };
  }, [dataSource]);

  return (
    <div style={{ display: 'flex', gap: 16, height: '100%', minHeight: 0 }}>
      {/* ========== 左侧分组面板 ========== */}
      <Card
        style={{ width: 220, flexShrink: 0, height: 'fit-content' }}
        bodyStyle={{ padding: '12px 0' }}
        title={<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 16px' }}>
          <Text strong style={{ fontSize: 14 }}><TeamOutlined style={{ marginRight: 6 }} />分组</Text>
          <Button type="link" size="small" icon={<PlusOutlined />} onClick={handleAddGroup}>新建</Button>
        </div>}
      >
        <div
          onClick={() => setSelectedGroup('')}
          style={{
            padding: '8px 20px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between',
            background: selectedGroup === '' ? '#e6f4ff' : 'transparent',
            borderLeft: selectedGroup === '' ? `3px solid ${PRIMARY}` : '3px solid transparent',
            transition: 'all 0.2s',
          }}
        >
          <Text>全部账号</Text>
          <Tag>{groupCounts.total}</Tag>
        </div>
        {groups.map(g => (
          <div
            key={g.name}
            onClick={() => setSelectedGroup(g.name)}
            style={{
              padding: '8px 20px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              background: selectedGroup === g.name ? '#e6f4ff' : 'transparent',
              borderLeft: selectedGroup === g.name ? `3px solid ${PRIMARY}` : '3px solid transparent',
              transition: 'all 0.2s',
            }}
          >
            <Text style={{ flex: 1 }}>
              {g.name}
              {presetGroupSet.has(g.name) && (
                <Tag color="gold" style={{ marginLeft: 6, marginRight: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px' }}>预设</Tag>
              )}
            </Text>
            <Space size={2}>
              <Tag>{groupCounts.counts[g.name] || 0}</Tag>
              <EditOutlined style={{ fontSize: 12, color: '#999', cursor: 'pointer' }} onClick={(e) => { e.stopPropagation(); handleEditGroup(g.name); }} />
              {!presetGroupSet.has(g.name) && (
                <DeleteOutlined style={{ fontSize: 12, color: '#ff4d4f', cursor: 'pointer' }} onClick={(e) => { e.stopPropagation(); handleDeleteGroup(g.name); }} />
              )}
            </Space>
          </div>
        ))}
        <div
          onClick={() => setSelectedGroup('__ungrouped__')}
          style={{
            padding: '8px 20px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between',
            background: selectedGroup === '__ungrouped__' ? '#e6f4ff' : 'transparent',
            borderLeft: selectedGroup === '__ungrouped__' ? `3px solid ${PRIMARY}` : '3px solid transparent',
            transition: 'all 0.2s',
            borderTop: '1px solid #f0f0f0', marginTop: 4, paddingTop: 12,
          }}
        >
          <Text type="secondary">未指定分组</Text>
          <Tag>{groupCounts.ungrouped}</Tag>
        </div>
      </Card>

      {/* ========== 右侧主内容区 ========== */}
      <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>

      {/* 搜索筛选工具栏 */}
      <Card style={{ marginBottom: 12 }} bodyStyle={{ padding: '12px 16px' }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          overflowX: 'auto', whiteSpace: 'nowrap', paddingBottom: 2,
        }}>
          <div style={{ flex: '0 0 150px' }}>
            <Input
              placeholder="搜索账号ID / 用户名 / 姓名"
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              value={searchText}
              onChange={e => setSearchText(e.target.value)}
              onPressEnter={handleSearch}
              allowClear
            />
          </div>
          <Select placeholder="账号状态" value={statusFilter || undefined} onChange={v => setStatusFilter(v || '')} allowClear style={{ width: 120 }}>
            <Option value="normal">正常</Option>
            <Option value="disabled">禁用</Option>
          </Select>
          <Select placeholder="角色筛选" value={roleFilter || undefined} onChange={v => setRoleFilter(v || '')} allowClear style={{ width: 120 }}>
            {roleOptions.map(opt => <Option key={opt.value} value={opt.value}>{opt.label}</Option>)}
          </Select>
          <Space size={6} wrap={false}>
            <Button type="primary" icon={<SearchOutlined />} onClick={handleSearch}>查询</Button>
            <Button icon={<ReloadOutlined />} onClick={handleReset}>重置</Button>
          </Space>
          <Space size={6} wrap={false}>
            <Button icon={<ExportOutlined />} onClick={handleExport}>导出</Button>
            <Button icon={<DownloadOutlined />} onClick={handleImportTemplate}>导入模板</Button>
            <Upload accept=".xlsx,.xls,.csv" showUploadList={false} beforeUpload={handleImportFile}>
              <Button icon={<UploadOutlined />}>导入账号</Button>
            </Upload>
            <Button type="primary" icon={<UserAddOutlined />} onClick={handleAdd}>新建子账号</Button>
          </Space>
          <Space size={6} wrap={false} style={{ marginLeft: 'auto' }}>
            <Button icon={<SafetyCertificateOutlined />} onClick={handleViewLogs}>登录日志</Button>
            <Dropdown menu={{ items: batchMenuItems, onClick: handleBatchAction }}>
              <Button icon={<SettingOutlined />}>批量操作</Button>
            </Dropdown>
          </Space>
        </div>
      </Card>

      {/* 数据表格 */}
      <Card
        style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
        bodyStyle={{ padding: '0 16px 12px', flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
      >
        <Table
          rowSelection={{
            selectedRowKeys,
            onChange: keys => setSelectedRowKeys(keys),
            getCheckboxProps: (record) => ({
              disabled: record.accountType === '主账号',
            }),
          }}
          columns={columns}
          dataSource={filteredData}
          scroll={{ x: 1400, y: 'max(220px, calc(100vh - 360px))' }}
          size="middle"
          pagination={{
            showSizeChanger: true,
            showQuickJumper: true,
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条，共 ${total} 条`,
            pageSizeOptions: ['10', '20', '50'],
            defaultPageSize: 20,
          }}
          locale={{ emptyText: '暂无账号数据' }}
        />
      </Card>

      {/* 详情抽屉 */}
      <Drawer
        title={
          <Space>
            <UserOutlined style={{ color: PRIMARY }} />
            <span>账号详情</span>
          </Space>
        }
        open={detailVisible}
        onClose={() => setDetailVisible(false)}
        width={520}
        placement="right"
        extra={
          selectedRecord && (
            <Space>
              <Button
                type="primary"
                icon={<EditOutlined />}
                onClick={() => {
                  setDetailVisible(false);
                  handleEdit(selectedRecord);
                }}
              >
                编辑
              </Button>
            </Space>
          )
        }
      >
        {selectedRecord && (
          <>
            <div style={{ textAlign: 'center', marginBottom: 24 }}>
              <div style={{
                width: 64, height: 64, borderRadius: '50%', margin: '0 auto 12px',
                background: `linear-gradient(135deg, ${PRIMARY}, #4a90d9)`,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}>
                <UserOutlined style={{ fontSize: 28, color: '#fff' }} />
              </div>
              <Title level={5} style={{ margin: 0 }}>{selectedRecord.displayName}</Title>
              <Text type="secondary">@{selectedRecord.username}</Text>
            </div>
            <Descriptions column={2} bordered size="small" labelStyle={{ fontWeight: 500 }}>
              <Descriptions.Item label="账号ID">{selectedRecord.id}</Descriptions.Item>
              <Descriptions.Item label="用户名">{selectedRecord.username}</Descriptions.Item>
              <Descriptions.Item label="姓名">{selectedRecord.displayName}</Descriptions.Item>
              <Descriptions.Item label="账号类型">
                <Tag color={selectedRecord.accountType === '主账号' ? 'gold' : 'blue'}>{selectedRecord.accountType}</Tag>
              </Descriptions.Item>
              <Descriptions.Item label="权限角色">
                {(selectedRecord.roles || []).length > 0
                  ? (selectedRecord.roles || []).map(r => (
                      <Tag key={r} color={r === '全部权限' ? 'gold' : r === '生产管理' ? 'blue' : r === '销售管理' ? 'green' : r === '财务管理' ? 'purple' : r === '采购管理' ? 'cyan' : 'default'}>{r}</Tag>
                    ))
                  : <Tag color={roleColorMap[selectedRecord.role] || 'default'}>
                      {roleLabelMap[selectedRecord.role] || selectedRecord.role}
                    </Tag>
                }
              </Descriptions.Item>
              <Descriptions.Item label="状态">
                <Badge status={selectedRecord.status === 'normal' ? 'success' : 'error'}
                  text={selectedRecord.status === 'normal' ? '正常' : '禁用'} />
              </Descriptions.Item>
              <Descriptions.Item label="所属部门">{selectedRecord.group || '无'}</Descriptions.Item>
              <Descriptions.Item label="创建时间">{selectedRecord.date}</Descriptions.Item>
              <Descriptions.Item label="最近登录" span={2}>
                {selectedRecord.lastLogin === '-' ? '从未登录' : selectedRecord.lastLogin}
              </Descriptions.Item>
              <Descriptions.Item label="备注" span={2}>{selectedRecord.remark || '-'}</Descriptions.Item>
            </Descriptions>
          </>
        )}
      </Drawer>

      {/* 编辑账号模态框 */}
      <Modal
        title={
          <Space>
            <EditOutlined style={{ color: PRIMARY }} />
            <span>编辑账号 - {selectedRecord?.displayName}</span>
          </Space>
        }
        open={editVisible}
        onCancel={() => { setEditVisible(false); updateEditPerms([]); editForm.resetFields(); }}
        onOk={handleEditConfirm}
        okText="保存修改"
        cancelText="取消"
        width={780}
      >
        <Form autoComplete="off" form={editForm} layout="vertical" scrollToFirstError style={{ marginTop: 16 }}
          onValuesChange={(changedValues) => {
            // 仅当用户手动更改角色时，合并新角色权限到独立权限）
            if (changedValues.roles) {
              const newRoles: string[] = changedValues.roles || [];
              if (newRoles.length > 0) {
                const newRolePerms = getMergedPermissions(newRoles);
                const current = editPermsRef.current;
                const existing = new Set(current);
                const toAdd = newRolePerms.filter(p => !existing.has(p));
                if (toAdd.length > 0) {
                  updateEditPerms(current.concat(toAdd));
                }
              }
            }
            if (changedValues.group !== undefined) {
              const nextGroupPerms = permissionsOfGroup(changedValues.group || '');
              const next = switchInheritedPermissions(
                editPermsRef.current,
                editGroupPermsRef.current,
                nextGroupPerms,
              );
              editGroupPermsRef.current = nextGroupPerms;
              updateEditPerms(next);
            }
          }}
        >
          <Form.Item name="displayName" label={selectedRecord?.accountType === '主账号' ? '姓名（注册联系人，不可修改）' : '姓名'} rules={[{ required: true, message: '请输入姓名' }]}>
            <Input placeholder="请输入姓名" prefix={<UserOutlined />} disabled={selectedRecord?.accountType === '主账号'} />
          </Form.Item>
          <Form.Item
            name="phone"
            label="手机号码"
            tooltip="选填；填写后该子账号可用手机号登录。若同一手机号同时绑定多个租户或多个子账号，手机号登录将被禁用，须使用用户名登录"
            rules={[
              { pattern: /^1[3-9]\d{9}$/, message: '请输入 11 位有效手机号）' },
            ]}
          >
            <Input placeholder="请输入手机号码（选填，可用于登录）" prefix={<MobileOutlined />} allowClear />
          </Form.Item>
          {/* 角色选填：新建子账号窗口已移除角色字段（分组是预设权限载体），
              若编辑窗强制必填，新建的子账号 roles 恒为空 → 任何权限修改都会被校验静默拦住 */}
          <Form.Item name="roles" label="权限角色（选填）" extra="不选角色时，子账号的预设权限由所属分组提供">
            <Select mode="multiple" placeholder="请选择角色（可多选，可不选）" allowClear>
              {getAllRoles().map(r => (
                <Option key={r.key} value={r.name}>{r.name}{r.isPreset ? ' (预设)' : ''}</Option>
              ))}
            </Select>
          </Form.Item>
          {/* 权限配置（单一区域）：左侧菜单复选框=菜单级授权（角色预设基础上追加），右侧三态=按键/字段细粒度覆写 */}
          <div style={{ marginBottom: 16 }}>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
              菜单前复选框＝该账号是否实际拥有此菜单（已含角色预设）：取消勾选角色预设带来的菜单会写入“禁止”覆写；
              采购商/加工厂平台菜单默认开放，取消勾选＝对该账号隐藏（写入禁止覆写）；右侧允许/禁止/继承为按键与字段的细粒度覆写（最高优先级）
            </Text>
            <div style={{ padding: 12, background: '#fafafa', borderRadius: 8, border: '1px solid #d9d9d9' }}>
              <PermEditor scopes={['supplier', 'purchaser', 'factory']} value={overrideDraft} onChange={setOverrideDraft}
                pageChecks={editPerms} onPageChecksChange={updateEditPerms} rolePresetKeys={editRolePresetKeys}
                inheritedValue={editGroupBaseValue} />
            </div>
          </div>
          <Form.Item name="group" label="所属部门">
            <Select placeholder="请选择部门（可选）" allowClear>
              {groups.map(g => (
                <Option key={g.name} value={g.name}>{g.name}</Option>
              ))}
            </Select>
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={3} placeholder="请输入备注信息" />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title={
          <Space>
            <UserAddOutlined style={{ color: '#52c41a' }} />
            <span>新建子账号</span>
          </Space>
        }
        open={addVisible}
        onCancel={() => { setAddVisible(false); addForm.resetFields(); }}
        onOk={handleAddConfirm}
        okText="创建账号"
        cancelText="取消"
        width={560}
      >
        <div style={{
          background: '#f6ffed', border: '1px solid #b7eb8f', borderRadius: 8,
          padding: '10px 16px', marginBottom: 20, marginTop: 8,
        }}>
          <InfoCircleOutlined style={{ color: '#52c41a', marginRight: 8 }} />
          <Text style={{ color: '#389e0d', fontSize: 13 }}>
            创建成功后，系统将自动生成初始密码，请提醒用户首次登录后修改密码
          </Text>
        </div>
        <Form autoComplete="off" form={addForm} layout="vertical" scrollToFirstError
          onValuesChange={(changedValues) => {
            if (changedValues.group !== undefined) {
              // 选择所属部门后自动继承部门权限（切换部门时移除上次自动继承的部门权限）
              const grpName: string = changedValues.group || '';
              const newGroupPerms = permissionsOfGroup(grpName);
              const prevSet = new Set(addGroupPermsRef.current);
              const kept = addPermsRef.current.filter(p => !prevSet.has(p));
              addGroupPermsRef.current = newGroupPerms;
              updateAddPerms(Array.from(new Set([...kept, ...newGroupPerms])));
            }
          }}
        >
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="username"
                label="用户名"
                rules={[
                  { required: true, message: '请输入用户名' },
                  ({ validator(_, value) {
                    if (!value) return Promise.resolve();
                    const result = validateTenantUsername(value);
                    return result.ok ? Promise.resolve() : Promise.reject(new Error(result.message));
                  } }),
                ]}
              >
                <Input placeholder="请输入用户名" prefix={<UserOutlined />} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item
                name="displayName"
                label="姓名"
                rules={[{ required: true, message: '请输入姓名' }]}
              >
                <Input placeholder="请输入姓名" prefix={<UserOutlined />} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="password"
                label="初始密码"
                rules={[
                  { required: true, message: '请设置初始密码' },
                  ({ getFieldValue }) => ({
                    validator(_, value) {
                      if (!value) return Promise.resolve();
                      const r = validatePassword(String(value), { username: String(getFieldValue('username') || '') });
                      return r.ok ? Promise.resolve() : Promise.reject(new Error(r.message));
                    },
                  }),
                ]}
              >
                <Input.Password placeholder="请设置初始密码（至少10位，12位以下需含字母+数字）" prefix={<LockOutlined />} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item
                name="confirmPassword"
                label="确认密码"
                dependencies={['password']}
                rules={[
                  { required: true, message: '请确认密码' },
                  ({ getFieldValue }) => ({
                    validator(_, value) {
                      if (!value || getFieldValue('password') === value) {
                        return Promise.resolve();
                      }
                      return Promise.reject(new Error('两次输入的密码不一致'));
                    },
                  }),
                ]}
              >
                <Input.Password placeholder="请再次输入密码" prefix={<LockOutlined />} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item
                name="phone"
                label="手机号码"
                tooltip="必填；用于新设备登录验证码接收与手机号登录。若同一手机号同时绑定多个租户或多个子账号，手机号登录将被禁用，须使用用户名登录"
                rules={[
                  { required: true, message: '请输入手机号码' },
                  { pattern: /^1[3-9]\d{9}$/, message: '请输入 11 位有效手机号）' },
                ]}
              >
                <Input placeholder="请输入手机号码（必填，用于登录验证码）" prefix={<MobileOutlined />} allowClear />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="group" label="所属部门" rules={[{ required: true, message: '请选择所属部门' }]}>
                <Select placeholder="请选择部门（子账号权限由部门预设承载）" allowClear>
                  {groups.map(g => (
                    <Option key={g.name} value={g.name}>
                      {g.name}{presetGroupSet.has(g.name) ? '（预设）' : ''}
                    </Option>
                  ))}
                </Select>
              </Form.Item>
            </Col>
          </Row>
          {/* 独立权限分配 */}
          <div style={{ marginBottom: 16 }}>
            <Button
              type="link"
              icon={addPermExpanded ? <LockOutlined /> : <SettingOutlined />}
              onClick={() => setAddPermExpanded(!addPermExpanded)}
              style={{ paddingLeft: 0, color: addPermExpanded ? PRIMARY : '#666' }}
            >
              {addPermExpanded ? '收起权限配置' : '展开独立权限配置'}
            </Button>
            {addPermExpanded && (
              <div style={{ marginTop: 8, padding: 12, background: '#fafafa', borderRadius: 8, border: '1px solid #d9d9d9', maxHeight: 300, overflowY: 'auto' }}>
                <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 12 }}>
                  此处设置的权限将在所属部门（分组）权限基础上额外追加，仅对此子账号生效
                </Text>
                <CustomPermSelector value={addPerms} onChange={updateAddPerms} roles={[]} />
              </div>
            )}
          </div>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} placeholder="请输入备注信息（选填）" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 重置密码模态框 */}
      <Modal
        title={
          <Space>
            <KeyOutlined style={{ color: '#faad14' }} />
            <span>重置密码 - {pwdAccount?.displayName}</span>
          </Space>
        }
        open={pwdVisible}
        onCancel={() => { setPwdVisible(false); pwdForm.resetFields(); }}
        onOk={handlePwdConfirm}
        okText="确认重置"
        cancelText="取消"
        width={450}
      >
        <div style={{
          background: '#fffbe6', border: '1px solid #ffe58f', borderRadius: 8,
          padding: '10px 16px', marginBottom: 20, marginTop: 8,
        }}>
          <WarningOutlined style={{ color: '#faad14', marginRight: 8 }} />
          <Text style={{ color: '#ad6800', fontSize: 13 }}>
            重置密码后，用户需使用新密码重新登录
          </Text>
        </div>
        <Form autoComplete="off" form={pwdForm} layout="vertical">
          <Form.Item
            name="newPassword"
            label="新密码"
            rules={[
              { required: true, message: '请输入新密码' },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  if (!value) return Promise.resolve();
                  const r = validatePassword(String(value), { username: pwdAccount?.username });
                  return r.ok ? Promise.resolve() : Promise.reject(new Error(r.message));
                },
              }),
            ]}
          >
            <Input.Password placeholder="请输入新密码（至少10位，12位以下需含字母+数字）" prefix={<LockOutlined />} />
          </Form.Item>
          <Form.Item
            name="confirmPassword"
            label="确认新密码"
            dependencies={['newPassword']}
            rules={[
              { required: true, message: '请确认新密码' },
              ({ getFieldValue }) => ({
                validator(_, value) {
                  if (!value || getFieldValue('newPassword') === value) {
                    return Promise.resolve();
                  }
                  return Promise.reject(new Error('两次输入的密码不一致'));
                },
              }),
            ]}
          >
            <Input.Password placeholder="请再次输入新密码" prefix={<LockOutlined />} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 登录日志弹窗 */}
      <Modal
        title={
          <Space>
            <SafetyCertificateOutlined style={{ color: PRIMARY }} />
            <span>登录日志（最近 100条）</span>
          </Space>
        }
        open={logVisible}
        onCancel={() => setLogVisible(false)}
        footer={<Button onClick={() => setLogVisible(false)}>关闭</Button>}
        width={700}
      >
        <div style={{ marginBottom: 12, textAlign: 'right' }}>
          <Button size="small" danger onClick={handleClearLogs} icon={<DeleteOutlined />}>清除日志</Button>
        </div>
        <Table
          dataSource={loginLogs}
          rowKey={(_, i) => String(i)}
          size="small"
          pagination={{ pageSize: 10 }}
          columns={[
            { title: '时间', dataIndex: 'time', key: 'time', width: 160 },
            { title: '账号', dataIndex: 'username', key: 'username', width: 120 },
            {
              title: '结果', dataIndex: 'success', key: 'success', width: 80,
              render: (v: boolean) => v
                ? <Tag color="success">成功</Tag>
                : <Tag color="error">失败</Tag>,
            },
            { title: '详情', dataIndex: 'detail', key: 'detail' },
          ]}
          locale={{ emptyText: '暂无登录日志' }}
        />
      </Modal>

      {/* ========== 分组管理弹窗 ========== */}
      <Modal
        title={editingGroup ? '编辑分组' : '新建分组'}
        open={groupModalVisible}
        onCancel={() => { setGroupModalVisible(false); groupForm.resetFields(); setGroupPerms([]); }}
        onOk={handleGroupModalOk}
        okText={editingGroup ? '保存' : '创建'}
        cancelText="取消"
        width={980}
      >
        <Form autoComplete="off" form={groupForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item name="name" label="分组名称" rules={[{ required: true, message: '请输入分组名称' }]}>
            <Input placeholder="例如：仓库、客服、运营" maxLength={20} />
          </Form.Item>
        </Form>

        {/* 组权限配置（与个人覆写同款三态编辑器：左菜单右明细，菜单/按键/字段查看编辑） */}
        <div style={{
          padding: 12, background: '#f0f5ff', borderRadius: 8,
          border: '1px solid #adc6ff', marginBottom: 16,
        }}>
          <Text strong style={{ fontSize: 13, color: PRIMARY }}>
            <SafetyCertificateOutlined style={{ marginRight: 6 }} />
            分组权限配置
          </Text>
          <div style={{ fontSize: 12, color: '#666', marginTop: 4, marginBottom: 12 }}>
            左侧菜单前复选框：勾选=组内成员拥有该页面权限，取消勾选=隐藏该页面（分组头复选框可整组切换）；
            点击菜单后右侧配置该菜单的进入/按键/字段（查看/编辑）权限；组权限低于个人显式覆写、高于角色层；组内成员自动生效。
          </div>
          <PermEditor scopes={['supplier', 'purchaser', 'factory']} value={groupPermDraft} onChange={setGroupPermDraft} menuCheckTri />
        </div>
      </Modal>

      {/* 账号导入预览弹窗 */}
      <Modal
        title={<Space><UploadOutlined style={{ color: '#1890ff' }} /><span>账号导入预览</span></Space>}
        open={importVisible}
        onCancel={() => { setImportVisible(false); setImportRows([]); }}
        onOk={handleImportConfirm}
        okText="确认导入"
        cancelText="取消"
        okButtonProps={{ disabled: !importRows.length || importRows.some(r => r.error) }}
        width={960}
      >
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message="所属分组、用户名、姓名、手机号码为必填项；账号权限自动继承所属分组权限；导入账号首次登录必须修改密码"
          description={groups.length ? undefined : '当前尚无分组，请先在分组管理中创建分组后再导入'}
        />
        <Table size="small" bordered rowKey="rowNo" pagination={false} scroll={{ y: 320 }}
          columns={[
            { title: '行号', dataIndex: 'rowNo', key: 'rowNo', width: 60 },
            { title: '所属分组', dataIndex: 'group', key: 'group', width: 110, render: (v: string) => v || <Text type="danger">缺失</Text> },
            { title: '用户名', dataIndex: 'username', key: 'username', width: 140 },
            { title: '姓名*', dataIndex: 'displayName', key: 'displayName', width: 100 },
            { title: '手机号码*', dataIndex: 'phone', key: 'phone', width: 130 },
            { title: '初始密码', key: 'password', width: 90, render: () => '••••••' },
            { title: '继承权限数', key: 'permCount', width: 90, render: (_: any, r: ImportAccountRow) => r.error ? '-' : `${permissionsOfGroup(r.group).length} 项` },
            { title: '校验结果', key: 'error', render: (_: any, r: ImportAccountRow) => r.error ? <Text type="danger">{r.error}</Text> : <Tag color="green">通过</Tag> },
          ]}
          dataSource={importRows}
          locale={{ emptyText: '暂无数据' }}
        />
      </Modal>

      </div>{/* 关闭右侧主内容区 */}
    </div>
  );
};

export default AccountManage;
