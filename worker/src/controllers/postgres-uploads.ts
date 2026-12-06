import { HttpError, failure, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

const maxImageSize = 10 * 1024 * 1024;
const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

function uploadId(path: string) {
  const value = path.split('/').pop() ?? '';
  if (!/^[a-f0-9]{32}$/.test(value)) throw new HttpError(400, 'INVALID_REQUEST', 'Mã ảnh không hợp lệ.');
  return value;
}

function hex(bytes: Uint8Array) {
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}

function randomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

function detectImageType(bytes: Uint8Array) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

function safeFileName(name: string) {
  const value = name.trim().split(/[\\/]/).pop() || 'item-image';
  return value.slice(-255);
}

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

function asBytes(value: unknown) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') {
    const binary = atob(value);
    return Uint8Array.from(binary, character => character.charCodeAt(0));
  }
  throw new Error('Invalid image data returned by PostgreSQL');
}

export async function handlePostgresUploads(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  const isCollection = path === '/api/v1/uploads';
  const isResource = /^\/api\/v1\/uploads\/[a-f0-9]{32}$/.test(path);
  if (!isCollection && !isResource) return undefined;
  try {
    if (request.method === 'POST' && isCollection) {
      const actorIdentity = await actor(request, db, env);
      const declaredLength = Number(request.headers.get('content-length') ?? 0);
      if (declaredLength > maxImageSize + 1_048_576) throw new HttpError(413, 'REQUEST_TOO_LARGE', 'Ảnh phải có dung lượng không quá 10 MB.');
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        throw new HttpError(400, 'INVALID_REQUEST', 'Vui lòng chọn một tệp ảnh.');
      }
      const value = form.get('image');
      if (!(value instanceof File)) throw new HttpError(400, 'INVALID_REQUEST', 'Vui lòng chọn một tệp ảnh.');
      if (value.size <= 0 || value.size > maxImageSize) throw new HttpError(413, 'REQUEST_TOO_LARGE', 'Ảnh phải có dung lượng không quá 10 MB.');
      const bytes = new Uint8Array(await value.arrayBuffer());
      if (bytes.length <= 0 || bytes.length > maxImageSize) throw new HttpError(413, 'REQUEST_TOO_LARGE', 'Ảnh phải có dung lượng không quá 10 MB.');
      const contentType = detectImageType(bytes);
      if (!contentType || !allowedTypes.has(contentType)) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Định dạng ảnh không được hỗ trợ. Vui lòng dùng JPG, PNG hoặc WebP.');
      const id = randomId();
      const result = await db.query<{ id: string; content_type: string; size: number }>(
        `INSERT INTO uploaded_images (id, user_id, content_type, file_name, size, data, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         RETURNING id, content_type, size`,
        [id, actorIdentity.account.id, contentType, safeFileName(value.name), bytes.length, bytes],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Upload insert returned no row');
      return success({ id: row.id, url: `/api/v1/uploads/${row.id}`, content_type: row.content_type, size: row.size }, 201);
    }
    const id = uploadId(path);
    if (request.method === 'GET' && isResource) {
      const result = await db.query<{ content_type: string; data: unknown }>('SELECT content_type, data FROM uploaded_images WHERE id = $1', [id]);
      const row = result.rows[0];
      if (!row) return new Response(null, { status: 404 });
      const bytes = asBytes(row.data);
      return new Response(bytes.slice().buffer as ArrayBuffer, {
        status: 200,
        headers: {
          'content-type': row.content_type,
          'content-disposition': 'inline',
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (request.method === 'DELETE' && isResource) {
      const actorIdentity = await actor(request, db, env);
      const result = await db.query('DELETE FROM uploaded_images WHERE id = $1 AND user_id = $2', [id, actorIdentity.account.id]);
      if (!result.rowCount) throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Không tìm thấy ảnh.');
      return success(null, 200, 'Image deleted successfully');
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
