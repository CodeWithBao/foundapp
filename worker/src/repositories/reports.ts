import type { Role } from '../security/permissions.ts';

export type ReportStatus = 'PENDING' | 'REVIEWING' | 'RESOLVED' | 'REJECTED';
export type ReportActor = { id: number; role: Role; auth_revoked_at: number };

export type ReportFilters = {
  status: ReportStatus | '';
  reason: string;
  page: number;
  limit: number;
};

type SqlValue = string | number | null;

type CreatedReport = {
  id: number;
  post_id: number;
  reporter_id: number;
  reason: string;
  description: string;
  status: ReportStatus;
  created_at: string;
  updated_at: string;
};

type ReportRow = CreatedReport & {
  admin_note: string;
  handled_by: number | null;
  handled_at: string | null;
  item_json: string | null;
  reporter_json: string | null;
  handler_json: string | null;
  post_total_reports: number;
};

export type ReportIssue = 'ACTOR_INACTIVE' | 'ACTOR_FORBIDDEN' | 'ITEM_MISSING'
  | 'DUPLICATE_REPORT' | 'REPORT_MISSING' | 'ITEM_CONFLICT';
type Moderation = { kind: 'status'; status: ReportStatus; note: string }
  | { kind: 'visibility'; hidden: boolean; note: string }
  | { kind: 'delete'; note: string };

// ?1–?4 are the actor ID, authenticated epoch, role, and target ID in each write.
const writeParams = (actor: ReportActor, target: number) =>
  [actor.id, actor.auth_revoked_at, actor.role, target] as const;
const actorIssue = (moderation: boolean) => `SELECT CASE
  WHEN actor.id IS NULL OR actor.deleted_at IS NOT NULL OR actor.status IS NOT 'ACTIVE' THEN 'ACTOR_INACTIVE'
  WHEN actor.role IS NOT ?3 ${moderation ? "OR actor.role IS NOT 'ADMIN'" : ''} THEN 'ACTOR_FORBIDDEN'
  WHEN actor.auth_revoked_at IS NOT ?2 THEN 'ACTOR_INACTIVE'
  END FROM (SELECT 1) LEFT JOIN users actor ON actor.id = ?1`;

// Match item-detail visibility: a hidden post is accessible only to its owner or
// staff/admin. Inaccessible and nonexistent targets have the same report error.
const createIssue = `SELECT COALESCE((${actorIssue(false)}), CASE
  WHEN NOT EXISTS (SELECT 1 FROM items WHERE id = ?4 AND deleted_at IS NULL
    AND (is_hidden IS NOT 1 OR user_id = ?1 OR ?3 IN ('STAFF', 'ADMIN'))) THEN 'ITEM_MISSING'
  WHEN EXISTS (SELECT 1 FROM reports WHERE post_id = ?4 AND reporter_id = ?1) THEN 'DUPLICATE_REPORT'
  END) AS issue`;

const moderationIssue = (kind: Moderation['kind']) => `SELECT COALESCE((${actorIssue(true)}), CASE
  WHEN r.id IS NULL THEN 'REPORT_MISSING'
  ${kind === 'status' ? '' : "WHEN i.id IS NULL OR i.deleted_at IS NOT NULL THEN 'ITEM_MISSING'"}
  ${kind !== 'delete' ? '' : `WHEN i.is_locked = 1 OR i.status IS NOT i.type OR EXISTS (
    SELECT 1 FROM claims c WHERE c.item_id = i.id AND c.deleted_at IS NULL
  ) OR EXISTS (SELECT 1 FROM handover_records h WHERE h.item_id = i.id) THEN 'ITEM_CONFLICT'`}
  END) AS issue
  FROM (SELECT 1) LEFT JOIN reports r ON r.id = ?4 AND r.deleted_at IS NULL
  ${kind === 'status' ? '' : 'LEFT JOIN items i ON i.id = r.post_id'}`;

function writeIssue(error: unknown): ReportIssue | null {
  if (!(error instanceof Error)) return null;
  const match = /bad JSON path: 'report_write:(ACTOR_INACTIVE|ACTOR_FORBIDDEN|ITEM_MISSING|DUPLICATE_REPORT|REPORT_MISSING|ITEM_CONFLICT)'/.exec(error.message);
  return match ? match[1] as ReportIssue : null;
}

