import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleInsights } from '../src/controllers/insights.ts';
import { failure, HttpError } from '../src/http.ts';
import { createWorker } from '../src/index.ts';
import { candidateMatchLimit, ownedMatchLimit } from '../src/repositories/insights.ts';

const owner = { id: 10, role: 'USER' };
const finder = { id: 11, role: 'USER' };
const staff = { id: 12, role: 'STAFF' };
const admin = { id: 13, role: 'ADMIN' };
const year = new Date().getUTCFullYear();
const date = `${year}-01-01`;
const stamp = `${date}T00:00:00Z`;
const old = `${year - 1}-12-01T00:00:00Z`;

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const queries = [];
  const db = {
    prepare(query) {
      queries.push(query);
      const statement = sql.prepare(query);
      const bind = (...args) => ({
        first: async () => statement.get(...args) ?? null,
        all: async () => ({ results: statement.all(...args) }),
      });
      return { ...bind(), bind };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const accounts = () => sql.exec(`
    INSERT INTO users(id, name, email, phone, student_id, google_sub, firebase_uid, avatar_url, role, status, deleted_at) VALUES
      (10, 'Reporter', 'private-reporter@example.test', 'private-phone', 'private-student', 'private-google', 'private-firebase', '/avatar', 'USER', 'ACTIVE', NULL),
      (11, 'Finder', 'private-finder@example.test', NULL, NULL, NULL, NULL, NULL, 'USER', 'ACTIVE', NULL),
      (12, 'Staff', 'staff@example.test', NULL, NULL, NULL, NULL, NULL, 'STAFF', 'ACTIVE', NULL),
      (13, 'Admin', 'admin@example.test', NULL, NULL, NULL, NULL, NULL, 'ADMIN', 'ACTIVE', NULL),
      (14, 'Deleted', 'deleted@example.test', NULL, NULL, NULL, NULL, NULL, 'USER', 'ACTIVE', '2026-01-01'),
      (15, 'Banned', 'banned@example.test', NULL, NULL, NULL, NULL, NULL, 'USER', 'BANNED', NULL);
    INSERT INTO categories(id, name, slug) VALUES (1, 'Electronics', 'electronics'), (2, 'Other', 'other');
    INSERT INTO locations(id, name, code) VALUES (1, 'Library', 'LIB'), (2, 'Canteen', 'FOOD');
  `);
  function item(id, {
    title = 'Điện thoại', type = 'LOST', user = type === 'LOST' ? owner.id : finder.id, status = type,
    category = 1, location = 1, day = date, color = '', brand = '', proof = '', hash = '',
    hidden = 0, locked = 0, created = stamp, deleted = null,
  } = {}) {
    sql.prepare(`INSERT INTO items (id, title, type, user_id, status, category_id, location_id, date,
      color, brand, distinct_features, image_fingerprint, is_hidden, is_locked, created_at, deleted_at,
      current_storage_location, custody_status, client_request_id, views)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'private-storage', 'private-custody', ?, 3)`)
      .run(id, title, type, user, status, category, location, day, color, brand, proof, hash, hidden, locked, created, deleted, `private-request-${id}`);
  }
  let authCalls = 0;
  async function call(suffix, actor = null, method = 'GET', body) {
    const url = new URL(`https://example.test/api/v1${suffix}`);
    const request = new Request(url, body === undefined ? { method } : {
      method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    });
    try {
      return await handleInsights(request, url.pathname, db, async () => {
        authCalls++;
        if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'Missing session');
        return actor;
      });
    } catch (error) {
      if (error instanceof HttpError) return failure(error);
      throw error;
    }
  }
  return { db, sql, call, accounts, item, queries, authCalls: () => authCalls };
}

async function data(response) {
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  return body.data;
}

const phone = { color: 'Đỏ', brand: 'Samsung', proof: 'private-proof khắc tên', hash: '0123456789abcdef' };

