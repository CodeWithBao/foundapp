import { HttpError } from '../http.ts';
import { AVATAR_BYTES, AVATAR_EDGE, deleteMedia, mediaAccess, mediaChunk, MEDIA_CHUNK_BYTES, MEDIA_PATH,
  saveMedia, type MediaPurpose } from '../repositories/media.ts';
import { hasPermission, type Role } from '../security/permissions.ts';

export { MEDIA_PATH };
export type MediaActor = { id: number; role: Role };

// A single chunk per new upload keeps D1's bound-parameter serialization and
// the upload transaction small. Existing links may point to 10 MiB images.
const MAX_UPLOAD_BYTES = MEDIA_CHUNK_BYTES;
const MAX_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 16 * 1024;
const MAX_LEGACY_BYTES = 10 * MEDIA_CHUNK_BYTES;
const supported = ['image/jpeg', 'image/png', 'image/webp'];
// New IDs are 32 lowercase hex characters; keep older URL-safe keys readable.
const idPattern = /^[A-Za-z0-9_.~-]{1,40}$/;
const keyPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/;

const notFound = () => new HttpError(404, 'NOT_FOUND', 'Không tìm thấy ảnh');
const tooLarge = () => new HttpError(413, 'IMAGE_TOO_LARGE', 'Ảnh phải có dung lượng không quá 1 MB');
const invalidImage = () => new HttpError(400, 'INVALID_IMAGE', 'Vui lòng chọn một tệp ảnh');
const invalidKey = () => new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Mã yêu cầu phải có 1–64 ký tự ASCII hợp lệ');
const mediaUrl = (id: string) => `${MEDIA_PATH}/${id}`;

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(data: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

async function digestRequest(contentType: string, data: Uint8Array) {
  // Keep compatibility with imported Go digests: JSON of { MIME, Bytes },
  // where Go encodes the byte slice in standard padded base64.
  let binary = '';
  for (let offset = 0; offset < data.byteLength; offset += 8192) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
  }
  return sha256(new TextEncoder().encode(JSON.stringify({ MIME: contentType, Bytes: btoa(binary) })));
}

