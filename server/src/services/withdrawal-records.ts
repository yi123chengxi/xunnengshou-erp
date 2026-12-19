/**
 * 提现记录业务服务：专用真表、图片空间引用与存量迁移。
 */
import crypto from 'crypto';
import { store } from '../database/store';
import {
  WithdrawalListFilters,
  WithdrawalRecordInput,
  WithdrawalRecordRow,
  confirmWithdrawalRecord,
  createWithdrawalRecord,
  deleteWithdrawalRecord,
  getWithdrawalRecord,
  getWithdrawalRecordIncludingDeleted,
  listWithdrawalRecords,
  revokeWithdrawalRecord,
  updateWithdrawalRecord,
} from '../database/withdrawal-record-store';
import { readGenericRecordsAsLegacy, syncGenericRecords } from './generic-sync';
import {
  ServerImageReferenceInput,
  createImageAssetOnServer,
  findImageAssetByReference,
  getImageAssetOnServer,
  getImageAssetMapOnServer,
  imageDeliveryUrl,
  registerImageReferenceOnServer,
  unregisterImageReferenceOnServer,
} from '../routes/image.routes';

export interface WithdrawalRecordDto {
  key: string;
  shopId: string;
  shopName: string;
  amount: number;
  accountName: string;
  bankName: string;
  bankAccountNo: string;
  bankAccountKey: string;
  bankPerson: string;
  screenshotImageId: string;
  screenshot: string;
  screenshotUrl: string;
  screenshotThumbUrl: string;
  inputBy: string;
  inputByName: string;
  createdAt: string;
  withdrawalDate: string;
  confirmed: boolean;
  confirmedAt: string;
  confirmedBy: string;
  status: string;
  version: number;
  updatedAt: number;
}

const legacyKeyOf = (owner: string) => `withdrawal_record_${owner}`;
const migrationMarkerKeyOf = (owner: string) => `withdrawal_records_migrated_v2_${owner}`;

function compatibilityRecordOf(dto: WithdrawalRecordDto): Record<string, any> {
  return {
    key: dto.key,
    shopId: dto.shopId,
    shopName: dto.shopName,
    amount: dto.amount,
    accountName: dto.accountName,
    bankName: dto.bankName,
    bankAccountNo: dto.bankAccountNo,
    bankAccountKey: dto.bankAccountKey,
    bankPerson: dto.bankPerson,
    screenshot: dto.screenshotUrl || dto.screenshot || '',
    inputBy: dto.inputBy,
    inputByName: dto.inputByName,
    createdAt: dto.createdAt,
    withdrawalDate: dto.withdrawalDate,
    confirmed: dto.confirmed,
    confirmedAt: dto.confirmedAt,
    confirmedBy: dto.confirmedBy,
    version: dto.version,
    updatedAt: dto.updatedAt,
  };
}

function compatOperationId(prefix: string, seed: string): string {
  return `${prefix}-${crypto.createHash('sha1').update(seed).digest('hex')}`;
}

/**
 * 兼容镜像只写业务字段和图片 URL，不再写入 Base64。
 * 供尚未刷新的旧网页、统计与旧客户端过渡读取；专用真表仍是权威源。
 */
async function mirrorWithdrawalCompatibility(owner: string, records: WithdrawalRecordDto[]) {
  if (!records.length) return;
  try {
    await syncGenericRecords({
      key: legacyKeyOf(owner),
      operationId: compatOperationId('wd-mirror-u', `${owner}|${records.map(item => `${item.key}:${item.version}`).join(',')}`),
      upserts: records.map(compatibilityRecordOf),
      positions: Object.fromEntries(records.map((item, index) => [item.key, index])),
      baseVersion: 0,
    });
    const mirror = await store.getDataset(legacyKeyOf(owner));
    if (mirror) {
      await store.forceUpsertDataset(
        migrationMarkerKeyOf(owner),
        String(Number(mirror.updated_at) || 0),
        owner,
        Date.now(),
      );
    }
  } catch (err: any) {
    console.warn(`[withdrawals] 兼容镜像更新失败 ${owner}:`, err?.message || err);
  }
}

