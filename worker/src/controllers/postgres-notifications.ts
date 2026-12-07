import { HttpError, failure, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

export async function handlePostgresNotifications(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/notifications' && path !== '/api/v1/notifications/read-all' && !/^\/api\/v1\/notifications\/\d+\/read$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/notifications') {
      const rows = await db.query('SELECT id, user_id, title, message, type, related_id, is_read, created_at, updated_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC', [current.account.id]);
      return success(rows.rows);
    }
    if (request.method === 'PUT' && path === '/api/v1/notifications/read-all') {
      await db.query('UPDATE notifications SET is_read = TRUE, updated_at = NOW() WHERE user_id = $1 AND is_read = FALSE', [current.account.id]);
      return success(null);
    }
    if (request.method === 'PUT') {
      const id = Number(path.split('/').at(-2));
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'INVALID_REQUEST', 'Mã thông báo không hợp lệ.');
      const updated = await db.query('UPDATE notifications SET is_read = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2', [id, current.account.id]);
      if (!updated.rowCount) throw new HttpError(404, 'NOTIFICATION_NOT_FOUND', 'Không tìm thấy thông báo.');
      return success(null);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