function sniff(bytes: Uint8Array) {
  const hasBytes = (signature: number[], at = 0) => signature.every((value, i) => bytes[at + i] === value);
  if (hasBytes([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  // As in Go's DetectContentType, the RIFF file-length bytes are not a signature.
  if (hasBytes([0x52, 0x49, 0x46, 0x46]) && hasBytes([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38], 8)) return 'image/webp';
  throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Định dạng ảnh không được hỗ trợ. Vui lòng dùng JPG, PNG hoặc WebP');
}

// The browser generates a fresh crop. Recheck the encoded dimensions before
// giving it avatar purpose; don't rely on the declared multipart MIME type.
function avatarDimensions(data: ArrayBuffer, contentType: string) {
  const v = new DataView(data);
  const n = v.byteLength;
  const valid = (width: number, height: number) => width > 0 && height > 0 &&
    width <= AVATAR_EDGE && height <= AVATAR_EDGE;
  if (contentType === 'image/png') {
    return n >= 33 && v.getUint32(8) === 13 && v.getUint32(12) === 0x49484452 &&
      valid(v.getUint32(16), v.getUint32(20));
  }
  if (contentType === 'image/jpeg') {
    for (let i = 2; i + 3 < n && v.getUint8(i++) === 0xff;) {
      const marker = v.getUint8(i++);
      if (marker === 0xff) { i--; continue; }
      if (marker === 0xda || marker === 0xd9 || marker === 0) return false;
      const length = v.getUint16(i);
      if (length < 2 || i + length > n) return false;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return length >= 8 && valid(v.getUint16(i + 5), v.getUint16(i + 3));
      }
      i += length;
    }
    return false;
  }
  if (n < 25 || v.getUint32(4, true) !== n - 8 || v.getUint32(16, true) > n - 20) return false;
  const kind = v.getUint32(12);
  if (kind === 0x56503820) { // VP8
    return n >= 30 && v.getUint8(23) === 0x9d && v.getUint16(24) === 0x012a &&
      (v.getUint8(20) & 1) === 0 && valid(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
  }
  if (kind === 0x5650384c && v.getUint8(20) === 0x2f) { // VP8L
    const size = v.getUint32(21, true);
    return valid((size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1);
  }
  if (kind === 0x56503858 && n >= 30 && !(v.getUint8(20) & 2)) { // VP8X, not animated
    const edge = (at: number) => 1 + v.getUint16(at, true) + v.getUint8(at + 2) * 65536;
    return valid(edge(24), edge(27));
  }
  return false;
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
      if (total + value.byteLength > buffer.byteLength) {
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
  if (values.length > 1 || (values.length === 1 && typeof values[0] !== 'string')) throw invalidKey();
  const body = (values[0] as string | undefined) ?? '';
  const header = request.headers.get('idempotency-key') ?? '';
  if (header && body && header !== body) throw invalidKey();
  const key = header || body;
  if (key && !keyPattern.test(key)) throw invalidKey();
  return key || null;
}

function fileName(name: string) {
  const base = name.split(/[\\/]/).at(-1)?.trim().replace(/[\x00-\x1f\x7f]/g, '') ?? '';
  return base && base !== '.' && base !== '..' ? [...base].slice(-255).join('') : 'item-image';
}

export async function uploadMedia(db: D1Database, request: Request, actor: MediaActor) {
  const form = await boundedForm(request);
  const images = form.getAll('image');
  if (images.length !== 1 || typeof images[0] === 'string') throw invalidImage();
  const file = images[0];
  if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) throw tooLarge();
  const key = requestKey(request, form);
  const purposes = form.getAll('purpose');
  if (purposes.length > 1 || (purposes.length === 1 && purposes[0] !== 'avatar')) throw invalidImage();
  const purpose: MediaPurpose = purposes.length === 1 ? 'avatar' : 'general';
  const data = await file.arrayBuffer();
  const bytes = new Uint8Array(data);
  const contentType = sniff(bytes);
  if (purpose === 'avatar' && (data.byteLength > AVATAR_BYTES || !avatarDimensions(data, contentType))) {
    throw new HttpError(422, 'INVALID_AVATAR_IMAGE', 'Ảnh đại diện phải là ảnh JPG, PNG hoặc WebP tối đa 512 × 512 px.');
  }
  const hash = await sha256(data);
  const requestDigest = await digestRequest(contentType, bytes);
  const stored = await saveMedia(db, {
    id: hex(crypto.getRandomValues(new Uint8Array(16))), userId: actor.id, contentType,
    name: fileName(file.name), data, key, requestDigest, sha256: hash, purpose,
  });
  if (key !== null && (stored.request_digest !== requestDigest || stored.purpose !== purpose)) {
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Mã yêu cầu đã được dùng cho nội dung khác');
  }
  return { id: stored.id, url: mediaUrl(stored.id), content_type: stored.content_type, size: stored.size };
}

export async function readMedia(db: D1Database, id: string, actor: MediaActor | null) {
  if (!idPattern.test(id)) throw notFound();
  const media = await mediaAccess(db, id, mediaUrl(id), actor?.id ?? 0);
  if (!media) throw notFound();
  if (!media.is_public || media.is_retained) {
    const canView = actor && (actor.id === media.user_id || media.is_recipient ||
      hasPermission(actor.role, 'claims.review') || hasPermission(actor.role, 'handovers.complete'));
    if (!canView) throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem ảnh này');
  }
  const { size, content_type: contentType } = media;
  if (!supported.includes(contentType) || !Number.isSafeInteger(size) || size < 1 || size > MAX_LEGACY_BYTES ||
      media.chunk_count !== Math.ceil(size / MEDIA_CHUNK_BYTES)) {
    throw new Error('Invalid stored media metadata');
  }
  const bytes = new Uint8Array(size);
  // Read one BLOB at a time; D1 materializes BLOBs as JS number arrays.
  for (let offset = 0; offset < size; offset += MEDIA_CHUNK_BYTES) {
    const chunk = await mediaChunk(db, id, offset / MEDIA_CHUNK_BYTES);
    if (chunk?.length !== Math.min(MEDIA_CHUNK_BYTES, size - offset)) throw new Error('Invalid stored media chunk');
    bytes.set(chunk, offset);
  }
  if (media.sha256 !== null && (await sha256(bytes)) !== media.sha256.toLowerCase()) {
    throw new Error('Stored media failed digest validation');
  }
  return { bytes, contentType };
}

export async function removeMedia(db: D1Database, id: string, actor: MediaActor) {
  if (!idPattern.test(id)) throw notFound();
  const result = await deleteMedia(db, id, mediaUrl(id), actor.id);
  if (result === 'missing') throw notFound();
  if (result === 'avatar') {
    throw new HttpError(409, 'AVATAR_IN_USE', 'Hãy đổi ảnh đại diện trước khi xóa ảnh này.');
  }
  if (result === 'retained') {
    throw new HttpError(409, 'EVIDENCE_RETAINED', 'Ảnh minh chứng nhận đồ hoặc bàn giao phải được lưu giữ');
  }
}