test('matches use Go weights, annotate only live qualifying pairs, and redact private fields', async t => {
  const { sql, call, accounts, item } = fixture(t);
  accounts();
  item(1, { ...phone, title: 'Tôi bị mất điện thoại' });
  item(2, { ...phone, title: 'Nhặt được điện thoại', type: 'FOUND' });
  item(3, { ...phone, type: 'FOUND' });
  item(4, { ...phone, type: 'FOUND', hidden: 1 });
  item(5, { ...phone, type: 'FOUND', locked: 1 });
  item(6, { ...phone, type: 'FOUND', deleted: stamp });
  item(7, { ...phone, type: 'FOUND', status: 'RETURNED' });
  item(8, { title: 'Túi xách', type: 'FOUND', category: 2, location: 2, day: `${year}-10-01` });
  item(9, { ...phone, user: finder.id });
  item(10, { ...phone, status: 'CLOSED' });
  item(11, { ...phone, hidden: 1 });
  item(12, { ...phone, locked: 1 });
  sql.exec(`INSERT INTO matches(id, lost_item_id, found_item_id, score, matched_at) VALUES
    (100, 1, 2, 1, '${old}'), (101, 1, 4, 100, '${old}'), (102, 1, 8, 100, '${old}');
    INSERT INTO item_images(item_id, image_url, is_primary, sort_order) VALUES (2, '/b', 0, 1), (2, '/a', 1, 0);`);

  const matches = await data(await call('/matches/user?user_id=11', owner));
  assert.deepEqual(matches.map(row => [row.lostItem.id, row.foundItem.id, row.matchId, row.score]),
    [[1, 3, 0, 100], [1, 2, 100, 100]]);
  assert.equal(matches[1].matchedAt, old);
  assert.deepEqual(matches[1].breakdown, {
    category: 20, text: 25, image: 25, location: 10, date: 10, color: 5, brand: 5, total: 100,
  });
  assert.equal(matches[1].reasons.length, 7);
  assert.equal(matches[1].reasons[0], 'Cùng danh mục vật phẩm');
  assert.deepEqual(matches[1].foundItem.images.map(img => [img.image_url, img.is_primary]), [['/a', true], ['/b', false]]);
  assert.equal(matches[1].lostItem.category.name, 'Electronics');
  assert.equal(matches[1].lostItem.location.name, 'Library');
  assert.deepEqual(matches[1].lostItem.user, { id: 10, name: 'Reporter', role: 'USER', avatar: '', avatar_url: '/avatar' });
  assert.doesNotMatch(JSON.stringify(matches), /private-|0123456789abcdef/);
  for (const row of matches) {
    assert.equal(row.lostItem.distinct_features, '');
    assert.equal(row.foundItem.image_fingerprint, '');
    assert.equal(row.lostItem.current_storage_location, '');
    assert.equal(row.foundItem.custody_status, '');
  }

  const byItem = await data(await call('/matches/item/7', finder));
  assert.deepEqual(byItem.map(row => [row.lostItem.id, row.foundItem.id, row.matchId]), [[9, 7, 0], [1, 7, 0]]);
  assert.equal(sql.prepare('SELECT views FROM items WHERE id = 7').get().views, 3);
});

test('matching keeps a genuine empty list distinct from missing ownership and storage failure', async t => {
  const { sql, call, accounts, item } = fixture(t);
  accounts();
  item(1);
  item(2, { hidden: 1 });
  item(3, { locked: 1 });
  item(4, { deleted: stamp });
  assert.deepEqual(await data(await call('/matches/user', owner)), []);
  assert.deepEqual(await data(await call('/matches/item/1', owner)), []);
  for (const [id, actor] of [[1, staff], [1, admin], [1, finder], [2, owner], [3, owner], [4, owner], [999, owner]]) {
    const response = await call(`/matches/item/${id}`, actor);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).message, 'Item not available for matching');
  }
  assert.equal((await call('/matches/item/4294967296', owner)).status, 400);
  assert.equal((await call('/matches/item/-1', owner)).status, 400);
  assert.equal((await call('/matches/item/abc', owner)).status, 400);
  assert.equal((await call('/matches/item/abc')).status, 401);
  assert.equal((await call('/matches/user')).status, 401);

  sql.exec('DROP TABLE item_images');
  for (const path of ['/matches/user', '/matches/item/1']) {
    const response = await call(path, owner);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'MATCHES_UNAVAILABLE');
  }
});

