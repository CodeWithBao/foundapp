export interface ItemContent {
  title: string;
  category_id: number;
  location_id: number;
  date: string;
  time: string;
  description: string;
  color: string;
  brand: string;
  distinct_features: string;
  image_fingerprint: string;
}

export interface ItemReport extends ItemContent {
  type: 'LOST' | 'FOUND';
  clientRequestId: string | null;
  images: string[];
}

const categoryExists = 'EXISTS (SELECT 1 FROM categories WHERE id = ?1)';
const locationExists = 'EXISTS (SELECT 1 FROM locations WHERE id = ?2)';
// ?3 is a JSON array of canonical, prevalidated URLs. Resolve ownership in
// the same batch as the mutation, including when a removal races the report.
const imagesOwned = `NOT EXISTS (
  SELECT 1 FROM json_each(?3) image
  WHERE NOT EXISTS (
    SELECT 1 FROM uploaded_images m WHERE m.id = substr(image.value, 17) AND m.user_id = ?4 AND m.purpose = 'general'
  )
)`;
const orderedImages = `image.value, CAST(image.key AS INTEGER) = 0, CAST(image.key AS INTEGER)`;

type WriteChecks = { id: number | null; deleted_at: string | null; valid_catalog: number; valid_images: number };

export async function createItem(db: D1Database, ownerId: number, input: ItemReport) {
  const base = [input.category_id, input.location_id, JSON.stringify(input.images), ownerId] as const;
  const result = await db.batch<{ id: number } | WriteChecks>([
    db.prepare(`INSERT INTO items (category_id, location_id, user_id, client_request_id, title, type, status,
        date, time, description, color, brand, distinct_features, image_fingerprint,
        current_storage_location, custody_status)
      SELECT ?1, ?2, ?4, ?5, ?6, ?7, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, '', ''
      WHERE ${categoryExists} AND ${locationExists} AND ${imagesOwned}
      ON CONFLICT(client_request_id, user_id) DO NOTHING RETURNING id`)
      .bind(...base, input.clientRequestId, input.title, input.type, input.date, input.time,
        input.description, input.color, input.brand, input.distinct_features, input.image_fingerprint),
    // D1 batches use one connection and transaction. If the guarded INSERT
    // was skipped (including on a replay), changes() is zero; SQLite retains
    // the last row ID on a skipped insert, so checking changes() is essential.
    db.prepare(`WITH inserted AS MATERIALIZED (SELECT last_insert_rowid() AS id WHERE changes() = 1)
      INSERT INTO item_images (item_id, image_url, is_primary, sort_order)
      SELECT inserted.id, ${orderedImages} FROM inserted CROSS JOIN json_each(?1) image`)
      .bind(base[2]),
    db.prepare(`SELECT i.id, i.deleted_at, (${categoryExists} AND ${locationExists}) AS valid_catalog,
        ${imagesOwned} AS valid_images
      FROM (SELECT 1) current_request
      LEFT JOIN items i ON i.client_request_id = ?5 AND i.user_id = ?4`).bind(...base, input.clientRequestId),
  ]);
  if (result.some(statement => !statement.success)) throw new Error('Item report transaction failed');
  const inserted = result[0].results[0];
  const checks = result[2].results[0] as WriteChecks;
  if (inserted) return { id: inserted.id!, deleted: false, catalogOK: true, imagesOK: true };
  return { id: checks.id, deleted: checks.deleted_at !== null, catalogOK: !!checks.valid_catalog, imagesOK: !!checks.valid_images };
}

const activeClaims = `EXISTS (SELECT 1 FROM claims c WHERE c.item_id = i.id
  AND c.deleted_at IS NULL AND c.status <> 'REJECTED')`;
const hasRecords = `EXISTS (SELECT 1 FROM claims c WHERE c.item_id = i.id AND c.deleted_at IS NULL)
  OR EXISTS (SELECT 1 FROM handover_records h WHERE h.item_id = i.id)`;

interface ItemState {
  id: number;
  type: ItemReport['type'];
  status: string | null;
  user_id: number;
  is_hidden: number | null;
  is_locked: number | null;
  updated_at: string | null;
  active_claims: number;
  has_records: number;
}

