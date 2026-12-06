import { HttpError } from '../http.ts';
import { MAX_PREVIEW_IMAGE_BYTES, type previewMediaBytes } from '../repositories/preview-media-bytes.ts';
import { isPreviewMediaPurpose, PREVIEW_MEDIA_COLLECTION, PREVIEW_MEDIA_ID, previewMediaMetadata, samePreviewMedia, type PreviewMedia,
  type PreviewMediaDraft, type PreviewMediaMetadata } from '../repositories/preview-media-metadata.ts';
import { previewImageFormat } from './preview-image-format.ts';
import type { Role } from '../security/permissions.ts';
import type { createFirestore } from '../repositories/firestore.ts';

export const PREVIEW_MEDIA_PATH = '/api/v1/uploads';
export type PreviewMediaBytes = ReturnType<typeof previewMediaBytes>;
const MAX_MULTIPART_BYTES = MAX_PREVIEW_IMAGE_BYTES + 16 * 1024;
const AVATAR_EDGE = 512;
const AVATAR_MAX_BYTES = 1024 * 1024;
const keyPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/;
const notFound = () => new HttpError(404, 'NOT_FOUND', 'Không tìm thấy ảnh');
const tooLarge = () => new HttpError(413, 'IMAGE_TOO_LARGE', 'Ảnh phải có dung lượng không quá 1,5 MB');
const invalidImage = () => new HttpError(400, 'INVALID_IMAGE', 'Vui lòng chọn một tệp ảnh');
const invalidKey = () => new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Mã yêu cầu phải có 1–64 ký tự ASCII hợp lệ');
const uploadDeleted = () => new HttpError(409, 'UPLOAD_DELETED', 'Ảnh đã hoặc đang được xóa. Hãy tạo yêu cầu tải ảnh mới.');
const unavailable = () => new HttpError(503, 'MEDIA_UNAVAILABLE', 'Ảnh tạm thời không khả dụng.');

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
async function sha256(data: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

async function boundedForm(request: Request) {
  const contentType = request.headers.get('content-type');
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'multipart/form-data' || !request.body) throw invalidImage();
  const reader = request.body.getReader();
  try {
    if (Number(request.headers.get('content-length')) > MAX_MULTIPART_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    const buffer = new Uint8Array(MAX_MULTIPART_BYTES);
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > buffer.byteLength - total) {
        void reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      buffer.set(value, total);
      total += value.byteLength;
    }
    return await new Response(buffer.subarray(0, total), { headers: { 'content-type': contentType } }).formData();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalidImage();
  } finally {
    reader.releaseLock();
  }
}

function requestKey(request: Request, form: FormData) {
  const values = form.getAll('client_request_id');
  if (values.length > 1 || (values.length && (typeof values[0] !== 'string' || !keyPattern.test(values[0])))) throw invalidKey();
  const body = values[0] as string | undefined;
  const header = request.headers.get('idempotency-key');
  if (header !== null && (!keyPattern.test(header) || (body !== undefined && header !== body))) throw invalidKey();
  return header ?? body;
}

async function readVerified(bytes: PreviewMediaBytes, media: PreviewMedia) {
  const stored = await bytes.read(media.id);
  if (!stored || stored.checksum !== media.sha256 || stored.data.byteLength !== media.size ||
      await sha256(stored.data) !== media.sha256) throw unavailable();
  return stored.data;
}

