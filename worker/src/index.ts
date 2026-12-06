import { handleAccountData } from './controllers/account-data.ts';
import { handleFirestoreAccountData } from './controllers/firestore-account-data.ts';
import { handleAccounts } from './controllers/accounts.ts';
import { handleCatalog } from './controllers/catalog.ts';
import { handleFirestoreCatalog } from './controllers/firestore-catalog.ts';
import { handleFirestoreAccounts } from './controllers/firestore-accounts.ts';
import { firestoreAccounts } from './repositories/firestore-accounts.ts';
import { handleChatbot } from './controllers/chatbot.ts';
import { handleFirestoreChatbot } from './controllers/firestore-chatbot.ts';
import { handleAdmin } from './controllers/admin.ts';
import { handleFirestoreAdmin } from './controllers/firestore-admin.ts';
import { handleFirestoreReports } from './controllers/firestore-reports.ts';
import { handleChats } from './controllers/chats.ts';
import { handleFirestoreChats } from './controllers/firestore-chats.ts';
import { handleClaims } from './controllers/claims.ts';
import { handleFirestoreClaims } from './controllers/firestore-claims.ts';
import { handleInsights } from './controllers/insights.ts';
import { handleItems } from './controllers/items.ts';
import { handleFirestoreItems } from './controllers/firestore-items.ts';
import { handleFirestoreMatches } from './controllers/firestore-matches.ts';
import { handleFirestoreItemWrite } from './controllers/firestore-item-write.ts';
import { handleItemWrite } from './controllers/item-write.ts';
import { handleMedia } from './controllers/media.ts';
import { handlePreviewMedia } from './controllers/preview-media.ts';
import { sweepAbandonedPreviewMedia } from './services/preview-media.ts';
import { previewMediaBytes } from './repositories/preview-media-bytes.ts';
import { previewMediaMetadata } from './repositories/preview-media-metadata.ts';
import { handleOperations } from './controllers/operations.ts';
import { handleReports } from './controllers/reports.ts';
import { handleTickets } from './controllers/tickets.ts';
import { handleFirestoreTickets } from './controllers/firestore-tickets.ts';
import { firestoreStatistics } from './controllers/firestore-statistics.ts';
import { failure, HttpError, success } from './http.ts';
import { firebaseVerifier, type VerifyIdentity } from './security/firebase.ts';
import { requireDemoEnvironment } from './security/demo-accounts.ts';
import { requireAccount } from './services/accounts.ts';
import { recordActivity } from './services/operations.ts';
import { firestoreRuntime, type FirestoreBindings } from './services/firestore-runtime.ts';
import { livenessPath, readinessPath, releaseLiveness, releaseReadiness, validReleaseTarget } from './services/release-health.ts';

interface Env extends FirestoreBindings {
  DB: D1Database;
  MEDIA_DB?: D1Database;
  UNIFIND_MEDIA_SWEEP_ENABLED?: string;
  UNIFIND_STORAGE_MODE?: 'd1' | 'firestore';
  UNIFIND_PREVIEW_DISABLED?: string;
  UNIFIND_RELEASE_ENV?: string;
  UNIFIND_RELEASE_SHA?: string;
  UNIFIND_SCHEMA_EPOCH?: string;
  UNIFIND_BUSINESS_READY?: string;
  ALLOWED_ORIGINS?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
}

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const requestHeaders = new Set(['authorization', 'content-type', 'idempotency-key']);
const readyPaths = new Set(['/health', '/api/health', '/ready', '/api/ready']);

function secure(response: Response, corsOrigin?: string) {
  const headers = new Headers(response.headers);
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
  return new Response(response.body, { status: response.status, headers });
}

