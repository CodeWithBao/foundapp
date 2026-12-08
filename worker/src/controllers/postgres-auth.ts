import { HttpError, failure, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { publicAccount } from '../repositories/postgres-auth.ts';
import { authRequestBody, changePasswordPostgres, googlePostgres, issuePostgresToken, loginPostgres, registerPostgres, requestGooglePasswordReset, verifyGooglePasswordReset, verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

function bearer(request: Request) {
  const value = request.headers.get('authorization') ?? '';
  if (!value.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return value.slice(7).trim();
}

export async function handlePostgresAuth(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (!path.startsWith('/api/v1/auth/')) return undefined;
  try {
    if (request.method === 'POST' && (path === '/api/v1/auth/login' || path === '/api/v1/auth/admin/login')) {
      const body = await authRequestBody(request);
      return success(await loginPostgres(db, env, String(body.email ?? '').trim(), String(body.password ?? ''), path === '/api/v1/auth/admin/login' ? 'ADMIN' : undefined));
    }
    if (request.method === 'POST' && path === '/api/v1/auth/register') return success(await registerPostgres(db, env, await authRequestBody(request)), 201);
    if (request.method === 'POST' && path === '/api/v1/auth/google') {
      const body = await authRequestBody(request);
      return success(await googlePostgres(db, env, String(body.credential ?? body.id_token ?? '')));
    }
    if (request.method === 'POST' && path === '/api/v1/auth/password-reset/request') {
      const body = await authRequestBody(request);
      return success(await requestGooglePasswordReset(db, env, body.email));
    }
    if (request.method === 'POST' && path === '/api/v1/auth/password-reset/verify') {
      const body = await authRequestBody(request);
      return success(await verifyGooglePasswordReset(db, body.email, body.otp, body.new_password));
    }
    if (request.method === 'POST' && path === '/api/v1/auth/refresh') {
      const identity = await verifyPostgresToken(db, bearer(request), env);
      return success({ token: await issuePostgresToken(identity.account, env), user: publicAccount(identity.account) });
    }
    if (request.method === 'POST' && path === '/api/v1/auth/logout') return success(null);
    if (request.method === 'GET' && path === '/api/v1/auth/me') {
      const identity = await verifyPostgresToken(db, bearer(request), env);
      return success(publicAccount(identity.account));
    }
    if (request.method === 'POST' && path === '/api/v1/auth/change-password') {
      const identity = await verifyPostgresToken(db, bearer(request), env);
      await changePasswordPostgres(db, env, identity, await jsonObject(request));
      return success(null);
    }
    return undefined;
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    // Never log SQL, credentials, JWTs, database error messages or user records.
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : 'UNKNOWN';
    const requestId = crypto.randomUUID();
    console.error(JSON.stringify({ event: 'postgres_auth_failure', route: path, sqlstate: code, request_id: requestId }));
    const schemaMismatch = ['42703', '42P01', '42501'].includes(code);
    return Response.json({ success: false, error: schemaMismatch ? 'AUTH_DATABASE_CONFIGURATION' : 'AUTH_BACKEND_ERROR', message: 'Máy chủ xác thực đang gặp lỗi. Vui lòng thử lại hoặc liên hệ hỗ trợ.', request_id: requestId }, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
