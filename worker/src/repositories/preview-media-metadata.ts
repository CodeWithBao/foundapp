import { HttpError } from '../http.ts';
import { FirestoreFailure, type createFirestore, type FirestoreDocument, type FirestoreValue, type FirestoreWrite } from './firestore.ts';
import { MAX_PREVIEW_IMAGE_BYTES } from './preview-media-bytes.ts';
import { hasPermission, type Role } from '../security/permissions.ts';

export const PREVIEW_MEDIA_COLLECTION = 'preview_media';
export const PREVIEW_MEDIA_ID = /^[a-f0-9]{32}$/;
export type PreviewMediaPurpose = 'general' | 'avatar' | 'evidence';
export type PreviewMediaContentType = 'image/jpeg' | 'image/png' | 'image/webp';
export type PreviewMediaState = 'pending' | 'ready' | 'deleting' | 'deleted';
type Scope = 'item' | 'claim' | 'handover';
type MediaReference = { scope: Scope; targetId: number };
export type PreviewMedia = {
  id: string;
  ownerId: number;
  purpose: PreviewMediaPurpose;
  contentType: PreviewMediaContentType;
  size: number;
  sha256: string;
  state: PreviewMediaState;
  createdAt: string;
  updatedAt: string;
  reference?: MediaReference;
};
export type PreviewMediaDraft = Omit<PreviewMedia, 'state' | 'createdAt' | 'updatedAt' | 'reference'>;

type Firestore = Pick<ReturnType<typeof createFirestore>, 'name' | 'get' | 'transact'>;
type Fields = Record<string, FirestoreValue>;
const text = (stringValue: string): FirestoreValue => ({ stringValue });
const integer = (number: number): FirestoreValue => ({ integerValue: String(number) });
const invalid = () => new FirestoreFailure(502);
const invalidAttachment = () => new HttpError(400, 'INVALID_REQUEST', 'Ảnh đính kèm không hợp lệ hoặc đã được sử dụng.');
const inUse = () => new HttpError(409, 'MEDIA_IN_USE', 'Ảnh đang được sử dụng và không thể xóa.');
const scopes = { item: 'items', claim: 'claims', handover: 'handover_records' } as const;
const urlOf = (id: string) => `/api/v1/uploads/${id}`;
const sameInteger = (value: FirestoreValue | undefined, expected: number) =>
  Boolean(value && 'integerValue' in value && value.integerValue === String(expected));
const sameText = (value: FirestoreValue | undefined, expected: string) =>
  Boolean(value && 'stringValue' in value && value.stringValue === expected);
const explicitNull = (value: FirestoreValue | undefined) => Boolean(value && 'nullValue' in value && value.nullValue === null);

function imageList(value: FirestoreValue | undefined) {
  return value && 'arrayValue' in value && Array.isArray(value.arrayValue.values) ? value.arrayValue.values : [];
}

function mappedImage(value: FirestoreValue, key: string) {
  return 'mapValue' in value ? value.mapValue.fields?.[key] : undefined;
}

function readText(value: FirestoreValue | undefined) {
  if (!value || !('stringValue' in value) || typeof value.stringValue !== 'string') throw invalid();
  return value.stringValue;
}

function readInteger(value: FirestoreValue | undefined) {
  if (!value || !('integerValue' in value) || typeof value.integerValue !== 'string') throw invalid();
  const number = Number(value.integerValue);
  if (!Number.isSafeInteger(number) || number < 1 || String(number) !== value.integerValue) throw invalid();
  return number;
}

export function isPreviewMediaPurpose(value: unknown): value is PreviewMediaPurpose {
  return value === 'general' || value === 'avatar' || value === 'evidence';
}

export function samePreviewMedia(a: PreviewMediaDraft, b: PreviewMediaDraft) {
  return a.id === b.id && a.ownerId === b.ownerId && a.purpose === b.purpose &&
    a.contentType === b.contentType && a.size === b.size && a.sha256 === b.sha256;
}

