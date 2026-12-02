// 酷狗会话/设置在 Postgres 上的持久化（云端 kv 表）。
// 这是「酷狗会话在 Vercel 上可用」的关键路径：Vercel 无共享文件系统，
// 必须靠 kv 表跨实例共享，不能落到 /tmp。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const PG_URL = process.env.TEST_PG_URL;
const d = PG_URL ? describe : describe.skip;

d('酷狗会话在 Postgres 上（真实 PG）', () => {
  beforeAll(async () => {
    process.env.SUPABASE_DB_URL = PG_URL as string;
    // 指向不存在的文件：证明云模式下根本不读本地 JSON
    process.env.KUGOU_SESSION_FILE = '/tmp/pg-kugou-never.json';
    process.env.KUGOU_SETTINGS_FILE = '/tmp/pg-kugou-never-settings.json';
    const { getBackend } = await import('../src/lib/db');
    const b = getBackend('pgkugou-setup', '/tmp/x.sqlite');
    await b.exec('DROP TABLE IF EXISTS kv CASCADE');
  });

  afterAll(async () => {
    const { closeBackends } = await import('../src/lib/db');
    await closeBackends();
  });

  it('保存会话 → 读回（落 kv 表而非本地文件）', async () => {
    const k = await import('../src/lib/kugou-session');
    await k.saveKugouSession({
      userid: 'pg-user-1',
      token: 'tok-1',
      vipToken: 'vt',
      vipType: '0',
      mid: 'm',
      guid: 'g',
      dfid: 'd',
    });
    const session = await k.getKugouSession();
    expect(session).not.toBeNull();
    expect(session?.userid).toBe('pg-user-1');
    expect(session?.token).toBe('tok-1');
  });

  it('kv 表真的落在 Postgres 里', async () => {
    const { getBackend } = await import('../src/lib/db');
    const b = getBackend('pgkugou-verify', '/tmp/x.sqlite');
    const { rows } = await b.exec('SELECT key FROM kv ORDER BY key');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.map((r) => String(r.key)).some((k) => k.includes('kugou'))).toBe(true);
  });

  it('覆盖写：同一 key 不产生重复行', async () => {
    const k = await import('../src/lib/kugou-session');
    await k.saveKugouSession({
      userid: 'pg-user-2',
      token: 'tok-2',
      vipToken: 'vt2',
      vipType: '1',
      mid: 'm2',
      guid: 'g2',
      dfid: 'd2',
    });
    const { getBackend } = await import('../src/lib/db');
    const b = getBackend('pgkugou-verify2', '/tmp/x.sqlite');
    const { rows } = await b.exec("SELECT COUNT(*) AS n FROM kv WHERE key LIKE '%session%'");
    expect(Number(rows[0].n)).toBe(1);
    const session = await k.getKugouSession();
    expect(session?.userid).toBe('pg-user-2');
  });

  it('歌单设置可存取', async () => {
    const k = await import('../src/lib/kugou-session');
    await k.saveKugouSettings({ playlistName: '我的歌单', playlistId: 'pid-1' } as never);
    const cfg = await k.readKugouConfig();
    expect(cfg).not.toBeNull();
  });

  it('清除会话后读不到', async () => {
    const k = await import('../src/lib/kugou-session');
    await k.clearKugouSession();
    const session = await k.getKugouSession();
    expect(session).toBeNull();
  });
});
