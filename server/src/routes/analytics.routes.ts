import { Router, Request, Response } from 'express';
import { verifyJWT, JWTPayload } from './auth.routes';
import { resolveCompanyRoot } from '../services/storageUsage';
import { canViewMenus } from '../services/wxPerms';
import { store } from '../database/store';
import {
  accountingReport,
  bossDashboard,
  customerCreditSummary,
  loadAnalyticsSources,
  normalizeAnalyticsSourceNames,
  orderProfitReport,
  pageRows,
  purchaserBillsReport,
  purchaserDashboard,
  salaryReport,
  shopOperationsReport,
  supplierDashboard,
  supplierPayDetail,
  supplierPaySummary,
  supplierPaySummaryLight,
  warehouseReport,
} from '../services/analytics';
import { productionMaterialSummary } from '../services/productionMaterialSummary';

const router = Router();
router.use(verifyJWT);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  next();
});

router.get('/production-material-summary', async (req: Request, res: Response) => {
  try {
    const { owner } = await ownerOf(req);
    const orderKey = String(req.query.orderKey || '').trim();
    if (!owner || !orderKey) {
      res.status(400).json({ code: 400, message: '缺少生产订单编号' });
      return;
    }
    res.json({ code: 200, data: await productionMaterialSummary(owner, orderKey) });
  } catch (error: any) {
    const status = Number(error?.status) || 500;
    console.error('[production-material-summary] error:', error?.message || error);
    res.status(status).json({
      code: status,
      message: status === 500 ? '物料清单生成失败' : error.message,
    });
  }
});

async function ownerOf(req: Request): Promise<{ username: string; owner: string }> {
  const user = (req as any).user as JWTPayload;
  const username = String(user.username || '');
  const owner = await resolveCompanyRoot(user.owner || username).catch(() => user.owner || username);
  return { username, owner };
}

/** 老板看板是独立菜单点，不能只靠小程序隐藏入口；接口本身必须复算同一权限。 */
async function canUseBossDashboard(username: string): Promise<boolean> {
  if (!username) return false;
  const perms = await canViewMenus(username, [
    'finance/boss-dashboard',
    'purchaser/finance/boss-dashboard',
  ]);
  if (perms['finance/boss-dashboard']) return true;
  if (!perms['purchaser/finance/boss-dashboard']) return false;
  try {
    const registry = await store.getDataset('registeredUsers');
    const users = JSON.parse(registry?.dataset_json || '[]');
    const me = Array.isArray(users) ? users.find((u: any) => String(u?.username || '') === username) : null;
    const role = String(me?.role || '').toLowerCase();
    return role.split(',').map((s: string) => s.trim()).some((s: string) => s === 'purchaser' || s === 'both');
  } catch {
    return false;
  }
}

async function warehouseAnalysisDisplayScope(owner: string, username: string): Promise<string | null> {
  if (!owner || !username || username === owner) return null;
  try {
    const managers = await store.getDataset(`ws_managers_${owner}`);
    const raw = managers ? JSON.parse(managers.dataset_json || 'null') : null;
    const view = Array.isArray(raw) ? raw : (Array.isArray(raw?.viewManagers) ? raw.viewManagers : []);
    const edit = Array.isArray(raw) ? raw : (Array.isArray(raw?.editManagers) ? raw.editManagers : []);
    if (view.map(String).includes(username) || edit.map(String).includes(username)) return null;
  } catch { /* 权限读取失败时按最小权限继续过滤 */ }
  try {
    const registry = await store.getDataset('registeredUsers');
    const users = JSON.parse(registry?.dataset_json || '[]');
    const me = Array.isArray(users) ? users.find((u: any) => String(u?.username || '') === username) : null;
    return String(me?.displayName || me?.contactPerson || me?.name || username);
  } catch {
    return username;
  }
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
    if (scope === 'supplier-pay-list') {
      res.json({ code: 200, data: await supplierPaySummaryLight(owner) });
      return;
    }
    if (scope === 'supplier-pay-detail') {
      const identity = String(req.query.identity || '').trim();
      if (!identity) {
        res.status(400).json({ code: 400, message: '缺少供应商标识' });
        return;
      }
      res.json({ code: 200, data: await supplierPayDetail(owner, identity) });
      return;
    }
    if (scope === 'customer-credit') {
      res.json({ code: 200, data: await customerCreditSummary(owner) });
      return;
    }
    if (scope === 'accounting-report') {
      res.json({ code: 200, data: await accountingReport(owner, String(req.query.period || '')) });
      return;
    }
    if (scope === 'shop-operations') {
      res.json({
        code: 200,
        data: await shopOperationsReport(
          owner,
          String(req.query.month || ''),
          String(req.query.platform || 'dev'),
        ),
      });
      return;
    }
    if (scope === 'warehouse-report') {
      res.json({
        code: 200,
        data: await warehouseReport(owner, String(req.query.month || ''), username),
      });
      return;
    }
    if (scope === 'order-profit') {
      res.json({ code: 200, data: await orderProfitReport(owner) });
      return;
    }
    if (scope === 'purchaser-bills') {
      res.json({ code: 200, data: await purchaserBillsReport(owner) });
      return;
    }
    if (scope === 'salary-report') {
      res.json({ code: 200, data: await salaryReport(owner, String(req.query.month || '')) });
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
      if (!(await canUseBossDashboard(username))) {
        res.status(403).json({ code: 403, message: '无老板看板菜单权限，请联系管理员开通' });
        return;
      }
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
    const { username, owner } = await ownerOf(req);
    if (!owner) {
      res.status(401).json({ code: 401, message: '登录身份无效' });
      return;
    }
    const sources = normalizeAnalyticsSourceNames(req.query.names);
    if (sources.length === 0) {
      res.status(400).json({ code: 400, message: '请提供统计数据源' });
      return;
    }
    const loadedRaw = await loadAnalyticsSources(owner, sources);
    // 统计源有短时缓存：按人员裁剪前复制外层对象，绝不能原地截短缓存数组，否则权限切换会被缓存污染。
    const loaded: Record<string, any> = { ...loadedRaw };
    if (String(req.query.warehouseScoped || '') === '1') {
      const ownDisplayName = await warehouseAnalysisDisplayScope(owner, username);
      if (ownDisplayName !== null) {
        const warehouseSourceNames = new Set([
          'warehouseStockStats', 'warehouseUrgentStats', 'warehousePickStats',
          'warehouseNotes', 'warehouseOrderLabels',
        ]);
        sources.forEach(name => {
          if (!warehouseSourceNames.has(name) || !Array.isArray(loaded[name])) return;
          loaded[name] = loaded[name].filter((row: any) => String(row?.creator || '') === ownDisplayName);
        });
      }
    }
    res.json({
      code: 200,
      data: {
        generatedAt: new Date().toISOString(),
        sources: loaded,
      },
    });
  } catch (error: any) {
    console.error('[analytics] sources error:', error?.message || error);
    res.status(500).json({ code: 500, message: '统计数据源加载失败' });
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
