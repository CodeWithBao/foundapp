import test from 'node:test';
import assert from 'node:assert/strict';
import { beginAuthAttempt, clearSession, normalizeUser, persistSession, readSession } from './authSession.js';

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
