export const ownedMatchLimit = 24;
export const candidateMatchLimit = 100;
const zeroTime = '0001-01-01T00:00:00Z';

export type MatchItemType = 'LOST' | 'FOUND';

export interface MatchItemRow {
  id: number;
  title: string;
  type: MatchItemType;
  category_id: number;
  location_id: number;
  date: string;
  time: string;
  description: string;
  color: string;
  brand: string;
  distinct_features: string;
  image_fingerprint: string;
  status: string;
  views: number;
  user_id: number;
  is_locked: number | null;
  is_hidden: number | null;
  created_at: string;
  updated_at: string;
  category_json: string;
  location_json: string;
  user_json: string;
  images_json: string;
}

type SavedMatch = { id: number; lost_item_id: number; found_item_id: number; matched_at: string };
type PublicCounts = { members: number; total_posts: number; returned_posts: number; active_sessions: number };

const visible = 'deleted_at IS NULL AND is_hidden = 0 AND is_locked = 0';
const newest = 'ORDER BY created_at DESC, id DESC';

// Apply the ownership / visibility scope and LIMIT before hydrating associations.
// Unlike the general items projection, account data is public-only even for staff.
function matchItems(scope: string) {
  return `WITH scoped AS (${scope})
    SELECT i.id, i.title, i.type, i.category_id, i.location_id, i.user_id,
      COALESCE(i.date, '') AS date, COALESCE(i.time, '') AS time,
      COALESCE(i.description, '') AS description, COALESCE(i.color, '') AS color,
      COALESCE(i.brand, '') AS brand, COALESCE(i.distinct_features, '') AS distinct_features,
      COALESCE(i.image_fingerprint, '') AS image_fingerprint, COALESCE(i.status, '') AS status,
      COALESCE(i.views, 0) AS views, i.is_locked, i.is_hidden,
      COALESCE(i.created_at, '${zeroTime}') AS created_at, COALESCE(i.updated_at, '${zeroTime}') AS updated_at,
      json_object('id', c.id, 'name', c.name, 'slug', c.slug, 'description', COALESCE(c.description, ''),
        'icon', COALESCE(c.icon, ''), 'is_active', json(CASE WHEN c.is_active = 1 THEN 'true' ELSE 'false' END)) AS category_json,
      json_object('id', l.id, 'name', l.name, 'code', l.code, 'description', COALESCE(l.description, ''),
        'building', COALESCE(l.building, ''), 'map_key', COALESCE(l.map_key, ''), 'image_url', COALESCE(l.image_url, ''),
        'photos', COALESCE(l.photos, ''), 'is_active', json(CASE WHEN l.is_active = 1 THEN 'true' ELSE 'false' END)) AS location_json,
      json_object('id', COALESCE(u.id, 0), 'name', COALESCE(u.name, ''), 'role', COALESCE(u.role, ''),
        'avatar', COALESCE(u.avatar, ''), 'avatar_url', COALESCE(u.avatar_url, '')) AS user_json,
      (SELECT json_group_array(json_object('id', id, 'item_id', item_id, 'image_url', image_url,
          'is_primary', json(CASE WHEN is_primary = 1 THEN 'true' ELSE 'false' END), 'sort_order', COALESCE(sort_order, 0)))
        FROM (SELECT id, item_id, image_url, is_primary, sort_order FROM item_images
          WHERE item_id = i.id ORDER BY sort_order, id)) AS images_json
    FROM scoped i JOIN categories c ON c.id = i.category_id JOIN locations l ON l.id = i.location_id
    LEFT JOIN users u ON u.id = i.user_id AND u.deleted_at IS NULL
    ORDER BY i.created_at DESC, i.id DESC`;
}

export class InsightsRepository {
  constructor(private readonly db: D1Database) {}

  async ownedLostItems(ownerId: number) {
    const { results } = await this.db.prepare(matchItems(`SELECT * FROM items
      WHERE user_id = ? AND type = 'LOST' AND status = 'LOST' AND ${visible} ${newest} LIMIT ?`))
      .bind(ownerId, ownedMatchLimit + 1).all<MatchItemRow>();
    return { rows: results.slice(0, ownedMatchLimit), truncated: results.length > ownedMatchLimit };
  }

  ownedItem(id: number, ownerId: number) {
    // The item route may use a returned/closed source, but never a hidden, locked, deleted or other user's source.
    return this.db.prepare(matchItems(`SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NULL
      AND COALESCE(is_hidden, 0) = 0 AND COALESCE(is_locked, 0) = 0`)).bind(id, ownerId).first<MatchItemRow>();
  }

  async oppositeItems(type: MatchItemType) {
    const { results } = await this.db.prepare(matchItems(`SELECT * FROM items
      WHERE type = ? AND status = ? AND ${visible} ${newest} LIMIT ?`))
      .bind(type, type, candidateMatchLimit + 1).all<MatchItemRow>();
    return { rows: results.slice(0, candidateMatchLimit), truncated: results.length > candidateMatchLimit };
  }

  async savedMatches(pairs: [number, number][]) {
    // Look up only scored pairs via the pair index. A single bounded JSON bind stays below D1's parameter limit.
    // Go overwrites duplicates in descending stored-score order; choose the last deterministically.
    const { results } = await this.db.prepare(`WITH pairs AS (
        SELECT json_extract(value, '$[0]') AS lost_id, json_extract(value, '$[1]') AS found_id FROM json_each(?)
      ) SELECT m.id, m.lost_item_id, m.found_item_id, COALESCE(m.matched_at, '${zeroTime}') AS matched_at
      FROM pairs JOIN matches m ON m.id = (
        SELECT id FROM matches WHERE lost_item_id = pairs.lost_id AND found_item_id = pairs.found_id
        ORDER BY score ASC, id DESC LIMIT 1
      )`).bind(JSON.stringify(pairs)).all<SavedMatch>();
    return results;
  }

  publicCounts(expiredAt: number) {
    return this.db.prepare(`SELECT (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL) AS members,
        COUNT(*) AS total_posts, COUNT(*) FILTER (WHERE status = 'RETURNED') AS returned_posts,
        (SELECT COUNT(*) FROM site_presence WHERE seen_at > ?) AS active_sessions
      FROM items WHERE deleted_at IS NULL AND is_hidden = 0`).bind(expiredAt).first<PublicCounts>();
  }

  async heartbeat(session: string, now: number, expiredAt: number) {
    // One transaction keeps pruning, admission and counting consistent across isolates.
    const [, , result] = await this.db.batch<{ active_sessions: number; accepted: number }>([
      this.db.prepare('DELETE FROM site_presence WHERE seen_at <= ?').bind(expiredAt),
      this.db.prepare(`INSERT INTO site_presence (session_id, seen_at)
        SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM site_presence WHERE session_id = ?1)
          OR (SELECT COUNT(*) FROM site_presence) < 10000
        ON CONFLICT(session_id) DO UPDATE SET seen_at = excluded.seen_at
        WHERE site_presence.seen_at <= ?2 - 10000`).bind(session, now),
      this.db.prepare(`SELECT COUNT(*) AS active_sessions,
        EXISTS (SELECT 1 FROM site_presence WHERE session_id = ?) AS accepted FROM site_presence`).bind(session),
    ]);
    const presence = result.results[0];
    if (!presence) throw new Error('Missing presence aggregate');
    return presence.accepted ? presence.active_sessions : null;
  }
}