async function mirrorWithdrawalDelete(owner: string, recordKey: string, version: number) {
  try {
    await syncGenericRecords({
      key: legacyKeyOf(owner),
      operationId: compatOperationId('wd-mirror-d', `${owner}|${recordKey}|${version}`),
      upserts: [],
      deletes: [recordKey],
      allowBulkDelete: true,
      baseVersion: 0,
    });
    const mirror = await store.getDataset(legacyKeyOf(owner));
    if (mirror) {
      await store.forceUpsertDataset(
        migrationMarkerKeyOf(owner),
        String(Number(mirror.updated_at) || 0),
        owner,
        Date.now(),
      );
    }
  } catch (err: any) {
    console.warn(`[withdrawals] 兼容镜像删除失败 ${owner}/${recordKey}:`, err?.message || err);
  }
}

function refOf(recordKey: string, recordName = ''): ServerImageReferenceInput {
  return {
    module: 'withdrawal',
    moduleLabel: '提现记录',
    recordKey,
    recordName,
    field: 'screenshot',
  };
}

function imageIdFromLegacyUrl(value: unknown): string {
  const raw = String(value || '').trim();
  if (!raw || /^data:image\//i.test(raw)) return '';
  const match = /\/(?:uploads\/images|api\/images\/file)\/[^/]+\/(?:[^/]+\/)*(img_[a-zA-Z0-9_-]+)(?:_t)?(?:\.[a-z0-9]+)?/i.exec(raw);
  return match ? match[1] : '';
}

async function displayNameOf(username: string): Promise<string> {
  const fallback = String(username || '');
  if (!username) return '';
  try {
    const row = await store.getDataset('registeredUsers');
    const users = row ? JSON.parse(row.dataset_json || '[]') : [];
    const found = Array.isArray(users) ? users.find((item: any) => item?.username === username) : null;
    return String(found?.displayName || found?.contactPerson || found?.companyName || fallback).slice(0, 255);
  } catch {
    return fallback;
  }
}

async function toDto(row: WithdrawalRecordRow, providedAsset?: any): Promise<WithdrawalRecordDto> {
  const asset = providedAsset !== undefined
    ? providedAsset
    : (row.screenshot_image_id ? await getImageAssetOnServer(row.owner, row.screenshot_image_id).catch(() => null) : null);
  const screenshotUrl = asset ? imageDeliveryUrl(asset.url) : '';
  const screenshotThumbUrl = asset ? imageDeliveryUrl(asset.thumbUrl || asset.url) : '';
  return {
    key: row.record_key,
    shopId: row.shop_id,
    shopName: row.shop_name,
    amount: row.amount,
    accountName: row.account_name,
    bankName: row.bank_name,
    bankAccountNo: row.bank_account_no,
    bankAccountKey: row.bank_account_id,
    bankPerson: row.bank_person,
    screenshotImageId: row.screenshot_image_id,
    screenshot: screenshotUrl,
    screenshotUrl,
    screenshotThumbUrl,
    inputBy: row.input_by,
    inputByName: row.input_by_name,
    createdAt: row.created_at,
    withdrawalDate: row.withdrawal_date,
    confirmed: row.status === 'confirmed',
    confirmedAt: row.confirmed_at,
    confirmedBy: row.confirmed_by,
    status: row.status,
    version: row.version,
    updatedAt: row.updated_at_ms,
  };
}

function normalizeMigrationScreenshot(raw: any): string {
  const value = String(raw || '').trim();
  if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(value)) return value;
  return '';
}

/**
 * 把旧通用表（以及旧 dataset_store 镜像）中的提现记录迁入专用真表。
 * 以 record_key 幂等；截图迁入私有图片空间，并登记 withdrawal 引用。
 */
