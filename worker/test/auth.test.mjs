import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { createWorker } from '../src/index.ts';
import { firebaseVerifier } from '../src/security/firebase.ts';
import { hasPermission } from '../src/security/permissions.ts';

const project = 'migration-test';
const base = 'https://unifind.test';
const now = Math.floor(Date.now() / 1000) - 5;
const { privateKey, publicKey } = await generateKeyPair('RS256');
const foreignKey = (await generateKeyPair('RS256')).privateKey;

async function token(uid, settings = {}) {
  return new SignJWT({
    auth_time: settings.authTime ?? now,
    email: settings.email ?? `${uid}@example.org`,
    email_verified: settings.verified ?? true,
    firebase: { sign_in_provider: 'password' },
    role: 'ADMIN',
  }).setProtectedHeader({ alg: 'RS256', kid: 'test-only' })
    .setIssuer(settings.issuer ?? `https://securetoken.google.com/${project}`)
    .setAudience(settings.audience ?? project).setSubject(uid).setIssuedAt(now)
    .setExpirationTime(settings.exp ?? '1h').sign(settings.key ?? privateKey);
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const DB = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = params => ({
        first: async () => stmt.get(...params) ?? null,
        all: async () => ({ results: stmt.all(...params) }),
        run: async () => ({ meta: { changes: stmt.run(...params).changes } }),
      });
      return { ...bind([]), bind: (...params) => bind(params) };
    },
  };
  const worker = createWorker(firebaseVerifier(async () => publicKey));
  const env = { DB, FIREBASE_PROJECT_ID: project, ALLOWED_ORIGINS: 'https://allowed.example.org' };
  const fetch = async (path, { bearer, body, origin, method, context } = {}) => worker.fetch(new Request(`${base}${path}`, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), env, context);
  return { sql, fetch };
}

test('accepts valid Firebase identity but ignores privilege fields and token claims', async () => {
  const { fetch, sql } = fixture();
  const bearer = await token('new-user');
  const absent = await fetch('/api/v1/auth/me', { bearer });
  assert.equal(absent.status, 404);
  assert.equal((await absent.json()).error, 'PROFILE_NOT_REGISTERED');
  const body = { name: 'New user', role: 'ADMIN', status: 'BANNED', email: 'wrong@example.org', user_id: 999 };
  const created = await fetch('/api/v1/auth/register', { bearer, body });
  assert.equal(created.status, 201);
  const result = (await created.json()).data.user;
  assert.equal(result.role, 'USER');
  assert.equal(result.status, 'ACTIVE');
  assert.equal(result.email, 'new-user@example.org');
  assert.notEqual(result.id, 999);
  assert.equal((await fetch('/api/v1/auth/register', { bearer, body })).status, 200);
  assert.equal((await fetch('/api/v1/auth/register', { bearer: await token('other-user', { email: result.email }), body })).status, 409);
  sql.prepare("UPDATE users SET role = 'STAFF' WHERE id = ?").run(result.id);
  assert.equal((await (await fetch('/api/v1/auth/me', { bearer })).json()).data.role, 'STAFF');
  sql.prepare('UPDATE users SET auth_revoked_at = ? WHERE id = ?').run(now, result.id);
  assert.equal((await fetch('/api/v1/auth/me', { bearer })).status, 401);
});

test('rejects expired, improperly scoped, forged and unverified identities', async () => {
  const { fetch } = fixture();
  for (const settings of [{ issuer: 'https://issuer.example.org' }, { audience: 'other' }, { exp: now - 1 },
    { authTime: now + 1 }, { key: foreignKey }]) {
    assert.equal((await fetch('/api/v1/auth/me', { bearer: await token('member', settings) })).status, 401);
  }
  const response = await fetch('/api/v1/auth/register', { bearer: await token('member', { verified: false }), body: { name: 'Member' } });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'EMAIL_NOT_VERIFIED');
});

