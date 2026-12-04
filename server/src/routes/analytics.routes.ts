import { Router, Request, Response } from 'express';
import { verifyJWT, JWTPayload } from './auth.routes';
import { resolveCompanyRoot } from '../services/storageUsage';
import {
  bossDashboard,
  customerCreditSummary,
  loadAnalyticsSources,
  normalizeAnalyticsSourceNames,
  pageRows,
  purchaserDashboard,
  supplierDashboard,
  supplierPaySummary,
} from '../services/analytics';

const router = Router();
router.use(verifyJWT);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  next();
});

async function ownerOf(req: Request): Promise<{ username: string; owner: string }> {
  const user = (req as any).user as JWTPayload;
  const username = String(user.username || '');
  const owner = await resolveCompanyRoot(user.owner || username).catch(() => user.owner || username);
  return { username, owner };
}

router.get('/summary', async (req: Request, res: Response) => {
  try {
    const { username, owner } = await ownerOf(req);
    const scope = String(req.query.scope || '');
    if (!owner || !username) {
      res.status(401).json({ code: 401, message: '登录身份无效' });
      return;
    }
    if (scope === 'supplier-pay') {
      res.json({ code: 200, data: await supplierPaySummary(owner) });
      return;
    }
    if (scope === 'purchaser-dashboard') {
      res.json({ code: 200, data: await purchaserDashboard(owner, username) });
      return;
    }
    if (scope === 'supplier-dashboard') {
      res.json({ code: 200, data: await supplierDashboard(owner) });
      return;
    }
    if (scope === 'boss') {
      res.json({ code: 200, data: await bossDashboard(owner) });
      return;
    }
    res.status(400).json({ code: 400, message: '不支持的统计范围' });
  } catch (error: any) {
    console.error('[analytics] summary error:', error?.message || error);
    res.status(500).json({ code: 500, message: '统计数据加载失败' });
  }
});

router.get('/sources', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    if (!owner) {
      res.status(401).json({ code: 401, message: '登录身份无效' });
      return;
    }
    const sources = normalizeAnalyticsSourceNames(req.query.names);
    if (sources.length === 0) {
      res.status(400).json({ code: 400, message: '请提供统计数据源' });
      return;
    }
    res.json({
      code: 200,
      data: {
        generatedAt: new Date().toISOString(),
        sources: await loadAnalyticsSources(owner, sources),
      },
    });
  } catch (error: any) {
    console.error('[analytics] sources error:', error?.message || error);
    res.status(500).json({ code: 500, message: '统计数据源加载失败' });
  }
});

router.get('/customer-credit', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    const customerName = String(req.query.name || '').trim();
    if (!owner || !customerName) {
      res.status(400).json({ code: 400, message: '客户名称不能为空' });
      return;
    }
    const data = await customerCreditSummary(owner, customerName);
    if (!data) {
      res.status(404).json({ code: 404, message: '未找到客户档案' });
      return;
    }
    res.json({ code: 200, data });
  } catch (error: any) {
    console.error('[analytics] customer-credit error:', error?.message || error);
    res.status(500).json({ code: 500, message: '客户剩余额度计算失败' });
  }
});

router.get('/rows', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    const source = String(req.query.source || '');
    const allowed = normalizeAnalyticsSourceNames([source]);
    if (!owner || allowed.length !== 1) {
      res.status(400).json({ code: 400, message: '不支持的统计数据源' });
      return;
    }
    res.json({ code: 200, data: await pageRows(owner, allowed[0]) });
  } catch (error: any) {
    console.error('[analytics] rows error:', error?.message || error);
    res.status(500).json({ code: 500, message: '统计数据加载失败' });
  }
});

export default router;
