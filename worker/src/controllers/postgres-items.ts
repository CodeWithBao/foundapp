import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

const itemColumns = `i.id, i.client_request_id, i.title, i.type, i.category_id, i.location_id, i.date, i.time,
  i.description, i.color, i.brand, i.distinct_features, i.image_fingerprint, i.current_storage_location,
  i.custody_status, i.status, i.views, i.user_id, i.is_locked, i.is_hidden, i.created_at, i.updated_at`;
const itemReturningColumns = itemColumns.replaceAll('i.', '');

function optionalBearer(request: Request) {
  const header = request.headers.get('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

export async function handlePostgresItems(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/items' && path !== '/api/v1/items/user/me' && !/^\/api\/v1\/items\/\d+$/.test(path)) return undefined;
  try {
    const bearer = optionalBearer(request);
    const actor = bearer ? await verifyPostgresToken(db, bearer, env) : null;
    if (path === '/api/v1/items/user/me') {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
      const result = await db.query(`SELECT ${itemReturningColumns} FROM items WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC`, [actor.account.id]);
      return success(result.rows);
    }
    const id = path === '/api/v1/items' ? null : identifier(path.split('/').pop()!);
    if (request.method === 'GET') {
      if (id !== null) {
        const result = await db.query(`SELECT ${itemColumns}, c.name AS category_name, c.slug AS category_slug, l.name AS location_name, l.code AS location_code FROM items i LEFT JOIN categories c ON c.id = i.category_id LEFT JOIN locations l ON l.id = i.location_id WHERE i.id = $1 AND i.deleted_at IS NULL AND i.is_hidden = FALSE`, [id]);
        if (!result.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
        return success(result.rows[0]);
      }
      const url = new URL(request.url);
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 20), 1), 50);
      const page = Math.max(Number(url.searchParams.get('page') ?? 1), 1);
      const values: unknown[] = [];
      const where = ['i.deleted_at IS NULL', 'i.is_hidden = FALSE'];
      const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace('?', `$${values.length}`)); };
      if (url.searchParams.get('type')) add('i.type = ?', url.searchParams.get('type'));
      if (url.searchParams.get('status')) add('i.status = ?', url.searchParams.get('status'));
      if (url.searchParams.get('category_id')) add('i.category_id = ?', identifier(url.searchParams.get('category_id')!));
      if (url.searchParams.get('location_id')) add('i.location_id = ?', identifier(url.searchParams.get('location_id')!));
      if (url.searchParams.get('search')) { const search = `%${url.searchParams.get('search')!.trim()}%`; add('(i.title ILIKE ? OR i.description ILIKE ?)', search); values.push(search); where[where.length - 1] = `(i.title ILIKE $${values.length - 1} OR i.description ILIKE $${values.length})`; }
      const count = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM items i WHERE ${where.join(' AND ')}`, values);
      const offset = (page - 1) * limit;
      const rows = await db.query(`SELECT ${itemColumns} FROM items i WHERE ${where.join(' AND ')} ORDER BY i.created_at DESC, i.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]);
      return success({ items: rows.rows, total: Number(count.rows[0]?.count ?? 0), page, limit });
    }
    if (request.method === 'POST' && id === null) {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      const body = await jsonObject(request);
      const title = field(body.title, 255, true);
      const type = field(body.type, 20, true);
      if (!['LOST', 'FOUND'].includes(type)) throw new HttpError(400, 'INVALID_REQUEST', 'Loại vật phẩm không hợp lệ.');
      const result = await db.query(`INSERT INTO items (client_request_id, title, type, category_id, location_id, date, time, description, color, brand, distinct_features, status, user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $3, $12, NOW(), NOW()) RETURNING ${itemReturningColumns}`, [body.client_request_id ?? null, title, type, identifier(String(body.category_id)), identifier(String(body.location_id)), field(body.date, 20), field(body.time, 20), field(body.description, 5000), field(body.color, 50), field(body.brand, 100), field(body.distinct_features, 5000), actor.account.id]);
      return success(result.rows[0], 201);
    }
    if ((request.method === 'PUT' || request.method === 'DELETE') && id !== null) {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      const current = await db.query<{ user_id: number; is_locked: boolean }>('SELECT user_id, is_locked FROM items WHERE id = $1 AND deleted_at IS NULL', [id]);
      const row = current.rows[0];
      if (!row) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
      if (row.user_id !== actor.account.id && actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền sửa vật phẩm này.');
      if (row.is_locked) throw new HttpError(409, 'ITEM_LOCKED', 'Vật phẩm đang được xử lý và không thể thay đổi.');
      if (request.method === 'DELETE') {
        await db.query('UPDATE items SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [id]);
        return success(null);
      }
      const body = await jsonObject(request);
      const result = await db.query(`UPDATE items SET title = $1, category_id = $2, location_id = $3, date = $4, time = $5, description = $6, color = $7, brand = $8, distinct_features = $9, image_fingerprint = $10, current_storage_location = $11, custody_status = $12, status = COALESCE(NULLIF($13, ''), status), updated_at = NOW() WHERE id = $14 AND deleted_at IS NULL RETURNING ${itemReturningColumns}`, [field(body.title, 255, true), identifier(String(body.category_id)), identifier(String(body.location_id)), field(body.date, 20), field(body.time, 20), field(body.description, 5000), field(body.color, 50), field(body.brand, 100), field(body.distinct_features, 5000), field(body.image_fingerprint, 128), field(body.current_storage_location, 255), field(body.custody_status, 50), field(body.status, 30), id]);
      return success(result.rows[0]);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
