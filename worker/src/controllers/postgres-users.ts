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
  if (path !== '/api/v1/users' && path !== '/api/v1/users/profile') return undefined;
  try {
    const actor = await identity(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/users') {
      if (actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem danh sách người dùng.');
      const rows = await db.query(`SELECT id, name, email, role, phone, student_id, avatar, avatar_url, auth_provider, status, created_at, updated_at FROM users WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 100`);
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
