import { HttpError } from '../http.ts';
import { type createFirestore, type FirestoreDocument, FirestoreFailure, type FirestoreValue, type FirestoreWrite } from './firestore.ts';

const notifications = 'notifications';
const notificationReads = 'notification_reads';
const savedItems = 'saved_items';
export const maxNotifications = 100;
export const maxSavedItems = 100;

type Firestore = ReturnType<typeof createFirestore>;
type Fields = Record<string, FirestoreValue>;
type Actor = (transaction?: string) => Promise<number>;
type SavedEntry = { item_id: number; saved_at: string };
export type SavedItemFilters = { type: string; status: string; search: string };

const stringValue = (value: string): FirestoreValue => ({ stringValue: value });
const integerValue = (value: number): FirestoreValue => ({ integerValue: String(value) });
const timestampValue = (value: string): FirestoreValue => ({ timestampValue: value });
const nullValue: FirestoreValue = { nullValue: null };

function invalidDocument(): never {
  throw new FirestoreFailure(502);
}

export function isNotificationId(id: string) {
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) && !/^__.*__$/.test(id);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function tagged<K extends string>(value: unknown, key: K): value is Record<K, unknown> {
  return object(value) && Object.hasOwn(value, key) && Object.keys(value).length === 1;
}

function nil(value: unknown) {
  return tagged(value, 'nullValue') && value.nullValue === null;
}

function text(value: unknown, max: number) {
  if (!tagged(value, 'stringValue') || typeof value.stringValue !== 'string' || value.stringValue.length > max) invalidDocument();
  return value.stringValue;
}

function optionalText(value: unknown, max: number) {
  return value === undefined || nil(value) ? '' : text(value, max);
}

function integer(value: unknown, min = 1) {
  if (!tagged(value, 'integerValue') || typeof value.integerValue !== 'string') invalidDocument();
  const parsed = Number(value.integerValue);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== value.integerValue || parsed < min) invalidDocument();
  return parsed;
}

function bool(value: unknown) {
  if (!tagged(value, 'booleanValue') || typeof value.booleanValue !== 'boolean') invalidDocument();
  return value.booleanValue;
}

function timeKey(value: unknown) {
  const parts = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!parts) invalidDocument();
  const millis = Date.parse(parts[1] + 'Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== parts[1]) invalidDocument();
  return `${parts[1]}.${(parts[2] ?? '').padEnd(9, '0')}`;
}

function timestamp(value: unknown) {
  if (!tagged(value, 'timestampValue') || typeof value.timestampValue !== 'string') invalidDocument();
  timeKey(value.timestampValue);
  return value.timestampValue;
}

function fieldsOf(db: Firestore, collection: string, id: string, document: FirestoreDocument): Fields {
  if (document.name !== db.name(collection, id) || !object(document.fields)) invalidDocument();
  return document.fields;
}

function precondition(document: FirestoreDocument | null) {
  if (!document) return { exists: false };
  if (!document.updateTime) invalidDocument();
  return { updateTime: document.updateTime };
}

function put(db: Firestore, collection: string, key: string, fields: Fields, previous: FirestoreDocument | null): FirestoreWrite {
  return { update: { name: db.name(collection, key), fields }, currentDocument: precondition(previous) };
}

// Producers should put this write in the same transaction as the domain event.
// IDs are globally unique, immutable event keys; never replace or reuse them.
// Use the app's existing type casing (e.g. CLAIM_CREATED, CLAIM_UPDATED,
// chat_message, ITEM_MATCHED) and pass the intended recipient's UniFind ID.
export function notificationCreateWrite(
  db: Pick<Firestore, 'name'>,
  id: string,
  input: { userId: number; title: string; message: string; type: string; relatedId?: number | null; createdAt?: string },
): FirestoreWrite {
  if (!isNotificationId(id) || !Number.isSafeInteger(input.userId) || input.userId < 1 ||
      (input.relatedId != null && (!Number.isSafeInteger(input.relatedId) || input.relatedId < 1)) ||
      typeof input.title !== 'string' || input.title.length > 256 || typeof input.message !== 'string' || input.message.length > 2048 ||
      typeof input.type !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(input.type)) invalidDocument();
  const now = input.createdAt ?? new Date().toISOString();
  timeKey(now);
  return {
    update: { name: db.name(notifications, id), fields: {
      user_id: integerValue(input.userId), title: stringValue(input.title), message: stringValue(input.message),
      type: stringValue(input.type), related_id: input.relatedId == null ? nullValue : integerValue(input.relatedId),
      is_read: { booleanValue: false }, created_at: timestampValue(now), updated_at: timestampValue(now),
    } },
    currentDocument: { exists: false },
  };
}

