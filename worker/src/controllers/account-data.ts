import { success } from '../http.ts';
import type { Role } from '../security/permissions.ts';
import {
  listNotifications, listSavedItems, markNotificationRead, notificationId,
  removeSavedItem, saveItem, savedItemId, savedItemStatus,
} from '../services/account-data.ts';

const notifications = '/api/v1/notifications';
const savedItems = '/api/v1/saved-items';

export async function handleAccountData(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<{ id: number; role: Role }>,
): Promise<Response | undefined> {
  if (request.method === 'GET' && path === notifications) {
    const { id } = await authenticate();
    return success(await listNotifications(db, id), 200, 'Notifications retrieved successfully');
  }
  if (request.method === 'PUT' && path === `${notifications}/read-all`) {
    const { id } = await authenticate();
    await markNotificationRead(db, id);
    return success(null, 200, 'All notifications marked as read');
  }
  const notification = /^\/api\/v1\/notifications\/([^/]+)\/read$/.exec(path);
  if (request.method === 'PUT' && notification) {
    const { id } = await authenticate();
    await markNotificationRead(db, id, notificationId(notification[1]));
    return success(null, 200, 'Notification marked as read');
  }
  if (request.method === 'GET' && (path === savedItems || path === `${savedItems}/status`)) {
    const { id } = await authenticate();
    const query = new URL(request.url).searchParams;
    return path === savedItems
      ? success(await listSavedItems(db, id, query), 200, 'Saved items retrieved')
      : success(await savedItemStatus(db, id, query), 200, 'Saved status retrieved');
  }
  const item = /^\/api\/v1\/saved-items\/([^/]+)$/.exec(path);
  if (item && (request.method === 'PUT' || request.method === 'DELETE')) {
    const { id } = await authenticate();
    const itemId = savedItemId(item[1]);
    return request.method === 'PUT'
      ? success(await saveItem(db, id, itemId), 200, 'Item saved')
      : success(await removeSavedItem(db, id, itemId), 200, 'Item unsaved');
  }
  return undefined;
}
