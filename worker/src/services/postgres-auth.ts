import { compare, hash } from 'bcryptjs';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { HttpError, field, jsonObject } from '../http.ts';
import { findAccountByEmail, findAccountByGoogleSub, findAccountById, findAccountByIdentifier, createGoogleAccount, createLocalAccount, publicAccount, updateGoogleProfile, updatePassword, createPasswordResetOtp, findLatestPasswordResetOtp, countRecentPasswordResetRequests, incrementPasswordResetOtpAttempt, consumePasswordResetOtp, type PostgresAccount } from '../repositories/postgres-auth.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { sendPasswordResetOtp, PasswordResetDeliveryError } from './password-reset-email.ts';

const dummyHash = '$2a$10$7EqJtq98hPqEX7fNZaFWoO5uR7W2Z6ZKzS5gYVYQ4n8KjV8jQbM1e';
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

export interface PostgresAuthEnv {
  JWT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  RESEND_API_KEY?: string;
  PASSWORD_RESET_FROM_EMAIL?: string;
  PASSWORD_RESET_OTP_TTL_MINUTES?: string;
}

export interface PostgresIdentity {
  account: PostgresAccount;
  issuedAt: number;
}

function invalidCredentials() { return new HttpError(401, 'INVALID_CREDENTIALS', 'Email/MSSV hoặc mật khẩu không hợp lệ.'); }
function active(account: PostgresAccount | null, issuedAt = 0) {
  if (!account || account.deleted_at !== null || account.status !== 'ACTIVE' || account.auth_revoked_at >= issuedAt) throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ hoặc tài khoản không còn hoạt động.');
  return account;
}
function requireSecret(env: PostgresAuthEnv) {
  if (!env.JWT_SECRET) throw new HttpError(503, 'AUTH_NOT_CONFIGURED', 'Xác thực chưa được cấu hình.');
  return new TextEncoder().encode(env.JWT_SECRET);
}
export async function issuePostgresToken(account: PostgresAccount, env: PostgresAuthEnv) {
  const issuedAt = Math.floor(Date.now() / 1000);
  return new SignJWT({ user_id: account.id, email: account.email, role: account.role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(issuedAt).setExpirationTime(issuedAt + 7 * 24 * 60 * 60)
    .sign(requireSecret(env));
}

export async function verifyPostgresToken(db: PostgresDatabase, raw: string, env: PostgresAuthEnv): Promise<PostgresIdentity> {
  try {
    const { payload } = await jwtVerify(raw, requireSecret(env), { algorithms: ['HS256'] });
    const id = typeof payload.user_id === 'number' ? payload.user_id : Number(payload.user_id);
    const issuedAt = typeof payload.iat === 'number' ? payload.iat : 0;
    if (!Number.isSafeInteger(id) || id <= 0 || !issuedAt) throw new Error('claims');
    const account = active(await findAccountById(db, id), issuedAt);
    if (payload.email !== account.email || payload.role !== account.role) throw new Error('binding');
    return { account, issuedAt };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ.');
  }
}

export async function loginPostgres(db: PostgresDatabase, env: PostgresAuthEnv, identifier: string, password: string, requiredRole?: 'ADMIN') {
  const account = await findAccountByIdentifier(db, identifier);
  const valid = await compare(password, account?.password_hash ?? dummyHash);
  if (!account || !valid || account.status !== 'ACTIVE' || account.deleted_at !== null) throw invalidCredentials();
  if (requiredRole && account.role !== requiredRole) throw invalidCredentials();
  return { token: await issuePostgresToken(account, env), user: publicAccount(account) };
}

export async function registerPostgres(db: PostgresDatabase, env: PostgresAuthEnv, body: Record<string, unknown>) {
  const name = field(body.name, 100, true);
  const email = field(body.email, 100, true).toLowerCase();
  const password = field(body.password, 200, true);
  const phone = field(body.phone, 20);
  const studentId = field(body.student_id, 50);
  if (password.length < 6 || !/^\S+@\S+\.\S+$/.test(email) || !email.endsWith('@dntu.edu.vn')) throw new HttpError(400, 'INVALID_REQUEST', 'Thông tin đăng ký không hợp lệ.');
  if (await findAccountByEmail(db, email)) throw new HttpError(409, 'ACCOUNT_ALREADY_EXISTS', 'Email đã được đăng ký.');
  try {
    const account = await createLocalAccount(db, { name, email, passwordHash: await hash(password, 10), phone, studentId });
    return { token: await issuePostgresToken(account, env), user: publicAccount(account) };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
      throw new HttpError(409, 'ACCOUNT_ALREADY_EXISTS', 'Email đã được đăng ký.');
    }
    throw error;
  }
}

export async function googlePostgres(db: PostgresDatabase, env: PostgresAuthEnv, credential: string) {
  if (!env.GOOGLE_CLIENT_ID) throw new HttpError(503, 'GOOGLE_NOT_CONFIGURED', 'Đăng nhập Google chưa được cấu hình.');
  let payload: JWTPayload & { email?: string; email_verified?: boolean; name?: string; picture?: string; sub?: string };
  try {
    const result = await jwtVerify(credential, googleKeys, { issuer: ['https://accounts.google.com', 'accounts.google.com'], audience: env.GOOGLE_CLIENT_ID, algorithms: ['RS256'] });
    payload = result.payload as typeof payload;
  } catch { throw new HttpError(401, 'INVALID_GOOGLE_TOKEN', 'Token Google không hợp lệ hoặc đã hết hạn.'); }
  if (!payload.sub || !payload.email || payload.email_verified !== true) throw new HttpError(401, 'INVALID_GOOGLE_TOKEN', 'Email Google chưa được xác minh.');
  let account = await findAccountByGoogleSub(db, payload.sub);
  if (account?.role === 'ADMIN') throw new HttpError(403, 'ADMIN_PASSWORD_REQUIRED', 'Tài khoản quản trị phải đăng nhập bằng email và mật khẩu.');
  if (account) {
    account = (await updateGoogleProfile(db, account.id, payload.name ?? '', payload.picture ?? '')) ?? account;
  } else {
    const byEmail = await findAccountByEmail(db, payload.email.toLowerCase());
    if (byEmail) {
      if (byEmail.role === 'ADMIN') throw new HttpError(403, 'ADMIN_PASSWORD_REQUIRED', 'Tài khoản quản trị phải đăng nhập bằng email và mật khẩu.');
      throw new HttpError(409, 'ACCOUNT_ALREADY_EXISTS', 'Email đã được đăng ký bằng mật khẩu.');
    }
    account = await createGoogleAccount(db, { name: payload.name ?? payload.email, email: payload.email.toLowerCase(), googleSub: payload.sub, avatar: payload.picture ?? '' });
  }
  if (account.deleted_at !== null || account.status !== 'ACTIVE') throw invalidCredentials();
  return { token: await issuePostgresToken(account, env), user: publicAccount(account) };
}

export async function changePasswordPostgres(db: PostgresDatabase, env: PostgresAuthEnv, identity: PostgresIdentity, body: Record<string, unknown>) {
  const oldPassword = field(body.old_password, 200, true);
  const newPassword = field(body.new_password, 200, true);
  if (newPassword.length < 6 || !identity.account.password_hash || !(await compare(oldPassword, identity.account.password_hash))) throw new HttpError(400, 'INVALID_PASSWORD', 'Mật khẩu hiện tại không đúng.');
  await updatePassword(db, identity.account.id, await hash(newPassword, 10));
}

function resetEmail(email: unknown) {
  const value = field(email, 100, true).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(value)) throw new HttpError(400, 'INVALID_REQUEST', 'Email không hợp lệ.');
  return value;
}

