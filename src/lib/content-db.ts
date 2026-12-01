import { randomUUID } from 'node:crypto';
import { getBackend, ensureSchema, closeBackend, type Backend, type Row } from './db';
import { photos as seedPhotos, type Photo, type PhotoExif, type PhotoSeries } from '../data/photos';
import { essays as seedEssays, type Essay } from '../data/essays';
import { books as seedBooks, type Book } from '../data/books';
import { albums as seedAlbums, tracks as seedTracks, type Album, type Track } from '../data/music';
import { quotes as seedQuotes, type Quote } from '../data/quotes';
import { friendLinks as seedLinks, type FriendLink } from '../data/links';

/**
 * 内容数据库：本地为单文件 SQLite（.data/content.sqlite 或 CONTENT_DB），
 * 云上（Vercel）为 Turso 远程库（TURSO_DATABASE_URL）。全部读写走统一后端。
 */

const DB_KEY = 'content';
const DB_FILE = () => process.env.CONTENT_DB ?? './.data/content.sqlite';

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS content_records (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    data TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (type, slug)
  )`,
  `CREATE INDEX IF NOT EXISTS content_records_type_idx ON content_records (type, sort_order)`,
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    src TEXT NOT NULL,
    alt TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 1200,
    height INTEGER NOT NULL DEFAULT 800,
    series TEXT NOT NULL,
    taken_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    badge TEXT NOT NULL DEFAULT '',
    exif TEXT NOT NULL DEFAULT '{}',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

let instance: Backend | null = null;
let schemaReady: Promise<void> | null = null;

export type PhotoRecord = Photo & {
  id: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type RecordType = 'essays' | 'books' | 'albums' | 'tracks' | 'quotes' | 'links';

export type ContentRecord = {
  id: string;
  type: RecordType;
  slug: string;
  title: string;
  data: Record<string, unknown>;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type PhotoInput = {
  slug: string;
  title: string;
  src: string;
  alt: string;
  width: number;
  height: number;
  series: PhotoSeries;
  takenAt: string;
  note: string;
  badge: string;
  exif?: PhotoExif;
  sortOrder?: number;
};

/** 本地打开时执行（PRAGMA、建表）；云端后端没有同步句柄，靠 SCHEMA 幂等建表。 */
function localSetup(db: { exec: (sql: string) => void }): void {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
}

export async function db(): Promise<Backend> {
  if (instance) {
    await schemaReady;
    return instance;
  }

  const backend = getBackend(DB_KEY, DB_FILE(), {
    schema: SCHEMA,
    setup: localSetup,
  });

  instance = backend;
  schemaReady = ensureSchema(backend, SCHEMA);
  await schemaReady;

  // 首连时播种（本地首连即同步播种；云端在 ensureSchema 之后播种）。
  await seedOnceAndRecords(backend);

  return instance;
}

/** 测试或进程优雅退出时释放 SQLite 句柄。 */
export async function closeContentDb(): Promise<void> {
  if (instance) {
    await closeBackend(DB_KEY);
    instance = null;
    schemaReady = null;
  }
}

type SeedManifest = { version: 1; slugs: string[] };

async function readSeedManifest(
  backend: Backend,
  key: string,
): Promise<{ exists: boolean; slugs: Set<string> | null }> {
  const { rows } = await backend.exec('SELECT value FROM settings WHERE key = ?', [key]);
  const row = rows[0] as { value?: string } | undefined;
  if (!row || row.value === undefined) return { exists: false, slugs: null };
  try {
    const parsed = JSON.parse(row.value) as Partial<SeedManifest>;
    if (Array.isArray(parsed.slugs)) {
      return { exists: true, slugs: new Set(parsed.slugs.filter((slug): slug is string => typeof slug === 'string')) };
    }
  } catch {
    // 旧版本存的是时间戳；按“已播种”处理，避免把后台删掉的种子又插回来。
  }
  return { exists: true, slugs: null };
}

async function writeSeedManifest(backend: Backend, key: string, slugs: Set<string>): Promise<void> {
  const manifest: SeedManifest = { version: 1, slugs: [...slugs] };
  await backend.exec('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(manifest)]);
}

async function seedPhotosOnce(backend: Backend): Promise<void> {
  const key = 'photos_seeded';
  const state = await readSeedManifest(backend, key);
  const seeded = state.slugs ?? new Set<string>();

  // 旧时间戳标记只升级格式，不重新插入，避免恢复已删除的照片。
  if (state.exists && state.slugs === null) {
    await writeSeedManifest(backend, key, new Set(seedPhotos.map((photo) => photo.slug)));
    return;
  }

  const now = new Date().toISOString();
  let changed = !state.exists;
  for (let index = 0; index < seedPhotos.length; index++) {
    const photo = seedPhotos[index];
    if (seeded.has(photo.slug)) continue;
    const id = randomUUID();
    await backend.exec(
      `INSERT OR IGNORE INTO photos
        (id, slug, title, src, alt, width, height, series, taken_at, note, badge, exif, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        photo.slug,
        photo.title,
        photo.src,
        photo.alt,
        photo.width,
        photo.height,
        photo.series,
        photo.takenAt,
        photo.note,
        photo.badge,
        JSON.stringify(photo.exif ?? {}),
        index,
        now,
        now,
      ],
    );
    seeded.add(photo.slug);
    changed = true;
  }
  if (changed) await writeSeedManifest(backend, key, seeded);
}

