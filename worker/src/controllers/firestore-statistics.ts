import { jsonObject } from '../http.ts';
import type { createFirestore } from '../repositories/firestore.ts';

const base = '/api/v1/statistics';
const presenceWindow = 90;
const presenceCapacity = 10_000;
const countBudget = 5000;
const headers = { 'cache-control': 'no-store' };
const respond = (body: object, status = 200) => Response.json(body, { status, headers });
const unavailable = () => respond({ error: 'statistics_unavailable' }, 503);

export function firestoreStatistics(now = Date.now) {
  type Firestore = ReturnType<typeof createFirestore>;
  type Counts = { members: number; total_posts: number; returned_posts: number; returned_post_rate: number | null; updated_at: string };
  let cached: { db: Firestore; count: Counts; expires: number } | undefined;

  async function counts(db: Firestore, ms: number): Promise<Counts> {
    if (cached?.db === db && cached.expires > ms) return cached.count;
    const count = await db.transact(async transaction => {
      const visible = [{ field: 'deleted_at', isNull: true }, { field: 'is_hidden', equal: { booleanValue: false } }] as const;
      const [members, total, returned] = await Promise.all([
        db.count('users', [{ field: 'deleted_at', isNull: true }], countBudget + 1, transaction),
        db.count('items', visible, countBudget + 1, transaction),
        db.count('items', [...visible, { field: 'status', equal: { stringValue: 'RETURNED' } }], countBudget + 1, transaction),
      ]);
      if ([members, total, returned].some(value => value > countBudget) || returned > total) throw new Error('Statistics budget exceeded');
      return { result: { members, total_posts: total, returned_posts: returned, returned_post_rate: total ? returned * 100 / total : null,
        updated_at: new Date(ms).toISOString() }, writes: [] };
    });
    cached = { db, count, expires: ms + 30_000 };
    return count;
  }

  return async (request: Request, path: string, db: Firestore, media?: D1Database) => {
    const pulse = request.method === 'POST' && path === `${base}/heartbeat`;
    if (!pulse && (request.method !== 'GET' || path !== base)) return undefined;
    if (!media) return unavailable();
    const ms = now(), second = Math.floor(ms / 1000), cutoff = second - presenceWindow;
    try {
      const rate = await media.prepare(`INSERT INTO preview_statistics_rate (id, window_start, hits) VALUES (1, ?, 1)
        ON CONFLICT(id) DO UPDATE SET window_start = excluded.window_start,
          hits = CASE WHEN window_start = excluded.window_start THEN hits + 1 ELSE 1 END
        WHERE window_start < excluded.window_start OR (window_start = excluded.window_start AND hits < 100)
        RETURNING hits`).bind(second).first<number>('hits');
      if (rate === null) return Response.json({ error: 'statistics_busy' }, { status: 429, headers: { ...headers, 'retry-after': '1' } });
      if (!Number.isInteger(rate) || rate < 1 || rate > 100) return unavailable();
      if (pulse) {
        const payload = await jsonObject(request, 128).catch(() => null);
        const id = payload?.session_id;
        if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return respond({ error: 'invalid_session_id' }, 400);
        const results = await media.batch([
          media.prepare('DELETE FROM preview_presence WHERE seen_at <= ?').bind(cutoff),
          media.prepare(`INSERT INTO preview_presence (session_id, seen_at)
            SELECT ?, ? WHERE EXISTS(SELECT 1 FROM preview_presence WHERE session_id = ?)
              OR (SELECT COUNT(*) FROM preview_presence) < ?
            ON CONFLICT(session_id) DO UPDATE SET seen_at = excluded.seen_at
            WHERE preview_presence.seen_at <= excluded.seen_at - 10`).bind(id, second, id, presenceCapacity),
          media.prepare(`SELECT COUNT(*) AS active_sessions,
            EXISTS(SELECT 1 FROM preview_presence WHERE session_id = ? AND seen_at > ?) AS live
            FROM preview_presence WHERE seen_at > ?`).bind(id, cutoff, cutoff),
        ]);
        if (results.some(result => !result.success)) return unavailable();
        const row = results[2]?.results[0] as { active_sessions?: number; live?: number } | undefined;
        if (!row || !Number.isSafeInteger(row.active_sessions) || ![0, 1].includes(row.live ?? -1)) return unavailable();
        if (row.live === 0) return respond({ error: 'presence_capacity' }, 503);
        return respond({ active_sessions: row.active_sessions, window_seconds: presenceWindow });
      }
      const [count, active] = await Promise.all([counts(db, ms), media.prepare('SELECT COUNT(*) AS active FROM preview_presence WHERE seen_at > ?')
        .bind(cutoff).first<number>('active')]);
      if (active === null || !Number.isSafeInteger(active) || active < 0 || active > presenceCapacity) return unavailable();
      return respond({ ...count, active_sessions: active, window_seconds: presenceWindow });
    } catch {
      return unavailable();
    }
  };
}