const itemJson = `CASE WHEN i.id IS NULL THEN NULL ELSE json_object(
  'id', i.id, 'title', COALESCE(i.title, ''), 'user_id', i.user_id, 'type', COALESCE(i.type, ''),
  'status', COALESCE(i.status, ''), 'description', COALESCE(i.description, ''),
  'date', COALESCE(i.date, ''), 'time', COALESCE(i.time, ''), 'color', COALESCE(i.color, ''),
  'brand', COALESCE(i.brand, ''), 'distinct_features', COALESCE(i.distinct_features, ''),
  'current_storage_location', COALESCE(i.current_storage_location, ''),
  'custody_status', COALESCE(i.custody_status, ''), 'category_id', i.category_id, 'location_id', i.location_id,
  'is_locked', json(CASE WHEN i.is_locked = 1 THEN 'true' ELSE 'false' END),
  'is_hidden', json(CASE WHEN i.is_hidden = 1 THEN 'true' ELSE 'false' END),
  'views', COALESCE(i.views, 0), 'created_at', i.created_at, 'updated_at', i.updated_at,
  'category', json((SELECT json_object('id', c.id, 'name', c.name, 'slug', c.slug,
    'description', COALESCE(c.description, ''), 'icon', COALESCE(c.icon, ''),
    'is_active', json(CASE WHEN c.is_active = 1 THEN 'true' ELSE 'false' END))
    FROM categories c WHERE c.id = i.category_id)),
  'location', json((SELECT json_object('id', l.id, 'name', l.name, 'code', l.code,
    'description', COALESCE(l.description, ''), 'building', COALESCE(l.building, ''),
    'map_key', COALESCE(l.map_key, ''), 'image_url', COALESCE(l.image_url, ''),
    'photos', COALESCE(l.photos, ''),
    'is_active', json(CASE WHEN l.is_active = 1 THEN 'true' ELSE 'false' END))
    FROM locations l WHERE l.id = i.location_id)),
  'user', json_object('id', COALESCE(item_user.id, 0), 'name', COALESCE(item_user.name, ''),
    'role', COALESCE(item_user.role, ''), 'phone', COALESCE(item_user.phone, ''),
    'email', COALESCE(item_user.email, ''), 'student_id', COALESCE(item_user.student_id, ''),
    'avatar', COALESCE(item_user.avatar, ''), 'avatar_url', COALESCE(item_user.avatar_url, ''),
    'auth_provider', COALESCE(item_user.auth_provider, ''), 'status', COALESCE(item_user.status, ''),
    'created_at', COALESCE(item_user.created_at, ''), 'updated_at', COALESCE(item_user.updated_at, '')),
  'images', json(COALESCE((SELECT json_group_array(json_object(
    'id', image.id, 'item_id', image.item_id, 'image_url', image.image_url,
    'is_primary', json(CASE WHEN image.is_primary = 1 THEN 'true' ELSE 'false' END),
    'sort_order', COALESCE(image.sort_order, 0)))
    FROM (SELECT id, item_id, image_url, is_primary, sort_order FROM item_images
      WHERE item_id = i.id ORDER BY sort_order, id) image), '[]'))
) END`;

const userJson = (alias: string) => `CASE WHEN ${alias}.id IS NULL THEN NULL ELSE json_object(
  'id', ${alias}.id, 'name', COALESCE(${alias}.name, ''), 'role', COALESCE(${alias}.role, ''),
  'email', COALESCE(${alias}.email, ''), 'phone', COALESCE(${alias}.phone, ''),
  'student_id', COALESCE(${alias}.student_id, ''), 'avatar', COALESCE(${alias}.avatar, ''),
  'avatar_url', COALESCE(${alias}.avatar_url, ''), 'auth_provider', COALESCE(${alias}.auth_provider, ''),
  'status', COALESCE(${alias}.status, ''), 'created_at', COALESCE(${alias}.created_at, ''),
  'updated_at', COALESCE(${alias}.updated_at, '')
) END`;

const reportSelect = `SELECT r.id, r.post_id, r.reporter_id, r.reason,
  COALESCE(r.description, '') AS description, r.status, COALESCE(r.admin_note, '') AS admin_note,
  r.handled_by, r.handled_at, r.created_at, r.updated_at,
  ${itemJson} AS item_json,
  ${userJson('reporter')} AS reporter_json,
  ${userJson('handler')} AS handler_json,
  (SELECT COUNT(*) FROM reports counted WHERE counted.post_id = r.post_id AND counted.deleted_at IS NULL)
    AS post_total_reports
  FROM reports r
  LEFT JOIN items i ON i.id = r.post_id AND i.deleted_at IS NULL
  LEFT JOIN users item_user ON item_user.id = i.user_id AND item_user.deleted_at IS NULL
  LEFT JOIN users reporter ON reporter.id = r.reporter_id AND reporter.deleted_at IS NULL
  LEFT JOIN users handler ON handler.id = r.handled_by AND handler.deleted_at IS NULL`;

