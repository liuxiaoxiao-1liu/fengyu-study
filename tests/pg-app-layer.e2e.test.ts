// Postgres 后端下的应用层（guestbook-db / content-db / newsletter-db）端到端。
// 这一层比裸 Backend 更接近生产：验证真实业务函数的 SQL 在 PG 上都正确。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const PG_URL = process.env.TEST_PG_URL;
const d = PG_URL ? describe : describe.skip;

d('应用层在 Postgres 上（真实 PG）', () => {
  beforeAll(async () => {
    process.env.SUPABASE_DB_URL = PG_URL as string;
    const { getBackend } = await import('../src/lib/db');
    const { GUESTBOOK_SCHEMA, CONTENT_SCHEMA } = await import('../src/lib/schemas');
    const b = getBackend('applayer-setup', '/tmp/x.sqlite');
    for (const t of ['letters', 'rate_limits', 'subscribers', 'settings', 'content_records', 'photos', 'kv']) {
      await b.exec(`DROP TABLE IF EXISTS ${t} CASCADE`);
    }
    for (const stmt of [...GUESTBOOK_SCHEMA, ...CONTENT_SCHEMA]) {
      await b.exec(stmt, []);
    }
    await b.exec(`CREATE UNIQUE INDEX IF NOT EXISTS subscribers_email_lower_idx ON subscribers (LOWER(email))`, []);
  });

  afterAll(async () => {
    const { closeBackends } = await import('../src/lib/db');
    await closeBackends();
  });

  it('留言：写入 → 公开列表 → 计数', async () => {
    const gb = await import('../src/lib/guestbook-db');
    await gb.insertLetter({
      id: 'pg-l-1',
      name: '测试同学',
      station: '南京',
      message: '在 PG 上写一条公开留言',
      tag: '网文同好',
      isPrivate: false,
      ipHash: 'hash-public',
      createdAt: new Date().toISOString(),
    });
    const { messages, total } = await gb.listPublicLetters(10);
    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages[0].message).toContain('PG');
    expect(total).toBeGreaterThanOrEqual(1);
  });

  it('留言：悄悄话不进公开列表', async () => {
    const gb = await import('../src/lib/guestbook-db');
    const before = (await gb.listPublicLetters(50)).total;
    await gb.insertLetter({
      id: 'pg-l-private',
      name: '悄悄话同学',
      station: '',
      message: '这条是悄悄话',
      tag: '网文同好',
      isPrivate: true,
      ipHash: 'hash-private',
      createdAt: new Date().toISOString(),
    });
    const after = (await gb.listPublicLetters(50)).total;
    expect(after).toBe(before);
  });

  it('留言：限流时间戳在 PG 上可读写', async () => {
    const gb = await import('../src/lib/guestbook-db');
    // insertLetter 会同时写 rate_limits，这里直接查它写了没有
    const waited = await gb.secondsSinceLastPost('hash-public');
    expect(waited).not.toBeNull();
    expect(waited as number).toBeGreaterThanOrEqual(0);
    expect(waited as number).toBeLessThanOrEqual(60);
  });

  it('内容库：创建 → 列表 → 更新 → 删除', async () => {
    const c = await import('../src/lib/content-db');
    const created = await c.createContentRecord('essays', {
      slug: 'pg-e2e-post',
      title: 'PG 上的文章',
      data: { excerpt: '摘要', body: ['第一段'] },
    });
    expect(created.slug).toBe('pg-e2e-post');

    // listEssays 返回的是 data 快照（不含 slug 列），用 listContentRecords 校验更准
    const list = await c.listContentRecords('essays');
    expect(list.some((x) => x.slug === 'pg-e2e-post')).toBe(true);

    // updateContentRecord 需要完整 entry（slug/title/data）；部分字段会导致 slug 为 NULL
    const updated = await c.updateContentRecord('essays', created.id, {
      slug: created.slug,
      title: '改过的标题',
      data: created.data as unknown as Record<string, unknown>,
      sortOrder: created.sortOrder,
    });
    expect(updated?.title).toBe('改过的标题');

    await c.deleteContentRecord('essays', created.id);
    const gone = await c.getContentRecord('essays', created.id);
    expect(gone).toBeNull();
  });

  it('订阅：大小写不敏感幂等', async () => {
    const n = await import('../src/lib/newsletter-db');
    const a = await n.addSubscriber('Mixed@Case.COM');
    const b = await n.addSubscriber('mixed@case.com');
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(await n.countSubscribers()).toBe(1);
  });
});
