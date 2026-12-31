import express from 'express';
import http from 'http';
import dotenv from 'dotenv';
import path from 'path';
// SQLite 数据库（同步导入，确保启动时建表完成）
import './database/sqlite';
import { runCleanupFromDB } from './tasks/cleanup.task';
import { ensureUsageBackfill } from './services/storageUsage';
import { initAuthVersions } from './services/authVersions';
import { pruneGenericOperations } from './database/generic-record-store';
import { STORE_DRIVER, store, storeBase } from './database/store';
import { startWriteBehindReplay, wbAll } from './database/writeBehind';
import { securityHeaders, corsGuard, csrfGuard, rateLimit } from './middleware/security';
import { adoptBearerSession } from './utils/sessionCookie';
import { upgradePlaintextUserTable, hashRegisteredUsersJson } from './middleware/syncGuard';
import { migrateStrandedOwnerDatasets, startStrandedMigrationLoop } from './services/strandedRebucket';
import { purgeExpiredProductRecycleBin } from './services/generic-sync';
import { auditUnsafeLegacyTenantUsernames } from './services/tenantUsernameAudit';
import { startTenantIdentityRefresh } from './services/tenantIdentity';
import {
  auditOrganizationConflicts,
  backfillAllSupplierRelationships,
} from './services/supplier-relationships';

// 路由导入
// P0 任务6：遗留 MySQL 业务 CRUD 路由（customer/supplier/product/material/order/production/
// purchase/inventory/finance.*）已下线不再导入——它们查改全表且平行 MySQL 表无可靠 owner/tenant_id，
// 属跨租户全局泄露/篡改面；业务数据早已迁至 dataset_store（按 owner 隔离）与 /api/customer、/api/cooperation 等权威接口。
import dashboardRoutes from './routes/dashboard.routes';
import analyticsRoutes from './routes/analytics.routes';
import authRoutes from './routes/auth.routes';
import wxRoutes from './routes/wx.routes';
import syncRoutes, { warmMetaCache, touchMetaCache } from './routes/sync.routes';
import jstRoutes from './routes/jst.routes';
import pushRoutes from './routes/push.routes';
import printRoutes from './routes/print.routes';
import chatRoutes from './routes/chat.routes';
import smsRoutes from './routes/sms.routes';
import enterpriseRoutes from './routes/enterprise.routes';
import systemRoutes from './routes/system.routes';
import imageRoutes from './routes/image.routes';
import brandRoutes from './routes/brand.routes';
import genericRecordRoutes from './routes/genericRecords.routes';
import marketRoutes from './routes/market.routes';
import moldRoutes from './routes/mold.routes';
import newstyleRoutes from './routes/newstyle.routes';
import cooperationRoutes from './routes/cooperation.routes';
import customerDataRoutes from './routes/customerData.routes';
import reconciliationRoutes from './routes/reconciliation.routes';
import warehouseRoutes from './routes/warehouse.routes';
import businessRecordRoutes from './routes/businessRecords.routes';
import withdrawalRoutes from './routes/withdrawal.routes';
import userPreferencesRoutes from './routes/userPreferences.routes';
import { migrateLegacyMarketKey } from './services/market-listings';
import { startEnterprisePatrol } from './services/enterprisePatrol';
import { initPrintWebSocket } from './ws/print-ws';
import { initChatWebSocket } from './ws/chat-ws';
import { migrateAllLegacyReconciliationRecords } from './services/reconciliation-records';
import { backfillLegacyCompletedReconciliations } from './services/reconciliation-workflow';
import { startJstBackgroundSync } from './services/jst-background-sync';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// 中间件
app.disable('x-powered-by');
app.set('trust proxy', 1); // Nginx 反代：取真实客户端 IP 用于限流
app.use(securityHeaders);
app.use(corsGuard);
// 网页端会话已改为 HttpOnly Cookie，跨站请求会被浏览器自动带上凭证，故状态变更须校验来源。
// 必须紧跟 corsGuard：corsGuard 只决定响应能否被跨域读到，不阻止请求被执行，两者不构成重复防御。
app.use(csrfGuard);
app.use(adoptBearerSession);
// P2 任务16：请求体上限与 Nginx client_max_body_size 对齐，取消此前全局 60mb（远超 Nginx 20m，代理链路永不可达且徒增 DoS 面）。
// 分级：/api/print/render 打印 HTML 收紧到 <2m；/api/images 图片 base64（原图+缩略图）放宽到 24m；其余普通 API 20m。
// 专用解析器必须先于全局解析器挂载——express.json 见 req._body 已置即跳过，故按路径命中的更严/更宽上限生效。
// 注意：/api/print/job 可携带 PDF（≤20m），故只收紧 /render 子路径，不能对整个 /api/print 限 2m。
app.use('/api/print/render', express.json({ limit: '2mb' }));
app.use('/api/images', express.json({ limit: '24mb' }));
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true }));
// P1 任务9：私有图片不得经 Express 公共静态目录直出——/uploads/images 一律拒绝，
// 图片统一走 /api/images/file（公开图）与 /api/images/:id/content（鉴权直出私有图）。
// 客户端 absoluteImageUrl 已把 /uploads/images/* 改写到 /api/images/file/*，故此改动对前端无感。
app.use('/uploads/images', (_req: express.Request, res: express.Response) => {
  res.status(404).json({ code: 404, message: '图片请经 /api/images 鉴权通道访问' });
});
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
// 打印客户端更新源：latest.yml + 安装包（electron-updater generic provider，客户端登录后按 serverUrl/downloads/ 检查更新）
app.use('/downloads', express.static(path.join(__dirname, '../downloads')));

