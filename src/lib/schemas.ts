/**
 * 数据库建表 schema（单一来源）。
 *
 * 被 guestbook-db.ts / content-db.ts 引用（生产运行时建表），
 * 也被 scripts/migrate-turso.mjs 引用（迁移脚本建云库）。
 * 本文件刻意零依赖（不 import 任何模块），保证 Node 原生 ESM 也能直接加载。
 */

/**
 * 留言库 schema：letters / rate_limits / subscribers。
 * 与 src/lib/guestbook-db.ts 保持一致 —— 修改请两处同步思维：
 * 实际运行时用的是这里导出的这份。
 */
export const GUESTBOOK_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS letters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    station TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    tag TEXT NOT NULL DEFAULT '网文同好',
    is_private INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'approved'
      CHECK (status IN ('pending', 'approved', 'hidden')),
    ip_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reply TEXT NOT NULL DEFAULT '',
    replied_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS letters_public_idx
    ON letters (created_at DESC)
    WHERE status = 'approved' AND is_private = 0`,
  `CREATE INDEX IF NOT EXISTS letters_status_idx
    ON letters (status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    ip_hash TEXT PRIMARY KEY,
    last_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS subscribers (
    email TEXT PRIMARY KEY COLLATE NOCASE,
    created_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'quarterly',
    confirmed INTEGER NOT NULL DEFAULT 0
  )`,
];

/**
 * 内容库 schema：settings / content_records / photos。
 * 与 src/lib/content-db.ts 保持一致 —— 实际运行时用的是这里导出的这份。
 */
export const CONTENT_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS content_records (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    data TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (type, slug)
  )`,
  `CREATE INDEX IF NOT EXISTS content_records_type_idx ON content_records (type, sort_order)`,
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    src TEXT NOT NULL,
    alt TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 1200,
    height INTEGER NOT NULL DEFAULT 800,
    series TEXT NOT NULL,
    taken_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    badge TEXT NOT NULL DEFAULT '',
    exif TEXT NOT NULL DEFAULT '{}',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];
