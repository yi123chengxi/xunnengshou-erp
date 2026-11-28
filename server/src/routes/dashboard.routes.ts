import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
const router = Router();
// 安全加固：全路由强制 JWT（历史匿名可读写的遗留接口面）
router.use(verifyJWT);

router.get('/', async (_req: Request, res: Response) => {
  res.json({ code: 200, data: { message: 'dashboard data' } });
});

export default router;
