import { handlePostgresAuth } from './controllers/postgres-auth.ts';
import { handlePostgresCatalog } from './controllers/postgres-catalog.ts';
import { handlePostgresUsers } from './controllers/postgres-users.ts';
import { handlePostgresItems } from './controllers/postgres-items.ts';
import { handlePostgresChats } from './controllers/postgres-chats.ts';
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
}

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/v1/chatbot/status' || url.pathname === '/api/v1/chatbot/message') {
      return (await handlePostgresChatbot(request, url.pathname, env)) ?? response({ error: 'NOT_FOUND' }, 404);
    }
    if (url.pathname.startsWith('/api/v1/auth/') || url.pathname.startsWith('/api/v1/categories') || url.pathname.startsWith('/api/v1/locations') || url.pathname === '/api/v1/users' || url.pathname === '/api/v1/users/profile' || url.pathname === '/api/v1/items' || url.pathname.startsWith('/api/v1/items/') || url.pathname === '/api/v1/chats' || url.pathname.startsWith('/api/v1/chats/')) {
      return (await withPostgres(env.HYPERDRIVE, async db =>
        await handlePostgresAuth(request, url.pathname, db, env)
          ?? await handlePostgresCatalog(request, url.pathname, db, env)
          ?? await handlePostgresUsers(request, url.pathname, db, env)
          ?? await handlePostgresItems(request, url.pathname, db, env)
          ?? await handlePostgresChats(request, url.pathname, db, env)))
        ?? response({ error: 'NOT_FOUND' }, 404);
    }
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
