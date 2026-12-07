import test from 'node:test';
import assert from 'node:assert/strict';
import { listGenericRecords } from '../src/database/generic-record-store';
import {
  PRODUCT_RECYCLE_BIN_PREFIX,
  purgeExpiredProductRecycleBin,
  syncGenericRecords,
} from '../src/services/generic-sync';

const OWNER_A = 'retentionownera';
const OWNER_B = 'retentionownerb';
const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const DAY = 24 * 60 * 60_000;

async function seedRecycleRow(owner: string, recKey: string, recycledAtMs: number): Promise<void> {
  const key = `${PRODUCT_RECYCLE_BIN_PREFIX}${owner}`;
  const result = await syncGenericRecords({
    key,
    operationId: `seed-recycle-${owner}-${recKey}`,
    upserts: [{
      key: recKey,
      productCode: recKey.toUpperCase(),
      productType: '原材料',
      _recycledAt: new Date(recycledAtMs).toISOString(),
      _recycledBy: owner,
      updatedAtTs: recycledAtMs,
    }],
  });
  assert.equal(result.written, 1);
}

test('商品回收站只清理转入满10天的记录，并按租户分别写入删除墓碑', async () => {
  await seedRecycleRow(OWNER_A, 'a-old', NOW - 11 * DAY);
  await seedRecycleRow(OWNER_A, 'a-boundary', NOW - 10 * DAY);
  await seedRecycleRow(OWNER_A, 'a-recent', NOW - 9 * DAY);
  await seedRecycleRow(OWNER_B, 'b-old', NOW - 12 * DAY);

  const result = await purgeExpiredProductRecycleBin({ now: NOW, retentionDays: 10 });
  assert.equal(result.purged, 3);
  assert.deepEqual(
    result.datasets.map(item => [item.key, item.owner, item.purged]).sort(),
    [
      [`${PRODUCT_RECYCLE_BIN_PREFIX}${OWNER_A}`, OWNER_A, 2],
      [`${PRODUCT_RECYCLE_BIN_PREFIX}${OWNER_B}`, OWNER_B, 1],
    ].sort(),
  );

  const activeA = await listGenericRecords(`${PRODUCT_RECYCLE_BIN_PREFIX}${OWNER_A}`, OWNER_A);
  const activeB = await listGenericRecords(`${PRODUCT_RECYCLE_BIN_PREFIX}${OWNER_B}`, OWNER_B);
  assert.deepEqual(activeA.map(row => row.rec_key), ['a-recent']);
  assert.deepEqual(activeB, []);
});

