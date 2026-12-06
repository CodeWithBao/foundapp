import { accountIdentityKey, normalizeAccountEmail } from './firestore-accounts.ts';
import type { createFirestore, FirestoreDocument } from './firestore.ts';

export const unverifiedPermanentDelete = 'firestore_dependency_check_unavailable';
const readLimit = 100;
type DB = Pick<ReturnType<typeof createFirestore>, 'get' | 'name' | 'runQuery'>;
type Parent = 'items' | 'claims' | 'chat_conversations' | 'support_tickets';
type Spec = {
  collection: string;
  key?: string;
  // A trailing '?' denotes a nullable/optional reference.
  refs?: readonly string[];
  keyRef?: 'id' | 'item_user';
  parent?: Parent;
  parentRef?: string;
  embedded?: { field: string; parentRef: string };
};

const parents = {
  items: { collection: 'items', refs: ['user_id'], embedded: { field: 'images', parentRef: 'item_id' } },
  claims: { collection: 'claims', refs: ['claimant_id', 'reviewed_by?'], embedded: { field: 'evidences', parentRef: 'claim_id' } },
  chat_conversations: { collection: 'chat_conversations', refs: ['participant_a', 'participant_b'] },
  support_tickets: { collection: 'support_tickets', refs: ['user_id'] },
} satisfies Record<Parent, Spec>;
const dependents: readonly Spec[] = [
  { collection: 'item_images', parent: 'items', parentRef: 'item_id' },
  { collection: 'claim_evidences', parent: 'claims', parentRef: 'claim_id' },
  { collection: 'handover_records', refs: ['recipient_id', 'staff_id'] },
  { collection: 'chat_messages', refs: ['sender_id'], parent: 'chat_conversations', parentRef: 'conversation_id' },
  { collection: 'chat_reports', refs: ['reporter_id'], parent: 'chat_conversations', parentRef: 'conversation_id' },
  { collection: 'support_ticket_messages', refs: ['sender_id?'], parent: 'support_tickets', parentRef: 'ticket_id' },
  { collection: 'support_ticket_create_keys', refs: ['actor_id'], parent: 'support_tickets', parentRef: 'ticket_id' },
  { collection: 'support_ticket_message_keys', refs: ['actor_id'], parent: 'support_tickets', parentRef: 'ticket_id' },
  { collection: 'reports', refs: ['reporter_id', 'handled_by?'] },
  { collection: 'uploaded_images', refs: ['user_id'] },
  { collection: 'preview_media', refs: ['owner_id'] },
  { collection: 'notifications', refs: ['user_id'] },
  { collection: 'notification_reads', refs: ['user_id'], keyRef: 'id' },
  { collection: 'saved_items', refs: ['user_id?', 'user_uid?'] },
  { collection: 'audit_logs', key: 'audit_actor_references', refs: ['user_id?'] }, // audit targets are history, not account references
  { collection: 'users', key: 'account_archive_actor_references', refs: ['deleted_by?'] },
  { collection: 'password_reset_tokens', refs: ['user_id'] },
  { collection: 'item_requests', refs: ['user_id'] },
  { collection: 'claim_requests', refs: ['actor_id'] },
  { collection: 'claim_active_pairs', keyRef: 'item_user' }, // `itemId_userId`, even when the active claim has been cleared
  { collection: 'chat_pairs', refs: ['participant_a', 'participant_b'], parent: 'chat_conversations', parentRef: 'conversation_id' },
  { collection: 'chat_message_keys', refs: ['sender_id'], parent: 'chat_conversations', parentRef: 'conversation_id' },
  { collection: 'chat_inbox_slots', keyRef: 'id' },
  { collection: 'system', key: 'admin_bootstrap_references', refs: ['user_id?'] },
];

type Result = { ids: Set<string>; embedded: Set<string> };
class InvalidReference extends Error {}
const invalid = (): never => { throw new InvalidReference(); };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const tag = <K extends string>(value: unknown, key: K): value is Record<K, unknown> =>
  object(value) && Object.keys(value).length === 1 && Object.hasOwn(value, key);
const nil = (value: unknown) => value === undefined || (tag(value, 'nullValue') && value.nullValue === null);
function decimal(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return invalid();
  return value;
}
function integer(value: unknown) {
  return object(value) && tag(value, 'integerValue') ? decimal(value.integerValue) : invalid();
}
function text(value: unknown) {
  if (!object(value) || !tag(value, 'stringValue') || typeof value.stringValue !== 'string' || !value.stringValue) return invalid();
  return value.stringValue;
}
function fields(db: DB, collection: string, key: string, doc: FirestoreDocument) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(key) || doc.name !== db.name(collection, key) || !object(doc.fields)) return invalid();
  return doc.fields;
}
function embeddedIds(value: unknown, ref: string, parentId: string) {
  if (nil(value)) return [];
  if (!object(value) || !tag(value, 'arrayValue') || !object(value.arrayValue)) return invalid();
  const rows = value.arrayValue.values === undefined ? [] : value.arrayValue.values;
  if (!Array.isArray(rows)) return invalid();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!tag(row, 'mapValue') || !object(row.mapValue) || !object(row.mapValue.fields)) return invalid();
    const f = row.mapValue.fields, key = integer(f.id);
    if (integer(f[ref]) !== parentId || seen.has(key)) return invalid();
    seen.add(key);
  }
  return seen;
}