function resetPassword(password: unknown) {
  const value = field(password, 200, true);
  if (value.length < 12 || !/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/\d/.test(value) || !/[^A-Za-z0-9]/.test(value)) {
    throw new HttpError(400, 'WEAK_PASSWORD', 'Mật khẩu mới phải có ít nhất 12 ký tự, gồm chữ hoa, chữ thường, số và ký tự đặc biệt.');
  }
  return value;
}

function otpCode() {
  const bytes = new Uint32Array(1);
  do { crypto.getRandomValues(bytes); } while (bytes[0] >= 4294000000);
  return String(bytes[0] % 1000000).padStart(6, '0');
}

export async function requestGooglePasswordReset(db: PostgresDatabase, env: PostgresAuthEnv, emailInput: unknown) {
  if (!env.RESEND_API_KEY || !env.PASSWORD_RESET_FROM_EMAIL) throw new HttpError(503, 'PASSWORD_RESET_NOT_CONFIGURED', 'Chức năng đặt lại mật khẩu chưa được cấu hình.');
  const email = resetEmail(emailInput);
  const account = await findAccountByEmail(db, email);
  if (!account || account.deleted_at !== null || account.status !== 'ACTIVE' || account.auth_provider !== 'GOOGLE' || !account.google_sub || account.role === 'ADMIN') {
    return { accepted: true };
  }
  const otp = otpCode();
  const ttlMinutes = Math.min(30, Math.max(5, Number(env.PASSWORD_RESET_OTP_TTL_MINUTES ?? 10) || 10));
  const resetId = await db.transaction(async tx => {
    const locked = await tx.query("SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND status = 'ACTIVE' AND auth_provider = 'GOOGLE' AND google_sub IS NOT NULL AND role <> 'ADMIN' FOR UPDATE", [account.id]);
    if (!locked.rowCount) return null;
    const latest = await findLatestPasswordResetOtp(tx, account.id, false, true);
    if (latest && Date.now() - new Date(latest.created_at).getTime() < 60_000) return null;
    if (await countRecentPasswordResetRequests(tx, account.id) >= 5) return null;
    return createPasswordResetOtp(tx, account.id, await hash(otp, 10), new Date(Date.now() + ttlMinutes * 60_000));
  });
  if (resetId === null) return { accepted: true };
  try {
    await sendPasswordResetOtp(env, account.email, otp, ttlMinutes);
  } catch (error) {
    await consumePasswordResetOtp(db, resetId);
    // Keep the public response identical for eligible and unknown accounts.
    // Never log the recipient, provider body, credentials, or OTP.
    console.error(JSON.stringify({ event: 'password_reset_delivery_failure', request_id: crypto.randomUUID(), reason: error instanceof PasswordResetDeliveryError ? error.reason : 'unknown', provider_status: error instanceof PasswordResetDeliveryError ? error.providerStatus : null }));
  }
  return { accepted: true };
}

