import { HttpError } from '../http.ts';
import type { Identity } from '../security/firebase.ts';
import { requirePermission } from '../security/permissions.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import type { CatalogInput, CatalogKind } from './catalog.ts';
import { firestoreAccounts } from './firestore-accounts.ts';
import { FirestoreFailure, type createFirestore, type FirestoreDocument, type FirestoreValue, type FirestoreWrite } from './firestore.ts';

const catalogText = {
  categories: ['name', 'slug', 'description', 'icon'],
  locations: ['name', 'code', 'description', 'building', 'map_key', 'image_url', 'photos'],
} as const;

type CatalogDTO<K extends CatalogKind> = { id: number; is_active: boolean }
  & Record<(typeof catalogText)[K][number], string>;
type Fields = NonNullable<FirestoreDocument['fields']>;
type Firestore = ReturnType<typeof createFirestore>;

const counters = 'counters';
const pageSize = 100;
const maxPages = 10;
const integer = (value: number): FirestoreValue => ({ integerValue: String(value) });

function catalogId(document: FirestoreDocument) {
  const key = document.name.split('/').at(-1) ?? '';
  const id = Number(key);
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== key) throw new Error('Invalid catalog ID');
  return id;
}

function catalogDTO<K extends CatalogKind>(kind: K, document: FirestoreDocument): CatalogDTO<K> {
  const id = catalogId(document);
  const fields = document.fields ?? {};
  const active = fields.is_active;
  if (active && !('nullValue' in active) && !('booleanValue' in active)) throw new Error('Invalid catalog status');

  // Match the legacy projection: nullable text is empty, photos is serialized text,
  // and only an explicit true is active. Never spread arbitrary document fields.
  const dto: { id: number; is_active: boolean } & Record<string, string | number | boolean> = {
    id, is_active: active && 'booleanValue' in active ? active.booleanValue : false,
  };
  for (const field of catalogText[kind]) {
    const value = fields[field];
    if (!value || 'nullValue' in value) dto[field] = '';
    else if ('stringValue' in value) dto[field] = value.stringValue;
    else throw new Error('Invalid catalog text');
  }
  return dto as CatalogDTO<K>;
}

function counterValue(value: FirestoreValue | undefined) {
  if (value && 'integerValue' in value) {
    const number = Number(value.integerValue);
    if (Number.isSafeInteger(number) && number >= 0 && String(number) === value.integerValue) return number;
  }
  throw new FirestoreFailure(502);
}

function catalogFields<K extends CatalogKind>(kind: K, input: CatalogInput, previous?: FirestoreDocument) {
  const fields: Fields = { ...previous?.fields };
  for (const key of catalogText[kind]) {
    const text = input[key];
    if (typeof text === 'string') fields[key] = { stringValue: text };
    else if (!previous) fields[key] = { stringValue: '' };
  }
  if (input.is_active !== undefined || !previous) fields.is_active = { booleanValue: (input.is_active ?? 1) === 1 };
  return fields;
}