export function previewMediaMetadata(db: Firestore) {
  const name = (id: string) => db.name(PREVIEW_MEDIA_COLLECTION, id);
  async function lookup(id: string, transaction?: string) {
    if (!PREVIEW_MEDIA_ID.test(id)) throw invalid();
    const doc = await db.get(PREVIEW_MEDIA_COLLECTION, id, transaction);
    if (!doc) return null;
    if (doc.name !== name(id)) throw invalid();
    const fields = doc.fields ?? {};
    const purpose = readText(fields.purpose);
    const state = readText(fields.state);
    const contentType = readText(fields.content_type);
    const sha256 = readText(fields.sha256);
    const size = readInteger(fields.size);
    const ownerId = readInteger(fields.owner_id);
    const createdAt = readText(fields.created_at);
    const updatedAt = readText(fields.updated_at);
    if (!isPreviewMediaPurpose(purpose) || !/^[a-f0-9]{64}$/.test(sha256) || size > MAX_PREVIEW_IMAGE_BYTES ||
        (contentType !== 'image/jpeg' && contentType !== 'image/png' && contentType !== 'image/webp') ||
        (state !== 'pending' && state !== 'ready' && state !== 'deleting' && state !== 'deleted') ||
        !validTime(createdAt) || !validTime(updatedAt) || updatedAt < createdAt) throw invalid();
    let reference: MediaReference | undefined;
    for (const scope of ['item', 'claim', 'handover'] as const) {
      const key = fields[`${scope}_id`];
      if (!key || explicitNull(key)) continue;
      if (reference || purpose !== (scope === 'item' ? 'general' : 'evidence') || state !== 'ready') throw invalid();
      reference = { scope, targetId: readInteger(key) };
    }
    const media: PreviewMedia = { id, ownerId, purpose, state, contentType, size, sha256, createdAt, updatedAt, ...(reference ? { reference } : {}) };
    return { doc, media };
  }

  function transition(entry: { doc: FirestoreDocument; media: PreviewMedia }, state: PreviewMediaState) {
    const { doc, media } = entry;
    if (!doc.updateTime) throw invalid();
    const now = new Date().toISOString();
    const updatedAt = now < media.updatedAt ? media.updatedAt : now;
    const fields: Fields = { ...doc.fields, state: text(state), updated_at: text(updatedAt) };
    const write: FirestoreWrite = { update: { name: doc.name, fields }, currentDocument: { updateTime: doc.updateTime } };
    return { result: { ...media, state, updatedAt }, writes: [write] };
  }

  function finish(expected: PreviewMedia, from: PreviewMediaState, to: PreviewMediaState) {
    return db.transact(async transaction => {
      const current = await lookup(expected.id, transaction);
      if (!current || !samePreviewMedia(current.media, expected) || current.media.createdAt !== expected.createdAt) throw invalid();
      return current.media.state === from ? transition(current, to) : { result: current.media, writes: [] };
    });
  }

  return {
    async isCurrentAvatar(media: PreviewMedia) {
      if (media.purpose !== 'avatar' || media.state !== 'ready') return false;
      const ownerKey = String(media.ownerId);
      const user = await db.get('users', ownerKey);
      if (!user || user.name !== db.name('users', ownerKey)) return false;
      const { status, deleted_at: deleted, avatar_media_id: avatar } = user.fields ?? {};
      return Boolean(status && 'stringValue' in status && status.stringValue === 'ACTIVE' &&
        deleted && 'nullValue' in deleted && avatar && 'stringValue' in avatar && avatar.stringValue === media.id);
    },
    async canViewReference(media: PreviewMedia, actor: { id: number; role: Role } | null) {
      const link = media.reference;
      if (!link || media.state !== 'ready' || (link.scope !== 'item' && !actor)) return false;
      const collection = scopes[link.scope];
      const key = String(link.targetId);
      const target = await db.get(collection, key);
      if (!target || target.name !== db.name(collection, key)) return false;
      const fields = target.fields ?? {};
      if (!explicitNull(fields.deleted_at) || (fields.id && !sameInteger(fields.id, link.targetId))) return false;
      const url = urlOf(media.id);
      if (link.scope === 'item') {
        const hidden = fields.is_hidden;
        return Boolean(hidden && 'booleanValue' in hidden && hidden.booleanValue === false &&
          sameInteger(fields.user_id, media.ownerId) && imageList(fields.images).some(image =>
            sameInteger(mappedImage(image, 'item_id'), link.targetId) && sameText(mappedImage(image, 'image_url'), url)));
      }
      if (!actor || media.purpose !== 'evidence') return false;
      const staff = hasPermission(actor.role, 'claims.review') || hasPermission(actor.role, 'handovers.complete');
      if (link.scope === 'claim') {
        return sameInteger(fields.claimant_id, media.ownerId) && (actor.id === media.ownerId || staff) &&
          imageList(fields.evidences).some(image => sameInteger(mappedImage(image, 'claim_id'), link.targetId) &&
            sameText(mappedImage(image, 'image_url'), url));
      }
      return sameInteger(fields.staff_id, media.ownerId) && (sameInteger(fields.recipient_id, actor.id) || staff) &&
        imageList(fields.evidence_images).some(image => sameText(image, url));
    },
    // Link or unlink in the same transaction as the parent record.
    async prepareLink(id: string, ownerId: number, purpose: 'general' | 'evidence', scope: Scope, targetId: number, transaction: string): Promise<FirestoreWrite | null> {
      if (!PREVIEW_MEDIA_ID.test(id) || !Number.isSafeInteger(targetId) || targetId < 1 || purpose !== (scope === 'item' ? 'general' : 'evidence')) throw invalidAttachment();
      const entry = await lookup(id, transaction);
      if (!entry?.doc.updateTime || entry.media.state !== 'ready' || entry.media.purpose !== purpose || entry.media.ownerId !== ownerId) throw invalidAttachment();
      if (entry.media.reference) {
        if (entry.media.reference.scope === scope && entry.media.reference.targetId === targetId) return null;
        throw invalidAttachment();
      }
      return { update: { name: entry.doc.name, fields: { ...entry.doc.fields, [`${scope}_id`]: integer(targetId), cleanup_eligible: { booleanValue: false } } },
        currentDocument: { updateTime: entry.doc.updateTime } };
    },
    async prepareItemUnlink(id: string, ownerId: number, itemId: number, transaction: string): Promise<FirestoreWrite | null> {
      if (!PREVIEW_MEDIA_ID.test(id)) throw invalidAttachment();
      const entry = await lookup(id, transaction);
      if (!entry) return null; // Imported legacy media is not in the Preview byte store.
      if (!entry.doc.updateTime || entry.media.ownerId !== ownerId || entry.media.reference?.scope !== 'item' ||
        entry.media.reference.targetId !== itemId) throw invalidAttachment();
      const now = new Date().toISOString();
      const fields: Fields = { ...entry.doc.fields, updated_at: text(now < entry.media.updatedAt ? entry.media.updatedAt : now),
        cleanup_eligible: { booleanValue: true } };
      delete fields.item_id;
      return { update: { name: entry.doc.name, fields }, currentDocument: { updateTime: entry.doc.updateTime } };
    },
    async get(id: string, transaction?: string) {
      return (await lookup(id, transaction))?.media ?? null;
    },
    reserve(draft: PreviewMediaDraft, authorizeOwner: (transaction: string) => Promise<number>) {
      return db.transact(async transaction => {
        // Fence a reservation (including replays) against archive, revocation,
        // and eventual account retirement using the same transaction snapshot.
        if (await authorizeOwner(transaction) !== draft.ownerId) {
          throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ hoặc tài khoản không còn hoạt động.');
        }
        const current = await lookup(draft.id, transaction);
        if (current) return { result: current.media, writes: [] };
        const now = new Date().toISOString();
        const fields: Fields = {
          owner_id: integer(draft.ownerId), purpose: text(draft.purpose), content_type: text(draft.contentType),
          size: integer(draft.size), sha256: text(draft.sha256), state: text('pending'),
          cleanup_eligible: { booleanValue: draft.purpose !== 'avatar' },
          created_at: text(now), updated_at: text(now),
        };
        const result: PreviewMedia = { ...draft, state: 'pending', createdAt: now, updatedAt: now };
        return { result, writes: [{ update: { name: name(draft.id), fields }, currentDocument: { exists: false } }] };
      });
    },
    markReady: (pending: PreviewMedia) => finish(pending, 'pending', 'ready'),
    beginDelete(id: string, ownerId: number) {
      return db.transact(async transaction => {
        const current = await lookup(id, transaction);
        if (!current || current.media.ownerId !== ownerId) return { result: null, writes: [] };
        if (current.media.state === 'deleting' || current.media.state === 'deleted') return { result: current.media, writes: [] };
        if (current.media.reference) throw inUse();
        if (current.media.purpose === 'avatar') {
          const user = await db.get('users', String(ownerId), transaction);
          if (!user || user.name !== db.name('users', String(ownerId))) throw invalid();
          const avatar = user.fields?.avatar_media_id;
          if (avatar && !('nullValue' in avatar) && readText(avatar) === id) {
            throw new HttpError(409, 'MEDIA_IN_USE', 'Hãy đổi ảnh đại diện trước khi xóa ảnh này.');
          }
        }
        return transition(current, 'deleting');
      });
    },
    beginAbandonedCleanup(id: string, ownerId: number, cutoffs: Partial<Record<PreviewMediaState, string>>) {
      return db.transact(async transaction => {
        const current = await lookup(id, transaction);
        if (!current || current.media.ownerId !== ownerId || current.media.reference) return { result: null, writes: [] };
        const cutoff = cutoffs[current.media.state];
        if (!cutoff || current.media.state === 'deleted' || current.media.updatedAt > cutoff) return { result: null, writes: [] };
        if (current.media.state === 'deleting') return { result: current.media, writes: [] };
        if (current.media.purpose === 'avatar') {
          const user = await db.get('users', String(ownerId), transaction);
          if (!user || user.name !== db.name('users', String(ownerId))) return { result: null, writes: [] };
          const avatar = user.fields?.avatar_media_id;
          if (avatar && !explicitNull(avatar) && readText(avatar) === id) return { result: null, writes: [] };
        }
        return transition(current, 'deleting');
      });
    },
    markDeleted: (deleting: PreviewMedia) => finish(deleting, 'deleting', 'deleted'),
  };
}

function validTime(time: string) {
  const timestamp = new Date(time);
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === time;
}

export type PreviewMediaMetadata = ReturnType<typeof previewMediaMetadata>;