export class ReportsRepository {
  constructor(private readonly db: D1Database) {}

  // D1 rolls back a batch on a statement error, not a short write. Use an
  // invalid JSON path to raise a controlled SQLite error without a schema
  // trigger. Initial eligibility carries a fixed issue code; any suppressed
  // write after that check is unconditional and aborts the entire batch.
  private requireEligible(issueQuery: string, params: readonly SqlValue[]) {
    return this.db.prepare(`SELECT CASE WHEN issue IS NOT NULL THEN json_extract('{}', 'report_write:' || issue)
      ELSE 0 END FROM (${issueQuery}) AS state`).bind(...params);
  }

  private requireWrite() {
    return this.db.prepare(`SELECT CASE WHEN changes() <> 1
      THEN json_extract('{}', 'report_write:INCOMPLETE') ELSE 0 END`);
  }

  async create(input: { postId: number; actor: ReportActor; reason: string; description: string }):
    Promise<{ issue: ReportIssue } | { row: CreatedReport }> {
    const params = writeParams(input.actor, input.postId);
    try {
      const [, inserted] = await this.db.batch<CreatedReport>([
        this.requireEligible(createIssue, params),
        this.db.prepare(`INSERT INTO reports (post_id, reporter_id, reason, description, status, admin_note)
          VALUES (?, ?, ?, ?, 'PENDING', '')
          RETURNING id, post_id, reporter_id, reason, description, status, created_at, updated_at`)
          .bind(input.postId, input.actor.id, input.reason, input.description),
        this.requireWrite(),
      ]);
      return { row: inserted.results[0] };
    } catch (error) {
      const issue = writeIssue(error);
      if (!issue) throw error;
      return { issue };
    }
  }

  async list(filters: ReportFilters) {
    const conditions = ['r.deleted_at IS NULL'];
    const values: SqlValue[] = [];
    if (filters.status) {
      conditions.push('r.status = ?');
      values.push(filters.status);
    }
    if (filters.reason) {
      conditions.push('r.reason = ?');
      values.push(filters.reason);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;
    const [count, rows] = await this.db.batch<{ total: number } | ReportRow>([
      this.db.prepare(`SELECT COUNT(*) AS total FROM reports r ${where}`).bind(...values),
      this.db.prepare(`${reportSelect} ${where} ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`)
        .bind(...values, filters.limit, (filters.page - 1) * filters.limit),
    ]);
    return {
      rows: rows.results as ReportRow[],
      total: Number((count.results[0] as { total: number } | undefined)?.total ?? 0),
    };
  }

  async moderate(reportId: number, actor: ReportActor, operation: Moderation): Promise<ReportIssue | null> {
    const now = new Date().toISOString();
    const status = operation.kind === 'status' ? operation.status : 'RESOLVED';
    const action = operation.kind === 'status' ? 'REPORT_STATUS_UPDATED'
      : operation.kind === 'delete' ? 'REPORT_POST_DELETED'
        : operation.hidden ? 'REPORT_POST_HIDDEN' : 'REPORT_POST_UNHIDDEN';
    const statements = [
      this.requireEligible(moderationIssue(operation.kind), writeParams(actor, reportId)),
      this.db.prepare(`INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, description, created_at)
        SELECT actor.id, actor.name, ?1, 'REPORT', r.id,
          ?1 || '; post #' || r.post_id || '; status ' || COALESCE(r.status, '') || ' -> ' || ?2, ?3
        FROM users actor CROSS JOIN reports r WHERE actor.id = ?4 AND r.id = ?5`)
        .bind(action, status, now, actor.id, reportId),
      this.requireWrite(),
      this.db.prepare(`UPDATE reports SET status = ?, admin_note = ?, handled_by = ?, handled_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`)
        .bind(status, operation.note, actor.id, now, now, reportId),
      this.requireWrite(),
    ];
    if (operation.kind !== 'status') {
      const value = operation.kind === 'visibility' ? (operation.hidden ? 1 : 0) : now;
      const column = operation.kind === 'visibility' ? 'is_hidden' : 'deleted_at';
      statements.push(this.db.prepare(`UPDATE items SET ${column} = ?, updated_at = ?
        WHERE id = (SELECT post_id FROM reports WHERE id = ?) AND deleted_at IS NULL`)
        .bind(value, now, reportId), this.requireWrite());
    }
    try {
      await this.db.batch(statements);
      return null;
    } catch (error) {
      const issue = writeIssue(error);
      if (!issue) throw error;
      return issue;
    }
  }
}
