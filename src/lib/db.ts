/**
 * 风屿书房 - 统一数据后端（本地 / 云端多实现）
 *
 * 本地（Docker、开发）：node:sqlite 同步驱动，行为与旧版完全一致。
 * 云端（Vercel Functions）：远程托管库，二选一：
 *   - Supabase / 任意 Postgres：SUPABASE_DB_URL 或 DATABASE_URL（优先）
 *   - Turso（libsql）：TURSO_DATABASE_URL
 *   —— Vercel 函数运行时会话之间没有共享的可写文件系统，本地 SQLite
 *      无法持久化，必须走远程托管库。
 *
 * 数据层对外一律提供 async 接口：本地实现同步执行后立刻 resolve，
 * 语义等价；云端实现走真实的网络往返。
 */

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '@libsql/client';
import type { Client as TursoClient, ResultSet } from '@libsql/client';
import { createPostgresBackend, closeAllPostgresPools } from './pg-backend.ts';

export type BackendKind = 'local' | 'turso' | 'postgres';

/** Supabase/Postgres 连接串：优先 SUPABASE_DB_URL，其次通用 DATABASE_URL。 */
export function postgresUrl(): string | undefined {
  return process.env.SUPABASE_DB_URL || process.env.DATABASE_URL || undefined;
}

/**
 * 迁移/建表专用连接串。
 *
 * Supabase 事务模式 pooler（6543）不支持部分会话级操作，建表与批量写
 * 走会话模式（5432，DIRECT_URL）更稳；运行时则用 6543 省连接。
 * 没配 DIRECT_URL 时回落到 postgresUrl()。
 */
export function postgresDirectUrl(): string | undefined {
  return process.env.DIRECT_URL || postgresUrl();
}

/** 是否为云端模式：任一云库连接串存在即为云模式。 */
export function isCloudBackend(): boolean {
  return Boolean(postgresUrl() || process.env.TURSO_DATABASE_URL);
}

function shouldUseTurso(): boolean {
  // Postgres 优先：配了 PG 就绝不再走 Turso。
  return !postgresUrl() && Boolean(process.env.TURSO_DATABASE_URL);
}

/** 单个查询结果的统一形状（本地驱动与 Turso 都归一到这里）。 */
export type Row = Record<string, unknown>;

/** 统一的后端连接接口：只暴露数据层需要的两条原语。 */
export interface Backend {
  kind: BackendKind;
  /** 执行一条带 ? 占位符的语句，返回全部行（查询）或变更数（写）。 */
  exec(sql: string, params?: (string | number | null)[]): Promise<{ rows: Row[]; changes: number }>;
  /** 在单个事务里按顺序执行一组语句（无误则全部生效，出错全部回滚）。 */
  transaction(stmts: Array<{ sql: string; params?: (string | number | null)[] }>): Promise<{ changes: number }>;
  close(): Promise<void>;
}

/** 建库/建表语句。本地：创建时一次 exec（支持多语句）；云：首次连接时顺序执行（幂等）。 */
export type BackendOptions = {
  schema?: string[];
  /** 本地专用：创建后立即执行的同步回调（PRAGMA、旧库迁移等）。 */
  setup?: (db: DatabaseSync) => void;
};

/**
 * 直接创建本地后端（绕过 env 检测）。迁移脚本读写本地库时用。
 * 与 getBackend 的本地分支同一实现，只是不缓存、不看云端开关。
 */
export function createLocalBackend(file: string, options: BackendOptions = {}): Backend {
  return createLocalBackendImpl(resolve(file), options);
}

/**
 * 直接创建 Turso 后端（绕过 env 检测）。迁移脚本写云库时用。
 */
export function createTursoBackend(url: string, authToken?: string): Backend {
  return createTursoBackendImpl(url, authToken);
}

/* ============================ 本地实现 ============================ */

