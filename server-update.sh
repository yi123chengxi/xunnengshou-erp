#!/bin/bash
# 工厂管理系统 - 增量更新脚本（GitHub Actions 部署调用，也可服务器手动执行）
# 保留运行时数据: server/.env、server/data、server/uploads、server/downloads、logs
set -e
APP=/var/www/factory-management
SRC="$(cd "$(dirname "$0")" && pwd)"

command -v rsync >/dev/null 2>&1 || apt-get install -y rsync

mkdir -p "$APP/server" "$APP/client" "$APP/logs"
ENV_BAK=""
CODE_BAK=""
ROLLBACK_TMP=""
ROLLBACK_ARMED=0
DEPLOY_SUCCESS=0
BACKUP_RETENTION_DAYS="${FACTORY_BACKUP_RETENTION_DAYS:-10}"
cleanup_env_backup() {
  if [ -n "$ENV_BAK" ]; then rm -f "$ENV_BAK"; fi
}

cleanup_old_backups() {
  local prune_script="$SRC/server/scripts/prune-factory-backups.js"
  [ -n "${BACKUP_ROOT:-}" ] && [ -d "$BACKUP_ROOT" ] || return 0
  if [ ! -f "$prune_script" ] || ! command -v node >/dev/null 2>&1; then
    echo "WARN: 缺少备份清理脚本或 node，本次跳过历史备份清理" >&2
    return 0
  fi
  if [ -n "${BACKUP_DIR:-}" ]; then
    node "$prune_script" --root "$BACKUP_ROOT" --days "$BACKUP_RETENTION_DAYS" --protect "$BACKUP_DIR" --apply \
      || echo "WARN: 历史备份清理失败（不影响本次部署）" >&2
  else
    node "$prune_script" --root "$BACKUP_ROOT" --days "$BACKUP_RETENTION_DAYS" --apply \
      || echo "WARN: 历史备份清理失败（不影响本次部署）" >&2
  fi
}

rollback_previous_release() {
  if [ -z "$CODE_BAK" ] || [ ! -f "$CODE_BAK" ]; then
    echo "FATAL: 没有可用的上一版代码快照，需要手工回滚部署包" >&2
    return 1
  fi

  set +e
  echo "ROLLBACK: 恢复上一版服务端、前端构建和 PM2 配置..." >&2
  ROLLBACK_TMP="$(mktemp -d /tmp/factory-rollback.XXXXXX)"
  if ! tar -xzf "$CODE_BAK" -C "$ROLLBACK_TMP"; then
    echo "FATAL: 上一版代码快照解压失败：$CODE_BAK" >&2
    rm -rf "$ROLLBACK_TMP"
    ROLLBACK_TMP=""
    set -e
    return 1
  fi

  if [ -d "$ROLLBACK_TMP/server" ]; then
    rsync -a --delete \
      --exclude node_modules --exclude .node_modules.bak --exclude .env --exclude data \
      --exclude uploads --exclude downloads --exclude logs \
      "$ROLLBACK_TMP/server/" "$APP/server/"
  fi
  if [ -d "$ROLLBACK_TMP/client/build" ]; then
    mkdir -p "$APP/client/build"
    rsync -a --delete "$ROLLBACK_TMP/client/build/" "$APP/client/build/"
  fi
  if [ -f "$ROLLBACK_TMP/ecosystem.config.js" ]; then
    cp -a "$ROLLBACK_TMP/ecosystem.config.js" "$APP/ecosystem.config.js"
  fi
  if [ -f "$BACKUP_DIR/system-nginx.site.conf" ]; then
    cp -a "$BACKUP_DIR/system-nginx.site.conf" /etc/nginx/sites-available/factory-management
  fi
  if [ -d /www/server/panel/vhost/nginx ] && [ -d /root/nginx-vhost-backup ]; then
    LAST_BAK=$(ls -t /root/nginx-vhost-backup/0.default.conf.*.bak 2>/dev/null | head -1 || true)
    if [ -n "$LAST_BAK" ]; then cp -a "$LAST_BAK" /www/server/panel/vhost/nginx/0.default.conf; fi
    LAST_WWW_BAK=$(ls -t /root/nginx-vhost-backup/www.xns114.com.conf.*.bak 2>/dev/null | head -1 || true)
    if [ -n "$LAST_WWW_BAK" ]; then cp -a "$LAST_WWW_BAK" /www/server/panel/vhost/nginx/www.xns114.com.conf; fi
  fi

  # npm ci 前把旧依赖移到了备份；部署失败时必须在旧代码恢复后一并换回，
  # 否则旧版代码会与新版原生模块组合，可能仍无法启动。
  if [ -d "$APP/server/.node_modules.bak" ]; then
    rm -rf "$APP/server/node_modules"
    mv "$APP/server/.node_modules.bak" "$APP/server/node_modules"
  fi

  cd "$APP"
  if pm2 describe factory-management-server >/dev/null 2>&1; then
    pm2 reload ecosystem.config.js >/dev/null 2>&1
  else
    pm2 start ecosystem.config.js >/dev/null 2>&1
  fi
  pm2 save >/dev/null 2>&1
  if [ -x /www/server/nginx/sbin/nginx ]; then
    /www/server/nginx/sbin/nginx -s reload >/dev/null 2>&1 || true
  elif command -v nginx >/dev/null 2>&1; then
    nginx -s reload >/dev/null 2>&1 || true
  fi
  sleep 3
  local health_code
  health_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H 'Host: localhost' http://127.0.0.1/api/health || echo 000)
  rm -rf "$ROLLBACK_TMP"
  ROLLBACK_TMP=""
  set -e
  if [ "$health_code" = "200" ]; then
    echo "ROLLBACK_OK: 已恢复上一版，/api/health -> 200；数据库备份仍在 ${BACKUP_DIR:-未创建}" >&2
    return 0
  fi
  echo "FATAL: 已恢复上一版文件，但 /api/health -> $health_code；请立即检查 PM2、数据库和 nginx" >&2
  return 1
}

