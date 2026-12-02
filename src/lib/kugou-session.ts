/**
 * 风屿书房 - 酷狗会话/设置存储（本地文件 <-> 云端 KV）
 *
 * 本地（Docker、开发）：JSON 文件，行为与旧版完全一致。
 * 云端（Vercel Functions）：Turso 的 kv 表（key/value），跨实例共享。
 *   —— Vercel 函数实例之间没有共享可写文件系统，会话/设置必须放远程库。
 *
 * 统一走 async 接口：本地实现同步完成；云实现读写 Turso（附内存缓存）。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ensureSchema, getBackend, isCloudBackend } from './db';

export type KugouSession = {
  userid: string;
  token: string;
  vipToken: string;
  vipType: string;
  mid: string;
  guid: string;
  dfid: string;
  updatedAt: string;
  disabled?: boolean;
};

export type KugouConfig = {
  token: string;
  userid: string;
  vipToken: string;
  vipType: string;
  mid: string;
  guid: string;
  dfid: string;
  source: 'file' | 'env';
};

export type KugouSettings = {
  playlistName?: string;
};

const SESSION_FILE = resolve(process.env.KUGOU_SESSION_FILE ?? './.data/kugou-session.json');
const SETTINGS_FILE = resolve(process.env.KUGOU_SETTINGS_FILE ?? './.data/kugou-settings.json');

const KV_KEY = 'kugou';
const SESSION_KEY = `${KV_KEY}:session`;
const SETTINGS_KEY = `${KV_KEY}:settings`;

/* ============================ 本地实现 ============================ */

function readJson<T>(path: string): T | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/* ============================ 云端 KV ============================ */

// 云端内存缓存：避免每个请求都打 Turso。冷启动时没有缓存 → 回源 Turso。
const cloudCache = new Map<string, { value: unknown; at: number }>();
const CLOUD_CACHE_TTL_MS = 5 * 60 * 1000;

const KV_TABLE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

// 云端首次写/读前建表（幂等）；本地模式直接跳过。
let kvSchemaReady: Promise<void> | null = null;
function ensureKvSchema(): Promise<void> {
  if (!isCloudBackend()) return Promise.resolve();
  if (!kvSchemaReady) {
    const backend = getBackend('kv', SESSION_FILE);
    kvSchemaReady = ensureSchema(backend, KV_TABLE_SCHEMA).catch((error) => {
      kvSchemaReady = null; // 失败后可重试
      throw error;
    });
  }
  return kvSchemaReady;
}

async function getCloudKv<T>(key: string): Promise<T | null> {
  const hit = cloudCache.get(key);
  if (hit && Date.now() - hit.at < CLOUD_CACHE_TTL_MS) return hit.value as T;

  await ensureKvSchema();
  const backend = getBackend('kv', SESSION_FILE);
  const { rows } = await backend.exec('SELECT value FROM kv WHERE key = ?', [key]);
  const value = rows[0] ? (JSON.parse(String(rows[0].value)) as T) : null;
  if (value) cloudCache.set(key, { value, at: Date.now() });
  return value;
}

async function setCloudKv(key: string, value: unknown): Promise<void> {
  cloudCache.set(key, { value, at: Date.now() });
  await ensureKvSchema();
  const backend = getBackend('kv', SESSION_FILE);
  await backend.exec(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, JSON.stringify(value), new Date().toISOString()],
  );
}

async function delCloudKv(key: string): Promise<void> {
  cloudCache.delete(key);
  await ensureKvSchema();
  const backend = getBackend('kv', SESSION_FILE);
  await backend.exec('DELETE FROM kv WHERE key = ?', [key]);
}

/* ============================ 统一接口（async） ============================ */

export async function getKugouSession(): Promise<KugouSession | null> {
  const session = isCloudBackend() ? await getCloudKv<KugouSession>(SESSION_KEY) : readJson<KugouSession>(SESSION_FILE);
  if (!session || session.disabled) return null;
  return session;
}

