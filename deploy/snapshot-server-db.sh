#!/usr/bin/env bash
# 从 fengyu 部署服务器导出 SQLite 一致性快照（含 WAL 数据）到本地，
# 作为 migrate:turso 的迁移源（见 docs/DEPLOY_VERCEL.md 第 4 节）。
#
# 生产库位于 Docker named volume 且处于 WAL 模式：直接 scp 主库文件会
# 漏掉 WAL 里尚未 checkpoint 的数据。本脚本在服务器上用 sqlite3 backup
# API 生成一致性快照再拉回，保证迁移源完整。
#
# 用法:
#   SERVER=root@YOUR_SERVER_IP ./deploy/snapshot-server-db.sh [输出目录，默认 /tmp/fengyu-migrate]
#
# 产出:
#   <输出目录>/guestbook.sqlite  留言库快照（letters/rate_limits/subscribers）
#   <输出目录>/content.sqlite    内容库快照（content_records/photos/settings）
#
# 之后:
#   npm run migrate:turso -- --guestbook <输出目录>/guestbook.sqlite \
#     --content <输出目录>/content.sqlite --dry-run
set -euo pipefail

SERVER="${SERVER:?请设置 SERVER，例如 root@YOUR_SERVER_IP}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
OUT_DIR="${1:-/tmp/fengyu-migrate}"
SSH_OPTS=(-F /dev/null -i "$SSH_KEY" -o IdentitiesOnly=yes -o ConnectTimeout=10)

mkdir -p "$OUT_DIR"
echo "==> 在服务器上生成一致性快照..."

REMOTE_DIR="$(ssh "${SSH_OPTS[@]}" "$SERVER" \
  'docker volume inspect fengyu_guestbook-data -f "{{.Mountpoint}}" 2>/dev/null || echo /var/lib/docker/volumes/fengyu_guestbook-data/_data')"
echo "    数据目录: $REMOTE_DIR"

ssh "${SSH_OPTS[@]}" "$SERVER" REMOTE_DIR="$REMOTE_DIR" 'bash -s' <<'REMOTE'
set -euo pipefail
python3 - "$REMOTE_DIR" <<'PYEOF'
import os
import sqlite3
import sys

d = sys.argv[1]
for base in ("guestbook", "content"):
    src = os.path.join(d, base + ".sqlite")
    dst = f"/tmp/{base}-migrate-snapshot.sqlite"
    if not os.path.exists(src):
        print(f"  {base}: 源不存在，跳过")
        continue
    s = sqlite3.connect(src)
    t = sqlite3.connect(dst)
    s.backup(t)
    t.close()
    s.close()
    con = sqlite3.connect(dst)
    tabs = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")]
    total = sum(
        con.execute(f"SELECT COUNT(*) FROM [{t}]").fetchone()[0]
        for t in tabs
        if not t.startswith("sqlite_")
    )
    print(f"  {base}: {total} 行, {os.path.getsize(dst)}B")
    con.close()
PYEOF
REMOTE

for f in guestbook content; do
  echo "==> 拉取 $f 快照"
  scp "${SSH_OPTS[@]}" "$SERVER:/tmp/$f-migrate-snapshot.sqlite" "$OUT_DIR/$f.sqlite"
done

echo ""
echo "==> 完成。迁移源已就绪："
ls -la "$OUT_DIR/"
echo ""
echo "    下一步（dry-run 预览）："
echo "    npm run migrate:turso -- --guestbook $OUT_DIR/guestbook.sqlite \\
      --content $OUT_DIR/content.sqlite --dry-run"