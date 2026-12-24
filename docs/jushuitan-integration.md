# 聚水潭多租户对接说明

## 已实现范围

- 每个租户由主账号独立授权自己的聚水潭公司，可绑定多个聚水潭公司 `co_id`。
- 使用聚水潭 OAuth 正式授权流程，`state` 15 分钟有效且只能消费一次，回调会校验聚水潭签名。
- `access_token`、`refresh_token` 使用 AES-256-GCM 加密后存入 `jst_connections`，浏览器不再保存 Token。
- 后台默认每 5 分钟增量同步；手动可以点击“立即同步”，单个租户失败不会阻断其他租户。
- 第一阶段只读，不允许写回聚水潭，也不会把同步数据直接写入现有销售订单、库存或财务表。
- 订单、商品、店铺、库存、出库、退款记录写入独立 `jst_*` 表并严格按 `tenant_owner` 隔离。
- 入库前递归剔除 `receiver_*`、`consignee_*`、`buyer_*`、手机号、地址等买家收货信息。
- 商品、店铺商品、库存首次同步优先全量分页；订单、出库、退款首次回补近 7 天，之后使用重叠 5 分钟的增量游标。
- Token 过期按聚水潭新版规范要求商家重新授权，不使用来路不明的刷新接口。

## 服务器环境变量

在服务器实际生效的环境文件或 PM2 环境配置中设置，不要把真实密钥提交到 Git：

```dotenv
JST_APP_KEY=聚水潭应用 AppKey
JST_APP_SECRET=聚水潭应用 AppSecret
JST_TOKEN_ENCRYPTION_KEY=32字节随机密钥
JST_OAUTH_CALLBACK_URL=https://www.xns114.com/api/jst/oauth/callback
```

生成 `JST_TOKEN_ENCRYPTION_KEY` 的示例：

```powershell
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
[Convert]::ToBase64String($bytes)
```

或：

```bash
openssl rand -base64 32
```

可选配置：

```dotenv
JST_SERVER_URL=https://openapi.jushuitan.com
JST_OPENWEB_URL=https://openweb.jushuitan.com
JST_API_PREFIX=/open
JST_SYNC_INTERVAL_MINUTES=5
JST_INITIAL_SYNC_DAYS=7
JST_MAX_PAGES_PER_RESOURCE=1000
```

旧的 `JST_ACCESS_TOKEN` 已不再使用，可以从生产环境删除；如果旧环境仍把
`JST_SERVER_URL` 指向 `dev-api.jushuitan.com`，也请删除或改成正式地址。若更换
`JST_TOKEN_ENCRYPTION_KEY`，数据库中旧 Token 将无法解密，需要每个租户重新授权。

## 聚水潭控制台配置

1. 在聚水潭开放平台应用详情的“回调地址”填写：
   `https://www.xns114.com/api/jst/oauth/callback`。
2. 回调地址不能带查询参数。
3. 把本软件后端服务器的公网出口 IP 加入聚水潭应用 IP 白名单。
4. 确认应用已经通过所需的查询接口权限。第一阶段只需要查询类权限。

## 上线步骤

1. 备份数据库并部署后端、前端。
2. 配置上述环境变量。
3. 重启后端；服务启动后会自动创建 `jst_connections`、`jst_oauth_states`、
   `jst_records`、`jst_sync_cursors`、`jst_sync_logs`，无需单独执行 SQL。
4. 用租户主账号进入“聚水潭对接 → 授权与同步”。
5. 点击“新增/重新授权聚水潭”，使用聚水潭 ERP 主账号完成授权。
6. 授权成功后点击“立即同步”，再到各“同步数据（只读）”页面核对记录。

子账号可以查看本租户数据，但授权、同步、连接测试和解除连接仅主账号可操作。

## 上线后验证

```powershell
cd server
npx tsc --noEmit
node -r ./tests/env.js -r ts-node/register/transpile-only tests/jstIntegration.test.ts
npm test

cd ..\client
npx tsc --noEmit
npm run build
```

接口与安全检查：

```text
GET  /api/jst/oauth/callback  （公开，但必须带聚水潭有效签名）
GET  /api/jst/status
GET  /api/jst/connections
POST /api/jst/connections/authorize-url
POST /api/jst/connections/:id/test
POST /api/jst/connections/:id/sync
POST /api/jst/connections/:id/revoke
GET  /api/jst/records
GET  /api/jst/logs
```

除 OAuth 回调外，其余接口均要求有效登录 Token，并按当前租户隔离。

`POST /api/jst/connections/:id/sync` 默认立即返回“任务已启动”，前端通过同步日志中的
`resource_type=all` 主任务记录轮询进度，避免大租户首次同步超过 Nginx 代理超时时间。
接口调试时可传 `{"wait":true}` 等待同步结束后直接返回结果。

## 故障排查

- “未配置应用凭据”：检查 `JST_APP_KEY`、`JST_APP_SECRET` 是否已注入后端进程。
- “未配置令牌加密密钥”：检查 `JST_TOKEN_ENCRYPTION_KEY` 是否为 32 字节密钥。
- code 110：把后端公网 IP 加入聚水潭 IP 白名单。
- code 190：在聚水潭控制台为当前应用申请对应查询接口权限。
- code 199/200：触发聚水潭并发/频率限制，等待下一轮同步。
- 授权过期：主账号重新点击“新增/重新授权聚水潭”。
- 单次同步达到页数上限：同步会报错且不推进游标，不会悄悄漏数据；可调大
  `JST_MAX_PAGES_PER_RESOURCE` 后重试。
