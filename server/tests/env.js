'use strict';
/**
 * 集成测试环境预载（P2 任务17）
 * 必须在任何 server 源码 import 之前执行（通过 node -r 预载），因为 sqlite.ts 在模块加载时即打开数据库。
 * 作用：把数据库指向临时 SQLite、设定测试用 JWT 密钥与开发者登录开关，杜绝污染真实 server/data/factory.db。
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-sec-test-'));
process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'sqlite';
process.env.DB_PATH = path.join(dir, 'test-factory.db'); // sqlite.ts 读取此变量指向临时库
process.env.SERVER_DATA_DIR = dir;                        // jwt.secret 等落临时目录（本测试用显式 JWT_SECRET，不依赖文件）
process.env.JWT_SECRET = 'integration-test-secret-key-do-not-use-in-prod-0000'; // >=32 位
process.env.JWT_EXPIRES_IN = '7d';
process.env.ENABLE_DEV_LOGIN = '1';
process.env.DEV_ADMIN_USER = 'dev-admin@test.local';
process.env.DEV_ADMIN_PASS = 'DevAdminPass!23';
process.env.SERVER_PUBLIC_URL = '';                        // 让 print render url 回落到请求 host
process.env.__FM_TEST_TMPDIR = dir;
