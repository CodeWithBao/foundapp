import { HttpError, failure, jsonObject } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';

const windowSeconds = 90;
const maxSessions = 10_000;

async function takePublicQuota(db: PostgresDatabase, request: Request) {
  const key = request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
  const result = await db.query<{ hits: number }>(`INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, $2, 1)
    ON CONFLICT (key) DO UPDATE SET window_start = CASE WHEN rate_limits.window_start <= $2 - 60000 THEN $2 ELSE rate_limits.window_start END,
      hits = CASE WHEN rate_limits.window_start <= $2 - 60000 THEN 1 ELSE rate_limits.hits + 1 END RETURNING hits`, [`statistics:${key}`, Date.now()]);
  if (Number(result.rows[0]?.hits ?? 101) > 100) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh.');
}

export async function handlePostgresInsights(request: Request, path: string, db: PostgresDatabase) {
  const heartbeat = request.method === 'POST' && path === '/api/v1/statistics/heartbeat';
  if (path !== '/api/v1/statistics' && !heartbeat) return undefined;
  try {
    await takePublicQuota(db, request);
    if (path === '/api/v1/statistics' && request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
    if (heartbeat) {
      const body = await jsonObject(request, 128);
      const session = body.session_id;
      if (typeof session !== 'string' || !/^[0-9a-f]{32}$/.test(session)) throw new HttpError(400, 'invalid_session_id', 'Invalid anonymous session ID');
      const active = await db.transaction(async tx => {
        await tx.query("DELETE FROM site_presence WHERE seen_at <= NOW() - INTERVAL '90 seconds'");
        const updated = await tx.query(`INSERT INTO site_presence (session_id, seen_at) SELECT $1, NOW() WHERE EXISTS (SELECT 1 FROM site_presence WHERE session_id = $1) OR (SELECT COUNT(*) FROM site_presence) < $2 ON CONFLICT (session_id) DO UPDATE SET seen_at = EXCLUDED.seen_at RETURNING session_id`, [session, maxSessions]);
        const count = await tx.query<{ active_sessions: string }>("SELECT COUNT(*)::text AS active_sessions FROM site_presence WHERE seen_at > NOW() - INTERVAL '90 seconds'");
        if (!updated.rows[0]) throw new HttpError(503, 'presence_capacity', 'Anonymous presence capacity reached');
        return Number(count.rows[0]?.active_sessions ?? 0);
      });
      return Response.json({ active_sessions: active, window_seconds: windowSeconds }, { headers: { 'cache-control': 'no-store' } });
    }
    const counts = await db.query<{ members: string; total_posts: string; returned_posts: string; active_sessions: string }>(`SELECT
      (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL)::text AS members,
      COUNT(*) FILTER (WHERE i.deleted_at IS NULL AND i.is_hidden = FALSE)::text AS total_posts,
      COUNT(*) FILTER (WHERE i.deleted_at IS NULL AND i.is_hidden = FALSE AND i.status = 'RETURNED')::text AS returned_posts,
      (SELECT COUNT(*) FROM site_presence WHERE seen_at > NOW() - INTERVAL '90 seconds')::text AS active_sessions
      FROM items i`);
    const row = counts.rows[0];
    if (!row) throw new HttpError(503, 'statistics_unavailable', 'Statistics unavailable');
    const totalPosts = Number(row.total_posts);
    return Response.json({ members: Number(row.members), total_posts: totalPosts, returned_posts: Number(row.returned_posts), active_sessions: Number(row.active_sessions), returned_post_rate: totalPosts ? Number(row.returned_posts) * 100 / totalPosts : null, window_seconds: windowSeconds, updated_at: new Date().toISOString() }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
