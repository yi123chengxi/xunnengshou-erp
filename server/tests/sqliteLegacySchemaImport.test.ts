import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import Database from 'better-sqlite3';

/**
 * 回归护栏：sqlite.ts 的建表脚本在「存量旧结构库」上必须能安全通过。
 *
 * 背景：溯源改造曾把三条 CREATE INDEX 直接追加进模块顶层的 db.exec。存量库里
 * product_records 早已存在，CREATE TABLE IF NOT EXISTS 会被整体跳过，新列并不存在，
 * 于是 CREATE INDEX 在模块加载期抛 "no such column: record_uid"；而
 * business-record-store 无条件 import ./sqlite，导致 DB_DRIVER=mysql 时进程照样起不来
 * （测试机部署自检 502 回滚的真实根因）。这里用子进程独立指向预置的旧结构库来复现该路径。
 */

const SERVER_ROOT = path.resolve(__dirname, '..');
// 上一版（引入 record_uid 之前）的 product_records 结构
const LEGACY_DDL = `
  CREATE TABLE IF NOT EXISTS product_records (
    owner TEXT NOT NULL,
    rec_key TEXT NOT NULL,
    record_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    sort_order REAL NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, rec_key)
  );
`;

function makeLegacyDb(dir: string): string {
  const file = path.join(dir, 'legacy-factory.db');
  const db = new Database(file);
  db.exec(LEGACY_DDL);
  db.prepare(
    'INSERT INTO product_records (owner, rec_key, record_json, updated_at, sort_order, deleted) VALUES (?,?,?,?,?,0)',
  ).run('legacytenant', 'P0001', JSON.stringify({ code: 'P0001', name: '存量商品' }), 1, 1);
  db.close();
  return file;
}

const CHILD = `
(async () => {
  const sqliteDb = require('./src/database/sqlite').default;
  const { ensureBusinessRecordTables } = require('./src/database/business-record-store');
  await ensureBusinessRecordTables();
  const names = sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='product_records'").all().map(r => String(r.name));
  const cols = sqliteDb.prepare('PRAGMA table_info(product_records)').all().map(c => String(c.name));
  process.stdout.write(JSON.stringify({ names, cols }));
})().catch(e => {
  process.stderr.write(String((e && e.message) || e));
  process.exit(1);
});
`;

test('存量旧结构库可直接加载 sqlite 模块，且溯源列与索引由迁移补齐', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-legacy-import-'));
  const file = makeLegacyDb(dir);
  const r = spawnSync(
    process.execPath,
    ['-r', 'ts-node/register/transpile-only', '-e', CHILD],
    {
      cwd: SERVER_ROOT,
      encoding: 'utf8',
      env: { ...process.env, DB_PATH: file, DB_DRIVER: 'sqlite' },
      timeout: 120000,
    },
  );
  const stdout = (r.stdout || '').trim();
  assert.equal(r.status, 0, `子进程加载存量库失败：${(r.stderr || '').split('\n')[0]}`);

  const parsed = JSON.parse(stdout) as { names: string[]; cols: string[] };
  for (const col of ['record_uid', 'origin_tenant', 'source_record_uid', 'content_hash']) {
    assert.ok(parsed.cols.includes(col), `迁移未补齐列 ${col}`);
  }
  for (const idx of ['uniq_product_records_uid', 'idx_product_records_source_uid', 'idx_product_records_content_hash']) {
    assert.ok(parsed.names.includes(idx), `迁移未创建索引 ${idx}`);
  }

  // 存量行必须拿到自己的身份，不能被迁移丢弃
  const db = new Database(file);
  const row = db.prepare('SELECT record_uid, origin_tenant, content_hash FROM product_records WHERE rec_key = ?').get('P0001') as any;
  db.close();
  assert.ok(String(row?.record_uid || ''), '存量记录未回填 record_uid');
  assert.equal(String(row?.origin_tenant), 'legacytenant');
  assert.ok(String(row?.content_hash || '').length === 64, '存量记录未回填内容指纹');

  fs.rmSync(dir, { recursive: true, force: true });
});