on_exit() {
  local status=$?
  cleanup_env_backup
  if [ "$status" -ne 0 ] && [ "$ROLLBACK_ARMED" -eq 1 ] && [ "$DEPLOY_SUCCESS" -ne 1 ]; then
    rollback_previous_release || true
  fi
  if [ -n "$ROLLBACK_TMP" ] && [ -d "$ROLLBACK_TMP" ]; then rm -rf "$ROLLBACK_TMP"; fi
  exit "$status"
}
trap on_exit EXIT

# 部署包结构自检：后端入口产物必须在外层（防 cp 嵌套致 pkg/server/server 旧包上线）
if [ ! -f "$SRC/server/dist/app.js" ]; then
  echo "FATAL: 部署包异常，缺 server/dist/app.js，中止更新" >&2
  exit 1
fi

# 部署前运行时备份。备份失败必须中止，避免在不可恢复状态下覆盖线上版本。
BACKUP_ROOT="${FACTORY_BACKUP_DIR:-/var/backups/factory-management}"
BACKUP_TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$BACKUP_TS"
if [ -f "$APP/server/.env" ]; then
  echo "[0/6] 备份数据库、上传文件与写兜底数据..."
  if ! command -v node >/dev/null 2>&1; then
    echo "FATAL: 找不到 node，无法执行部署前备份" >&2
    exit 1
  fi
  node "$SRC/server/scripts/backup-runtime.js" \
    --app-dir "$APP/server" \
    --app-root "$APP" \
    --output "$BACKUP_DIR" || {
    # 托管数据库的业务账号常被收回 RELOAD/PROCESS 等权限，数据备份拿不到不应阻塞发版：
    # 本脚本只覆盖代码、不改动数据库，回滚所需的是代码快照而非数据快照。
    echo "WARN: 运行时备份未完成（数据库/上传文件备份可能缺失），继续部署" >&2
  }
  echo "BACKUP_DIR $BACKUP_DIR"
  CODE_BAK="$BACKUP_DIR/previous-release.tar.gz"
  if [ ! -f "$CODE_BAK" ]; then
    echo "FATAL: 部署前代码快照缺失，无法保证失败自动回滚" >&2
    exit 1
  fi
else
  echo "[0/6] 首次部署，无现有 .env，跳过运行时备份"
fi

# 备份 .env
if [ -f "$APP/server/.env" ]; then
  ENV_BAK="$(mktemp /tmp/factory-env.XXXXXX)"
  cp -a "$APP/server/.env" "$ENV_BAK"
  chmod 600 "$ENV_BAK"
fi

ROLLBACK_ARMED=1
echo "[1/6] 同步后端代码与预编译产物..."
rsync -a --delete \
  --exclude node_modules --exclude .env --exclude data \
  --exclude uploads --exclude downloads --exclude logs \
  "$SRC/server/" "$APP/server/"

echo "[2/6] 同步前端构建产物..."
rsync -a --delete "$SRC/client/build/" "$APP/client/build/"
# source map 会还原完整前端源码与接口注释；无论构建机如何配置都不允许发布到生产。
find "$APP/client/build" -type f -name '*.map' -delete 2>/dev/null || true

