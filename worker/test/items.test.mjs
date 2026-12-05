import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleItems } from '../src/controllers/items.ts';
import { failure, HttpError } from '../src/http.ts';
import { createWorker } from '../src/index.ts';

const owner = { id: 10, role: 'USER' };
const other = { id: 11, role: 'USER' };
const staff = { id: 12, role: 'STAFF' };
const admin = { id: 13, role: 'ADMIN' };

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sql.exec(`
    INSERT INTO users(id, name, email, phone, student_id, firebase_uid, google_sub, role, deleted_at) VALUES
      (10, 'Reporter', 'reporter@example.test', '0912 345 678', 'student-private', 'firebase-private', 'google-private', 'USER', NULL),
      (11, 'Visitor', 'visitor@example.test', NULL, NULL, NULL, NULL, 'USER', NULL),
      (12, 'Staff', 'staff@example.test', NULL, NULL, NULL, NULL, 'STAFF', NULL),
      (13, 'Admin', 'admin@example.test', NULL, NULL, NULL, NULL, 'ADMIN', NULL),
      (14, 'Deleted user', 'deleted@example.test', '0987654321', NULL, NULL, NULL, 'USER', '2026-01-02T00:00:00Z'),
      (15, 'Legacy', '', '  ', NULL, NULL, NULL, 'USER', NULL);
    INSERT INTO categories(id, name, slug, is_active) VALUES (1, 'Electronics', 'electronics', 1), (2, 'Other', 'other', 0);
    INSERT INTO locations(id, name, code, building, map_key) VALUES (1, 'Library', 'LIB', 'A', 'A'), (2, 'Canteen', 'C', 'B', 'B');
    INSERT INTO items(id, client_request_id, title, type, status, category_id, location_id, user_id,
        is_hidden, is_locked, created_at, updated_at, deleted_at, views) VALUES
      (1, 'request-unique', 'Blue phone', 'LOST', 'LOST', 1, 1, 10, 0, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, 5),
      (2, 'request-shared', 'Blue hidden phone', 'LOST', 'LOST', 1, 1, 10, 1, 0, '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z', NULL, 7),
      (3, 'request-deleted', 'Blue deleted phone', 'LOST', 'LOST', 1, 1, 10, 0, 0, '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z', '2026-01-07T00:00:00Z', 9),
      (4, 'request-shared', 'Returned book', 'FOUND', 'RETURNED', 2, 2, 11, 0, 0, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', NULL, 0),
      (5, 'café key', 'Blue wireless earbuds', 'FOUND', 'FOUND', 1, 1, 11, 0, 0, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', NULL, 0),
      (6, NULL, 'Glasses', 'FOUND', 'FOUND', 2, 2, 14, 0, 0, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z', NULL, 0),
      (7, NULL, 'Pencils [] * ?', 'FOUND', 'FOUND', 2, 2, 15, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, 0);
    UPDATE items SET description = 'Green bag', brand = 'Nimbus', color = 'Teal', distinct_features = 'Scuffed' WHERE id = 4;
    INSERT INTO item_images(id, item_id, image_url, is_primary, sort_order) VALUES
      (22, 1, '/uploads/last', 0, 2), (19, 1, '/uploads/second', 0, 1),
      (14, 1, '/uploads/first', 0, 1), (17, 1, '/uploads/primary', 1, 0);
  `);

  // Model D1's prepared statements and batch transaction while executing the actual SQL and migrations.
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = (...params) => ({
        execute: () => ({ results: stmt.all(...params) }),
        first: async () => stmt.get(...params) ?? null,
        all: async () => ({ results: stmt.all(...params) }),
      });
      return { ...bind(), bind };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.execute());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const call = async (suffix, actor = null, method = 'GET') => {
    const request = new Request(`https://example.test/api/v1${suffix}`, { method });
    const authenticate = async () => {
      if (actor instanceof Error) throw actor;
      if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'Missing session');
      return actor;
    };
    try {
      return await handleItems(request, new URL(request.url).pathname, db, authenticate, async () => actor ? authenticate() : null);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return failure(error);
    }
  };
  return { db, sql, call, views: id => sql.prepare('SELECT views FROM items WHERE id = ?').get(id).views };
}

