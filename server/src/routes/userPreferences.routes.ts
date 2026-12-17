/**
 * 账号级界面偏好。
 *
 * 固定标签属于“个人使用习惯”，不是租户业务数据：同一账号换浏览器/电脑应恢复，
 * 但主账号与子账号、不同租户账号之间绝不能互相覆盖。因此读写目标始终取自 JWT，
 * 不接受客户端传入用户名；存储键按用户名哈希隔离，复用现有 system_settings 键值表。
 */
import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { store } from '../database/store';

type PreferenceScope = 'supplier' | 'purchaser';

interface PinnedTabPreference {
  key: string;
  title: string;
  path: string;
  pinned: true;
}

const PREFERENCE_PREFIX = 'ui_pinned_tabs_v1_';
const VALID_SCOPES = new Set<PreferenceScope>(['supplier', 'purchaser']);
const MAX_TABS = 80;
const MAX_KEY_LENGTH = 160;
const MAX_TITLE_LENGTH = 120;
const MAX_PATH_LENGTH = 500;

const router = Router();

router.use(verifyJWT);
router.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.vary('Authorization');
  next();
});

function currentUsername(req: Request): string {
  const user = (req as any).user as { username?: unknown } | undefined;
  return String(user?.username || '').trim();
}

function normalizeScope(value: unknown): PreferenceScope | null {
  const scope = String(value || '').trim() as PreferenceScope;
  return VALID_SCOPES.has(scope) ? scope : null;
}

function settingKey(username: string, scope: PreferenceScope): string {
  const digest = crypto.createHash('sha256').update(username).digest('hex').slice(0, 32);
  return `${PREFERENCE_PREFIX}${scope}_${digest}`;
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

function sanitizePinnedTabs(value: unknown): PinnedTabPreference[] {
  if (!Array.isArray(value)) return [];
  const out: PinnedTabPreference[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (out.length >= MAX_TABS) break;
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const key = cleanText(item.key, MAX_KEY_LENGTH);
    const title = cleanText(item.title, MAX_TITLE_LENGTH);
    const path = cleanText(item.path, MAX_PATH_LENGTH);
    if (!key || !title || !path || seen.has(key)) continue;
    // 标签地址只能是站内路径，避免历史脏数据借导航跳到外部协议或协议相对地址。
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) continue;
    seen.add(key);
    out.push({ key, title, path, pinned: true });
  }
  return out;
}

function parseStoredPreference(raw: string | undefined): {
  exists: boolean;
  items: PinnedTabPreference[];
  updatedAt: number;
} {
  if (!raw) return { exists: false, items: [], updatedAt: 0 };
  try {
    const parsed = JSON.parse(raw);
    return {
      exists: true,
      items: sanitizePinnedTabs(parsed?.items),
      updatedAt: Number(parsed?.updatedAt) || 0,
    };
  } catch {
    // 旧值损坏时按“尚无云端偏好”处理，让客户端用本机现有固定标签重新建立，
    // 避免坏 JSON 永久卡住所有设备的读取。
    return { exists: false, items: [], updatedAt: 0 };
  }
}

router.get('/pinned-tabs', async (req: Request, res: Response) => {
  try {
    const scope = normalizeScope(req.query.scope);
    if (!scope) {
      res.status(400).json({ code: 400, message: '偏好类型不合法' });
      return;
    }
    const username = currentUsername(req);
    if (!username) {
      res.status(401).json({ code: 401, message: '未登录或登录已过期' });
      return;
    }
    const raw = await store.getSetting(settingKey(username, scope));
    const parsed = parseStoredPreference(raw);
    res.json({ code: 200, data: { scope, ...parsed } });
  } catch (err: any) {
    console.error('[user-preferences] read error:', err?.message || err);
    res.status(500).json({ code: 500, message: '个人标签设置读取失败' });
  }
});

router.put('/pinned-tabs', async (req: Request, res: Response) => {
  try {
    const scope = normalizeScope(req.body?.scope);
    if (!scope) {
      res.status(400).json({ code: 400, message: '偏好类型不合法' });
      return;
    }
    if (!Array.isArray(req.body?.items)) {
      res.status(400).json({ code: 400, message: '固定标签数据格式不正确' });
      return;
    }
    if (req.body.items.length > MAX_TABS) {
      res.status(400).json({ code: 400, message: `固定标签最多 ${MAX_TABS} 个` });
      return;
    }
    const username = currentUsername(req);
    if (!username) {
      res.status(401).json({ code: 401, message: '未登录或登录已过期' });
      return;
    }
    const items = sanitizePinnedTabs(req.body.items);
    const updatedAt = Date.now();
    await store.setSetting(
      settingKey(username, scope),
      JSON.stringify({ version: 1, items, updatedAt }),
    );
    res.json({ code: 200, data: { scope, exists: true, items, updatedAt } });
  } catch (err: any) {
    console.error('[user-preferences] save error:', err?.message || err);
    res.status(500).json({ code: 500, message: '个人标签设置保存失败' });
  }
});

export default router;