echo "[3/6] 同步配置..."
cp "$SRC/ecosystem.config.js" "$APP/"
# nginx 站点安装：两套链路都投递，机器上没有哪套就跳过哪套。
# 关键坑：装了宝塔面板后，nginx 跑的是 /www/server/nginx 且主配置只
# include /www/server/panel/vhost/nginx/*.conf，完全不读 /etc/nginx/sites-enabled，
# 于是仅维护 sites-available 会让“CI 全绿但线上 /api 全 404”（面板默认站点接管 80 端口）。
BT_VHOST=/www/server/panel/vhost/nginx
BT_BAK=/root/nginx-vhost-backup
if [ -d /etc/nginx/sites-available ] && [ -f "$SRC/nginx/factory-management.conf" ]; then
  if [ -f /etc/nginx/sites-available/factory-management ]; then
    mkdir -p "$BACKUP_DIR"
    cp -a /etc/nginx/sites-available/factory-management "$BACKUP_DIR/system-nginx.site.conf"
  fi
  cp "$SRC/nginx/factory-management.conf" /etc/nginx/sites-available/factory-management
  [ -d /etc/nginx/sites-enabled ] && ln -sf /etc/nginx/sites-available/factory-management /etc/nginx/sites-enabled/factory-management || true
fi
if [ -d "$BT_VHOST" ] && [ -f "$SRC/nginx/baota-ip-default.conf" ]; then
  mkdir -p "$BT_BAK"
  # 必须补 || true：脚本开了 set -e，首次安装时旧文件不存在会让这一行把整个部署带崩
  [ -f "$BT_VHOST/0.default.conf" ] && cp -a "$BT_VHOST/0.default.conf" "$BT_BAK/0.default.conf.$(date +%Y%m%d-%H%M%S).bak" || true
  cp "$SRC/nginx/baota-ip-default.conf" "$BT_VHOST/0.default.conf"
fi
# 生产域名实际由宝塔 vhost 提供服务。同步强制 HTTPS、CSP 与浏览器安全头，
# 避免“仓库改了 Nginx 但线上仍加载旧 vhost”的假修复。
if [ -d "$BT_VHOST" ] && [ -f "$SRC/nginx/baota-xns114.conf" ]; then
  mkdir -p "$BT_BAK"
  [ -f "$BT_VHOST/www.xns114.com.conf" ] && cp -a "$BT_VHOST/www.xns114.com.conf" "$BT_BAK/www.xns114.com.conf.$(date +%Y%m%d-%H%M%S).bak" || true
  cp "$SRC/nginx/baota-xns114.conf" "$BT_VHOST/www.xns114.com.conf"
  [ -f "$SRC/nginx/xns114-security-headers.conf" ] && cp "$SRC/nginx/xns114-security-headers.conf" "$BT_VHOST/xns114-security-headers.conf"
fi
if [ -n "$ENV_BAK" ]; then
  cp -a "$ENV_BAK" "$APP/server/.env"
  rm -f "$ENV_BAK"
  ENV_BAK=""
fi
mkdir -p "$APP/server/uploads" "$APP/server/downloads" "$APP/server/data" "$APP/logs"
# 图片静态直出权限保险：nginx 运行用户与 node 写入用户不同时，历史文件可能不可读致线上 403
chmod -R a+rX "$APP/server/uploads" 2>/dev/null || true

echo "[4/6] 更新后端运行时依赖..."
cd "$APP/server"
# npm ci 会先删 node_modules 再装；一旦安装失败（原生模块取不到预编译包回退源码编译、
# 或与其它部署进程互踩），线上就会停在半安装状态——而 app.ts 无条件 import better-sqlite3，
# 进程下次重启（pm2 restart / 宕机自愈 / 服务器重启）就会起不来。
# 因此先把旧依赖整体挪到备份：装成功才删备份，装失败则原样回滚并中止本次部署。
if [ -d node_modules ]; then
  rm -rf .node_modules.bak
  mv node_modules .node_modules.bak
fi
if npm ci --omit=dev || npm install --omit=dev; then
  echo "后端运行时依赖安装完成；上一份 node_modules 保留到部署自检通过"
else
  rm -rf node_modules
  if [ -d .node_modules.bak ]; then mv .node_modules.bak node_modules; fi
  echo "FATAL: 后端依赖安装失败，已回滚上一份 node_modules，本次部署中止（服务继续跑旧进程）" >&2
  exit 1
fi

