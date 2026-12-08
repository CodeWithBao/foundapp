import { STORAGE_KEYS } from '../constants/index.js';

const TOKEN_KEY = 'token';
let latestAttempt = 0;

export function normalizeUser(user) {
  if (!user || typeof user !== 'object') return user;
  const studentId = user.student_id ?? user.studentId ?? user.mssv ?? '';
  return { ...user, studentId, student_id: studentId, mssv: studentId };
}

export function beginAuthAttempt() {
  latestAttempt += 1;
  return latestAttempt;
}

export function getAuthAttempt() {
  return latestAttempt;
}

export function isLatestAuthAttempt(attempt) {
  return attempt === latestAttempt;
}

export function persistSession({ token, user }, remember, attempt) {
  if (!isLatestAuthAttempt(attempt)) return false;
  const target = remember ? localStorage : sessionStorage;
  const other = remember ? sessionStorage : localStorage;
  other.removeItem(TOKEN_KEY);
  other.removeItem(STORAGE_KEYS.CURRENT_USER);
  if (token) target.setItem(TOKEN_KEY, token);
  else target.removeItem(TOKEN_KEY);
  target.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(normalizeUser(user)));
  return true;
}

export function readSession() {
  const storages = getSessionToken()
    ? [sessionStorage, localStorage].filter(storage => storage.getItem(TOKEN_KEY) === getSessionToken())
    : [sessionStorage, localStorage];
  for (const storage of storages) {
    try {
      const raw = storage.getItem(STORAGE_KEYS.CURRENT_USER);
      if (raw) return normalizeUser(JSON.parse(raw));
    } catch {
      storage.removeItem(STORAGE_KEYS.CURRENT_USER);
    }
  }
  return null;
}

export function clearSession() {
  beginAuthAttempt();
  for (const storage of [localStorage, sessionStorage]) {
    storage.removeItem(TOKEN_KEY);
    storage.removeItem(STORAGE_KEYS.CURRENT_USER);
  }
}

export function getSessionToken() {
  return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY);
}

export function isRememberedSession() {
  return !sessionStorage.getItem(TOKEN_KEY) && Boolean(localStorage.getItem(TOKEN_KEY));
}