test('weights honour the threshold, date validation, Vietnamese normalization and partial similarity', async t => {
  const { call, accounts, item } = fixture(t);
  accounts();
  item(1, { title: 'Bút', day: `${year}-02-25` });
  item(2, { title: 'Thẻ', type: 'FOUND', day: `${year}-03-03` }); // 6 or 7 days depending on leap year
  item(3, { title: 'Thẻ', type: 'FOUND', day: `${year}-02-30` }); // not a real date
  item(4, { title: 'Sổ', type: 'FOUND', day: `${year}-04-03` });
  const rows = await data(await call('/matches/item/1', owner));
  assert.deepEqual(rows.map(row => [row.foundItem.id, row.score, row.breakdown.date]), [[2, 35, 5]]);

  item(5, { title: 'Bút trắng nhựa vàng', day: `${year}-06-01`, color: 'Xanh lá', hash: '0123456789abcdef' });
  item(6, { title: 'But hồng gỗ tím', day: `${year}-06-04`, type: 'FOUND', category: 2, location: 2,
    color: 'Xanh', hash: '0123456789axxxxx' });
  const [partial] = await data(await call('/matches/item/5', owner));
  assert.equal(partial.foundItem.id, 6);
  assert.deepEqual(partial.breakdown, { category: 0, text: 10, image: 17.2, location: 0, date: 8, color: 5, brand: 0, total: 40.2 });
  assert.ok(partial.reasons.includes('Có nhiều từ khóa mô tả trùng nhau'));
  assert.ok(partial.reasons.includes('Hình ảnh có nét tương đồng'));
});

test('matching is bounded; a limited search without hits does not claim there are none', async t => {
  const { call, accounts, item, queries } = fixture(t);
  accounts();
  for (let i = 1; i <= ownedMatchLimit + 2; i++) item(i);
  item(100, { type: 'FOUND', created: old });
  for (let i = 101; i <= 100 + candidateMatchLimit; i++) {
    item(i, { title: 'Sổ tay', type: 'FOUND', category: 2, location: 2, day: null });
  }
  assert.equal((await call('/matches/item/1', owner)).status, 503);
  assert.equal((await call('/matches/user', owner)).status, 503);
  assert.ok(queries.every(query => query.includes('LIMIT ?') || query.includes('WHERE id = ? AND user_id = ?')));

  for (let i = 101; i <= 100 + candidateMatchLimit; i++) item(i + candidateMatchLimit, { type: 'FOUND' });
  const result = await data(await call('/matches/user', owner));
  assert.equal(result.length, candidateMatchLimit);
  assert.ok(result.every(row => row.lostItem.id > 2 && row.foundItem.id > 100 + candidateMatchLimit));
  assert.equal(queries.filter(query => query.includes('WHERE type = ? AND status = ?')).length, 3);
});

test('public statistics preserve the raw aggregate contract and require no identity', async t => {
  const { call, accounts, item, authCalls } = fixture(t);
  const blank = await call('/statistics');
  assert.equal(blank.headers.get('cache-control'), 'no-store');
  const { updated_at: blankTimestamp, ...empty } = await blank.json();
  assert.ok(Number.isFinite(Date.parse(blankTimestamp)));
  assert.deepEqual(empty, {
    members: 0, total_posts: 0, returned_posts: 0, returned_post_rate: null, active_sessions: 0, window_seconds: 90,
  });
  accounts();
  item(1);
  item(2, { type: 'FOUND', status: 'RETURNED' });
  item(3, { type: 'FOUND', status: 'CLOSED' });
  item(4, { type: 'FOUND', status: 'RETURNED', hidden: 1 });
  item(5, { type: 'FOUND', status: 'RETURNED', deleted: stamp });
  item(6, { type: 'FOUND', locked: 1 });
  const response = await call('/statistics');
  assert.equal(response.status, 200);
  const { updated_at: _timestamp, ...stats } = await response.json();
  assert.deepEqual(stats, {
    members: 5, total_posts: 4, returned_posts: 1, returned_post_rate: 25, active_sessions: 0, window_seconds: 90,
  });
  assert.equal(authCalls(), 0);
  assert.equal(await call('/statistics/heartbeat'), undefined);
  assert.equal(await call('/statistics', null, 'POST'), undefined);
  assert.equal(await call('/matches/user', owner, 'POST'), undefined);
  assert.equal(await call('/admin/stats/export', admin), undefined);
});

