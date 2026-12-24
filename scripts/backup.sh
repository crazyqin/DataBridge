#!/bin/sh
# Backs up DataBridge's data: stops the container, archives the volume (or directory) mounted at its data directory,
# starts the container again and checks the archive. Works for Docker Compose, Portainer and plain docker run, as it
# reads the mount from the container itself instead of guessing the volume name.
#
#   scripts/backup.sh [container] [output directory]
#
# Without a container it takes the Compose service "databridge" in the current directory, else the only container
# running a databridge image. Set DOCKER="sudo docker" if docker needs sudo. Exits non-zero on any failure; the
# container is started again in every case if it was running before.
set -eu

DOCKER=${DOCKER:-docker}
container=${1:-}
out=${2:-.}

fail() { echo "备份失败：$*" >&2; exit 1; }

if [ -z "$container" ]; then
  container=$($DOCKER compose ps -q databridge 2>/dev/null || true)
  [ -n "$container" ] || container=$(docker-compose ps -q databridge 2>/dev/null || true)
  if [ -z "$container" ]; then
    candidates=$($DOCKER ps -a --format '{{.Names}} {{.Image}}' | awk '$2 ~ /(^|\/)databridge(:|$)/ { print $1 }')
    [ "$(printf '%s\n' "$candidates" | grep -c .)" = 1 ] \
      || fail "找不到唯一的 DataBridge 容器，请指定容器名，如：scripts/backup.sh databridge。现有容器：$(printf '%s ' $candidates)"
    container=$candidates
  fi
fi
$DOCKER inspect "$container" >/dev/null 2>&1 || fail "容器 $container 不存在"

name=$($DOCKER inspect -f '{{.Name}}' "$container" | sed 's|^/||')
image=$($DOCKER inspect -f '{{.Image}}' "$container")
running=$($DOCKER inspect -f '{{.State.Running}}' "$container")
envs=$($DOCKER inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$container")
data_dir=$(printf '%s\n' "$envs" | sed -n 's/^DATA_DIR=//p' | tail -n 1)
data_dir=${data_dir:-/data}
# The volume (by name, also an anonymous one) or host directory mounted at the data directory.
mount=$($DOCKER inspect -f "{{range .Mounts}}{{if eq .Destination \"$data_dir\"}}{{.Type}} {{if eq .Type \"volume\"}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}" "$container")
[ -n "$mount" ] || fail "容器 $name 的 $data_dir 没有挂载数据卷，数据只在容器内，无法可靠备份"
source=${mount#* }
# A key given as APP_SECRET_KEY is not in the volume; it has to be kept with the deployment settings instead.
needs_key=true
printf '%s\n' "$envs" | grep -q '^APP_SECRET_KEY=.' && needs_key=false

mkdir -p "$out"
out=$(cd "$out" && pwd)
archive="databridge-backup-$name-$(date +%Y%m%d-%H%M%S).tgz"

stopped=false
restart() {
  if [ "$stopped" = true ]; then
    stopped=false
    if $DOCKER start "$container" >/dev/null; then echo "容器 $name 已重新启动"
    else echo "!! 容器 $name 未能重新启动，请立即手动执行：$DOCKER start $name" >&2; fi
  fi
}
cleanup() {
  status=$?
  trap '' HUP INT TERM # nothing may interrupt starting the container again
  restart
  [ "$status" = 0 ] || rm -f "$out/$archive"
  exit "$status"
}
trap cleanup EXIT
# HUP: the terminal or SSH session is gone. Without it here, sh would end without the EXIT trap.
trap 'exit 1' HUP INT TERM

echo "容器：$name；数据：$source → $data_dir"
if [ "$running" = true ]; then
  echo "停止容器（最长等待 30 秒），使数据库文件处于一致状态…"
  stopped=true
  $DOCKER stop -t 30 "$container" >/dev/null || fail "无法停止容器 $name"
fi
# The archive is written with the DataBridge image itself (no other image to pull), as root to read every file,
# then handed to the user running this script.
$DOCKER run --rm --user 0 --entrypoint sh -v "$source:/data:ro" -v "$out:/backup" "$image" -c \
  "tar czf /backup/$archive -C /data . && chown $(id -u):$(id -g) /backup/$archive" \
  || fail "打包 $source 失败"
restart

# The archive must read back completely and hold the database and, unless it is given as APP_SECRET_KEY, the key.
listing=$($DOCKER run --rm --entrypoint tar -v "$out:/backup:ro" "$image" tzvf "/backup/$archive") || fail "归档无法完整读取"
size() { printf '%s\n' "$listing" | awk -v f="./$1" '$NF == f { print $3 }'; }
db_size=$(size databridge.db)
[ -n "$db_size" ] && [ "$db_size" -gt 0 ] || fail "归档中没有 databridge.db（$source 是否为正确的数据卷？）"
if [ "$needs_key" = true ]; then
  [ -n "$(size secret.key)" ] || fail "归档中没有 secret.key，缺少它将无法解密数据源密码和连接配置"
fi

echo "备份完成：$out/$archive"
echo "  databridge.db $db_size 字节$([ "$needs_key" = true ] && echo '，含 secret.key' || echo '；密钥由 APP_SECRET_KEY 提供，请另行保管')"
echo "  恢复时解压到同一个数据卷：$source"
