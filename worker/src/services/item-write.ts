import { HttpError, jsonObject } from '../http.ts';
import { createItem, deleteItem, getItemState, updateItem, type ItemContent, type ItemPatch, type ItemReport } from '../repositories/item-write.ts';
import { hasPermission, type Role } from '../security/permissions.ts';

export const ITEMS_PATH = '/api/v1/items';
export type ItemWriteActor = { id: number; role: Role };

const contentLimits = {
  title: 255, date: 20, time: 20, description: 8000,
  color: 50, brand: 100, distinct_features: 4000, image_fingerprint: 128,
} as const;
const contentFields = [...Object.keys(contentLimits), 'category_id', 'location_id'];
const custodyFields = ['current_storage_location', 'custody_status'];
const createFields = new Set(['client_request_id', 'type', 'images', ...contentFields, ...custodyFields]);
const updateFields = new Set(['status', 'images', ...contentFields, ...custodyFields]);
const uploadPath = /^\/api\/v1\/uploads\/[A-Za-z0-9_.~-]{1,40}$/;
const control = /[\x00-\x1f\x7f]/u;
const multilineControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;
const unpairedSurrogate = /[\ud800-\udfff]/u;

const invalid = (name: string) => new HttpError(400, 'INVALID_REQUEST', `Invalid ${name}`);
const forbidden = (message = 'Permission denied to mutate this item') => new HttpError(403, 'FORBIDDEN', message);
const conflict = (message = 'Item is locked or has business records') => new HttpError(409, 'ITEM_CONFLICT', message);
export { invalid as invalidItemWrite, forbidden as forbiddenItemWrite, conflict as itemWriteConflict };

function checkFields(body: Record<string, unknown>, allowed: Set<string>) {
  if (Object.keys(body).some(name => !allowed.has(name))) throw invalid('item fields');
}

function text(value: unknown, name: string, max: number, multiline = false) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || (multiline ? multilineControl : control).test(value) || unpairedSurrogate.test(value)) {
    throw invalid(name);
  }
  const trimmed = value.trim();
  if ([...trimmed].length > max) throw invalid(name);
  return trimmed;
}

function positiveId(value: unknown, name: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid(name);
  return value;
}

function parseContent(body: Record<string, unknown>): Partial<ItemContent> {
  const output: Partial<ItemContent> = {};
  for (const name of Object.keys(contentLimits) as (keyof typeof contentLimits)[]) {
    if (body[name] === undefined) continue;
    output[name] = text(body[name], name, contentLimits[name], name === 'description' || name === 'distinct_features');
  }
  for (const name of ['category_id', 'location_id'] as const) {
    if (body[name] !== undefined) output[name] = positiveId(body[name], name);
  }
  if (output.date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(output.date) || output.date.startsWith('0000')) throw invalid('date');
    const parsed = new Date(`${output.date}T00:00:00Z`);
    if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== output.date) throw invalid('date');
  }
  if (output.time && !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(output.time)) throw invalid('time');
  return output;
}

function parseImages(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw invalid('images');
  return value.map(entry => {
    const url = text(entry, 'image URL', 2048);
    if (!uploadPath.test(url) || /\/\.{1,2}$/.test(url)) throw invalid('image URL');
    return url;
  });
}

function requestKey(request: Request, body: unknown) {
  const normalize = (value: unknown) => {
    const key = text(value, 'client_request_id', 64);
    if (new TextEncoder().encode(key).length > 64) throw invalid('client_request_id');
    return key;
  };
  const bodyKey = normalize(body);
  const headerKey = normalize(request.headers.get('Idempotency-Key') ?? undefined);
  if (bodyKey && headerKey && bodyKey !== headerKey) throw invalid('client_request_id');
  return bodyKey || headerKey || null;
}

export async function parseItemReport(request: Request): Promise<ItemReport> {
  const body = await jsonObject(request, 64 * 1024);
  checkFields(body, createFields);
  for (const key of custodyFields) {
    if (body[key] === undefined || body[key] === '') continue;
    if (typeof body[key] !== 'string') throw invalid(key);
    throw forbidden('Warehouse custody cannot be assigned when creating a personal post');
  }
  const type = body.type;
  if (type !== 'LOST' && type !== 'FOUND') throw invalid('item type');
  const content = parseContent(body);
  const { title, category_id, location_id } = content;
  if (!title) throw invalid('title');
  if (!category_id) throw invalid('category_id');
  if (!location_id) throw invalid('location_id');
  return {
    type, title, category_id, location_id,
    date: content.date ?? '', time: content.time ?? '', description: content.description ?? '',
    color: content.color ?? '', brand: content.brand ?? '', distinct_features: content.distinct_features ?? '',
    image_fingerprint: content.image_fingerprint ?? '',
    clientRequestId: requestKey(request, body.client_request_id), images: parseImages(body.images),
  };
}

