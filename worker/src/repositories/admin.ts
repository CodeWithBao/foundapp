import type { Role } from '../security/permissions.ts';

type Status = 'ACTIVE' | 'BANNED' | 'INACTIVE';
type Sort = 'created_desc' | 'created_asc' | 'last_active_desc' | 'last_active_asc';
export type Page = { page: number; limit: number };
export type UserFilters = Page & {
  search: string;
  role: Role | '';
  status: Status | 'DELETED' | '';
  loginState: 'unknown' | 'never' | 'logged_in' | '';
  sort: Sort;
  inactivityDays: number;
  activeWithinDays: number;
  createdFrom: string | null;
  createdTo: string | null;
  activeFrom: string | null;
  activeTo: string | null;
};

const userColumns = `id, name, email, role, COALESCE(phone, '') AS phone, COALESCE(student_id, '') AS student_id,
  COALESCE(avatar, '') AS avatar, COALESCE(avatar_url, '') AS avatar_url, COALESCE(auth_provider, '') AS auth_provider,
  CASE WHEN deleted_at IS NOT NULL THEN 'DELETED' ELSE status END AS status, created_at, updated_at,
  last_login_at, last_active_at, tracking_started_at,
  CASE WHEN tracking_started_at IS NULL THEN 'unknown' WHEN last_login_at IS NULL THEN 'never' ELSE 'logged_in' END AS login_state,
  deleted_at, deleted_by, COALESCE(delete_reason, '') AS delete_reason`;
export type AdminUser = { id: number; deleted_at: string | null } & Record<string, unknown>;

// Count unscoped references, including soft-deleted domain rows. Audit targets
// intentionally are not dependencies: only audit actors reference the account.
const retention = {
  items: 'user_id = ?1',
  claims: 'claimant_id = ?1 OR reviewed_by = ?1',
  claim_evidences: 'claim_id IN (SELECT id FROM claims WHERE claimant_id = ?1 OR reviewed_by = ?1)',
  item_images: 'item_id IN (SELECT id FROM items WHERE user_id = ?1)',
  handover_records: 'recipient_id = ?1 OR staff_id = ?1',
  chat_conversations: 'participant_a = ?1 OR participant_b = ?1',
  chat_messages: 'sender_id = ?1 OR conversation_id IN (SELECT id FROM chat_conversations WHERE participant_a = ?1 OR participant_b = ?1)',
  chat_reports: 'reporter_id = ?1 OR conversation_id IN (SELECT id FROM chat_conversations WHERE participant_a = ?1 OR participant_b = ?1)',
  support_tickets: 'user_id = ?1',
  support_ticket_messages: 'sender_id = ?1 OR ticket_id IN (SELECT id FROM support_tickets WHERE user_id = ?1)',
  reports: 'reporter_id = ?1 OR handled_by = ?1',
  uploaded_images: 'user_id = ?1',
  notifications: 'user_id = ?1',
  saved_items: 'user_uid = ?1',
  audit_actor_references: 'user_id = ?1',
  account_archive_actor_references: 'deleted_by = ?1',
  password_reset_tokens: 'user_id = ?1',
};
const dependencyQueries = Object.entries(retention).map(([key, where]) => {
  const table = key === 'audit_actor_references' ? 'audit_logs' : key === 'account_archive_actor_references' ? 'users' : key;
  return { key, from: `FROM ${table} WHERE ${where}` };
});
const dependencyCounts = dependencyQueries.map(({ key, from }) => `(SELECT COUNT(*) ${from}) AS ${key}`).join(', ');
const hasDependency = dependencyQueries.map(({ from }) => `EXISTS (SELECT 1 ${from})`).join(' OR ');

const activityUnknown = 'CASE WHEN tracking_started_at IS NULL OR last_active_at IS NULL THEN 1 ELSE 0 END';
const userSort = {
  created_desc: 'julianday(created_at) DESC, id DESC',
  created_asc: 'julianday(created_at) ASC, id ASC',
  last_active_desc: `${activityUnknown}, julianday(last_active_at) DESC, id DESC`,
  last_active_asc: `${activityUnknown}, julianday(last_active_at) ASC, id ASC`,
} satisfies Record<Sort, string>;