function readMarker(db: Firestore, userId: number, document: FirestoreDocument | null) {
  if (!document) return null;
  if (integer(fieldsOf(db, notificationReads, String(userId), document).user_id) !== userId) invalidDocument();
  return timeKey(document.updateTime);
}

function notificationIsRead(document: FirestoreDocument, fields: Fields, marker: string | null) {
  const created = timeKey(document.createTime);
  return bool(fields.is_read) || (marker !== null && created <= marker);
}

function savedEntries(db: Firestore, userId: number, document: FirestoreDocument | null) {
  const result = new Map<number, SavedEntry>();
  if (!document) return result;
  const fields = fieldsOf(db, savedItems, String(userId), document);
  if (integer(fields.user_id) !== userId) invalidDocument();
  const entries = array(fields.entries, maxSavedItems);
  for (const entry of entries) {
    const fields = map(entry);
    const item_id = integer(fields.item_id);
    if (result.has(item_id)) invalidDocument();
    result.set(item_id, { item_id, saved_at: timestamp(fields.saved_at) });
  }
  return result;
}

function array(value: unknown, max: number) {
  if (!tagged(value, 'arrayValue') || !object(value.arrayValue)) invalidDocument();
  const items = value.arrayValue.values === undefined ? [] : value.arrayValue.values;
  if (!Array.isArray(items) || items.length > max) invalidDocument();
  return items as unknown[];
}

function map(value: unknown) {
  if (!tagged(value, 'mapValue') || !object(value.mapValue) || !object(value.mapValue.fields)) invalidDocument();
  return value.mapValue.fields;
}

function itemFields(db: Firestore, itemId: number, document: FirestoreDocument | null) {
  if (!document) return null;
  const fields = fieldsOf(db, 'items', String(itemId), document);
  // Missing visibility markers are not public. Never decode a hidden/deleted item's fields.
  if (!tagged(fields.is_hidden, 'booleanValue') || fields.is_hidden.booleanValue !== false || !nil(fields.deleted_at)) return null;
  if (fields.id !== undefined && integer(fields.id) !== itemId) invalidDocument();
  return fields;
}

function savedItemCard(itemId: number, fields: Fields) {
  const rawImages = fields.images === undefined || nil(fields.images) ? [] : array(fields.images, 8);
  const images = rawImages.map(image => {
    const fields = map(image);
    if (integer(fields.item_id) !== itemId) invalidDocument();
    return {
      id: integer(fields.id), item_id: itemId, image_url: text(fields.image_url, 2048),
      is_primary: fields.is_primary === undefined || nil(fields.is_primary) ? false : bool(fields.is_primary),
      sort_order: fields.sort_order === undefined || nil(fields.sort_order) ? 0 : integer(fields.sort_order, 0),
    };
  }).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  return {
    id: itemId, title: text(fields.title, 512), type: text(fields.type, 64), status: optionalText(fields.status, 64),
    description: optionalText(fields.description, 10_000), category_id: integer(fields.category_id), location_id: integer(fields.location_id),
    date: optionalText(fields.date, 64), color: optionalText(fields.color, 256), brand: optionalText(fields.brand, 256), images,
  };
}

