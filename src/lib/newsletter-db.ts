// 季刊订阅数据层：subscribers 表在 guestbook-db 的幂等迁移里创建，
// 这里只负责订阅相关的读写，避免两处各自 CREATE TABLE。
import { getDb } from './guestbook-db';

export type SubscriberRow = {
  email: string;
  created_at: string;
  source: string;
  confirmed: number;
};

/**
 * 幂等入库：同一个邮箱（COLLATE NOCASE）重复提交不会新增行。
 * 返回 created=false 表示这次是重复订阅。
 */
export async function addSubscriber(email: string, source = 'quarterly'): Promise<{ created: boolean }> {
  const db = await getDb();
  const { changes } = await db.exec(
    `INSERT INTO subscribers (email, created_at, source, confirmed)
     VALUES (?, ?, ?, 0)
     ON CONFLICT DO NOTHING`,
    [email, new Date().toISOString(), source],
  );

  return { created: changes > 0 };
}

export async function listSubscribers(): Promise<SubscriberRow[]> {
  const db = await getDb();
  const { rows } = await db.exec(
    'SELECT email, created_at, source, confirmed FROM subscribers ORDER BY created_at ASC',
    [],
  );
  return rows as unknown as SubscriberRow[];
}

export async function countSubscribers(): Promise<number> {
  const db = await getDb();
  const { rows } = await db.exec('SELECT COUNT(*) AS count FROM subscribers', []);
  return Number(rows[0]?.count ?? 0);
}
