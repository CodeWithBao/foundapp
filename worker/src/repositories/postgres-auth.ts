import { PostgresDatabase } from './postgres.ts';

export interface PostgresAccount {
  id: number;
  name: string;
  email: string;
  password_hash: string | null;
  role: 'USER' | 'STAFF' | 'ADMIN';
  phone: string | null;
  student_id: string | null;
  avatar: string | null;
  avatar_url: string | null;
  google_sub: string | null;
  auth_provider: string;
  status: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  auth_revoked_at: number;
}

const columns = `id, name, email, password_hash, role, phone, student_id, avatar, avatar_url,
  google_sub, auth_provider, status, created_at, updated_at, deleted_at, auth_revoked_at`;

export function publicAccount(account: PostgresAccount) {
  const { password_hash: _passwordHash, google_sub: _googleSub, auth_revoked_at: _revokedAt, ...safe } = account;
  return safe;
}

export async function findAccountByIdentifier(db: PostgresDatabase, identifier: string) {
  const result = await db.query<PostgresAccount>(
    `SELECT ${columns} FROM users
     WHERE deleted_at IS NULL AND (LOWER(email) = LOWER($1) OR LOWER(student_id) = LOWER($1))
     LIMIT 1`, [identifier],
  );
  return result.rows[0] ?? null;
}

export async function findAccountById(db: PostgresDatabase, id: number) {
  const result = await db.query<PostgresAccount>(`SELECT ${columns} FROM users WHERE id = $1 LIMIT 1`, [id]);
  return result.rows[0] ?? null;
}

export async function findAccountByEmail(db: PostgresDatabase, email: string) {
  const result = await db.query<PostgresAccount>(`SELECT ${columns} FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`, [email]);
  return result.rows[0] ?? null;
}

export async function findAccountByGoogleSub(db: PostgresDatabase, sub: string) {
  const result = await db.query<PostgresAccount>(`SELECT ${columns} FROM users WHERE google_sub = $1 LIMIT 1`, [sub]);
  return result.rows[0] ?? null;
}

export async function createLocalAccount(db: PostgresDatabase, input: {
  name: string; email: string; passwordHash: string; phone: string; studentId: string;
}) {
  const result = await db.query<PostgresAccount>(
    `INSERT INTO users (name, email, password_hash, role, phone, student_id, auth_provider, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'USER', $4, $5, 'LOCAL', 'ACTIVE', NOW(), NOW())
     RETURNING ${columns}`,
    [input.name, input.email, input.passwordHash, input.phone, input.studentId],
  );
  return result.rows[0];
}

export async function createGoogleAccount(db: PostgresDatabase, input: {
  name: string; email: string; googleSub: string; avatar: string;
}) {
  const result = await db.query<PostgresAccount>(
    `INSERT INTO users (name, email, google_sub, auth_provider, avatar, avatar_url, role, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'GOOGLE', $4, $4, 'USER', 'ACTIVE', NOW(), NOW())
     RETURNING ${columns}`,
    [input.name, input.email, input.googleSub, input.avatar],
  );
  return result.rows[0];
}

export async function updatePassword(db: PostgresDatabase, id: number, passwordHash: string) {
  await db.query('UPDATE users SET password_hash = $1, auth_provider = CASE WHEN google_sub IS NOT NULL AND auth_provider = \'GOOGLE\' THEN \'GOOGLE\' ELSE \'LOCAL\' END, updated_at = NOW(), auth_revoked_at = GREATEST(auth_revoked_at, EXTRACT(EPOCH FROM NOW())::bigint) WHERE id = $2', [passwordHash, id]);
}

export async function createPasswordResetOtp(db: PostgresDatabase, userId: number, otpHash: string, expiresAt: Date) {
  await db.query('UPDATE password_reset_otps SET consumed_at = NOW() WHERE user_id = $1 AND consumed_at IS NULL', [userId]);
  const result = await db.query<{ id: number }>('INSERT INTO password_reset_otps (user_id, otp_hash, expires_at, created_at) VALUES ($1, $2, $3, NOW()) RETURNING id', [userId, otpHash, expiresAt]);
  return result.rows[0].id;
}

export async function findLatestPasswordResetOtp(db: PostgresDatabase, userId: number, lock = false, includeConsumed = false) {
  const result = await db.query<{ id: number; otp_hash: string; expires_at: string; attempts: number; created_at: string }>(
    `SELECT id, otp_hash, expires_at, attempts, created_at FROM password_reset_otps WHERE user_id = $1${includeConsumed ? '' : ' AND consumed_at IS NULL'} ORDER BY created_at DESC, id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [userId],
  );
  return result.rows[0] ?? null;
}

export async function countRecentPasswordResetRequests(db: PostgresDatabase, userId: number) {
  const result = await db.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM password_reset_otps WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '1 hour'", [userId]);
  return result.rows[0]?.count ?? 0;
}

export async function incrementPasswordResetOtpAttempt(db: PostgresDatabase, id: number) {
  await db.query('UPDATE password_reset_otps SET attempts = attempts + 1 WHERE id = $1 AND consumed_at IS NULL', [id]);
}

export async function consumePasswordResetOtp(db: PostgresDatabase, id: number) {
  await db.query('UPDATE password_reset_otps SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL', [id]);
}

export async function updateProfile(db: PostgresDatabase, id: number, changes: { name?: string; phone?: string; studentId?: string; avatar?: string }) {
  const result = await db.query<PostgresAccount>(
    `UPDATE users SET name = COALESCE($1, name), phone = COALESCE($2, phone), student_id = COALESCE($3, student_id), avatar = COALESCE($4, avatar), avatar_url = COALESCE($4, avatar_url), updated_at = NOW()
     WHERE id = $5 AND deleted_at IS NULL AND status = 'ACTIVE' RETURNING ${columns}`,
    [changes.name ?? null, changes.phone ?? null, changes.studentId ?? null, changes.avatar ?? null, id],
  );
  return result.rows[0] ?? null;
}

export async function updateGoogleProfile(db: PostgresDatabase, id: number, name: string, avatar: string) {
  const result = await db.query<PostgresAccount>(
    `UPDATE users SET name = CASE WHEN $1 <> '' THEN $1 ELSE name END,
      avatar = CASE WHEN $2 <> '' AND COALESCE(avatar, '') = '' THEN $2 ELSE avatar END,
      avatar_url = CASE WHEN $2 <> '' AND COALESCE(avatar_url, '') = '' THEN $2 ELSE avatar_url END,
      updated_at = NOW() WHERE id = $3 RETURNING ${columns}`,
    [name, avatar, id],
  );
  return result.rows[0] ?? null;
}
