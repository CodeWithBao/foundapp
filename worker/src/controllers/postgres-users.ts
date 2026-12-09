import { HttpError, failure, field, jsonObject, success } from '../http.ts';
import { publicAccount, updateProfile } from '../repositories/postgres-auth.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function identity(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

const AVATAR_DATA_LIMIT = 160 * 1024;
function avatarBytes(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('data:image/jpeg;base64,')) throw new HttpError(400, 'INVALID_AVATAR', 'Ảnh đại diện không hợp lệ.');
  if (value.length > AVATAR_DATA_LIMIT) throw new HttpError(413, 'REQUEST_TOO_LARGE', 'Ảnh đại diện sau nén quá lớn.');
  const encoded = value.slice('data:image/jpeg;base64,'.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw new HttpError(400, 'INVALID_AVATAR', 'Ảnh đại diện không hợp lệ.');
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); }
  catch { throw new HttpError(400, 'INVALID_AVATAR', 'Ảnh đại diện không hợp lệ.'); }
  if (bytes.length < 5 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Ảnh đại diện phải là JPG hợp lệ.');
  return bytes;
}

const userProjection = `id, name, email, role, phone, student_id, avatar, avatar_url,
  auth_provider, status, created_at, updated_at`;

export async function handlePostgresUsers(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/users' && path !== '/api/v1/users/profile' && !/^\/api\/v1\/users\/\d+$/.test(path)) return undefined;
  try {
    const actor = await identity(request, db, env);
    const detailMatch = path.match(/^\/api\/v1\/users\/(\d+)$/);
    if (detailMatch) {
      const targetId = Number(detailMatch[1]);
      if (!Number.isSafeInteger(targetId) || targetId < 1) throw new HttpError(400, 'INVALID_REQUEST', 'Mã tài khoản không hợp lệ.');
      if (actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN' && targetId !== actor.account.id) {
        throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem tài khoản này.');
      }
      if (request.method === 'GET') {
        const row = await db.query(`SELECT ${userProjection} FROM users WHERE id = $1 AND deleted_at IS NULL`, [targetId]);
        if (!row.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
        return success(row.rows[0]);
      }
      if (request.method === 'PUT') {
        if (actor.account.role !== 'ADMIN' && targetId !== actor.account.id) {
          throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền sửa tài khoản này.');
        }
        const body = await jsonObject(request);
        const updated = await db.query(`UPDATE users
          SET name = COALESCE($1, name), phone = COALESCE($2, phone), student_id = COALESCE($3, student_id), updated_at = NOW()
          WHERE id = $4 AND deleted_at IS NULL
          RETURNING ${userProjection}`, [
          body.name === undefined ? null : field(body.name, 100, true),
          body.phone === undefined ? null : field(body.phone, 20),
          body.student_id === undefined ? null : field(body.student_id, 50),
          targetId,
        ]);
        if (!updated.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
        return success(updated.rows[0]);
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
    }

    if (request.method === 'PUT' && path === '/api/v1/users/profile') {
      const body = await jsonObject(request, 192 * 1024);
      const changes = {
        name: body.name === undefined ? undefined : field(body.name, 100, true),
        phone: body.phone === undefined ? undefined : field(body.phone, 20),
        studentId: body.student_id === undefined ? undefined : field(body.student_id, 50),
      };
      // The cropped image is bounded independently; ordinary profile updates
      // retain the old URL. Persist image bytes and both avatar fields atomically.
      const bytes = body.avatar_data === undefined ? null : avatarBytes(body.avatar_data);
      const updated = bytes ? await db.transaction(async tx => {
        const id = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
        await tx.query(`INSERT INTO uploaded_images (id, user_id, content_type, file_name, size, data, created_at)
          VALUES ($1, $2, 'image/jpeg', 'profile-avatar.jpg', $3, $4, NOW())`, [id, actor.account.id, bytes.length, bytes]);
        const account = await updateProfile(tx, actor.account.id, { ...changes, avatar: '/api/v1/uploads/' + id });
        if (!account) throw new HttpError(401, 'INVALID_SESSION', 'Tài khoản không còn hoạt động.');
        return account;
      }) : await updateProfile(db, actor.account.id, changes);
      if (!updated) throw new HttpError(401, 'INVALID_SESSION', 'Tài khoản không còn hoạt động.');
      return success(publicAccount(updated));
    }

    if (request.method === 'GET' && path === '/api/v1/users') {
      if (actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN') {
        throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem danh sách người dùng.');
      }
      const url = new URL(request.url);
      const search = field(url.searchParams.get('search') ?? '', 200);
      const role = (url.searchParams.get('role') ?? '').toUpperCase();
      const status = (url.searchParams.get('status') ?? '').toUpperCase();
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new HttpError(400, 'INVALID_REQUEST', 'Tham số phân trang không hợp lệ.');
      }
      const where = ['deleted_at IS NULL'];
      const values: unknown[] = [];
      if (role && role !== 'ALL') {
        if (!['USER', 'STAFF', 'ADMIN'].includes(role)) throw new HttpError(400, 'INVALID_REQUEST', 'Vai trò không hợp lệ.');
        values.push(role);
        where.push(`role = $${values.length}`);
      }
      if (status && status !== 'ALL') {
        if (!['ACTIVE', 'BANNED', 'SUSPENDED', 'INACTIVE'].includes(status)) throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái không hợp lệ.');
        values.push(status);
        where.push(`status = $${values.length}`);
      }
      if (search) {
        values.push(`%${search}%`);
        const searchParam = `$${values.length}`;
        where.push(`(name ILIKE ${searchParam} OR email ILIKE ${searchParam} OR student_id ILIKE ${searchParam})`);
      }
      const limitParam = values.length + 1;
      const offsetParam = values.length + 2;
      const rows = await db.query(
        `SELECT ${userProjection} FROM users WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT $${limitParam} OFFSET $${offsetParam}`,
        [...values, limit, (page - 1) * limit],
      );
      return success(rows.rows);
    }

    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
