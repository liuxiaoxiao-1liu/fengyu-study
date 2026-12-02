#!/usr/bin/env bash
# 一条命令完成风屿书房 → Vercel 的剩余步骤。
#
# 前置（你只需做一次）：
#   1. Turso 注册并登录（免费）：turso auth login
#   2. Vercel 登录（任选其一）：
#        vercel login                             # 交互式
#        echo 'TOKEN' > ~/.vercel-token && chmod 600 ~/.vercel-token
#
# 用法：
#   ./deploy/finish-vercel.sh              # 全自动：建库 → 迁移 → 配 env → 部署
#   ./deploy/finish-vercel.sh --skip-migrate   # 跳过数据迁移（空库起步）
#   ./deploy/finish-vercel.sh --dry-run        # 只打印将要执行的动作
#
# 说明：
#   - 幂等。Turso 库已存在时不会重建；env 用 upsert，重复执行只覆盖同值。
#   - 脚本只读本地 .env 里的管理员凭据（ADMIN_USER / ADMIN_PASSWORD_HASH /
#     ADMIN_SESSION_SECRET），不打印其值。
#   - 真实数据默认从部署服务器导出（deploy/snapshot-server-db.sh）。
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PROJECT_NAME="${PROJECT_NAME:-fengyu-study}"
DB_NAME="${DB_NAME:-fengyu-study}"
SKIP_MIGRATE=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --skip-migrate) SKIP_MIGRATE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "未知参数: $arg"; exit 1 ;;
  esac
done

export PATH="$HOME/.npm-global/bin:$HOME/.turso:$PATH"
# 国内网络：Vercel CLI 的 native 包走镜像；API 需代理
export __VERCEL_NATIVE_DOWNLOAD_REGISTRY="${__VERCEL_NATIVE_DOWNLOAD_REGISTRY:-https://registry.npmmirror.com}"
PROXY="${PROXY:-http://127.0.0.1:7890}"
run() {
  if [ "$DRY_RUN" = "1" ]; then echo "  [dry-run] $*"; else "$@"; fi
}
step() { echo ""; echo "==> $*"; }

# ---------------------------------------------------------------- 0. 自检
step "0/6 检查登录态"
# 注意：turso auth whoami 在未登录时仍返回 exit 0，只能靠输出内容判断。
TURSO_WHO="$(turso auth whoami 2>&1 | head -1 || true)"
case "$TURSO_WHO" in
  *"not logged in"*|"")
    echo "✗ Turso 未登录。请先运行： turso auth login"
    exit 1
    ;;
esac
echo "  ✓ Turso: $TURSO_WHO"

VERCEL_TOKEN_ARG=""
if [ -f "$HOME/.vercel-token" ] && [ -s "$HOME/.vercel-token" ]; then
  VERCEL_TOKEN_ARG="--token=$(cat "$HOME/.vercel-token")"
fi
if [ -z "$VERCEL_TOKEN_ARG" ]; then
  if ! vercel whoami >/dev/null 2>&1; then
    echo "✗ Vercel 未登录。请运行 vercel login，或把 token 写入 ~/.vercel-token（chmod 600）"
    exit 1
  fi
fi
echo "  ✓ Vercel 已登录"

# ------------------------------------------------------- 1. Turso 建库取凭证
step "1/6 Turso 数据库：$DB_NAME"
if turso db show "$DB_NAME" >/dev/null 2>&1; then
  echo "  已存在，复用"
else
  run turso db create "$DB_NAME"
fi
TURSO_URL="$(turso db show "$DB_NAME" --url | tail -1)"
echo "  URL: $TURSO_URL"
if [ "$DRY_RUN" = "1" ]; then
  echo "  [dry-run] turso db tokens create $DB_NAME"
  TURSO_TOKEN="<dry-run>"
else
  TURSO_TOKEN="$(turso db tokens create "$DB_NAME" | tail -1)"
  echo "  Token: 已获取（${#TURSO_TOKEN} 字符，不打印）"
fi

