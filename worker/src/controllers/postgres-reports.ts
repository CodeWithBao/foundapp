import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function identity(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

async function admin(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const current = await identity(request, db, env);
  if (current.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Chỉ ADMIN được thực hiện thao tác này.');
  return current;
}

export async function handlePostgresReports(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/reports' && path !== '/api/v1/admin/reports' && !/^\/api\/v1\/admin\/reports\/\d+\/(?:status|hide|post)$/.test(path)) return undefined;
  try {
    if (request.method === 'POST' && path === '/api/v1/reports') {
      const current = await identity(request, db, env);
      const body = await jsonObject(request);
      const postId = identifier(String(body.post_id));
      const reason = field(body.reason, 100, true);
      const description = field(body.description, 5000);
      return success(await db.transaction(async tx => {
        const post = await tx.query('SELECT id FROM items WHERE id = $1 AND deleted_at IS NULL', [postId]);
        if (!post.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Bài đăng không tồn tại.');
        const existing = await tx.query('SELECT id FROM reports WHERE post_id = $1 AND reporter_id = $2 AND deleted_at IS NULL', [postId, current.account.id]);
        if (existing.rows[0]) throw new HttpError(409, 'REPORT_ALREADY_EXISTS', 'Bạn đã báo cáo bài đăng này.');
        const result = await tx.query('INSERT INTO reports (post_id, reporter_id, reason, description, status, created_at, updated_at) VALUES ($1, $2, $3, $4, \'PENDING\', NOW(), NOW()) RETURNING id, post_id, reporter_id, reason, description, status, created_at, updated_at', [postId, current.account.id, reason, description]);
        return result.rows[0];
      }), 201);
    }
    const current = await admin(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/admin/reports') {
      const url = new URL(request.url);
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 20)));
      const values: unknown[] = [];
      const where = ['r.deleted_at IS NULL'];
      if (url.searchParams.get('status')) { values.push(field(url.searchParams.get('status'), 30, true)); where.push(`r.status = $${values.length}`); }
      if (url.searchParams.get('reason')) { values.push(field(url.searchParams.get('reason'), 100, true)); where.push(`r.reason = $${values.length}`); }
      const count = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM reports r WHERE ${where.join(' AND ')}`, values);
      const offset = (page - 1) * limit;
      const rows = await db.query(`SELECT r.id, r.post_id, r.reporter_id, r.reason, r.description, r.status, r.admin_note, r.handled_by, r.handled_at, r.created_at, r.updated_at, (SELECT COUNT(*) FROM reports x WHERE x.post_id = r.post_id AND x.deleted_at IS NULL) AS post_total_reports FROM reports r WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC, r.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]);
      return success({ reports: rows.rows, total: Number(count.rows[0]?.count ?? 0), page, limit });
    }
    const statusMatch = path.match(/^\/api\/v1\/admin\/reports\/(\d+)\/status$/);
    if (request.method === 'PUT' && statusMatch) {
      const reportId = identifier(statusMatch[1]);
      const body = await jsonObject(request);
      const status = field(body.status, 30, true);
      if (!['PENDING', 'REVIEWING', 'RESOLVED', 'REJECTED'].includes(status)) throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái báo cáo không hợp lệ.');
      const updated = await db.query('UPDATE reports SET status = $1, admin_note = $2, handled_by = $3, handled_at = NOW(), updated_at = NOW() WHERE id = $4 AND deleted_at IS NULL', [status, field(body.admin_note, 5000), current.account.id, reportId]);
      if (!updated.rowCount) throw new HttpError(404, 'REPORT_NOT_FOUND', 'Không tìm thấy báo cáo.');
      return success(null);
    }
    const hideMatch = path.match(/^\/api\/v1\/admin\/reports\/(\d+)\/hide$/);
    if (request.method === 'PUT' && hideMatch) {
      const reportId = identifier(hideMatch[1]);
      const body = await jsonObject(request);
      const report = await db.query<{ post_id: number }>('SELECT post_id FROM reports WHERE id = $1 AND deleted_at IS NULL', [reportId]);
      if (!report.rows[0]) throw new HttpError(404, 'REPORT_NOT_FOUND', 'Không tìm thấy báo cáo.');
      await db.transaction(async tx => {
        await tx.query('UPDATE items SET is_hidden = $1, updated_at = NOW() WHERE id = $2 AND deleted_at IS NULL', [body.is_hidden === true, report.rows[0].post_id]);
        await tx.query('UPDATE reports SET admin_note = $1, handled_by = $2, handled_at = NOW(), updated_at = NOW() WHERE id = $3', [field(body.reason, 5000), current.account.id, reportId]);
      });
      return success(null);
    }
    const deleteMatch = path.match(/^\/api\/v1\/admin\/reports\/(\d+)\/post$/);
    if (request.method === 'DELETE' && deleteMatch) {
      const reportId = identifier(deleteMatch[1]);
      const report = await db.query<{ post_id: number }>('SELECT post_id FROM reports WHERE id = $1 AND deleted_at IS NULL', [reportId]);
      if (!report.rows[0]) throw new HttpError(404, 'REPORT_NOT_FOUND', 'Không tìm thấy báo cáo.');
      await db.transaction(async tx => {
        await tx.query('UPDATE items SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [report.rows[0].post_id]);
        await tx.query('UPDATE reports SET status = \'RESOLVED\', admin_note = \'POST_DELETED\', handled_by = $1, handled_at = NOW(), updated_at = NOW() WHERE id = $2', [current.account.id, reportId]);
      });
      return success(null);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
