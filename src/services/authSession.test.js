import test from 'node:test';
import assert from 'node:assert/strict';
import { beginAuthAttempt, clearSession, getAuthAttempt, getSessionToken, isLatestAuthAttempt, isRememberedSession, normalizeUser, persistSession, readSession } from './authSession.js';

class MemoryStorage {
  #values = new Map();
  getItem(key) { return this.#values.has(key) ? this.#values.get(key) : null; }
  setItem(key, value) { this.#values.set(key, String(value)); }
  removeItem(key) { this.#values.delete(key); }
  clear() { this.#values.clear(); }
}

globalThis.localStorage = new MemoryStorage();
globalThis.sessionStorage = new MemoryStorage();

test.beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearSession();
});

test('normalizes all student ID field variants', () => {
  assert.equal(normalizeUser({ student_id: 'S1' }).studentId, 'S1');
  assert.equal(normalizeUser({ studentId: 'S2' }).student_id, 'S2');
  assert.equal(normalizeUser({ mssv: 'S3' }).studentId, 'S3');
});

test('Remember Me chooses one storage and clears the other', () => {
  const transient = beginAuthAttempt();
  assert.equal(persistSession({ token: 'session-token', user: { id: 1 } }, false, transient), true);
  assert.equal(sessionStorage.getItem('token'), 'session-token');
  assert.equal(localStorage.getItem('token'), null);

  const remembered = beginAuthAttempt();
  persistSession({ token: 'local-token', user: { id: 2 } }, true, remembered);
  assert.equal(localStorage.getItem('token'), 'local-token');
  assert.equal(sessionStorage.getItem('token'), null);
  assert.equal(readSession().id, 2);
});

test('a stale auth response cannot overwrite a newer attempt', () => {
  const first = beginAuthAttempt();
  const second = beginAuthAttempt();
  assert.equal(persistSession({ token: 'new', user: { id: 2 } }, false, second), true);
  assert.equal(persistSession({ token: 'old', user: { id: 1 } }, true, first), false);
  assert.equal(sessionStorage.getItem('token'), 'new');
  assert.equal(localStorage.getItem('token'), null);
});


test('logout invalidates an in-flight session validation or profile response', () => {
  const attempt = beginAuthAttempt();
  persistSession({ token: 'session-token', user: { id: 1 } }, false, attempt);
  const snapshot = getAuthAttempt();
  clearSession();
  assert.equal(isLatestAuthAttempt(snapshot), false);
  assert.equal(persistSession({ token: 'session-token', user: { id: 1 } }, false, snapshot), false);
  assert.equal(getSessionToken(), null);
  assert.equal(readSession(), null);
});

test('tokenless local demo session never retains a previous real token', () => {
  persistSession({ token: 'previous-token', user: { id: 1 } }, true, beginAuthAttempt());
  persistSession({ user: { id: 2 } }, true, beginAuthAttempt());
  assert.equal(getSessionToken(), null);
  assert.equal(readSession().id, 2);
});

test('session restoration follows the actual token storage', () => {
  persistSession({ token: 'remembered-token', user: { id: 1 } }, true, beginAuthAttempt());
  assert.equal(isRememberedSession(), true);
  sessionStorage.setItem('token', 'other-token');
  assert.equal(isRememberedSession(), false);
  assert.equal(readSession(), null);
});