type SeedEntry = { slug: string; title: string; data: Record<string, unknown> };

async function seedRecords(backend: Backend): Promise<void> {
  const now = new Date().toISOString();

  const groups: Array<[RecordType, SeedEntry[]]> = [
    [
      'essays',
      seedEssays.map((essay) => ({
        slug: essay.slug,
        title: essay.title,
        data: essay as unknown as Record<string, unknown>,
      })),
    ],
    [
      'books',
      seedBooks.map((book) => ({
        slug: book.slug,
        title: book.title,
        data: book as unknown as Record<string, unknown>,
      })),
    ],
    [
      'albums',
      seedAlbums.map((album) => ({
        slug: album.slug,
        title: album.title,
        data: album as unknown as Record<string, unknown>,
      })),
    ],
    [
      'tracks',
      seedTracks.map((track) => ({
        slug: track.slug,
        title: track.title,
        data: track as unknown as Record<string, unknown>,
      })),
    ],
    [
      'quotes',
      seedQuotes.map((quote) => ({
        slug: quote.id,
        title: quote.text,
        data: quote as unknown as Record<string, unknown>,
      })),
    ],
    [
      'links',
      seedLinks.map((link) => ({
        slug: link.slug,
        title: link.title,
        data: link as unknown as Record<string, unknown>,
      })),
    ],
  ];

  for (const [type, entries] of groups) {
    const flag = `records_seeded_${type}`;
    const state = await readSeedManifest(backend, flag);
    const seeded = state.slugs ?? new Set<string>();

    // 旧时间戳标记只升级格式，不重新插入，避免恢复后台已删除的种子记录。
    if (state.exists && state.slugs === null) {
      await writeSeedManifest(backend, flag, new Set(entries.map((entry) => entry.slug)));
      continue;
    }

    let changed = !state.exists;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (seeded.has(entry.slug)) continue;
      const id = randomUUID();
      await backend.exec(
        `INSERT OR IGNORE INTO content_records (id, type, slug, title, data, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, type, entry.slug, entry.title, JSON.stringify(entry.data), index, now, now],
      );
      seeded.add(entry.slug);
      changed = true;
    }
    if (changed) await writeSeedManifest(backend, flag, seeded);
  }
}

function seedOnceAndRecords(backend: Backend): Promise<void> {
  return (async () => {
    await seedPhotosOnce(backend);
    await seedRecords(backend);
  })();
}

function parseExif(value: string): PhotoExif | undefined {
  try {
    const parsed = JSON.parse(value) as PhotoExif;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toRecord(row: Row): PhotoRecord {
  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    src: String(row.src),
    alt: String(row.alt),
    width: Number(row.width),
    height: Number(row.height),
    series: String(row.series) as PhotoSeries,
    takenAt: String(row.taken_at),
    note: String(row.note ?? ''),
    badge: String(row.badge ?? ''),
    exif: parseExif(String(row.exif ?? '{}')),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listPhotoRecords(): Promise<PhotoRecord[]> {
  const backend = await db();
  const { rows } = await backend.exec(
    'SELECT * FROM photos ORDER BY sort_order ASC, taken_at DESC, created_at ASC',
    [],
  );
  return rows.map(toRecord);
}

export async function listPhotos(): Promise<Photo[]> {
  const records = await listPhotoRecords();
  return records.map(({ id, sortOrder, createdAt, updatedAt, ...photo }) => photo);
}

export async function getPhotoRecord(id: string): Promise<PhotoRecord | null> {
  const backend = await db();
  const { rows } = await backend.exec('SELECT * FROM photos WHERE id = ?', [id]);
  return rows.length > 0 ? toRecord(rows[0]) : null;
}

export async function getPhotoBySlug(slug: string): Promise<PhotoRecord | null> {
  const backend = await db();
  const { rows } = await backend.exec('SELECT * FROM photos WHERE slug = ?', [slug]);
  return rows.length > 0 ? toRecord(rows[0]) : null;
}

export async function createPhoto(input: PhotoInput): Promise<PhotoRecord> {
  const backend = await db();
  const now = new Date().toISOString();
  const id = randomUUID();
  let sortOrder = input.sortOrder;
  if (typeof sortOrder !== 'number') {
    const { rows } = await backend.exec('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM photos', []);
    sortOrder = Number(rows[0]?.next ?? 0);
  }

  await backend.exec(
    `INSERT INTO photos
      (id, slug, title, src, alt, width, height, series, taken_at, note, badge, exif, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.slug,
      input.title,
      input.src,
      input.alt,
      input.width,
      input.height,
      input.series,
      input.takenAt,
      input.note,
      input.badge,
      JSON.stringify(input.exif ?? {}),
      sortOrder,
      now,
      now,
    ],
  );

  return (await getPhotoRecord(id))!;
}

export async function updatePhoto(id: string, input: PhotoInput): Promise<PhotoRecord | null> {
  const backend = await db();
  const existing = await getPhotoRecord(id);
  if (!existing) return null;
  const now = new Date().toISOString();

  await backend.exec(
    `UPDATE photos SET
      slug = ?, title = ?, src = ?, alt = ?, width = ?, height = ?, series = ?,
      taken_at = ?, note = ?, badge = ?, exif = ?, sort_order = ?, updated_at = ?
     WHERE id = ?`,
    [
      input.slug,
      input.title,
      input.src,
      input.alt,
      input.width,
      input.height,
      input.series,
      input.takenAt,
      input.note,
      input.badge,
      JSON.stringify(input.exif ?? {}),
      input.sortOrder ?? existing.sortOrder,
      now,
      id,
    ],
  );

  return getPhotoRecord(id);
}

export async function deletePhoto(id: string): Promise<boolean> {
  const backend = await db();
  const { changes } = await backend.exec('DELETE FROM photos WHERE id = ?', [id]);
  return changes > 0;
}

function rowToRecord(row: Row): ContentRecord {
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.data ?? '{}')) as unknown;
    data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  return {
    id: String(row.id),
    type: String(row.type) as RecordType,
    slug: String(row.slug),
    title: String(row.title),
    data,
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listContentRecords(type: RecordType): Promise<ContentRecord[]> {
  const backend = await db();
  const { rows } = await backend.exec(
    'SELECT * FROM content_records WHERE type = ? ORDER BY sort_order ASC, created_at ASC',
    [type],
  );
  return rows.map(rowToRecord);
}

export async function getContentRecord(type: RecordType, id: string): Promise<ContentRecord | null> {
  const backend = await db();
  const { rows } = await backend.exec('SELECT * FROM content_records WHERE type = ? AND id = ?', [type, id]);
  return rows.length > 0 ? rowToRecord(rows[0]) : null;
}

export async function getContentRecordBySlug(type: RecordType, slug: string): Promise<ContentRecord | null> {
  const backend = await db();
  const { rows } = await backend.exec('SELECT * FROM content_records WHERE type = ? AND slug = ?', [type, slug]);
  return rows.length > 0 ? rowToRecord(rows[0]) : null;
}

export async function createContentRecord(
  type: RecordType,
  entry: { slug: string; title: string; data: Record<string, unknown>; sortOrder?: number },
): Promise<ContentRecord> {
  const backend = await db();
  const now = new Date().toISOString();
  const id = randomUUID();
  let sortOrder = entry.sortOrder;
  if (typeof sortOrder !== 'number') {
    const { rows } = await backend.exec(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM content_records WHERE type = ?',
      [type],
    );
    sortOrder = Number(rows[0]?.next ?? 0);
  }

  await backend.exec(
    `INSERT INTO content_records (id, type, slug, title, data, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, type, entry.slug, entry.title, JSON.stringify(entry.data), sortOrder, now, now],
  );

  return (await getContentRecord(type, id))!;
}

export async function updateContentRecord(
  type: RecordType,
  id: string,
  entry: { slug: string; title: string; data: Record<string, unknown>; sortOrder?: number },
): Promise<ContentRecord | null> {
  const backend = await db();
  const existing = await getContentRecord(type, id);
  if (!existing) return null;
  const now = new Date().toISOString();

  await backend.exec(
    `UPDATE content_records SET slug = ?, title = ?, data = ?, sort_order = ?, updated_at = ?
     WHERE type = ? AND id = ?`,
    [entry.slug, entry.title, JSON.stringify(entry.data), entry.sortOrder ?? existing.sortOrder, now, type, id],
  );

  return getContentRecord(type, id);
}

export async function deleteContentRecord(type: RecordType, id: string): Promise<boolean> {
  const backend = await db();
  const { changes } = await backend.exec('DELETE FROM content_records WHERE type = ? AND id = ?', [type, id]);
  return changes > 0;
}

export async function listEssays(): Promise<Essay[]> {
  const records = await listContentRecords('essays');
  return records.map((record) => record.data as unknown as Essay).sort((a, b) => b.date.localeCompare(a.date));
}

export async function getEssayBySlug(slug: string): Promise<Essay | null> {
  const record = await getContentRecordBySlug('essays', slug);
  return record ? (record.data as unknown as Essay) : null;
}

export async function listBooks(): Promise<Book[]> {
  const records = await listContentRecords('books');
  return records.map((record) => record.data as unknown as Book);
}

export async function listAlbums(): Promise<Album[]> {
  const records = await listContentRecords('albums');
  return records.map((record) => record.data as unknown as Album);
}

export async function listTracks(): Promise<Track[]> {
  const records = await listContentRecords('tracks');
  return records.map((record) => record.data as unknown as Track);
}

export async function listQuotes(): Promise<Quote[]> {
  const records = await listContentRecords('quotes');
  return records.map((record) => record.data as unknown as Quote);
}

export async function listLinks(): Promise<FriendLink[]> {
  const records = await listContentRecords('links');
  return records.map((record) => record.data as unknown as FriendLink);
}

/** 首页/专辑精选曲目的白名单：来自后台的 tracks 表（含 kugou 元数据）。 */
export async function findCuratedTrack(hash: string): Promise<Track | null> {
  const normalized = hash.toLowerCase();
  const tracks = await listTracks();
  for (const track of tracks) {
    if (track.kugou?.hash.toLowerCase() === normalized) return track;
  }
  return null;
}
