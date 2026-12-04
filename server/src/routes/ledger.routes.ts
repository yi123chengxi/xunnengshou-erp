/**
 * 总账科目汇总服务端计算接口（/api/ledger/*）
 *
 * 口径契约：科目汇总（会计账薄余额表 + 简易账薄数据源本期金额）一律服务端计算，
 * 客户端只消费返回结果，不得用本地缓存数据自行计算（用户定调，与剩余额度同源改造同构）。
 */
import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
import { marketOwnerOf } from '../services/market-listings';
import { computeLedgerSummary } from '../services/ledger-summary';

const router = Router();
router.use(verifyJWT);

const actorOf = (req: Request): string => String((req as any).user?.username || '');

/** GET /api/ledger/subject-summary?period=YYYY-MM —— 返回会计/简易两套汇总结果 */
router.get('/subject-summary', async (req: Request, res: Response) => {
  try {
    const owner = await marketOwnerOf(actorOf(req));
    const period = String(req.query.period || '');
    if (!/^\d{4}-\d{2}$/.test(period)) {
      res.status(400).json({ code: 400, message: 'period 参数必须为 YYYY-MM' });
      return;
    }
    res.json({ code: 200, data: await computeLedgerSummary(owner, period) });
  } catch (err: any) {
    console.error('[ledger] subject-summary error:', err?.message || err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

export default router;
