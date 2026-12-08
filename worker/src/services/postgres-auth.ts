import { compare, hash } from 'bcryptjs';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { HttpError, field, jsonObject } from '../http.ts';
import { findAccountByEmail, findAccountByGoogleSub, findAccountById, findAccountByIdentifier, createGoogleAccount, createLocalAccount, publicAccount, updateGoogleProfile, updatePassword, type PostgresAccount } from '../repositories/postgres-auth.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';

const dummyHash = '$2a$10$7EqJtq98hPqEX7fNZaFWoO5uR7W2Z6ZKzS5gYVYQ4n8KjV8jQbM1e';
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

export interface PostgresAuthEnv {
  JWT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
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
  active(account, Math.floor(Date.now() / 1000));
  return { token: await issuePostgresToken(account, env), user: publicAccount(account) };
}

export async function changePasswordPostgres(db: PostgresDatabase, env: PostgresAuthEnv, identity: PostgresIdentity, body: Record<string, unknown>) {
  const oldPassword = field(body.old_password, 200, true);
  const newPassword = field(body.new_password, 200, true);
  if (newPassword.length < 6 || !identity.account.password_hash || !(await compare(oldPassword, identity.account.password_hash))) throw new HttpError(400, 'INVALID_PASSWORD', 'Mật khẩu hiện tại không đúng.');
  await updatePassword(db, identity.account.id, await hash(newPassword, 10));
}

export async function authRequestBody(request: Request) { return jsonObject(request); }
