import { HttpError } from '../http.ts';
import { createFirestore } from '../repositories/firestore.ts';

export type FirestoreBindings = {
  FIREBASE_PROJECT_ID: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
  FIRESTORE_EMULATOR_HOST?: string;
};

export function firestoreRuntime() {
  let cached: { projectId: string; emulator?: string; serviceAccountEmail?: string; privateKey?: string;
    db: ReturnType<typeof createFirestore> } | undefined;
  return (env: FirestoreBindings) => {
    const projectId = env.FIREBASE_PROJECT_ID;
    const emulator = env.FIRESTORE_EMULATOR_HOST;
    const serviceAccountEmail = env.FIREBASE_CLIENT_EMAIL;
    const privateKey = env.FIREBASE_PRIVATE_KEY;
    if (cached?.projectId === projectId && cached.emulator === emulator &&
      cached.serviceAccountEmail === serviceAccountEmail && cached.privateKey === privateKey) return cached.db;
    try {
      const db = emulator !== undefined
        ? !serviceAccountEmail && !privateKey && createFirestore({ projectId, emulator: `http://${emulator}` })
        : serviceAccountEmail && privateKey && createFirestore({ projectId, serviceAccountEmail, privateKey }, fetch, { sharePendingToken: false });
      if (!db) throw new Error('Missing or incompatible Firestore configuration');
      cached = { projectId, emulator, serviceAccountEmail, privateKey, db };
      return db;
    } catch {
      throw new HttpError(503, 'FIRESTORE_NOT_CONFIGURED', 'Cơ sở dữ liệu chưa sẵn sàng.');
    }
  };
}
