import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { store } from '../database/store';
import { applyUsageDeltaForWrite } from '../services/storageUsage';
import { readSyncUser } from '../middleware/syncGuard';
import { notifyDatasetUpdated } from '../ws/chat-ws';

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

const brandApplyLocks = new Map<string, Promise<void>>();

/** 同一品牌方目录的申请串行落库，避免两个人同时提交时整表互相覆盖。 */
async function withBrandApplyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = brandApplyLocks.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  const tail = current.then(() => undefined, () => undefined);
  brandApplyLocks.set(key, tail);
  try {
    return await current;
  } finally {
    if (brandApplyLocks.get(key) === tail) brandApplyLocks.delete(key);
  }
}

function text(value: unknown, max = 200): string {
  return String(value ?? '').trim().slice(0, max);
}

function imageValue(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 5_000_000) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i.test(raw)) return raw;
  return '';
}

function nextBrandAppNo(existing: any[], now = new Date()): string {
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const prefix = `BA-${ymd}-`;
  let max = 0;
  existing.forEach((row: any) => {
    const matched = String(row?.appNo || '').match(new RegExp(`^${prefix}(\\d+)$`));
    if (matched) max = Math.max(max, Number(matched[1]) || 0);
  });
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

function todayIso(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function nextReceiptNo(existing: any[], now = new Date()): string {
  const prefix = `SK${todayIso(now).replace(/-/g, '')}`;
  const max = existing.reduce((n: number, row: any) => {
    const value = String(row?.requestNo || '');
    if (!value.startsWith(prefix)) return n;
    return Math.max(n, Number(value.slice(prefix.length)) || 0);
  }, 0);
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

/**
 * POST /api/brand/public/:code/apply
 * 外部访客专用申请入口：只允许生成“待确认”的品牌申请，
 * 品牌方账号由公司编号在服务端解析，访客不能指定任意租户数据键。
 */
router.post('/public/:code/apply', async (req: Request, res: Response) => {
  const resolved = await resolveBrandOwner(String(req.params.code || ''));
  if (!resolved?.owner) {
    res.status(404).json({ code: 404, message: '未找到对应的品牌方，请确认申请链接是否正确' });
    return;
  }
  const body = req.body?.application && typeof req.body.application === 'object' ? req.body.application : {};
  const companyName = text(body.companyName);
  const brandName = text(body.brandName);
  if (!companyName || !brandName) {
    res.status(400).json({ code: 400, message: '公司名称和申请品牌不能为空' });
    return;
  }

  const appsKey = `brandauth_apps_${resolved.owner}`;
  const receiptKey = `payment_requests_${resolved.owner}`;
  try {
    const result = await withBrandApplyLock(`brand-apply:${resolved.owner}`, async () => {
      const [appsRow, pubRow, ownRow, receiptRow, registryRow] = await Promise.all([
        store.getDataset(appsKey),
        store.getDataset(`brandauth_pub_${resolved.owner}`),
        store.getDataset(`brandauth_own_${resolved.owner}`),
        store.getDataset(receiptKey),
        store.getDataset('registeredUsers'),
      ]);
      const apps = parseRows(appsRow?.dataset_json);
      const receipts = parseRows(receiptRow?.dataset_json);
      const requestId = text(req.body?.requestId, 80).replace(/[^A-Za-z0-9_-]/g, '');
      const requestedKey = requestId
        ? (requestId.startsWith('BA-') ? requestId : `BA-${requestId}`)
        : '';
      const duplicate = requestedKey ? apps.find((row: any) => String(row?.key || '') === requestedKey) : null;
      if (duplicate) return { app: duplicate, receiptKey: String(duplicate.depositReceiptKey || ''), duplicate: true };

      let pub: any = null;
      try {
        const parsed = JSON.parse(pubRow?.dataset_json || 'null');
        pub = Array.isArray(parsed) ? parsed[0] : parsed;
      } catch { pub = null; }
      const brands = parseRows(ownRow?.dataset_json);
      const selectedBrand = brands.find((brand: any) => text(brand?.brandName) === brandName);
      const authUser = readSyncUser(req);
      const authProfile = authUser
        ? parseRows(registryRow?.dataset_json).find((row: any) =>
          String(row?.username || '') === authUser.username
          || String(row?.username || '') === authUser.owner)
        : null;
      const authRole = String(authProfile?.role || authUser?.role || '');
      const agentUsername = authUser && (authRole === 'both' || authRole.includes('purchaser'))
        ? authUser.owner
        : '';
      const now = new Date();
      const timestamp = now.getTime();
      const app: any = {
        key: requestedKey || `BA-${timestamp}-${crypto.randomBytes(4).toString('hex')}`,
        companyName,
        taxpayerCode: text(body.taxpayerCode, 64),
        legalPerson: text(body.legalPerson, 80),
        address: text(body.address, 500),
        province: text(body.province, 80),
        city: text(body.city, 80),
        district: text(body.district, 80),
        phone: text(body.phone, 50),
        platform: text(body.platform, 100),
        platformUrl: text(body.platformUrl, 500),
        deposit: text(body.deposit, 50),
        payShot: imageValue(body.payShot),
        businessLicense: imageValue(body.businessLicense),
        idFront: imageValue(body.idFront),
        idBack: imageValue(body.idBack),
        agreementImage: imageValue(body.agreementImage),
        payBank: text(body.payBank, 500),
        payBankNo: text(body.payBankNo, 100),
        personInCharge: text(body.personInCharge, 80),
        recvSnapshot: pub?.recv
          ? [pub.recv.accountName, pub.recv.bankName, pub.recv.branchName, pub.recv.bankAccountNo].filter(Boolean).join(' / ')
          : text(body.recvSnapshot, 500),
        status: '待确认',
        appliedAt: todayIso(now),
        appNo: nextBrandAppNo(apps, now),
        authNo: '',
        confirmedAt: '',
        shareCode: crypto.randomBytes(12).toString('hex'),
        agentUsername,
        brandName,
        trademarkNo: text(selectedBrand?.trademarkNo || body.trademarkNo, 100),
        category: text(selectedBrand?.category || body.category, 100),
        shopName: text(body.shopName, 200),
        shopId: text(body.shopId, 200),
        shopType: text(body.shopType, 50),
        validFrom: '',
        validTo: '',
        certHtml: '',
        certAt: '',
        remark: text(body.remark, 1000),
      };

      let newReceiptKey = '';
      const amount = Number(app.deposit) || 0;
      if (amount > 0) {
        const existingReceipt = receipts.find((row: any) => String(row?.brandAppKey || '') === String(app.key));
        if (existingReceipt) {
          newReceiptKey = String(existingReceipt.key || '');
        } else {
          newReceiptKey = `recvreq-${timestamp}-${crypto.randomBytes(3).toString('hex')}`;
          const receipt = {
            key: newReceiptKey,
            requestNo: nextReceiptNo(receipts, now),
            amount,
            category: '收款',
            description: `品牌授权保证金 — ${app.companyName}`,
            recvType: 'bank',
            recvAccountName: app.companyName,
            source: 'manual',
            status: 'pending_confirm',
            recordType: 'receipt',
            payerName: app.companyName,
            brandAppKey: app.key,
            applicant: '',
            applicantName: app.legalPerson || app.companyName,
            applyDate: todayIso(now),
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          };
          const nextReceipts = [receipt, ...receipts];
          const json = JSON.stringify(nextReceipts);
          await store.forceUpsertDataset(receiptKey, json, resolved.owner, timestamp);
          await applyUsageDeltaForWrite(receiptKey, receiptRow?.dataset_json || null, json);
        }
        app.depositReceiptKey = newReceiptKey;
      }

      const nextApps = [...apps, app];
      const json = JSON.stringify(nextApps);
      await store.forceUpsertDataset(appsKey, json, resolved.owner, timestamp);
      await applyUsageDeltaForWrite(appsKey, appsRow?.dataset_json || null, json);

      if (agentUsername) {
        const mirrorKey = `brandauth_appmir_${agentUsername}`;
        const mirrorRow = await store.getDataset(mirrorKey);
        const mirrors = parseRows(mirrorRow?.dataset_json).filter((row: any) => String(row?.appKey || '') !== String(app.key));
        const mirror = {
          appKey: app.key, appNo: app.appNo, ownerCompany: resolved.companyName,
          companyName: app.companyName, brandName: app.brandName, trademarkNo: app.trademarkNo,
          platform: app.platform, shopName: app.shopName, deposit: app.deposit, status: app.status,
          appliedAt: app.appliedAt, authNo: '', certImage: '', certHtml: '', issuedAt: '',
          shareCode: app.shareCode, brandOwner: resolved.owner, depositState: '',
          refundShot: '', refundAt: '', validTo: '', rejectReason: '',
        };
        const mirrorJson = JSON.stringify([...mirrors, mirror]);
        await store.forceUpsertDataset(mirrorKey, mirrorJson, agentUsername, timestamp);
        await applyUsageDeltaForWrite(mirrorKey, mirrorRow?.dataset_json || null, mirrorJson);
      }

      return { app, receiptKey: newReceiptKey, duplicate: false };
    });

    notifyDatasetUpdated([resolved.owner], appsKey);
    if (result.receiptKey) notifyDatasetUpdated([resolved.owner], receiptKey);
    if (result.app.agentUsername) {
      notifyDatasetUpdated([result.app.agentUsername], `brandauth_appmir_${result.app.agentUsername}`);
    }
    res.json({ code: 200, data: result });
  } catch (err: any) {
    console.error('[brand-apply] submit error:', err?.message || err);
    res.status(500).json({ code: 500, message: '申请提交失败，请稍后重试' });
  }
});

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
