// 真实 Postgres 端到端验证：用 pg 后端跑完整 schema + 留言/内容 CRUD。
// 需要本地 PG（docker run postgres:16-alpine），通过 TEST_PG_URL 提供连接串；
// 未提供时整组跳过，CI 里不会因缺 PG 而失败。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const PG_URL = process.env.TEST_PG_URL;

const d = PG_URL ? describe : describe.skip;

d('Postgres 后端端到端（真实 PG）', () => {
  let backend: import('../src/lib/db').Backend;
  let schemaMod: typeof import('../src/lib/schemas');

  beforeAll(async () => {
    process.env.SUPABASE_DB_URL = PG_URL as string;
    const dbMod = await import('../src/lib/db');
    schemaMod = await import('../src/lib/schemas');
    backend = dbMod.getBackend('pgtest', '/tmp/never-used.sqlite');
    expect(backend.kind).toBe('postgres');
    // 干净起步：先删（重复跑不叠加），再用 ensureSchema 重建。
    // 注意 ensureSchema 按 backend 实例缓存，删表必须在它之前完成，
    // 且缓存的是同一实例，所以这里顺序不能变。
    for (const table of ['letters', 'rate_limits', 'subscribers', 'settings', 'content_records', 'photos', 'kv']) {
      await backend.exec(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
    // 直接 exec 建表（绕开 ensureSchema 的进程级缓存），确保本测试独立可重复。
    for (const stmt of [...schemaMod.GUESTBOOK_SCHEMA, ...schemaMod.CONTENT_SCHEMA]) {
      await backend.exec(stmt, []);
    }
    await backend.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS subscribers_email_lower_idx ON subscribers (LOWER(email))`,
      [],
    );
  });

  afterAll(async () => {
    const dbMod = await import('../src/lib/db');
    await dbMod.closeBackends();
  });

  it('建表成功：GUESTBOOK + CONTENT schema 全部落地', async () => {
    const { rows } = await backend.exec(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN
         ('letters','rate_limits','subscribers','settings','content_records','photos')
       ORDER BY table_name`,
    );
    const names = rows.map((r) => r.table_name);
    expect(names).toEqual(['content_records', 'letters', 'photos', 'rate_limits', 'settings', 'subscribers']);
  });

  it('letters：INSERT OR REPLACE 生效（同 id 覆盖而非报错）', async () => {
    const sql = `INSERT OR REPLACE INTO letters
      (id, name, station, message, tag, is_private, status, ip_hash, created_at, reply, replied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const base = ['L1', '小明', '南京', '第一条', '网文同好', 0, 'approved', 'ip1', '2026-12-03T00:00:00Z', '', null];
    await backend.exec(sql, base);
    await backend.exec(sql, [
      'L1',
      '小明',
      '南京',
      '改过的内容',
      '网文同好',
      0,
      'approved',
      'ip1',
      '2026-12-03T00:00:00Z',
      '',
      null,
    ]);

    const { rows } = await backend.exec('SELECT id, message FROM letters WHERE id = ?', ['L1']);
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toBe('改过的内容');
  });

  it('letters：CHECK 约束阻止非法 status', async () => {
    await expect(
      backend.exec(
        `INSERT INTO letters (id, name, station, message, tag, is_private, status, ip_hash, created_at, reply)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['L_bad', 'x', '', 'msg', 'tag', 0, 'not_a_status', 'ip', '2026-12-03T00:00:00Z', ''],
      ),
    ).rejects.toThrow();
  });

  it('content_records：UNIQUE(type, slug) 生效', async () => {
    const sql = `INSERT INTO content_records (id, type, slug, title, data, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
    const now = '2026-12-03T00:00:00Z';
    await backend.exec(sql, ['c1', 'essays', 'post-a', '标题A', '{}', 0, now, now]);
    await expect(backend.exec(sql, ['c2', 'essays', 'post-a', '标题B', '{}', 1, now, now])).rejects.toThrow();
  });

  it('subscribers：email 大小写不敏感去重（LOWER 唯一索引）', async () => {
    const sql =
      'INSERT INTO subscribers (email, created_at, source, confirmed) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING';
    const first = await backend.exec(sql, ['User@Example.com', '2026-12-03T00:00:00Z', 'quarterly']);
    const second = await backend.exec(sql, ['user@example.com', '2026-12-03T00:00:01Z', 'quarterly']);
    expect(first.changes).toBe(1);
    expect(second.changes).toBe(0);
    const { rows } = await backend.exec('SELECT email FROM subscribers');
    expect(rows).toHaveLength(1);
  });

  it('settings：INSERT OR REPLACE 覆盖同 key', async () => {
    const sql = 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)';
    await backend.exec(sql, ['k1', 'v1']);
    await backend.exec(sql, ['k1', 'v2']);
    const { rows } = await backend.exec('SELECT value FROM settings WHERE key = ?', ['k1']);
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toBe('v2');
  });

  it('transaction：全部成功提交，中途失败整体回滚', async () => {
    await backend.exec('DELETE FROM settings WHERE key = ?', ['tx1']);
    await backend.transaction([
      { sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['tx1', 'a'] },
      { sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['tx2', 'b'] },
    ]);
    let after = await backend.exec("SELECT COUNT(*) AS n FROM settings WHERE key IN ('tx1','tx2')");
    expect(Number(after.rows[0].n)).toBe(2);

    await expect(
      backend.transaction([
        { sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['tx3', 'c'] },
        { sql: 'INSERT INTO settings (key, value) VALUES (?, ?)', params: ['tx1', 'dup'] }, // 主键冲突
      ]),
    ).rejects.toThrow();
    after = await backend.exec("SELECT COUNT(*) AS n FROM settings WHERE key = 'tx3'");
    expect(Number(after.rows[0].n)).toBe(0);
  });

  it('photos：TEXT 主键 + UNIQUE slug + 中文内容正常存取', async () => {
    const now = '2026-12-03T00:00:00Z';
    await backend.exec(
      `INSERT INTO photos (id, slug, title, src, alt, width, height, series, taken_at, note, badge, exif, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'p1',
        'sunset',
        '落日',
        '/images/photos/s.jpg',
        '落日下的跑道',
        1200,
        800,
        '校园',
        now,
        '备注',
        '胶片',
        '{}',
        0,
        now,
        now,
      ],
    );
    const { rows } = await backend.exec('SELECT title, note FROM photos WHERE slug = ?', ['sunset']);
    expect(rows[0].title).toBe('落日');
    expect(rows[0].note).toBe('备注');
  });

  it('聚合查询：COUNT 在 PG 返回字符串也能被 Number 归一', async () => {
    const { rows } = await backend.exec('SELECT COUNT(*) AS total FROM letters');
    expect(Number(rows[0].total)).toBeGreaterThanOrEqual(1);
  });
});

