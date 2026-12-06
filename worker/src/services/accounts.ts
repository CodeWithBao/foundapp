import { field, HttpError } from '../http.ts';
import { type AccountRow, byFirebaseUid, insertUser, updateProfile } from '../repositories/accounts.ts';
import type { Identity } from '../security/firebase.ts';
import { isRole } from '../security/permissions.ts';

function current(account: AccountRow, identity: Identity) {
  if (account.deleted_at !== null || account.status !== 'ACTIVE' || !isRole(account.role) ||
      account.email.trim().toLowerCase() !== identity.email || identity.authenticatedAt <= account.auth_revoked_at) {
    throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ hoặc tài khoản không còn hoạt động.');
  }
  return { ...account, role: account.role };
}

export async function requireAccount(db: D1Database, identity: Identity) {
  const account = await byFirebaseUid(db, identity.uid);
  if (!account) throw new HttpError(404, 'PROFILE_NOT_REGISTERED', 'Tài khoản chưa có hồ sơ UniFind.');
  return current(account, identity);
}

export async function register(db: D1Database, identity: Identity, body: Record<string, unknown>) {
  const existing = await byFirebaseUid(db, identity.uid);
  if (existing) return { account: current(existing, identity), created: false };
  if (!identity.emailVerified) {
    throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'Vui lòng xác minh email trước khi tạo hồ sơ UniFind.');
  }
  const name = field(body.name ?? body.full_name, 100, true);
  const phone = field(body.phone, 20);
  const studentId = field(body.student_id, 50);
  const write = await insertUser(db, { uid: identity.uid, email: identity.email, name, phone, studentId,
    provider: identity.provider === 'google.com' ? 'GOOGLE' : 'LOCAL' });
  const account = await byFirebaseUid(db, identity.uid);
  if (!account) throw new HttpError(409, 'ACCOUNT_CONFLICT', 'Không thể liên kết hồ sơ này. Vui lòng liên hệ hỗ trợ.');
  return { account: current(account, identity), created: write.meta.changes === 1 };
}

export async function changeProfile(db: D1Database, identity: Identity, body: Record<string, unknown>) {
  await requireAccount(db, identity);
  // Avatar changes have a separate media policy and must not be saved as raw data URLs.
  if ('avatar' in body || 'avatar_url' in body) {
    throw new HttpError(422, 'AVATAR_UPLOAD_REQUIRED', 'Ảnh đại diện phải được tải qua API quản lý ảnh.');
  }
  const avatarMediaId = body.avatar_media_id;
  const invalidAvatar = () => new HttpError(422, 'INVALID_AVATAR_MEDIA', 'Hãy tải lên ảnh đại diện mới bằng tài khoản hiện tại.');
  if (avatarMediaId !== undefined && (typeof avatarMediaId !== 'string' || !/^[a-f0-9]{32}$/.test(avatarMediaId))) {
    throw invalidAvatar();
  }
  const account = await updateProfile(db, identity.uid, identity.authenticatedAt, {
    avatarMediaId,
    name: body.name === undefined ? undefined : field(body.name, 100, true),
    phone: body.phone === undefined ? undefined : field(body.phone, 20),
    studentId: body.student_id === undefined ? undefined : field(body.student_id, 50),
  });
  if (!account) {
    if (avatarMediaId !== undefined) {
      await requireAccount(db, identity); // Don't report an eligibility error for a revoked session.
      throw invalidAvatar();
    }
    throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không còn hiệu lực.');
  }
  return current(account, identity);
}

export function accountDto(account: AccountRow) {
  return { id: account.id, name: account.name, email: account.email, role: account.role, status: account.status,
    phone: account.phone ?? '', student_id: account.student_id ?? '', avatar: account.avatar ?? '', avatar_url: account.avatar_url ?? '',
    auth_provider: account.auth_provider, created_at: account.created_at, updated_at: account.updated_at };
}
