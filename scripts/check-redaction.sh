#!/usr/bin/env bash
#
# 脱敏自检：确认仓库内不含任何真实域名、IP、密钥、账号标识、上游厂商标识。
#
# 用法：bash scripts/check-redaction.sh
# 退出码：0 = 干净，1 = 发现残留
#
# 注意：本文件按定义包含检测关键词的片段，故不扫描自身。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fails=0
SELF="$(basename "${BASH_SOURCE[0]}")"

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

# 真实账号标识（打码手机号与真人昵称）
ACCOUNT_MARKS=(
  "159\*\*\*\*""5043"
  "177\*\*\*\*""2780"
  "洛克""大王"
)

# 上游厂商标识：项目表述里不出现，用「企鹅」代替。
# src/upstream.js 除外——它含必需的上游 URL / User-Agent / 协议头常量，
# 改了就调不通。这是有意保留的例外。
VENDOR_MARKS=( "腾""讯" "Ten""cent" )

# ── 扫描范围：进公开仓库的文件 ─────────────────────────────────────
# 用 git 的「会被提交的文件」集合（已跟踪 + 未被忽略的新文件），这样 .tmp/、
# data/、*.log 等 .gitignore 里的东西不会误报，也不会漏掉新加但尚未提交的文件。
# 不在 git 仓库里时退回 find（沿用旧范围）。
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  mapfile -t FILES < <(
    git ls-files --cached --others --exclude-standard \
      | grep -v '^docs/specs/' \
      | sed 's|^|./|' \
      | grep -v "^\./$SELF\$" \
      | sort
  )
else
mapfile -t FILES < <(
  find . -type f \
    -not -path './.git/*' \
    -not -path './node_modules/*' \
    -not -path './docs/specs/*' \
    -not -path './data/*' \
    -not -name '*.log' \
    -not -name "$SELF" \
    | sort
)
fi

# 厂商字眼检查的范围（排除协议常量所在文件）
mapfile -t VENDOR_FILES < <(
  printf '%s\n' "${FILES[@]}" | grep -v '^\./src/upstream\.js$' || true
)

if [ "${#FILES[@]}" -eq 0 ]; then
  echo "没有找到要检查的文件" >&2
  exit 1
fi

echo "扫描 ${#FILES[@]} 个文件…"
echo

check_group() {
  local label="$1"
  local files_var="$2"
  shift 2
  local patterns=("$@")
  local files=()
  if [ "$files_var" = "VENDOR" ]; then
    files=("${VENDOR_FILES[@]}")
  else
    files=("${FILES[@]}")
  fi

  for pattern in "${patterns[@]}"; do
    for file in "${files[@]}"; do
      [ -f "$file" ] || continue
      if grep -Eq -- "$pattern" "$file" 2>/dev/null; then
        echo "✗ [$label] $file 命中：$pattern"
        grep -En -- "$pattern" "$file" 2>/dev/null | head -3 | sed 's/^/    /'
        fails=$((fails + 1))
      fi
    done
  done
}

check_group "域名/IP/密钥" ALL "${PATTERNS[@]}"
check_group "账号标识" ALL "${ACCOUNT_MARKS[@]}"
check_group "上游厂商标识" VENDOR "${VENDOR_MARKS[@]}"

echo
if [ "$fails" -eq 0 ]; then
  echo "✓ 脱敏自检通过：无真实域名、IP、密钥、账号标识或厂商标识"
  echo "  （src/upstream.js 已排除：其中是必需的上游协议常量）"
  exit 0
fi

echo "✗ 脱敏自检失败：共 $fails 处命中"
echo
echo "  提示：公开仓库不应包含 docs/specs/（含真实服务器信息）。"
exit 1
