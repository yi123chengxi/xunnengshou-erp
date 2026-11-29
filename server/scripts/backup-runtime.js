'use strict';

/**
 * 生产部署前运行时备份（零外部依赖脚本；依赖从现有 app/server/node_modules 解析）。
 *
 * 用法：
 *   node backup-runtime.js --app-dir /var/www/factory-management/server \
 *     --app-root /var/www/factory-management \
 *     --output /var/backups/factory-management/20261129-120000
 *
 * 内容：
 * - SQLite：使用 better-sqlite3 在线 backup API，兼容 WAL 模式；
 * - MySQL：使用 mysqldump --single-transaction；
 * - uploads/ 与 data/writebehind/ 各生成 tar.gz；
 * - previous-release.tar.gz 保存上一版服务端代码、前端构建和 PM2 配置，供部署失败自动回滚；
 * - manifest.json 记录版本、驱动、文件大小和 SHA-256。
 *
 * 本脚本不备份 .env，避免把生产凭据复制到长期备份目录。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createRequire } = require('module');
const { spawn } = require('child_process');

function argValue(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

// 优先使用显式指定或供应商自带路径：宝塔面板机器的 MySQL 客户端常位于
// /www/server/mysql/bin，并不在默认 PATH 里。
function resolveBinary(name, envKey, candidates) {
  const explicit = String(process.env[envKey] || '').trim();
  if (explicit) return explicit;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (err) => {
      reject(new Error(`无法执行 ${cmd}：${err && err.message ? err.message : err}`));
    });
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} 退出码 ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function archiveIfExists(appDir, outputDir, relativePath, outputName) {
  const source = path.join(appDir, relativePath);
  if (!fs.existsSync(source)) return false;
  await run('tar', ['-czf', path.join(outputDir, outputName), '-C', appDir, relativePath]);
  return true;
}

async function main() {
  const appDir = path.resolve(argValue('--app-dir', path.join(__dirname, '..')));
  const appRoot = path.resolve(argValue('--app-root', path.dirname(appDir)));
  const outputDir = path.resolve(argValue('--output', ''));
  if (!argValue('--output')) throw new Error('缺少 --output');
  if (!fs.existsSync(path.join(appDir, 'package.json'))) {
    throw new Error(`不是有效 server 目录：${appDir}`);
  }
  if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
    throw new Error(`备份目录已存在且非空：${outputDir}`);
  }
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(outputDir, 0o700); } catch { /* Windows 或不支持时忽略 */ }

  const appRequire = createRequire(path.join(appDir, 'package.json'));
  const dotenv = appRequire('dotenv');
  dotenv.config({ path: path.join(appDir, '.env') });

  const driver = String(process.env.DB_DRIVER || 'sqlite').toLowerCase();
  const appPackage = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  const manifest = {
    createdAt: new Date().toISOString(),
    appVersion: String(appPackage.version || ''),
    driver,
    database: null,
    archives: [],
    release: null,
  };

  // 代码快照与数据库分开：数据库备份用于数据恢复，本快照用于应用启动/自检失败时恢复上一版。
  // 不包含 node_modules、运行时数据、上传文件及 .env，避免备份副本泄漏生产凭据。
  const releasePath = path.join(outputDir, 'previous-release.tar.gz');
  const releaseEntries = [];
  for (const name of [
    'server/dist',
    'server/package.json',
    'server/package-lock.json',
    'server/.env.example',
    'server/scripts',
    'ecosystem.config.js',
    'nginx',
  ]) {
    if (fs.existsSync(path.join(appRoot, name))) releaseEntries.push(name);
  }
  const clientBuild = path.join(appRoot, 'client', 'build');
  if (fs.existsSync(clientBuild)) {
    for (const item of fs.readdirSync(clientBuild, { withFileTypes: true })) {
      // downloads/ 是打印客户端安装包，属于分发产物而非上一版 Web 应用代码。
      if (item.name === 'downloads') continue;
      releaseEntries.push(`client/build/${item.name}`);
    }
  }
  await run('tar', [
    '-czf', releasePath,
    '-C', appRoot,
    ...releaseEntries,
  ]);
  manifest.release = {
    file: 'previous-release.tar.gz',
    bytes: fs.statSync(releasePath).size,
    sha256: sha256(releasePath),
  };

  if (driver === 'sqlite') {
    const configured = String(process.env.DB_PATH || '').trim();
    const dbPath = configured
      ? (path.isAbsolute(configured) ? configured : path.resolve(appDir, configured))
      : path.join(appDir, 'data', 'factory.db');
    if (!fs.existsSync(dbPath)) throw new Error(`SQLite 数据库不存在：${dbPath}`);
    const Database = appRequire('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const backupPath = path.join(outputDir, 'factory.db');
    try {
      await db.backup(backupPath);
    } finally {
      db.close();
    }
    manifest.database = { kind: 'sqlite', file: 'factory.db', bytes: fs.statSync(backupPath).size };
  } else if (driver === 'mysql') {
    const target = path.join(outputDir, 'mysql.sql');
    const dumpBin = resolveBinary('mysqldump', 'MYSQLDUMP_BIN', [
      '/www/server/mysql/bin/mysqldump',
      '/usr/local/mysql/bin/mysqldump',
      '/usr/bin/mysqldump',
    ]);
    const baseArgs = [
      '--quick',
      // 不带 --no-tablespaces 时 mysqldump 会额外导出 tablespace 元数据，需要 PROCESS 权限；
      // 业务账号通常只有库级权限，会在导出末尾报权限错误导致整个备份失败。
      '--no-tablespaces',
      '--default-character-set=utf8mb4',
      `--host=${String(process.env.DB_HOST || '127.0.0.1')}`,
      `--port=${String(process.env.DB_PORT || '3306')}`,
      `--user=${String(process.env.DB_USER || '')}`,
      `--result-file=${target}`,
      String(process.env.DB_NAME || ''),
    ];
    if (!process.env.DB_NAME) throw new Error('MySQL 备份缺少 DB_NAME');
    const dumpEnv = { ...process.env, MYSQL_PWD: String(process.env.DB_PASSWORD || '') };
    let consistent = true;
    try {
      // 一致性快照：mysqldump 会先执行 FLUSH TABLES，需要 RELOAD/FLUSH_TABLES 权限；
      // 托管数据库的业务账号常被收回该权限，因此失败后降级为不锁表导出。
      await run(dumpBin, ['--single-transaction', ...baseArgs], { env: dumpEnv });
    } catch (err) {
      consistent = false;
      process.stderr.write(`WARN 一致性快照备份失败，降级为不锁表导出：${err.message}\n`);
      try { fs.rmSync(target, { force: true }); } catch { /* 忽略清理失败 */ }
      await run(dumpBin, ['--skip-lock-tables', ...baseArgs], { env: dumpEnv });
    }
    manifest.database = {
      kind: 'mysql',
      file: 'mysql.sql',
      bytes: fs.statSync(target).size,
      consistent,
    };
  } else {
    throw new Error(`不支持的 DB_DRIVER：${driver}`);
  }

  const archives = [
    ['uploads', 'uploads.tar.gz'],
    ['data/writebehind', 'writebehind.tar.gz'],
  ];
  for (const [source, target] of archives) {
    if (await archiveIfExists(appDir, outputDir, source, target)) {
      const file = path.join(outputDir, target);
      manifest.archives.push({ file: target, bytes: fs.statSync(file).size });
    }
  }

  for (const item of [manifest.database, ...manifest.archives, manifest.release]) {
    if (!item) continue;
    item.sha256 = sha256(path.join(outputDir, item.file));
  }
  fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  process.stdout.write(`BACKUP_OK ${outputDir}\n`);
}

main().catch((err) => {
  process.stderr.write(`BACKUP_FAILED ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