test('heartbeat counts distinct anonymous sessions across requests and expires them after 90 seconds', async t => {
  const { call, sql, authCalls } = fixture(t);
  const start = 1_800_000_000_000;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const first = 'a'.repeat(32);
  const second = 'b'.repeat(32);
  const beat = async (session_id, count) => {
    const response = await call('/statistics/heartbeat', null, 'POST', { session_id });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { active_sessions: count, window_seconds: 90 });
  };
  await beat(first, 1);
  now += 9999;
  await beat(first, 1);
  assert.equal(sql.prepare('SELECT seen_at FROM site_presence').get().seen_at, start);
  now++;
  await beat(first, 1);
  assert.equal(sql.prepare('SELECT seen_at FROM site_presence').get().seen_at, now);
  await beat(second, 2);
  now = start + 99_999;
  assert.equal((await (await call('/statistics')).json()).active_sessions, 2);
  now++;
  assert.equal((await (await call('/statistics')).json()).active_sessions, 0);
  await beat(first, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM site_presence').get().n, 1);
  assert.equal(authCalls(), 0);
});

test('heartbeat rejects invalid or oversized input and does not admit new sessions past capacity', async t => {
  const { call, sql } = fixture(t);
  const now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const heartbeat = (body) => call('/statistics/heartbeat', null, 'POST', body);
  for (const input of [undefined, null, {}, { session_id: 'A'.repeat(32) },
    { session_id: `${'a'.repeat(31)}\n` }, { session_id: 'a'.repeat(32), padding: 'x'.repeat(128) }]) {
    const response = await heartbeat(input);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_session_id' });
  }
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM site_presence').get().n, 0);
  sql.prepare(`WITH RECURSIVE sequence(n) AS (
    VALUES(1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000
  ) INSERT INTO site_presence SELECT printf('%032x', n), ? FROM sequence`).run(now - 10_000);
  const full = await heartbeat({ session_id: 'a'.repeat(32) });
  assert.equal(full.status, 503);
  assert.deepEqual(await full.json(), { error: 'presence_capacity' });
  const existing = await heartbeat({ session_id: '1'.padStart(32, '0') });
  assert.equal(existing.status, 200);
  assert.equal((await existing.json()).active_sessions, 10000);
  assert.equal(sql.prepare('SELECT MAX(seen_at) AS last FROM site_presence').get().last, now);
});

test('public statistics uses a shared anonymous throttle and reports D1 failure without zeroes', async t => {
  const { call, sql } = fixture(t);
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  sql.exec("INSERT INTO rate_limits(key, window_start, hits) VALUES ('statistics:public', 1800000000, 100)");
  const blocked = await call('/statistics');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '1');
  assert.deepEqual(await blocked.json(), { error: 'statistics_busy' });
  const blockedHeartbeat = await call('/statistics/heartbeat', null, 'POST', { session_id: 'a'.repeat(32) });
  assert.equal(blockedHeartbeat.status, 429);
  assert.equal(blockedHeartbeat.headers.get('retry-after'), '1');
  assert.deepEqual(await blockedHeartbeat.json(), { error: 'statistics_busy' });
  sql.exec('DELETE FROM rate_limits; DROP TABLE users;');
  const unavailable = await call('/statistics');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'statistics_unavailable' });
});

