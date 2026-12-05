export type NotificationRow = {
  id: number;
  user_id: number;
  title: string;
  message: string;
  type: string | null;
  related_id: number | null;
  is_read: number | null;
  created_at: string | null;
  updated_at: string | null;
};

type SavedItemList = {
  type: 'ALL' | 'LOST' | 'FOUND';
  status: 'ALL' | 'LOST' | 'FOUND' | 'RETURNED' | 'CLOSED';
  search: string;
  limit: number;
  offset: number;
};

type SavedPageRow = {
  item_id: number;
  saved_at: string;
  visible_id: number | null;
  title: string | null;
  type: string | null;
  status: string | null;
  description: string | null;
  category_id: number | null;
  location_id: number | null;
  date: string | null;
  color: string | null;
  brand: string | null;
  images: string;
};

export async function notificationRows(db: D1Database, userId: number) {
  const { results } = await db.prepare(`SELECT id, user_id, title, message, type, related_id,
    is_read, created_at, updated_at FROM notifications
    WHERE user_id = ? ORDER BY created_at DESC, id DESC`).bind(userId).all<NotificationRow>();
  return results;
}

export async function updateNotificationsRead(db: D1Database, userId: number, id?: number) {
  const query = `UPDATE notifications SET is_read = 1, updated_at = ?
    WHERE user_id = ? AND is_read IS NOT 1`;
  const updatedAt = new Date().toISOString();
  await (id === undefined
    ? db.prepare(query).bind(updatedAt, userId)
    : db.prepare(`${query} AND id = ?`).bind(updatedAt, userId, id)).run();
}

export async function savedItemRows(db: D1Database, userId: number, filters: SavedItemList) {
  // Unavailable rows stay pageable, but only visible items participate in filters or supply fields.
  const from = `FROM saved_items AS s LEFT JOIN items AS i
    ON i.id = s.item_id AND i.is_hidden = 0 AND i.deleted_at IS NULL`;
  const conditions = ['s.user_uid = ?'];
  const values: (string | number)[] = [userId];
  if (filters.type !== 'ALL') {
    conditions.push('i.type = ?');
    values.push(filters.type);
  }
  if (filters.status !== 'ALL') {
    conditions.push('i.status = ?');
    values.push(filters.status);
  }
  if (filters.search) {
    const term = `%${filters.search.toLowerCase().replace(/[!%_]/g, '!$&')}%`;
    conditions.push(`(LOWER(i.title) LIKE ? ESCAPE '!' OR LOWER(i.description) LIKE ? ESCAPE '!'
      OR LOWER(i.brand) LIKE ? ESCAPE '!' OR LOWER(i.color) LIKE ? ESCAPE '!')`);
    values.push(term, term, term, term);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  // Run count and page together so a concurrent change cannot split their snapshots.
  const [count, page] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS total ${from} ${where}`).bind(...values),
    db.prepare(`SELECT s.item_id, s.created_at AS saved_at, i.id AS visible_id, i.title, i.type,
      i.status, i.description, i.category_id, i.location_id, i.date, i.color, i.brand,
      (SELECT json_group_array(json_object('id', image.id, 'item_id', image.item_id,
          'image_url', image.image_url, 'is_primary', image.is_primary, 'sort_order', image.sort_order))
        FROM (SELECT id, item_id, image_url, is_primary, sort_order FROM item_images
          WHERE item_id = i.id ORDER BY sort_order ASC, id ASC) AS image) AS images
      ${from} ${where} ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`)
      .bind(...values, filters.limit, filters.offset),
  ]);
  return { total: (count.results[0] as { total: number }).total, rows: page.results as SavedPageRow[] };
}

export async function savedIds(db: D1Database, userId: number, ids: number[]) {
  // Bind the whole ID list to stay below D1's parameter limit even with 100 distinct IDs.
  const { results } = await db.prepare(`SELECT item_id FROM saved_items
    WHERE user_uid = ? AND item_id IN (SELECT value FROM json_each(?))`)
    .bind(userId, JSON.stringify(ids)).all<{ item_id: number }>();
  return new Set(results.map(row => row.item_id));
}

export async function insertSavedItem(db: D1Database, userId: number, itemId: number) {
  // Visibility is checked by the insert itself. A previously saved, now unavailable item remains saved.
  const [, saved] = await db.batch([
    db.prepare(`INSERT INTO saved_items (user_uid, item_id)
      SELECT ?, id FROM items WHERE id = ? AND is_hidden = 0 AND deleted_at IS NULL
      ON CONFLICT (user_uid, item_id) DO NOTHING`).bind(userId, itemId),
    db.prepare('SELECT item_id FROM saved_items WHERE user_uid = ? AND item_id = ?').bind(userId, itemId),
  ]);
  return saved.results.length > 0;
}

export async function deleteSavedItem(db: D1Database, userId: number, itemId: number) {
  await db.prepare('DELETE FROM saved_items WHERE user_uid = ? AND item_id = ?').bind(userId, itemId).run();
}