export function createWorker(verifyIdentity: VerifyIdentity = firebaseVerifier()) {
  const getFirestore = firestoreRuntime();
  const readiness = releaseReadiness(getFirestore);
  const statistics = firestoreStatistics();
  const lastMediaSweep = new Map<number, number>();
  return {
    async fetch(request: Request, env: Env, context?: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const origin = request.headers.get('origin');
      const allowed = new Set(env.ALLOWED_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean));
      const corsOrigin = origin && (origin === url.origin || allowed.has(origin)) ? origin : undefined;
      let identity: ReturnType<VerifyIdentity> | undefined;
      let activityScheduled = false;
      const identify = () => identity ??= verifyIdentity(request, env.FIREBASE_PROJECT_ID)
        .then(verified => requireDemoEnvironment(verified, env));
      const authenticate = async () => {
        const verified = await identify();
        const account = await requireAccount(env.DB, verified);
        if (context && !activityScheduled) {
          activityScheduled = true;
          context.waitUntil(recordActivity(env.DB, account, verified.authenticatedAt)
            .catch(() => console.error('UniFind account activity update failed')));
        }
        return account;
      };
      const optionalActor = async () => request.headers.has('authorization') ? authenticate() : null;
      try {
        if (request.method === 'GET' && url.pathname === livenessPath) return secure(releaseLiveness(env), corsOrigin);
        if (request.method === 'GET' && url.pathname === readinessPath) return secure(await readiness(env), corsOrigin);
        if (env.UNIFIND_PREVIEW_DISABLED === 'true') {
          throw new HttpError(503, 'PREVIEW_NOT_READY', 'Backend thử nghiệm chưa sẵn sàng.');
        }
        if (env.UNIFIND_RELEASE_ENV !== undefined && (!validReleaseTarget(env) || env.UNIFIND_PREVIEW_DISABLED !== 'false' ||
          env.UNIFIND_BUSINESS_READY !== 'true')) {
          throw new HttpError(503, 'RELEASE_NOT_READY', 'Dịch vụ chưa sẵn sàng.');
        }
        if (origin && !corsOrigin) throw new HttpError(403, 'ORIGIN_NOT_ALLOWED', 'Nguồn yêu cầu không được phép.');
        if (request.method === 'OPTIONS') {
          const method = request.headers.get('access-control-request-method');
          const headers = request.headers.get('access-control-request-headers')?.toLowerCase().split(',').map(value => value.trim()) ?? [];
          if (!corsOrigin || !method || !methods.has(method) || !headers.every(header => requestHeaders.has(header))) {
            throw new HttpError(403, 'PREFLIGHT_DENIED', 'Yêu cầu CORS không hợp lệ.');
          }
          return secure(new Response(null, { status: 204, headers: {
            'access-control-allow-methods': [...methods].join(', '),
            'access-control-allow-headers': [...requestHeaders].join(', '),
            'access-control-max-age': '600',
            vary: 'Access-Control-Request-Method, Access-Control-Request-Headers',
          } }), corsOrigin);
        }
        if (!methods.has(request.method)) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
        if (env.UNIFIND_STORAGE_MODE === 'firestore') {
          const db = getFirestore(env);
          const accounts = firestoreAccounts(db);
          const path = url.pathname;
          if (path === '/api/v1/uploads' || path.startsWith('/api/v1/uploads/')) {
            if (!env.MEDIA_DB) throw new HttpError(503, 'MEDIA_STORAGE_NOT_READY', 'Kho ảnh thử nghiệm chưa sẵn sàng.');
            const bytes = previewMediaBytes(env.MEDIA_DB);
            const scheduleCleanup = context && env.UNIFIND_MEDIA_SWEEP_ENABLED === 'true' ? (ownerId: number) => {
              const now = Date.now();
              if (now - (lastMediaSweep.get(ownerId) ?? 0) < 3_600_000) return;
              lastMediaSweep.delete(ownerId);
              lastMediaSweep.set(ownerId, now);
              const oldest = lastMediaSweep.keys().next();
              if (lastMediaSweep.size > 256 && !oldest.done) lastMediaSweep.delete(oldest.value);
              context.waitUntil(sweepAbandonedPreviewMedia(db, bytes, ownerId).catch(() => console.warn('UniFind media cleanup deferred')));
            } : undefined;
            const media = await handlePreviewMedia(request, path, accounts, previewMediaMetadata(db), bytes, identify, scheduleCleanup);
            if (media) return secure(media, corsOrigin);
          }
          const result = await statistics(request, path, db, env.MEDIA_DB)
            ?? await handleFirestoreCatalog(request, path, db, identify)
            ?? await handleFirestoreAccounts(request, path, accounts, identify)
            ?? await handleFirestoreItemWrite(request, path, db, identify)
            ?? await handleFirestoreItems(request, path, db, identify)
            ?? await handleFirestoreMatches(request, path, db, identify)
            ?? await handleFirestoreClaims(request, path, db, identify)
            ?? await handleFirestoreAccountData(request, path, db, identify)
            ?? await handleFirestoreReports(request, path, db, identify)
            ?? await handleFirestoreAdmin(request, path, db, identify)
            ?? await handleFirestoreChats(request, path, db, identify)
            ?? await handleFirestoreTickets(request, path, db, identify)
            ?? await handleFirestoreChatbot(request, path, db, accounts, env, identify);
          if (result) return secure(result, corsOrigin);
          // Do not report readiness or fall back to a second datastore during a partial port.
          throw new HttpError(503, 'FIRESTORE_API_NOT_READY', 'Chức năng chưa sẵn sàng trên cơ sở dữ liệu mới.');
        }
        if (env.UNIFIND_STORAGE_MODE !== undefined && env.UNIFIND_STORAGE_MODE !== 'd1') {
          throw new HttpError(503, 'STORAGE_NOT_CONFIGURED', 'Cơ sở dữ liệu chưa sẵn sàng.');
        }
        if (readyPaths.has(url.pathname) && request.method === 'GET') {
          await env.DB.prepare('SELECT id FROM users LIMIT 1').first();
          return secure(success({ status: 'ok', storage: 'd1', api_stage: 'migration' }), corsOrigin);
        }
        const path = url.pathname;
        const result = await handleAccounts(request, path, env.DB, identify, authenticate)
          ?? await handleOperations(request, path, env.DB, authenticate)
          ?? await handleAdmin(request, path, env.DB, authenticate)
          ?? await handleCatalog(request, path, env.DB, authenticate)
          ?? await handleInsights(request, path, env.DB, authenticate)
          ?? await handleChats(request, path, env.DB, authenticate)
          ?? await handleAccountData(request, path, env.DB, authenticate)
          ?? await handleClaims(request, path, env.DB, authenticate)
          ?? await handleReports(request, path, env.DB, authenticate)
          ?? await handleItemWrite(request, path, env.DB, authenticate)
          ?? await handleItems(request, path, env.DB, authenticate, optionalActor)
          ?? await handleMedia(request, path, env.DB, authenticate, optionalActor)
          ?? await handleTickets(request, path, env.DB, authenticate)
          ?? await handleChatbot(request, path, env, optionalActor);
        if (result) return secure(result, corsOrigin);
        throw new HttpError(404, 'NOT_FOUND', 'Không tìm thấy đường dẫn API.');
      } catch (error) {
        const safe = error instanceof HttpError
          ? error : new HttpError(503, 'SERVICE_UNAVAILABLE', 'Dịch vụ tạm thời không khả dụng.');
        if (!(error instanceof HttpError)) console.error('UniFind Worker request failed', { method: request.method });
        return secure(failure(safe), corsOrigin);
      }
    },
  };
}

export default createWorker();
