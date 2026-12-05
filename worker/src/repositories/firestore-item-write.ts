import { HttpError } from '../http.ts';
import type { Identity } from '../security/firebase.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { assertItemRemovable, invalidItemWrite, itemWriteConflict, resolveItemEdit, type parseItemEdit } from '../services/item-write.ts';
import { accountIdentityKey, firestoreAccounts } from './firestore-accounts.ts';
import { firestoreItemImages, firestoreItems } from './firestore-items.ts';
import { FirestoreFailure, type createFirestore, type FirestoreDocument, type FirestoreValue, type FirestoreWrite } from './firestore.ts';
import type { ItemReport } from './item-write.ts';
import { previewMediaMetadata } from './preview-media-metadata.ts';

type Firestore = ReturnType<typeof createFirestore>;
type Fields = NonNullable<FirestoreDocument['fields']>;
type Counter = 'items' | 'item_images' | 'audit_logs';

const items = 'items';
const requests = 'item_requests';
const counters = 'counters';
const claimReadLimit = 101;
const mediaId = (url: string) => /^\/api\/v1\/uploads\/([a-f0-9]{32})$/.exec(url)?.[1];
const integer = (value: number) => ({ integerValue: String(value) });
const text = (stringValue: string) => ({ stringValue });
const bool = (booleanValue: boolean) => ({ booleanValue });
const nil = { nullValue: null } as const;
const isNull = (value: FirestoreValue | undefined) => !!value && 'nullValue' in value && value.nullValue === null;
const invalidDocument = () => new FirestoreFailure(502);
const requestNotFound = () => new HttpError(404, 'ITEM_REQUEST_NOT_FOUND', 'Item request not found');

function numeric(value: FirestoreValue | undefined, minimum = 1) {
  if (!value || !('integerValue' in value) || typeof value.integerValue !== 'string') throw invalidDocument();
  const number = Number(value.integerValue);
  if (!Number.isSafeInteger(number) || number < minimum || String(number) !== value.integerValue) throw invalidDocument();
  return number;
}

function storedText(value: FirestoreValue | undefined) {
  if (!value || !('stringValue' in value) || typeof value.stringValue !== 'string') throw invalidDocument();
  return value.stringValue;
}

function flag(value: FirestoreValue | undefined) {
  if (!value || !('booleanValue' in value) || typeof value.booleanValue !== 'boolean') throw invalidDocument();
  return value.booleanValue;
}

function values(input: Record<string, string | number>): Fields {
  return Object.fromEntries(Object.entries(input).map(([field, value]) => [field, typeof value === 'number' ? integer(value) : text(value)]));
}

export function assertFirestoreItemImageURLs(urls: string[]) {
  if (urls.some(url => !mediaId(url))) throw invalidItemWrite('image uploads');
}

export function decodeFirestoreItemRequestKey(encoded: string) {
  let key: string;
  try { key = decodeURIComponent(encoded).trim(); } catch { throw requestNotFound(); }
  if (!key || /[\x00-\x1f\x7f]/u.test(key) || new TextEncoder().encode(key).length > 64) throw requestNotFound();
  return key;
}

