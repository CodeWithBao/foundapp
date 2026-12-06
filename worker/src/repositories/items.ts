export interface ItemFilter {
  status: string;
  type: string;
  categoryId: number;
  locationId: number;
  category: string;
  location: string;
  search: string;
  userId: number;
  dateFrom: string;
  sort: 'newest' | 'oldest' | 'views';
}

export interface ItemAccessRow {
  user_id: number;
  is_hidden: number | null;
}

export interface ItemContactRow extends ItemAccessRow {
  phone: string | null;
  email: string | null;
}

export interface ItemRow extends ItemAccessRow {
  id: number;
  title: string;
  type: string;
  category_id: number;
  location_id: number;
  date: string;
  time: string;
  description: string;
  color: string;
  brand: string;
  distinct_features: string;
  image_fingerprint: string;
  current_storage_location: string;
  custody_status: string;
  status: string;
  views: number;
  is_locked: number | null;
  created_at: string;
  updated_at: string;
  category_json: string;
  location_json: string;
  user_json: string;
  images_json: string;
}

const zeroTime = "'0001-01-01T00:00:00Z'";
const projection = `
  i.id, i.title, i.type, i.category_id, i.location_id,
  COALESCE(i.date, '') AS date, COALESCE(i.time, '') AS time,
  COALESCE(i.description, '') AS description, COALESCE(i.color, '') AS color,
  COALESCE(i.brand, '') AS brand, COALESCE(i.distinct_features, '') AS distinct_features,
  COALESCE(i.image_fingerprint, '') AS image_fingerprint,
  COALESCE(i.current_storage_location, '') AS current_storage_location,
  COALESCE(i.custody_status, '') AS custody_status, COALESCE(i.status, '') AS status,
  COALESCE(i.views, 0) AS views, i.user_id, i.is_locked, i.is_hidden,
  COALESCE(i.created_at, ${zeroTime}) AS created_at, COALESCE(i.updated_at, ${zeroTime}) AS updated_at,
  json_object(
    'id', c.id, 'name', c.name, 'slug', c.slug,
    'description', COALESCE(c.description, ''), 'icon', COALESCE(c.icon, ''),
    'is_active', json(CASE WHEN c.is_active = 1 THEN 'true' ELSE 'false' END)
  ) AS category_json,
  json_object(
    'id', l.id, 'name', l.name, 'code', l.code, 'description', COALESCE(l.description, ''),
    'building', COALESCE(l.building, ''), 'map_key', COALESCE(l.map_key, ''),
    'image_url', COALESCE(l.image_url, ''), 'photos', COALESCE(l.photos, ''),
    'is_active', json(CASE WHEN l.is_active = 1 THEN 'true' ELSE 'false' END)
  ) AS location_json,
  json_object(
    'id', COALESCE(u.id, 0), 'name', COALESCE(u.name, ''), 'role', COALESCE(u.role, ''),
    'phone', COALESCE(u.phone, ''), 'email', COALESCE(u.email, ''),
    'student_id', COALESCE(u.student_id, ''), 'avatar', COALESCE(u.avatar, ''),
    'avatar_url', COALESCE(u.avatar_url, ''), 'auth_provider', COALESCE(u.auth_provider, ''),
    'status', COALESCE(u.status, ''), 'created_at', COALESCE(u.created_at, ${zeroTime}),
    'updated_at', COALESCE(u.updated_at, ${zeroTime})
  ) AS user_json,
  (SELECT json_group_array(json_object(
      'id', id, 'item_id', item_id, 'image_url', image_url,
      'is_primary', json(CASE WHEN is_primary = 1 THEN 'true' ELSE 'false' END),
      'sort_order', COALESCE(sort_order, 0)
    )) FROM (
      SELECT id, item_id, image_url, is_primary, sort_order FROM item_images
      WHERE item_id = i.id ORDER BY sort_order, id
    )) AS images_json`;

const selectItems = `SELECT ${projection} FROM items i
  JOIN categories c ON c.id = i.category_id
  JOIN locations l ON l.id = i.location_id
  LEFT JOIN users u ON u.id = i.user_id AND u.deleted_at IS NULL`;
const newestFirst = 'ORDER BY i.created_at DESC, i.id DESC';