export function firestoreAccountData(db: Firestore, actor: Actor) {
  return {
    async listNotifications(limit: number) {
      const userId = await actor();
      const documents = await db.runQuery(notifications, [{ field: 'user_id', equal: { integerValue: String(userId) } }], limit, {
        // Firestore appends __name__ in the same direction to order equal timestamps deterministically.
        orderBy: [{ field: 'created_at', direction: 'DESCENDING' }],
      });
      const marker = readMarker(db, userId, await db.get(notificationReads, String(userId)));
      const seen = new Set<string>();
      return documents.map(document => {
        const id = document.name.split('/').at(-1) ?? '';
        if (!isNotificationId(id) || seen.has(id)) invalidDocument();
        seen.add(id);
        const fields = fieldsOf(db, notifications, id, document);
        if (integer(fields.user_id) !== userId) invalidDocument();
        return {
          id, user_id: userId, title: text(fields.title, 256), message: text(fields.message, 2048),
          type: text(fields.type, 64), related_id: fields.related_id === undefined || nil(fields.related_id) ? 0 : integer(fields.related_id),
          is_read: notificationIsRead(document, fields, marker),
          created_at: timestamp(fields.created_at), updated_at: timestamp(fields.updated_at),
        };
      });
    },

    async markNotificationRead(id: string) {
      await db.transact(async transaction => {
        const userId = await actor(transaction);
        const row = await db.get(notifications, id, transaction);
        if (!row) return { result: null, writes: [] };
        const fields = fieldsOf(db, notifications, id, row);
        // Match D1's idempotent no-op for both missing and another user's notification.
        if (integer(fields.user_id) !== userId) return { result: null, writes: [] };
        const marker = readMarker(db, userId, await db.get(notificationReads, String(userId), transaction));
        if (notificationIsRead(row, fields, marker)) return { result: null, writes: [] };
        return { result: null, writes: [put(db, notifications, id, {
          ...fields, is_read: { booleanValue: true }, updated_at: timestampValue(new Date().toISOString()),
        }, row)] };
      });
    },

    async markAllNotificationsRead() {
      await db.transact(async transaction => {
        const userId = await actor(transaction);
        const key = String(userId);
        const marker = await db.get(notificationReads, key, transaction);
        readMarker(db, userId, marker);
        // Firestore's commit timestamp (marker updateTime) is the cutoff against
        // notification createTime, not the producer clock or sort/display time.
        return { result: null, writes: [put(db, notificationReads, key, {
          user_id: integerValue(userId), revision: stringValue(crypto.randomUUID()),
        }, marker)] };
      });
    },

    async listSavedItems(filter: SavedItemFilters, page: number, limit: number) {
      const userId = await actor();
      const entries = [...savedEntries(db, userId, await db.get(savedItems, String(userId))).values()].map(entry => ({
        entry, order: timeKey(entry.saved_at),
      })).sort((a, b) => (a.order > b.order ? -1 : a.order < b.order ? 1 : 0) || b.entry.item_id - a.entry.item_id)
        .map(({ entry }) => entry);
      const offset = (page - 1) * limit;
      const filtered = filter.type !== 'ALL' || filter.status !== 'ALL' || !!filter.search;
      // An unfiltered page needs only that page's item documents; a filtered
      // page checks the live public fields of every bounded saved entry.
      const candidates = filtered ? entries : entries.slice(offset, offset + limit);
      const documents = await db.getMany('items', candidates.map(entry => String(entry.item_id)));
      const rows = candidates.flatMap((entry, i) => {
        const fields = itemFields(db, entry.item_id, documents[i]);
        if (!fields) return filtered ? [] : [{ ...entry, available: false }];
        const item = savedItemCard(entry.item_id, fields);
        if ((filter.type !== 'ALL' && item.type !== filter.type) || (filter.status !== 'ALL' && item.status !== filter.status) ||
            (filter.search && ![item.title, item.description, item.brand, item.color].some(field => field.toLowerCase().includes(filter.search)))) return [];
        return [{ ...entry, available: true, item }];
      });
      return { items: filtered ? rows.slice(offset, offset + limit) : rows, total: filtered ? rows.length : entries.length, page, limit };
    },

    async savedItemStatus(ids: readonly number[]) {
      const userId = await actor();
      const entries = savedEntries(db, userId, await db.get(savedItems, String(userId)));
      return { items: ids.map(item_id => ({ item_id, saved: entries.has(item_id) })) };
    },

    async setSavedItem(itemId: number, saved: boolean) {
      return db.transact(async transaction => {
        const userId = await actor(transaction);
        const key = String(userId);
        const old = await db.get(savedItems, key, transaction);
        const entries = savedEntries(db, userId, old);
        const result = { item_id: itemId, saved };
        if (entries.has(itemId) === saved) return { result, writes: [] };
        if (saved) {
          if (!itemFields(db, itemId, await db.get('items', String(itemId), transaction))) {
            throw new HttpError(404, 'ITEM_UNAVAILABLE', 'Item unavailable');
          }
          if (entries.size === maxSavedItems) throw new HttpError(409, 'SAVED_ITEMS_LIMIT', 'Saved items limit reached');
          entries.set(itemId, { item_id: itemId, saved_at: new Date().toISOString() });
        } else {
          entries.delete(itemId);
        }
        return { result, writes: [put(db, savedItems, key, { user_id: integerValue(userId), entries: { arrayValue: {
          values: [...entries.values()].map(entry => ({ mapValue: { fields: {
            item_id: integerValue(entry.item_id), saved_at: timestampValue(entry.saved_at),
          } } })),
        } } }, old)] };
      });
    },
  };
}