// API路由（先挂限流，再挂业务路由）
app.use('/api/auth/login', rateLimit({ name: 'auth-login', windowMs: 5 * 60_000, max: 30, message: '登录尝试过于频繁，请稍后再试' }));
app.use('/api/auth/register', rateLimit({ name: 'auth-register', windowMs: 10 * 60_000, max: 10, message: '注册请求过于频繁，请稍后再试' }));
app.use('/api/auth', rateLimit({ name: 'auth', windowMs: 60_000, max: 120 }));
// 微信小程序接口：登录/绑定含微信 code 换取与凭据校验，与 auth 同档限流
app.use('/api/wx', rateLimit({ name: 'wx', windowMs: 60_000, max: 120 }));
app.use('/api/sms', rateLimit({ name: 'sms', windowMs: 60_000, max: 60, message: '验证码请求过于频繁，请稍后再试' }));
// 同步轮询：60s 一轮会拉取多键 + 写回，单 IP 每分钟上限 2400 次以拦截脚本扫描，不拦截正常轮询
app.use('/api/sync', rateLimit({ name: 'sync', windowMs: 60_000, max: 2400, message: '同步请求过于频繁，请稍后再试' }));
// 图片空间：上传为 MB 级请求，单独限流避免挤占同步通道
app.use('/api/images', rateLimit({ name: 'images', windowMs: 60_000, max: 300, message: '图片操作过于频繁，请稍后再试' }));
// 外部品牌申请页：匿名只读公开品牌资料，单独限流避免枚举。
app.use('/api/brand', rateLimit({ name: 'brand-public', windowMs: 60_000, max: 120 }));
// 商机市场独立库：列表/批量写入/报价，按登录轮询与发布峰值给额度
app.use('/api/market', rateLimit({ name: 'market', windowMs: 60_000, max: 600, message: '市场请求过于频繁，请稍后再试' }));
// 模具管理权威真表：列表/增删改，低频业务按常规额度
app.use('/api/molds', rateLimit({ name: 'molds', windowMs: 60_000, max: 300, message: '模具请求过于频繁，请稍后再试' }));
// 新款进度权威真表：列表/整表提交，低频业务按常规额度
app.use('/api/newstyle', rateLimit({ name: 'newstyle', windowMs: 60_000, max: 300, message: '新款进度请求过于频繁，请稍后再试' }));
// 供应商菜单/合作握手权威真表：快照读 + 授权写入，低频业务按常规额度
app.use('/api/cooperation', rateLimit({ name: 'cooperation', windowMs: 60_000, max: 600, message: '合作请求过于频繁，请稍后再试' }));
// 客户数据权威真表：快照读 + 授权写入，低频业务按常规额度
app.use('/api/customer', rateLimit({ name: 'customer', windowMs: 60_000, max: 600, message: '客户数据请求过于频繁，请稍后再试' }));
app.use('/api/reconciliation', rateLimit({ name: 'reconciliation', windowMs: 60_000, max: 900, message: '对账数据请求过于频繁，请稍后再试' }));
app.use('/api/warehouse', rateLimit({ name: 'warehouse', windowMs: 60_000, max: 600, message: '仓库数据请求过于频繁，请稍后再试' }));
app.use('/api/bizdata', rateLimit({ name: 'bizdata', windowMs: 60_000, max: 900, message: '商品、订单或账单数据请求过于频繁，请稍后再试' }));
app.use('/api/records', rateLimit({ name: 'records', windowMs: 60_000, max: 1800, message: '记录同步请求过于频繁，请稍后再试' }));
app.use('/api/withdrawals', rateLimit({ name: 'withdrawals', windowMs: 60_000, max: 300, message: '提现记录操作过于频繁，请稍后再试' }));
app.use('/api/analytics', rateLimit({ name: 'analytics', windowMs: 60_000, max: 600, message: '统计请求过于频繁，请稍后再试' }));
app.use('/api/jst', rateLimit({ name: 'jst', windowMs: 60_000, max: 300, message: '聚水潭对接请求过于频繁，请稍后再试' }));
app.use('/api/user-preferences', rateLimit({ name: 'user-preferences', windowMs: 60_000, max: 300, message: '个人设置保存过于频繁，请稍后再试' }));

