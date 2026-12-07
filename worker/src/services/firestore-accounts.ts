import { field, HttpError } from '../http.ts';
import type { AccountRow } from '../repositories/accounts.ts';
import { normalizeAccountEmail, type FirestoreAccounts } from '../repositories/firestore-accounts.ts';
import type { Identity } from '../security/firebase.ts';
import { isDemoEmail } from '../security/demo-accounts.ts';
import { isRole } from '../security/permissions.ts';

function invalidSession() {
  return new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ hoặc tài khoản không còn hoạt động.');
}

function current(account: AccountRow, identity: Identity) {
  if (account.deleted_at !== null || account.status !== 'ACTIVE' || !isRole(account.role) ||
      normalizeAccountEmail(account.email) !== normalizeAccountEmail(identity.email) || identity.authenticatedAt <= account.auth_revoked_at) {
    throw invalidSession();
  }
  if (account.role === 'ADMIN' && identity.provider !== 'password') {
    throw new HttpError(403, 'ADMIN_PASSWORD_REQUIRED', 'Tài khoản quản trị phải đăng nhập bằng email và mật khẩu.');
  }
  return { ...account, role: account.role };
}

export async function requireFirestoreAccount(accounts: FirestoreAccounts, identity: Identity, transaction?: string) {
  const account = await accounts.byFirebaseUid(identity.uid, transaction);
  if (!account) throw new HttpError(404, 'PROFILE_NOT_REGISTERED', 'Tài khoản chưa có hồ sơ UniFind.');
  return current(account, identity);
}

export async function registerFirestoreAccount(accounts: FirestoreAccounts, identity: Identity, body: Record<string, unknown>) {
  if (isDemoEmail(identity.email)) {
    throw new HttpError(403, 'DEMO_ENROLLMENT_NOT_ALLOWED', 'Tài khoản thử nghiệm phải được chuẩn bị bởi quản trị viên.');
  }
  const result = await accounts.enroll(identity.uid, identity.email, () => {
    if (!identity.emailVerified) {
      throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'Vui lòng xác minh email trước khi tạo hồ sơ UniFind.');
    }
    return {
      name: field(body.name ?? body.full_name, 100, true),
      phone: field(body.phone, 20),
      studentId: field(body.student_id, 50),
      provider: identity.provider === 'google.com' ? 'GOOGLE' : 'LOCAL',
    };
  });
  if (!result) throw new HttpError(409, 'ACCOUNT_CONFLICT', 'Không thể liên kết hồ sơ này. Vui lòng liên hệ hỗ trợ.');
  return { account: current(result.account, identity), created: result.created };
}

export async function changeFirestoreProfile(accounts: FirestoreAccounts, identity: Identity, body: Record<string, unknown>) {
  const account = await accounts.updateProfile(identity.uid, existing => {
    current(existing, identity);
    if ('avatar' in body || 'avatar_url' in body) {
      throw new HttpError(422, 'AVATAR_UPLOAD_REQUIRED', 'Ảnh đại diện phải được tải qua API quản lý ảnh.');
    }
    const avatarMediaId = body.avatar_media_id;
    if (avatarMediaId !== undefined && (typeof avatarMediaId !== 'string' || !/^[a-f0-9]{32}$/.test(avatarMediaId))) {
      throw new HttpError(422, 'INVALID_AVATAR_MEDIA', 'Hãy tải lên ảnh đại diện mới bằng tài khoản hiện tại.');
    }
    return {
      avatarMediaId,
      name: body.name === undefined ? undefined : field(body.name, 100, true),
      phone: body.phone === undefined ? undefined : field(body.phone, 20),
      studentId: body.student_id === undefined ? undefined : field(body.student_id, 50),
    };
  });
  if (!account) throw invalidSession();
  return current(account, identity);
}

export async function limitFirestoreAccountRequest(accounts: FirestoreAccounts, uid: string, action: 'register' | 'update') {
  if (!await accounts.takeRateLimit(uid, action, action === 'register' ? 5 : 20, 3600)) {
    throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh. Vui lòng thử lại sau.');
  }
}
