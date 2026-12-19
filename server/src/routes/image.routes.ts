/**
 * 图片空间（云端图片库）
 *
 * 设计要点：
 * - 二进制落盘 server/uploads/images/<ownerDir>/，由 Nginx 的 /uploads 静态直出，
 *   全平台任意账号可直接用 URL 引用（用户选择「全平台公开」）；
 * - 元信息（名称/尺寸/标签/引用位置）存数据集键 image_assets_<owner>，复用统一数据访问层，
 *   换电脑登录 /api/images 即可看到同一份图片清单；
 * - 引用位置 refs 由业务页面在使用图片时登记，图片空间详情页据此展示「被哪些地方引用」。
 *
 * 为什么不放进 /api/sync：图片是 MB 级二进制，整键上传会把数据集同步链路拖垮；
 * 索引本身很小（每张 ~200 字节），保留在数据集层便于按租户隔离与备份。
 */
import express, { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { store } from '../database/store';
import { requireSyncAuth, currentSyncUser, SyncUser } from '../middleware/syncGuard';
import { notifyDatasetUpdated } from '../ws/chat-ws';

const router = Router();
const notifyImageChanged = (owner: string): void => {
  try { notifyDatasetUpdated([owner], `image_assets_${owner}`); } catch { /* 页面聚焦刷新兜底 */ }
};
// P2 任务16：图片上传体（base64 原图+缩略图）上限 24m。权威上限由 app.ts 在 /api/images 路径专用解析器执行
// （先于全局 20m 命中），此处保留同款 24m 声明作文档与冗余防护，两处需保持一致；不得再用旧的全局 60mb。
router.use(express.json({ limit: '24mb' }));

/** 二进制同源兜底直出：生产域名站点由面板维护，可能缺 /uploads 静态别名（图片全 404），
 * 客户端 absoluteImageUrl 把 /uploads/images/* 统一改写到 /api/images/file/*，
 * 由 node 经 /api 反代链路同源直出（/api 在所有 vhost 都可达，与 /api/health 同链路）；
 * 读路径与写路径同用 UPLOAD_ROOT，天然自洽，不依赖任何 nginx 静态配置。
 * 路径约定不带扩展名：面板 vhost 存在图片扩展名正则拦截 location（.jpg/.png 结尾一律
 * 劫持到站点根致 404），服务端按二进制后缀逐个尝试命中。
 * 置于 requireSyncAuth 之前：二进制本就与 nginx alias 同款公开读（账号目录名含哈希不可猜）。 */
router.use('/file', (req: Request, res: Response) => {
  let rel = '';
  try {
    rel = decodeURIComponent(String(req.url || '').replace(/^\//, '').split('?')[0]);
  } catch { rel = ''; }
  const base = path.resolve(UPLOAD_ROOT, rel);
  if (!rel || !base.startsWith(path.resolve(UPLOAD_ROOT) + path.sep)) {
    res.status(404).json({ code: 404, message: '图片文件不存在' });
    return;
  }
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    const target = `${base}.${ext}`;
    if (fs.existsSync(target)) {
      res.set('Cache-Control', 'public, max-age=86400');
      res.set('X-Content-Type-Options', 'nosniff');
      res.sendFile(target, (err) => {
        if (err && !res.headersSent) res.status(404).json({ code: 404, message: '图片文件不存在' });
      });
      return;
    }
  }
  res.status(404).json({ code: 404, message: '图片文件不存在' });
});

router.use(requireSyncAuth);

/** 编译后 __dirname = server/dist/routes，与 app.ts 的 ../uploads 对齐到 server/uploads */
const UPLOAD_ROOT = path.join(__dirname, '../../uploads/images');

// 启动权限自愈：显式打开 uploads 链路读权限（chmod 不受 umask 影响），
// 防 umask 077 机器上历史目录/文件停留在 700/600 致 nginx 静态直出 403
fs.promises.mkdir(UPLOAD_ROOT, { recursive: true, mode: 0o755 })
  .then(async () => {
    await fs.promises.chmod(path.dirname(UPLOAD_ROOT), 0o755).catch(() => undefined);
    await fs.promises.chmod(UPLOAD_ROOT, 0o755).catch(() => undefined);
  })
  .catch(() => undefined);
/** 单张图片上限（base64 解码后字节） */
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_NAME_LEN = 120;
const MAX_REFS = 200;
const ALLOWED_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface ImageRef {
  /** 去重键：module/child/record/field */
  key: string;
  module: string;
  moduleLabel: string;
  childKey: string;
  childLabel: string;
  recordKey: string;
  recordName: string;
  field: string;
  at: number;
}

export interface ImageAsset {
  id: string;
  name: string;
  url: string;
  thumbUrl: string;
  mime: string;
  size: number;
  width: number;
  height: number;
  tags: string[];
  owner: string;
  uploader: string;
  /** 页面文件夹（如“品牌管理”“商品列表”）；旧图片缺省归入“未分类”。 */
  folder?: string;
  createdAt: number;
  updatedAt: number;
  refs: ImageRef[];
  /** 是否公开到「全平台图片」(scope=all)；缺省/undefined 视为公开（存量向后兼容），
   *  显式 false 表示私有（仅本人 scope=mine 可见）——营业执照/身份证/银行回单等敏感图应设私有 */
  public?: boolean;
}

const indexKeyOf = (owner: string): string => `image_assets_${owner}`;

/** 页面文件夹名会同时用于逻辑分类与磁盘子目录，过滤路径穿越及非法文件名字符。 */
export function normalizeImageFolder(raw: unknown): string {
  const parts = String(raw ?? '')
    .split(/[\\/]+/)
    .map(part => part
      .replace(/[\u0000-\u001f<>:"|?*]/g, '')
      .replace(/^\.+$/, '')
      .trim()
      .slice(0, 40))
    .filter(Boolean);
  return parts.slice(0, 4).join('/') || '未分类';
}

/**
 * 列表过滤条件用的目录名必须是「规范化后原样不变」的写法。normalizeImageFolder 会剥掉
 * 控制符/非法文件名字符、把点段变空、截断到 4 段 40 字符，因此 `a//b`、`a\\b`、`../x`、
 * `/a/` 与超长名称都能归一到同一个合法值；这些别名在等值比较里会被当成合法目录，
 * 所以入口处再校一次，非规范写法不参与匹配（也不能退化成「无过滤」而多返数据）。
 */
function isCanonicalFolderFilter(value: string): boolean {
  if (!value || value.includes('\\') || value.startsWith('/') || value.endsWith('/')) return false;
  return value.split('/').every((seg) => !!seg && !seg.includes('..'));
}

/** 账号目录名：保留可读前缀 + 哈希后缀，避免中文/特殊字符与同名碰撞 */
function ownerDir(owner: string): string {
  const safe = String(owner || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
  const hash = crypto.createHash('sha1').update(String(owner || '')).digest('hex').slice(0, 8);
  return `${safe || 'u'}_${hash}`;
}

function newId(): string {
  return `img_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

/** 将索引里的图片 url（/uploads/images/<ownerDir>/<file>，不带扩展名）解析为磁盘绝对路径（含路径穿越防护）；
 *  按允许的后缀逐个尝试命中，未命中返回 null。供鉴权直出端点 /:id/content 复用。 */
function resolveBinaryPath(url: string): string | null {
  const prefix = '/uploads/images/';
  if (!url || !url.startsWith(prefix)) return null;
  const rel = url.slice(prefix.length).replace(/\.[a-z0-9]+$/i, '');
  if (!rel) return null;
  const root = path.resolve(UPLOAD_ROOT);
  const base = path.resolve(UPLOAD_ROOT, rel);
  if (!base.startsWith(root + path.sep)) return null; // 路径穿越防护
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    const target = `${base}.${ext}`;
    if (fs.existsSync(target)) return target;
  }
  return null;
}

/** 索引读改写串行化：并发上传/改引用时避免相互覆盖（同账号并发写同一份索引 JSON） */
const lockChain = new Map<string, Promise<unknown>>();
function withOwnerLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
  const prev = lockChain.get(owner) || Promise.resolve();
  const next = prev.then(fn, fn);
  lockChain.set(owner, next.catch(() => undefined));
  return next;
}

async function readIndex(owner: string): Promise<ImageAsset[]> {
  try {
    const row = await store.getDataset(indexKeyOf(owner));
    if (!row) return [];
    const parsed = JSON.parse(row.dataset_json);
    return Array.isArray(parsed) ? (parsed as ImageAsset[]) : [];
  } catch {
    return [];
  }
}

async function writeIndex(owner: string, list: ImageAsset[]): Promise<number> {
  const ts = Date.now();
  await store.forceUpsertDataset(indexKeyOf(owner), JSON.stringify(list), owner, ts);
  return ts;
}

function parseDataUrl(dataUrl: unknown): { mime: string; buf: Buffer } | null {
  if (typeof dataUrl !== 'string') return null;
  // 只接受 base64 位图；显式拒绝 svg（可内嵌脚本，静态直出会形成同源 XSS）
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!m) return null;
  const mime = m[1].toLowerCase();
  if (!ALLOWED_MIME[mime]) return null;
  const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  if (buf.length === 0 || buf.length > MAX_BYTES) return null;
  return { mime, buf };
}

async function saveBinary(owner: string, id: string, suffix: string, dataUrl: unknown, folderInput?: unknown): Promise<{ url: string; size: number; mime: string } | null> {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  const folder = normalizeImageFolder(folderInput);
  const folderParts = folder === '未分类' ? [] : folder.split('/');
  const dir = path.join(UPLOAD_ROOT, ownerDir(owner), ...folderParts);
  // 显式模式位：nginx 静态直出用户与 node 写入用户不同时，默认 umask 可能产出不可读文件致线上 403
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o755 });
  // mkdir/writeFile 的 mode 参数会被 umask 掩码（umask 077 时落成 700/600），chmod 不受影响，补一刀保险
  await fs.promises.chmod(dir, 0o755).catch(() => undefined);
  const file = `${id}${suffix}.${ALLOWED_MIME[parsed.mime]}`;
  await fs.promises.writeFile(path.join(dir, file), parsed.buf, { mode: 0o644 });
  await fs.promises.chmod(path.join(dir, file), 0o644).catch(() => undefined);
  return {
    url: `/uploads/images/${[ownerDir(owner), ...folderParts, file].join('/')}`,
    size: parsed.buf.length,
    mime: parsed.mime,
  };
}

/** 删除本租户目录下的文件；只允许落在 UPLOAD_ROOT 内，防止路径穿越 */
async function removeBinary(url: string, owner: string): Promise<void> {
  try {
    const prefix = `/uploads/images/${ownerDir(owner)}/`;
    if (!url || !url.startsWith(prefix)) return;
    const target = path.resolve(UPLOAD_ROOT, url.slice('/uploads/images/'.length));
    if (!target.startsWith(path.resolve(UPLOAD_ROOT) + path.sep)) return;
    await fs.promises.unlink(target);
  } catch {
    /* 文件已不存在时忽略 */
  }
}

function sanitizeName(name: unknown, fallback = '未命名图片'): string {
  const text = String(name || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, MAX_NAME_LEN);
  return text || fallback;
}

function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    const v = String(t || '').trim().slice(0, 24);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeRef(raw: any, user: SyncUser): ImageRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const module = String(raw.module || '').slice(0, 48);
  const childKey = String(raw.childKey || '').slice(0, 48);
  const recordKey = String(raw.recordKey || '').slice(0, 96);
  const field = String(raw.field || 'image').slice(0, 32);
  if (!module || !recordKey) return null;
  return {
    key: `${module}/${childKey}/${recordKey}/${field}`,
    module,
    moduleLabel: String(raw.moduleLabel || '').slice(0, 32),
    childKey,
    childLabel: String(raw.childLabel || '').slice(0, 32),
    recordKey,
    recordName: String(raw.recordName || '').slice(0, 120),
    field,
    at: Date.now(),
  };
}

function addRef(list: ImageRef[], ref: ImageRef): ImageRef[] {
  const next = list.filter(r => r && r.key !== ref.key);
  next.push(ref);
  return next.slice(-MAX_REFS);
}

export interface ServerImageReferenceInput {
  module: string;
  moduleLabel?: string;
  childKey?: string;
  childLabel?: string;
  recordKey: string;
  recordName?: string;
  field?: string;
}

function serverRefOf(input: ServerImageReferenceInput): ImageRef {
  const module = String(input.module || '').slice(0, 48);
  const childKey = String(input.childKey || '').slice(0, 48);
  const recordKey = String(input.recordKey || '').slice(0, 96);
  const field = String(input.field || 'image').slice(0, 32);
  return {
    key: `${module}/${childKey}/${recordKey}/${field}`,
    module,
    moduleLabel: String(input.moduleLabel || '').slice(0, 32),
    childKey,
    childLabel: String(input.childLabel || '').slice(0, 32),
    recordKey,
    recordName: String(input.recordName || '').slice(0, 120),
    field,
    at: Date.now(),
  };
}

/** 图片空间既有相对 URL → 网页可直接用于 <img> 的同源读取地址。 */
export function imageDeliveryUrl(rawUrl: string): string {
  const value = String(rawUrl || '');
  if (!value.startsWith('/uploads/images/')) return value;
  return `/api/images/file/${value.slice('/uploads/images/'.length)}`.replace(/\.(jpg|jpeg|png|webp|gif)$/i, '');
}

/** 供专用业务表迁移/服务端写入时复用：按引用键查已有图片，保证重试幂等。 */
export async function findImageAssetByReference(owner: string, input: ServerImageReferenceInput): Promise<ImageAsset | null> {
  const ref = serverRefOf(input);
  const list = await readIndex(owner);
  return list.find(asset => Array.isArray(asset.refs) && asset.refs.some(item => item.key === ref.key)) || null;
}

export async function getImageAssetOnServer(owner: string, imageId: string): Promise<ImageAsset | null> {
  if (!owner || !imageId) return null;
  return (await readIndex(owner)).find(asset => asset.id === imageId) || null;
}

export async function getImageAssetMapOnServer(owner: string, imageIds: string[]): Promise<Map<string, ImageAsset>> {
  const wanted = new Set((imageIds || []).map(String).filter(Boolean));
  const result = new Map<string, ImageAsset>();
  if (!owner || wanted.size === 0) return result;
  const list = await readIndex(owner);
  for (const asset of list) {
    if (wanted.has(asset.id)) result.set(asset.id, asset);
  }
  return result;
}

/** 服务端内部创建私有图片空间资产（存量 Base64 截图迁移、回执转存）。 */
export async function createImageAssetOnServer(input: {
  owner: string;
  uploader: string;
  dataUrl: string;
  name?: string;
  width?: number;
  height?: number;
  tags?: string[];
  folder?: string;
  ref?: ServerImageReferenceInput;
}): Promise<ImageAsset> {
  const owner = String(input.owner || '').trim();
  if (!owner) throw new Error('图片归属账号不能为空');
  const ref = input.ref ? serverRefOf(input.ref) : null;
  if (ref) {
    const existing = (await readIndex(owner)).find(asset => Array.isArray(asset.refs) && asset.refs.some(item => item.key === ref.key));
    if (existing) return existing;
  }
  const id = newId();
  const folder = normalizeImageFolder(input.folder);
  const full = await saveBinary(owner, id, '', input.dataUrl, folder);
  if (!full) throw new Error('图片格式不支持或超过 8MB');
  const now = Date.now();
  const asset: ImageAsset = {
    id,
    name: sanitizeName(input.name, '未命名图片'),
    url: full.url,
    thumbUrl: full.url,
    mime: full.mime,
    size: full.size,
    width: Math.max(0, Number(input.width) || 0),
    height: Math.max(0, Number(input.height) || 0),
    tags: normalizeTags(input.tags || ['提现截图']),
    owner,
    uploader: String(input.uploader || 'system').slice(0, 191),
    folder,
    createdAt: now,
    updatedAt: now,
    refs: ref ? [ref] : [],
    public: false,
  };
  await withOwnerLock(owner, async () => {
    const list = await readIndex(owner);
    if (ref) {
      const existing = list.find(item => Array.isArray(item.refs) && item.refs.some(candidate => candidate.key === ref.key));
      if (existing) return;
    }
    list.push(asset);
    await writeIndex(owner, list);
  });
  notifyImageChanged(owner);
  return asset;
}

/** 专用业务表登记图片空间引用；重复调用按 ref.key 幂等更新。 */
export async function registerImageReferenceOnServer(owner: string, imageId: string, input: ServerImageReferenceInput): Promise<ImageAsset | null> {
  if (!owner || !imageId) return null;
  const ref = serverRefOf(input);
  let updated: ImageAsset | null = null;
  await withOwnerLock(owner, async () => {
    const list = await readIndex(owner);
    const asset = list.find(item => item.id === imageId);
    if (!asset) return;
    asset.refs = addRef(Array.isArray(asset.refs) ? asset.refs : [], ref);
    asset.updatedAt = Date.now();
    await writeIndex(owner, list);
    updated = asset;
  });
  if (updated) notifyImageChanged(owner);
  return updated;
}

/** 删除记录或替换截图时解除引用；图片二进制保留，由图片空间清理机制决定是否删除。 */
export async function unregisterImageReferenceOnServer(owner: string, imageId: string, input: ServerImageReferenceInput): Promise<boolean> {
  if (!owner || !imageId) return false;
  const ref = serverRefOf(input);
  let changed = false;
  await withOwnerLock(owner, async () => {
    const list = await readIndex(owner);
    const asset = list.find(item => item.id === imageId);
    if (!asset || !Array.isArray(asset.refs)) return;
    const next = asset.refs.filter(item => item.key !== ref.key);
    if (next.length === asset.refs.length) return;
    asset.refs = next;
    asset.updatedAt = Date.now();
    await writeIndex(owner, list);
    changed = true;
  });
  if (changed) notifyImageChanged(owner);
  return changed;
}

/** 列表项精简：详情页才需要完整 refs，列表返回引用数量即可，降低传输体积 */
function toListItem(a: ImageAsset) {
  return {
    id: a.id, name: a.name, url: a.url, thumbUrl: a.thumbUrl,
    mime: a.mime, size: a.size, width: a.width, height: a.height,
    tags: a.tags, owner: a.owner, uploader: a.uploader,
    folder: normalizeImageFolder(a.folder),
    createdAt: a.createdAt, updatedAt: a.updatedAt,
    // 默认私有：仅显式 public===true 才算公开，存量 undefined 一律视为私有（敏感证件不外泄）
    public: a.public === true,
    refCount: Array.isArray(a.refs) ? a.refs.length : 0,
  };
}

function sortByCreatedDesc(list: ImageAsset[]): ImageAsset[] {
  return [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// ============ 列表 ============

/** GET /api/images?scope=mine|all&q=&tag=&limit=&offset= */
router.get('/', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const scope = String(req.query.scope || 'mine');
    const q = String(req.query.q || '').trim().toLowerCase();
    const tag = String(req.query.tag || '').trim();
    const folderRaw = String(req.query.folder || '').trim();
    const folderFilter = folderRaw ? normalizeImageFolder(folderRaw) : '';
    // 非法/别名写法按「查无此目录」处理：不能因为规范化后不相等就当成没传过滤条件
    const folderRejected = !!folderRaw && (folderFilter !== folderRaw || !isCanonicalFolderFilter(folderFilter));
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    let all: ImageAsset[] = [];
    if (scope === 'all') {
      // 全平台公开模式：汇总各租户索引（索引键格式固定，避免遍历全部业务键）；
      // 只返回显式公开图（public === true），私有图与存量 undefined（营业执照/身份证/银行回单等）不泄露给其他租户
      const metas = await store.getAllMeta();
      const owners = metas
        .map(m => String(m.dataset_key || ''))
        .filter(k => k.startsWith('image_assets_'))
        .map(k => k.slice('image_assets_'.length))
        .filter(Boolean);
      const lists = await Promise.all(owners.map(o => readIndex(o)));
      all = lists.flat().filter(a => a.public === true);
    } else {
      all = await readIndex(user.owner || user.username);
    }

    let items = sortByCreatedDesc(all);
    if (q) {
      // 目录名参与自由文本检索只用于自己的图片库；scope=all 是跨租户公开库，
      // 不把目录名放进模糊匹配，避免用 q 去探测其他租户的目录结构（列表项本身已带 folder）
      const matchFolder = scope !== 'all';
      items = items.filter(a =>
        String(a.name || '').toLowerCase().includes(q) ||
        String(a.id || '').toLowerCase().includes(q) ||
        (matchFolder && normalizeImageFolder(a.folder).toLowerCase().includes(q)) ||
        (Array.isArray(a.tags) && a.tags.some(t => String(t).toLowerCase().includes(q))) ||
        (Array.isArray(a.refs) && a.refs.some(r => String(r.recordName || '').toLowerCase().includes(q)))
      );
    }
    if (tag) items = items.filter(a => Array.isArray(a.tags) && a.tags.includes(tag));
    if (folderRaw) items = folderRejected ? [] : items.filter(a => normalizeImageFolder(a.folder) === folderFilter);

    res.json({
      code: 0,
      data: {
        total: items.length,
        items: items.slice(offset, offset + limit).map(toListItem),
      },
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片列表读取失败' });
  }
});

/** GET /api/images/folders —— 页面文件夹及数量。 */
router.get('/folders', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const list = await readIndex(user.owner || user.username);
    const counter = new Map<string, number>();
    list.forEach(a => {
      const folder = normalizeImageFolder(a.folder);
      counter.set(folder, (counter.get(folder) || 0) + 1);
    });
    const data = [...counter.entries()]
      .sort((a, b) => (a[0] === '未分类' ? 1 : 0) - (b[0] === '未分类' ? 1 : 0) || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([folder, count]) => ({ folder, count }));
    res.json({ code: 0, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片文件夹读取失败' });
  }
});

/** GET /api/images/lookup?ids=a,b,c —— 业务页面按 id 批量解析图片 */
router.get('/lookup', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 200);
    if (ids.length === 0) { res.json({ code: 0, data: {} }); return; }
    const mine = await readIndex(user.owner || user.username);
    const map: Record<string, any> = {};
    for (const a of mine) if (ids.includes(a.id)) map[a.id] = toListItem(a);
    res.json({ code: 0, data: map });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片解析失败' });
  }
});

/** GET /api/images/tags —— 图片空间标签候选 */
router.get('/tags', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const list = await readIndex(user.owner || user.username);
    const counter = new Map<string, number>();
    list.forEach(a => (a.tags || []).forEach(t => counter.set(t, (counter.get(t) || 0) + 1)));
    const data = [...counter.entries()].sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count }));
    res.json({ code: 0, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '标签读取失败' });
  }
});

/** GET /api/images/:id —— 图片详情（含引用位置 refs） */
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const list = await readIndex(user.owner || user.username);
    const found = list.find(a => a.id === req.params.id);
    if (!found) { res.status(404).json({ code: 404, message: '图片不存在或已被删除' }); return; }
    // public 归一为布尔：存量 undefined 视为私有，前端开关状态与实际可见性一致
    res.json({ code: 0, data: { ...found, folder: normalizeImageFolder(found.folder), public: found.public === true, refs: Array.isArray(found.refs) ? found.refs : [] } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片详情读取失败' });
  }
});

/** GET /api/images/:id/content —— 鉴权直出图片二进制（P1 任务9）：
 *  挂在 requireSyncAuth 之后，必须登录；私有图（public!==true）仅归属者/开发者可读，
 *  公开图（public===true）任意登录者可读。响应带 Cache-Control: private + nosniff，
 *  杜绝私有证件图经共享缓存/嗅探泄露。?thumb=1 取缩略图。dev 可传 ?owner=<账号> 代看任意租户。 */
router.get('/:id/content', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json({ code: 400, message: '缺少图片 id' }); return; }
    const wantThumb = String(req.query.thumb || '') === '1';
    const owner = user.owner || user.username;
    let asset = (await readIndex(owner)).find(a => a.id === id);
    // dev 代看：显式指定 owner 时到该租户索引查
    if (!asset && user.role === 'dev' && req.query.owner) {
      asset = (await readIndex(String(req.query.owner))).find(a => a.id === id);
    }
    if (!asset) { res.status(404).json({ code: 404, message: '图片不存在或无权访问' }); return; }
    const isOwnerOrDev = user.role === 'dev' || String(asset.owner || owner) === owner;
    if (asset.public !== true && !isOwnerOrDev) {
      res.status(403).json({ code: 403, message: '无权访问该私有图片' });
      return;
    }
    const target = resolveBinaryPath(wantThumb && asset.thumbUrl ? asset.thumbUrl : asset.url);
    if (!target) { res.status(404).json({ code: 404, message: '图片文件不存在' }); return; }
    // 私有图禁止共享缓存；公开图也统一 private（已经鉴权通道，不入公共缓存）
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(target, (err) => {
      if (err && !res.headersSent) res.status(404).json({ code: 404, message: '图片文件不存在' });
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片读取失败' });
  }
});

// ============ 新增 / 修改 / 删除 ============

/** POST /api/images —— 上传一张图片（dataUrl 为原图，thumbDataUrl 为缩略图，可选） */
router.post('/', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const owner = user.owner || user.username;
    const { dataUrl, thumbDataUrl, name, width, height, tags } = req.body || {};
    const folder = normalizeImageFolder(req.body?.folder);

    const id = newId();
    const full = await saveBinary(owner, id, '', dataUrl, folder);
    if (!full) { res.status(400).json({ code: 400, message: '图片格式不支持或超过 8MB' }); return; }
    const thumb = await saveBinary(owner, id, '_t', thumbDataUrl, folder).catch(() => null);

    const now = Date.now();
    const asset: ImageAsset = {
      id,
      name: sanitizeName(name),
      url: full.url,
      thumbUrl: thumb ? thumb.url : full.url,
      mime: full.mime,
      size: full.size,
      width: Number(width) || 0,
      height: Number(height) || 0,
      tags: normalizeTags(tags),
      owner,
      uploader: user.username,
      folder,
      createdAt: now,
      updatedAt: now,
      refs: [],
      // 默认私有：仅当显式传 public===true 才公开（市场/发包图等跨平台展示场景）；
      // 营业执照/身份证/银行回单/付款截图等敏感图不再默认全平台可见
      public: req.body?.public === true,
    };
    const ref = normalizeRef(req.body?.ref, user);
    if (ref) asset.refs = [ref];

    await withOwnerLock(owner, async () => {
      const list = await readIndex(owner);
      list.push(asset);
      await writeIndex(owner, list);
    });

    notifyImageChanged(owner);
    res.json({ code: 0, data: asset });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片上传失败' });
  }
});

/** 把二进制写回索引已有 URL 路径（修复用）；路径穿越与越权目录一律拒绝 */
async function rewriteBinaryAt(url: string, owner: string, dataUrl: unknown): Promise<{ size: number; mime: string } | null> {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  const prefix = `/uploads/images/${ownerDir(owner)}/`;
  if (!url || !url.startsWith(prefix)) return null;
  const target = path.resolve(UPLOAD_ROOT, url.slice('/uploads/images/'.length));
  if (!target.startsWith(path.resolve(UPLOAD_ROOT) + path.sep)) return null;
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
  await fs.promises.chmod(path.dirname(target), 0o755).catch(() => undefined);
  await fs.promises.writeFile(target, parsed.buf, { mode: 0o644 });
  await fs.promises.chmod(target, 0o644).catch(() => undefined);
  return { size: parsed.buf.length, mime: parsed.mime };
}

/** POST /api/images/:id/repair —— 按原 ID 补登记二进制：云端文件缺失/不可读时，
 * 客户端用本机原图按索引 URL 原路补传恢复（URL 不变，业务引用不受影响） */
router.post('/:id/repair', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const owner = user.owner || user.username;
    const { dataUrl, thumbDataUrl } = req.body || {};
    let updated: ImageAsset | undefined;
    await withOwnerLock(owner, async () => {
      const list = await readIndex(owner);
      const found = list.find(a => a.id === req.params.id);
      if (!found) return;
      const full = await rewriteBinaryAt(found.url, owner, dataUrl);
      if (!full) return;
      if (found.thumbUrl && found.thumbUrl !== found.url) {
        await rewriteBinaryAt(found.thumbUrl, owner, thumbDataUrl || dataUrl).catch(() => null);
      }
      found.size = full.size;
      found.mime = full.mime;
      found.updatedAt = Date.now();
      await writeIndex(owner, list);
      updated = found;
    });
    if (!updated) { res.status(404).json({ code: 404, message: '图片不存在或二进制校验失败' }); return; }
    notifyImageChanged(owner);
    res.json({ code: 0, data: updated });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片修复失败' });
  }
});

/** PATCH /api/images/:id —— 改名 / 改标签 / 切换公开私有（仅图片归属者或 dev 可改，禁止改他人图片） */
router.patch('/:id', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const callerOwner = user.owner || user.username;
    const isDev = user.role === 'dev';
    // 目标归属：默认操作本人名下图片；dev 可显式传 owner 跨租户维护
    const reqOwner = String((req.body && req.body.owner) || req.query.owner || '').trim();
    const targetOwner = reqOwner || callerOwner;
    // 归属门禁：目标非本人名下时仅 dev 放行，普通用户改他人图片一律 403
    if (targetOwner !== callerOwner && !isDev) {
      res.status(403).json({ code: 403, message: '无权修改他人图片' });
      return;
    }
    // 在指定归属索引内应用补丁（改名/改标签/切换公开私有）
    const applyPatch = (own: string) => withOwnerLock(own, async () => {
      const list = await readIndex(own);
      const idx = list.findIndex(a => a.id === req.params.id);
      if (idx < 0) return null;
      const cur = list[idx];
      if (req.body && req.body.name !== undefined) cur.name = sanitizeName(req.body.name, cur.name);
      if (req.body && req.body.tags !== undefined) cur.tags = normalizeTags(req.body.tags);
      // 公开/私有切换：仅显式 true/'true' → 公开；其余（false/'false' 等）→ 私有
      if (req.body && req.body.public !== undefined) cur.public = (req.body.public === true || req.body.public === 'true');
      cur.updatedAt = Date.now();
      list[idx] = cur;
      await writeIndex(own, list);
      return cur;
    });
    let patched = await applyPatch(targetOwner);
    // 本人名下没找到且未显式指定 owner：反查是否属于他人，把「改他人图片」明确判为 403 而非 404
    if (!patched && !reqOwner) {
      const metas = await store.getAllMeta();
      const owners = metas
        .map(m => String(m.dataset_key || ''))
        .filter(k => k.startsWith('image_assets_'))
        .map(k => k.slice('image_assets_'.length))
        .filter(o => o && o !== callerOwner);
      let holder = '';
      for (const o of owners) {
        const list = await readIndex(o);
        if (list.some(a => a.id === req.params.id)) { holder = o; break; }
      }
      if (holder) {
        if (!isDev) { res.status(403).json({ code: 403, message: '无权修改他人图片' }); return; }
        patched = await applyPatch(holder);
      }
    }
    if (!patched) { res.status(404).json({ code: 404, message: '图片不存在或已被删除' }); return; }
    notifyImageChanged(targetOwner);
    res.json({ code: 0, data: { ...patched, public: patched.public === true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片修改失败' });
  }
});

/** DELETE /api/images/:id —— 删除图片（有引用时 biz=force 才允许强删） */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const owner = user.owner || user.username;
    const force = String(req.query.force || '') === '1';

    const result = await withOwnerLock(owner, async () => {
      const list = await readIndex(owner);
      const idx = list.findIndex(a => a.id === req.params.id);
      if (idx < 0) return { removed: null as ImageAsset | null, blocked: false, refs: [] as ImageRef[] };
      const target = list[idx];
      const refs = Array.isArray(target.refs) ? target.refs : [];
      if (refs.length > 0 && !force) return { removed: null, blocked: true, refs };
      list.splice(idx, 1);
      await writeIndex(owner, list);
      return { removed: target, blocked: false, refs };
    });

    if (result.blocked) {
      res.status(409).json({ code: 409, message: `该图片仍被 ${result.refs.length} 处引用，无法删除`, data: { refs: result.refs } });
      return;
    }
    if (!result.removed) { res.status(404).json({ code: 404, message: '图片不存在或已被删除' }); return; }
    await removeBinary(result.removed.url, owner);
    await removeBinary(result.removed.thumbUrl, owner);
    notifyImageChanged(owner);
    res.json({ code: 0, data: { deleted: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '图片删除失败' });
  }
});

// ============ 引用登记 ============

/** POST /api/images/:id/refs —— 新增/更新引用位置 */
router.post('/:id/refs', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const owner = user.owner || user.username;
    const ref = normalizeRef(req.body?.ref, user);
    if (!ref) { res.status(400).json({ code: 400, message: '引用信息不完整' }); return; }

    const updated = await withOwnerLock(owner, async () => {
      const list = await readIndex(owner);
      const idx = list.findIndex(a => a.id === req.params.id);
      if (idx < 0) return null;
      list[idx].refs = addRef(Array.isArray(list[idx].refs) ? list[idx].refs : [], ref);
      list[idx].updatedAt = Date.now();
      await writeIndex(owner, list);
      return list[idx];
    });
    if (!updated) { res.status(404).json({ code: 404, message: '图片不存在或已被删除' }); return; }
    notifyImageChanged(owner);
    res.json({ code: 0, data: updated });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '引用登记失败' });
  }
});

/** DELETE /api/images/:id/refs —— 解除一处引用 */
router.delete('/:id/refs', async (req: Request, res: Response) => {
  try {
    const user = currentSyncUser(req) as SyncUser;
    const owner = user.owner || user.username;
    const ref = normalizeRef(req.body?.ref, user);
    if (!ref) { res.status(400).json({ code: 400, message: '引用信息不完整' }); return; }

    const updated = await withOwnerLock(owner, async () => {
      const list = await readIndex(owner);
      const idx = list.findIndex(a => a.id === req.params.id);
      if (idx < 0) return null;
      list[idx].refs = (Array.isArray(list[idx].refs) ? list[idx].refs : []).filter(r => r.key !== ref.key);
      list[idx].updatedAt = Date.now();
      await writeIndex(owner, list);
      return list[idx];
    });
    if (!updated) { res.status(404).json({ code: 404, message: '图片不存在或已被删除' }); return; }
    notifyImageChanged(owner);
    res.json({ code: 0, data: updated });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message || '引用解除失败' });
  }
});

export default router;
