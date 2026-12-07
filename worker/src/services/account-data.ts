import { HttpError, identifier } from '../http.ts';
import { deleteSavedItem, insertSavedItem, notificationRows, savedIds, savedItemRows, updateNotificationsRead } from '../repositories/account-data.ts';

function invalid(message: string) {
  return new HttpError(400, 'INVALID_REQUEST', message);
}

function accountDataId(value: string, message: string) {
  let id: number;
  try {
    id = identifier(value.replace(/^0+(?=[0-9])/, ''));
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw invalid(message);
  }
  if (id > 0xffffffff) throw invalid(message);
  return id;
}

export function savedItemId(value: string) {
  return accountDataId(value, 'Invalid item ID');
}

export function notificationId(value: string) {
  return accountDataId(value, 'Invalid notification ID');
}

function bounded(query: URLSearchParams, key: string, fallback: number, max: number) {
  const raw = query.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\+?[0-9]+$/.test(raw) || value < 1 || value > max) throw invalid(`Invalid ${key}`);
  return value;
}

export async function listNotifications(db: D1Database, userId: number) {
  return (await notificationRows(db, userId)).map(row => ({
    ...row, type: row.type ?? '', related_id: row.related_id ?? 0, is_read: row.is_read === 1,
  }));
}

export function markNotificationRead(db: D1Database, userId: number, id?: number) {
  return updateNotificationsRead(db, userId, id);
}

type ImageRow = { id: number; item_id: number; image_url: string; is_primary: number | null; sort_order: number | null };

export async function listSavedItems(db: D1Database, userId: number, query: URLSearchParams) {
  const page = bounded(query, 'page', 1, 1_000_000);
  const limit = bounded(query, 'limit', 20, 100);
  const search = (query.get('search') ?? '').trim();
  if (new TextEncoder().encode(search).byteLength > 200) throw invalid('Search too long');
  const type = query.get('type') ?? 'ALL';
  if (type !== 'ALL' && type !== 'LOST' && type !== 'FOUND') throw invalid('Invalid type');
  const status = query.get('status') ?? 'ALL';
  if (status !== 'ALL' && status !== 'LOST' && status !== 'FOUND' && status !== 'RETURNED' && status !== 'CLOSED') {
    throw invalid('Invalid status');
  }
  const { total, rows } = await savedItemRows(db, userId, { limit, offset: (page - 1) * limit, type, status, search });
  const items = rows.map(row => {
    const entry = { item_id: row.item_id, saved_at: row.saved_at };
    if (row.visible_id === null) return { ...entry, available: false };
    const images = (JSON.parse(row.images) as ImageRow[]).map(image => ({
      ...image, is_primary: image.is_primary === 1, sort_order: image.sort_order ?? 0,
    }));
    return { ...entry, available: true, item: {
      id: row.visible_id, title: row.title, type: row.type, status: row.status ?? '',
      description: row.description ?? '', category_id: row.category_id, location_id: row.location_id,
      date: row.date ?? '', color: row.color ?? '', brand: row.brand ?? '', images,
    } };
  });
  return { items, total, page, limit };
}

export async function savedItemStatus(db: D1Database, userId: number, query: URLSearchParams) {
  const raw = query.get('ids');
  if (!raw || new TextEncoder().encode(raw).byteLength > 1100) throw invalid('ids must contain 1 to 100 item IDs');
  const parts = raw.split(',');
  if (parts.length > 100) throw invalid('At most 100 item IDs');
  const ids = [...new Set(parts.map(part => savedItemId(part.trim())))];
  const saved = await savedIds(db, userId, ids);
  return { items: ids.map(id => ({ item_id: id, saved: saved.has(id) })) };
}

export async function saveItem(db: D1Database, userId: number, itemId: number) {
  if (!await insertSavedItem(db, userId, itemId)) throw new HttpError(404, 'ITEM_UNAVAILABLE', 'Item unavailable');
  return { item_id: itemId, saved: true };
}

export async function removeSavedItem(db: D1Database, userId: number, itemId: number) {
  await deleteSavedItem(db, userId, itemId);
  return { item_id: itemId, saved: false };
}