test('admin totals and UTC monthly bins preserve Go scopes and ADMIN permission', async t => {
  const { db, accounts, item, sql } = fixture(t);
  accounts();
  sql.exec("UPDATE users SET firebase_uid = 'account-' || id WHERE id IN (10, 12, 13)");
  const worker = createWorker(async request => {
    const uid = request.headers.get('authorization');
    const email = ({ 'account-10': 'private-reporter@example.test', 'account-12': 'staff@example.test',
      'account-13': 'admin@example.test' })[uid];
    if (!email) throw new HttpError(401, 'INVALID_SESSION', 'Missing session');
    return { uid, email, authenticatedAt: 100 };
  });
  const call = (path, actor) => worker.fetch(new Request(`https://example.test/api/v1${path}`, {
    headers: actor ? { authorization: `account-${actor.id}` } : {},
  }), { DB: db, FIREBASE_PROJECT_ID: 'example-test' });
  item(1);
  item(2, { type: 'FOUND', status: 'RETURNED', hidden: 1, created: `${year}-01-31T20:00:00-05:00` });
  item(3, { type: 'FOUND', deleted: stamp });
  item(4, { created: old });
  item(5, { type: 'FOUND', created: `${year}-01-01T02:00:00+07:00` });
  item(6, { type: 'FOUND', status: 'CLOSED', created: `${year}-12-31T23:59:59.999Z` });
  sql.exec(`INSERT INTO claims(id, item_id, claimant_id, reason, status, deleted_at) VALUES
    (1, 1, 11, 'reason', 'PENDING', NULL), (2, 2, 10, 'reason', 'COMPLETED', NULL),
    (3, 4, 11, 'reason', 'PENDING', '${stamp}');`);
  for (const path of ['/admin/stats', '/admin/stats/monthly']) {
    assert.equal((await call(path)).status, 401);
    assert.equal((await call(path, owner)).status, 403);
    assert.equal((await call(path, staff)).status, 403);
  }
  assert.deepEqual(await data(await call('/admin/stats', admin)), {
    total_users: 5, total_lost_items: 2, total_found_items: 3, total_returned_items: 1, total_claims: 2, total_pending_claims: 1,
  });
  const bins = await data(await call('/admin/stats/monthly', admin));
  assert.deepEqual(bins, Array.from({ length: 12 }, (_, i) => ({ month: `T${i + 1}`, lost: i === 0 ? 1 : 0, found: i === 1 || i === 11 ? 1 : 0 })));
});

test('registered Worker routes keep public statistics anonymous and require persisted permissions for admin statistics', async t => {
  const { db, sql, accounts, item } = fixture(t);
  accounts();
  item(1);
  sql.exec("UPDATE users SET firebase_uid = 'staff-subject' WHERE id = 12");
  let verified = 0;
  const worker = createWorker(async request => {
    verified++;
    const authorization = request.headers.get('authorization');
    if (authorization === 'Bearer staff') return { uid: 'staff-subject', email: 'staff@example.test', authenticatedAt: 100, role: 'ADMIN' };
    if (authorization === 'Bearer owner') return { uid: 'private-firebase', email: 'private-reporter@example.test', authenticatedAt: 100 };
    throw new HttpError(401, 'INVALID_SESSION', 'Missing session');
  });
  const request = (path, authorization, method = 'GET', body) => worker.fetch(new Request(`https://example.test/api/v1${path}`, {
    method, headers: { ...(authorization ? { authorization } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), { DB: db, FIREBASE_PROJECT_ID: 'example-test' });

  const publicStats = await request('/statistics');
  assert.equal(publicStats.status, 200);
  assert.equal(publicStats.headers.get('cache-control'), 'no-store');
  const heartbeat = await request('/statistics/heartbeat', undefined, 'POST', { session_id: 'a'.repeat(32) });
  assert.equal(heartbeat.status, 200);
  assert.equal(heartbeat.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await heartbeat.json(), { active_sessions: 1, window_seconds: 90 });
  assert.equal((await request('/statistics/heartbeat', undefined, 'POST')).status, 400);
  assert.equal((await request('/statistics/heartbeat')).status, 404);
  assert.equal((await request('/statistics', undefined, 'POST')).status, 404);
  assert.equal(verified, 0);
  assert.equal((await request('/admin/stats', 'Bearer staff')).status, 403);
  const matches = await request('/matches/item/1', 'Bearer owner');
  assert.equal(matches.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await data(matches), []);
});