export async function migrateLegacyWithdrawalRecords(owner: string, actor = 'system'): Promise<number> {
  let imported = 0;
  let sourceVersion = 0;
  const migratedDtos: WithdrawalRecordDto[] = [];
  const legacyByKey = new Map<string, any>();
  // 先直接读旧 JSON 镜像：即使通用记录迁移标记已写入，也要捕获旧客户端后来补进镜像的记录。
  try {
    const mirror = await store.getDataset(legacyKeyOf(owner));
    sourceVersion = Math.max(sourceVersion, Number(mirror?.updated_at) || 0);
    const marker = await store.getDataset(migrationMarkerKeyOf(owner));
    if (mirror && marker && Number(marker.dataset_json) >= sourceVersion) return 0;
    const parsedMirror = mirror ? JSON.parse(mirror.dataset_json || '[]') : [];
    if (Array.isArray(parsedMirror)) {
      parsedMirror.forEach((item: any) => {
        const key = String(item?.key || '').trim();
        if (key) legacyByKey.set(key, item);
      });
    }
  } catch (err: any) {
    console.warn(`[withdrawals] 读取旧镜像失败 ${owner}:`, err?.message || err);
  }
  try {
    const snapshot = await readGenericRecordsAsLegacy(legacyKeyOf(owner));
    sourceVersion = Math.max(sourceVersion, Number(snapshot?.updatedAt) || 0);
    const parsed = snapshot ? JSON.parse(snapshot.json || '[]') : [];
    if (Array.isArray(parsed)) {
      parsed.forEach((item: any) => {
        const key = String(item?.key || '').trim();
        if (key) legacyByKey.set(key, item);
      });
    }
  } catch (err: any) {
    console.warn(`[withdrawals] 读取旧记录失败 ${owner}:`, err?.message || err);
  }
  const legacy = Array.from(legacyByKey.values());
  if (!legacy.length) {
    if (sourceVersion > 0) {
      await store.forceUpsertDataset(migrationMarkerKeyOf(owner), String(sourceVersion), owner, Date.now()).catch(() => undefined);
    }
    return 0;
  }

  const existing = await listWithdrawalRecords(owner, { limit: 500 });
  const existingKeys = new Set(existing.items.map(item => item.record_key));
  for (const old of legacy) {
    if (!old || typeof old !== 'object') continue;
    const recordKey = String(old.key || '').trim().slice(0, 191);
    if (!recordKey || existingKeys.has(recordKey)) continue;
    const tombstone = await getWithdrawalRecordIncludingDeleted(owner, recordKey);
    if (tombstone) {
      existingKeys.add(recordKey);
      continue;
    }
    const recordName = `${String(old.shopName || '店铺')}提现截图`.slice(0, 120);
    let imageId = imageIdFromLegacyUrl(old.screenshot);
    if (imageId && !(await getImageAssetOnServer(owner, imageId).catch(() => null))) imageId = '';
    const dataUrl = normalizeMigrationScreenshot(old.screenshot);
    if (!imageId && dataUrl) {
      try {
        const ref = refOf(recordKey, recordName);
        const existingImage = await findImageAssetByReference(owner, ref);
        const asset = existingImage || await createImageAssetOnServer({
          owner,
          uploader: String(old.inputBy || actor),
          dataUrl,
          name: recordName,
          tags: ['提现截图', '存量迁移'],
          folder: '提现记录',
          ref,
        });
        imageId = asset.id;
      } catch (err: any) {
        console.warn(`[withdrawals] 截图迁移失败 ${owner}/${recordKey}:`, err?.message || err);
      }
    }
    const inputBy = String(old.inputBy || actor).slice(0, 191);
    const inputByName = String(old.inputByName || await displayNameOf(inputBy)).slice(0, 255);
    try {
      await createWithdrawalRecord(owner, {
        recordKey,
        shopId: old.shopId,
        shopName: old.shopName,
        amount: old.amount,
        bankAccountId: old.bankAccountKey,
        accountName: old.accountName,
        bankName: old.bankName,
        bankAccountNo: old.bankAccountNo,
        bankPerson: old.bankPerson,
        screenshotImageId: imageId,
        inputBy,
        inputByName,
        withdrawalDate: old.withdrawalDate,
        createdAt: old.createdAt,
      }, actor);
      if (old.confirmed === true) {
        await confirmWithdrawalRecord(owner, recordKey, String(old.confirmedBy || inputBy || actor));
      }
      if (imageId) await registerImageReferenceOnServer(owner, imageId, refOf(recordKey, recordName));
      existingKeys.add(recordKey);
      imported += 1;
      const migratedRow = await getWithdrawalRecord(owner, recordKey);
      if (migratedRow) migratedDtos.push(await toDto(migratedRow));
    } catch (err: any) {
      console.error(`[withdrawals] 迁移记录失败 ${owner}/${recordKey}:`, err?.message || err);
    }
  }
  if (imported > 0) console.log(`[withdrawals] ${owner} 已迁移 ${imported} 条提现记录到专用真表`);
  // 把旧通用行和旧 JSON 镜像里的 Base64 替换为图片读取地址，避免图片继续留在通用同步链路。
  for (let offset = 0; offset < migratedDtos.length; offset += 100) {
    await mirrorWithdrawalCompatibility(owner, migratedDtos.slice(offset, offset + 100));
  }
  if (migratedDtos.length) {
    const compacted = await store.getDataset(legacyKeyOf(owner)).catch(() => undefined);
    sourceVersion = Math.max(sourceVersion, Number(compacted?.updated_at) || 0);
  }
  if (sourceVersion > 0) {
    await store.forceUpsertDataset(migrationMarkerKeyOf(owner), String(sourceVersion), owner, Date.now()).catch(() => undefined);
  }
  return imported;
}