async function data(response) {
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  return body.data;
}

const ids = items => items.map(item => item.id);

function assertNoPrivateKeys(item) {
  for (const key of ['client_request_id', 'deleted_at']) assert.equal(key in item, false, key);
  for (const key of ['firebase_uid', 'google_sub', 'password_hash', 'auth_revoked_at', 'session_version', 'deleted_at']) {
    assert.equal(key in item.user, false, key);
  }
}

test('public feed combines filters and pages the visible total with stable ordering', async t => {
  const { call, views } = fixture(t);
  const full = await data(await call('/items'));
  assert.deepEqual({ ids: ids(full.items), total: full.total, page: full.page, limit: full.limit },
    { ids: [6, 5, 4, 7, 1], total: 5, page: 0, limit: 0 });
  const params = 'type=LOST&status=LOST&category_id=1&location_id=1&category=Electronics&location=Library&user_id=10&search=Blue&limit=1';
  const visible = await data(await call(`/items?${params}&page=1`, admin));
  assert.deepEqual(ids(visible.items), [1]);
  assert.equal(visible.total, 1);
  assert.deepEqual(await data(await call(`/items?${params}&page=2`)), { items: [], total: 1, page: 2, limit: 1 });
  assert.deepEqual(ids((await data(await call('/items?limit=1&page=2'))).items), [5]);
  assert.deepEqual(ids((await data(await call('/items?limit=1&page=3'))).items), [4]);
  assert.deepEqual(ids((await data(await call('/items?status=RETURNED'))).items), [4]);
  assert.deepEqual(await data(await call('/items?location=Canteen&category=Electronics')), { items: [], total: 0, page: 0, limit: 0 });
  assert.equal(views(1), 5);
});

test('search date cutoff and sort apply across pages before limit and offset', async t => {
  const { call, sql } = fixture(t);
  sql.exec("UPDATE items SET date = '2026-01-01' WHERE id = 6");
  sql.exec("UPDATE items SET date = '2026-01-02', views = 10 WHERE id = 7");
  const date = 'date_from=2026-01-02T00:00:00.000Z&limit=1';
  assert.deepEqual(ids((await data(await call(`/items?${date}&sort=oldest&page=1`))).items), [7]);
  assert.deepEqual(ids((await data(await call(`/items?${date}&sort=oldest&page=2`))).items), [4]);
  assert.deepEqual(ids((await data(await call(`/items?${date}&sort=views&page=2`))).items), [5]);
  assert.deepEqual(await data(await call(`/items?${date}&sort=views&page=4`)), { items: [], total: 3, page: 4, limit: 1 });
  for (const query of ['sort=created_at', 'date_from=bad-date']) {
    assert.equal((await call(`/items?${query}`)).status, 400);
  }
});

test('search supports Go LIKE fields and SQL metacharacters remain bound values', async t => {
  const { call } = fixture(t);
  for (const search of ['Green', 'Nimbus', 'Teal', 'Scuffed', 'Nimb_s', 'Nim%us']) {
    assert.deepEqual(ids((await data(await call(`/items?search=${encodeURIComponent(search)}`))).items), [4]);
  }
  for (const search of ['[', '*', '?']) {
    assert.deepEqual(ids((await data(await call(`/items?search=${encodeURIComponent(search)}`))).items), [7]);
  }
  assert.deepEqual(ids((await data(await call('/items?search=blue'))).items), []);
  for (const name of ['search', 'category', 'location', 'type', 'status']) {
    const query = `${name}=${encodeURIComponent("nope') OR 1=1 --")}`;
    assert.deepEqual((await data(await call(`/items?${query}`))).items, []);
  }
});

