import { Router, Request, Response } from 'express';
import { verifyJWT } from './auth.routes';
const router = Router();
// 安全加固：全路由强制 JWT（历史匿名可读写的遗留接口面）
router.use(verifyJWT);

router.get('/', async (req: Request, res: Response) => {
  try {
    const pool = (await import('../database/init')).default;
    const [rows]: any = await pool.execute('SELECT * FROM materials ORDER BY id DESC');
    res.json({ code: 200, data: rows });
  } catch (error: any) {
    res.status(500).json({ code: 500, message: error.message });
  }
});

export default router;