export async function listWithdrawals(owner: string, filters: WithdrawalListFilters) {
  await migrateLegacyWithdrawalRecords(owner);
  const result = await listWithdrawalRecords(owner, filters);
  const assets = await getImageAssetMapOnServer(owner, result.items.map(row => row.screenshot_image_id).filter(Boolean));
  const list = await Promise.all(result.items.map(row => toDto(row, assets.get(row.screenshot_image_id) || null)));
  return { list, total: result.total };
}

export async function getWithdrawal(owner: string, recordKey: string): Promise<WithdrawalRecordDto | null> {
  await migrateLegacyWithdrawalRecords(owner);
  const row = await getWithdrawalRecord(owner, recordKey);
  return row ? toDto(row) : null;
}

function validateInput(input: WithdrawalRecordInput): WithdrawalRecordInput {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw Object.assign(new Error('提现金额必须大于 0'), { status: 400 });
  if (!String(input.shopId || '').trim()) throw Object.assign(new Error('请选择店铺'), { status: 400 });
  if (!String(input.bankAccountId || '').trim()) throw Object.assign(new Error('请选择银行账户'), { status: 400 });
  return { ...input, amount: Math.round(amount * 100) / 100 };
}

export async function createWithdrawal(owner: string, actor: string, input: WithdrawalRecordInput): Promise<WithdrawalRecordDto> {
  await migrateLegacyWithdrawalRecords(owner, actor);
  const checked = validateInput(input);
  const inputByName = await displayNameOf(actor);
  const row = await createWithdrawalRecord(owner, { ...checked, inputByName }, actor);
  if (row.screenshot_image_id) {
    await registerImageReferenceOnServer(owner, row.screenshot_image_id, refOf(row.record_key, `${row.shop_name}提现截图`));
  }
  const dto = await toDto(row);
  await mirrorWithdrawalCompatibility(owner, [dto]);
  return dto;
}

export async function editWithdrawal(owner: string, actor: string, recordKey: string, input: WithdrawalRecordInput): Promise<WithdrawalRecordDto> {
  await migrateLegacyWithdrawalRecords(owner, actor);
  const checked = validateInput(input);
  const previous = await getWithdrawalRecord(owner, recordKey);
  if (!previous) throw Object.assign(new Error('提现记录不存在'), { status: 404 });
  const row = await updateWithdrawalRecord(owner, recordKey, {
    ...checked,
    inputBy: previous.input_by,
    inputByName: previous.input_by_name || await displayNameOf(previous.input_by || actor),
  });
  if (row.screenshot_image_id) {
    await registerImageReferenceOnServer(owner, row.screenshot_image_id, refOf(recordKey, `${row.shop_name}提现截图`));
  }
  if (previous.screenshot_image_id && previous.screenshot_image_id !== row.screenshot_image_id) {
    await unregisterImageReferenceOnServer(owner, previous.screenshot_image_id, refOf(recordKey, `${previous.shop_name}提现截图`));
  }
  const dto = await toDto(row);
  await mirrorWithdrawalCompatibility(owner, [dto]);
  return dto;
}

export async function confirmWithdrawal(owner: string, actor: string, recordKey: string): Promise<WithdrawalRecordDto> {
  await migrateLegacyWithdrawalRecords(owner, actor);
  const dto = await toDto(await confirmWithdrawalRecord(owner, recordKey, actor));
  await mirrorWithdrawalCompatibility(owner, [dto]);
  return dto;
}

export async function revokeWithdrawal(owner: string, actor: string, recordKey: string): Promise<WithdrawalRecordDto> {
  await migrateLegacyWithdrawalRecords(owner, actor);
  const dto = await toDto(await revokeWithdrawalRecord(owner, recordKey, actor));
  await mirrorWithdrawalCompatibility(owner, [dto]);
  return dto;
}

export async function removeWithdrawal(owner: string, recordKey: string): Promise<boolean> {
  await migrateLegacyWithdrawalRecords(owner);
  const previous = await getWithdrawalRecord(owner, recordKey);
  const removed = await deleteWithdrawalRecord(owner, recordKey);
  if (removed && previous?.screenshot_image_id) {
    await unregisterImageReferenceOnServer(owner, previous.screenshot_image_id, refOf(recordKey, `${previous.shop_name}提现截图`));
  }
  if (removed && previous) await mirrorWithdrawalDelete(owner, recordKey, previous.version + 1);
  return removed;
}