test('invalid numeric parameters are rejected and nonpositive pages use Go defaults', async t => {
  const { call, sql } = fixture(t);
  sql.exec(`WITH RECURSIVE generated(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM generated WHERE n < 25)
    INSERT INTO items(title, type, category_id, location_id, user_id)
    SELECT 'Extra item ' || n, 'LOST', 1, 1, 10 FROM generated`);
  for (const query of ['page=foo', 'limit=1.5', 'category_id=-1', 'location_id=1e2', 'user_id=9007199254740992']) {
    assert.equal((await call(`/items?${query}`)).status, 400);
  }
  const fallback = await data(await call('/items?page=-2&limit=0'));
  assert.deepEqual({ count: fallback.items.length, total: fallback.total, page: fallback.page, limit: fallback.limit },
    { count: 20, total: 30, page: -2, limit: 0 });
  assert.deepEqual(await data(await call('/items?page=9007199254740991&limit=20')),
    { items: [], total: 30, page: Number.MAX_SAFE_INTEGER, limit: 20 });
});

test('item projections preserve catalog and image shapes and apply viewer-specific masking', async t => {
  const { call } = fixture(t);
  const list = await data(await call('/items?user_id=10'));
  const item = list.items[0];
  assertNoPrivateKeys(item);
  assert.deepEqual(item.category, { id: 1, name: 'Electronics', slug: 'electronics', description: '', icon: '', is_active: true });
  assert.deepEqual(item.location, { id: 1, name: 'Library', code: 'LIB', description: '', building: 'A', map_key: 'A', image_url: '', photos: '', is_active: true });
  assert.deepEqual(ids(item.images), [17, 14, 19, 22]);
  assert.deepEqual(item.images[0], { id: 17, item_id: 1, image_url: '/uploads/primary', is_primary: true, sort_order: 0 });
  assert.equal(item.is_locked, true);
  assert.equal(item.is_hidden, false);
  assert.equal(item.user_id, 10);
  assert.equal(item.user.id, 10);
  assert.equal(item.user.name, 'Reporter');
  assert.equal(item.user.phone, '0912****78');
  assert.equal(item.user.email, 're***@example.test');
  assert.equal(item.user.student_id, '');
  assert.equal((await data(await call('/items/1', other))).user.email, 're***@example.test');
  for (const actor of [owner, staff, admin]) {
    const own = await data(await call('/items/1', actor));
    assertNoPrivateKeys(own);
    assert.equal(own.user.email, 'reporter@example.test');
    assert.equal(own.user.student_id, 'student-private');
  }
  const deletedUser = await data(await call('/items/6', staff));
  assert.equal(deletedUser.user.id, 0);
  assert.equal(deletedUser.user.email, '');
  assert.equal(deletedUser.user.phone, '');
  assert.equal('images' in deletedUser, false);
  assert.equal(deletedUser.category.is_active, false);
});

test('detail and contact authorize hidden items and never expose deleted items', async t => {
  const { call, views } = fixture(t);
  assert.equal((await call('/items/1/contact')).status, 401);
  assert.equal((await call('/items/3/contact')).status, 401);
  assert.equal((await call('/items/2')).status, 403);
  assert.equal((await call('/items/2', other)).status, 403);
  assert.equal((await call('/items/2/contact', other)).status, 403);
  assert.equal(views(2), 7);
  for (const actor of [owner, staff, admin]) {
    assert.equal((await data(await call('/items/2', actor))).is_hidden, true);
    assert.deepEqual(await data(await call('/items/2/contact', actor)), { phone: '0912 345 678', email: 'reporter@example.test' });
    assert.equal((await call('/items/3', actor)).status, 404);
    assert.equal((await call('/items/3/contact', actor)).status, 404);
  }
  assert.equal(views(2), 10);
  assert.equal(views(3), 9);
  assert.deepEqual(await data(await call('/items/1/contact', other)), { phone: '0912 345 678', email: 'reporter@example.test' });
  assert.deepEqual(await data(await call('/items/4/contact', owner)), { phone: '', email: 'visitor@example.test' });
  assert.equal((await call('/items/6/contact', staff)).status, 404);
  assert.equal((await call('/items/7/contact', other)).status, 404);
  assert.equal(views(1), 5);
  const detail = await data(await call('/items/1'));
  assert.equal(detail.views, 6);
  assert.equal(detail.updated_at, '2026-01-01T00:00:00Z');
  assert.equal((await call('/items/999')).status, 404);
  assert.equal((await call('/items/invalid')).status, 400);
  assert.equal((await call('/items/1e2/contact', owner)).status, 400);
});

