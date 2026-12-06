import { HttpError, jsonObject, success } from '../http.ts';
import type { Role } from '../security/permissions.ts';
import { takeRateLimit } from '../security/rate-limit.ts';
import { InsightsService } from '../services/insights.ts';

function itemId(segment: string) {
  let value = '';
  try { value = decodeURIComponent(segment); } catch { /* invalid path encoding */ }
  const id = Number(value);
  if (!/^\d+$/.test(value) || /\s/.test(value) || id > 0xffff_ffff) {
    throw new HttpError(400, 'INVALID_ITEM_ID', 'Invalid item ID');
  }
  return id;
}

async function matchResponse(load: () => Promise<unknown>, message: string) {
  try {
    return success(await load(), 200, message);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // Storage failure is inconclusive, unlike a successful search yielding [].
    throw new HttpError(503, 'MATCHES_UNAVAILABLE', 'Cannot load matches');
  }
}

export async function handleInsights(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<{ id: number; role: Role }>,
): Promise<Response | undefined> {
  const heartbeat = request.method === 'POST' && path === '/api/v1/statistics/heartbeat';
  if (request.method !== 'GET' && !heartbeat) return undefined;
  const item = /^\/api\/v1\/matches\/item\/([^/]+)$/.exec(path);
  const service = new InsightsService(db);
  if (path === '/api/v1/matches/user') {
    const actor = await authenticate();
    return matchResponse(() => service.userMatches(actor.id), 'Matches retrieved successfully');
  }
  if (item) {
    const actor = await authenticate();
    const id = itemId(item[1]);
    return matchResponse(() => service.itemMatches(id, actor.id), 'Item matches retrieved successfully');
  }
  if (path === '/api/v1/statistics' || heartbeat) {
    // Preserve the legacy raw JSON read by the anonymous polling client.
    const headers = { 'cache-control': 'no-store' };
    try {
      await takeRateLimit(db, 'statistics:public', 100, 1);
      if (heartbeat) {
        const body = await jsonObject(request, 128).catch(() => null);
        return Response.json(await service.heartbeat(body?.session_id), { headers });
      }
      return Response.json(await service.publicStatistics(), { headers });
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 429) {
          return Response.json({ error: 'statistics_busy' }, { status: 429, headers: { ...headers, 'retry-after': '1' } });
        }
        return Response.json({ error: error.code }, { status: error.status, headers });
      }
      return Response.json({ error: 'statistics_unavailable' }, { status: 503, headers });
    }
  }
  return undefined;
}
