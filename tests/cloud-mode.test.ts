// 云模式链路回归测试：TURSO_DATABASE_URL 指向 libsql file: 本地实例模拟 Turso，
// 验证留言写入/读取、内容库、kugou kv 在云后端全链路可用。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { getBackend, ensureSchema, closeBackends, isCloudBackend } from '../src/lib/db';
import { GUESTBOOK_SCHEMA, CONTENT_SCHEMA } from '../src/lib/schemas';
import { getDb, insertLetter, listPublicLetters } from '../src/lib/guestbook-db';
import { db as contentDb, listEssays } from '../src/lib/content-db';
import { getKugouSession, saveKugouSession, readKugouConfig } from '../src/lib/kugou-session';

const CLOUD_DIR = '/tmp/cloudtest';
const CLOUD_DB = `${CLOUD_DIR}/main.db`;

describe('云模式全链路（libsql file: 本地实例模拟 Turso）', () => {
  beforeAll(() => {
    // 每次运行重建干净的模拟云库（父目录必须存在，libsql 才会创建文件）
    rmSync(CLOUD_DIR, { recursive: true, force: true });
    mkdirSync(CLOUD_DIR, { recursive: true });
    process.env.TURSO_DATABASE_URL = `file:${CLOUD_DB}`;
    process.env.TURSO_AUTH_TOKEN = '';
    // 云模式必须忽略本地文件路径
    process.env.KUGOU_SESSION_FILE = '/tmp/cloudtest/nonexistent-session.json';
    process.env.GUESTBOOK_DB = '/tmp/cloudtest/nonexistent-g.sqlite';
    process.env.CONTENT_DB = '/tmp/cloudtest/nonexistent-c.sqlite';
  });

  it('进入云后端模式', () => {
    expect(isCloudBackend()).toBe(true);
  });

  it('留言：建表 + 插入 + 查询（含限流表事务）', async () => {
    const g = getBackend('guestbook', './x.db', { schema: GUESTBOOK_SCHEMA });
    await ensureSchema(g, GUESTBOOK_SCHEMA);
    // 公开留言（approved + 非私密）应出现在公开列表
    await insertLetter({
      id: 'cloud-letter-1',
      name: '云测试',
      station: '',
      message: '来自云模式的公开留言',
      tag: 'public',
      isPrivate: false,
      ipHash: 'cloud-ip-1',
      createdAt: new Date().toISOString(),
    });
    const letters = await listPublicLetters(10);
    expect(letters.total).toBeGreaterThanOrEqual(1);
    expect(letters.messages[0]?.message).toBe('来自云模式的公开留言');
  });

  it('内容库：建表 + seed 幂等 + 读取', async () => {
    const c = getBackend('content', './y.db', { schema: CONTENT_SCHEMA });
    await ensureSchema(c, CONTENT_SCHEMA);
    const essays = await listEssays();
    expect(Array.isArray(essays)).toBe(true);
  });

  it('kugou kv：会话写读（云模式走 Turso kv 表）', async () => {
    await saveKugouSession({
      userid: 'cloud-user',
      token: 'tok',
      vipToken: 'vt',
      vipType: '0',
      mid: 'm',
      guid: 'g',
      dfid: 'd',
    });
    const session = await getKugouSession();
    expect(session?.userid).toBe('cloud-user');
    const cfg = await readKugouConfig();
    expect(cfg?.userid).toBe('cloud-user');
  });

  afterAll(async () => {
    await closeBackends();
  });
});