export function firestoreItemWrite(db: Firestore) {
  const accounts = firestoreAccounts(db);
  const reads = firestoreItems(db);
  const media = previewMediaMetadata(db);

  async function get(collection: string, key: string, transaction: string) {
    const row = await db.get(collection, key, transaction);
    if (row && row.name !== db.name(collection, key)) throw invalidDocument();
    return row;
  }

  function put(collection: string, key: string, fields: Fields, previous?: FirestoreDocument | null) {
    const name = db.name(collection, key);
    if (previous && !previous.updateTime) throw invalidDocument();
    return {
      update: { name, fields },
      currentDocument: previous?.updateTime ? { updateTime: previous.updateTime } : { exists: false },
    } satisfies FirestoreWrite;
  }

  // Imports seed each counter to the highest historical ID, including deleted
  // rows. Document creates also have an exists:false precondition so a bad
  // item/audit counter can never overwrite an existing numeric document.
  async function allocate(counter: Counter, count: number, transaction: string) {
    const row = await get(counters, counter, transaction);
    if (!row && counter === items && (await db.runQuery(items, [], 1, {
      transaction, orderBy: [{ field: '__name__', direction: 'ASCENDING' }],
    })).length) throw invalidDocument();
    const previous = row ? numeric(row.fields?.last_id, 0) : 0;
    const last = previous + count;
    if (!Number.isSafeInteger(last)) throw invalidDocument();
    return { first: previous + 1, write: put(counters, counter, { ...row?.fields, last_id: integer(last) }, row) };
  }

  async function byRequest(actorId: number, key: string, transaction: string) {
    const reservationKey = await accountIdentityKey(JSON.stringify([actorId, key]));
    const reservation = await get(requests, reservationKey, transaction);
    if (!reservation) return { reservationKey, document: null, deleted: false };
    if (numeric(reservation.fields?.user_id) !== actorId) throw invalidDocument();
    const id = numeric(reservation.fields?.item_id);
    const document = await get(items, String(id), transaction);
    if (!document || numeric(document.fields?.user_id) !== actorId || storedText(document.fields?.client_request_id) !== key ||
      !document.fields?.deleted_at) throw invalidDocument();
    return { reservationKey, document, deleted: !isNull(document.fields.deleted_at) };
  }

  async function currentItem(id: number, transaction: string) {
    const document = await get(items, String(id), transaction);
    if (!document || !isNull(document.fields?.deleted_at)) throw invalidItemWrite('item ID');
    const fields = document.fields!;
    if (fields.id !== undefined && numeric(fields.id) !== id) throw invalidDocument();
    const type = storedText(fields.type);
    if (type !== 'LOST' && type !== 'FOUND') throw invalidDocument();
    return { document, fields, type, user_id: numeric(fields.user_id),
      is_hidden: flag(fields.is_hidden), is_locked: flag(fields.is_locked), status: storedText(fields.status) } as const;
  }

  async function hasClaims(id: number, activeOnly: boolean, transaction: string) {
    // A single indexed item_id equality query also includes legacy claims with
    // no deleted_at field. At the cap, assume there could be more records.
    const rows = await db.runQuery('claims', [{ field: 'item_id', equal: integer(id) }], claimReadLimit, { transaction });
    return rows.length === claimReadLimit || rows.some(row => {
      if (numeric(row.fields?.item_id) !== id) throw invalidDocument();
      const fields = row.fields!;
      return (fields.deleted_at === undefined || isNull(fields.deleted_at)) &&
        (!activeOnly || storedText(fields.status) !== 'REJECTED');
    });
  }

  async function hasOutcome(id: number, transaction: string) {
    const outcome = await get('claim_item_outcomes', String(id), transaction);
    if (!outcome) return false;
    return !isNull(outcome.fields?.winner_claim_id) || !isNull(outcome.fields?.handover_id);
  }

  async function hasHandover(id: number, transaction: string) {
    return (await db.runQuery('handover_records', [{ field: 'item_id', equal: integer(id) }], 1, { transaction })).length > 0;
  }

  async function unlinkImages(itemId: number, ownerId: number, urls: string[], transaction: string) {
    const writes: FirestoreWrite[] = [];
    for (const url of new Set(urls)) {
      const id = mediaId(url);
      if (!id) continue; // Imported, non-Preview upload URLs have no Preview reference to release.
      const write = await media.prepareItemUnlink(id, ownerId, itemId, transaction);
      if (write) writes.push(write);
    }
    return writes;
  }

  async function replaceImages(itemId: number, ownerId: number, urls: string[], old: ReturnType<typeof firestoreItemImages>, transaction: string) {
    assertFirestoreItemImageURLs(urls);
    const previousIDs = new Map<string, number[]>();
    for (const image of old) {
      const ids = previousIDs.get(image.image_url) ?? [];
      ids.push(image.id);
      previousIDs.set(image.image_url, ids);
    }
    const writes: FirestoreWrite[] = [];
    // Validate every upload in this transaction, including retained images;
    // attaching or detaching is just a prepared write until the item commits.
    const kept = new Set(urls);
    for (const url of kept) {
      const write = await media.prepareLink(mediaId(url)!, ownerId, 'general', 'item', itemId, transaction);
      if (write) writes.push(write);
    }
    writes.push(...await unlinkImages(itemId, ownerId, [...previousIDs.keys()].filter(url => !kept.has(url)), transaction));
    const ids = urls.map(url => previousIDs.get(url)?.shift());
    const newCount = ids.filter(id => id === undefined).length;
    let nextId = 0;
    if (newCount) {
      const allocation = await allocate('item_images', newCount, transaction);
      if (old.some(({ id }) => id >= allocation.first)) throw invalidDocument();
      nextId = allocation.first;
      writes.push(allocation.write);
    }
    const images = { arrayValue: { values: urls.map((url, index) => ({ mapValue: { fields: {
      id: integer(ids[index] ?? nextId++), item_id: integer(itemId), image_url: text(url),
      is_primary: bool(index === 0), sort_order: integer(index),
    } } })) } } satisfies FirestoreValue;
    return { images, writes };
  }

  return {
    create(identity: Identity, input: ItemReport) {
      return db.transact(async transaction => {
        const actor = await requireFirestoreAccount(accounts, identity, transaction);
        const replay = input.clientRequestId ? await byRequest(actor.id, input.clientRequestId, transaction) : null;
        if (replay?.deleted) throw itemWriteConflict('This item request belongs to a deleted item');
        if (replay?.document) {
          return { result: await reads.snapshot(replay.document, actor, transaction), writes: [] };
        }
        const allocation = await allocate(items, 1, transaction);
        const id = allocation.first;
        if (await get(items, String(id), transaction)) throw invalidDocument();
        const { clientRequestId, images: urls, type, ...content } = input;
        const now = new Date().toISOString();
        const fields: Fields = {
          ...values(content), id: integer(id), user_id: integer(actor.id), type: text(type), status: text(type),
          client_request_id: clientRequestId ? text(clientRequestId) : nil,
          current_storage_location: text(''), custody_status: text(''), views: integer(0),
          is_hidden: bool(false), is_locked: bool(false), created_at: text(now), updated_at: text(now), deleted_at: nil,
        };
        const writes: FirestoreWrite[] = [allocation.write];
        if (urls.length) {
          const attachments = await replaceImages(id, actor.id, urls, [], transaction);
          fields.images = attachments.images;
          writes.push(...attachments.writes);
        }
        if (replay) writes.push(put(requests, replay.reservationKey, { user_id: integer(actor.id), item_id: integer(id) }));
        const item = put(items, String(id), fields);
        return { result: await reads.snapshot(item.update, actor, transaction, content), writes: [...writes, item] };
      });
    },
    byClientRequest(identity: Identity, key: string) {
      return db.transact(async transaction => {
        const actor = await requireFirestoreAccount(accounts, identity, transaction);
        const match = await byRequest(actor.id, key, transaction);
        if (!match.document || match.deleted) throw requestNotFound();
        return { result: await reads.snapshot(match.document, actor, transaction), writes: [] };
      });
    },
    update(identity: Identity, id: number, input: Awaited<ReturnType<typeof parseItemEdit>>) {
      return db.transact(async transaction => {
        const actor = await requireFirestoreAccount(accounts, identity, transaction);
        const item = await currentItem(id, transaction);
        const { patch, images: urls, allowLocked, audit } = resolveItemEdit({ ...item, active_claims: false }, actor, input);
        if (!allowLocked && (await hasOutcome(id, transaction) || await hasClaims(id, true, transaction))) throw itemWriteConflict();
        const now = new Date().toISOString();
        const fields: Fields = { ...item.fields, ...values(patch), updated_at: text(now) };
        const writes: FirestoreWrite[] = [];
        if (urls.length) {
          const attachments = await replaceImages(id, item.user_id, urls, firestoreItemImages(item.fields.images, id), transaction);
          fields.images = attachments.images;
          writes.push(...attachments.writes);
        }
        if (audit) {
          const log = await allocate('audit_logs', 1, transaction);
          writes.push(log.write, put('audit_logs', String(log.first), {
            id: integer(log.first), user_id: integer(actor.id), action: text('INVENTORY_UPDATE'), entity: text('item'),
            entity_id: integer(id), description: text('Updated inventory status or custody'), created_at: text(now),
          }));
        }
        const write = put(items, String(id), fields, item.document);
        return { result: await reads.snapshot(write.update, actor, transaction, patch), writes: [...writes, write] };
      });
    },
    remove(identity: Identity, id: number) {
      return db.transact(async transaction => {
        const actor = await requireFirestoreAccount(accounts, identity, transaction);
        const item = await currentItem(id, transaction);
        assertItemRemovable({ ...item, has_records: false }, actor);
        if (await hasOutcome(id, transaction) || await hasClaims(id, false, transaction) || await hasHandover(id, transaction)) throw itemWriteConflict();
        const urls = firestoreItemImages(item.fields.images, id).map(({ image_url }) => image_url);
        const writes = await unlinkImages(id, item.user_id, urls, transaction);
        // Keep the historical item/image projection and request reservation, but
        // release general upload references atomically for an unencumbered post.
        writes.push(put(items, String(id), { ...item.fields, deleted_at: text(new Date().toISOString()) }, item.document));
        return { result: null, writes };
      });
    },
  };
}
