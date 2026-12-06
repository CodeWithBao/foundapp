import { jsonObject } from '../http.ts';
import type { createFirestore } from '../repositories/firestore.ts';

const base = '/api/v1/statistics';
const presenceWindow = 90;
const presenceCapacity = 10_000;
const headers = { 'cache-control': 'no-store' };
const respond = (body: object, status = 200) => Response.json(body, { status, headers });
const unavailable = () => respond({ error: 'statistics_unavailable' }, 503);

export function firestoreStatistics(now = Date.now) {
  type Firestore = ReturnType<typeof createFirestore>;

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
      if (!db) return unavailable();
      const result = await db.transact(async transaction => {
        const [marker, aggregate] = await Promise.all([
          db.get('migration_manifests', 'statistics-v1', transaction),
          db.get('statistics_aggregates', 'public-v1', transaction),
        ]);
        const m = marker?.fields, a = aggregate?.fields;
        const integer = (field: unknown) => field && typeof field === 'object' && 'integerValue' in field
          && typeof field.integerValue === 'string' && /^(0|[1-9]\d*)$/.test(field.integerValue) ? Number(field.integerValue) : NaN;
        const string = (field: unknown) => field && typeof field === 'object' && 'stringValue' in field ? field.stringValue : null;
        const boolean = (field: unknown) => field && typeof field === 'object' && 'booleanValue' in field ? field.booleanValue : null;
        if (!m || !a || integer(m.version) !== 1 || boolean(m.complete) !== true || string(m.contract) !== 'statistics-normalization-v1' ||
            string(a.marker_digest) !== string(m.digest) || integer(a.version) !== 1) throw new Error('invalid statistics contract');
        const members = integer(a.members), totalItems = integer(a.total_items), returnedItems = integer(a.returned_items);
        if (![members, totalItems, returnedItems].every(Number.isSafeInteger) || returnedItems > totalItems) throw new Error('invalid statistics aggregate');
        return { result: { members, total_items: totalItems, returned_items: returnedItems }, writes: [] };
      });
      return respond(result);
    } catch {
      return unavailable();
    }
  };
}
