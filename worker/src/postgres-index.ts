import { handlePostgresAuth } from './controllers/postgres-auth.ts';
import { handlePostgresCatalog } from './controllers/postgres-catalog.ts';
import { handlePostgresUsers } from './controllers/postgres-users.ts';
import { handlePostgresItems } from './controllers/postgres-items.ts';
import { handlePostgresChats } from './controllers/postgres-chats.ts';
import { handlePostgresUploads } from './controllers/postgres-uploads.ts';
import { handlePostgresNotifications } from './controllers/postgres-notifications.ts';
import { handlePostgresClaims } from './controllers/postgres-claims.ts';
import { handlePostgresAdmin } from './controllers/postgres-admin.ts';
import { handlePostgresReports } from './controllers/postgres-reports.ts';
import { handlePostgresMatching } from './controllers/postgres-matching.ts';
import { handlePostgresSavedItems } from './controllers/postgres-saved-items.ts';
import { handlePostgresTickets } from './controllers/postgres-tickets.ts';
import { handlePostgresInsights } from './controllers/postgres-insights.ts';
import { handlePostgresChatbot } from './controllers/postgres-chatbot.ts';
import { withPostgres, type HyperdriveBinding } from './repositories/postgres.ts';

interface Env {
  HYPERDRIVE?: HyperdriveBinding;
  ALLOWED_ORIGINS?: string;
  UNIFIND_RELEASE_ENV?: string;
  UNIFIND_RELEASE_SHA?: string;
  JWT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  RESEND_API_KEY?: string;
  PASSWORD_RESET_FROM_EMAIL?: string;
  PASSWORD_RESET_OTP_TTL_MINUTES?: string;
  UNIFIND_BUSINESS_READY?: string;
}

const allowedMethods = 'GET, HEAD, POST, PUT, PATCH, DELETE';
const allowedHeaders = 'authorization, content-type, idempotency-key';

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
}

function secure(responseValue: Response, corsOrigin?: string) {
  const headers = new Headers(responseValue.headers);
  if (!headers.has('cache-control')) headers.set('cache-control', 'private, no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-frame-options', 'DENY');
  headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  headers.set('x-robots-tag', 'noindex, nofollow');
  headers.append('vary', 'Origin');
  if (corsOrigin) {
    headers.set('access-control-allow-origin', corsOrigin);
    headers.set('access-control-expose-headers', 'Retry-After');
  }
  return new Response(responseValue.body, { status: responseValue.status, headers });
}

function businessReady(env: Env) {
  return env.UNIFIND_BUSINESS_READY?.trim().toLowerCase() === 'true';
}