app.use('/api/auth', authRoutes);
app.use('/api/wx', wxRoutes);
app.use('/api/sms', smsRoutes);
app.use('/api/enterprise', enterpriseRoutes);
app.use('/api/sync', syncRoutes);
// P0 任务6：遗留 MySQL 业务接口统一返回 410 Gone 永久下线。
// 这些路由只验 JWT 却查改全表、相关平行 MySQL 表无可靠 owner/tenant_id，属跨租户全局数据泄露/篡改面；
// 经核实 client/miniprogram/print-client 三端 0 调用（业务数据早已迁至 dataset_store 按 owner 隔离的
// 权威接口 /api/customer、/api/cooperation、/api/sync 等）。保留路径返回 410 以让任何残留调用方
// 明确得知已永久移除（而非 404 误判为偶发）。
const legacyGone = (label: string) => (_req: express.Request, res: express.Response) => {
  res.status(410).json({ code: 410, message: `接口 ${label} 已永久下线：遗留全局数据面，请改用租户隔离的权威接口` });
};
app.use('/api/customers', legacyGone('/api/customers'));
app.use('/api/suppliers', legacyGone('/api/suppliers'));
app.use('/api/products', legacyGone('/api/products'));
app.use('/api/materials', legacyGone('/api/materials'));
app.use('/api/orders', legacyGone('/api/orders'));
app.use('/api/production', legacyGone('/api/production'));
app.use('/api/purchases', legacyGone('/api/purchases'));
app.use('/api/inventory', legacyGone('/api/inventory'));
app.use('/api/finance/receivable', legacyGone('/api/finance/receivable'));
app.use('/api/finance/payable', legacyGone('/api/finance/payable'));
app.use('/api/finance/reconciliation', legacyGone('/api/finance/reconciliation'));
app.use('/api/finance/accounts', legacyGone('/api/finance/accounts'));
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/jst', jstRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/print', printRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/images', imageRoutes);
app.use('/api/brand', brandRoutes);
app.use('/api/market', marketRoutes);
app.use('/api/molds', moldRoutes);
app.use('/api/newstyle', newstyleRoutes);
app.use('/api/cooperation', cooperationRoutes);
app.use('/api/customer', customerDataRoutes);
app.use('/api/reconciliation', reconciliationRoutes);
app.use('/api/warehouse', warehouseRoutes);
app.use('/api/bizdata', businessRecordRoutes);
app.use('/api/records', genericRecordRoutes);
app.use('/api/withdrawals', withdrawalRoutes);
app.use('/api/user-preferences', userPreferencesRoutes);

// 健康检查
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// readiness：必须确认数据库可查询，部署与负载均衡应探测此端点。
// liveness（/api/health）只表示进程仍能响应，不能代表依赖正常。
app.get('/api/ready', async (_req, res) => {
  try {
    await store.ping();
    res.json({
      status: 'ready',
      db: STORE_DRIVER,
      writeBehindPending: wbAll().length,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(503).json({
      status: 'not_ready',
      db: STORE_DRIVER,
      message: err?.message || '数据库不可用',
      timestamp: new Date().toISOString(),
    });
  }
});

// 过期用户数据清理：仅保留定时任务触发（每日凌晨），不再暴露 HTTP 入口——
// 该操作为事务性删库（账号+订单+账单），曾匿名可调属 P0 风险面

// 全局错误处理
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Server Error:', err);
  res.status(err.status || 500).json({
    code: err.status || 500,
    message: err.message || '服务器内部错误',
  });
});

