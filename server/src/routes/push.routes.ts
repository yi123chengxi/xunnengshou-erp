/**
 * Web Push 推送通知路由
 * 使用 VAPID 协议实现系统级通知（浏览器关闭后仍可收到）
 */
import { Router, Request, Response } from 'express';
import webpush from 'web-push';
import dotenv from 'dotenv';
import { store } from '../database/store';
import { verifyJWT } from './auth.routes';

dotenv.config();

const router = Router();

// ============ VAPID 初始化 ============
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@factory-management.local';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  console.log('✅ Web Push VAPID 已初始化');
} else {
  console.warn('⚠️  VAPID 密钥未配置，推送功能不可用');
}

// ============ GET /api/push/vapid-public-key ============
// 返回 VAPID 公钥（前端需要用来生成订阅）
router.get('/vapid-public-key', (_req: Request, res: Response) => {
  if (!VAPID_PUBLIC_KEY) {
    return res.status(500).json({ code: 500, message: 'VAPID 公钥未配置' });
  }
  res.json({ code: 0, data: { publicKey: VAPID_PUBLIC_KEY } });
});

// ============ POST /api/push/subscribe ============
// 保存用户的推送订阅信息（安全加固：须登录，订阅归属以 JWT 主体为准，防匿名替他人订阅/退订）
router.post('/subscribe', verifyJWT, async (req: Request, res: Response) => {
  try {
    const { subscription } = req.body;
    const username = String((req as any).user?.username || '');
    if (!username || !subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ code: 400, message: '缺少必要参数' });
    }
    const userAgent = req.headers['user-agent'] || '';
    await store.upsertPushSub(
      username,
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
      userAgent
    );
    console.log(`📬 推送订阅已保存: ${username}`);
    res.json({ code: 0, message: '订阅成功' });
  } catch (err: any) {
    console.error('保存推送订阅失败:', err.message);
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ POST /api/push/unsubscribe ============
// 删除推送订阅
router.post('/unsubscribe', verifyJWT, async (req: Request, res: Response) => {
  try {
    const { endpoint } = req.body;
    const username = String((req as any).user?.username || '');
    if (endpoint) {
      await store.deletePushSub(endpoint);
    } else if (username) {
      await store.deletePushSubsByUsername(username);
    }
    res.json({ code: 0, message: '已取消订阅' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ POST /api/push/send ============
// 向指定用户发送推送通知
router.post('/send', verifyJWT, async (req: Request, res: Response) => {
  // 业务提醒已统一迁移到打印客户端，保留接口返回成功以避免旧版网页重试报错。
  res.json({ code: 0, message: '浏览器提醒已停用，请使用打印客户端', sent: 0, total: 0 });
});

// ============ 内部调用函数：向指定用户推送通知 ============
export async function sendPushToUser(
  _username: string,
  _title: string,
  _body: string,
  _data?: Record<string, any>
): Promise<{ sent: number; total: number }> {
  return { sent: 0, total: 0 };
}

export default router;