async function databaseHealth(env: Env) {
  if (!env.HYPERDRIVE?.connectionString) return false;
  try {
    await withPostgres(env.HYPERDRIVE, db => db.query('SELECT 1 AS ok'));
    return true;
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env) {
    try {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    const allowedOrigins = new Set(env.ALLOWED_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean));
    const corsOrigin = origin && (origin === url.origin || allowedOrigins.has(origin)) ? origin : undefined;
    const finish = (value: Response) => secure(value, corsOrigin);
    if (origin && !corsOrigin) return finish(response({ success: false, error: 'ORIGIN_NOT_ALLOWED', message: 'Nguồn yêu cầu không được phép.' }, 403));
    if (request.method === 'OPTIONS') {
      const requestedMethod = request.headers.get('access-control-request-method');
      const requestedHeaders = request.headers.get('access-control-request-headers')?.toLowerCase().split(',').map(value => value.trim()) ?? [];
      if (!corsOrigin || !requestedMethod || !allowedMethods.split(', ').includes(requestedMethod) || !requestedHeaders.every(header => allowedHeaders.split(', ').includes(header))) {
        return finish(response({ success: false, error: 'PREFLIGHT_DENIED', message: 'Yêu cầu CORS không hợp lệ.' }, 403));
      }
      return finish(new Response(null, { status: 204, headers: {
        'access-control-allow-methods': allowedMethods,
        'access-control-allow-headers': allowedHeaders,
        'access-control-max-age': '600',
        vary: 'Access-Control-Request-Method, Access-Control-Request-Headers',
      } }));
    }
    if (request.method === 'GET' && url.pathname === '/health/live') {
      return finish(response({ status: 'ok', liveness: true, database: false, business_ready: businessReady(env), ready: false }));
    }
    if (request.method === 'GET' && url.pathname === '/health/db') {
      const database = await databaseHealth(env);
      return finish(response({ status: database ? 'ok' : 'degraded', service: 'unifind-api', db: database ? 'ok' : 'unavailable', liveness: true, database, business_ready: businessReady(env), ready: database && businessReady(env), release_sha: env.UNIFIND_RELEASE_SHA ?? null }, database ? 200 : 503));
    }
    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
      const database = await databaseHealth(env);
      const ready = database && businessReady(env);
      return finish(response({ status: ready ? 'ok' : 'degraded', service: 'unifind-api', db: database ? 'ok' : 'unavailable', liveness: true, database, business_ready: businessReady(env), ready, storage: 'hyperdrive', release_sha: env.UNIFIND_RELEASE_SHA ?? null }, ready ? 200 : 503));
    }
    if (url.pathname === '/api/v1/statistics' || url.pathname === '/api/v1/statistics/heartbeat') {
      return finish((await withPostgres(env.HYPERDRIVE, db => handlePostgresInsights(request, url.pathname, db))) ?? response({ error: 'NOT_FOUND' }, 404));
    }
    if (!businessReady(env)) return finish(response({ error: 'BUSINESS_NOT_READY', message: 'Business backend chưa được mở.' }, 503));
    if (url.pathname === '/api/v1/chatbot/status' || url.pathname === '/api/v1/chatbot/message') {
      return finish((await withPostgres(env.HYPERDRIVE, db => handlePostgresChatbot(request, url.pathname, env, db))) ?? response({ error: 'NOT_FOUND' }, 404));
    }
    if (url.pathname.startsWith('/api/v1/auth/') || url.pathname.startsWith('/api/v1/categories') || url.pathname.startsWith('/api/v1/locations') || url.pathname === '/api/v1/users' || url.pathname.startsWith('/api/v1/users/') || url.pathname === '/api/v1/users/profile' || url.pathname === '/api/v1/items' || url.pathname.startsWith('/api/v1/items/') || url.pathname === '/api/v1/chats' || url.pathname.startsWith('/api/v1/chats/') || url.pathname === '/api/v1/uploads' || url.pathname.startsWith('/api/v1/uploads/') || url.pathname === '/api/v1/notifications' || url.pathname === '/api/v1/notifications/read-all' || url.pathname.startsWith('/api/v1/notifications/') || url.pathname === '/api/v1/claims' || url.pathname.startsWith('/api/v1/claims/') || url.pathname.startsWith('/api/v1/admin/') || url.pathname === '/api/v1/reports' || url.pathname.startsWith('/api/v1/admin/reports') || url.pathname === '/api/v1/matches/user' || url.pathname.startsWith('/api/v1/matches/item/') || url.pathname === '/api/v1/saved-items' || url.pathname.startsWith('/api/v1/saved-items/') || url.pathname === '/api/v1/tickets' || url.pathname.startsWith('/api/v1/tickets/')) {
      return finish((await withPostgres(env.HYPERDRIVE, async db =>
        await handlePostgresAuth(request, url.pathname, db, env)
          ?? await handlePostgresCatalog(request, url.pathname, db, env)
          ?? await handlePostgresUsers(request, url.pathname, db, env)
          ?? await handlePostgresItems(request, url.pathname, db, env)
          ?? await handlePostgresChats(request, url.pathname, db, env)
          ?? await handlePostgresUploads(request, url.pathname, db, env)
          ?? await handlePostgresNotifications(request, url.pathname, db, env)
          ?? await handlePostgresClaims(request, url.pathname, db, env)
          ?? await handlePostgresReports(request, url.pathname, db, env)
          ?? await handlePostgresAdmin(request, url.pathname, db, env)
          ?? await handlePostgresMatching(request, url.pathname, db, env)
          ?? await handlePostgresSavedItems(request, url.pathname, db, env)
          ?? await handlePostgresTickets(request, url.pathname, db, env)))
        ?? response({ error: 'NOT_FOUND' }, 404));
    }
    if (request.method !== 'GET') return finish(response({ error: 'METHOD_NOT_ALLOWED' }, 405));
    return finish(response({ error: 'POSTGRES_API_NOT_READY' }, 503));
    } catch (error) {
      // Keep the public error contract stable for all domains without exposing SQL or secrets.
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : 'UNKNOWN';
      const requestId = crypto.randomUUID();
      console.error(JSON.stringify({ event: 'postgres_request_failure', method: request.method, sqlstate: code, request_id: requestId }));
      return secure(response({ success: false, error: 'BACKEND_UNAVAILABLE', message: 'Máy chủ đang gặp lỗi. Vui lòng thử lại hoặc liên hệ hỗ trợ.', request_id: requestId }, 503), request.headers.get('origin') ?? undefined);
    }
  },
};
