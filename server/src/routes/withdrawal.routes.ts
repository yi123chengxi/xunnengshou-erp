/**
 * 提现记录专用真表接口。
 */
import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { currentSyncUser, SyncUser } from '../middleware/syncGuard';
import { resolveCompanyRoot } from '../services/storageUsage';
import { notifyDatasetUpdated } from '../ws/chat-ws';
import {
  confirmWithdrawal,
  createWithdrawal,
  editWithdrawal,
  getWithdrawal,
  listWithdrawals,
  removeWithdrawal,
  revokeWithdrawal,
} from '../services/withdrawal-records';

const router = Router();
router.use(verifyJWT);
router.use((_req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, max-age=0, must-revalidate');
  next();
});

function userOf(req: Request): SyncUser {
  return currentSyncUser(req) as SyncUser;
}

async function ownerOf(req: Request): Promise<{ owner: string; actor: string }> {
  const user = userOf(req);
  if (!user?.username) throw Object.assign(new Error('未登录'), { status: 401 });
  const owner = await resolveCompanyRoot(user.username).catch(() => user.owner || user.username);
  return { owner, actor: user.username };
}

function failure(res: Response, err: any) {
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error('[withdrawals] request error:', err?.message || err);
  res.status(status).json({ code: status, message: err?.message || '提现记录操作失败' });
}

function notifyChanged(owner: string) {
  try { notifyDatasetUpdated([owner], `withdrawal_records_${owner}`); } catch { /* ignore */ }
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    const data = await listWithdrawals(owner, {
      shopName: String(req.query.shopName || '').trim() || undefined,
      bankAccountNo: String(req.query.bankAccountNo || '').trim() || undefined,
      operator: String(req.query.operator || '').trim() || undefined,
      dateStart: String(req.query.dateStart || '').trim() || undefined,
      dateEnd: String(req.query.dateEnd || '').trim() || undefined,
      status: ['pending_confirm', 'confirmed', 'voided'].includes(String(req.query.status || ''))
        ? String(req.query.status) as any
        : '',
      limit: Number(req.query.limit) || 300,
      offset: Number(req.query.offset) || 0,
    });
    res.json({ code: 200, data });
  } catch (err: any) { failure(res, err); }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    const data = await getWithdrawal(owner, String(req.params.id || ''));
    if (!data) { res.status(404).json({ code: 404, message: '提现记录不存在' }); return; }
    res.json({ code: 200, data });
  } catch (err: any) { failure(res, err); }
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const { owner, actor } = await ownerOf(req);
    const data = await createWithdrawal(owner, actor, req.body || {});
    notifyChanged(owner);
    res.json({ code: 200, data });
  } catch (err: any) { failure(res, err); }
});

router.patch('/:id', async (req: Request, res: Response) => {
  try {
    const { owner, actor } = await ownerOf(req);
    const data = await editWithdrawal(owner, actor, String(req.params.id || ''), req.body || {});
    notifyChanged(owner);
    res.json({ code: 200, data });
  } catch (err: any) { failure(res, err); }
});

router.post('/:id/confirm', async (req: Request, res: Response) => {
  try {
    const { owner, actor } = await ownerOf(req);
    const data = await confirmWithdrawal(owner, actor, String(req.params.id || ''));
    notifyChanged(owner);
    res.json({ code: 200, data });
  } catch (err: any) { failure(res, err); }
});

router.post('/:id/revoke', async (req: Request, res: Response) => {
  try {
    const { owner, actor } = await ownerOf(req);
    const data = await revokeWithdrawal(owner, actor, String(req.params.id || ''));
    notifyChanged(owner);
    res.json({ code: 200, data });
  } catch (err: any) { failure(res, err); }
});

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    const removed = await removeWithdrawal(owner, String(req.params.id || ''));
    if (!removed) { res.status(404).json({ code: 404, message: '提现记录不存在' }); return; }
    notifyChanged(owner);
    res.json({ code: 200, data: { removed: true } });
  } catch (err: any) { failure(res, err); }
});

export default router;