// SQLite NOCASE/LOWER only folds ASCII. Build a literal substring GLOB with
// single-character case variants so names such as Nguyễn match NGUYỄN too.
function searchPattern(search: string) {
  return '*' + [...search].map(char => {
    if ('*?['.includes(char)) return `[${char}]`;
    const variants = [...new Set([char, char.toLowerCase(), char.toUpperCase()].filter(value => [...value].length === 1))];
    return variants.length === 1 ? char : `[${variants.join('')}]`;
  }).join('') + '*';
}

export type AccountOperation = 'role' | 'status' | 'archive' | 'restore' | 'permanent';
type AccountChange = {
  actorId: number;
  actorEpoch: number;
  targetIds: number[];
  role?: Role | null;
  status?: Status | null;
  operation: AccountOperation;
  reason: string;
  ip: string;
};
const actions = {
  role: 'UPDATE_USER_ROLE', status: 'UPDATE_USER_STATUS', archive: 'ARCHIVE_USER',
  restore: 'RESTORE_USER', permanent: 'PERMANENT_DELETE_USER',
};
const accountConflicts = ['actor_inactive', 'actor_forbidden', 'target_missing', 'self_target', 'target_archived',
  'target_not_archived', 'last_admin', 'retained_dependencies', 'target_changed'] as const;
type AccountConflict = typeof accountConflicts[number];
const abortMutation = 'INSERT INTO admin_account_mutation_guard (failure)';

// The batch checks the current actor/session, every target, and the live admin
// count under the same transaction as the writes. One JSON bind avoids the D1
// 100-parameter limit even when the request selects 100 accounts.
const mutationState = `WITH targets AS (
  SELECT u.* FROM users u JOIN json_each(?1) requested ON u.id = requested.value
), state AS (
  SELECT CASE
    WHEN actor.id IS NULL OR actor.deleted_at IS NOT NULL OR actor.status <> 'ACTIVE' THEN 'actor_inactive'
    WHEN actor.role <> 'ADMIN' THEN 'actor_forbidden'
    WHEN actor.auth_revoked_at <> ?3 THEN 'actor_inactive'
    WHEN (SELECT COUNT(*) FROM targets) <> json_array_length(?1) THEN 'target_missing'
    WHEN EXISTS (SELECT 1 FROM targets WHERE id = actor.id
      AND (?4 IN ('archive', 'permanent') OR COALESCE(?5, role) <> 'ADMIN' OR COALESCE(?6, status) <> 'ACTIVE')) THEN 'self_target'
    WHEN ?4 IN ('restore', 'permanent') AND EXISTS (SELECT 1 FROM targets WHERE deleted_at IS NULL) THEN 'target_not_archived'
    WHEN ?4 NOT IN ('restore', 'permanent') AND EXISTS (SELECT 1 FROM targets WHERE deleted_at IS NOT NULL) THEN 'target_archived'
    WHEN ?4 = 'permanent' AND EXISTS (SELECT 1 FROM targets WHERE email COLLATE BINARY IS NOT ?7) THEN 'target_changed'
    WHEN EXISTS (SELECT 1 FROM targets WHERE role = 'ADMIN' AND status = 'ACTIVE' AND deleted_at IS NULL
      AND (?4 = 'archive' OR COALESCE(?5, role) <> 'ADMIN' OR COALESCE(?6, status) <> 'ACTIVE'))
      AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE' AND deleted_at IS NULL
        AND id NOT IN (SELECT id FROM targets)) THEN 'last_admin'
    ELSE NULL
  END AS failure
  FROM (SELECT 1) LEFT JOIN users AS actor ON actor.id = ?2
)
${abortMutation} SELECT failure FROM state WHERE failure IS NOT NULL`;

