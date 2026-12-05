import type { AccountRow } from './accounts.ts';
import { HttpError } from '../http.ts';
import { isRole, type Role } from '../security/permissions.ts';
import { previewMediaMetadata } from './preview-media-metadata.ts';
import { type createFirestore, type FirestoreDocument, FirestoreFailure, type FirestoreValue, type FirestoreWrite } from './firestore.ts';

const users = 'users';
const uids = 'account_uids';
const emails = 'account_emails';
const counters = 'counters';
const rateLimits = 'account_rate_limits';
const directoryPageSize = 100;
const directoryMaxPages = 20;
const directoryFields = ['id', 'name', 'student_id', 'role', 'deleted_at'] as const;

type Database = ReturnType<typeof createFirestore>;
type AccountStore = Pick<Database, 'name' | 'get' | 'transact'> & Partial<Pick<Database, 'listPage'>>;
type OperationalUser = { id: number; name: string; student_id: string; role: Role };
type Fields = Record<string, FirestoreValue>;
type ProfileChanges = { name?: string; phone?: string; studentId?: string; avatarMediaId?: string };
type Enrollment = Required<Omit<ProfileChanges, 'avatarMediaId'>> & { provider: 'LOCAL' | 'GOOGLE' };
type AccountLookup = { kind: 'bound'; account: AccountRow; document: FirestoreDocument }
  | { kind: 'missing' | 'retired' };

const text = (stringValue: string): FirestoreValue => ({ stringValue });
const integer = (value: number): FirestoreValue => ({ integerValue: String(value) });
const nil: FirestoreValue = { nullValue: null };

// Imports must reserve every email (including unlinked and retired accounts), reserve
// explicitly linked UIDs and retired UIDs, and seed counters/users.last_id to the highest
// historical ID. Never release a reservation or reuse an ID on retirement.
export const normalizeAccountEmail = (email: string) => email.trim().toLowerCase();

