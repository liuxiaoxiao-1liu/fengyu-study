/**
 * 本地 SQLite → Turso 云库 数据迁移脚本。
 *
 * 用法：
 *   npm run migrate:turso -- \
 *     --guestbook ./.data/guestbook.sqlite \
 *     --content ./.data/content.sqlite \
 *     --uploads ./.data/uploads \
 *     [--turso-url libsql://xxx.turso.io --turso-token <token>]
 *
 * 说明：
 *   - 不传 --turso-url 时从环境变量 TURSO_DATABASE_URL / TURSO_AUTH_TOKEN 读取。
 *   - 只迁移数据表：guestbook 库 letters/rate_limits/subscribers；
 *     content 库 content_records/photos/settings。
 *   - 用统一 Backend 接口往返（createLocalBackend / createTursoBackend），
 *     字段语义与运行时完全一致；目标库 schema 由 ensureSchema 幂等建好。
 *   - photos.src 本地是 /api/media/... 站内路径：迁移时把图片文件上传到
 *     Vercel Blob（可选 --blob-token），并把 src 重写为公开 URL；
 *     不提供 Blob token 时保留原值（部署后该路径在云端失效，需自行处理）。
 *   - settings 整表覆盖（含 seeding manifest），防止云首连把本地已删除的
 *     种子记录用 seedOnce 重新插回。
 *   - 每张表 INSERT OR REPLACE，幂等可重复执行。
 */
