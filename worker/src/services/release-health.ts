import { success } from '../http.ts';
import type { firestoreRuntime, FirestoreBindings } from './firestore-runtime.ts';

const productionProject = 'unifind-bf9cb';
const shaPattern = /^[0-9a-f]{40}$/;
const schemaPattern = /^[A-Za-z0-9_-]{1,48}$/;
const projectPattern = /^[a-z][a-z0-9-]{4,29}$/;
export const livenessPath = '/api/health/live';
export const readinessPath = '/api/health/ready';

type ReleaseEnv = FirestoreBindings & {
  UNIFIND_RELEASE_ENV?: string;
  UNIFIND_RELEASE_SHA?: string;
  UNIFIND_STORAGE_MODE?: string;
  UNIFIND_PREVIEW_DISABLED?: string;
  UNIFIND_BUSINESS_READY?: string;
  UNIFIND_SCHEMA_EPOCH?: string;
  MEDIA_DB?: D1Database;
};

function releaseSha(env: ReleaseEnv) {
  const sha = env.UNIFIND_RELEASE_SHA;
  return sha && shaPattern.test(sha) ? sha : null;
}

export function validReleaseTarget(env: ReleaseEnv) {
  const project = env.FIREBASE_PROJECT_ID;
  return env.UNIFIND_STORAGE_MODE === 'firestore' && typeof project === 'string' && projectPattern.test(project) &&
    !project.startsWith('demo-') && env.FIRESTORE_EMULATOR_HOST === undefined &&
    (env.UNIFIND_RELEASE_ENV === 'production' ? project === productionProject
      : env.UNIFIND_RELEASE_ENV === 'preview' && project !== productionProject);
}

function unavailable(env: ReleaseEnv, error: 'PREVIEW_NOT_READY' | 'RELEASE_NOT_READY' | 'DEPENDENCY_UNAVAILABLE') {
  return Response.json({ success: false, error, data: { status: 'unavailable', release: releaseSha(env) } }, { status: 503 });
}

export function releaseLiveness(env: ReleaseEnv) {
  return success({ status: 'alive', release: releaseSha(env) });
}

export function releaseReadiness(getFirestore: ReturnType<typeof firestoreRuntime>, now = Date.now) {
  type Result = 'ready' | 'DEPENDENCY_UNAVAILABLE';
  let cached: { db: ReturnType<ReturnType<typeof firestoreRuntime>>; media: D1Database; release: string;
    result: Result; expires: number; environment?: string; epoch: string } | undefined;
  return async (env: ReleaseEnv) => {
    if (env.UNIFIND_PREVIEW_DISABLED === 'true') return unavailable(env, 'PREVIEW_NOT_READY');
    const sha = releaseSha(env);
    const epoch = env.UNIFIND_SCHEMA_EPOCH;
    const environment = env.UNIFIND_RELEASE_ENV;
    if (!sha || !epoch || !schemaPattern.test(epoch) || !validReleaseTarget(env) ||
      env.UNIFIND_PREVIEW_DISABLED !== 'false' || env.UNIFIND_BUSINESS_READY !== 'true' || !env.MEDIA_DB) {
      return unavailable(env, 'RELEASE_NOT_READY');
    }
    const media = env.MEDIA_DB;
    const db = (() => { try { return getFirestore(env); } catch { return null; } })();
    if (!db) return unavailable(env, 'RELEASE_NOT_READY');
    let result: Result;
    if (cached?.db === db && cached.media === media && cached.release === sha && cached.environment === environment &&
      cached.epoch === epoch && cached.expires > now()) {
      result = cached.result;
    } else {
      // Cache short-lived results only; a fetch promise cannot cross Worker requests.
      result = await Promise.all([
        db.get('system', 'release_compatibility'),
        media.prepare(`SELECT used_bytes, EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'preview_media_blobs') AS media_schema
          FROM preview_media_usage WHERE id = 1`).first<{ used_bytes: number; media_schema: number }>(),
      ]).then(([marker, usage]): Result => {
        const declaredEpoch = marker?.fields?.schema_epoch;
        const target = marker?.fields?.environment;
        return marker?.name === db.name('system', 'release_compatibility') &&
          declaredEpoch && 'stringValue' in declaredEpoch && declaredEpoch.stringValue === epoch &&
          target && 'stringValue' in target && target.stringValue === environment &&
          usage && usage.media_schema === 1 && Number.isSafeInteger(usage.used_bytes) && usage.used_bytes >= 0
          ? 'ready' : 'DEPENDENCY_UNAVAILABLE';
      }).catch((): Result => 'DEPENDENCY_UNAVAILABLE');
      cached = { db, media, release: sha, environment, epoch, result, expires: now() + 10_000 };
    }
    return result === 'ready' ? success({ status: 'ready', release: sha }) : unavailable(env, result);
  };
}
