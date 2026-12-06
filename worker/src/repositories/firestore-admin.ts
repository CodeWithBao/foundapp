import { HttpError } from '../http.ts';
import { isRole, requirePermission, type Permission, type Role } from '../security/permissions.ts';
import type { Identity } from '../security/firebase.ts';
import type { UserFilters, Page } from './admin.ts';
import { firestoreAccounts } from './firestore-accounts.ts';
import { discoverFirestoreUserDependencies, unverifiedPermanentDelete } from './firestore-admin-retention.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { type createFirestore, type FirestoreDocument, type FirestoreValue, type FirestoreWrite, FirestoreFailure } from './firestore.ts';

type DB = ReturnType<typeof createFirestore>;
type Fields = Record<string, FirestoreValue>;
type Operation = 'role' | 'status' | 'archive' | 'restore';
type Change = { ids: number[]; operation: Operation; role?: Role; status?: 'ACTIVE' | 'BANNED' | 'INACTIVE'; reason: string; ip: string };
const text = (stringValue: string): FirestoreValue => ({ stringValue });
const int = (value: number): FirestoreValue => ({ integerValue: String(value) });
const nil: FirestoreValue = { nullValue: null };
const nullish = (v?: FirestoreValue) => v === undefined || ('nullValue' in v && v.nullValue === null);
const corrupt = (): never => { throw new FirestoreFailure(502); };
const readText = (v?: FirestoreValue): string => v && 'stringValue' in v && typeof v.stringValue === 'string' ? v.stringValue : corrupt();
const optionalText = (v?: FirestoreValue) => nullish(v) ? '' : readText(v);
const integer = (v?: FirestoreValue, min = 0) => {
  if (!v || !('integerValue' in v) || typeof v.integerValue !== 'string') return corrupt();
  const n = Number(v.integerValue);
  if (!Number.isSafeInteger(n) || n < min || String(n) !== v.integerValue) return corrupt();
  return n;
};
const date = (v?: FirestoreValue): string | null => {
  if (nullish(v)) return null;
  const raw = v && 'timestampValue' in v ? v.timestampValue : readText(v);
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(raw) || !Number.isFinite(Date.parse(raw))) return corrupt();
  return raw;
};
const failure = (status: number, code: string, message: string): never => { throw new HttpError(status, code, message); };
const limitError = (): never => failure(503, 'FIRESTORE_ADMIN_READ_LIMIT', 'Admin query exceeds the supported Firestore read budget.');
const conflict = (message: string): never => failure(409, 'ACCOUNT_CONFLICT', message);

