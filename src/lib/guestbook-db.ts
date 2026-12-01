import { getBackend, ensureSchema, type Backend } from './db';

/**
 * 留言数据库：本地为单文件 SQLite（.data/guestbook.sqlite 或 GUESTBOOK_DB），
 * 云上（Vercel）为 Turso 远程库（TURSO_DATABASE_URL）。全部读写走统一后端。
 */

const DB_KEY = 'guestbook';
const DB_FILE = () => process.env.GUESTBOOK_DB ?? './.data/guestbook.sqlite';

const SCHEMA: string[] = [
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

let instance: Backend | null = null;
let schemaReady: Promise<void> | null = null;

export type LetterStatus = 'pending' | 'approved' | 'hidden';

/** 公开列表返回的字段：不含 ip_hash、is_private 等后台信息。 */
export type PublicLetter = {
  id: string;
  name: string;
  station: string;
  message: string;
  tag: string;
  reply: string;
  replied_at: string | null;
  created_at: string;
};

/** 管理端列表返回的字段：含私密标记与审核状态，但同样不含 ip_hash。 */
export type AdminLetter = PublicLetter & {
  is_private: number;
  status: LetterStatus;
};

export type LetterCounts = {
  total: number;
  approved: number;
  pending: number;
  hidden: number;
  replied: number;
  /** 公开可见（approved 且非私密）的留言数，前台「累计收到」用它 */
  publicTotal: number;
  /** 公开可见且已有房主回复的条数，回复率用它 */
  publicReplied: number;
};

export type UpdateLetterPatch = {
  status?: LetterStatus;
  reply?: string;
};

const LETTER_STATUSES: readonly LetterStatus[] = ['pending', 'approved', 'hidden'];

export function isLetterStatus(value: unknown): value is LetterStatus {
  return typeof value === 'string' && (LETTER_STATUSES as readonly string[]).includes(value);
}

export async function getDb(): Promise<Backend> {
  if (instance) {
    await schemaReady;
    return instance;
  }

  const backend = getBackend(DB_KEY, DB_FILE(), {
    schema: SCHEMA,
    setup(db) {
      // 与原版一致：打开即设 WAL / busy_timeout / foreign_keys。
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA foreign_keys = ON');
      // 本地旧库迁移：PRAGMA 查列，缺 reply/replied_at 才补（与旧版一致）。
      try {
        const rows = db.prepare(`PRAGMA table_info(letters)`).all() as unknown as { name: string }[];
        const columns = new Set(rows.map((row) => row.name));
        if (!columns.has('reply')) {
          db.exec(`ALTER TABLE letters ADD COLUMN reply TEXT NOT NULL DEFAULT ''`);
        }
        if (!columns.has('replied_at')) {
          db.exec(`ALTER TABLE letters ADD COLUMN replied_at TEXT`);
        }
      } catch {
        // 表还没建（首次），schema 会负责建表；无迁移可做。
      }
    },
  });

  instance = backend;
  schemaReady = ensureSchema(backend, SCHEMA);
  await schemaReady;
  return instance;
}

export async function listPublicLetters(limit = 60): Promise<{ messages: PublicLetter[]; total: number }> {
  const db = await getDb();
  const { rows } = await db.exec(
    `SELECT id, name, station, message, tag, reply, replied_at, created_at
       FROM letters
      WHERE status = 'approved' AND is_private = 0
      ORDER BY created_at DESC
      LIMIT ?`,
    [limit],
  );
  const messages = rows as unknown as PublicLetter[];

  const totalRow = await db.exec(
    `SELECT COUNT(*) AS total
       FROM letters
      WHERE status = 'approved' AND is_private = 0`,
    [],
  );
  const total = Number(totalRow.rows[0]?.total ?? 0);

  return { messages, total };
}

export async function getLetterCounts(): Promise<LetterCounts> {
  const db = await getDb();
  const { rows } = await db.exec('SELECT status, COUNT(*) AS count FROM letters GROUP BY status', []);

  const counts: LetterCounts = {
    total: 0,
    approved: 0,
    pending: 0,
    hidden: 0,
    replied: 0,
    publicTotal: 0,
    publicReplied: 0,
  };

  for (const row of rows) {
    const count = Number(row.count);
    counts.total += count;
    if (row.status === 'approved') counts.approved = count;
    else if (row.status === 'pending') counts.pending = count;
    else if (row.status === 'hidden') counts.hidden = count;
  }

  const repliedRow = await db.exec("SELECT COUNT(*) AS count FROM letters WHERE reply <> ''", []);
  counts.replied = Number(repliedRow.rows[0]?.count ?? 0);

  const publicRow = await db.exec(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN reply <> '' THEN 1 ELSE 0 END), 0) AS replied
       FROM letters
      WHERE status = 'approved' AND is_private = 0`,
    [],
  );
  counts.publicTotal = Number(publicRow.rows[0]?.total ?? 0);
  counts.publicReplied = Number(publicRow.rows[0]?.replied ?? 0);

  return counts;
}

export async function listAdminLetters(
  status: LetterStatus | 'all' = 'all',
  limit = 200,
): Promise<{ letters: AdminLetter[]; counts: LetterCounts }> {
  const db = await getDb();
  const where = status === 'all' ? '' : 'WHERE status = ?';
  const params: (string | number)[] = status === 'all' ? [limit] : [status, limit];

  const { rows } = await db.exec(
    `SELECT id, name, station, message, tag, is_private, status,
            reply, replied_at, created_at
       FROM letters
       ${where}
      ORDER BY created_at DESC
      LIMIT ?`,
    params,
  );

  return { letters: rows as unknown as AdminLetter[], counts: await getLetterCounts() };
}

export async function getAdminLetter(id: string): Promise<AdminLetter | null> {
  const db = await getDb();
  const { rows } = await db.exec(
    `SELECT id, name, station, message, tag, is_private, status,
            reply, replied_at, created_at
       FROM letters
      WHERE id = ?`,
    [id],
  );
  return (rows[0] as unknown as AdminLetter | undefined) ?? null;
}

export async function listLettersForExport(): Promise<AdminLetter[]> {
  const db = await getDb();
  const { rows } = await db.exec(
    `SELECT id, name, station, message, tag, is_private, status,
            reply, replied_at, created_at
       FROM letters
      ORDER BY created_at ASC`,
    [],
  );
  return rows as unknown as AdminLetter[];
}

/**
 * 更新审核状态 / 房主回复。
 * 写回复时同步写 replied_at；把回复清空则把 replied_at 置空。
 */
export async function updateAdminLetter(id: string, patch: UpdateLetterPatch): Promise<AdminLetter | null> {
  const db = await getDb();
  if (!(await getAdminLetter(id))) return null;

  const assignments: string[] = [];
  const values: (string | null)[] = [];

  if (patch.status !== undefined) {
    assignments.push('status = ?');
    values.push(patch.status);
  }

  if (patch.reply !== undefined) {
    assignments.push('reply = ?');
    values.push(patch.reply);
    assignments.push('replied_at = ?');
    values.push(patch.reply === '' ? null : new Date().toISOString());
  }

  if (assignments.length === 0) return getAdminLetter(id);

  await db.exec(`UPDATE letters SET ${assignments.join(', ')} WHERE id = ?`, [...values, id]);
  return getAdminLetter(id);
}

/** 永久删除一条留言（公开/悄悄话都适用），用于清理垃圾或测试内容。 */
export async function deleteAdminLetter(id: string): Promise<boolean> {
  const db = await getDb();
  const { changes } = await db.exec('DELETE FROM letters WHERE id = ?', [id]);
  return changes > 0;
}

export async function secondsSinceLastPost(ipHash: string): Promise<number | null> {
  const db = await getDb();
  const { rows } = await db.exec('SELECT last_at FROM rate_limits WHERE ip_hash = ?', [ipHash]);
  const row = rows[0] as { last_at?: number } | undefined;
  if (!row || row.last_at === undefined) return null;
  return Math.floor(Date.now() / 1000) - Number(row.last_at);
}

export async function insertLetter(input: {
  id: string;
  name: string;
  station: string;
  message: string;
  tag: string;
  isPrivate: boolean;
  ipHash: string;
  createdAt: string;
}): Promise<void> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);

  await db.transaction([
    {
      sql: `INSERT INTO rate_limits (ip_hash, last_at)
            VALUES (?, ?)
            ON CONFLICT(ip_hash) DO UPDATE SET last_at = excluded.last_at`,
      params: [input.ipHash, now],
    },
    // 顺手清理一天前的限流记录，避免表无限增长
    { sql: 'DELETE FROM rate_limits WHERE last_at < ?', params: [now - 86400] },
    {
      sql: `INSERT INTO letters
        (id, name, station, message, tag, is_private, status, ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        input.id,
        input.name,
        input.station,
        input.message,
        input.tag,
        input.isPrivate ? 1 : 0,
        input.isPrivate ? 'pending' : 'approved',
        input.ipHash,
        input.createdAt,
      ],
    },
  ]);
}