d('Postgres 连接池共享（serverless 连接数控制）', () => {
  it('guestbook/content/kv 三个 backend 共用同一个池', async () => {
    process.env.SUPABASE_DB_URL = PG_URL as string;
    const dbMod = await import('../src/lib/db');
    const a = dbMod.getBackend('guestbook-share-test', '/tmp/a.sqlite');
    const b = dbMod.getBackend('content-share-test', '/tmp/b.sqlite');
    const c = dbMod.getBackend('kv-share-test', '/tmp/c.sqlite');
    expect(a.kind).toBe('postgres');
    expect(b.kind).toBe('postgres');
    expect(c.kind).toBe('postgres');

    // 三个 backend 并发查询都应成功（若各自建池会额外占用连接）。
    const results = await Promise.all([a.exec('SELECT 1 AS n'), b.exec('SELECT 2 AS n'), c.exec('SELECT 3 AS n')]);
    expect(results.map((r) => Number(r.rows[0].n))).toEqual([1, 2, 3]);

    // 验证 PG 侧当前的连接数没有因三个 backend 而翻倍：
    // pg_stat_activity 只统计本测试库的活跃+空闲连接。
    const { rows } = await a.exec(`SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database()`);
    // 共享池 max=2，加上测试自身可能持有的连接，阈值放宽到 6 仍能抓住"每个 backend 一池"（会到 9+）。
    expect(Number(rows[0].n)).toBeLessThanOrEqual(6);

    await dbMod.closeBackends();
  });
});