export function firestoreAdmin(db: DB, identity: Identity) {
  const accounts = firestoreAccounts(db);
  async function actor(tx: string, permission: Permission) {
    const current = await requireFirestoreAccount(accounts, identity, tx);
    requirePermission(current.role, permission);
    return current;
  }
  async function scan(collection: string, tx: string) {
    const docs = await db.runQuery(collection, [], 101, { transaction: tx, orderBy: [{ field: '__name__', direction: 'ASCENDING' }] });
    if (docs.length > 100) return limitError();
    return docs;
  }
  function fields(collection: string, id: string, doc: FirestoreDocument) {
    if (doc.name !== db.name(collection, id) || !doc.fields || typeof doc.fields !== 'object') return corrupt();
    return doc.fields;
  }
  function numericId(collection: string, doc: FirestoreDocument) {
    const id = doc.name.split('/').at(-1) ?? '';
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return corrupt();
    const f = fields(collection, id, doc);
    if (f.id && integer(f.id, 1) !== Number(id)) return corrupt();
    return Number(id);
  }
  function project(doc: FirestoreDocument) {
    const id = numericId('users', doc), f = doc.fields!;
    const role = readText(f.role), status = readText(f.status);
    if (!isRole(role) || !['ACTIVE', 'BANNED', 'INACTIVE'].includes(status) || !f.deleted_at) return corrupt();
    const deleted_at = date(f.deleted_at), created_at = date(f.created_at), updated_at = date(f.updated_at);
    if (!created_at || !updated_at) return corrupt();
    const tracking_started_at = date(f.tracking_started_at), last_login_at = date(f.last_login_at), last_active_at = date(f.last_active_at);
    return { id, name: readText(f.name), email: readText(f.email), role, status: deleted_at ? 'DELETED' : status,
      phone: optionalText(f.phone), student_id: optionalText(f.student_id), avatar: optionalText(f.avatar),
      avatar_url: optionalText(f.avatar_url), auth_provider: optionalText(f.auth_provider), created_at, updated_at,
      tracking_started_at, last_login_at, last_active_at, login_state: !tracking_started_at ? 'unknown' : !last_login_at ? 'never' : 'logged_in',
      deleted_at, deleted_by: nullish(f.deleted_by) ? null : integer(f.deleted_by, 1), delete_reason: optionalText(f.delete_reason) };
  }
  function put(collection: string, id: string, f: Fields, previous?: FirestoreDocument): FirestoreWrite {
    if (previous && !previous.updateTime) return corrupt();
    return { update: { name: db.name(collection, id), fields: f }, currentDocument: previous ? { updateTime: previous.updateTime! } : { exists: false } };
  }
  function audit(doc: FirestoreDocument) {
    const id = doc.name.split('/').at(-1) ?? '';
    const f = fields('audit_logs', id, doc);
    const created_at = date(f.created_at);
    if (!created_at) return corrupt();
    return { id, user_id: nullish(f.user_id) ? 0 : integer(f.user_id, 1), user_name: optionalText(f.user_name),
      action: readText(f.action), entity: optionalText(f.entity) || optionalText(f.target_type),
      entity_id: nullish(f.entity_id) ? (nullish(f.target_id) ? 0 : integer(f.target_id, 1)) : integer(f.entity_id, 1),
      description: optionalText(f.description), ip_address: optionalText(f.ip_address), created_at };
  }
  return {
    async users(filter: UserFilters) {
      return db.transact(async tx => {
        await actor(tx, 'users.read');
        let rows = (await scan('users', tx)).map(project).filter(u => filter.status === 'DELETED' ? !!u.deleted_at : !u.deleted_at);
        const cutoff = Date.now();
        rows = rows.filter(u => {
          const search = filter.search.toLocaleLowerCase();
          const active = u.tracking_started_at && u.last_active_at ? Date.parse(u.last_active_at) : null;
          return (!filter.role || u.role === filter.role) && (!filter.status || u.status === filter.status) &&
            (!search || [u.name, u.email, u.student_id].some(v => v.toLocaleLowerCase().includes(search))) &&
            (!filter.loginState || u.login_state === filter.loginState) &&
            (!filter.inactivityDays || (active !== null && active < cutoff - filter.inactivityDays * 86400000)) &&
            (!filter.activeWithinDays || (active !== null && active >= cutoff - filter.activeWithinDays * 86400000)) &&
            (!filter.createdFrom || Date.parse(u.created_at) >= Date.parse(filter.createdFrom)) &&
            (!filter.createdTo || Date.parse(u.created_at) < Date.parse(filter.createdTo)) &&
            (!filter.activeFrom || (active !== null && active >= Date.parse(filter.activeFrom))) &&
            (!filter.activeTo || (active !== null && active < Date.parse(filter.activeTo)));
        });
        const activeSort = filter.sort.startsWith('last_active');
        const ascending = filter.sort.endsWith('_asc');
        rows.sort((a, b) => {
          const x = activeSort && a.tracking_started_at ? a.last_active_at : activeSort ? null : a.created_at;
          const y = activeSort && b.tracking_started_at ? b.last_active_at : activeSort ? null : b.created_at;
          if (!x || !y) return x ? -1 : y ? 1 : b.id - a.id;
          return (Date.parse(x) - Date.parse(y)) * (ascending ? 1 : -1) || (ascending ? a.id - b.id : b.id - a.id);
        });
        return { result: { users: rows.slice((filter.page - 1) * filter.limit, filter.page * filter.limit), total: rows.length, page: filter.page, limit: filter.limit }, writes: [] };
      });
    },
    async user(id: number) {
      return db.transact(async tx => {
        await actor(tx, 'users.read');
        const doc = await db.get('users', String(id), tx);
        if (!doc) return failure(404, 'NOT_FOUND', 'User not found');
        const user = project(doc);
        const { dependencies, uncertainty } = await discoverFirestoreUserDependencies(db, tx, id, doc);
        const blockers = Object.keys(dependencies).filter(key => dependencies[key] > 0).sort();
        if (!user.deleted_at) blockers.unshift('account_not_archived');
        return { result: { user, dependencies, can_permanently_delete: false,
          permanent_delete_blockers: [...blockers, ...uncertainty, unverifiedPermanentDelete] }, writes: [] };
      });
    },
    async rejectPermanentDelete(parse: () => Promise<number>): Promise<never> {
      return db.transact<never>(async tx => {
        const current = await actor(tx, 'users.delete');
        const id = await parse();
        if (current.id === id) return failure(403, 'FORBIDDEN', 'Cannot disable, delete or demote your own account');
        const doc = await db.get('users', String(id), tx);
        if (!doc) return failure(404, 'NOT_FOUND', 'User not found');
        if (!project(doc).deleted_at) return conflict('Archive the account before permanent deletion');
        const { dependencies } = await discoverFirestoreUserDependencies(db, tx, id, doc);
        if (Object.values(dependencies).some(count => count > 0)) {
          return conflict('Account has retained dependencies and cannot be permanently deleted');
        }
        // No deletion, audit event or retirement marker is ever written by this
        // path, even when all known dependency counts are zero. See the inventory
        // helper for guarantees a destructive implementation would still need.
        return failure(503, 'FIRESTORE_PERMANENT_DELETE_UNAVAILABLE', 'Permanent deletion is unavailable until all retained dependencies can be verified.');
      });
    },
    async logs(page: Page, id?: number) {
      return db.transact(async tx => {
        await actor(tx, 'audit.read');
        const logs = (await scan('audit_logs', tx)).map(audit).filter(log => id === undefined || (log.entity.toUpperCase() === 'USER' && log.entity_id === id));
        logs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id));
        return { result: { logs: logs.slice((page.page - 1) * page.limit, page.page * page.limit), total: logs.length, ...page }, writes: [] };
      });
    },
    async stats(monthly: boolean) {
      return db.transact(async tx => {
        await actor(tx, 'statistics.read');
        const users = monthly ? [] : (await scan('users', tx)).map(project);
        const items = await scan('items', tx);
        const claims = monthly ? [] : await scan('claims', tx);
        const totals = { total_users: users.filter(u => !u.deleted_at).length, total_lost_items: 0, total_found_items: 0,
          total_returned_items: 0, total_claims: 0, total_pending_claims: 0 };
        const months = Array.from({ length: 12 }, (_, i) => ({ month: `T${i + 1}`, lost: 0, found: 0 }));
        for (const doc of items) {
          numericId('items', doc);
          const f = doc.fields!;
          if (!f.deleted_at) return corrupt();
          if (!nullish(f.deleted_at)) continue;
          const type = readText(f.type), status = readText(f.status), created = date(f.created_at);
          if (!created || (type !== 'LOST' && type !== 'FOUND')) return corrupt();
          if (type === 'LOST') totals.total_lost_items++; else totals.total_found_items++;
          if (status === 'RETURNED') totals.total_returned_items++;
          const when = new Date(created);
          if (when.getUTCFullYear() === new Date().getUTCFullYear()) months[when.getUTCMonth()][type === 'LOST' ? 'lost' : 'found']++;
        }
        for (const doc of claims) {
          numericId('claims', doc);
          const f = doc.fields!;
          if (!f.deleted_at) return corrupt();
          if (!nullish(f.deleted_at)) continue;
          totals.total_claims++;
          if (readText(f.status) === 'PENDING') totals.total_pending_claims++;
        }
        return { result: monthly ? months : totals, writes: [] };
      });
    },
    async mutate(change: Change) {
      const permission = { role: 'roles.manage', status: 'users.ban', archive: 'users.delete', restore: 'users.restore' } as const;
      return db.transact(async tx => {
        const current = await actor(tx, permission[change.operation]);
        if (change.role && change.operation === 'status') requirePermission(current.role, 'roles.manage');
        const docs: FirestoreDocument[] = [];
        for (const id of change.ids) {
          const doc = await db.get('users', String(id), tx);
          if (!doc) return failure(404, 'NOT_FOUND', 'User not found');
          const u = project(doc);
          if (id === current.id && (change.operation === 'archive' || (change.role && change.role !== 'ADMIN') || (change.status && change.status !== 'ACTIVE'))) {
            return failure(403, 'FORBIDDEN', 'Cannot disable, delete or demote your own account');
          }
          if (change.operation === 'restore' ? !u.deleted_at : !!u.deleted_at) return conflict(change.operation === 'restore' ? 'Account is not archived' : 'Restore the archived account before changing it');
          docs.push(doc);
        }
        // The authenticated actor is an active administrator and cannot remove
        // themself. Reading both actor and every target in the transaction makes
        // concurrent cross-demotions conflict and retry against live authority.
        const now = new Date().toISOString();
        const writes: FirestoreWrite[] = [], users = [];
        for (const doc of docs) {
          const before = project(doc), id = before.id, f = doc.fields!;
          const epoch = integer(f.auth_revoked_at);
          const nextEpoch = Math.max(Math.floor(Date.now() / 1000), epoch + 1);
          if (!Number.isSafeInteger(nextEpoch)) return corrupt();
          const next: Fields = { ...f, role: change.role ? text(change.role) : f.role,
            status: change.operation === 'restore' ? text('INACTIVE') : change.status ? text(change.status) : f.status,
            updated_at: text(now), auth_revoked_at: int(nextEpoch) };
          if (change.operation === 'archive') { next.deleted_at = text(now); next.deleted_by = int(current.id); next.delete_reason = text(change.reason); }
          if (change.operation === 'restore') { next.deleted_at = nil; next.deleted_by = nil; next.delete_reason = text(''); }
          const action = { role: 'UPDATE_USER_ROLE', status: 'UPDATE_USER_STATUS', archive: 'ARCHIVE_USER', restore: 'RESTORE_USER' }[change.operation];
          const eventId = crypto.randomUUID().replaceAll('-', '');
          const newDoc = { name: doc.name, fields: next };
          const after = project(newDoc);
          const description = `${action} user #${id}; status ${before.status} -> ${after.status}; role ${before.role} -> ${after.role}${change.reason ? `; reason: ${change.reason}` : ''}`;
          writes.push(put('users', String(id), next, doc), put('audit_logs', eventId, { user_id: int(current.id), user_name: text(current.name),
            action: text(action), entity: text('USER'), entity_id: int(id), description: text(description), ip_address: text(change.ip), created_at: text(now) }));
          users.push(after);
        }
        return { result: users, writes };
      });
    },
  };
}
