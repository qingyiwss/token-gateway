#!/usr/bin/env bash
#
# 不依赖任何 init 系统的启动脚本。
#
# 适用于：macOS、任意 Linux、WSL、CI、临时调试。
# 需要长期托管请用 systemd（scripts/install.sh）或 Docker（docker-compose.yml）。
#
# 用法：
#   bash scripts/run.sh                 # 用默认数据目录 ./data
#   CBG_DATA_DIR=/var/lib/cbg bash scripts/run.sh
#   CBG_PORT=9000 bash scripts/run.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v node >/dev/null 2>&1 || {
  echo "错误：找不到 node。请安装 Node.js 20+。" >&2
  exit 1
}

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "错误：Node 需要 20+，当前 $(node -v)。" >&2
  exit 1
fi

: "${CBG_DATA_DIR:=./data}"
: "${CBG_HOST:=127.0.0.1}"
: "${CBG_PORT:=8327}"
export CBG_DATA_DIR CBG_HOST CBG_PORT

mkdir -p "$CBG_DATA_DIR"

echo "启动 CodeBuddy Gateway"
echo "  数据目录: $CBG_DATA_DIR"
echo "  监听:     http://$CBG_HOST:$CBG_PORT"
echo "  管理台:   http://$CBG_HOST:$CBG_PORT/admin"
echo
echo "首次启动会在 config.json 生成两把密钥，按 Ctrl-C 停止后查看："
echo "  cat $CBG_DATA_DIR/config.json"
echo

exec node src/index.js
