import { HttpError, identifier, success } from '../http.ts';
import { firestoreAccounts } from '../repositories/firestore-accounts.ts';
import { firestoreItems, maxItemCandidates, type FirestoreItemFilters } from '../repositories/firestore-items.ts';
import { itemDateTime } from '../services/firestore-item-search.ts';
import type { createFirestore } from '../repositories/firestore.ts';
import type { Identity } from '../security/firebase.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';

const supported = new Set(['page', 'limit', 'sort', 'status', 'type', 'category_id', 'location_id', 'user_id', 'search', 'category', 'location', 'date_from']);

function invalid(key: string): never {
  throw new HttpError(400, 'INVALID_REQUEST', `Invalid ${key}`);
}

function intQuery(query: URLSearchParams, key: string, unsigned = false) {
  const value = query.get(key);
  if (!value) return 0;
  const parsed = Number(value);
  if (!(unsigned ? /^\d+$/ : /^[+-]?\d+$/).test(value) || !Number.isSafeInteger(parsed)) invalid(key);
  return parsed;
}

function listQuery(query: URLSearchParams) {
  const seen = new Set<string>();
  for (const [key, value] of query) {
    if (seen.has(key)) invalid('query parameter');
    seen.add(key);
    if (supported.has(key)) continue;
    throw new HttpError(400, 'FIRESTORE_ITEM_QUERY_UNSUPPORTED', 'This item query parameter is not supported on Firestore.');
  }
  const page = intQuery(query, 'page');
  const limit = intQuery(query, 'limit');
  const pageSize = limit > 0 ? limit : 20;
  const offset = (Math.max(page, 1) - 1) * pageSize;
  if (pageSize > 50) invalid('limit');
  if (!Number.isSafeInteger(offset) || offset > maxItemCandidates) invalid('page');
  const sort = query.get('sort') || 'newest';
  if (sort !== 'newest' && sort !== 'oldest' && sort !== 'views') invalid('sort');
  const filters: FirestoreItemFilters = {};
  for (const key of ['status', 'type'] as const) {
    const value = query.get(key) ?? '';
    if (value.length > 50 || /[\u0000-\u001f\u007f]/.test(value)) invalid(key);
    if (value) filters[key] = value;
  }
  for (const key of ['category_id', 'location_id', 'user_id'] as const) {
    const value = intQuery(query, key, true);
    if (value) filters[key] = value;
  }
  const search = query.get('search') ?? '';
  if (new TextEncoder().encode(search).length > 200 || search.includes('\0')) invalid('search');
  const category = query.get('category') ?? '';
  const location = query.get('location') ?? '';
  for (const [key, value] of [['category', category], ['location', location]] as const) {
    if (new TextEncoder().encode(value).length > 200 || /[\u0000-\u001f\u007f]/.test(value)) invalid(key);
  }
  const dateFrom = query.get('date_from') ?? '';
  if (dateFrom && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(dateFrom)
    || !Number.isFinite(itemDateTime(dateFrom)))) invalid('date_from');
  return { page, limit, pageSize, offset, sort, filters, search, category, location, dateFrom } as const;
}

export async function handleFirestoreItems(
  request: Request,
  path: string,
  db: ReturnType<typeof createFirestore>,
  identify?: () => Promise<Identity>,
): Promise<Response | undefined> {
  if (request.method !== 'GET') return;
  const own = path === '/api/v1/items/user/me';
  const contact = /^\/api\/v1\/items\/([^/]+)\/contact$/.exec(path);
  if (own || contact) {
    if (!identify) throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ.');
    const identity = await identify();
    const accounts = firestoreAccounts(db);
    const repo = firestoreItems(db);
    let response: Response;
    if (contact) {
      const id = identifier(contact[1]);
      const data = await db.transact(async tx => {
        const actor = await requireFirestoreAccount(accounts, identity, tx);
        return { result: await repo.contact(id, actor, tx), writes: [] };
      });
      response = success(data, 200, 'Item contact retrieved successfully');
    } else {
      const actor = await requireFirestoreAccount(accounts, identity);
      response = success(await repo.owned(actor), 200, 'User items retrieved successfully');
    }
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.append('Vary', 'Authorization');
    return response;
  }
  const match = /^\/api\/v1\/items(?:\/([^/]+))?$/.exec(path);
  if (!match) return;
  if (request.headers.has('authorization')) {
    if (!identify) throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ.');
    await requireFirestoreAccount(firestoreAccounts(db), await identify());
  }
  const repo = firestoreItems(db);
  if (match[1]) {
    const item = await repo.detail(identifier(match[1]));
    if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Item not found');
    // This endpoint is strictly read-only; do not increment views.
    return success(item, 200, 'Item retrieved successfully');
  }
  const { page, limit, pageSize, offset, sort, filters, search, category, location, dateFrom } = listQuery(new URL(request.url).searchParams);
  const { items, total } = await repo.list(filters, sort, pageSize, offset, { search, category, location, dateFrom });
  return success({ items, total, page, limit }, 200, 'Items retrieved successfully');
}
