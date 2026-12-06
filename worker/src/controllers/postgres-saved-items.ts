import { HttpError, failure, identifier, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}
export async function handlePostgresSavedItems(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/saved-items' && path !== '/api/v1/saved-items/status' && !/^\/api\/v1\/saved-items\/\d+$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/saved-items/status') {
      const raw = new URL(request.url).searchParams.get('ids') ?? '';
      const ids = [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean).map(identifier))];
      if (!ids.length || ids.length > 100) throw new HttpError(400, 'INVALID_REQUEST', 'Danh sách ID không hợp lệ.');
      const saved = await db.query<{ item_id: number }>('SELECT item_id FROM saved_items WHERE user_uid = $1 AND item_id = ANY($2::bigint[])', [current.account.id, ids]);
      const set = new Set(saved.rows.map(row => row.item_id));
      return success({ items: ids.map(itemId => ({ item_id: itemId, saved: set.has(itemId) })) });
    }
    if (request.method === 'GET' && path === '/api/v1/saved-items') {
      const url = new URL(request.url);
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 20)));
      const values: unknown[] = [current.account.id];
      const where = ['s.user_uid = $1'];
      const type = url.searchParams.get('type');
      const status = url.searchParams.get('status');
      if (type && type !== 'ALL') { values.push(type); where.push(`i.type = $${values.length}`); }
      if (status && status !== 'ALL') { values.push(status); where.push(`i.status = $${values.length}`); }
      const search = url.searchParams.get('search')?.trim();
      if (search) { values.push(`%${search.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`); where.push(`(LOWER(i.title) LIKE LOWER($${values.length}) ESCAPE '\\' OR LOWER(i.description) LIKE LOWER($${values.length}) ESCAPE '\\' OR LOWER(i.brand) LIKE LOWER($${values.length}) ESCAPE '\\' OR LOWER(i.color) LIKE LOWER($${values.length}) ESCAPE '\\')`); }
      const count = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM saved_items s LEFT JOIN items i ON i.id = s.item_id WHERE ${where.join(' AND ')}`, values);
      const offset = (page - 1) * limit;
      const rows = await db.query(`SELECT s.item_id, s.created_at AS saved_at, CASE WHEN i.id IS NOT NULL AND i.deleted_at IS NULL AND i.is_hidden = FALSE THEN TRUE ELSE FALSE END AS available, CASE WHEN i.id IS NOT NULL AND i.deleted_at IS NULL AND i.is_hidden = FALSE THEN json_build_object('id', i.id, 'title', i.title, 'type', i.type, 'status', i.status, 'description', i.description, 'category_id', i.category_id, 'location_id', i.location_id, 'date', i.date, 'color', i.color, 'brand', i.brand) ELSE NULL END AS item FROM saved_items s LEFT JOIN items i ON i.id = s.item_id WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]);
      return success({ items: rows.rows.map(row => row.available ? row : { item_id: row.item_id, saved_at: row.saved_at, available: false }), total: Number(count.rows[0]?.count ?? 0), page, limit });
    }
    const id = identifier(path.split('/').pop()!);
    if (request.method === 'PUT') {
      await db.query('INSERT INTO saved_items (user_uid, item_id, created_at) SELECT $1, id, NOW() FROM items WHERE id = $2 AND deleted_at IS NULL AND is_hidden = FALSE ON CONFLICT (user_uid, item_id) DO NOTHING', [current.account.id, id]);
      const exists = await db.query('SELECT 1 FROM saved_items WHERE user_uid = $1 AND item_id = $2', [current.account.id, id]);
      if (!exists.rows[0]) throw new HttpError(404, 'ITEM_UNAVAILABLE', 'Bài đăng không khả dụng.');
      return success({ item_id: id, saved: true });
    }
    if (request.method === 'DELETE') {
      await db.query('DELETE FROM saved_items WHERE user_uid = $1 AND item_id = $2', [current.account.id, id]);
      return success({ item_id: id, saved: false });
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) { if (error instanceof HttpError) return failure(error); throw error; }
}
