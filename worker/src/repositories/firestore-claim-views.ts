import { HttpError } from '../http.ts';
import { FirestoreFailure, type createFirestore, type FirestoreDocument, type FirestoreValue } from './firestore.ts';

export type Firestore = ReturnType<typeof createFirestore>;
export type Fields = Record<string, FirestoreValue>;
export const text = (stringValue: string): FirestoreValue => ({ stringValue });
export const int = (value: number): FirestoreValue => ({ integerValue: String(value) });
export const bool = (booleanValue: boolean): FirestoreValue => ({ booleanValue });
export const time = (timestampValue: string): FirestoreValue => ({ timestampValue });
export const nil: FirestoreValue = { nullValue: null };
export const array = (values: FirestoreValue[]): FirestoreValue => ({ arrayValue: { values } });
export const map = (fields: Fields): FirestoreValue => ({ mapValue: { fields } });
export const evidencePath = /^\/api\/v1\/uploads\/([a-f0-9]{32})$/;
export function corrupt(): never { throw new FirestoreFailure(502); }

export function isNull(value?: FirestoreValue) {
  return !!value && 'nullValue' in value && value.nullValue === null;
}
export function readText(value?: FirestoreValue) {
  if (!value || !('stringValue' in value) || typeof value.stringValue !== 'string') return corrupt();
  return value.stringValue;
}
export function optionalText(value?: FirestoreValue) { return !value || isNull(value) ? '' : readText(value); }
export function number(value?: FirestoreValue, min = 1) {
  if (!value || !('integerValue' in value) || typeof value.integerValue !== 'string') return corrupt();
  const parsed = Number(value.integerValue);
  if (!Number.isSafeInteger(parsed) || parsed < min || String(parsed) !== value.integerValue) return corrupt();
  return parsed;
}
function optionalId(value?: FirestoreValue) { return !value || isNull(value) ? null : number(value); }
export function boolean(value?: FirestoreValue) {
  if (!value || !('booleanValue' in value) || typeof value.booleanValue !== 'boolean') return corrupt();
  return value.booleanValue;
}
function optionalBool(value?: FirestoreValue) { return !value || isNull(value) ? false : boolean(value); }
function date(value?: FirestoreValue) {
  const raw = value && 'timestampValue' in value ? value.timestampValue : readText(value);
  const parsed = typeof raw === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,9})?Z$/.exec(raw);
  if (!parsed || !Number.isFinite(Date.parse(`${parsed[1]}Z`)) || new Date(`${parsed[1]}Z`).toISOString().slice(0, 19) !== parsed[1]) return corrupt();
  return raw;
}
function readArray(value?: FirestoreValue) {
  if (!value || isNull(value)) return [];
  if (!('arrayValue' in value) || !value.arrayValue || typeof value.arrayValue !== 'object') return corrupt();
  const values = value.arrayValue.values ?? [];
  if (!Array.isArray(values) || values.length > 8) return corrupt();
  return values;
}
function readMap(value: FirestoreValue) {
  if (!value || !('mapValue' in value) || !value.mapValue?.fields || typeof value.mapValue.fields !== 'object') return corrupt();
  return value.mapValue.fields;
}
export function checked(db: Firestore, collection: string, id: string | number, doc: FirestoreDocument): Fields {
  if (doc.name !== db.name(collection, String(id)) || !doc.fields || typeof doc.fields !== 'object' || Array.isArray(doc.fields)) return corrupt();
  if (typeof id === 'number' && doc.fields.id !== undefined && number(doc.fields.id) !== id) return corrupt();
  return doc.fields;
}
export function documentId(db: Firestore, collection: string, doc: FirestoreDocument) {
  const key = doc.name.split('/').at(-1) ?? '';
  const id = number({ integerValue: key });
  checked(db, collection, id, doc);
  return id;
}
export function chronological<T extends { id: number; created_at: string }>(a: T, b: T) {
  // Native Firestore timestamps can carry more precision than JS Date.
  const key = (raw: string) => { const [base, fraction = ''] = raw.slice(0, -1).split('.'); return `${base}.${fraction.padEnd(9, '0')}`; };
  const x = key(a.created_at), y = key(b.created_at);
  return x < y ? 1 : x > y ? -1 : b.id - a.id;
}