export async function accountIdentityKey(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function invalidDocument(): never {
  throw new FirestoreFailure(502);
}

function readText(value: FirestoreValue | undefined) {
  if (!value || !('stringValue' in value) || typeof value.stringValue !== 'string') invalidDocument();
  return value.stringValue;
}

function readOptionalText(value: FirestoreValue | undefined) {
  return !value || 'nullValue' in value ? null : readText(value);
}

function readTimestamp(value: FirestoreValue | undefined) {
  if (value && 'timestampValue' in value && typeof value.timestampValue === 'string') return value.timestampValue;
  return readText(value);
}

function readOptionalTimestamp(value: FirestoreValue | undefined) {
  return !value || 'nullValue' in value ? null : readTimestamp(value);
}

function readInteger(value: FirestoreValue | undefined, minimum = 0) {
  if (!value || !('integerValue' in value) || typeof value.integerValue !== 'string') invalidDocument();
  const number = Number(value.integerValue);
  if (!Number.isSafeInteger(number) || String(number) !== value.integerValue || number < minimum) invalidDocument();
  return number;
}

function decode(document: FirestoreDocument, id: number, uid: string): AccountRow {
  const fields = document.fields ?? {};
  // The numeric row must independently corroborate the exact Firebase subject.
  if (readText(fields.firebase_uid) !== uid || !fields.deleted_at ||
      (fields.id && readInteger(fields.id, 1) !== id)) invalidDocument();
  return {
    id,
    name: readText(fields.name),
    email: readText(fields.email),
    role: readText(fields.role),
    phone: readOptionalText(fields.phone),
    student_id: readOptionalText(fields.student_id),
    avatar: readOptionalText(fields.avatar),
    avatar_url: readOptionalText(fields.avatar_url),
    auth_provider: readOptionalText(fields.auth_provider) ?? 'LOCAL',
    status: readText(fields.status),
    created_at: readTimestamp(fields.created_at),
    updated_at: readTimestamp(fields.updated_at),
    deleted_at: readOptionalTimestamp(fields.deleted_at),
    auth_revoked_at: readInteger(fields.auth_revoked_at),
    last_login_at: readOptionalTimestamp(fields.last_login_at),
    last_active_at: readOptionalTimestamp(fields.last_active_at),
    tracking_started_at: readOptionalTimestamp(fields.tracking_started_at),
  };
}

export function firestoreAccounts(db: AccountStore) {
  function put(collection: string, key: string, fields: Fields, previous?: FirestoreDocument | null): Extract<FirestoreWrite, { update: FirestoreDocument }> {
    return { update: { name: db.name(collection, key), fields }, currentDocument: previous?.updateTime
      ? { updateTime: previous.updateTime } : { exists: Boolean(previous) } };
  }

  async function lookup(uid: string, key: string, transaction?: string): Promise<AccountLookup> {
    const binding = await db.get(uids, key, transaction);
    if (!binding) return { kind: 'missing' };
    const fields = binding.fields ?? {};
    if (fields.retired && 'booleanValue' in fields.retired && fields.retired.booleanValue === true) return { kind: 'retired' };
    const id = readInteger(fields.user_id, 1);
    const document = await db.get(users, String(id), transaction);
    if (!document || document.name !== db.name(users, String(id))) invalidDocument();
    return { kind: 'bound', account: decode(document, id, uid), document };
  }

  return {
    async byFirebaseUid(uid: string, transaction?: string) {
      const result = await lookup(uid, await accountIdentityKey(uid), transaction);
      return result.kind === 'bound' ? result.account : null;
    },

    async listOperationalUsers() {
      // Transaction-scoped account readers need not implement collection scans.
      if (!db.listPage) invalidDocument();
      const directory: OperationalUser[] = [];
      const seenIds = new Set<number>();
      const seenTokens = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < directoryMaxPages; page++) {
        const { documents, nextPageToken } = await db.listPage(users, directoryPageSize, token, directoryFields);
        for (const document of documents) {
          if (typeof document?.name !== 'string') invalidDocument();
          const key = document.name.split('/').at(-1) ?? '';
          const id = Number(key);
          const fields = document.fields ?? {};
          if (!Number.isSafeInteger(id) || id < 1 || String(id) !== key || document.name !== db.name(users, key) ||
            seenIds.has(id) || (fields.id !== undefined && readInteger(fields.id, 1) !== id)) invalidDocument();
          seenIds.add(id);
          const deleted = fields.deleted_at;
          if (!deleted || typeof deleted !== 'object') invalidDocument();
          if (!('nullValue' in deleted && deleted.nullValue === null)) {
            if (!Number.isFinite(Date.parse(readTimestamp(deleted)))) invalidDocument();
            continue;
          }
          const role = readText(fields.role);
          if (!isRole(role)) invalidDocument();
          directory.push({ id, name: readText(fields.name), student_id: readOptionalText(fields.student_id) ?? '', role });
        }
        // A short page may still have a continuation. Return only after reaching the end.
        if (!nextPageToken) return directory.sort((a, b) => a.id - b.id);
        if (seenTokens.has(nextPageToken)) invalidDocument();
        seenTokens.add(nextPageToken);
        token = nextPageToken;
      }
      throw new HttpError(503, 'FIRESTORE_DIRECTORY_READ_LIMIT', 'Danh bạ vượt quá giới hạn đọc dữ liệu.');
    },

    async enroll(uid: string, email: string, prepare: () => Enrollment) {
      email = normalizeAccountEmail(email);
      const [uidKey, emailKey] = await Promise.all([accountIdentityKey(uid), accountIdentityKey(email)]);
      type Result = { account: AccountRow; created: boolean } | null;
      return db.transact<Result>(async transaction => {
        const existing = await lookup(uid, uidKey, transaction);
        if (existing.kind === 'bound') return { result: { account: existing.account, created: false }, writes: [] };
        const input = prepare();
        if (existing.kind === 'retired' || await db.get(emails, emailKey, transaction)) return { result: null, writes: [] };
        const counter = await db.get(counters, users, transaction);
        const lastId = counter ? readInteger(counter.fields?.last_id) : 0;
        if (lastId === Number.MAX_SAFE_INTEGER) invalidDocument();
        const id = lastId + 1;
        const now = new Date().toISOString();
        const fields = {
          firebase_uid: text(uid), email: text(email), name: text(input.name), phone: text(input.phone), student_id: text(input.studentId),
          role: text('USER'), status: text('ACTIVE'), auth_provider: text(input.provider), auth_revoked_at: integer(0), deleted_at: nil,
          created_at: text(now), updated_at: text(now), tracking_started_at: text(now), last_login_at: text(now), last_active_at: text(now),
        };
        const profile = put(users, String(id), fields);
        const reservation = { user_id: integer(id) };
        return {
          result: { account: decode(profile.update, id, uid), created: true },
          writes: [profile, put(uids, uidKey, reservation), put(emails, emailKey, reservation), put(counters, users, { last_id: integer(id) }, counter)],
        };
      });
    },

    async updateProfile(uid: string, prepare: (account: AccountRow) => ProfileChanges) {
      const uidKey = await accountIdentityKey(uid);
      return db.transact<AccountRow | null>(async transaction => {
        const existing = await lookup(uid, uidKey, transaction);
        if (existing.kind !== 'bound') return { result: null, writes: [] };
        // Re-check role, email, status and revocation against the transaction's live row.
        const changes = prepare(existing.account);
        const fields: Fields = { ...existing.document.fields, updated_at: text(new Date().toISOString()) };
        if (changes.name !== undefined) fields.name = text(changes.name);
        if (changes.phone !== undefined) fields.phone = text(changes.phone);
        if (changes.studentId !== undefined) fields.student_id = text(changes.studentId);
        if (changes.avatarMediaId !== undefined) {
          const media = await previewMediaMetadata(db).get(changes.avatarMediaId, transaction);
          if (!media || media.ownerId !== existing.account.id || media.state !== 'ready' || media.purpose !== 'avatar') {
            throw new HttpError(422, 'INVALID_AVATAR_MEDIA', 'Ảnh đại diện không hợp lệ hoặc không thuộc tài khoản này.');
          }
          fields.avatar_media_id = text(media.id);
          fields.avatar = fields.avatar_url = text(`/api/v1/uploads/${media.id}`);
        }
        const write = put(users, String(existing.account.id), fields, existing.document);
        return { result: decode(write.update, existing.account.id, uid), writes: [write] };
      });
    },

    async takeRateLimit(uid: string, action: 'register' | 'update' | 'media-upload' | 'media-delete', max: number, windowSeconds: number) {
      const key = `${action}_${await accountIdentityKey(uid)}`;
      const now = Math.floor(Date.now() / 1000);
      const window = now - (now % windowSeconds);
      return db.transact(async transaction => {
        const row = await db.get(rateLimits, key, transaction);
        const previousWindow = row ? readInteger(row.fields?.window_start) : 0;
        const hits = row && previousWindow >= window ? readInteger(row.fields?.hits, 1) : 0;
        if (hits >= max) return { result: false, writes: [] };
        const write = put(rateLimits, key, { window_start: integer(Math.max(previousWindow, window)), hits: integer(hits + 1) }, row);
        return { result: true, writes: [write] };
      });
    },
  };
}

export type FirestoreAccounts = ReturnType<typeof firestoreAccounts>;