function accountConflict(error: unknown): AccountConflict | undefined {
  // D1 wraps SQLite trigger errors; only allowlisted internal verdicts become
  // public API errors. Unrelated DB failures propagate to the generic 503.
  if (!(error instanceof Error)) return;
  return accountConflicts.find(verdict => new RegExp(`\\badmin_account:${verdict}\\b`).test(error.message));
}

export class AdminRepository {
  constructor(private readonly db: D1Database) {}

  async users(filters: UserFilters) {
    const conditions = [filters.status === 'DELETED' ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'];
    const args: Array<string | number> = [];
    if (filters.status && filters.status !== 'DELETED') { conditions.push('status = ?'); args.push(filters.status); }
    if (filters.role) { conditions.push('role = ?'); args.push(filters.role); }
    if (filters.search) {
      const term = searchPattern(filters.search);
      conditions.push('(name GLOB ? OR email GLOB ? OR student_id GLOB ?)');
      args.push(term, term, term);
    }
    if (filters.loginState === 'unknown') conditions.push('tracking_started_at IS NULL');
    if (filters.loginState === 'never') conditions.push('tracking_started_at IS NOT NULL AND last_login_at IS NULL');
    if (filters.loginState === 'logged_in') conditions.push('tracking_started_at IS NOT NULL AND last_login_at IS NOT NULL');
    if (filters.inactivityDays || filters.activeWithinDays) {
      const days = filters.inactivityDays || filters.activeWithinDays;
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      conditions.push(`tracking_started_at IS NOT NULL AND julianday(last_active_at) ${filters.inactivityDays ? '<' : '>='} julianday(?)`);
      args.push(cutoff);
    }
    if (filters.createdFrom) { conditions.push('julianday(created_at) >= julianday(?)'); args.push(filters.createdFrom); }
    if (filters.createdTo) { conditions.push('julianday(created_at) < julianday(?)'); args.push(filters.createdTo); }
    if (filters.activeFrom) { conditions.push('tracking_started_at IS NOT NULL AND julianday(last_active_at) >= julianday(?)'); args.push(filters.activeFrom); }
    if (filters.activeTo) { conditions.push('tracking_started_at IS NOT NULL AND julianday(last_active_at) < julianday(?)'); args.push(filters.activeTo); }
    const where = conditions.join(' AND ');
    const [count, rows] = await this.db.batch<AdminUser | { total: number }>([
      this.db.prepare(`SELECT COUNT(*) AS total FROM users WHERE ${where}`).bind(...args),
      this.db.prepare(`SELECT ${userColumns} FROM users WHERE ${where} ORDER BY ${userSort[filters.sort]} LIMIT ? OFFSET ?`)
        .bind(...args, filters.limit, (filters.page - 1) * filters.limit),
    ]);
    return { users: rows.results as AdminUser[], total: (count.results[0] as { total: number }).total };
  }

  async user(id: number) {
    const [user, dependencies] = await this.db.batch<AdminUser | Record<string, number>>([
      this.db.prepare(`SELECT ${userColumns} FROM users WHERE id = ?`).bind(id),
      this.db.prepare(`SELECT ${dependencyCounts} WHERE EXISTS (SELECT 1 FROM users WHERE id = ?1)`).bind(id),
    ]);
    if (!user.results.length) return null;
    return { user: user.results[0] as AdminUser, dependencies: dependencies.results[0] as Record<string, number> };
  }

  async auditLogs({ page, limit }: Page, id?: number) {
    const where = id === undefined ? '' : " WHERE entity = 'USER' AND entity_id = ?";
    const args = id === undefined ? [] : [id];
    const [count, rows] = await this.db.batch<Record<string, unknown>>([
      this.db.prepare(`SELECT COUNT(*) AS total FROM audit_logs${where}`).bind(...args),
      this.db.prepare(`SELECT id, COALESCE(user_id, 0) AS user_id, COALESCE(user_name, '') AS user_name,
        action, entity, COALESCE(entity_id, 0) AS entity_id, COALESCE(description, '') AS description,
        COALESCE(ip_address, '') AS ip_address, created_at FROM audit_logs${where}
        ORDER BY julianday(created_at) DESC, id DESC LIMIT ? OFFSET ?`).bind(...args, limit, (page - 1) * limit),
    ]);
    return { logs: rows.results, total: Number(count.results[0].total) };
  }

  async settings() {
    const rows = await this.db.prepare('SELECT setting_key, setting_value FROM admin_settings ORDER BY setting_key ASC').all<{ setting_key: string; setting_value: string }>();
    const settings: Record<string, unknown> = {};
    for (const row of rows.results) {
      try {
        settings[row.setting_key] = JSON.parse(row.setting_value);
      } catch {
        throw new Error('Invalid admin setting value');
      }
    }
    return settings;
  }

  async updateSettings(actorId: number, entries: Array<[string, unknown]>) {
    const now = new Date().toISOString();
    const statements = entries.map(([key, value]) => this.db.prepare(`INSERT INTO admin_settings (setting_key, setting_value, updated_by, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at`).bind(key, JSON.stringify(value), actorId, now));
    statements.push(this.db.prepare(`INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, description, created_at)
      SELECT id, name, 'UPDATE_SETTINGS', 'SYSTEM', 0, ?, ? FROM users WHERE id = ?`).bind(`Updated settings: ${entries.map(([key]) => key).join(', ')}`, now, actorId));
    await this.db.batch(statements);
    return this.settings();
  }

  stats() {
    return this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL) AS total_users,
      (SELECT COUNT(*) FROM items WHERE deleted_at IS NULL AND type = 'LOST') AS total_lost_items,
      (SELECT COUNT(*) FROM items WHERE deleted_at IS NULL AND type = 'FOUND') AS total_found_items,
      (SELECT COUNT(*) FROM items WHERE deleted_at IS NULL AND status = 'RETURNED') AS total_returned_items,
      (SELECT COUNT(*) FROM claims WHERE deleted_at IS NULL) AS total_claims,
      (SELECT COUNT(*) FROM claims WHERE deleted_at IS NULL AND status = 'PENDING') AS total_pending_claims`).first<Record<string, number>>();
  }

  async monthlyStats(year: number) {
    const rows = await this.db.prepare(`SELECT CAST(strftime('%m', created_at) AS INTEGER) AS month,
      SUM(CASE WHEN type = 'LOST' THEN 1 ELSE 0 END) AS lost,
      SUM(CASE WHEN type = 'FOUND' THEN 1 ELSE 0 END) AS found
      FROM items WHERE deleted_at IS NULL AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
      GROUP BY month`).bind(`${year}-01-01`, `${year + 1}-01-01`).all<{ month: number; lost: number; found: number }>();
    return rows.results;
  }

  actor(id: number) {
    return this.db.prepare('SELECT role, status, deleted_at, auth_revoked_at FROM users WHERE id = ?').bind(id)
      .first<{ role: Role; status: Status; deleted_at: string | null; auth_revoked_at: number }>();
  }

  async changeAccount(change: AccountChange): Promise<{ verdict: 'ok'; users: AdminUser[] } | { verdict: AccountConflict }> {
    const { targetIds, actorId, actorEpoch, role = null, status = null, operation, reason, ip } = change;
    const ids = JSON.stringify(targetIds);
    const now = new Date().toISOString();
    const action = actions[operation];
    // Normalize imported emails exactly like Firebase auth (SQLite LOWER is
    // ASCII-only). The batch verifies the original email before using this key.
    const email = operation === 'permanent'
      ? await this.db.prepare('SELECT email FROM users WHERE id = ?').bind(targetIds[0]).first<string>('email') : null;
    const assertWrites = (count: number) => this.db.prepare(`${abortMutation}
      SELECT 'incomplete_write' WHERE changes() <> ?`).bind(count);
    const statements = [
      this.db.prepare(mutationState).bind(ids, actorId, actorEpoch, operation, role, status, email),
      this.db.prepare(`INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, description, ip_address, created_at)
        SELECT actor.id, actor.name, ?3, 'USER', target.id,
          ?3 || ' user #' || target.id || '; status ' ||
          CASE WHEN target.deleted_at IS NOT NULL THEN 'DELETED' ELSE target.status END || ' -> ' ||
          CASE ?7 WHEN 'archive' THEN 'DELETED' WHEN 'restore' THEN 'INACTIVE'
            WHEN 'permanent' THEN 'PERMANENTLY_DELETED' ELSE COALESCE(?8, target.status) END ||
          '; role ' || target.role || ' -> ' || COALESCE(?9, target.role) ||
          CASE WHEN ?4 <> '' THEN '; reason: ' || ?4 ELSE '' END, ?5, ?6
        FROM json_each(?1) requested JOIN users target ON target.id = requested.value
        JOIN users actor ON actor.id = ?2 ORDER BY requested.key`).bind(ids, actorId, action, reason, ip, now, operation, status, role),
      // The audit INSERT uses auto-generated, consecutive row IDs. Verify they
      // still exist as well as checking changes(), which ignores trigger effects.
      this.db.prepare(`${abortMutation} SELECT 'incomplete_write' WHERE changes() <> ?4 OR (
        SELECT COUNT(DISTINCT entity_id) FROM audit_logs WHERE entity = 'USER' AND user_id = ?2 AND action = ?3
          AND id BETWEEN last_insert_rowid() - ?4 + 1 AND last_insert_rowid()
          AND entity_id IN (SELECT value FROM json_each(?1))
      ) <> ?4`).bind(ids, actorId, action, targetIds.length),
    ];
    if (operation === 'permanent') {
      const id = targetIds[0];
      const normalizedEmail = email?.trim().toLowerCase() ?? null;
      statements.push(
        this.db.prepare(`${abortMutation} SELECT 'retained_dependencies' WHERE ${hasDependency}`).bind(id),
        this.db.prepare(`INSERT INTO retired_identities (user_id, email, firebase_uid, retired_at)
          SELECT id, ?, firebase_uid, ? FROM users WHERE id = ? AND deleted_at IS NOT NULL AND email COLLATE BINARY = ?`)
          .bind(normalizedEmail, now, id, email),
        assertWrites(1),
        this.db.prepare(`DELETE FROM users AS target WHERE id = ?1 AND deleted_at IS NOT NULL AND NOT (${hasDependency})
          AND EXISTS (SELECT 1 FROM retired_identities WHERE user_id = target.id
            AND firebase_uid IS target.firebase_uid AND email = ?2)`).bind(id, normalizedEmail),
        assertWrites(1),
      );
    } else {
      statements.push(
        this.db.prepare(`UPDATE users SET role = COALESCE(?2, role),
          status = CASE WHEN ?3 = 'restore' THEN 'INACTIVE' ELSE COALESCE(?4, status) END,
          deleted_at = CASE ?3 WHEN 'archive' THEN ?5 WHEN 'restore' THEN NULL ELSE deleted_at END,
          deleted_by = CASE ?3 WHEN 'archive' THEN ?6 WHEN 'restore' THEN NULL ELSE deleted_by END,
          delete_reason = CASE ?3 WHEN 'archive' THEN ?7 WHEN 'restore' THEN NULL ELSE delete_reason END,
          updated_at = ?5, auth_revoked_at = MAX(unixepoch(), auth_revoked_at + 1)
          WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids, role, operation, status, now, actorId, reason),
        assertWrites(targetIds.length),
        this.db.prepare(`SELECT ${userColumns} FROM users
          WHERE id IN (SELECT value FROM json_each(?))`).bind(ids),
      );
    }
    try {
      // Check affected rows *inside* the batch. A trigger can silently skip
      // one row (including part of a bulk write) without causing a SQL error.
      const results = await this.db.batch<AdminUser>(statements);
      const byId = new Map(results[results.length - 1].results.map(user => [user.id, user]));
      return { verdict: 'ok', users: operation === 'permanent' ? [] : targetIds.map(id => byId.get(id)!) };
    } catch (error) {
      const verdict = accountConflict(error);
      if (verdict) return { verdict };
      throw error;
    }
  }
}
