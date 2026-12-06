import { hash } from 'bcryptjs';
import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function admin(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  const identity = await verifyPostgresToken(db, header.slice(7).trim(), env);
  if (identity.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Chỉ ADMIN được thực hiện thao tác này.');
  return identity;
}

async function audit(db: PostgresDatabase, userId: number, accountName: string, action: string, entity: string, entityId: number, description: string) {
  await db.query('INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, description, created_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())', [userId, accountName, action, entity, entityId, description]);
}

export async function handlePostgresAdmin(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (!path.startsWith('/api/v1/admin/')) return undefined;
  try {
    const current = await admin(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/admin/stats') {
      const [users, items, claims, reports] = await Promise.all([
        db.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = \'ACTIVE\')::int AS active FROM users WHERE deleted_at IS NULL'),
        db.query('SELECT COUNT(*)::int AS total FROM items WHERE deleted_at IS NULL'),
        db.query('SELECT COUNT(*)::int AS total FROM claims WHERE deleted_at IS NULL'),
        db.query('SELECT COUNT(*)::int AS total FROM reports WHERE deleted_at IS NULL'),
      ]);
      return success({ users: users.rows[0], items: items.rows[0], claims: claims.rows[0], reports: reports.rows[0] });
    }
    if (request.method === 'GET' && path === '/api/v1/admin/users') {
      const rows = await db.query('SELECT id, name, email, role, phone, student_id, auth_provider, status, created_at, updated_at FROM users WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 500');
      return success(rows.rows);
    }
    if (request.method === 'GET' && path === '/api/v1/admin/audit-logs') {
      const rows = await db.query('SELECT id, user_id, user_name, action, entity, entity_id, description, ip_address, created_at FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 500');
      return success(rows.rows);
    }
    const statusMatch = path.match(/^\/api\/v1\/admin\/users\/(\d+)\/status$/);
    if (request.method === 'PUT' && statusMatch) {
      const targetId = identifier(statusMatch[1]);
      const body = await jsonObject(request);
      const status = field(body.status, 20, true).toUpperCase();
      if (!['ACTIVE', 'BANNED', 'SUSPENDED'].includes(status)) throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái tài khoản không hợp lệ.');
      await db.transaction(async tx => {
        const target = await tx.query<{ id: number; name: string; role: string; status: string }>('SELECT id, name, role, status FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [targetId]);
        if (!target.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
        if (target.rows[0].role === 'ADMIN' && status !== 'ACTIVE') {
          const count = await tx.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users WHERE role = \'ADMIN\' AND status = \'ACTIVE\' AND deleted_at IS NULL');
          if (Number(count.rows[0]?.count ?? 0) <= 1) throw new HttpError(409, 'LAST_ADMIN_PROTECTED', 'Không thể khóa quản trị viên cuối cùng.');
        }
        await tx.query('UPDATE users SET status = $1, auth_revoked_at = EXTRACT(EPOCH FROM NOW())::bigint, updated_at = NOW() WHERE id = $2', [status, targetId]);
        await audit(tx, current.account.id, current.account.name, 'UPDATE_STATUS', 'USER', targetId, `status=${status}`);
      });
      return success(null);
    }
    const resetMatch = path.match(/^\/api\/v1\/admin\/users\/(\d+)\/reset-password$/);
    if (request.method === 'PUT' && resetMatch) {
      const targetId = identifier(resetMatch[1]);
      const body = await jsonObject(request);
      const password = field(body.password, 200, true);
      if (password.length < 6) throw new HttpError(400, 'INVALID_PASSWORD', 'Mật khẩu phải có ít nhất 6 ký tự.');
      const passwordHash = await hash(password, 10);
      const updated = await db.query('UPDATE users SET password_hash = $1, auth_provider = \'LOCAL\', auth_revoked_at = EXTRACT(EPOCH FROM NOW())::bigint, updated_at = NOW() WHERE id = $2 AND deleted_at IS NULL', [passwordHash, targetId]);
      if (!updated.rowCount) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
      await audit(db, current.account.id, current.account.name, 'RESET_PASSWORD', 'USER', targetId, 'Administrator reset password');
      return success(null);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
