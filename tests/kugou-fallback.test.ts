// 酷狗失效回退测试：扫码会话被酷狗判为失效（20017/20018）时，
// readKugouConfig 必须回落到 .env，避免一个坏会话把整站读听页拖成 503。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readKugouConfig, rejectKugouSession, acceptKugouSession } from '../src/lib/kugou-session';

const SESSION_FILE = '/tmp/kugou-fallback-session.json';

describe('酷狗扫码会话失效回退', () => {
  const original = { ...process.env };

  beforeEach(() => {
    // 本地模式：读 JSON 文件，不依赖云后端
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.SUPABASE_DB_URL;
    delete process.env.DATABASE_URL;
    process.env.KUGOU_SESSION_FILE = SESSION_FILE;
    process.env.KUGOU_TOKEN = 'env-token-value';
    process.env.KUGOU_USERID = 'env-user';
    process.env.KUGOU_DFID = 'env-dfid';
    acceptKugouSession();
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it('没有会话文件时使用 .env 凭据', async () => {
    const config = await readKugouConfig();
    expect(config).not.toBeNull();
    expect(config?.source).toBe('env');
    expect(config?.token).toBe('env-token-value');
    expect(config?.userid).toBe('env-user');
  });

  it('会话被标记失效后，即使 .env 存在也回落到 .env', async () => {
    rejectKugouSession();
    const config = await readKugouConfig();
    expect(config?.source).toBe('env');
    expect(config?.token).toBe('env-token-value');
  });

  it('未标记失效时优先使用 .env（无会话文件场景）', async () => {
    acceptKugouSession();
    const config = await readKugouConfig();
    expect(config?.source).toBe('env');
  });

  it('.env 缺凭据时返回 null 而不是抛错', async () => {
    delete process.env.KUGOU_TOKEN;
    delete process.env.KUGOU_USERID;
    rejectKugouSession();
    const config = await readKugouConfig();
    expect(config).toBeNull();
  });

  it('失效标记可被解除', async () => {
    rejectKugouSession();
    acceptKugouSession();
    const config = await readKugouConfig();
    expect(config?.source).toBe('env');
  });
});