export async function reportItem(db: D1Database, request: Request, actor: ItemWriteActor) {
  const result = await createItem(db, actor.id, await parseItemReport(request));
  if (result.deleted) throw conflict('This item request belongs to a deleted item');
  // Go returns the original item for a valid, actor-scoped request key; a
  // replay does not need the original uploads to still exist.
  if (result.id !== null) return result.id;
  if (!result.catalogOK) throw invalid('category or location');
  if (!result.imagesOK) throw invalid('image uploads');
  throw new Error('Missing item after report transaction');
}

export async function parseItemEdit(request: Request) {
  const body = await jsonObject(request, 64 * 1024);
  checkFields(body, updateFields);
  const content = parseContent(body);
  // Like the Go update DTO, empty strings and an empty image array do not
  // clear existing fields or remove attached images.
  const patch: ItemPatch = Object.fromEntries(Object.entries(content).filter(([, value]) => value !== ''));
  const images = parseImages(body.images);
  const contentChanges = Object.keys(patch).length > 0 || images.length > 0;
  const storage = text(body.current_storage_location, 'current_storage_location', 255);
  const custody = text(body.custody_status, 'custody_status', 50);
  const custodyChanges = !!(storage || custody);
  const status = text(body.status, 'status', 30);
  return { patch, images, contentChanges, storage, custody, custodyChanges, status };
}

type ItemEditState = { user_id: number; type: ItemReport['type']; status: string | null;
  is_locked: boolean | number | null; is_hidden: boolean | number | null; active_claims: boolean | number };

export function resolveItemEdit(item: ItemEditState, actor: ItemWriteActor, input: Awaited<ReturnType<typeof parseItemEdit>>) {
  const { images, contentChanges, storage, custody, custodyChanges, status } = input;
  const patch = { ...input.patch };
  const owner = item.user_id === actor.id;
  const inventory = hasPermission(actor.role, 'inventory.manage');
  if ((!owner && !inventory) || (!owner && contentChanges) || (!inventory && custodyChanges)) throw forbidden();
  if (status === 'RETURNED') throw forbidden('Complete a handover to mark an item returned');
  if (status && status !== item.type && status !== 'CLOSED') {
    if (!inventory) throw forbidden();
    throw invalid('item status');
  }
  if (custody && custody !== 'self' && custody !== 'handed_over') throw invalid('custody status');
  if (new TextEncoder().encode(storage).length > 255) throw invalid('current_storage_location');
  if (item.status === 'RETURNED') throw conflict();
  const statusChanges = !!status && status !== item.status;
  const allowLocked = inventory && !contentChanges && !statusChanges;
  if ((item.is_locked || item.active_claims) && !allowLocked) throw conflict();
  if ((contentChanges || !inventory) && (item.is_hidden || item.status !== item.type)) throw conflict();
  if (status === item.type || status === 'CLOSED') patch.status = status;
  if (storage) patch.current_storage_location = storage;
  if (custody === 'self' || custody === 'handed_over') patch.custody_status = custody;
  return { patch, images, allowLocked, audit: inventory && (custodyChanges || statusChanges) };
}

export async function editItem(db: D1Database, request: Request, id: number, actor: ItemWriteActor) {
  const input = await parseItemEdit(request);
  const item = await getItemState(db, id);
  if (!item) throw invalid('item ID');
  const { patch, images, allowLocked, audit } = resolveItemEdit(item, actor, input);
  const result = await updateItem(db, item, actor.id, patch, images, allowLocked, audit);
  if (!result.catalogOK) throw invalid('category or location');
  if (!result.imagesOK) throw invalid('image uploads');
  if (!result.updated) throw conflict();
  return id;
}

export function assertItemRemovable(item: Omit<ItemEditState, 'active_claims'> & { has_records: boolean | number }, actor: ItemWriteActor) {
  const moderate = hasPermission(actor.role, 'content.moderate');
  if (item.user_id !== actor.id && !moderate) throw forbidden();
  if (item.is_locked || item.has_records || item.status !== item.type || (item.is_hidden && !moderate)) throw conflict();
  return moderate;
}

export async function removeItem(db: D1Database, id: number, actor: ItemWriteActor) {
  const item = await getItemState(db, id);
  if (!item) throw invalid('item ID');
  const moderate = assertItemRemovable(item, actor);
  if (!await deleteItem(db, id, actor.id, moderate)) throw conflict();
}
