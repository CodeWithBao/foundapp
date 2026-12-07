import { HttpError, failure, field, jsonObject, success } from '../http.ts';
import { publicAccount, updateProfile } from '../repositories/postgres-auth.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function identity(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

export async function handlePostgresUsers(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/users' && path !== '/api/v1/users/profile' && !/^\/api\/v1\/users\/\d+$/.test(path)) return undefined;
  try {
    const actor = await identity(request, db, env);
    const detailMatch = path.match(/^\/api\/v1\/users\/(\d+)$/);
    if (detailMatch) {
      const targetId = Number(detailMatch[1]);
      if (!Number.isSafeInteger(targetId) || targetId < 1) throw new HttpError(400, 'INVALID_REQUEST', 'Mã tài khoản không hợp lệ.');
      if (actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN' && targetId !== actor.account.id) throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem tài khoản này.');
      if (request.method === 'GET') {
        const row = await db.query('SELECT id, name, email, role, phone, student_id, avatar, avatar_url, auth_provider, status, created_at, updated_at FROM users WHERE id = $1 AND deleted_at IS NULL', [targetId]);
        if (!row.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
        return success(row.rows[0]);
      }
      if (request.method === 'PUT') {
        if (actor.account.role !== 'ADMIN' && targetId !== actor.account.id) throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền sửa tài khoản này.');
        const body = await jsonObject(request);
        const updated = await db.query('UPDATE users SET name = COALESCE($1, name), phone = COALESCE($2, phone), student_id = COALESCE($3, student_id), updated_at = NOW() WHERE id = $4 AND deleted_at IS NULL RETURNING id, name, email, role, phone, student_id, avatar, avatar_url, auth_provider, status, created_at, updated_at', [body.name === undefined ? null : field(body.name, 100, true), body.phone === undefined ? null : field(body.phone, 20), body.student_id === undefined ? null : field(body.student_id, 50), targetId]);
        if (!updated.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
        return success(updated.rows[0]);
      }
    }
    if (request.method === 'GET' && path === '/api/v1/users') {
      if (actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem danh sách người dùng.');
      const url = new URL(request.url);
      const search = field(url.searchParams.get('search') ?? '', 200);
      const role = (url.searchParams.get('role') ?? '').toUpperCase();
      const status = (url.searchParams.get('status') ?? '').toUpperCase();
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'INVALID_REQUEST', 'Tham số phân trang không hợp lệ.');
      const where = ['deleted_at IS NULL'];
      const values: unknown[] = [];
      if (role && role !== 'ALL') {
        if (!['USER', 'STAFF', 'ADMIN'].includes(role)) throw new HttpError(400, 'INVALID_REQUEST', 'Vai trò không hợp lệ.');
        values.push(role); where.push(`role = ${values.length}`);
      }
      if (status && status !== 'ALL') {
        if (!['ACTIVE', 'BANNED', 'SUSPENDED', 'INACTIVE'].includes(status)) throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái không hợp lệ.');
        values.push(status); where.push(`status = ${values.length}`);
      }
      if (search) {
        values.push(`%${search}%`); const p = '
    }
    if (request.method === 'PUT' && path === '/api/v1/users/profile') {
      const body = await jsonObject(request);
      const updated = await updateProfile(db, actor.account.id, {
        name: body.name === undefined ? undefined : field(body.name, 100, true),
        phone: body.phone === undefined ? undefined : field(body.phone, 20),
        studentId: body.student_id === undefined ? undefined : field(body.student_id, 50),
      });
      if (!updated) throw new HttpError(401, 'INVALID_SESSION', 'Tài khoản không còn hoạt động.');
      return success(publicAccount(updated));
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
 + values.length;
        where.push(`(name ILIKE ${p} OR email ILIKE ${p} OR student_id ILIKE ${p})`);
      }
      const rows = await db.query(`SELECT id, name, email, role, phone, student_id, avatar, avatar_url, auth_provider, status, created_at, updated_at FROM users WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ${values.length + 1} OFFSET ${values.length + 2}`, [...values, limit, (page - 1) * limit]);
      return success(rows.rows);
    }
    if (request.method === 'PUT' && path === '/api/v1/users/profile') {
      const body = await jsonObject(request);
      const updated = await updateProfile(db, actor.account.id, {
        name: body.name === undefined ? undefined : field(body.name, 100, true),
        phone: body.phone === undefined ? undefined : field(body.phone, 20),
        studentId: body.student_id === undefined ? undefined : field(body.student_id, 50),
      });
      if (!updated) throw new HttpError(401, 'INVALID_SESSION', 'Tài khoản không còn hoạt động.');
      return success(publicAccount(updated));
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