# ---------------------------------------------------------- 2. 导出真实数据
SNAP_DIR="${SNAP_DIR:-/tmp/fengyu-migrate}"
if [ "$SKIP_MIGRATE" = "0" ]; then
  step "2/6 导出服务器真实数据 → $SNAP_DIR"
  if [ -n "${SERVER:-}" ]; then
    run ./deploy/snapshot-server-db.sh "$SNAP_DIR"
  elif [ -f "$SNAP_DIR/content.sqlite" ]; then
    echo "  已有快照，复用 $SNAP_DIR"
  else
    echo "  ⚠ 未设置 SERVER，且 $SNAP_DIR 无快照，跳过迁移"
    SKIP_MIGRATE=1
  fi
else
  step "2/6 跳过数据导出"
fi

# ------------------------------------------------------------ 3. 迁移数据
if [ "$SKIP_MIGRATE" = "0" ]; then
  step "3/6 迁移数据到 Turso"
  run env TURSO_DATABASE_URL="$TURSO_URL" TURSO_AUTH_TOKEN="$TURSO_TOKEN" \
    node scripts/migrate-turso.mjs \
    --guestbook "$SNAP_DIR/guestbook.sqlite" \
    --content "$SNAP_DIR/content.sqlite" \
    --turso-url "$TURSO_URL" --turso-token "$TURSO_TOKEN" --no-blob
else
  step "3/6 跳过迁移（空库起步，首次访问会自动建表 + 播种）"
fi

# ------------------------------------------------------------ 4. Vercel 项目
step "4/6 关联 / 创建 Vercel 项目：$PROJECT_NAME"
if [ ! -f .vercel/project.json ]; then
  run vercel link --yes --project "$PROJECT_NAME" $VERCEL_TOKEN_ARG
else
  echo "  已关联（.vercel/project.json 存在）"
fi

# --------------------------------------------------------- 5. 环境变量
step "5/6 配置生产环境变量"
# 只读 .env 中白名单里的键，不打印值
ENV_FILE=".env"
get_env() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true; }
ADMIN_USER_V="$(get_env ADMIN_USER)"
ADMIN_HASH_V="$(get_env ADMIN_PASSWORD_HASH)"
ADMIN_SESSION_V="$(get_env ADMIN_SESSION_SECRET)"

add_env() {
  local key="$1" value="$2"
  if [ -z "${value:-}" ]; then echo "  ⚠ 跳过 $key（无值）"; return; fi
  if [ "$DRY_RUN" = "1" ]; then echo "  [dry-run] vercel env add $key production"; return; fi
  printf '%s' "$value" | vercel env add "$key" production --force $VERCEL_TOKEN_ARG >/dev/null 2>&1 \
    && echo "  ✓ $key" || echo "  ! $key 写入失败（可能已存在，用 --force 重试）"
}

add_env TURSO_DATABASE_URL "$TURSO_URL"
add_env TURSO_AUTH_TOKEN "$TURSO_TOKEN"
add_env ADMIN_USER "$ADMIN_USER_V"
add_env ADMIN_PASSWORD_HASH "$ADMIN_HASH_V"
add_env ADMIN_SESSION_SECRET "$ADMIN_SESSION_V"
echo "  ⚠ BLOB_READ_WRITE_TOKEN 需在 Vercel 控制台创建 Blob 存储后自动注入"
echo "    （Storage → Create → Blob），否则图片上传返回 503"

# ------------------------------------------------------------ 6. 部署
step "6/6 生产部署"
export HTTPS_PROXY="$PROXY" HTTP_PROXY="$PROXY"
run vercel deploy --prod --yes $VERCEL_TOKEN_ARG

echo ""
echo "==> 完成。验证清单："
echo "    curl -s <你的域名>/api/guestbook          # 期望 {\"ok\":true,...}"
echo "    curl -s <你的域名>/admin/ | head -3        # 期望 HTML"
echo "    后台登录 → 发一条内容 → 刷新仍在（证明已持久化）"
