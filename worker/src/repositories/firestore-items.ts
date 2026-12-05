import { HttpError } from '../http.ts';
import type { ItemActor } from '../services/items.ts';
import { foldItemSearch, itemDateTime } from '../services/firestore-item-search.ts';
import { firestoreCatalog } from './firestore-catalog.ts';
import { type createFirestore, type FirestoreDocument, FirestoreFailure, type FirestoreValue } from './firestore.ts';

export const maxItemCandidates = 100;
const maxRelatedReads = 40;
const maxImages = 8;
const zeroTime = '0001-01-01T00:00:00Z';

type Firestore = ReturnType<typeof createFirestore>;
type Fields = Record<string, FirestoreValue>;
export type FirestoreItemFilters = Partial<{ status: string; type: string; category_id: number; location_id: number; user_id: number }>;
export type FirestoreItemSort = 'newest' | 'oldest' | 'views';
export type FirestoreItemSearch = { search: string; category: string; location: string; dateFrom: string };

function invalidDocument(): never {
  throw new FirestoreFailure(502);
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

function string(value: unknown): string {
  if (!tagged(value, 'stringValue') || typeof value.stringValue !== 'string') invalidDocument();
  return value.stringValue;
}

function text(value: FirestoreValue | undefined) {
  return value === undefined || nil(value) ? '' : string(value);
}

function integer(value: unknown): number {
  if (!tagged(value, 'integerValue') || typeof value.integerValue !== 'string') invalidDocument();
  const number = Number(value.integerValue);
  if (!Number.isSafeInteger(number) || String(number) !== value.integerValue) invalidDocument();
  return number;
}

function number(value: FirestoreValue | undefined) {
  return value === undefined || nil(value) ? 0 : integer(value);
}

function idField(value: FirestoreValue | undefined) {
  const id = integer(value);
  if (id < 1) invalidDocument();
  return id;
}

function bool(value: FirestoreValue | undefined) {
  if (value === undefined || nil(value)) return false;
  if (!tagged(value, 'booleanValue') || typeof value.booleanValue !== 'boolean') invalidDocument();
  return value.booleanValue;
}

const timestampPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

function timestamp(value: FirestoreValue | undefined) {
  if (value === undefined || nil(value)) return zeroTime;
  const date = tagged(value, 'timestampValue') ? value.timestampValue : string(value);
  const parsed = typeof date === 'string' ? timestampPattern.exec(date) : null;
  if (!parsed) invalidDocument();
  const millis = Date.parse(parsed[1] + 'Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== parsed[1]) invalidDocument();
  return date as string;
}

function fieldsOf(document: FirestoreDocument): Fields {
  if (document.fields === undefined) return {};
  if (!object(document.fields)) invalidDocument();
  return document.fields;
}

function documentId(db: Firestore, collection: string, document: FirestoreDocument) {
  if (typeof document.name !== 'string') invalidDocument();
  const key = document.name.split('/').at(-1) ?? '';
  const id = Number(key);
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== key || document.name !== db.name(collection, key)) invalidDocument();
  return id;
}

// Do not infer visibility from absent/null is_hidden or absent deleted_at. Only
// explicitly public, non-deleted source items may enter either read path.
function publiclyVisible(fields: Fields) {
  return tagged(fields.is_hidden, 'booleanValue') && fields.is_hidden.booleanValue === false && nil(fields.deleted_at);
}

export function firestoreItemImages(value: FirestoreValue | undefined, itemId: number) {
  if (value === undefined || nil(value)) return [];
  if (!tagged(value, 'arrayValue') || !object(value.arrayValue)) invalidDocument();
  const images = value.arrayValue.values === undefined ? [] : value.arrayValue.values;
  if (!Array.isArray(images) || images.length > maxImages) invalidDocument();
  const ids = new Set<number>();
  return images.map(entry => {
    if (!tagged(entry, 'mapValue') || !object(entry.mapValue) || !object(entry.mapValue.fields)) invalidDocument();
    const fields = entry.mapValue.fields as Fields;
    const id = idField(fields.id);
    if (idField(fields.item_id) !== itemId || ids.has(id)) invalidDocument();
    ids.add(id);
    return { id, item_id: itemId, image_url: string(fields.image_url), is_primary: bool(fields.is_primary), sort_order: number(fields.sort_order) };
  }).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

// Import contract: items/<canonical numeric ID> stores legacy snake_case fields
// plus optional embedded `images` (ItemImage maps). Catalog and users are live
// joins by numeric ID; embedded user/catalog data is never read or returned.
function itemFields(id: number, fields: Fields) {
  if (fields.id !== undefined && idField(fields.id) !== id) invalidDocument();
  const images = firestoreItemImages(fields.images, id);
  return {
    id, title: string(fields.title), type: string(fields.type),
    category_id: idField(fields.category_id), location_id: idField(fields.location_id), user_id: idField(fields.user_id),
    date: text(fields.date), time: text(fields.time), description: text(fields.description),
    color: text(fields.color), brand: text(fields.brand), distinct_features: text(fields.distinct_features),
    image_fingerprint: text(fields.image_fingerprint), current_storage_location: text(fields.current_storage_location),
    custody_status: text(fields.custody_status), status: text(fields.status), views: number(fields.views),
    is_locked: bool(fields.is_locked), is_hidden: bool(fields.is_hidden),
    created_at: timestamp(fields.created_at), updated_at: timestamp(fields.updated_at),
    ...(images.length ? { images } : {}),
  };
}

type Item = ReturnType<typeof itemFields>;

function maskedPhone(phone: string) {
  if (!phone) return '';
  const clean = [...phone.replaceAll(' ', '')];
  if (clean.length < 2) return '***';
  if (clean.length < 7) return `${clean.slice(0, clean.length / 2).join('')}****`;
  return `${clean.slice(0, 4).join('')}****${clean.slice(-2).join('')}`;
}

function maskedEmail(email: string) {
  if (!email) return '';
  const [name, domain, extra] = email.split('@');
  if (!name || !domain || extra !== undefined) return '***';
  const prefix = [...name];
  return `${prefix.slice(0, prefix.length <= 2 ? 1 : 2).join('')}***@${domain}`;
}

const zeroUser = {
  id: 0, name: '', role: '', phone: '', email: '', student_id: '', avatar: '', avatar_url: '', auth_provider: '',
  status: '', created_at: zeroTime, updated_at: zeroTime,
};

async function projectedUser(db: Firestore, id: number, transaction?: string, disclose = false) {
  const document = await db.get('users', String(id), transaction);
  if (!document) return zeroUser;
  if (documentId(db, 'users', document) !== id) invalidDocument();
  const fields = fieldsOf(document);
  if (fields.id !== undefined && idField(fields.id) !== id) invalidDocument();
  // Match the left join for absent or deleted users, including accounts lacking
  // an explicit live marker. Only authorized private write snapshots disclose contact/ID.
  if (!nil(fields.deleted_at)) return zeroUser;
  const phone = text(fields.phone);
  const email = text(fields.email);
  return {
    id, name: text(fields.name), role: text(fields.role), phone: disclose ? phone : maskedPhone(phone), email: disclose ? email : maskedEmail(email),
    student_id: disclose ? text(fields.student_id) : '', avatar: text(fields.avatar), avatar_url: text(fields.avatar_url), auth_provider: text(fields.auth_provider),
    status: text(fields.status), created_at: timestamp(fields.created_at), updated_at: timestamp(fields.updated_at),
  };
}

function budgetExceeded(): never {
  throw new HttpError(503, 'FIRESTORE_ITEM_READ_LIMIT', 'Item query exceeds the supported Firestore read budget.');
}

function timeKey(value: string) {
  const [base, fraction = ''] = value.slice(0, -1).split('.');
  return `${base}.${fraction.padEnd(9, '0')}`;
}

export function firestoreItems(db: Firestore) {
  const categories = firestoreCatalog(db, 'categories');
  const locations = firestoreCatalog(db, 'locations');

  async function withRelations(items: readonly Item[], options: {
    transaction?: string; actor?: ItemActor; validateCatalog?: Pick<FirestoreItemFilters, 'category_id' | 'location_id'>;
  } = {}) {
    const { transaction, actor, validateCatalog } = options;
    const categoryIds = [...new Set(items.map(item => item.category_id))];
    const locationIds = [...new Set(items.map(item => item.location_id))];
    const userIds = [...new Set(items.map(item => item.user_id))];
    if (categoryIds.length + locationIds.length + userIds.length > maxRelatedReads) budgetExceeded();
    const categoryRows = new Map<number, Awaited<ReturnType<typeof categories.get>>>();
    const locationRows = new Map<number, Awaited<ReturnType<typeof locations.get>>>();
    const userRows = new Map<number, Awaited<ReturnType<typeof projectedUser>>>();
    const jobs = [
      ...categoryIds.map(id => async () => {
        const row = await categories.get(id, transaction);
        if (!row && validateCatalog?.category_id === id) throw new HttpError(400, 'INVALID_REQUEST', 'Invalid category or location');
        if (row?.id !== id) invalidDocument();
        categoryRows.set(id, row);
      }),
      ...locationIds.map(id => async () => {
        const row = await locations.get(id, transaction);
        if (!row && validateCatalog?.location_id === id) throw new HttpError(400, 'INVALID_REQUEST', 'Invalid category or location');
        if (row?.id !== id) invalidDocument();
        locationRows.set(id, row);
      }),
      ...userIds.map(id => async () => {
        const disclose = actor?.id === id || actor?.role === 'ADMIN' || actor?.role === 'STAFF';
        userRows.set(id, await projectedUser(db, id, transaction, disclose));
      }),
    ];
    // Stay below Worker parallel outbound connection limits and reuse joins
    // for items on the same page without caching user state across requests.
    for (let i = 0; i < jobs.length; i += 4) await Promise.all(jobs.slice(i, i + 4).map(job => job()));
    return items.map(item => ({ ...item, category: categoryRows.get(item.category_id)!, location: locationRows.get(item.location_id)!, user: userRows.get(item.user_id)! }));
  }

  return {
    async snapshot(document: FirestoreDocument, actor: ItemActor, transaction: string,
      validateCatalog?: Pick<FirestoreItemFilters, 'category_id' | 'location_id'>) {
      const id = documentId(db, 'items', document);
      const fields = fieldsOf(document);
      if (!nil(fields.deleted_at)) invalidDocument();
      const item = itemFields(id, fields);
      if (item.is_hidden && actor.id !== item.user_id && actor.role !== 'STAFF' && actor.role !== 'ADMIN') invalidDocument();
      const [snapshot] = await withRelations([item], { actor, transaction, validateCatalog });
      return snapshot;
    },
    async list(filters: FirestoreItemFilters, sort: FirestoreItemSort, limit: number, offset: number,
      search?: FirestoreItemSearch) {
      const exact = Object.entries(filters).map(([field, value]) => ({
        field, equal: typeof value === 'string' ? { stringValue: value } : { integerValue: String(value) },
      }));
      const documents = await db.runQuery('items', [
        { field: 'is_hidden', equal: { booleanValue: false } }, { field: 'deleted_at', isNull: true }, ...exact,
      ], maxItemCandidates + 1);
      // When over budget, never claim an exact total or return a partial page.
      if (documents.length > maxItemCandidates) budgetExceeded();
      const seen = new Set<number>();
      const candidates = documents.map(document => {
        const id = documentId(db, 'items', document);
        const fields = fieldsOf(document);
        if (!publiclyVisible(fields) || seen.has(id)) invalidDocument();
        const item = itemFields(id, fields);
        for (const field of Object.keys(filters) as (keyof FirestoreItemFilters)[]) {
          if (item[field] !== filters[field]) invalidDocument();
        }
        seen.add(id);
        return { item, key: timeKey(item.created_at) };
      });
      let selected = candidates;
      if (search?.search) {
        const term = foldItemSearch(search.search);
        selected = selected.filter(({ item }) => [item.title, item.description, item.brand, item.color, item.distinct_features]
          .some(value => foldItemSearch(value).includes(term)));
      }
      if (search?.dateFrom) {
        const cutoff = itemDateTime(search.dateFrom);
        selected = selected.filter(({ item }) => itemDateTime(item.date || item.created_at) >= cutoff);
      }
      if (search?.category || search?.location) {
        const categoryIds = search.category ? [...new Set(selected.map(({ item }) => item.category_id))] : [];
        const locationIds = search.location ? [...new Set(selected.map(({ item }) => item.location_id))] : [];
        if (categoryIds.length + locationIds.length > maxRelatedReads) budgetExceeded();
        const categoryNames = new Map<number, string>();
        const locationNames = new Map<number, string>();
        const jobs = [
          ...categoryIds.map(id => async () => {
            const row = await categories.get(id);
            if (!row) invalidDocument();
            categoryNames.set(id, row.name);
          }),
          ...locationIds.map(id => async () => {
            const row = await locations.get(id);
            if (!row) invalidDocument();
            locationNames.set(id, row.name);
          }),
        ];
        for (let i = 0; i < jobs.length; i += 4) await Promise.all(jobs.slice(i, i + 4).map(job => job()));
        selected = selected.filter(({ item }) => (!search.category || categoryNames.get(item.category_id) === search.category)
          && (!search.location || locationNames.get(item.location_id) === search.location));
      }
      selected.sort((a, b) => {
        const chronological = (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.item.id - b.item.id;
        if (sort === 'oldest') return chronological;
        return (sort === 'views' ? b.item.views - a.item.views : 0) || -chronological;
      });
      const items = await withRelations(selected.slice(offset, offset + limit).map(candidate => candidate.item));
      return { items, total: selected.length };
    },
    async matchItem(id: number, ownerId: number) {
      const document = await db.get('items', String(id));
      if (!document) return null;
      const fields = fieldsOf(document);
      if (documentId(db, 'items', document) !== id) invalidDocument();
      if (!publiclyVisible(fields) || !tagged(fields.is_locked, 'booleanValue') || fields.is_locked.booleanValue !== false
        || idField(fields.user_id) !== ownerId) return null;
      const item = itemFields(id, fields);
      if ((item.type !== 'LOST' && item.type !== 'FOUND') || item.status !== item.type) return null;
      return item;
    },
    async matchCandidates(type: 'LOST' | 'FOUND', ownerId?: number) {
      const filters = [
        { field: 'is_hidden', equal: { booleanValue: false } },
        { field: 'deleted_at', isNull: true as const },
        { field: 'is_locked', equal: { booleanValue: false } },
        { field: 'type', equal: { stringValue: type } },
        { field: 'status', equal: { stringValue: type } },
        ...(ownerId === undefined ? [] : [{ field: 'user_id', equal: { integerValue: String(ownerId) } }]),
      ];
      const max = ownerId === undefined ? 100 : 24;
      const docs = await db.runQuery('items', filters, max + 1);
      if (docs.length > max) throw new HttpError(503, 'MATCHES_UNAVAILABLE', 'Cannot load matches');
      const seen = new Set<number>();
      const items = docs.map(document => {
        const id = documentId(db, 'items', document);
        const fields = fieldsOf(document);
        if (!publiclyVisible(fields) || !tagged(fields.is_locked, 'booleanValue') || fields.is_locked.booleanValue !== false || seen.has(id)) invalidDocument();
        const item = itemFields(id, fields);
        if (item.type !== type || item.status !== type || (ownerId !== undefined && item.user_id !== ownerId)) invalidDocument();
        seen.add(id);
        return item;
      });
      return items.sort((a, b) => timeKey(a.created_at) < timeKey(b.created_at) ? 1 : timeKey(a.created_at) > timeKey(b.created_at) ? -1 : b.id - a.id);
    },
    async matchRelations(items: readonly Item[]) {
      return withRelations(items);
    },
    async owned(actor: ItemActor) {
      const rows = await db.runQuery('items', [
        { field: 'user_id', equal: { integerValue: String(actor.id) } }, { field: 'deleted_at', isNull: true },
      ], maxItemCandidates + 1);
      if (rows.length > maxItemCandidates) budgetExceeded();
      const items = rows.map(document => {
        const id = documentId(db, 'items', document);
        const fields = fieldsOf(document);
        if (!nil(fields.deleted_at) || idField(fields.user_id) !== actor.id) invalidDocument();
        return itemFields(id, fields);
      });
      items.sort((a, b) => (timeKey(b.created_at) < timeKey(a.created_at) ? -1 : timeKey(b.created_at) > timeKey(a.created_at) ? 1 : b.id - a.id));
      return withRelations(items, { actor });
    },
    async contact(id: number, actor: ItemActor, transaction: string) {
      const document = await db.get('items', String(id), transaction);
      if (!document || !nil(document.fields?.deleted_at)) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Item not found');
      if (documentId(db, 'items', document) !== id) invalidDocument();
      const ownerId = idField(document.fields?.user_id);
      if (!publiclyVisible(fieldsOf(document)) && ownerId !== actor.id && actor.role !== 'ADMIN' && actor.role !== 'STAFF') {
        throw new HttpError(403, 'FORBIDDEN', 'Access denied');
      }
      const owner = await db.get('users', String(ownerId), transaction);
      if (owner && documentId(db, 'users', owner) !== ownerId) invalidDocument();
      const validOwner = owner && nil(owner.fields?.deleted_at) && text(owner.fields?.status) === 'ACTIVE';
      const phone = validOwner ? text(owner.fields?.phone).trim() : '';
      const email = validOwner ? text(owner.fields?.email).trim() : '';
      if (!phone && !email) throw new HttpError(404, 'ITEM_CONTACT_NOT_FOUND', 'Người đăng chưa cung cấp thông tin liên hệ.');
      return { phone, email };
    },
    async detail(id: number) {
      const document = await db.get('items', String(id));
      if (!document) return null;
      if (documentId(db, 'items', document) !== id) invalidDocument();
      const fields = fieldsOf(document);
      if (!publiclyVisible(fields)) return null;
      const [item] = await withRelations([itemFields(id, fields)]);
      return item;
    },
  };
}
