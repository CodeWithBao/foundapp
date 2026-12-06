export async function listOperationalUsers(db: D1Database) {
  const { results } = await db.prepare(`SELECT id, name, COALESCE(student_id, '') AS student_id, role
    FROM users WHERE deleted_at IS NULL ORDER BY id`).all();
  return results;
}

export function probeDatabase(db: D1Database) {
  return db.prepare(`SELECT COUNT(*) AS tables FROM sqlite_schema WHERE type = 'table'
    AND name IN ('users', 'items', 'uploaded_images', 'media_chunks', 'claims', 'handover_records',
      'chat_messages', 'notifications', 'support_tickets', 'audit_logs', 'retired_identities')`).first<{ tables: number }>();
}

export async function updateActivity(db: D1Database, id: number, authTime: number, now: number) {
  const login = new Date(authTime * 1000).toISOString();
  const observed = new Date(now).toISOString();
  const activeBefore = new Date(now - 5 * 60_000).toISOString();
  await db.prepare(`UPDATE users SET
    tracking_started_at = COALESCE(tracking_started_at, ?),
    last_login_at = CASE WHEN last_login_at IS NULL OR julianday(last_login_at) < julianday(?) THEN ? ELSE last_login_at END,
    last_active_at = CASE WHEN last_active_at IS NULL OR julianday(last_active_at) < julianday(?) THEN ? ELSE last_active_at END
    WHERE id = ? AND status = 'ACTIVE' AND deleted_at IS NULL AND auth_revoked_at < ?
      AND (tracking_started_at IS NULL OR last_login_at IS NULL OR julianday(last_login_at) < julianday(?)
        OR last_active_at IS NULL OR julianday(last_active_at) <= julianday(?))`)
    .bind(observed, login, login, observed, observed, id, authTime, login, activeBefore).run();
}
