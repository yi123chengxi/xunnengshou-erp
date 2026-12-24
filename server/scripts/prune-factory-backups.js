'use strict';

/**
 * 清理工厂管理系统历史部署备份。
 *
 * 安全边界：
 * - 只处理 --root 下一层目录；
 * - 只匹配时间戳备份目录名（YYYYMMDD-HHMMSS 或 前缀-YYYYMMDD-HHMMSS）；
 * - 永远保留最新一份备份以及 --protect 指定的当前备份；
 * - 不跟随软链接，不递归查找 root 之外路径；
 * - 默认 dry-run，只有显式传 --apply 才删除。
 */

const fs = require('fs');
const path = require('path');

const BACKUP_NAME_RE = /^(?:\d{8}-\d{6}|[A-Za-z0-9][A-Za-z0-9_-]*-\d{8}-\d{6})$/;
const UNSAFE_ROOTS = new Set(['/', '/var', '/var/backups', '/root', '/home', '/tmp']);

function parseArgs(argv) {
  const out = {
    root: '/var/backups/factory-management',
    days: 10,
    apply: false,
    protect: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--root' && value) { out.root = value; i += 1; }
    else if (key === '--days' && value) { out.days = Number(value); i += 1; }
    else if (key === '--protect' && value) { out.protect = value; i += 1; }
    else if (key === '--apply') out.apply = true;
  }
  if (!Number.isFinite(out.days) || out.days < 1) out.days = 10;
  return out;
}

function directoryBytes(target) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    try {
      if (entry.isDirectory()) total += directoryBytes(child);
      else if (entry.isFile()) total += fs.lstatSync(child).size;
    } catch { /* 忽略单文件统计失败 */ }
  }
  return total;
}

function pruneBackups(options) {
  const root = path.resolve(options.root);
  if (UNSAFE_ROOTS.has(root) || !path.isAbsolute(options.root)) {
    throw new Error(`拒绝操作不安全的备份根目录：${root}`);
  }
  if (!fs.existsSync(root)) {
    return { root, days: options.days, scanned: 0, candidates: [], deleted: [], failed: [], reclaimedBytes: 0 };
  }
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory()) throw new Error(`备份根路径不是目录：${root}`);

  const protectPath = options.protect ? path.resolve(options.protect) : '';
  const cutoff = Date.now() - options.days * 24 * 60 * 60 * 1000;
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && BACKUP_NAME_RE.test(entry.name))
    .map(entry => {
      const full = path.join(root, entry.name);
      const stat = fs.lstatSync(full);
      return { full, name: entry.name, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  // 即使长期没有新部署，也始终保留最近一份，避免丢失最后可用回滚点。
  const newest = entries[0]?.full || '';
  const candidates = entries.filter(entry => (
    entry.mtimeMs < cutoff
    && entry.full !== newest
    && entry.full !== protectPath
  ));

  const deleted = [];
  const failed = [];
  let reclaimedBytes = 0;
  for (const entry of candidates) {
    const bytes = directoryBytes(entry.full);
    if (!options.apply) {
      reclaimedBytes += bytes;
      continue;
    }
    try {
      fs.rmSync(entry.full, { recursive: true, force: true });
      deleted.push(entry.full);
      reclaimedBytes += bytes;
    } catch (err) {
      failed.push({ path: entry.full, message: err?.message || String(err) });
    }
  }
  return {
    root,
    days: options.days,
    apply: !!options.apply,
    scanned: entries.length,
    keptNewest: newest,
    candidates: candidates.map(x => x.full),
    deleted,
    failed,
    reclaimedBytes,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = pruneBackups(options);
  const gb = (bytes) => (bytes / 1024 / 1024 / 1024).toFixed(2);
  const mode = result.apply ? 'APPLY' : 'DRY_RUN';
  process.stdout.write(
    `BACKUP_PRUNE ${mode} root=${result.root} retention_days=${result.days} `
    + `scanned=${result.scanned} candidates=${result.candidates.length} `
    + `deleted=${result.deleted.length} failed=${result.failed.length} reclaimed=${gb(result.reclaimedBytes)}GB\n`,
  );
  if (result.keptNewest) process.stdout.write(`KEEP_NEWEST ${result.keptNewest}\n`);
  result.candidates.forEach(item => process.stdout.write(`${result.apply ? 'DELETE' : 'WOULD_DELETE'} ${item}\n`));
  result.failed.forEach(item => process.stderr.write(`FAILED ${item.path}: ${item.message}\n`));
  if (result.failed.length > 0) process.exitCode = 1;
}

if (require.main === module) {
  try { main(); } catch (err) {
    process.stderr.write(`BACKUP_PRUNE_ERROR ${err?.message || String(err)}\n`);
    process.exit(1);
  }
}

module.exports = { pruneBackups, parseArgs };