export function firestoreCatalog<K extends CatalogKind>(db: Firestore, kind: K) {
  const label = kind === 'categories' ? 'Category' : 'Location';
  const uniqueKey = kind === 'categories' ? 'slug' : 'code';

  async function list<T>(project: (document: FirestoreDocument) => T) {
    const rows: T[] = [];
    let token: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await db.listPage(kind, pageSize, token);
      rows.push(...result.documents.map(project));
      token = result.nextPageToken;
      if (!token) return rows;
    }
    throw new Error('Catalog list exceeds the supported read budget');
  }

  function put(collection: string, id: string, fields: Fields, previous: FirestoreDocument | null) {
    return {
      update: { name: db.name(collection, id), fields },
      currentDocument: previous?.updateTime ? { updateTime: previous.updateTime } : { exists: previous !== null },
    } satisfies FirestoreWrite;
  }

  async function withAuthority<T>(identity: Identity, prepare: (transaction: string) => Promise<{ result: T; writes: FirestoreWrite[] }>) {
    const accounts = firestoreAccounts(db);
    return db.transact(async transaction => {
      // Read the UID binding and live user row within each attempt, not from token claims or a cached profile.
      requirePermission((await requireFirestoreAccount(accounts, identity, transaction)).role, 'system.configure');
      return prepare(transaction);
    });
  }

  async function assertUnique(value: string) {
    // All key changes advance the transaction's catalog counter, so an
    // intervening writer invalidates that transaction's counter precondition.
    const matches = await db.runQuery(kind, [{ field: uniqueKey, equal: { stringValue: value } }], 1);
    if (matches.length) throw new HttpError(409, 'CATALOG_CONFLICT', `${label} ${uniqueKey} already exists`);
  }

  async function catalogState(counter: FirestoreDocument | null) {
    const fields = counter?.fields;
    const lastId = counter ? counterValue(fields?.last_id) : 0;
    if (fields?.row_count) return { lastId, count: counterValue(fields.row_count) };
    // The initial scan runs outside the transaction. Every API mutation of IDs/keys
    // advances this guard. Offline imports must preserve last_id and clear/reseed row_count.
    const ids = await list(catalogId);
    return { lastId: Math.max(lastId, ...ids), count: ids.length };
  }

  function advance(counter: FirestoreDocument | null, lastId: number, count: number) {
    const previousRevision = counter?.fields?.revision;
    const revision = previousRevision ? counterValue(previousRevision) : 0;
    if (revision === Number.MAX_SAFE_INTEGER) throw new FirestoreFailure(502);
    return put(counters, kind, {
      ...counter?.fields, last_id: integer(lastId), row_count: integer(count), revision: integer(revision + 1),
    }, counter);
  }

  return {
    async get(id: number, transaction?: string) {
      const key = String(id);
      const document = await db.get(kind, key, transaction);
      if (!document) return null;
      if (document.name !== db.name(kind, key)) throw new FirestoreFailure(502);
      return catalogDTO(kind, document);
    },
    async list() {
      // Firestore pages by document name (lexical), while the legacy list sorts by numeric ID.
      return (await list(document => catalogDTO(kind, document))).sort((a, b) => a.id - b.id);
    },
    create(identity: Identity, input: CatalogInput) {
      return withAuthority(identity, async transaction => {
        const counter = await db.get(counters, kind, transaction);
        const key = input[uniqueKey];
        if (typeof key !== 'string' || !key) throw new Error('Missing validated catalog key');
        await assertUnique(key);
        const { lastId, count } = await catalogState(counter);
        if (count >= pageSize * maxPages) throw new HttpError(409, 'CATALOG_CAPACITY_REACHED', 'Danh mục đã đạt giới hạn lưu trữ.');
        const id = lastId + 1;
        if (!Number.isSafeInteger(id) || await db.get(kind, String(id), transaction)) throw new FirestoreFailure(502);
        const write = put(kind, String(id), catalogFields(kind, input), null);
        return { result: catalogDTO(kind, write.update), writes: [write, advance(counter, id, count + 1)] };
      });
    },
    update(identity: Identity, id: number, input: CatalogInput) {
      return withAuthority(identity, async transaction => {
        const key = input[uniqueKey];
        const counter = typeof key === 'string' ? await db.get(counters, kind, transaction) : null;
        const docName = db.name(kind, String(id));
        const document = await db.get(kind, String(id), transaction);
        if (!document) throw new HttpError(404, 'NOT_FOUND', `${label} not found`);
        if (document.name !== docName) throw new FirestoreFailure(502);
        if (!Object.keys(input).length) return { result: catalogDTO(kind, document), writes: [] };
        const write = put(kind, String(id), catalogFields(kind, input, document), document);
        const writes: FirestoreWrite[] = [write];
        const previous = document.fields?.[uniqueKey];
        if (typeof key === 'string' && (!previous || !('stringValue' in previous) || key !== previous.stringValue)) {
          await assertUnique(key);
          const { lastId, count } = await catalogState(counter);
          writes.push(advance(counter, lastId, count));
        }
        return { result: catalogDTO(kind, write.update), writes };
      });
    },
  };
}
