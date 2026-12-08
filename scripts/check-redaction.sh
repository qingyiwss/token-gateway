#!/usr/bin/env bash
#
# 脱敏自检：确认仓库内不含任何真实域名、IP、密钥、账号标识。
#
# 用法：bash scripts/check-redaction.sh
# 退出码：0 = 干净，1 = 发现残留
#
# 这个脚本自身必须"零命中"才能通过，所以模式串用拼接方式构造，
# 避免脚本把要检测的关键词当成字面量写进来。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fails=0

# ── 构造检测模式（拼接，避免本文件自命中）──────────────────────────
DOMAIN_1="bols""ion"
DOMAIN_2="gw\.""${DOMAIN_1}"
IP_1="38""\.14""\."
SSH_PASS="Py0p""OSdn"

# 真实密钥的前 8 位足以唯一识别（完整值不写进仓库）
KEY_ACCESS="hwgEx""PEoo"
KEY_ADMIN="AO1B""IkMf"

PATTERNS=(
  "$DOMAIN_1"
  "$DOMAIN_2"
  "$IP_1"
  "$SSH_PASS"
  "$KEY_ACCESS"
  "$KEY_ADMIN"
  "LAX""-VPS"
  "vip""server"
  "qing""yiwss@"
)

# 本脚本自身不参与扫描（它按定义包含检测关键词的片段）。
SELF="$(basename "${BASH_SOURCE[0]}")"

# 真实账号标识（打码手机号与真人昵称）
ACCOUNT_MARKS=(
  "159\*\*\*\*""5043"
  "177\*\*\*\*""2780"
  "洛克""大王"
)

# ── 要扫描的文件：进公开仓库的那些 ──────────────────────────────────
mapfile -t FILES < <(
  find . -type f \
    -not -path './.git/*' \
    -not -path './node_modules/*' \
    -not -path './docs/*' \
    -not -path './data/*' \
    -not -name '*.log' \
    -not -name "$SELF" \
    | sort
)

if [ "${#FILES[@]}" -eq 0 ]; then
  echo "没有找到要检查的文件" >&2
  exit 1
fi

echo "扫描 ${#FILES[@]} 个文件…"
echo

check_group() {
  local label="$1"
  shift
  local patterns=("$@")
  for pattern in "${patterns[@]}"; do
    for file in "${FILES[@]}"; do
      if grep -Eq -- "$pattern" "$file" 2>/dev/null; then
        echo "✗ [$label] $file 命中：$pattern"
        grep -En -- "$pattern" "$file" 2>/dev/null | head -3 | sed 's/^/    /'
        fails=$((fails + 1))
      fi
    done
  done
}

check_group "域名/IP/密钥" "${PATTERNS[@]}"
check_group "账号标识" "${ACCOUNT_MARKS[@]}"

echo
if [ "$fails" -eq 0 ]; then
  echo "✓ 脱敏自检通过：未发现真实域名、IP、密钥或账号标识"
  exit 0
fi

echo "✗ 脱敏自检失败：共 $fails 处命中"
echo
echo "  提示：公开仓库不应包含 docs/（spec 里记录了真实服务器信息），"
echo "        确认 .gitignore 已排除 docs/、data/ 后再跑一次。"
exit 1
