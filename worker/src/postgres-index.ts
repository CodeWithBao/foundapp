import { withPostgres, type HyperdriveBinding } from './repositories/postgres.ts';

interface Env {
  HYPERDRIVE?: HyperdriveBinding;
  ALLOWED_ORIGINS?: string;
  UNIFIND_RELEASE_ENV?: string;
  UNIFIND_RELEASE_SHA?: string;
}

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return response({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (url.pathname === '/health' || url.pathname === '/api/health') {
      if (!env.HYPERDRIVE?.connectionString) return response({ status: 'degraded', storage: 'hyperdrive', ready: false }, 503);
      try {
        await withPostgres(env.HYPERDRIVE, db => db.query('SELECT 1 AS ok'));
        return response({ status: 'ok', storage: 'hyperdrive', ready: true, release_sha: env.UNIFIND_RELEASE_SHA ?? null });
      } catch {
        return response({ status: 'degraded', storage: 'hyperdrive', ready: false }, 503);
      }
    }
    return response({ error: 'POSTGRES_API_NOT_READY' }, 503);
  },
};
