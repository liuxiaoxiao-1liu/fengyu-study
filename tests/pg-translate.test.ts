// Postgres 方言翻译层测试：上层 SQL 是 SQLite 写法，pg-backend 负责翻译。
// 这层不测真实 PG 连接（需要外部服务），只测纯函数 translateSql 的语义正确性。
import { describe, it, expect } from 'vitest';
import { translateSql } from '../src/lib/pg-backend';

describe('translateSql：占位符', () => {
  it('? 按顺序变成 $1..$n', () => {
    expect(translateSql('SELECT * FROM letters WHERE id = ? AND status = ?')).toBe(
      'SELECT * FROM letters WHERE id = $1 AND status = $2',
    );
  });

  it('单引号字符串里的 ? 不替换', () => {
    expect(translateSql("SELECT * FROM t WHERE a = ? AND note = 'what?'")).toBe(
      "SELECT * FROM t WHERE a = $1 AND note = 'what?'",
    );
  });

  it('转义单引号（成对单引号）不会让解析错位', () => {
    expect(translateSql("SELECT * FROM t WHERE a = ? AND note = 'it''s ?' AND b = ?")).toBe(
      "SELECT * FROM t WHERE a = $1 AND note = 'it''s ?' AND b = $2",
    );
  });

  it('无占位符的语句原样返回', () => {
    expect(translateSql('SELECT COUNT(*) FROM letters')).toBe('SELECT COUNT(*) FROM letters');
  });
});

describe('translateSql：INSERT OR REPLACE', () => {
  it('letters 转成 ON CONFLICT (id) DO UPDATE', () => {
    const sql = 'INSERT OR REPLACE INTO letters (id, name, message) VALUES (?, ?, ?)';
    expect(translateSql(sql)).toBe(
      'INSERT INTO letters (id, name, message) VALUES ($1, $2, $3) ' +
        'ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, message = EXCLUDED.message',
    );
  });

  it('settings（主键 key）转成 ON CONFLICT (key)', () => {
    const sql = 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)';
    expect(translateSql(sql)).toBe(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ' + 'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    );
  });

  it('只有主键一列时不产生空 SET（退化为 DO NOTHING）', () => {
    const sql = 'INSERT OR REPLACE INTO rate_limits (ip_hash) VALUES (?)';
    expect(translateSql(sql)).toBe('INSERT INTO rate_limits (ip_hash) VALUES ($1) ON CONFLICT (ip_hash) DO NOTHING');
  });

  it('未知表的 INSERT OR REPLACE 直接报错（不静默降级）', () => {
    expect(() => translateSql('INSERT OR REPLACE INTO unknown_t (a) VALUES (?)')).toThrow(/冲突目标/);
  });
});

describe('translateSql：INSERT OR IGNORE', () => {
  it('转成 ON CONFLICT DO NOTHING', () => {
    const sql = 'INSERT OR IGNORE INTO content_records (id, type) VALUES (?, ?)';
    expect(translateSql(sql)).toBe('INSERT INTO content_records (id, type) VALUES ($1, $2) ON CONFLICT DO NOTHING');
  });
});

describe('translateSql：COLLATE NOCASE', () => {
  it('普通语句里去掉 COLLATE NOCASE', () => {
    expect(translateSql('SELECT * FROM t ORDER BY email COLLATE NOCASE')).toBe('SELECT * FROM t ORDER BY email');
  });

  it('subscribers 建表：去掉 COLLATE NOCASE 并把 email 主键降为普通列', () => {
    const sql = `CREATE TABLE IF NOT EXISTS subscribers (
      email TEXT PRIMARY KEY COLLATE NOCASE,
      created_at TEXT NOT NULL
    )`;
    const out = translateSql(sql);
    expect(out).not.toMatch(/NOCASE/i);
    expect(out).not.toMatch(/PRIMARY\s+KEY/i);
    expect(out).toMatch(/email TEXT NOT NULL/);
    // 唯一性由 LOWER(email) 表达式索引保证（见 db.ts ensureSchema 的 PG 分支）
    expect(out).toMatch(/created_at TEXT NOT NULL/);
  });

  it('其他表的 COLLATE NOCASE 不会误删 PRIMARY KEY', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS t (code TEXT PRIMARY KEY COLLATE NOCASE)';
    const out = translateSql(sql);
    expect(out).not.toMatch(/NOCASE/i);
    expect(out).toMatch(/PRIMARY\s+KEY/i);
  });
});

describe('translateSql：幂等与组合', () => {
  it('翻译结果再翻译一次不会破坏（$n 不是 ?）', () => {
    const once = translateSql('SELECT * FROM t WHERE a = ?');
    expect(translateSql(once)).toBe(once);
  });

  it('ON CONFLICT DO UPDATE 里的 EXCLUDED 不被占位符逻辑干扰', () => {
    const sql = 'INSERT OR REPLACE INTO photos (id, src) VALUES (?, ?)';
    const out = translateSql(sql);
    expect(out).toContain('EXCLUDED.src');
    expect(out).not.toContain('?');
    expect(out).toMatch(/\$1.*\$2/);
  });
});

describe('normalizeConnectionString：托管库连接串', () => {
  it('剥离 pgbouncer / schema / sslmode 等 ORM 专用参数', async () => {
    const { normalizeConnectionString } = await import('../src/lib/pg-backend');
    const input =
      'postgresql://u:p@aws-1-x.pooler.supabase.com:6543/postgres?pgbouncer=true&schema=public&sslmode=require';
    const out = normalizeConnectionString(input);
    expect(out).not.toContain('pgbouncer');
    expect(out).not.toContain('schema=');
    expect(out).not.toContain('sslmode');
    expect(out).toContain('pooler.supabase.com:6543/postgres');
  });

  it('保留无关参数（如 connect_timeout）', async () => {
    const { normalizeConnectionString } = await import('../src/lib/pg-backend');
    const out = normalizeConnectionString('postgresql://u:p@h:5432/db?connect_timeout=10');
    expect(out).toContain('connect_timeout=10');
  });

  it('非法串原样返回（不抛错）', async () => {
    const { normalizeConnectionString } = await import('../src/lib/pg-backend');
    expect(normalizeConnectionString('not-a-url')).toBe('not-a-url');
  });
});
