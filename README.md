# 工厂管理系统

一套面向中小型制造企业的生产管理系统，涵盖产品管理、销售订单、采购、生产、库存、财务等核心业务流程。

架构边界、数据源约束和后续迁移顺序见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 技术栈

### 前端（client）
- React 18 + TypeScript
- Ant Design 5.x 组件库
- React Router 6.x 路由管理
- Zustand 状态管理
- ECharts 数据可视化
- XLSX 报表导出

### 后端（server）
- Node.js + Express
- TypeScript
- SQLite（better-sqlite3，默认/单机部署）或 MySQL（集中式部署）
- JWT 身份认证
- WebSocket（ws）
- 阿里云短信服务
- Web Push 推送

### 打印客户端（print-client）
- Electron 桌面应用
- 自动更新（electron-updater）
- 热敏标签打印

### 微信小程序（miniprogram）
- Taro 4 + React + TypeScript
- 与 Web 端共用服务端账号、权限和业务接口

## 项目结构

```
├── client/          # 前端 React 应用
├── server/          # 后端 Express 服务
├── miniprogram/     # 微信小程序
├── print-client/    # Electron 打印客户端
└── README.md
```

## 本地开发

### 环境要求
- Node.js 20.x（CI 与部署脚本使用该版本）
- npm 或 yarn

### 启动前端
```bash
cd client
npm ci
npm start
```
访问 http://localhost:3000

### 启动后端
```bash
cd server
npm ci
cp .env.example .env  # 复制并修改环境变量
npm run dev
```
服务运行在 http://localhost:3000

### 启动打印客户端
```bash
cd print-client
npm ci
npm start
```

## 阿里云部署指南

### 推荐配置（单实例部署）
- **实例规格**：ECS t6-c1m2.large（2核4G）
- **系统盘**：40GB ESSD
- **带宽**：3-5Mbps
- **系统**：Ubuntu 22.04 LTS / CentOS 8
- **预算**：约 170-220 元/月

### 部署步骤

#### 1. 服务器初始化
```bash
# 更新系统
sudo apt update && sudo apt upgrade -y

# 安装 Node.js 18.x
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt install -y nodejs

# 安装 PM2 进程管理
sudo npm install -g pm2

# 安装 Nginx
sudo apt install -y nginx

# 安装 Git
sudo apt install -y git
```

#### 2. 拉取代码
```bash
cd /var/www
sudo git clone https://github.com/YOUR_USERNAME/factory-management.git
cd factory-management
```

#### 3. 配置后端
```bash
cd server
sudo npm ci
sudo cp .env.example .env
sudo nano .env  # 修改为实际配置

# 构建完成后再裁剪，避免 devDependencies 中的 TypeScript 被提前删除
sudo npm run build
sudo npm prune --omit=dev
```

**关键配置项**：
- `JWT_SECRET`：生成随机字符串（`openssl rand -base64 32`）
- `ALIYUN_ACCESS_KEY_ID/SECRET`：阿里云控制台获取
- `VAPID_PUBLIC_KEY/PRIVATE_KEY`：运行 `npx web-push generate-vapid-keys`

#### 4. 构建前端
```bash
cd ../client
sudo npm ci
sudo npm run build
```

#### 5. 配置 Nginx
```bash
sudo nano /etc/nginx/sites-available/factory-management
```

添加以下配置：
```nginx
server {
    listen 80;
    server_name your-domain.com;

    # 请求体上限（P2 任务16）：普通 API 20m，与 Express 全局 express.json 一致；
    # /api/images 单独 24m（见下），/api/print/render 由 Express 收紧到 <2m（Nginx 20m 已覆盖）。
    client_max_body_size 20m;

    # 前端静态文件
    location / {
        root /var/www/factory-management/client/build;
        try_files $uri $uri/ /index.html;
    }

    # 图片上传（base64 原图+缩略图）体较大，单独放宽到 24m；须与 Express 的 /api/images 24mb 解析器一致
    location /api/images {
        client_max_body_size 24m;
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # 后端 API
    location /api {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }

    # WebSocket
    location /ws {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_set_header Host $host;
    }

    # 上传文件
    location /uploads {
        alias /var/www/factory-management/server/uploads;
    }
}
```

启用配置：
```bash
sudo ln -s /etc/nginx/sites-available/factory-management /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl restart nginx
```

#### 6. 启动服务
```bash
cd /var/www/factory-management/server
sudo pm2 start ecosystem.config.js
sudo pm2 save
sudo pm2 startup  # 开机自启
```

#### 7. 配置 HTTPS（可选，推荐）
```bash
# 安装 Certbot
sudo apt install certbot python3-certbot-nginx

# 申请证书
sudo certbot --nginx -d your-domain.com

# 自动续期
sudo certbot renew --dry-run
```

### 使用部署脚本（一键部署）
```bash
cd /var/www/factory-management
chmod +x deploy.sh
sudo ./deploy.sh
```

## 数据库驱动

服务端通过 `DB_DRIVER` 选择数据库：

- `DB_DRIVER=sqlite`：默认模式，数据库文件为 `server/data/factory.db`；
- `DB_DRIVER=mysql`：使用 `DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME`。

不要在未执行数据迁移和恢复演练的情况下直接切换生产驱动。SQLite 与 MySQL 应使用同一套表结构和同一份业务验证数据。

## 常见问题

### Q: 如何备份数据？
A: 使用 `server/scripts/backup-runtime.js`。SQLite 模式会调用在线备份 API，MySQL 模式使用 `mysqldump`，同时备份上传文件、写兜底目录和上一版运行代码/前端构建。

```bash
cd server
node scripts/backup-runtime.js \
  --app-dir "$(pwd)" \
  --output "/var/backups/factory-management/$(date +%Y%m%d-%H%M%S)"
```

`server-update.sh` 会在发布前自动执行该备份；备份失败会中止发布。备份目录中不保存 `.env`，生产凭据应使用独立密钥管理系统。

部署依赖安装失败、Nginx 重载失败、readiness/liveness 自检失败时，脚本会从 `previous-release.tar.gz` 自动恢复上一版代码、前端构建和旧 `node_modules`。数据库备份用于数据恢复，不会自动覆盖线上数据库；如代码已回滚但数据探针仍失败，应按 `manifest.json` 检查数据库和依赖服务。

### Q: 健康检查应该看哪个接口？

- `/api/health`：liveness，只表示 Node 进程能响应；
- `/api/ready`：readiness，会执行真实数据库查询，数据库不可用时返回 HTTP 503。

部署、负载均衡和外部监控应使用 `/api/ready`，不要只看 `/api/health`。

### Q: 如何查看日志？
A: `pm2 logs` 查看实时日志，`pm2 logs --lines 100` 查看最近 100 行。

### Q: 如何重启服务？
A: `pm2 restart factory-management-server`

### Q: 上传文件大小限制？
A: 默认 10MB，可在 `.env` 中修改 `MAX_FILE_SIZE`。

## 许可证

MIT License

## 联系方式

如有问题，请联系：admin@your-domain.com
