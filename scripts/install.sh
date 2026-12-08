#!/usr/bin/env bash
#
# CodeBuddy Gateway — 安装到 Linux 服务器（systemd 环境）
#
# 用法：
#   bash install.sh [代码目录] [数据目录]
#
# 默认：代码 /opt/codebuddy-gateway，数据 /data/codebuddy-gateway
#
# 这个脚本只处理「有 systemd 的 Linux」这一种情况。其它情况：
#   - 没有 systemd（Alpine、容器内、WSL1）→ 用 Dockerfile，或用 scripts/run.sh
#   - macOS / Windows → 直接用 node src/index.js，或用 Docker
#
# 幂等：重复跑只更新 unit 与重启服务，不动已有账号池与配置。
set -uo pipefail

APP_DIR="${1:-/opt/codebuddy-gateway}"
DATA_DIR="${2:-/data/codebuddy-gateway}"
SERVICE_NAME="codebuddy-gateway"

die() { echo "错误：$*" >&2; exit 1; }
warn() { echo "⚠️  $*" >&2; }

# ── 前置检查 ──────────────────────────────────────────────────────

command -v node >/dev/null 2>&1 || die "找不到 node。请先安装 Node.js 20+，或改用 Docker 部署（见 docker-compose.yml）。"

NODE_BIN="$(command -v node)"
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$NODE_MAJOR" -ge 20 ] || die "Node 版本过低（$("$NODE_BIN" -v)），需要 20+。"

if ! command -v systemctl >/dev/null 2>&1; then
  warn "本机没有 systemd。这个脚本无法托管服务。"
  echo
  echo "可选方案："
  echo "  1) Docker（推荐，跨平台）:  docker compose up -d"
  echo "  2) 直接前台跑:              CBG_DATA_DIR=$DATA_DIR node $APP_DIR/src/index.js"
  echo "  3) 自己写 init 脚本（OpenRC / s6 / supervisord 等）"
  echo
  echo "程序本身与 init 系统无关，只要用环境变量指好 CBG_DATA_DIR 即可。"
  exit 1
fi

[ "$(id -u)" -eq 0 ] || die "需要 root 运行（要写 /etc/systemd/system）。"

# ── 目录 ──────────────────────────────────────────────────────────

echo "==> 代码目录 $APP_DIR"
echo "==> 数据目录 $DATA_DIR"
mkdir -p "$APP_DIR" "$DATA_DIR"
chmod 700 "$DATA_DIR"

# 数据盘检查：不在独立盘上只警告，不阻断（测试机也能装）
DATA_FS="$(df -P "$DATA_DIR" 2>/dev/null | awk 'NR==2 {print $1}')"
ROOT_FS="$(df -P / 2>/dev/null | awk 'NR==2 {print $1}')"
if [ -n "$DATA_FS" ] && [ "$DATA_FS" = "$ROOT_FS" ]; then
  warn "$DATA_DIR 与 / 在同一块盘（$DATA_FS）。"
  echo "    账号池与日志会持续增长，建议改到独立数据盘（如 /data）。" >&2
fi

# 旧版把数据放在代码目录下、且新目录还空 → 自动迁移
LEGACY_DATA="$APP_DIR/data"
if [ -f "$LEGACY_DATA/accounts.json" ] && [ ! -f "$DATA_DIR/accounts.json" ]; then
  echo "==> 检测到旧数据在 $LEGACY_DATA，迁移到 $DATA_DIR"
  cp -a "$LEGACY_DATA/." "$DATA_DIR/"
  chmod 700 "$DATA_DIR"
fi

# ── systemd unit ─────────────────────────────────────────────────

echo "==> 写入 systemd unit"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<UNIT
[Unit]
Description=CodeBuddy Gateway (OpenAI-compatible reverse proxy)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=${NODE_BIN} ${APP_DIR}/src/index.js
Restart=always
RestartSec=3

# 只监听回环；对外由 Caddy / nginx 反代
Environment=NODE_ENV=production
Environment=CBG_HOST=127.0.0.1
Environment=CBG_PORT=8327
Environment=CBG_DATA_DIR=${DATA_DIR}
Environment=CBG_LOG_FILE=${DATA_DIR}/gateway.log

NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

echo "==> 启用并重启"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1
systemctl restart "$SERVICE_NAME"

# ── 等待就绪 ──────────────────────────────────────────────────────

PORT="$(grep -oP 'CBG_PORT=\K[0-9]+' "/etc/systemd/system/${SERVICE_NAME}.service" 2>/dev/null || echo 8327)"
for _ in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "==> 服务已就绪（数据目录 $DATA_DIR）"
    curl -sS "http://127.0.0.1:${PORT}/health"; echo
    echo
    echo "==> 密钥（首次部署时生成，妥善保存）："
    grep -E '"(accessKey|adminKey)"' "$DATA_DIR/config.json" 2>/dev/null || true
    echo
    echo "下一步：配 HTTPS 反代 → 见 docs/DEPLOY.md"
    exit 0
  fi
  sleep 1
done

echo "服务未在 15 秒内就绪，最近日志：" >&2
journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 2>/dev/null || true
exit 1
