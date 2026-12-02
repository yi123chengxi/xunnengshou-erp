import { Router, Request, Response } from 'express';
import { store } from '../database/store';

const router = Router();

function parseRows(raw: string | null | undefined): any[] {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/**
 * 公开申请链接只携带公司编号，不要求浏览器保存完整账号表。
 * 服务端在内部把编号解析为品牌方账号；响应只返回公开品牌资料。
 */
async function resolveBrandOwner(code: string): Promise<{ owner: string; companyName: string } | null> {
  const wanted = String(code || '').trim();
  if (!wanted) return null;
  const registry = await store.getDataset('registeredUsers');
  const users = parseRows(registry?.dataset_json);
  const mainRows = users.filter((user: any) => user && !user.isSubAccount);
  const byNo = mainRows.find((user: any) =>
    String(user.companyNo || '').trim() === wanted || String(user.companyShortName || '').trim() === wanted,
  );
  const byUsername = mainRows.find((user: any) => String(user.username || '').trim() === wanted);
  const hit = byNo || byUsername;
  if (!hit) return null;
  return {
    owner: String(hit.username || '').trim(),
    companyName: String(hit.companyName || hit.company_name || hit.contactPerson || '').trim(),
  };
}

/** GET /api/brand/public/:code —— 外部品牌申请页公开资料 */
router.get('/public/:code', async (req: Request, res: Response) => {
  try {
    const resolved = await resolveBrandOwner(String(req.params.code || ''));
    if (!resolved?.owner) {
      res.status(404).json({ code: 404, message: '未找到对应的品牌方，请确认申请链接是否正确' });
      return;
    }
    const [pubRow, ownRow, agreementRow] = await Promise.all([
      store.getDataset(`brandauth_pub_${resolved.owner}`),
      store.getDataset(`brandauth_own_${resolved.owner}`),
      store.getDataset(`brandauth_agrdoc_${resolved.owner}`),
    ]);
    let pub: any = null;
    try {
      const parsed = JSON.parse(pubRow?.dataset_json || 'null');
      pub = Array.isArray(parsed) ? parsed[0] : parsed;
    } catch { pub = null; }
    const ownBrands = parseRows(ownRow?.dataset_json)
      .map((brand: any) => ({
        brandName: String(brand?.brandName || '').trim(),
        trademarkNo: String(brand?.trademarkNo || '').trim(),
        category: String(brand?.category || '').trim(),
        signCompany: String(brand?.signCompany || '').trim(),
      }))
      .filter((brand: any) => brand.brandName);
    const pubBrands = Array.isArray(pub?.brands) ? pub.brands : [];
    let agreement: any = null;
    try {
      const parsed = JSON.parse(agreementRow?.dataset_json || 'null');
      agreement = Array.isArray(parsed) ? parsed[0] : parsed;
    } catch { agreement = null; }
    res.json({
      code: 200,
      data: {
        companyName: String(pub?.companyName || resolved.companyName || '').trim(),
        recv: pub?.recv || { accountName: '', bankName: '', branchName: '', bankAccountNo: '', note: '' },
        brands: ownBrands.length > 0 ? ownBrands : pubBrands,
        agreement: agreement ? {
          html: String(agreement.html || ''),
          updatedAt: String(agreement.updatedAt || ''),
        } : null,
        // registeredUsers 本身是公开数据源；返回 owner 仅用于兼容现有申请写入链路。
        brandOwner: resolved.owner,
      },
    });
  } catch (err: any) {
    console.error('[brand-public] error:', err?.message || err);
    res.status(500).json({ code: 500, message: '品牌资料读取失败，请稍后重试' });
  }
});

export default router;
