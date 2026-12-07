import { HttpError } from '../http.ts';
import type { Identity } from './firebase.ts';

const demoEmails = new Set(['user@dntu.edu.vn', 'staff@dntu.edu.vn', 'admin@dntu.edu.vn']);

export function isDemoEmail(email: string) {
  return demoEmails.has(email.trim().toLowerCase());
}

export function requireDemoEnvironment(identity: Identity, env: {
  FIREBASE_PROJECT_ID: string;
  FIRESTORE_EMULATOR_HOST?: string;
  UNIFIND_RELEASE_ENV?: string;
  UNIFIND_STORAGE_MODE?: string;
}) {
  if (isDemoEmail(identity.email) && !(identity.emailVerified && identity.provider === 'password' &&
      env.FIREBASE_PROJECT_ID === 'unifind-dev' && env.UNIFIND_RELEASE_ENV === 'preview' &&
      env.UNIFIND_STORAGE_MODE === 'firestore' && env.FIRESTORE_EMULATOR_HOST === undefined)) {
    throw new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ hoặc tài khoản không còn hoạt động.');
  }
  return identity;
}