function createLocalBackendImpl(file: string, options: BackendOptions = {}): Backend {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (options.schema && options.schema.length > 0) {
    db.exec(
      options.schema
        .map((statement) => statement.trim())
        .filter(Boolean)
        .join(';\n'),
    );
  }
  if (options.setup) options.setup(db);

  return {
    kind: 'local',
    async exec(sql, params = []) {
      // 语句分类：以空白开头的 SELECT / PRAGMA / WITH 视为查询，其余视为写。
      const trimmed = sql.trimStart();
      const isQuery = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed);
      if (isQuery) {
        const rows = db.prepare(sql).all(...(params as never[])) as Row[];
        return { rows, changes: 0 };
      }
      const result = db.prepare(sql).run(...(params as never[]));
      return { rows: [], changes: Number(result.changes) };
    },
    async transaction(stmts) {
      db.exec('BEGIN IMMEDIATE');
      try {
        let changes = 0;
        for (const stmt of stmts) {
          const result = db.prepare(stmt.sql).run(...((stmt.params ?? []) as never[]));
          changes += Number(result.changes);
        }
        db.exec('COMMIT');
        return { changes };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async close() {
      db.close();
    },
  };
}

/* ============================ Turso 实现 ============================ */

function createTursoBackendImpl(url: string, authToken?: string): Backend {
  const client: TursoClient = createClient({
    url,
    authToken,
  });

  /** 把 libsql 的 ResultSet 归一为 Row[]。 */
  function toRows(result: ResultSet): Row[] {
    const { columns, rows } = result;
    return rows.map((row) => {
      const out: Row = {};
      columns.forEach((column, index) => {
        out[column] = row[index];
      });
      return out;
    });
  }

  return {
    kind: 'turso',
    async exec(sql, params = []) {
      const result = await client.execute({ sql, args: params });
      const rows = toRows(result);
      let changes = 0;
      if (/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(sql.trimStart())) {
        changes = Number(result.rowsAffected ?? 0);
      }
      return { rows, changes };
    },
    async transaction(stmts) {
      // 客户端 batch 自带事务语义（deferred 起步），与本地 BEGIN IMMEDIATE 等效。
      const results = await client.batch(
        stmts.map((stmt) => ({ sql: stmt.sql, args: stmt.params ?? [] })),
        'write',
      );
      const changes = results.reduce((sum, result) => sum + Number(result.rowsAffected ?? 0), 0);
      return { changes };
    },
    async close() {
      client.close();
    },
  };
}

/* ============================ 后端工厂 ============================ */

const backends = new Map<string, Backend>();
const schemaPromises = new WeakMap<Backend, Promise<void>>();

/**
 * 将建表 schema 应用到后端。本地后端在创建时就同步建好，这里直接返回；
 * 云后端首次调用时顺序执行（幂等 CREATE IF NOT EXISTS），同一进程只跑一次。
 */
export function ensureSchema(backend: Backend, schema: string[]): Promise<void> {
  if (backend.kind === 'local') return Promise.resolve();
  const existing = schemaPromises.get(backend);
  if (existing) return existing;
  const run = (async () => {
    for (const stmt of schema) {
      await backend.exec(stmt, []);
    }
    // PG 差异补齐：SQLite 的 COLLATE NOCASE 让 subscribers.email 天然大小写不敏感，
    // PG 里用表达式唯一索引还原这个语义（ON CONFLICT DO NOTHING 靠它去重）。
    if (backend.kind === 'postgres' && schema.some((s) => /\bsubscribers\b/i.test(s))) {
      await backend.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS subscribers_email_lower_idx
           ON subscribers (LOWER(email))`,
        [],
      );
    }
  })();
  schemaPromises.set(backend, run);
  return run;
}

/**
 * 取得（并缓存）一个后端连接。
 * - 云模式：TURSO_DATABASE_URL 必填；TURSO_AUTH_TOKEN 可选（本地 Turso 不需要）。
 * - 本地模式：file 为 sqlite 文件路径（与 GUESTBOOK_DB / CONTENT_DB 同语义）。
 */
export function getBackend(
  key: string,
  file: string,
  options: BackendOptions = {},
  cloudUrl?: string,
  cloudToken?: string,
): Backend {
  const cached = backends.get(key);
  if (cached) return cached;

  let backend: Backend;
  if (shouldUseTurso()) {
    const url = cloudUrl || process.env.TURSO_DATABASE_URL;
    if (!url) throw new Error(`cloud mode requires TURSO_DATABASE_URL for "${key}"`);
    backend = createTursoBackendImpl(url, cloudToken ?? process.env.TURSO_AUTH_TOKEN);
  } else if (postgresUrl()) {
    backend = createPostgresBackend(postgresUrl() as string);
  } else {
    backend = createLocalBackendImpl(resolve(file), options);
  }

  backends.set(key, backend);
  return backend;
}

/** 关闭并移除某个 key 的后端连接（再取会重新创建）。 */
export async function closeBackend(key: string): Promise<void> {
  const backend = backends.get(key);
  if (!backend) return;
  backends.delete(key);
  await backend.close();
}

/** 测试或进程退出时释放全部后端连接。 */
export async function closeBackends(): Promise<void> {
  for (const backend of backends.values()) {
    await backend.close();
  }
  backends.clear();
  // Postgres 的连接池是跨 backend 共享的，必须单独销毁，否则测试进程会悬挂。
  await closeAllPostgresPools();
}