export async function saveKugouSession(input: Omit<KugouSession, 'updatedAt'>): Promise<void> {
  const value = { ...input, updatedAt: new Date().toISOString() };
  if (isCloudBackend()) {
    await setCloudKv(SESSION_KEY, value);
  } else {
    writeJson(SESSION_FILE, value);
  }
}

/** 退出登录：保留数据但标记 disabled，避免回落到 .env 的旧 token。 */
export async function disableKugouSession(): Promise<void> {
  const disabled = {
    userid: '',
    token: '',
    vipToken: '',
    vipType: '',
    mid: '',
    guid: '',
    dfid: '',
    disabled: true,
    updatedAt: new Date().toISOString(),
  };
  if (isCloudBackend()) {
    await setCloudKv(SESSION_KEY, disabled);
  } else {
    writeJson(SESSION_FILE, disabled);
  }
}

export async function clearKugouSession(): Promise<void> {
  if (isCloudBackend()) {
    await delCloudKv(SESSION_KEY);
  } else {
    try {
      rmSync(SESSION_FILE, { force: true });
    } catch {
      // ignore
    }
  }
}

export async function readKugouSettings(): Promise<KugouSettings> {
  if (isCloudBackend()) {
    return (await getCloudKv<KugouSettings>(SETTINGS_KEY)) ?? {};
  }
  return readJson<KugouSettings>(SETTINGS_FILE) ?? {};
}

export async function saveKugouSettings(settings: KugouSettings): Promise<void> {
  if (isCloudBackend()) {
    await setCloudKv(SETTINGS_KEY, settings);
  } else {
    writeJson(SETTINGS_FILE, settings);
  }
}

/**
 * 后台扫码会话被酷狗云歌单服务判定失效（20017/20018）后的进程内标记。
 *
 * 为什么需要：扫码拿到的 token 若不被云歌单服务认可，它又会优先于 .env，
 * 结果一个坏会话就能让整站读听页 503。标记后本实例直接走 .env，
 * 至少保证站点可用；后台重扫会清掉标记。
 */
let sessionRejected = false;

/** 标记当前扫码会话失效，后续读配置时回落到 .env。 */
export function rejectKugouSession(): void {
  sessionRejected = true;
}

/** 解除失效标记；后台重新扫码成功后调用。 */
export function acceptKugouSession(): void {
  sessionRejected = false;
}

/**
 * 后台登录写入的 /data/kugou-session.json（云：Turso kv）优先；
 * 没有会话（或会话已被判定失效）时回落 .env 的 KUGOU_*，保持旧部署可继续用。
 */
export async function readKugouConfig(): Promise<KugouConfig | null> {
  const session = isCloudBackend() ? await getCloudKv<KugouSession>(SESSION_KEY) : readJson<KugouSession>(SESSION_FILE);
  if (session?.disabled) return null;

  const envToken = process.env.KUGOU_TOKEN || '';
  const envUserid = process.env.KUGOU_USERID || '';
  const hasEnv = Boolean(envToken && envUserid);
  let useSession = Boolean(session?.token) && !sessionRejected;
  // 会话被拒且 .env 也没有可用凭据时，仍退回会话，避免直接判定「未配置」。
  if (!useSession && !hasEnv) useSession = Boolean(session?.token);

  const token = (useSession ? session?.token : '') || envToken || '';
  const userid = (useSession ? session?.userid : '') || envUserid || '';
  if (!token || !userid) return null;

  return {
    token,
    userid,
    vipToken: (useSession ? session?.vipToken : '') || process.env.KUGOU_VIP_TOKEN || '',
    vipType: (useSession ? session?.vipType : '') || process.env.KUGOU_VIP_TYPE || '0',
    mid: (useSession ? session?.mid : '') || process.env.KUGOU_MID || '',
    guid: (useSession ? session?.guid : '') || process.env.KUGOU_GUID || '',
    dfid: (useSession ? session?.dfid : '') || process.env.KUGOU_DFID || '',
    source: useSession ? 'file' : 'env',
  };
}

export function kugouSessionPath(): string {
  return SESSION_FILE;
}
