# 部署到 Vercel（云模式）

风屿书房（Astro 7 + Node API + SQLite）可以部署到 Vercel Functions：
Vercel 的函数实例没有共享可写文件系统，因此本地 SQLite / 文件上传 / 酷狗会话
都不能持久化——云端模式把它们全部换成托管服务，**Docker 自托管路径保持完整可用**。

| 数据                                                | 自托管（Docker/dev）          | Vercel 云端                   |
| --------------------------------------------------- | ----------------------------- | ----------------------------- |
| 留言/订阅/限流（letters, rate_limits, subscribers） | `.data/guestbook.sqlite`      | Turso 远程库（表同构）        |
| 内容/照片/设置（content_records, photos, settings） | `.data/content.sqlite`        | 同一个 Turso 远程库           |
| 图片上传                                            | `.data/uploads/`              | Vercel Blob（公开可读）       |
| 酷狗会话/设置                                       | `.data/kugou-session.json` 等 | Turso 的 `kv` 表（key/value） |
| 管理员凭据                                          | `.env`                        | Vercel 环境变量               |

> 关键点：**云端是单一数据库**。`SUPABASE_DB_URL`（或 `TURSO_DATABASE_URL`）一个地址承载全部业务表，
> guestbook/content/kv 三处读写共用它。

## 1. 前置条件

