import { hash } from 'bcryptjs';
import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';
import { checkPasswordResetEmailReadiness } from '../services/password-reset-email.ts';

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
    if (request.method === 'GET' && path === '/api/v1/admin/password-reset/email-readiness') {
      try {
        return success(await checkPasswordResetEmailReadiness(env));
      } catch {
        throw new HttpError(503, 'PASSWORD_RESET_EMAIL_UNAVAILABLE', 'Không thể xác minh dịch vụ gửi email đặt lại mật khẩu.');
      }
    }
    if (request.method === 'GET' && path === '/api/v1/admin/stats/presence') {
      const result = await db.query<{ active_sessions: number }>("SELECT COUNT(*)::int AS active_sessions FROM site_presence WHERE seen_at > NOW() - INTERVAL '90 seconds'");
      if (!result.rows[0]) throw new HttpError(503, 'statistics_unavailable', 'Không tải được thống kê online.');
      return success({ active_sessions: result.rows[0].active_sessions, window_seconds: 90, updated_at: new Date().toISOString() });
    }
    if (request.method === 'GET' && path === '/api/v1/admin/stats/overview') {
      const result = await db.query(`SELECT
        (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NULL) AS total_users,
        COUNT(*)::int AS total_items,
        COUNT(*) FILTER (WHERE type = 'LOST')::int AS total_lost_items,
        COUNT(*) FILTER (WHERE type = 'FOUND')::int AS total_found_items,
        COUNT(*) FILTER (WHERE status = 'RETURNED')::int AS total_returned_items
        FROM items WHERE deleted_at IS NULL`);
      return success(result.rows[0]);
    }
    if (request.method === 'GET' && path === '/api/v1/admin/stats/claims') {
      const rows = await db.query("SELECT status, COUNT(*)::int AS value FROM claims WHERE deleted_at IS NULL GROUP BY status ORDER BY status");
      return success(rows.rows);
    }
    if (request.method === 'GET' && path === '/api/v1/admin/stats/distribution') {
      const categories = await db.query(`SELECT COALESCE(c.name, 'Khác') AS name, COUNT(*)::int AS value FROM items i LEFT JOIN categories c ON c.id=i.category_id WHERE i.deleted_at IS NULL GROUP BY 1 ORDER BY value DESC, name LIMIT 7`);
      const locations = await db.query(`SELECT COALESCE(l.name, 'Khác') AS name, COUNT(*)::int AS value FROM items i LEFT JOIN locations l ON l.id=i.location_id WHERE i.deleted_at IS NULL GROUP BY 1 ORDER BY value DESC, name LIMIT 6`);
      return success({ categories: categories.rows, locations: locations.rows });
    }
    if (request.method === 'GET' && path === '/api/v1/admin/stats') {
      const [users, lost, found, returned, claims, pending] = await Promise.all([
        db.query('SELECT COUNT(*)::int AS total_users FROM users WHERE deleted_at IS NULL'),
        db.query("SELECT COUNT(*)::int AS total_lost_items FROM items WHERE type = 'LOST' AND deleted_at IS NULL"),
        db.query("SELECT COUNT(*)::int AS total_found_items FROM items WHERE type = 'FOUND' AND deleted_at IS NULL"),
        db.query("SELECT COUNT(*)::int AS total_returned_items FROM items WHERE status = 'RETURNED' AND deleted_at IS NULL"),
        db.query('SELECT COUNT(*)::int AS total_claims FROM claims WHERE deleted_at IS NULL'),
        db.query("SELECT COUNT(*)::int AS total_pending_claims FROM claims WHERE status = 'PENDING' AND deleted_at IS NULL"),
      ]);
      return success({ ...users.rows[0], ...lost.rows[0], ...found.rows[0], ...returned.rows[0], ...claims.rows[0], ...pending.rows[0] });
    }
    if (request.method === 'GET' && path === '/api/v1/admin/stats/monthly') {
      const rows = await db.query(`WITH months AS (
        SELECT date_trunc('month', CURRENT_DATE) - (n * INTERVAL '1 month') AS month_start
        FROM generate_series(0, 11) AS n
      ) SELECT to_char(month_start, '"T"MM') AS month,
        COUNT(i.id) FILTER (WHERE i.type = 'LOST')::int AS lost,
        COUNT(i.id) FILTER (WHERE i.type = 'FOUND')::int AS found
        FROM months LEFT JOIN items i ON i.created_at >= month_start AND i.created_at < month_start + INTERVAL '1 month' AND i.deleted_at IS NULL
        GROUP BY month_start ORDER BY month_start ASC`);
      return success(rows.rows);
    }
    if (path === '/api/v1/admin/settings') {
      if (request.method === 'GET') {
        const result = await db.query<{ setting_key: string; setting_value: unknown }>('SELECT setting_key, setting_value FROM admin_settings ORDER BY setting_key ASC');
        const settings = Object.fromEntries(result.rows.map(row => [row.setting_key, row.setting_value]));
        return success(settings);
      }
      if (request.method === 'PUT') {
        const body = await jsonObject(request);
        const allowed = ['systemName', 'slogan', 'contactEmail', 'supportPhone', 'storageRetentionDays', 'requireProof'];
        const entries = Object.entries(body).filter(([key]) => allowed.includes(key));
        if (!entries.length) throw new HttpError(400, 'INVALID_REQUEST', 'Không có cài đặt hợp lệ.');
        await db.transaction(async tx => {
          for (const [key, value] of entries) {
            if (key === 'storageRetentionDays' && (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 3650)) throw new HttpError(400, 'INVALID_REQUEST', 'Thời gian lưu kho không hợp lệ.');
            if (key === 'requireProof' && typeof value !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'Giá trị requireProof không hợp lệ.');
            await tx.query('INSERT INTO admin_settings (setting_key, setting_value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW()) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by, updated_at = NOW()', [key, JSON.stringify(value), current.account.id]);
          }
        });
        return success(null);
      }
    }
    if (request.method === 'GET' && path === '/api/v1/admin/users') {
      const url = new URL(request.url);
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 20);
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'INVALID_REQUEST', 'Phân trang không hợp lệ.');
      const search = field(url.searchParams.get('search') ?? '', 200);
      const role = url.searchParams.get('role') ?? 'all';
      const status = url.searchParams.get('status') ?? 'all';
      const values: unknown[] = [];
      const where = ['deleted_at IS NULL'];
      if (role !== 'all') {
        if (!['USER', 'STAFF', 'ADMIN'].includes(role)) throw new HttpError(400, 'INVALID_REQUEST', 'Vai trò không hợp lệ.');
        values.push(role); where.push(`role = $${values.length}`);
      }
      if (status === 'active') where.push("status = 'ACTIVE'");
      else if (status === 'blocked') where.push("status <> 'ACTIVE'");
      else if (status !== 'all') throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái không hợp lệ.');
      if (search) { values.push(`%${search}%`); where.push(`(name ILIKE $${values.length} OR email ILIKE $${values.length} OR student_id ILIKE $${values.length})`); }
      const count = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM users WHERE ${where.join(' AND ')}`, values);
      const offset = (page - 1) * limit;
      const rows = await db.query(`SELECT id, name, email, role, phone, student_id, avatar, avatar_url, auth_provider, status, created_at, updated_at, (SELECT COUNT(*)::int FROM items i WHERE i.user_id=users.id AND i.deleted_at IS NULL) AS post_count FROM users WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]);
      return success({ users: rows.rows, total: Number(count.rows[0]?.count ?? 0), page, limit });
    }
    if (request.method === 'GET' && path === '/api/v1/admin/audit-logs') {
      const rows = await db.query('SELECT id, user_id, user_name, action, entity, entity_id, description, ip_address, created_at FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 500');
      return success(rows.rows);
    }
    const visibilityMatch = path.match(/^\/api\/v1\/admin\/posts\/(\d+)\/visibility$/);
    if (request.method === 'PUT' && visibilityMatch) {
      const id = identifier(visibilityMatch[1]);
      const body = await jsonObject(request);
      if (typeof body.is_hidden !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái hiển thị không hợp lệ.');
      await db.transaction(async tx => {
        const updated = await tx.query('UPDATE items SET is_hidden=$1, updated_at=NOW() WHERE id=$2 AND deleted_at IS NULL', [body.is_hidden,id]);
        if (!updated.rowCount) throw new HttpError(404,'ITEM_NOT_FOUND','Không tìm thấy bài đăng.');
        await audit(tx,current.account.id,current.account.name,'UPDATE','ITEM',id,body.is_hidden?'Ẩn bài đăng':'Hiện bài đăng');
      });
      return success(null);
    }
    const statusMatch = path.match(/^\/api\/v1\/admin\/users\/(\d+)\/status$/);
    if (request.method === 'PUT' && statusMatch) {
      const targetId = identifier(statusMatch[1]);
      const body = await jsonObject(request);
      const status = field(body.status, 20, true).toUpperCase();
      const role = body.role === undefined ? undefined : field(body.role, 20, true).toUpperCase();
      if (!['ACTIVE', 'BANNED', 'SUSPENDED', 'INACTIVE'].includes(status)) throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái tài khoản không hợp lệ.');
      if (role !== undefined && !['USER', 'STAFF', 'ADMIN'].includes(role)) throw new HttpError(400, 'INVALID_REQUEST', 'Vai trò tài khoản không hợp lệ.');
      await db.transaction(async tx => {
        // Serialize account status/role changes so concurrent ADMIN operations cannot remove the last active ADMIN.
        await tx.query('SELECT pg_advisory_xact_lock(847231901)');
        const target = await tx.query<{ id: number; name: string; role: string; status: string }>('SELECT id, name, role, status FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [targetId]);
        if (!target.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
        const nextRole = role ?? target.rows[0].role;
        if (targetId === current.account.id && (nextRole !== 'ADMIN' || status !== 'ACTIVE')) throw new HttpError(409, 'SELF_ADMIN_PROTECTED', 'Không thể tự hạ quyền hoặc khóa tài khoản quản trị hiện tại.');
        if (target.rows[0].role === 'ADMIN' && (nextRole !== 'ADMIN' || status !== 'ACTIVE')) {
          const count = await tx.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users WHERE role = \'ADMIN\' AND status = \'ACTIVE\' AND deleted_at IS NULL');
          if (Number(count.rows[0]?.count ?? 0) <= 1) throw new HttpError(409, 'LAST_ADMIN_PROTECTED', 'Không thể hạ quyền hoặc khóa quản trị viên cuối cùng.');
        }
        await tx.query('UPDATE users SET status = $1, role = COALESCE($2, role), auth_revoked_at = EXTRACT(EPOCH FROM NOW())::bigint, updated_at = NOW() WHERE id = $3', [status, role ?? null, targetId]);
        await audit(tx, current.account.id, current.account.name, 'UPDATE_STATUS', 'USER', targetId, `status=${status}`);
      });
      return success(null);
    }
    const resetMatch = path.match(/^\/api\/v1\/admin\/users\/(\d+)\/reset-password$/);
    if (request.method === 'PUT' && resetMatch) {
      const targetId = identifier(resetMatch[1]);
      const body = await jsonObject(request);
      const password = field(body.new_password, 128, true);
      if (password.length < 12 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
        throw new HttpError(400, 'WEAK_PASSWORD', 'Mật khẩu mới phải dài ít nhất 12 ký tự và gồm chữ hoa, chữ thường, số và ký tự đặc biệt.');
      }
      const target = await db.query<{ auth_provider: string; google_sub: string | null }>('SELECT auth_provider, google_sub FROM users WHERE id = $1 AND deleted_at IS NULL', [targetId]);
      if (!target.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
      if (target.rows[0].auth_provider === 'GOOGLE' || target.rows[0].google_sub) throw new HttpError(409, 'GOOGLE_ACCOUNT_RESET_VIA_OTP', 'Tài khoản Google phải đặt lại mật khẩu bằng mã OTP gửi đến email.');
      const passwordHash = await hash(password, 10);
      const updated = await db.query('UPDATE users SET password_hash = $1, auth_provider = \'LOCAL\', auth_revoked_at = EXTRACT(EPOCH FROM NOW())::bigint, updated_at = NOW() WHERE id = $2 AND deleted_at IS NULL', [passwordHash, targetId]);
      if (!updated.rowCount) throw new HttpError(404, 'USER_NOT_FOUND', 'Không tìm thấy tài khoản.');
      await audit(db, current.account.id, current.account.name, 'RESET_PASSWORD', 'USER', targetId, 'Administrator reset password for a local-password account');
      return success(null);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