async function readGroup(tasks: Promise<void>[]) {
  const settled = await Promise.allSettled(tasks);
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
}

// Read-only discovery of known top-level collections in the admin transaction.
// No equality/active-only filters: include archived rows and detect mistyped
// references rather than silently excluding them from an indexed query.
// This is NOT a deletion proof (no dynamic collection/subcollection inventory,
// writer fence or atomic verification of the external media store).
export async function discoverFirestoreUserDependencies(db: DB, tx: string, userId: number, target: FirestoreDocument) {
  const id = String(userId);
  const dependencies: Record<string, number> = {};
  const uncertainty = new Set<string>();
  const selected = new Map<Parent, Result | null>();

  async function scan(spec: Spec, linked?: Set<string>): Promise<Result | null> {
    const docs = await db.runQuery(spec.collection, [], readLimit + 1, { transaction: tx, orderBy: [{ field: '__name__', direction: 'ASCENDING' }] });
    if (docs.length > readLimit) { uncertainty.add('firestore_dependency_read_limit'); return null; }
    const seen = new Set<string>(), ids = new Set<string>(), embedded = new Set<string>();
    try {
      for (const doc of docs) {
        const key = doc.name?.split('/').at(-1) ?? '';
        const f = fields(db, spec.collection, key, doc);
        if (seen.has(key)) return invalid();
        seen.add(key);
        let match = false;
        for (const ref of spec.refs ?? []) {
          const optional = ref.endsWith('?');
          const value = f[optional ? ref.slice(0, -1) : ref];
          if (!optional || !nil(value)) match = integer(value) === id || match;
        }
        if (spec.collection === 'saved_items' && nil(f.user_id) && nil(f.user_uid)) return invalid();
        if (spec.keyRef === 'id') match = decimal(key) === id || match;
        if (spec.keyRef === 'item_user') {
          const parts = key.split('_');
          if (parts.length !== 2) return invalid();
          decimal(parts[0]);
          match = decimal(parts[1]) === id || match;
        }
        if (spec.parentRef) {
          const ref = spec.parent === 'support_tickets' ? text(f[spec.parentRef]) : integer(f[spec.parentRef]);
          match = Boolean(linked?.has(ref)) || match;
          if (match && (spec.collection === 'item_images' || spec.collection === 'claim_evidences')) {
            ids.add(`${ref}/${decimal(key)}`);
            continue;
          }
        }
        if (match) {
          ids.add(key);
          if (spec.embedded) {
            for (const child of embeddedIds(f[spec.embedded.field], spec.embedded.parentRef, decimal(key))) {
              embedded.add(`${key}/${child}`);
            }
          }
        }
      }
    } catch (error) {
      if (!(error instanceof InvalidReference)) throw error;
      uncertainty.add('firestore_dependency_data_invalid');
      return null;
    }
    return { ids, embedded };
  }

  await readGroup((Object.entries(parents) as [Parent, Spec][]).map(async ([key, spec]) => {
    const result = await scan(spec);
    selected.set(key, result);
    if (result) dependencies[key] = result.ids.size;
  }));
  // Stay under the Worker's concurrent fetch limit. A failed parent or child
  // scan leaves the affected count absent, never a zero or a partial total.
  for (let offset = 0; offset < dependents.length; offset += 4) {
    await readGroup(dependents.slice(offset, offset + 4).map(async spec => {
      const parent = spec.parent ? selected.get(spec.parent) : null;
      if (spec.parent && !parent) return;
      const result = await scan(spec, parent?.ids);
      if (!result) return;
      if (spec.collection === 'item_images' || spec.collection === 'claim_evidences') {
        // Merge embedded and standalone representations by parent and child ID.
        for (const key of parent!.embedded) result.ids.add(key);
      }
      dependencies[spec.key ?? spec.collection] = result.ids.size;
    }));
  }
  try {
    await verifyReservations(db, tx, id, target);
  } catch (error) {
    if (!(error instanceof InvalidReference)) throw error;
    uncertainty.add('firestore_identity_reservations_unverified');
  }
  return { dependencies, uncertainty: [...uncertainty].sort() };
}

// Reservations are not removable dependencies. Future deletion must retire
// them atomically, preserve the numeric high-water mark and never free a UID or
// email. These checks corroborate expected reservations but cannot rule out aliases.
async function verifyReservations(db: DB, tx: string, id: string, target: FirestoreDocument) {
  const f = fields(db, 'users', id, target);
  const email = normalizeAccountEmail(text(f.email));
  if (!email || !Object.hasOwn(f, 'firebase_uid')) return invalid();
  const uid = nil(f.firebase_uid) ? null : text(f.firebase_uid);
  async function binding(collection: 'account_uids' | 'account_emails', value: string) {
    const key = await accountIdentityKey(value);
    const row = await db.get(collection, key, tx);
    if (!row) return invalid();
    const f = fields(db, collection, key, row);
    if (integer(f.user_id) !== id || (f.retired !== undefined && (!object(f.retired) || !tag(f.retired, 'booleanValue') || f.retired.booleanValue !== false))) return invalid();
  }
  // Run sequentially here so a validation failure never lets the transaction end
  // with another reservation read still pending.
  await binding('account_emails', email);
  if (uid !== null) await binding('account_uids', uid);
  const counter = await db.get('counters', 'users', tx);
  if (!counter || Number(integer(fields(db, 'counters', 'users', counter).last_id)) < Number(id)) return invalid();
}