const statuses = ['PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'READY_FOR_HANDOVER', 'COMPLETED'] as const;
export type ClaimStatus = typeof statuses[number];
export type ReviewStatus = Exclude<ClaimStatus, 'PENDING' | 'COMPLETED'>;
export function statusOf(value?: FirestoreValue): ClaimStatus {
  const status = readText(value);
  if (!(statuses as readonly string[]).includes(status)) return corrupt();
  return status as ClaimStatus;
}
function evidenceUrl(value?: FirestoreValue) {
  const url = readText(value);
  if (!evidencePath.test(url)) return corrupt();
  return url;
}
function claimBase(id: number, f: Fields) {
  const key = optionalText(f.client_request_id);
  return {
    id, item_id: number(f.item_id), claimant_id: number(f.claimant_id), reason: readText(f.reason), secret_details: optionalText(f.secret_details),
    status: statusOf(f.status), review_note: optionalText(f.review_note), reviewed_by: optionalId(f.reviewed_by),
    created_at: date(f.created_at), updated_at: date(f.updated_at), ...(key ? { client_request_id: key } : {}),
  };
}
export function claimRow(id: number, f: Fields) {
  return { ...claimBase(id, f), evidences: readArray(f.evidences).map(entry => {
    const evidence = readMap(entry);
    if (number(evidence.claim_id) !== id) return corrupt();
    return { id: number(evidence.id), claim_id: id, image_url: evidenceUrl(evidence.image_url), description: optionalText(evidence.description) };
  }) };
}
export function handoverRow(id: number, f: Fields) {
  const key = optionalText(f.client_request_id);
  const images = readArray(f.evidence_images).map(evidenceUrl);
  const first = optionalText(f.evidence_image);
  if (first !== (images[0] ?? '')) return corrupt();
  return {
    id, claim_id: number(f.claim_id), item_id: number(f.item_id), recipient_id: number(f.recipient_id), staff_id: number(f.staff_id),
    recipient_name: readText(f.recipient_name), recipient_student_id: optionalText(f.recipient_student_id),
    handover_location: optionalText(f.handover_location), notes: optionalText(f.notes),
    handover_date: date(f.handover_date), created_at: date(f.created_at), evidence_image: first, evidence_images: images,
    ...(key ? { client_request_id: key } : {}),
  };
}

type Reader = (collection: string, id: number) => Promise<Fields | null>;
export function claimViews(db: Firestore, transaction?: string) {
  const reads = new Map<string, Promise<Fields | null>>();
  // Fail rather than returning a deceptively partial list. Bound duplicate joins and
  // outbound calls; route code processes each row serially (up to four in parallel).
  const get: Reader = (collection, id) => {
    const key = `${collection}/${id}`;
    const cached = reads.get(key);
    if (cached) return cached;
    if (reads.size >= 40) throw new HttpError(503, 'FIRESTORE_CLAIM_READ_LIMIT', 'Claim query exceeds the supported Firestore read budget.');
    const result = db.get(collection, String(id), transaction).then(doc => doc ? checked(db, collection, id, doc) : null);
    reads.set(key, result);
    return result;
  };
  function remember(collection: string, id: number, fields: Fields | null) { reads.set(`${collection}/${id}`, Promise.resolve(fields)); }
  async function item(id: number) {
    const f = await get('items', id);
    if (!f || !isNull(f.deleted_at)) return null;
    const categoryId = optionalId(f.category_id), locationId = optionalId(f.location_id);
    // These live joins mirror the claim API, without returning embedded user/contact data from item documents.
    const category = categoryId === null ? null : await get('categories', categoryId);
    const location = locationId === null ? null : await get('locations', locationId);
    return {
      id, title: readText(f.title), user_id: number(f.user_id), type: optionalText(f.type), status: readText(f.status),
      description: optionalText(f.description), date: optionalText(f.date), time: optionalText(f.time), color: optionalText(f.color),
      brand: optionalText(f.brand), distinct_features: optionalText(f.distinct_features),
      current_storage_location: optionalText(f.current_storage_location), custody_status: optionalText(f.custody_status),
      category_id: categoryId, location_id: locationId, is_locked: optionalBool(f.is_locked), is_hidden: optionalBool(f.is_hidden),
      created_at: f.created_at ? date(f.created_at) : null, updated_at: f.updated_at ? date(f.updated_at) : null,
      images: readArray(f.images).map(entry => {
        const image = readMap(entry);
        if (number(image.item_id) !== id) return corrupt();
        return { id: number(image.id), item_id: id, image_url: readText(image.image_url), is_primary: optionalBool(image.is_primary),
          sort_order: image.sort_order ? number(image.sort_order, 0) : 0 };
      }).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
      category: category ? { id: categoryId, name: readText(category.name) } : null,
      location: location ? { id: locationId, name: readText(location.name), code: optionalText(location.code) } : null,
    };
  }
  async function user(id: number, contact = false) {
    const f = await get('users', id);
    if (!f || !isNull(f.deleted_at)) return null;
    return { id, name: optionalText(f.name), role: optionalText(f.role), avatar: optionalText(f.avatar), avatar_url: optionalText(f.avatar_url),
      ...(contact ? { email: optionalText(f.email), phone: optionalText(f.phone), student_id: optionalText(f.student_id) } : {}),
    };
  }
  return {
    remember,
    async claim(row: ReturnType<typeof claimRow>) {
      const [relatedItem, claimant, reviewer] = await Promise.all([
        item(row.item_id), user(row.claimant_id, true), row.reviewed_by === null ? null : user(row.reviewed_by),
      ]);
      return { ...row, item: relatedItem, claimant, ...(reviewer ? { reviewer } : {}) };
    },
    async handover(row: ReturnType<typeof handoverRow>) {
      const [relatedItem, recipient, staff, claim] = await Promise.all([
        item(row.item_id), user(row.recipient_id, true), user(row.staff_id), get('claims', row.claim_id),
      ]);
      const relatedClaim = claim && isNull(claim.deleted_at) ? claimBase(row.claim_id, claim) : null;
      if (relatedClaim && (relatedClaim.claimant_id !== row.recipient_id || relatedClaim.item_id !== row.item_id)) return corrupt();
      return { ...row, item: relatedItem, recipient, staff, claim: relatedClaim };
    },
  };
}
