import { eligibleAvatar, MEDIA_PATH } from './media.ts';

const columns = `id, name, email, role, phone, student_id, avatar, avatar_url,
  auth_provider, status, created_at, updated_at, deleted_at, auth_revoked_at,
  last_login_at, last_active_at, tracking_started_at`;

export interface AccountRow {
  id: number;
  name: string;
  email: string;
  role: string;
  phone: string | null;
  student_id: string | null;
  avatar: string | null;
  avatar_url: string | null;
  auth_provider: string;
  status: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  auth_revoked_at: number;
  last_login_at: string | null;
  last_active_at: string | null;
  tracking_started_at: string | null;
}

export function byFirebaseUid(db: D1Database, uid: string) {
  return db.prepare(`SELECT ${columns} FROM users WHERE firebase_uid = ?`).bind(uid).first<AccountRow>();
}

export async function insertUser(db: D1Database, input: {
  uid: string; email: string; name: string; phone: string; studentId: string; provider: 'LOCAL' | 'GOOGLE';
}) {
  const now = new Date().toISOString();
  return db.prepare(`INSERT INTO users (firebase_uid, email, name, phone, student_id, role, status,
    auth_provider, created_at, updated_at, tracking_started_at, last_login_at, last_active_at)
    SELECT ?, ?, ?, ?, ?, 'USER', 'ACTIVE', ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM retired_identities WHERE email = ? OR firebase_uid = ?)
    ON CONFLICT DO NOTHING`)
    .bind(input.uid, input.email, input.name, input.phone, input.studentId, input.provider, now, now, now, now, now,
      input.email, input.uid).run();
}

export function updateProfile(db: D1Database, uid: string, authTime: number, changes: {
  name?: string; phone?: string; studentId?: string; avatarMediaId?: string;
}) {
  // Write both existing projection fields for compatibility. The ownership and
  // evidence guard is in the update, so a concurrent delete cannot leave a dangling URL.
  return db.prepare(`UPDATE users SET name = COALESCE(?2, name), phone = COALESCE(?3, phone),
    student_id = COALESCE(?4, student_id), updated_at = ?5,
    avatar = COALESCE('${MEDIA_PATH}/' || ?1, avatar), avatar_url = COALESCE('${MEDIA_PATH}/' || ?1, avatar_url)
    WHERE firebase_uid = ?6 AND deleted_at IS NULL AND status = 'ACTIVE' AND auth_revoked_at < ?7
    AND (?1 IS NULL OR ${eligibleAvatar('users.id', '?1')})
    RETURNING ${columns}`).bind(changes.avatarMediaId ?? null, changes.name ?? null, changes.phone ?? null,
    changes.studentId ?? null, new Date().toISOString(), uid, authTime).first<AccountRow>();
}