export async function verifyGooglePasswordReset(db: PostgresDatabase, emailInput: unknown, otpInput: unknown, newPasswordInput: unknown) {
  const email = resetEmail(emailInput);
  const otp = field(otpInput, 6, true);
  const newPassword = resetPassword(newPasswordInput);
  if (!/^\d{6}$/.test(otp)) throw new HttpError(400, 'INVALID_OTP', 'Mã OTP không hợp lệ hoặc đã hết hạn.');
  const account = await findAccountByEmail(db, email);
  if (!account || account.deleted_at !== null || account.status !== 'ACTIVE' || account.auth_provider !== 'GOOGLE' || !account.google_sub || account.role === 'ADMIN') throw new HttpError(400, 'INVALID_OTP', 'Mã OTP không hợp lệ hoặc đã hết hạn.');
  let resetSucceeded = false;
  await db.transaction(async tx => {
    // Lock in the same order as requests; recheck eligibility after the lock.
    const locked = await tx.query("SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND status = 'ACTIVE' AND auth_provider = 'GOOGLE' AND google_sub IS NOT NULL AND role <> 'ADMIN' FOR UPDATE", [account.id]);
    if (!locked.rowCount) return;
    const reset = await findLatestPasswordResetOtp(tx, account.id, true);
    const expired = !reset || new Date(reset.expires_at).getTime() <= Date.now() || reset.attempts >= 5;
    const valid = !expired && await compare(otp, reset.otp_hash);
    if (!valid) {
      if (reset && reset.attempts < 5) await incrementPasswordResetOtpAttempt(tx, reset.id);
      return;
    }
    const updated = await tx.query("UPDATE users SET password_hash = $1, updated_at = NOW(), auth_revoked_at = GREATEST(auth_revoked_at, FLOOR(EXTRACT(EPOCH FROM NOW()))::bigint) WHERE id = $2 AND deleted_at IS NULL AND status = 'ACTIVE' AND auth_provider = 'GOOGLE' AND role <> 'ADMIN'", [await hash(newPassword, 10), account.id]);
    if (updated.rowCount !== 1) return;
    await consumePasswordResetOtp(tx, reset.id);
    resetSucceeded = true;
  });
  if (!resetSucceeded) throw new HttpError(400, 'INVALID_OTP', 'Mã OTP không hợp lệ hoặc đã hết hạn.');
  return { reset: true };
}

export async function authRequestBody(request: Request) { return jsonObject(request); }
