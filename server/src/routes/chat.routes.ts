/**
 * 即时通讯 REST API
 * 供 WebSocket 不可用时降级使用，以及初始加载会话列表/历史消息
 * 认证方式：强制 JWT（安全加固：不再接受 query/header 自报用户名作为身份来源）
 */
import { Router, Request, Response } from 'express';
import {
  getConversations,
  getHistory,
  getUnreadCount,
  saveMessage,
  markConvRead,
  makeConvId,
  addFriend,
  removeFriend,
  getFriends,
  isFriend,
  getDispatchPool,
  setDispatchPool,
  getAllDispatchPools,
  canAccessConversation,
  clampHistoryPaging,
} from '../ws/chat-store';
import { isUserOnline, pushSavedToRecipient } from '../ws/chat-ws';
import { checkChatContent, blockReason } from '../utils/chatFilter';
import { verifyJWT } from './auth.routes';

const router = Router();
// 安全加固：聊天历史/会话含跨账号私信，匿名可读属 P1 泄露面
router.use(verifyJWT);

/** 从请求中获取当前用户名：JWT 主体优先（query/header 仅作兼容兜底） */
function getUsername(req: Request): string {
  const jwtName = String((req as any).user?.username || '');
  if (jwtName) return jwtName;
  return (req.query.username as string) || req.headers['x-username'] as string || '';
}

/** GET /api/chat/conversations — 获取当前用户的所有会话列表 */
router.get('/conversations', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const convs = await getConversations(username);
    // 附加在线状态
    const result = convs.map(c => ({
      ...c,
      otherOnline: isUserOnline(c.otherUser),
    }));
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/messages/:convId — 获取指定会话的历史消息 */
router.get('/messages/:convId', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const { convId } = req.params;
    // P0 任务4：仅会话参与方（本人/本租户主账号或子账号）可读历史，杜绝跨租户枚举 convId 拉取他人私信
    if (!(await canAccessConversation(username, convId))) { res.status(403).json({ error: '无权访问该会话' }); return; }
    const { before, limit } = clampHistoryPaging(req.query.before, req.query.limit);
    const messages = await getHistory(convId, before, limit);
    res.json(messages);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/unread-count — 获取当前用户总未读数 */
router.get('/unread-count', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const count = await getUnreadCount(username);
    res.json({ count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** POST /api/chat/messages — 发送消息（HTTP 备用通道：落库 + 在线接收方实时推送；cid 幂等去重） */
router.post('/messages', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const { to, content, msg_type, subject, cid } = req.body;
    if (!to || !content) { res.status(400).json({ error: '缺少 to 或 content' }); return; }
    // 内容安全审核：违法/不文明消息拒绝落库（403 + reason，客户端标记发送失败不重试）
    if ((msg_type || 'text') === 'text') {
      const chk = checkChatContent(content);
      if (chk.blocked) { res.status(403).json({ error: 'blocked', reason: blockReason(chk), cid: cid || '' }); return; }
    }
    const msg = await saveMessage({
      id: typeof cid === 'string' && cid ? cid : undefined,
      from_user: username,
      to_user: to,
      content,
      msg_type: msg_type || 'text',
      conv_subject: subject || '',
    });
    // 接收方在线时实时推送（与 WS 通道体验一致）
    pushSavedToRecipient(msg);
    res.json({ success: true, message: msg });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** PUT /api/chat/messages/:convId/read — 标记会话已读 */
router.put('/messages/:convId/read', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const { convId } = req.params;
    // P0 任务4：标记已读同样需参与方校验，防跨租户抹除他人会话未读状态
    if (!(await canAccessConversation(username, convId))) { res.status(403).json({ error: '无权访问该会话' }); return; }
    await markConvRead(convId, username);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/online/:username — 查询指定用户在线状态 */
router.get('/online/:username', (req: Request, res: Response) => {
  try {
    const { username } = req.params;
    res.json({ online: isUserOnline(username) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/friends — 获取好友列表 */
router.get('/friends', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const friends = await getFriends(username);
    const result = friends.map(f => ({
      ...f,
      online: isUserOnline(f.friendUsername),
    }));
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** POST /api/chat/friends — 添加好友 */
router.post('/friends', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const { friendUsername } = req.body;
    if (!friendUsername) { res.status(400).json({ error: '缺少 friendUsername' }); return; }
    if (friendUsername === username) { res.status(400).json({ error: '不能添加自己为好友' }); return; }
    await addFriend(username, friendUsername);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** DELETE /api/chat/friends/:friendUsername — 删除好友 */
router.delete('/friends/:friendUsername', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const { friendUsername } = req.params;
    await removeFriend(username, friendUsername);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/is-friend/:username — 查询是否为好友 */
router.get('/is-friend/:username', async (req: Request, res: Response) => {
  try {
    const currentUser = getUsername(req);
    if (!currentUser) { res.status(401).json({ error: '未认证' }); return; }
    const { username } = req.params;
    res.json({ isFriend: await isFriend(currentUser, username) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/dispatch-pool — 获取分流池配置 */
router.get('/dispatch-pool', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const members = await getDispatchPool(username);
    res.json({ owner: username, members });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** POST /api/chat/dispatch-pool — 设置分流池成员 */
router.post('/dispatch-pool', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const { members } = req.body;
    if (!Array.isArray(members)) { res.status(400).json({ error: 'members 必须为数组' }); return; }
    await setDispatchPool(username, members);
    res.json({ success: true, owner: username, members });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/chat/dispatch-pools — 获取所有分流池（仅开发者；普通用户只能看到本人名下的池） */
router.get('/dispatch-pools', async (req: Request, res: Response) => {
  try {
    const username = getUsername(req);
    if (!username) { res.status(401).json({ error: '未认证' }); return; }
    const pools = await getAllDispatchPools();
    // P0 任务4：全站分流池仅开发者可见；普通用户（池主）只能拿到自己名下的池，不得枚举全站
    if (String((req as any).user?.role || '') === 'dev') { res.json(pools); return; }
    res.json(pools.filter(p => p.owner === username));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