test('enforces independent roles, origin limits, and private response headers', async () => {
  assert.equal(hasPermission('ADMIN', 'claims.review'), false);
  assert.equal(hasPermission('STAFF', 'roles.manage'), false);
  assert.equal(hasPermission('USER', 'inventory.manage'), false);
  const { fetch } = fixture();
  const blocked = await fetch('/api/health', { origin: 'https://denied.example.org' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.has('access-control-allow-origin'), false);
  const ok = await fetch('/api/health', { origin: 'https://allowed.example.org' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://allowed.example.org');
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
});

test('operational directory is STAFF only, status is ADMIN only and reads real schema', async () => {
  const { fetch, sql } = fixture();
  sql.exec(`INSERT INTO users (id, name, email, role, student_id, phone, firebase_uid, deleted_at) VALUES
    (1, 'Staff', 'staff@example.org', 'STAFF', 'ST123', 'private', 'staff', NULL),
    (2, 'Admin', 'admin@example.org', 'ADMIN', NULL, 'private', 'admin', NULL),
    (3, 'Archived', 'archive@example.org', 'USER', NULL, 'private', 'archive', '2025-12-01')`);
  const staff = await token('staff');
  const admin = await token('admin');
  assert.equal((await fetch('/api/v1/users')).status, 401);
  assert.equal((await fetch('/api/v1/users', { bearer: admin })).status, 403);
  const result = await fetch('/api/v1/users', { bearer: staff });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).data, [
    { id: 1, name: 'Staff', student_id: 'ST123', role: 'STAFF' }, { id: 2, name: 'Admin', student_id: '', role: 'ADMIN' },
  ]);
  assert.equal((await fetch('/api/v1/admin/server-status', { bearer: staff })).status, 403);
  const status = await fetch('/api/v1/admin/server-status', { bearer: admin });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).data.topology, 'worker-d1');
  sql.exec('DROP TABLE media_chunks');
  assert.equal((await fetch('/api/v1/admin/server-status', { bearer: admin })).status, 503);
  sql.close();
});

test('observed Firebase auth time is monotonic and activity is throttled', async () => {
  const { fetch, sql } = fixture();
  sql.exec(`INSERT INTO users (id, name, email, firebase_uid) VALUES (1, 'Imported', 'imported@example.org', 'imported')`);
  const pending = [];
  const context = { waitUntil(task) { pending.push(task); } };
  const load = async (authTime) => {
    const response = await fetch('/api/v1/auth/me', { bearer: await token('imported', { authTime }), context });
    await Promise.all(pending.splice(0));
    return response;
  };
  const read = () => ({ ...sql.prepare('SELECT last_login_at, last_active_at, tracking_started_at FROM users WHERE id = 1').get() });
  assert.equal(read().tracking_started_at, null);
  assert.equal((await load(now - 10)).status, 200);
  const first = read();
  assert.equal(Date.parse(first.last_login_at), (now - 10) * 1000);
  assert.equal((await load(now - 15)).status, 200);
  assert.deepEqual(read(), first);
  assert.equal((await load(now)).status, 200);
  assert.equal(Date.parse(read().last_login_at), now * 1000);
  sql.prepare('UPDATE users SET auth_revoked_at = ? WHERE id = 1').run(now);
  assert.equal((await load(now)).status, 401);
  sql.close();
});

test('retired Firebase subjects and emails cannot enroll again', async () => {
  const { fetch, sql } = fixture();
  sql.exec(`INSERT INTO retired_identities (user_id, email, firebase_uid, retired_at)
    VALUES (20, 'old@example.org', 'old', '2026-12-01')`);
  for (const bearer of [await token('old', { email: 'changed@example.org' }), await token('new', { email: 'old@example.org' })]) {
    const response = await fetch('/api/v1/auth/register', { bearer, body: { name: 'Name' } });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'ACCOUNT_CONFLICT');
  }
  assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
  sql.close();
});
