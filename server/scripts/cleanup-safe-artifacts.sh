#!/usr/bin/env bash
# 工厂管理系统：安全清理服务器历史临时产物。
# 仅清理明确归属系统的旧文件，保留 15 天（14 天 + 1 天安全冗余），且不触碰线上数据。
set -u

RETENTION_DAYS="${FACTORY_ARTIFACT_RETENTION_DAYS:-15}"
case "$RETENTION_DAYS" in
  ''|*[!0-9]*) RETENTION_DAYS=15 ;;
esac
if [ "$RETENTION_DAYS" -lt 14 ]; then RETENTION_DAYS=14; fi
RETENTION_MINUTES=$((RETENTION_DAYS * 1440))

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }

DEPLOY_BUSY=0
if pgrep -f '[s]erver-update\.sh' >/dev/null 2>&1 || pgrep -f '[b]ackup-runtime\.js' >/dev/null 2>&1; then
  DEPLOY_BUSY=1
  log "SKIP destructive cleanup: deployment/backup process is running"
fi

if [ "$DEPLOY_BUSY" -eq 0 ]; then
  # 只清理本项目明确创建的临时备份目录，避免动到其它程序的 /tmp 文件。
  for prefix in factory-deploy-backup- factory-client-backup- factory-final-backup- factory-rollback.; do
    while IFS= read -r -d '' old_dir; do
      [ -d "$old_dir" ] || continue
      if rm -rf -- "$old_dir"; then log "REMOVED temp backup: $old_dir"; fi
    done < <(find /tmp -mindepth 1 -maxdepth 1 -type d -name "${prefix}*" -mmin +"$RETENTION_MINUTES" -print0 2>/dev/null)
  done
  while IFS= read -r -d '' old_archive; do
    if rm -f -- "$old_archive"; then log "REMOVED temp archive: $old_archive"; fi
  done < <(find /tmp -mindepth 1 -maxdepth 1 -type f \
    \( -name '*-backup.tar.gz' -o -name 'codex-*.tar.gz' \) \
    -mmin +"$RETENTION_MINUTES" -print0 2>/dev/null)

  # 宝塔每日面板备份：始终保留最新一份；只有超过保留期才删除其余文件。
  PANEL_BACKUP_DIR=/www/backup/panel
  if [ -d "$PANEL_BACKUP_DIR" ]; then
    NEWEST_PANEL=$(find "$PANEL_BACKUP_DIR" -mindepth 1 -maxdepth 1 -type f -name '*.zip' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -n1 | cut -d' ' -f2-)
    while IFS= read -r -d '' old_zip; do
      [ "$old_zip" = "$NEWEST_PANEL" ] && continue
      if rm -f -- "$old_zip"; then log "REMOVED old panel backup: $old_zip"; fi
    done < <(find "$PANEL_BACKUP_DIR" -mindepth 1 -maxdepth 1 -type f -name '*.zip' -mmin +"$RETENTION_MINUTES" -print0 2>/dev/null)
  fi

  # 已废弃目录：必须超过保留期、当前没有部署进程，且确认无 Nginx 引用后才删除。
  OBSOLETE_DIRS=(
    /root/factory-deploy-new
    /root/factory-deploy
    /var/www/factory-management/client/build-prev
  )
  for old_dir in "${OBSOLETE_DIRS[@]}"; do
    [ -d "$old_dir" ] || continue
    if [ "$old_dir" = "/var/www/factory-management/client/build-prev" ] \
      && grep -Rqs 'build-prev' /www/server/panel/vhost/nginx /etc/nginx /www/server/nginx/conf /root/factory-deploy/server-update.sh 2>/dev/null; then
      continue
    fi
    if find "$old_dir" -maxdepth 0 -mmin +"$RETENTION_MINUTES" -print -quit 2>/dev/null | grep -q .; then
      if rm -rf -- "$old_dir"; then log "REMOVED obsolete directory: $old_dir"; fi
    fi
  done
fi

# apt 缓存中的旧 deb 包不会影响已安装程序，仅清理超过保留期的归档。
if [ -d /var/cache/apt/archives ] && [ "$DEPLOY_BUSY" -eq 0 ]; then
  while IFS= read -r -d '' old_deb; do
    if rm -f -- "$old_deb"; then log "REMOVED old apt archive: $old_deb"; fi
  done < <(find /var/cache/apt/archives -mindepth 1 -maxdepth 1 -type f \( -name '*.deb' -o -name '*.udeb' \) -mmin +"$RETENTION_MINUTES" -print0 2>/dev/null)
fi
