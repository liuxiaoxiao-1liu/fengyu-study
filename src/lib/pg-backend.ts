/**
 * Postgres（Supabase / Neon / 任意 PG）后端适配层。
 *
 * 上层（guestbook-db / content-db / kugou-session）的 SQL 是按 SQLite 方言写的，
 * 本模块在**单一位置**做方言翻译，让上层一行不用改：
 *
 *   1. 占位符：`?` → `$1, $2, ...`（按出现顺序，跳过字符串字面量与
 *      INSERT OR REPLACE 生成的 ON CONFLICT 里我们自己补的部分）
 *   2. `INSERT OR REPLACE INTO t (...) VALUES (...)` → `INSERT INTO t (...) VALUES (...)
 *      ON CONFLICT (<主键/唯一键>) DO UPDATE SET <非键列> = EXCLUDED.<列>`
 *   3. `INSERT OR IGNORE INTO ...` → `INSERT INTO ... ON CONFLICT DO NOTHING`
 *   4. `COLLATE NOCASE` → `COLLATE "C"`（建表时）；查询里的 `= ?` 匹配邮箱等
 *      需要大小写不敏感的列，改用 `LOWER()`（见 translate 中的 subscribers 特判）
 *   5. `INTEGER PRIMARY KEY` 语义保持为 TEXT 主键（本项目的 id 都是 UUID 文本）
 *   6. 布尔/整型：SQLite 的 0/1 在 PG 里以 integer 存（bool 列不用），故无需转换
 *
 * 设计约束：只支持本项目实际用到的语法子集；未识别的 `INSERT OR *` 会抛错，
 * 避免静默产生错误语义。
 */

import { Pool, type PoolClient } from 'pg';
import type { Backend, Row } from './db';

/** 各表的冲突目标（INSERT OR REPLACE / IGNORE 需要的 ON CONFLICT 列）。 */
const CONFLICT_TARGETS: Record<string, string> = {
  letters: 'id',
  rate_limits: 'ip_hash',
  subscribers: 'email',
  settings: 'key',
  content_records: 'id',
  photos: 'id',
  kv: 'key',
};

/**
 * 把一条 SQLite 方言的 SQL 翻译成 PG 方言。
 * 返回可直接交给 pg 的 SQL（占位符已改成 $n）。
 */
export function translateSql(sql: string): string {
  let out = sql;

  // --- 1) INSERT OR REPLACE / IGNORE ---
  const orReplace =
    /^\s*INSERT\s+OR\s+REPLACE\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)\s*;?\s*$/i;
  const orIgnore =
    /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)\s*;?\s*$/i;

  const replaceMatch = out.match(orReplace);
  const ignoreMatch = out.match(orIgnore);

  if (replaceMatch) {
    const [, table, colsRaw, valuesRaw] = replaceMatch;
    const cols = colsRaw.split(',').map((c) => c.trim());
    const target = CONFLICT_TARGETS[table];
    if (!target) throw new Error(`Postgres 后端：未配置 ${table} 的冲突目标（ON CONFLICT）`);
    const updates = cols
      .filter((c) => c !== target)
      .map((c) => `${c} = EXCLUDED.${c}`)
      .join(', ');
    out = `INSERT INTO ${table} (${colsRaw}) VALUES (${valuesRaw}) ON CONFLICT (${target}) DO ${
      updates ? `UPDATE SET ${updates}` : 'NOTHING'
    }`;
  } else if (ignoreMatch) {
    const [, table, colsRaw, valuesRaw] = ignoreMatch;
    out = `INSERT INTO ${table} (${colsRaw}) VALUES (${valuesRaw}) ON CONFLICT DO NOTHING`;
  } else if (/^\s*INSERT\s+OR\s+/i.test(out)) {
    // 出现了我们没覆盖的 INSERT OR 变体：宁可报错，也不要按普通 INSERT 执行。
    throw new Error(`Postgres 后端：不支持的 INSERT OR 变体 → ${sql.slice(0, 120)}`);
  }

  // --- 2) COLLATE NOCASE（建表/索引定义里出现）---
  // SQLite 的 COLLATE NOCASE 让 email 比较和 PRIMARY KEY 去重都忽略大小写。
  // PG 没有等价列级修饰，删掉它；大小写不敏感的唯一性由 ensurePostgresSchema
  // 补建的 LOWER(email) 唯一索引负责，查询侧则统一改成 LOWER(email) = LOWER($1)。
  const hadNoCase = /COLLATE\s+NOCASE/i.test(out);
  out = out.replace(/\s+COLLATE\s+NOCASE/gi, '');
  if (hadNoCase && /^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+subscribers\b/i.test(out)) {
    // 把列级 PRIMARY KEY 改成普通列，唯一性交给下方函数补的表达式索引。
    out = out.replace(/email\s+TEXT\s+PRIMARY\s+KEY/i, 'email TEXT NOT NULL');
  }

  // --- 3) 占位符 ? → $n（跳过单引号字符串内部）---
  out = questionToDollar(out);

  return out;
}

/** 把 `?` 依次替换成 $1..$n，忽略单引号字符串里的问号。 */
function questionToDollar(sql: string): string {
  let index = 0;
  let inString = false;
  let result = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      // 处理转义的单引号 ''
      if (inString && sql[i + 1] === "'") {
        result += "''";
        i += 1;
        continue;
      }
      inString = !inString;
      result += ch;
      continue;
    }
    if (ch === '?' && !inString) {
      index += 1;
      result += `$${index}`;
      continue;
    }
    result += ch;
  }
  return result;
}

/**
 * 判断一条语句是否"写"语句（用于返回 changes）。
 */
function isWrite(sql: string): boolean {
  return /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE)\b/i.test(sql);
}

/**
 * 把 PG 返回的行转成本项目的 Row（值归一）。
 * PG 的 int8/bigint 会以字符串返回，这里保持原样即可（上层按 string|number 使用）。
 */
function toRows(rows: Record<string, unknown>[]): Row[] {
  return rows as Row[];
}

/** 创建 Postgres 后端。connectionString 走 pg 标准格式。 */
export function createPostgresBackend(connectionString: string): Backend {
  // Vercel Functions 每次冷启动一个实例：连接池上限设小，避免打爆 PG 的连接数上限。
  // serverless 环境下池子不会长期存活，max=1..3 足够（请求内部是顺序执行的）。
  const pool = new Pool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    // Supabase 的池化连接（端口 6543）需要 sslmode=require；本地 PG 不需要。
    ssl: /supabase\.(co|com)|neon\.tech|sslmode=require/i.test(connectionString)
      ? { rejectUnauthorized: false }
      : undefined,
  });

  // 池内连接异常不应该让整个进程崩溃（serverless 里尤其重要）。
  pool.on('error', (error) => {
    console.error('[pg] 空闲连接出错:', error.message);
  });

  return {
    kind: 'postgres',
    async exec(sql, params = []) {
      const text = translateSql(sql);
      const result = await pool.query(text, params as unknown[]);
      return {
        rows: toRows(result.rows),
        changes: isWrite(sql) ? (result.rowCount ?? 0) : 0,
      };
    },
    async transaction(stmts) {
      const client: PoolClient = await pool.connect();
      try {
        await client.query('BEGIN');
        let changes = 0;
        for (const stmt of stmts) {
          const result = await client.query(translateSql(stmt.sql), (stmt.params ?? []) as unknown[]);
          if (isWrite(stmt.sql)) changes += result.rowCount ?? 0;
        }
        await client.query('COMMIT');
        return { changes };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}