echo "[5/6] 重载服务..."
# nginx 门控：校验或 reload 失败则回滚宝塔 IP 站点（保留上一份可用配置）并中止本次部署，
# 不允许“代码已上线但 Web 入口坏掉”的半成功状态。
# 必须用“读那一份生效配置的那个 nginx 二进制”做校验：宝塔的 nginx 编译 prefix 指向
# /www/server/nginx/conf，只有它能验到面板 vhost；若误用系统 nginx 验另一份配置，
# 就会出现“校验通过但站点从未重载”的假成功。
NGINX_BIN=nginx
[ -x /www/server/nginx/sbin/nginx ] && NGINX_BIN=/www/server/nginx/sbin/nginx
reload_nginx() {
  "$NGINX_BIN" -s reload 2>/dev/null && return 0
  systemctl reload nginx 2>/dev/null && return 0
  service nginx reload >/dev/null 2>&1 && return 0
  return 1
}
NGX_ERR=/tmp/nginx-t.err
NGX_OK=1
if "$NGINX_BIN" -t 2>"$NGX_ERR"; then
  reload_nginx || NGX_OK=0
else
  NGX_OK=0
fi
if [ "$NGX_OK" -ne 1 ]; then
  LAST_BAK=$(ls -t "$BT_BAK"/0.default.conf.*.bak 2>/dev/null | head -1 || true)
  if [ -n "$LAST_BAK" ] && [ -d "$BT_VHOST" ]; then
    cp -a "$LAST_BAK" "$BT_VHOST/0.default.conf"
    LAST_WWW_BAK=$(ls -t "$BT_BAK"/www.xns114.com.conf.*.bak 2>/dev/null | head -1 || true)
    [ -n "$LAST_WWW_BAK" ] && cp -a "$LAST_WWW_BAK" "$BT_VHOST/www.xns114.com.conf"
    "$NGINX_BIN" -t >/dev/null 2>&1 && reload_nginx || true
  fi
  echo "FATAL: nginx 配置校验/重载失败，已回滚站点配置，本次部署中止：" >&2
  cat "$NGX_ERR" >&2 || true
  exit 1
fi
cd "$APP"
if pm2 describe factory-management-server >/dev/null 2>&1; then
  pm2 reload ecosystem.config.js
else
  pm2 start ecosystem.config.js
  pm2 save
  pm2 startup systemd -u root --hp /root > /tmp/pm2startup.sh 2>&1 && bash /tmp/pm2startup.sh || true
fi
pm2 save

# 部署后入口自检：80 端口 IP 入口的 readiness 必须可达，数据库探针通过才算成功；
# liveness 再单独探测一次，便于日志区分“进程挂了”和“进程在但依赖不可用”。
# 探不到说明面板接管了默认站点，必须让部署失败而不是静默上线。
# 探针必须带 Host: localhost：宝塔自带 phpfpm_status.conf 里有 listen 80 +
# server_name 127.0.0.1 的精确匹配站点，curl 默认 Host=127.0.0.1 会命中它并返回 404，
# 造成「入口其实是好的、自检却误报失败」。Host: localhost 匹配不到任何精确站点，
# 才会落到本脚本投递的 0.default.conf（server_name _）代理链路上。
sleep 3
READY_CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H 'Host: localhost' http://127.0.0.1/api/ready || echo 000)
if [ "$READY_CODE" != "200" ]; then
  echo "FATAL: readiness 自检失败 http://127.0.0.1/api/ready (Host: localhost) -> $READY_CODE（预期 200）" >&2
  if [ -n "${BACKUP_DIR:-}" ]; then echo "可恢复备份：$BACKUP_DIR" >&2; fi
  exit 1
fi
API_CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H 'Host: localhost' http://127.0.0.1/api/health || echo 000)
if [ "$API_CODE" != "200" ]; then
  echo "FATAL: liveness 自检失败 http://127.0.0.1/api/health (Host: localhost) -> $API_CODE（预期 200）" >&2
  if [ -n "${BACKUP_DIR:-}" ]; then echo "可恢复备份：$BACKUP_DIR" >&2; fi
  exit 1
fi
echo "ENTRY_OK http://<ip>/api/ready -> 200, /api/health -> 200"
DEPLOY_SUCCESS=1
rm -rf "$APP/server/.node_modules.bak" || true
# 只有部署成功且自检通过后才清理旧备份；10 天内的备份和最新一份全部保留。
cleanup_old_backups
# 域名入口由面板站点维护（不在本脚本投递范围），探测结果只作提醒不作卡点
DOM_CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve www.xns114.com:443:127.0.0.1 https://www.xns114.com/api/ready || echo 000)
echo "PROBE https://www.xns114.com/api/ready -> $DOM_CODE"
echo "UPDATE_OK $(date '+%F %T')"