export function getItemState(db: D1Database, id: number) {
  return db.prepare(`SELECT i.id, i.type, i.status, i.user_id, i.is_hidden, i.is_locked, i.updated_at,
    ${activeClaims} AS active_claims, (${hasRecords}) AS has_records
    FROM items i WHERE i.id = ? AND i.deleted_at IS NULL`).bind(id).first<ItemState>();
}

export type ItemPatch = Partial<ItemContent> & {
  status?: 'CLOSED' | ItemReport['type'];
  current_storage_location?: string;
  custody_status?: 'self' | 'handed_over';
};

export async function updateItem(db: D1Database, item: ItemState, actorId: number, patch: ItemPatch,
  images: string[], allowLocked: boolean, audit: boolean) {
  const base = [patch.category_id ?? null, patch.location_id ?? null, JSON.stringify(images), item.user_id,
    item.id, item.updated_at, item.status, item.is_locked, item.is_hidden, item.type, allowLocked ? 1 : 0] as const;
  const validCatalog = `(?1 IS NULL OR ${categoryExists}) AND (?2 IS NULL OR ${locationExists})`;
  // Every write uses the same guard against a concurrent edit, lock, claim,
  // handover, moderation, or upload removal. The item update goes last so the
  // original snapshot predicate applies unchanged to images and the audit.
  const guard = `i.id = ?5 AND i.deleted_at IS NULL AND i.user_id = ?4 AND i.updated_at IS ?6
    AND i.status IS ?7 AND i.is_locked IS ?8 AND i.is_hidden IS ?9 AND i.type = ?10
    AND (?11 = 1 OR (COALESCE(i.is_locked, 0) = 0 AND NOT ${activeClaims}))
    AND ${validCatalog} AND ${imagesOwned}`;
  const matches = `EXISTS (SELECT 1 FROM items i WHERE ${guard})`;
  const statements = [db.prepare(`SELECT (${validCatalog}) AS valid_catalog, ${imagesOwned} AS valid_images`)
    .bind(...base.slice(0, 4))];
  if (images.length) {
    statements.push(db.prepare(`DELETE FROM item_images WHERE item_id = ?5 AND ${matches}`).bind(...base));
    statements.push(db.prepare(`INSERT INTO item_images (item_id, image_url, is_primary, sort_order)
      SELECT ?5, ${orderedImages} FROM json_each(?3) image WHERE ${matches}`).bind(...base));
  }
  if (audit) {
    statements.push(db.prepare(`INSERT INTO audit_logs (user_id, action, entity, entity_id, description)
      SELECT ?12, 'INVENTORY_UPDATE', 'item', ?5, 'Updated inventory status or custody' WHERE ${matches}`)
      .bind(...base, actorId));
  }
  // Column names come only from parseContent and the fixed workflow fields,
  // never from a raw request object.
  const entries = Object.entries(patch);
  const assignments = entries.map(([key], index) => `${key} = ?${index + 12}`);
  // Use an increasing timestamp even if two edits arrive in the same ms.
  const timestamp = `CASE WHEN i.updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    THEN strftime('%Y-%m-%dT%H:%M:%fZ', i.updated_at, '+0.001 seconds')
    ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END`;
  assignments.push(`updated_at = ${timestamp}`);
  statements.push(db.prepare(`UPDATE items AS i SET ${assignments.join(', ')} WHERE ${guard} RETURNING id`)
    .bind(...base, ...entries.map(([, value]) => value)));
  const result = await db.batch<{ id: number } | Pick<WriteChecks, 'valid_catalog' | 'valid_images'>>(statements);
  if (result.some(statement => !statement.success)) throw new Error('Item update transaction failed');
  const checks = result[0].results[0] as Pick<WriteChecks, 'valid_catalog' | 'valid_images'>;
  return { updated: !!result.at(-1)?.results.length, catalogOK: !!checks.valid_catalog, imagesOK: !!checks.valid_images };
}

export async function deleteItem(db: D1Database, id: number, actorId: number, moderate: boolean) {
  const { results } = await db.prepare(`UPDATE items AS i SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE i.id = ?1 AND i.deleted_at IS NULL AND (i.user_id = ?2 OR ?3 = 1)
      AND i.status = i.type AND COALESCE(i.is_locked, 0) = 0 AND (COALESCE(i.is_hidden, 0) = 0 OR ?3 = 1)
      AND NOT (${hasRecords}) RETURNING id`).bind(id, actorId, moderate ? 1 : 0).all<{ id: number }>();
  return results.length === 1;
}