export async function uploadPreviewMedia(metadata: PreviewMediaMetadata, bytes: PreviewMediaBytes, request: Request,
  ownerId: number, authorizeOwner: (transaction: string) => Promise<number>) {
  const form = await boundedForm(request);
  const images = form.getAll('image');
  if (images.length !== 1 || typeof images[0] === 'string') throw invalidImage();
  const file = images[0];
  if (!file.size || file.size > MAX_PREVIEW_IMAGE_BYTES) throw tooLarge();
  const purposes = form.getAll('purpose');
  const purpose = purposes.length === 0 ? 'general' : purposes[0];
  if (purposes.length > 1 || !isPreviewMediaPurpose(purpose)) throw invalidImage();
  const key = requestKey(request, form);
  const data = await file.arrayBuffer();
  const format = previewImageFormat(data);
  if (!format) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Định dạng ảnh không được hỗ trợ. Vui lòng dùng JPG, PNG hoặc WebP');
  }
  if (purpose === 'avatar' && (data.byteLength > AVATAR_MAX_BYTES || format.animated ||
      format.width > AVATAR_EDGE || format.height > AVATAR_EDGE)) {
    throw new HttpError(422, 'INVALID_AVATAR_IMAGE', 'Ảnh đại diện phải là ảnh JPG, PNG hoặc WebP tối đa 512 × 512 px và 1 MB.');
  }
  // A key scopes retries to an account, not to caller-selected paths. No key is
  // accepted for older clients, but only keyed uploads can be replayed safely.
  const id = key === undefined ? hex(crypto.getRandomValues(new Uint8Array(16)))
    : (await sha256(new TextEncoder().encode(JSON.stringify(['preview-media:v1', ownerId, key])))).slice(0, 32);
  const draft: PreviewMediaDraft = { id, ownerId, purpose, contentType: format.contentType, size: data.byteLength, sha256: await sha256(data) };
  const existing = await metadata.reserve(draft, authorizeOwner);
  if (!samePreviewMedia(existing, draft)) {
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Mã yêu cầu đã được dùng cho nội dung khác');
  }
  if (existing.state === 'deleting' || existing.state === 'deleted') throw uploadDeleted();
  if (existing.state === 'pending') {
    // Never perform a byte-store side effect inside a retriable Firestore
    // transaction. Retrying this write is safe, even after ambiguous responses.
    await bytes.write(id, data, draft.sha256);
  }
  await readVerified(bytes, existing);
  const current = existing.state === 'pending' ? await metadata.markReady(existing) : await metadata.get(id);
  if (!current || !samePreviewMedia(current, existing) || current.createdAt !== existing.createdAt) throw unavailable();
  if (current.state === 'deleting' || current.state === 'deleted') throw uploadDeleted();
  if (current.state !== 'ready') throw unavailable();
  return { id, url: `${PREVIEW_MEDIA_PATH}/${id}`, content_type: current.contentType, size: current.size };
}

type MediaViewer = { id: number; role: Role };

export async function readPreviewMedia(metadata: PreviewMediaMetadata, bytes: PreviewMediaBytes, id: string,
  actor: MediaViewer | null, refreshActor?: () => Promise<MediaViewer>) {
  if (!PREVIEW_MEDIA_ID.test(id)) throw notFound();
  const allowed = async (media: PreviewMedia | null, viewer: MediaViewer | null) => media?.state === 'ready' &&
    (media.ownerId === viewer?.id || await metadata.isCurrentAvatar(media) || await metadata.canViewReference(media, viewer));
  const media = await metadata.get(id);
  if (!media || !await allowed(media, actor)) throw notFound();
  const data = await readVerified(bytes, media);
  // Recheck visibility after the byte read, including avatar replacement or account suspension.
  const current = await metadata.get(id);
  const viewer = actor && refreshActor ? await refreshActor() : actor;
  if (!current || viewer?.id !== actor?.id || !await allowed(current, viewer)) throw notFound();
  if (!samePreviewMedia(media, current) || media.createdAt !== current.createdAt) throw unavailable();
  return { data, contentType: media.contentType };
}

export async function removePreviewMedia(metadata: PreviewMediaMetadata, bytes: PreviewMediaBytes, id: string, ownerId: number) {
  if (!PREVIEW_MEDIA_ID.test(id)) throw notFound();
  const current = await metadata.beginDelete(id, ownerId);
  if (!current) throw notFound();
  if (current.state === 'deleted') return;
  if (current.state !== 'deleting') throw unavailable();
  // The checksum-bound byte tombstone also fences a concurrent pending writer,
  // even if that writer had not yet created the byte row when deletion started.
  await bytes.remove(id, current.sha256);
  if ((await metadata.markDeleted(current)).state !== 'deleted') throw unavailable();
}

export async function sweepAbandonedPreviewMedia(db: ReturnType<typeof createFirestore>, bytes: PreviewMediaBytes, ownerId: number) {
  const metadata = previewMediaMetadata(db);
  const now = Date.now();
  const cutoffs = {
    pending: new Date(now - 86_400_000).toISOString(),
    deleting: new Date(now - 600_000).toISOString(),
    ready: new Date(now - 7 * 86_400_000).toISOString(),
  };
  for (const state of ['pending', 'deleting', 'ready'] as const) {
    const rows = await db.runQuery(PREVIEW_MEDIA_COLLECTION, [
      { field: 'owner_id', equal: { integerValue: String(ownerId) } },
      { field: 'state', equal: { stringValue: state } },
      ...(state === 'ready' ? [{ field: 'cleanup_eligible', equal: { booleanValue: true } }] : []),
    ], 1, { orderBy: [{ field: 'updated_at', direction: 'ASCENDING' }] });
    for (const row of rows) {
      const id = row.name.split('/').at(-1) ?? '';
      if (!PREVIEW_MEDIA_ID.test(id) || row.name !== db.name(PREVIEW_MEDIA_COLLECTION, id)) continue;
      const media = await metadata.beginAbandonedCleanup(id, ownerId, cutoffs);
      if (!media) continue;
      await bytes.remove(id, media.sha256);
      await metadata.markDeleted(media);
    }
  }
}
