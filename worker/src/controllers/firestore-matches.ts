import { HttpError, success } from '../http.ts';
import { firestoreAccounts } from '../repositories/firestore-accounts.ts';
import { firestoreItems } from '../repositories/firestore-items.ts';
import type { createFirestore } from '../repositories/firestore.ts';
import type { MatchItemRow } from '../repositories/insights.ts';
import type { Identity } from '../security/firebase.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { explain, features } from '../services/insights.ts';

type Item = NonNullable<Awaited<ReturnType<ReturnType<typeof firestoreItems>['matchItem']>>>;

function scoreItem(item: Item): MatchItemRow {
  return { ...item, type: item.type as 'LOST' | 'FOUND', is_hidden: Number(item.is_hidden), is_locked: Number(item.is_locked),
    category_json: '{}', location_json: '{}', user_json: '{}', images_json: '[]' };
}

function publicItem(item: Awaited<ReturnType<ReturnType<typeof firestoreItems>['matchRelations']>>[number]) {
  const { user, ...rest } = item;
  return { ...rest, distinct_features: '', image_fingerprint: '', current_storage_location: '', custody_status: '',
    user: { id: user.id, name: user.name, role: user.role, avatar: user.avatar, avatar_url: user.avatar_url } };
}

export async function handleFirestoreMatches(
  request: Request, path: string, db: ReturnType<typeof createFirestore>, identify?: () => Promise<Identity>,
): Promise<Response | undefined> {
  if (request.method !== 'GET') return;
  const itemRoute = /^\/api\/v1\/matches\/item\/([^/]+)$/.exec(path);
  if (path !== '/api/v1/matches/user' && !itemRoute) return;
  if (!identify) throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ.');
  const actor = await requireFirestoreAccount(firestoreAccounts(db), await identify());
  let id = 0;
  if (itemRoute) {
    let segment = '';
    try { segment = decodeURIComponent(itemRoute[1]); } catch { /* invalid path */ }
    id = Number(segment);
    if (!/^\d+$/.test(segment) || id > 0xffff_ffff) throw new HttpError(400, 'INVALID_ITEM_ID', 'Invalid item ID');
  }
  try {
    const repo = firestoreItems(db);
    const source = itemRoute ? await repo.matchItem(id, actor.id) : null;
    if (itemRoute && !source) throw new HttpError(404, 'MATCH_ITEM_NOT_FOUND', 'Item not available for matching');
    const sources = source ? [source] : await repo.matchCandidates('LOST', actor.id);
    if (!sources.length) {
      const response = success([], 200, 'Matches retrieved successfully');
      response.headers.set('Cache-Control', 'private, no-store');
      response.headers.append('Vary', 'Authorization');
      return response;
    }
    const opponents = await repo.matchCandidates(source?.type === 'FOUND' ? 'LOST' : 'FOUND');
    const now = new Date().toISOString();
    const rows = sources.flatMap(first => opponents.map(second => {
      const lost = first.type === 'LOST' ? first : second;
      const found = first.type === 'FOUND' ? first : second;
      return { lost, found, ...explain(features(scoreItem(lost)), features(scoreItem(found))) };
    })).filter(row => row.score >= 35);
    rows.sort((a, b) => b.score - a.score);
    const selected = rows.slice(0, 100);
    const unique = new Map<number, Item>();
    for (const row of selected) { unique.set(row.lost.id, row.lost); unique.set(row.found.id, row.found); }
    const projected = new Map((await repo.matchRelations([...unique.values()])).map(item => [item.id, publicItem(item)]));
    const data = selected.map(({ lost, found, ...score }) => ({ matchId: 0, lostItem: projected.get(lost.id),
      foundItem: projected.get(found.id), ...score, matchedAt: now }));
    const response = success(data, 200, itemRoute ? 'Item matches retrieved successfully' : 'Matches retrieved successfully');
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.append('Vary', 'Authorization');
    return response;
  } catch (error) {
    if (error instanceof HttpError && error.code !== 'FIRESTORE_ITEM_READ_LIMIT') throw error;
    throw new HttpError(503, 'MATCHES_UNAVAILABLE', 'Cannot load matches');
  }
}
