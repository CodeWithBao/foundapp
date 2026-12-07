import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv, type PostgresIdentity } from '../services/postgres-auth.ts';

const categoryColumns = 'id, name, slug, description, icon, is_active';
const locationColumns = 'id, name, code, description, building, map_key, image_url, photos, is_active';

function auth(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const value = request.headers.get('authorization') ?? '';
  if (!value.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, value.slice(7).trim(), env);
}
function staff(identity: PostgresIdentity) {
  if (identity.account.role !== 'STAFF' && identity.account.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền thực hiện thao tác này.');
}
function bodyValue(body: Record<string, unknown>, name: string, max: number, required = false) { return field(body[name], max, required); }

export async function handlePostgresCatalog(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  const match = path.match(/^\/api\/v1\/(categories|locations)(?:\/(\d+))?$/);
  if (!match) return undefined;
  try {
    const kind = match[1];
    const id = match[2] ? identifier(match[2]) : null;
    const table = kind === 'categories' ? 'categories' : 'locations';
    const columns = kind === 'categories' ? categoryColumns : locationColumns;
    if (request.method === 'GET' && id === null) {
      const result = await db.query(`SELECT ${columns} FROM ${table} WHERE is_active = TRUE ORDER BY name ASC`);
      return success(result.rows);
    }
    if (request.method === 'GET' && id !== null) {
      const result = await db.query(`SELECT ${columns} FROM ${table} WHERE id = $1 AND is_active = TRUE`, [id]);
      if (!result.rows[0]) throw new HttpError(404, 'NOT_FOUND', `${kind} không tồn tại.`);
      return success(result.rows[0]);
    }
    const identity = await auth(request, db, env);
    staff(identity);
    if (request.method === 'POST' && id === null) {
      const body = await jsonObject(request);
      const values = kind === 'categories'
        ? [bodyValue(body, 'name', 100, true), bodyValue(body, 'slug', 100, true), bodyValue(body, 'description', 2000), bodyValue(body, 'icon', 50)]
        : [bodyValue(body, 'name', 100, true), bodyValue(body, 'code', 50, true), bodyValue(body, 'description', 2000), bodyValue(body, 'building', 100), bodyValue(body, 'map_key', 30), bodyValue(body, 'image_url', 2000), bodyValue(body, 'photos', 1000)];
      const fields = kind === 'categories' ? '(name, slug, description, icon, is_active)' : '(name, code, description, building, map_key, image_url, photos, is_active)';
      const placeholders = values.map((_, index) => `$${index + 1}`).join(', ');
      const result = await db.query(`INSERT INTO ${table} ${fields} VALUES (${placeholders}, TRUE) RETURNING ${columns}`, values);
      return success(result.rows[0], 201);
    }
    if ((request.method === 'PUT' || request.method === 'DELETE') && id !== null) {
      if (request.method === 'DELETE') {
        await db.query(`UPDATE ${table} SET is_active = FALSE WHERE id = $1`, [id]);
        return success(null);
      }
      const body = await jsonObject(request);
      if (kind === 'categories') {
        const result = await db.query(`UPDATE categories SET name = $1, slug = $2, description = $3, icon = $4 WHERE id = $5 RETURNING ${columns}`, [bodyValue(body, 'name', 100, true), bodyValue(body, 'slug', 100, true), bodyValue(body, 'description', 2000), bodyValue(body, 'icon', 50), id]);
        return success(result.rows[0]);
      }
      const result = await db.query(`UPDATE locations SET name = $1, code = $2, description = $3, building = $4, map_key = $5, image_url = $6, photos = $7 WHERE id = $8 RETURNING ${columns}`, [bodyValue(body, 'name', 100, true), bodyValue(body, 'code', 50, true), bodyValue(body, 'description', 2000), bodyValue(body, 'building', 100), bodyValue(body, 'map_key', 30), bodyValue(body, 'image_url', 2000), bodyValue(body, 'photos', 1000), id]);
      return success(result.rows[0]);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