import { createLocalBackend, createTursoBackend, ensureSchema } from '../src/lib/db.ts';
import { createPostgresBackend } from '../src/lib/pg-backend.ts';
import { GUESTBOOK_SCHEMA, CONTENT_SCHEMA } from '../src/lib/schemas.ts';
import { put } from '@vercel/blob';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = process.argv.slice(2);
function arg(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
function flag(name) {
  return args.includes(name);
}

const guestbookFile = arg('--guestbook') ?? process.env.GUESTBOOK_DB ?? './.data/guestbook.sqlite';
const contentFile = arg('--content') ?? process.env.CONTENT_DB ?? './.data/content.sqlite';
const uploadsDir = arg('--uploads') ?? process.env.CONTENT_UPLOADS ?? './.data/uploads';
// 迁移优先走会话模式连接（Supabase 的 DIRECT_URL / 5432）：
// 建表和批量写在事务模式下偶发受限，会话模式更稳。
const pgUrl =
  arg('--pg-url') ??
  arg('--pg-direct-url') ??
  process.env.DIRECT_URL ??
  process.env.SUPABASE_DB_URL ??
  process.env.DATABASE_URL;
const tursoUrl = arg('--turso-url') ?? process.env.TURSO_DATABASE_URL;
const tursoToken = arg('--turso-token') ?? process.env.TURSO_AUTH_TOKEN;
const blobToken = arg('--blob-token') ?? process.env.BLOB_READ_WRITE_TOKEN;
const dryRun = flag('--dry-run');
const noBlob = flag('--no-blob');

if (!pgUrl && !tursoUrl && !dryRun) {
  console.error('缺少云库地址：请传 --pg-url / 设置 SUPABASE_DB_URL，或 --turso-url / TURSO_DATABASE_URL');
  process.exit(1);
}

/** 照片本地文件 → Blob，返回公开 URL；无 token 或失败返回 null（保留原 src）。 */
async function uploadPhotoToBlob(relativePath, filePath, token) {
  if (!token) return null;
  const name = relativePath.replace(/^\/+/, ''); // photos/xxx.jpg
  if (!name) return null;
  try {
    const body = await readFile(filePath);
    const blob = await put(name, body, { access: 'public', addRandomSuffix: false });
    console.log(`  ↗ 已上传 ${relativePath} → ${blob.url}`);
    return blob.url;
  } catch (err) {
    console.warn(`  ⚠ 上传失败（保留原 src）: ${relativePath} — ${err?.message ?? err}`);
    return null;
  }
}

async function migrate() {
  const localGuest = createLocalBackend(guestbookFile);
  const localContent = createLocalBackend(contentFile);

  if (dryRun) {
    // dry-run：只读本地库，打印各表数据规模，不连接云端。
    console.log('== dry-run：仅统计本地数据，不写入云端 ==');
    for (const [name, table] of [
      ['guestbook', localGuest],
      ['content', localContent],
    ]) {
      for (const t of await listTables(table)) {
        const { rows } = await table.exec(`SELECT COUNT(*) AS n FROM ${t}`);
        console.log(`  ${name}.${t}: ${Number(rows[0]?.n ?? 0)} 行`);
      }
    }
    await safeClose(localGuest);
    await safeClose(localContent);
    return;
  }

  // 目标库：配了 --pg-url / SUPABASE_DB_URL 就走 Postgres，否则 Turso。
  const makeCloud = () => (pgUrl ? createPostgresBackend(pgUrl) : createTursoBackend(tursoUrl, tursoToken));
  const cloudGuest = makeCloud();
  const cloudContent = makeCloud();
  console.log(pgUrl ? '目标：Postgres' : '目标：Turso');

  try {
    await ensureSchema(cloudGuest, GUESTBOOK_SCHEMA);
    await ensureSchema(cloudContent, CONTENT_SCHEMA);

    console.log('== guestbook 库 ==');
    await migrateTable(localGuest, cloudGuest, 'letters');
    await migrateTable(localGuest, cloudGuest, 'rate_limits');
    await migrateTable(localGuest, cloudGuest, 'subscribers');

    console.log('== content 库 ==');
    await migrateTable(localContent, cloudContent, 'content_records');
    await migratePhotos(localContent, cloudContent, uploadsDir, noBlob);
    await migrateTable(localContent, cloudContent, 'settings');

    console.log('迁移完成 ✅');
  } finally {
    await safeClose(localGuest);
    await safeClose(localContent);
    await safeClose(cloudGuest);
    await safeClose(cloudContent);
  }
}

/** 列出后端里已有的业务表（排除 sqlite 内部表）。 */
async function listTables(backend) {
  const { rows } = await backend.exec(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((r) => r.name).filter((n) => typeof n === 'string');
}

async function migrateTable(src, dst, table) {
  const { rows } = await src.exec(`SELECT * FROM ${table}`);
  if (rows.length === 0) {
    console.log(`  - ${table}: 0 行`);
    return;
  }
  if (dryRun) {
    console.log(`  - ${table}: ${rows.length} 行（dry-run 不写入）`);
    return;
  }
  const cols = Object.keys(rows[0]);
  const colList = cols.map((c) => `"${c}"`).join(', ');
  const placeholders = cols.map(() => '?').join(', ');
  const stmts = rows.map((row) => ({
    sql: `INSERT OR REPLACE INTO ${table} (${colList}) VALUES (${placeholders})`,
    params: cols.map((c) => row[c] ?? null),
  }));
  const BATCH = 200;
  let done = 0;
  for (let i = 0; i < stmts.length; i += BATCH) {
    await dst.transaction(stmts.slice(i, i + BATCH));
    done += Math.min(BATCH, stmts.length - i);
    console.log(`  - ${table}: ${done}/${rows.length}`);
  }
}

/** photos：先把本地图片传 Blob（src 重写为 URL），再整表迁移。 */
async function migratePhotos(src, dst, uploadsDir, noBlob) {
  const { rows } = await src.exec('SELECT * FROM photos');
  if (rows.length === 0) {
    console.log('  - photos: 0 行');
    return;
  }
  if (dryRun) {
    console.log(`  - photos: ${rows.length} 行（dry-run 不写入）`);
    return;
  }
  if (noBlob) {
    console.log(`  - photos: ${rows.length} 行（--no-blob，保留原 src）`);
    await migrateTable(src, dst, 'photos');
    return;
  }
  // 逐行：上传本地文件（src 形如 /api/media/photos/<name>），重写 src
  const cols = Object.keys(rows[0]);
  const colList = cols.map((c) => `"${c}"`).join(', ');
  const placeholders = cols.map(() => '?').join(', ');
  const BATCH = 40;
  let done = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const stmts = [];
    for (const row of chunk) {
      let srcVal = row.src;
      if (typeof srcVal === 'string' && srcVal.startsWith('/api/media/photos/')) {
        const rel = srcVal.replace('/api/media/photos/', 'photos/');
        const filePath = join(uploadsDir, rel);
        const url = await uploadPhotoToBlob(rel, filePath, blobToken);
        if (url) srcVal = url;
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO photos (${colList}) VALUES (${placeholders})`,
        params: cols.map((c) => (c === 'src' ? srcVal : (row[c] ?? null))),
      });
    }
    await dst.transaction(stmts);
    done += chunk.length;
    console.log(`  - photos: ${done}/${rows.length}`);
  }
}

async function safeClose(b) {
  try {
    await b.close();
  } catch {}
}

migrate().catch((err) => {
  console.error('迁移失败：', err);
  process.exit(1);
});