// Go's PostgreSQL LIKE is case-sensitive, unlike SQLite's LIKE. Translate its
// pattern (including the legacy %/_ wildcards and backslash escapes) to GLOB.
function searchPattern(value: string) {
  const literals: Record<string, string> = { '*': '[*]', '?': '[?]', '[': '[[]' };
  let pattern = '';
  let escaped = false;
  for (const char of `%${value}%`) {
    if (!escaped && char === '\\') {
      escaped = true;
      continue;
    }
    pattern += !escaped && char === '%' ? '*' : !escaped && char === '_' ? '?' : literals[char] ?? char;
    escaped = false;
  }
  return pattern;
}

export class ItemsRepository {
  constructor(private readonly db: D1Database) {}

  async list(filter: ItemFilter, limit: number, offset: number) {
    const conditions = ['i.deleted_at IS NULL', 'i.is_hidden = 0'];
    const values: (string | number)[] = [];
    const add = (condition: string, value: string | number) => {
      if (!value) return;
      conditions.push(condition);
      values.push(value);
    };
    add('i.status = ?', filter.status);
    add('i.type = ?', filter.type);
    add('i.category_id = ?', filter.categoryId);
    add('i.location_id = ?', filter.locationId);
    add('i.user_id = ?', filter.userId);
    add('i.category_id IN (SELECT id FROM categories WHERE name = ?)', filter.category);
    add('i.location_id IN (SELECT id FROM locations WHERE name = ?)', filter.location);
    add("julianday(COALESCE(NULLIF(i.date, ''), i.created_at)) >= julianday(?)", filter.dateFrom);
    if (filter.search) {
      const pattern = searchPattern(filter.search);
      conditions.push('(i.title GLOB ? OR i.description GLOB ? OR i.brand GLOB ? OR i.color GLOB ? OR i.distinct_features GLOB ?)');
      values.push(pattern, pattern, pattern, pattern, pattern);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;
    const order = filter.sort === 'oldest' ? 'ORDER BY i.created_at ASC, i.id ASC'
      : filter.sort === 'views' ? 'ORDER BY COALESCE(i.views, 0) DESC, i.created_at DESC, i.id DESC'
        : newestFirst;
    // Batch these reads so the total and page use the same snapshot, even on an empty page.
    const [count, page] = await this.db.batch<ItemRow | { total: number }>([
      this.db.prepare(`SELECT COUNT(*) AS total FROM items i ${where}`).bind(...values),
      this.db.prepare(`${selectItems} ${where} ${order} LIMIT ? OFFSET ?`).bind(...values, limit, offset),
    ]);
    return { total: (count.results[0] as { total: number }).total, rows: page.results as ItemRow[] };
  }

  async owned(ownerId: number) {
    const { results } = await this.db.prepare(`${selectItems}
      WHERE i.user_id = ? AND i.deleted_at IS NULL ${newestFirst}`).bind(ownerId).all<ItemRow>();
    return results;
  }

  byRequest(ownerId: number, key: string) {
    return this.db.prepare(`${selectItems} WHERE i.user_id = ? AND i.client_request_id = ? AND i.deleted_at IS NULL`)
      .bind(ownerId, key).first<ItemRow>();
  }

  snapshot(id: number) {
    return this.db.prepare(`${selectItems}
      WHERE i.id = ? AND i.deleted_at IS NULL`)
      .bind(id)
      .first<ItemRow>();
  }

  async detail(id: number, actorId: number, staffOrAdmin: boolean) {
    const [, result] = await this.db.batch<ItemRow>([
      // Preserve detail views without mutating hidden items for unauthorized readers.
      this.db.prepare(`UPDATE items SET views = COALESCE(views, 0) + 1
        WHERE id = ? AND deleted_at IS NULL AND (is_hidden IS NOT 1 OR user_id = ? OR ? = 1)`)
        .bind(id, actorId, staffOrAdmin ? 1 : 0),
      this.db.prepare(`${selectItems} WHERE i.id = ? AND i.deleted_at IS NULL`).bind(id),
    ]);
    return result.results[0] ?? null;
  }

  contact(id: number) {
    return this.db.prepare(`SELECT i.user_id, i.is_hidden, u.phone, u.email FROM items i
      LEFT JOIN users u ON u.id = i.user_id AND u.deleted_at IS NULL
      WHERE i.id = ? AND i.deleted_at IS NULL`).bind(id).first<ItemContactRow>();
  }
}