- GitHub 仓库（本说明以 `fengyu-study` 为例），已推到 GitHub
- [Vercel](https://vercel.com) 账号，GitHub 授权后导入仓库
- [Supabase](https://supabase.com) 账号，建一个项目，记下 pooler 连接串（方案 A，推荐）；
  或 [Turso](https://turso.tech) 账号 + 一个库的 URL/token（方案 B）
- 站点图片原文件（迁移时上传）所在目录，例如 Docker named volume 里 `/data/uploads`

## 2. 创建云端数据库（Supabase / 任意 Postgres）

数据层支持两种云端库，**Postgres 优先**（配了 `SUPABASE_DB_URL` 就不会走 Turso）：

### 方案 A：Supabase（推荐）

1. 打开 [supabase.com](https://supabase.com) → New project（免费档够用）。
2. 建好后进 **Project Settings → Database → Connection string → URI**，复制形如
   `postgresql://postgres.[ref]:[password]@aws-0-[region].pooler.supabase.com:6543/postgres`
   的连接串。
   - **必须用 6543 的 pooler 端口**（`...pooler.supabase.com:6543`）。Vercel
     Functions 会频繁冷启动，直连 5432 很容易打满连接数。
   - 密码忘了就在同一页 Reset database password。
3. 把这个连接串作为 `SUPABASE_DB_URL` 写进 Vercel 环境变量即可。
   建表、索引、约束都会在首次请求时自动完成，**不需要事先跑任何 SQL**。

> 项目对 SQL 方言做了适配层（`src/lib/pg-backend.ts`）：上层的
> `?` 占位符、`INSERT OR REPLACE`、`COLLATE NOCASE` 会被自动翻译成
> Postgres 等价写法，因此**上层代码无需改动**，本地 SQLite 与云端 PG 共用同一套 SQL。

### 方案 B：Turso（libsql，可选）

```bash
turso db create fengyu-study
turso db show fengyu-study --url      # libsql://xxx.turso.io
turso db tokens create fengyu-study   # token
```

配 `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` 即可。与 Supabase 二选一，
**两者都配时 Postgres 生效**。

## 3. Vercel 导入

### 纯网页操作（不装 CLI 也能上线）

1. Vercel → **Add New → Project → Import** 你的 GitHub 仓库（分支 `main`）。
   若列表里没有该仓库，先去 [github.com/apps/vercel](https://github.com/apps/vercel)
   给仓库授权（这也是后续「push 自动部署」的前提）。
2. Framework Preset 自动识别为 **Astro**（`vercel.json` 已声明）。
   Build / Install Command 已由 `vercel.json` 固定，**不要手动改**。
3. 展开 **Environment Variables**，按下表填 4 条（Key 区分大小写）：

   | Key                    | Value                                                    |
   | ---------------------- | -------------------------------------------------------- |
   | `SUPABASE_DB_URL`      | Supabase 的 **6543 pooler** 连接串（含真实密码）         |
   | `ADMIN_USER`           | 后台登录用户名                                           |
   | `ADMIN_PASSWORD_HASH`  | `npm run setup` 生成的 scrypt 哈希（**不要填明文密码**） |
   | `ADMIN_SESSION_SECRET` | `npm run setup` 生成的 64 位随机串                       |

4. 点 **Deploy**。首次构建约 1–2 分钟。
5. 部署完成后到 **Storage → Create → Blob** 建一个 Blob 存储并连接到该项目，
   `BLOB_READ_WRITE_TOKEN` 会自动注入（**重启一次 Deployment 生效**）。
   不建也能用，只是图片上传返回 `503 blob_not_configured`。
6. 回 **Settings → Environment Variables** 补 `PUBLIC_SITE_URL` 为最终域名。

> 这 4 条值的本地来源：
>
> - `SUPABASE_DB_URL` → Supabase 面板 Connection string
> - 另 3 条 → 仓库根 `.env`（由 `npm run setup` 生成，已在 `.gitignore` 内）

### 一键完成剩余步骤

仓库里有一个把下面 1→5 步全串起来的脚本，登录后执行即可：

```bash
./deploy/finish-vercel.sh              # 建库 → 导数据 → 迁移 → 配 env → 部署
./deploy/finish-vercel.sh --dry-run    # 先看会做什么，不动任何资源
./deploy/finish-vercel.sh --skip-migrate   # 空库起步，跳过数据迁移
```

它只依赖两个登录态：`turso auth login` 与（`vercel login` 或 `~/.vercel-token`）。
脚本幂等：库已存在则复用、env 重复写入只覆盖同值。管理员凭据从本地 `.env`
读取（`ADMIN_USER` / `ADMIN_PASSWORD_HASH` / `ADMIN_SESSION_SECRET`），不打印值。

> `BLOB_READ_WRITE_TOKEN` 不在脚本里：需在 Vercel 控制台 Storage → Create → Blob
> 建一个 Blob 存储，Vercel 会自动注入该变量。**不建也能跑**，只是图片上传返回
> `503 blob_not_configured`（不会崩，见第 6 节）。

### 可选：用 Vercel MCP 代跑（零 token，Agent 首选）

若 Agent 运行环境接了 **Vercel MCP 服务器**且已授权你的账号，创建项目 / 写环境变量 / 建 Blob 存储 / 查看部署与日志都能直接调用，**不需要 Access Token**：

```text
create_project        → 建 fengyu-study（framework: astro,
                        buildCommand: npm run vercel:build）
create_project_env    → 逐条写 env（type: encrypted / target: production）
create_storage_stores_blob → 建 Blob 并自动注入 BLOB_READ_WRITE_TOKEN
list_projects / list_deployments / get_runtime_logs / get_runtime_errors
                      → 验证与排障
```

> MCP 只有「读」类工具是默认放开的；`create_project`、`create_project_env`
> 这类写操作会弹出**审批确认**，需要你点允许。凭据本身不会经过聊天内容。

### 可选：用 Vercel CLI 代跑（配合 Agent）

若环境里没有浏览器操作 Vercel 控制台，可用 CLI 完成导入后的全部步骤，全程只依赖一个 Access Token：

```bash
# 1. 安装 CLI（国内网络：native 二进制走 npm 镜像）
npm install -g vercel@68.1.0
export __VERCEL_NATIVE_DOWNLOAD_REGISTRY=https://registry.npmmirror.com

# 2. 保存 token（只显示一次，或在 Settings → Tokens 新建）
echo 'YOUR_TOKEN' > ~/.vercel-token
chmod 600 ~/.vercel-token

# 3. 验证并 link 项目
export VERCEL_TOKEN=$(cat ~/.vercel-token)
vercel whoami                            # 应显示你的账号
vercel link --yes --project fengyu-study # 关联仓库

# 4. 配置环境变量（-p production；本地一个值一个命令）
echo -n "$SUPABASE_DB_URL"    | vercel env add SUPABASE_DB_URL production
echo -n "$ADMIN_USER"         | vercel env add ADMIN_USER production
# … 其余见下方清单（ADMIN_PASSWORD_HASH / ADMIN_SESSION_SECRET / PUBLIC_SITE_URL …）

# 5. 部署并守护
vercel deploy --prod --yes
```

> CLI 方式同样要先创建云端库（第 2 节）拿到 `SUPABASE_DB_URL`（或 `TURSO_DATABASE_URL`），以及从本地 `.env` 抄管理员凭据（下方）。

#### 国内网络两个必踩的坑

1. **`api.vercel.com` 直连超时** —— CLI 上传产物会报 `Error: fetch failed`。
   必须走代理：
   ```bash
   export HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890
   ```
2. **`vercel build` 在非 Vercel 环境报 `[BUILD_FAILED] Request failed`** ——
   这是 CLI 想调远端 API 失败，**不是项目构建错误**。改用本地构建 + 预构建上传：
   ```bash
   npm run vercel:build        # astro build + runtime patch（CI 里跑的就是这条）
   vercel deploy --prebuilt --prod --yes
   ```
   想先裸验证链路（不占项目、不配 env）可用匿名临时部署：
   ```bash
   vercel deploy --prebuilt --temporary --yes   # 30 分钟后过期，可 claim
   ```
   此模式预期表现：静态页（如 `/admin/`）返回 200，所有读库路由返回 500
   ——因为临时部署没有 `TURSO_DATABASE_URL`，属正常现象。

### 环境变量清单

| 变量                                      | 必填      | 说明                                                                                        |
| ----------------------------------------- | --------- | ------------------------------------------------------------------------------------------- |
| `SUPABASE_DB_URL`                         | ✅ 二选一 | **Supabase/Postgres 连接串（推荐）**。存在即触发云模式，且优先于 Turso                      |
| `DATABASE_URL`                            | 备选      | 通用 PG 连接串别名，`SUPABASE_DB_URL` 未设置时生效                                          |
| `TURSO_DATABASE_URL`                      | ✅        | Turso 库 URL（`libsql://xxx.turso.io`）——**存在即触发云模式**                               |
| `TURSO_AUTH_TOKEN`                        | 看库      | Turso token；本地（无鉴权）Turso 可不填，远程库必填                                         |
| `BLOB_READ_WRITE_TOKEN`                   | 上传用    | Vercel Blob store 的读写 token。在 **Storage → Blob → 创建 store** 后系统自动注入，无需手填 |
| `PUBLIC_SITE_URL`                         | 推荐      | 站点对外地址，例如 `https://fengyu.vercel.app`，用于 sitemap/RSS 绝对链接                   |
| `ADMIN_USER`                              | ✅        | 管理员用户名                                                                                |
| `ADMIN_PASSWORD_HASH`                     | ✅        | scrypt 哈希（本地 `npm run setup` 生成后抄过来；不含明文密码）                              |
| `ADMIN_SESSION_SECRET`                    | ✅        | 会话签名密钥（`npm run setup` 生成）                                                        |
| `KUGOU_TOKEN` / `KUGOU_USERID`            | 可选      | 酷狗登录态，**env 回落**：云端会话若已在 `kv` 表则优先，env 兜底                            |
| `KUGOU_VIP_TOKEN` / `KUGOU_VIP_TYPE`      | 可选      | 酷狗 VIP 态                                                                                 |
| `KUGOU_MID` / `KUGOU_GUID` / `KUGOU_DFID` | 可选      | 酷狗设备标识                                                                                |
| `KUGOU_PLAYLIST_NAME`                     | 可选      | 站内只展示这个歌单（不填则后台扫码后选择）                                                  |

> `KUGOU_VENDOR` 是 vendor 脚本路径，仅本地/自托管需要，Vercel 上**不要填**。

> **不要在 Vercel 填** `GUESTBOOK_DB` / `CONTENT_DB` / `CONTENT_UPLOADS` /
> `KUGOU_SESSION_FILE` / `KUGOU_SETTINGS_FILE` —— 这些是自托管文件路径，
> 云端一律忽略。

生成管理员凭据（在本地仓库目录）：

```bash
npm install
npm run setup          # 交互生成 .env
cat .env               # 抄 ADMIN_USER / ADMIN_PASSWORD_HASH / ADMIN_SESSION_SECRET
```

（`.env` 已被 .gitignore 排除，不会提交。）

## 4. 迁移数据（自托管 → 云端）

先做 **dry-run** 看本地库各表规模，不连云端：

```bash
# 生产数据在 Docker named volume：
#   docker volume inspect fengyu_guestbook-data 找到挂载点
#   （或从容器内看：/data/guestbook.sqlite、/data/content.sqlite、/data/uploads）
# 本仓库工作区的 .data/ 是空壳（0 字节），真实数据在部署服务器
#   /var/lib/docker/volumes/fengyu_guestbook-data/_data/ 下。
# 服务器库处于 WAL 模式，直接 scp 主库会漏掉 WAL 数据；用仓库脚本
# 在服务器上生成一致性快照再拉回（等价手写 backup API）：
SERVER=root@YOUR_SERVER_IP ./deploy/snapshot-server-db.sh /tmp/fengyu-migrate
npm run migrate:turso -- \
  --guestbook /tmp/fengyu-migrate/guestbook.sqlite \
  --content /tmp/fengyu-migrate/content.sqlite \
  --dry-run
```

正式迁移（先配好 `TURSO_DATABASE_URL` 与 `TURSO_AUTH_TOKEN` 环境变量，或用参数传入）：

```bash
TURSO_AUTH_TOKEN=xxx npm run migrate:turso -- \
  --turso-url libsql://fengyu-study.turso.io \
  --guestbook /path/to/guestbook.sqlite \
  --content /path/to/content.sqlite \
  --uploads /path/to/uploads \
  --blob-token $BLOB_READ_WRITE_TOKEN
```

迁移脚本会：

- 用统一 schema 在 Turso **幂等建表**（`CREATE TABLE IF NOT EXISTS`），
  与你本地 schema 完全同构；
- 逐表 `INSERT OR REPLACE` 分批事务（letters / rate_limits / subscribers /
  content_records / photos / settings）；
- `settings` **整表覆盖**：防止云端首连时 seed 逻辑把本地已删除的
  种子记录重新插回（seed 幂等基于 manifest 键）；
- 把 `/api/media/photos/…` 的本地图片**上传到 Vercel Blob**，
  并把 `photos.src` 重写为该 Blob 的公开 URL；
- 不带 `--blob-token`（或 `--no-blob`）时保留原 `src`——
  则这些图片在云端会 404，需另行处理或重新上传。

全部表迁移完成后，云端首次访问会因内容库已有 `settings` manifest
而**跳过 seed**（不会重复插入种子内容）。

## 5. 节点运行时（Node 26）

- 项目要求 `engines.node >= 26`，Vercel 平台 Node 26 LTS 已 GA 且为新项目默认。
- `@astrojs/vercel` 的适配器版本表目前只认到 `nodejs24.x`，写入的
  `.vc-config.json` 会是 `nodejs24.x`。
- 本项目用构建后钩子修正：`npm run vercel:build` 在 Astro 构建完成后
  扫描 `.vercel/output/functions`，把每个 `nodejs*` runtime patch 成
  `package.json engines.node` 指定的大版本（`>=22` 才 patch）。

你可以部署后在 **Deployments → 某一部署 → Function** 里确认 runtime 为 `nodejs26.x`；
本地执行 `node scripts/verify-vercel-build.mjs` 可直接断言（CI 也会跑）。

## 6. 文件上传的限制与行为

- Vercel Blob 单次服务器上传请求体上限 **4.5 MB**（平台限制，非本应用限制）；
  应用层云端也把上传上限设为 4 MB（本地/Docker 仍为 8 MB）。
- 上传走 `api/admin` 鉴权后的 `PUT`，文件名保留（`addRandomSuffix: false`），
  可在 Blob store 后台管理。
- 种子照片（`/images/photos/*.jpg`）是构建期静态资源，**不受影响**；
  只有后台上传的照片走 Blob。

## 7. 冷启动与无状态注意事项

Serverless 函数实例会随时回收，以下**进程内内存缓存/状态在冷启动后丢失**（可接受）：

- 酷狗会话读取的内存缓存（每次冷启动多一次 `kv` 表查询，数据本身在 Turso 不丢）；
- 酷狗二维码状态 `qrStates`：**扫码登录的中途状态会丢**，刷新页面重新扫码即可；
- `dfid` / 歌单 URL / 播放列表的内存缓存：冷启动后重新计算一次；
- 内存 IP 限流器（留言/订阅）：冷启动后重置，不构成安全漏洞（还有 DB 层检查）。

因此：**不要依赖内存缓存做持久化判断**。数据一律在 Turso/Blob。

## 8. 验证部署

部署完成后（`https://<project>.vercel.app`）：

```bash
# 冒烟测试（本地，需要真实 env；或直接浏览器验证）
curl -s https://<project>.vercel.app/ | grep -o '<title>[^<]*</title>'
curl -s https://<project>.vercel.app/guestbook/
curl -s -o /dev/null -w '%{http_code}\n' https://<project>.vercel.app/api/rss.xml
# 后台
open https://<project>.vercel.app/admin/
```

公开留言应能正常提交；在后台发布一条内容应持久化（刷新仍在，跨实例仍在）。

### 首次部署必踩：SSO 部署保护

新项目默认开启 **Vercel Authentication（SSO 保护）**，表现是所有路由返回
**302 跳 `https://vercel.com/sso-api?...`**，看起来像"整站坏了"，其实是拦截。

解法二选一：

- 控制台：Project → Settings → Deployment Protection → Vercel Authentication → **Disabled**
- API（CLI 没有对应参数，只能走 API）：

```bash
TOKEN=$(node -e "console.log(require(process.env.HOME+'/.local/share/com.vercel.cli/auth.json').token)")
curl -s -X PATCH \
  "https://api.vercel.com/v9/projects/<projectId>?teamId=<teamId>" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"ssoProtection":null,"passwordProtection":null}'
```

关闭后 `/`、`/essays/`、`/api/guestbook` 等应立刻变 200。

### 本项目当前部署（示例记录）

| 项       | 值                                                                         |
| -------- | -------------------------------------------------------------------------- |
| 生产地址 | `https://fengyu-study-gh9o4dlm0-liuxiaoxiaos-projects-30b0e076.vercel.app` |
| 项目     | `liuxiaoxiaos-projects-30b0e076/fengyu-study`                              |
| 数据后端 | Supabase（`SUPABASE_DB_URL`，6543 pooler）                                 |
| runtime  | nodejs26.x（构建后 patch）                                                 |
| GitHub   | 已连接 `liuxiaoxiao-1liu/fengyu-study`，`main` 为生产分支                  |

> 部署 URL 带 deployment id，会随每次部署变化；建议在
> Settings → Domains 绑一个固定域名，或直接用项目级域名别名。

## 9. 回滚与自托管

- Vercel 部署与 Docker 自托管共用同一份代码，只是数据后端不同；
  想全量回到自托管：把云库数据导回本地 SQLite 即可
  （Postgres 用 `pg_dump`，Turso 用 `turso db shell <db> .dump`）。
- 本仓库不要求删除任何自托管文件；`deploy:docker` / compose 路径原样可用。

### 自托管路径未受云端改造影响的验证依据

工厂代码里新加了 `pg` / `@libsql/client` / `@vercel/blob` 三个云依赖，但：

1. **adapter 自动回落**：不设 `SUPABASE_DB_URL` / `DATABASE_URL` /
   `TURSO_DATABASE_URL` 时，`astro.config.mjs` 的 `isCloud` 为 false，
   构建用的是 `@astrojs/node`（不是 `@astrojs/vercel`）。
2. **入口可正常服务**：`node dist/server/entry.mjs` 起得来，
   `/api/guestbook`、`/admin/`、`/` 均 200（本地 SQLite 读写正常）。
3. **`pg` 是纯 JS**：无 `install` 脚本、无 `.node` 原生二进制，
   Alpine 镜像里 `npm ci --omit=dev` 不需要编译工具链。
4. **三个云依赖都是生产依赖**，`--omit=dev` 不会漏装，容器内不会运行期缺模块。

回归命令（与 CI 同款）：

```bash
env -u VERCEL -u SUPABASE_DB_URL -u DATABASE_URL -u TURSO_DATABASE_URL npm run build
npm run verify
```

## 相关文件

- `astro.config.mjs` —— 按 `TURSO_DATABASE_URL || VERCEL` 切换 adapter
- `vercel.json` —— 构建/安装命令、framework 声明
- `scripts/vercel-build.mjs` —— 构建后 runtime patch
- `scripts/verify-vercel-build.mjs` —— CI 用的构建 + patch 断言
- `scripts/migrate-turso.mjs` —— 本地 → Turso 迁移脚本
- `deploy/snapshot-server-db.sh` —— 服务器 SQLite 一致性快照（迁移源）
- `src/lib/db.ts` / `src/lib/schemas.ts` —— 统一后端与建表 schema 单一来源