test('legacy null visibility is excluded from the feed but is not a hidden detail', async t => {
  const { call, sql } = fixture(t);
  sql.exec('UPDATE items SET is_hidden = NULL, views = NULL WHERE id = 1');
  assert.deepEqual(ids((await data(await call('/items'))).items), [6, 5, 4, 7]);
  const detail = await data(await call('/items/1'));
  assert.equal(detail.is_hidden, false);
  assert.equal(detail.views, 1);
});

test('owned and request lookups require authentication and never cross owner scope', async t => {
  const { call, views } = fixture(t);
  assert.equal((await call('/items/user/me')).status, 401);
  assert.equal((await call('/items/request/request-shared')).status, 401);
  assert.deepEqual(ids(await data(await call('/items/user/me?user_id=11', owner))), [2, 1]);
  assert.deepEqual(ids(await data(await call('/items/user/me', staff))), []);
  const original = await data(await call('/items/request/request-shared', owner));
  assertNoPrivateKeys(original);
  assert.equal(original.id, 2);
  assert.equal(original.is_hidden, true);
  assert.equal((await data(await call('/items/request/request-shared', other))).id, 4);
  assert.equal((await data(await call('/items/request/%20caf%C3%A9%20key%20', other))).id, 5);
  assert.equal((await call('/items/request/request-shared', admin)).status, 404);
  assert.equal((await call('/items/request/request-unique', other)).status, 404);
  assert.equal((await call('/items/request/request-deleted', owner)).status, 404);
  for (const key of ['%20', '%FF', '%00', '%C3%A9'.repeat(33), '%27%20OR%201%3D1%20--']) {
    assert.equal((await call(`/items/request/${key}`, owner)).status, 404);
  }
  assert.equal(views(2), 7);
});

test('public reads propagate rejected optional auth and non-GET routes remain unhandled', async t => {
  const { call } = fixture(t);
  const badSession = new HttpError(401, 'INVALID_SESSION', 'Rejected session');
  for (const path of ['/items', '/items/1', '/items/1/contact', '/items/user/me', '/items/request/request-unique']) {
    assert.equal((await call(path, badSession)).status, 401);
  }
  for (const [path, method] of [['/items', 'POST'], ['/items/1', 'DELETE'], ['/items/1', 'PUT'], ['/items/1', 'HEAD'], ['/items/1/unknown', 'GET'], ['/items-nearby', 'GET']]) {
    assert.equal(await call(path, owner, method), undefined);
  }
});

test('Worker routing keeps item responses private and authorizes from the persisted account', async t => {
  const { db, sql } = fixture(t);
  sql.exec("UPDATE users SET firebase_uid = 'visitor-uid' WHERE id = 11");
  let verified = 0;
  const worker = createWorker(async request => {
    verified++;
    const header = request.headers.get('authorization');
    if (header === 'Bearer owner') return { uid: 'firebase-private', email: 'reporter@example.test', authenticatedAt: 100 };
    if (header === 'Bearer visitor') return { uid: 'visitor-uid', email: 'visitor@example.test', authenticatedAt: 100, role: 'ADMIN' };
    throw new HttpError(401, 'INVALID_SESSION', 'Rejected session');
  });
  const request = (path, header) => worker.fetch(new Request(`https://example.test/api/v1${path}`, {
    headers: header ? { authorization: header } : {},
  }), { DB: db, FIREBASE_PROJECT_ID: 'example-test' });
  const publicDetail = await request('/items/1');
  assert.equal(publicDetail.headers.get('cache-control'), 'private, no-store');
  assert.equal((await data(publicDetail)).user.email, 're***@example.test');
  assert.equal(verified, 0);
  assert.equal((await request('/items/2/contact', 'Bearer visitor')).status, 403);
  const ownContact = await request('/items/2/contact', 'Bearer owner');
  assert.equal(ownContact.headers.get('cache-control'), 'private, no-store');
  assert.equal((await data(ownContact)).email, 'reporter@example.test');
  sql.exec('UPDATE users SET auth_revoked_at = 100 WHERE id = 10');
  assert.equal((await request('/items/1', 'Bearer owner')).status, 401);
  assert.equal((await request('/items/user/me', 'Bearer owner')).status, 401);
});