// HTTP 服务生命周期。应用实例与监听进程分离，使集成测试可直接使用真实 app，
// 不再复制 app.ts 的路由和中间件顺序。
let runtimeServer: http.Server | null = null;
let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] 收到 ${signal}，停止接收新请求...`);
  const forceTimer = setTimeout(() => {
    console.error('[shutdown] 15 秒内未完成，强制退出');
    process.exit(1);
  }, 15_000);
  forceTimer.unref?.();

  const server = runtimeServer;
  if (!server) {
    clearTimeout(forceTimer);
    process.exit(0);
    return;
  }

  // Node 18+：10 秒后强制关闭剩余 keep-alive/长连接；WebSocket 仍由 15 秒硬超时兜底。
  const stopTimer = setTimeout(() => {
    (server as any).closeAllConnections?.();
    (server as any).closeIdleConnections?.();
  }, 10_000);
  stopTimer.unref?.();

  server.close((err) => {
    clearTimeout(forceTimer);
    clearTimeout(stopTimer);
    if (err) {
      console.error('[shutdown] 关闭失败:', err.message);
      process.exit(1);
      return;
    }
    console.log('[shutdown] 已安全退出');
    process.exit(0);
  });
}

export function startServer(): http.Server {
  if (runtimeServer) return runtimeServer;

  const server = http.createServer(app);
  runtimeServer = server;
  initPrintWebSocket(server);
  initChatWebSocket(server);
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.once('error', () => {
    runtimeServer = null;
  });

  // 启动前先做真实数据库探针，避免进程已在监听、依赖却不可用。
  void (async () => {
    try {
      await store.ping();
    } catch (err: any) {
      runtimeServer = null;
      console.error('[startup] 数据库不可用，拒绝启动:', err?.message || err);
      process.exit(1);
      return;
    }

    server.listen(PORT, async () => {
    console.log(`🚀 工厂管理系统服务已启动: http://localhost:${PORT}`);
    console.log(`✅ 数据库已就绪（驱动：${STORE_DRIVER}）`);
    // P2 任务14：令牌版本表启动即加载（越早越好，避免已吊销账号在加载窗口内因版本未知而误判）+ 60s 定时刷新
    initAuthVersions();
    // 正式租户身份基础层：从旧账号双源回填 tenants/users/memberships，业务数据键暂不改动。
    startTenantIdentityRefresh();
    // 版本表（/api/sync/meta）缓存预热：dataset_store 整表扫描可能很慢，
    // 不预热会让部署后第一个登录/刷新的人等满一次慢查询
    setTimeout(() => warmMetaCache(), 2000);
    // 对账旧整库数据迁入记录级真表（幂等；运行期首次访问仍会按来源版本补迁）
    setTimeout(() => {
      void migrateAllLegacyReconciliationRecords()
        .then(async (n) => {
          if (n > 0) console.log(`[reconciliation] 已检查并迁移 ${n} 个旧对账数据源`);
          const fixed = await backfillLegacyCompletedReconciliations();
          if (fixed > 0) console.log(`[reconciliation] 已修复 ${fixed} 条旧完成墓碑对应的双方账单状态`);
        })
        .catch((err: any) => console.warn('[reconciliation] 旧数据迁移失败:', err?.message || err));
    }, 2600);
    // 供应商关系影子迁移：旧两张镜像表收敛到 buyer_tenant_id + supplier_tenant_id 唯一关系。
    setTimeout(() => {
      void (async () => {
        try {
          const audit = await auditOrganizationConflicts();
          if (audit.duplicateTaxIds || audit.duplicateCompanyNos || audit.duplicateCompanyNames) {
            console.warn(
              '[supplierRelationships] 公司主体冲突：'
              + `taxId=${audit.duplicateTaxIds} companyNo=${audit.duplicateCompanyNos} companyName=${audit.duplicateCompanyNames}`,
            );
          }
          const result = await backfillAllSupplierRelationships();
          if (result.buyerRows || result.supplierRows) {
            console.log(
              `[supplierRelationships] 已收敛 ${result.owners} 个账号：buyer=${result.buyerRows} supplier=${result.supplierRows}`,
            );
          }
        } catch (err: any) {
          console.warn('[supplierRelationships] 启动迁移失败:', err?.message || err);
        }
      })();
    }, 4000);
    // 写兜底回放：DB 故障期间落磁盘的数据集在 DB 恢复后自动写回 MySQL（启动 15s 首跑、每 5 分钟一轮）
    startWriteBehindReplay(storeBase);
    // 存储用量计数器背填：仅首次升级（计数器表为空）时全量聚合一次，后续走增量
    void ensureUsageBackfill().catch(() => { /* ignore */ });
    // 新账号已禁止下划线；启动时点名历史账号，便于上线前完成人工更名和数据迁移。
    void auditUnsafeLegacyTenantUsernames().catch(err => {
      console.error('[security] 历史租户账号审计失败:', err?.message || err);
    });
    // 安全迁移：存量明文密码升级为 bcrypt（registered_users 表 + registeredUsers 数据集）
    void (async () => {
      try {
        const upgraded = await upgradePlaintextUserTable(store);
        if (upgraded > 0) console.log(`[security] registered_users 明文密码已升级为 bcrypt：${upgraded} 个账号`);
        const rec = await store.getDataset('registeredUsers');
        if (rec) {
          const hashed = await hashRegisteredUsersJson(rec.dataset_json, rec.dataset_json);
          if (hashed !== rec.dataset_json) {
            await store.forceUpsertDataset('registeredUsers', hashed, '', rec.updated_at);
            console.log('[security] registeredUsers 数据集明文密码已升级为 bcrypt 哈希');
          }
        }
      } catch (err: any) {
        console.error('[security] 密码哈希迁移失败:', err?.message || err);
      }
    })();
    // 错桶迁移：子账号被当成主账号时写进个人桶的订单/账单等，启动时并入主账号桶（幂等，DB 不可写则下次重试）
    void migrateStrandedOwnerDatasets().then((n) => { if (n > 0) console.log(`[rebucket] 启动错桶迁移完成：${n} 个数据集已归并`); }).catch(() => { /* ignore */ });
    // 商机市场旧键一次性迁移：market_publish_orders 存量存活记录迁入独立库 market_listings（幂等）
    void migrateLegacyMarketKey().catch(() => { /* ignore */ });
    // 运行期周期迁移：隶属关系运行期变化（在线串联/改绑）后无需等重启即可收敛
    startStrandedMigrationLoop();
    // 聚水潭：按租户增量同步活跃连接；单连接异常不阻断其他租户。
    startJstBackgroundSync();
    // 企业认证 30 天巡检日任务（当日已跑自动跳过）
    try { startEnterprisePatrol(); } catch { /* ignore */ }
    console.log('🖨️  打印 WebSocket 服务已就绪: ws://localhost:' + PORT + '/ws/print');
    console.log('💬 聊天 WebSocket 服务已就绪: ws://localhost:' + PORT + '/ws/chat');

    // 启动时立即执行一次过期数据清理
    setTimeout(async () => {
      console.log('🧹 执行过期用户数据清理（启动时）...');
      try {
        await runCleanupFromDB();
        const pruned = await pruneGenericOperations(Date.now() - 90 * 24 * 60 * 60_000);
        if (pruned > 0) console.log(`🧹 已清理 ${pruned} 条过期通用同步幂等记录`);
        const recycle = await purgeExpiredProductRecycleBin();
        if (recycle.purged > 0) {
          for (const item of recycle.datasets) touchMetaCache(item.key, item.updatedAt);
          console.log(`🧹 已自动清除 ${recycle.purged} 条超过10天的商品回收站记录`);
        }
      } catch (err: any) {
        console.error('清理任务执行失败:', err.message);
      }
    }, 5000);

    // 每24小时自动执行一次过期数据清理
    setInterval(async () => {
      console.log('🧹 执行定时过期用户数据清理...');
      try {
        await runCleanupFromDB();
        await pruneGenericOperations(Date.now() - 90 * 24 * 60 * 60_000);
        const recycle = await purgeExpiredProductRecycleBin();
        if (recycle.purged > 0) {
          for (const item of recycle.datasets) touchMetaCache(item.key, item.updatedAt);
          console.log(`🧹 已自动清除 ${recycle.purged} 条超过10天的商品回收站记录`);
        }
      } catch (err: any) {
        console.error('定时清理任务执行失败:', err.message);
      }
    }, 24 * 60 * 60 * 1000);
    });
  })();

  return server;
}

if (require.main === module) {
  startServer();
}

export default app;
