import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

const itemColumns = `i.id, i.client_request_id, i.title, i.type, i.category_id, i.location_id, i.date, i.time,
  i.description, i.color, i.brand, i.distinct_features, i.image_fingerprint, i.current_storage_location,
  i.custody_status, i.status, i.views, i.user_id, i.is_locked, i.is_hidden, i.created_at, i.updated_at`;
const itemReturningColumns = itemColumns.replaceAll('i.', '');
const itemSelectColumns = `${itemColumns},
  (SELECT name FROM categories c2 WHERE c2.id = i.category_id) AS category_name,
  (SELECT name FROM locations l2 WHERE l2.id = i.location_id) AS location_name,
  (SELECT COALESCE(json_agg(json_build_object('id', ii.id, 'image_url', ii.image_url, 'is_primary', ii.is_primary, 'sort_order', ii.sort_order) ORDER BY ii.sort_order, ii.id), '[]'::json) FROM item_images ii WHERE ii.item_id = i.id) AS images`;

function optionalBearer(request: Request) {
  const header = request.headers.get('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

function imageUrls(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) throw new HttpError(400, 'INVALID_REQUEST', 'Mỗi bài đăng chỉ được có tối đa 8 ảnh.');
  return value.map(image => {
    if (typeof image !== 'string') throw new HttpError(400, 'INVALID_REQUEST', 'Đường dẫn ảnh không hợp lệ.');
    const url = image.trim();
    if (!url || url.length > 2048 || url.toLowerCase().startsWith('data:')) throw new HttpError(400, 'INVALID_REQUEST', 'Đường dẫn ảnh không hợp lệ.');
    return url;
  });
}

async function replaceItemImages(db: PostgresDatabase, itemId: number, urls: string[]) {
  await db.query('DELETE FROM item_images WHERE item_id = $1', [itemId]);
  for (const [sortOrder, imageUrl] of urls.entries()) {
    await db.query('INSERT INTO item_images (item_id, image_url, is_primary, sort_order) VALUES ($1, $2, $3, $4)', [itemId, imageUrl, sortOrder === 0, sortOrder]);
  }
}

export async function handlePostgresItems(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/items' && path !== '/api/v1/items/user/me' && !/^\/api\/v1\/items\/\d+$/.test(path)
    && !/^\/api\/v1\/items\/request\/[^/]+$/.test(path) && !/^\/api\/v1\/items\/\d+\/contact$/.test(path)) return undefined;
  try {
    const bearer = optionalBearer(request);
    const actor = bearer ? await verifyPostgresToken(db, bearer, env) : null;
    if (path === '/api/v1/items/user/me') {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
      const result = await db.query(`SELECT ${itemSelectColumns} FROM items i WHERE i.user_id = $1 AND i.deleted_at IS NULL ORDER BY i.created_at DESC, i.id DESC`, [actor.account.id]);
      return success(result.rows);
    }
    if (path.startsWith('/api/v1/items/request/')) {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
      const clientRequestId = path.split('/').pop()!;
      if (!clientRequestId || clientRequestId.length > 64) throw new HttpError(400, 'INVALID_REQUEST', 'Mã yêu cầu không hợp lệ.');
      const result = await db.query(`SELECT ${itemSelectColumns} FROM items i WHERE i.user_id = $1 AND i.client_request_id = $2 AND i.deleted_at IS NULL`, [actor.account.id, clientRequestId]);
      if (!result.rows[0]) throw new HttpError(404, 'ITEM_REQUEST_NOT_FOUND', 'Không tìm thấy yêu cầu tạo bài.');
      return success(result.rows[0]);
    }
    if (path.endsWith('/contact')) {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
      const contactId = identifier(path.split('/').at(-2)!);
      const result = await db.query<{ phone: string | null; email: string }>('SELECT u.phone, u.email FROM items i JOIN users u ON u.id = i.user_id WHERE i.id = $1 AND i.deleted_at IS NULL AND i.is_hidden = FALSE AND u.deleted_at IS NULL AND u.status = \'ACTIVE\'', [contactId]);
      if (!result.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
      return success({ phone: result.rows[0].phone ?? '', email: result.rows[0].email });
    }
    const id = path === '/api/v1/items' ? null : identifier(path.split('/').pop()!);
    if (request.method === 'GET') {
      if (id !== null) {
        const result = await db.query(`SELECT ${itemSelectColumns}, c.slug AS category_slug, l.code AS location_code FROM items i LEFT JOIN categories c ON c.id = i.category_id LEFT JOIN locations l ON l.id = i.location_id WHERE i.id = $1 AND i.deleted_at IS NULL AND i.is_hidden = FALSE`, [id]);
        if (!result.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
        return success(result.rows[0]);
      }
      const url = new URL(request.url);
      const requestedLimit = Number(url.searchParams.get('limit') ?? 20);
      const page = Number(url.searchParams.get('page') ?? 1);
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || !Number.isSafeInteger(page) || page < 1 || page > 100000) throw new HttpError(400, 'INVALID_REQUEST', 'Tham số phân trang không hợp lệ.');
      const limit = Math.min(requestedLimit, 50);
      const values: unknown[] = [];
      const administration = url.searchParams.get('administration') === '1';
      if (administration && actor?.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Chỉ ADMIN được xem danh sách quản trị.');
      const where = ['i.deleted_at IS NULL', ...(administration ? [] : ['i.is_hidden = FALSE'])];
      const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace('?', `$${values.length}`)); };
      const addPair = (sql: string, value: unknown) => {
        const first = values.length + 1;
        values.push(value, value);
        where.push(sql.replace('?', `$${first}`).replace('?', `$${first + 1}`));
      };
      if (url.searchParams.get('type')) add('i.type = ?', url.searchParams.get('type'));
      if (url.searchParams.get('status')) add('i.status = ?', url.searchParams.get('status'));
      if (url.searchParams.get('category_id')) add('i.category_id = ?', identifier(url.searchParams.get('category_id')!));
      else if (url.searchParams.get('category')) addPair('EXISTS (SELECT 1 FROM categories cf WHERE cf.id = i.category_id AND (cf.name ILIKE ? OR cf.slug ILIKE ?))', `%${url.searchParams.get('category')!.trim()}%`);
      if (url.searchParams.get('location_id')) add('i.location_id = ?', identifier(url.searchParams.get('location_id')!));
      else if (url.searchParams.get('location')) addPair('EXISTS (SELECT 1 FROM locations lf WHERE lf.id = i.location_id AND (lf.name ILIKE ? OR lf.code ILIKE ?))', `%${url.searchParams.get('location')!.trim()}%`);
      const dateFrom = url.searchParams.get('date_from')?.trim() ?? '';
      if (dateFrom) {
        const parsedDate = new Date(dateFrom);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(dateFrom) || !Number.isFinite(parsedDate.getTime())) {
          throw new HttpError(400, 'INVALID_REQUEST', 'Mốc thời gian không hợp lệ.');
        }
        add('i.created_at >= ?', parsedDate.toISOString());
      }
      const rawSearch = url.searchParams.get('search')?.trim();
      if (rawSearch) {
        const query = field(rawSearch, 200).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replaceAll('đ', 'd');
        const pattern = '%' + query.replace(/[!%_]/g, ch => '!' + ch) + '%';
        const fields = "concat_ws(' ', i.title, i.description, i.brand, i.color, (SELECT name FROM categories sc WHERE sc.id=i.category_id), (SELECT name FROM locations sl WHERE sl.id=i.location_id))";
        add(`translate(lower(${fields}), 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ', 'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd') LIKE ? ESCAPE '!'`, pattern);
      }
      const count = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM items i WHERE ${where.join(' AND ')}`, values);
      const offset = (page - 1) * limit;
      const sort = url.searchParams.get('sort');
      const order = sort === 'oldest' ? 'i.created_at ASC, i.id ASC' : sort === 'views' ? 'i.views DESC NULLS LAST, i.created_at DESC, i.id DESC' : 'i.created_at DESC, i.id DESC';
      const author = administration ? ', (SELECT name FROM users u WHERE u.id = i.user_id AND u.deleted_at IS NULL) AS user_name' : '';
      const rows = await db.query(`SELECT ${itemSelectColumns}${author} FROM items i WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]);
      const total = Number(count.rows[0]?.count ?? 0);
      return success({ items: rows.rows, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    }
    if (request.method === 'POST' && id === null) {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      const body = await jsonObject(request);
      const title = field(body.title, 255, true);
      const type = field(body.type, 20, true);
      if (!['LOST', 'FOUND'].includes(type)) throw new HttpError(400, 'INVALID_REQUEST', 'Loại vật phẩm không hợp lệ.');
      const clientRequestId = body.client_request_id === undefined ? null : field(body.client_request_id, 64);
      const images = imageUrls(body.images) ?? [];
      if (clientRequestId) {
        const existing = await db.query(`SELECT ${itemSelectColumns} FROM items i WHERE i.user_id = $1 AND i.client_request_id = $2 AND i.deleted_at IS NULL`, [actor.account.id, clientRequestId]);
        if (existing.rows[0]) return success(existing.rows[0], 200);
      }
      const result = await db.transaction(async tx => {
        const inserted = await tx.query(`INSERT INTO items (client_request_id, title, type, category_id, location_id, date, time, description, color, brand, distinct_features, status, user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $3, $12, NOW(), NOW()) RETURNING ${itemReturningColumns}`, [clientRequestId, title, type, identifier(String(body.category_id)), identifier(String(body.location_id)), field(body.date, 20), field(body.time, 20), field(body.description, 5000), field(body.color, 50), field(body.brand, 100), field(body.distinct_features, 5000), actor.account.id]);
        const item = inserted.rows[0];
        if (!item) throw new Error('Item insert returned no row');
        await replaceItemImages(tx, Number(item.id), images);
        return item;
      });
      return success(result, 201);
    }
    if ((request.method === 'PUT' || request.method === 'DELETE') && id !== null) {
      if (!actor) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
      const current = await db.query<{ user_id: number; is_locked: boolean }>('SELECT user_id, is_locked FROM items WHERE id = $1 AND deleted_at IS NULL', [id]);
      const row = current.rows[0];
      if (!row) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
      if (row.user_id !== actor.account.id && actor.account.role !== 'STAFF' && actor.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền sửa vật phẩm này.');
      if (row.is_locked) throw new HttpError(409, 'ITEM_LOCKED', 'Vật phẩm đang được xử lý và không thể thay đổi.');
      if (request.method === 'DELETE') {
        await db.transaction(async tx => {
          await tx.query('DELETE FROM item_images WHERE item_id = $1', [id]);
          await tx.query('UPDATE items SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [id]);
        });
        return success(null);
      }
      const body = await jsonObject(request);
      const images = imageUrls(body.images);
      const result = await db.transaction(async tx => {
        const updated = await tx.query(`UPDATE items SET title = $1, category_id = $2, location_id = $3, date = $4, time = $5, description = $6, color = $7, brand = $8, distinct_features = $9, image_fingerprint = $10, current_storage_location = $11, custody_status = $12, status = COALESCE(NULLIF($13, ''), status), updated_at = NOW() WHERE id = $14 AND deleted_at IS NULL RETURNING ${itemReturningColumns}`, [field(body.title, 255, true), identifier(String(body.category_id)), identifier(String(body.location_id)), field(body.date, 20), field(body.time, 20), field(body.description, 5000), field(body.color, 50), field(body.brand, 100), field(body.distinct_features, 5000), field(body.image_fingerprint, 128), field(body.current_storage_location, 255), field(body.custody_status, 50), field(body.status, 30), id]);
        if (!updated.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
        if (images !== undefined) await replaceItemImages(tx, id, images);
        return updated.rows[0];
      });
      return success(result);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
