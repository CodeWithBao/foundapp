import { HttpError, identifier, success } from '../http.ts';
import { firestoreAccountData, isNotificationId, maxNotifications, maxSavedItems } from '../repositories/firestore-account-data.ts';
import { firestoreAccounts } from '../repositories/firestore-accounts.ts';
import type { createFirestore } from '../repositories/firestore.ts';
import type { Identity } from '../security/firebase.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';

const notifications = '/api/v1/notifications';
const savedItems = '/api/v1/saved-items';

function invalid(message: string): never {
  throw new HttpError(400, 'INVALID_REQUEST', message);
}

function validateQuery(query: URLSearchParams, keys: readonly string[]) {
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!keys.includes(key) || seen.has(key)) invalid('Invalid query parameter');
    seen.add(key);
  }
}

function bounded(query: URLSearchParams, key: string, fallback: number, max: number) {
  const raw = query.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\+?[0-9]+$/.test(raw) || value < 1 || value > max || !Number.isSafeInteger(value)) invalid(`Invalid ${key}`);
  return value;
}

function itemId(value: string) {
  return identifier(value.replace(/^0+(?=[0-9])/, ''));
}

function savedItemIds(query: URLSearchParams) {
  const raw = query.get('ids');
  if (!raw || raw.length > maxSavedItems * 17) invalid(`ids must contain 1 to ${maxSavedItems} item IDs`);
  const parts = raw.split(',');
  if (parts.length > maxSavedItems) invalid(`At most ${maxSavedItems} item IDs`);
  return [...new Set(parts.map(part => itemId(part.trim())))];
}

export async function handleFirestoreAccountData(
  request: Request,
  path: string,
  db: ReturnType<typeof createFirestore>,
  identify?: () => Promise<Identity>,
): Promise<Response | undefined> {
  const notification = /^\/api\/v1\/notifications\/([^/]+)\/read$/.exec(path);
  const item = /^\/api\/v1\/saved-items\/([^/]+)$/.exec(path);
  const get = request.method === 'GET';
  const put = request.method === 'PUT';
  if (!(get && (path === notifications || path === savedItems || path === `${savedItems}/status`)) &&
      !(put && (notification || path === `${notifications}/read-all`)) &&
      !(item && (put || request.method === 'DELETE'))) return;

  if (!identify) throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ.');
  const identity = await identify();
  const repo = firestoreAccountData(db, async transaction => {
    // A write retries with current authority from the same transaction, rather
    // than carrying an earlier ACTIVE/role/revocation decision into the commit.
    const accounts = transaction ? firestoreAccounts({
      name: db.name, transact: db.transact, get: (collection, id) => db.get(collection, id, transaction),
    }) : firestoreAccounts(db);
    return (await requireFirestoreAccount(accounts, identity)).id;
  });

  if (get) {
    const query = new URL(request.url).searchParams;
    if (path === notifications) {
      validateQuery(query, ['limit']);
      return success(await repo.listNotifications(bounded(query, 'limit', maxNotifications, maxNotifications)), 200, 'Notifications retrieved successfully');
    }
    if (path === `${savedItems}/status`) {
      validateQuery(query, ['ids']);
      return success(await repo.savedItemStatus(savedItemIds(query)), 200, 'Saved status retrieved');
    }
    validateQuery(query, ['page', 'limit', 'type', 'status', 'search']);
    const type = query.get('type') ?? 'ALL';
    const status = query.get('status') ?? 'ALL';
    const search = (query.get('search') ?? '').trim().toLowerCase();
    if (!['ALL', 'LOST', 'FOUND'].includes(type)) invalid('Invalid type');
    if (!['ALL', 'LOST', 'FOUND', 'RETURNED', 'CLOSED'].includes(status)) invalid('Invalid status');
    if (new TextEncoder().encode(search).byteLength > 200) invalid('Search too long');
    const page = bounded(query, 'page', 1, 1_000_000);
    const limit = bounded(query, 'limit', 20, maxSavedItems);
    return success(await repo.listSavedItems({ type, status, search }, page, limit), 200, 'Saved items retrieved');
  }

  if (path === `${notifications}/read-all`) {
    await repo.markAllNotificationsRead();
    return success(null, 200, 'All notifications marked as read');
  }
  if (notification) {
    if (!isNotificationId(notification[1])) invalid('Invalid notification ID');
    await repo.markNotificationRead(notification[1]);
    return success(null, 200, 'Notification marked as read');
  }
  return success(await repo.setSavedItem(itemId(item![1]), put), 200, put ? 'Item saved' : 'Item unsaved');
}
