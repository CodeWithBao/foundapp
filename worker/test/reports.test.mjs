import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { handleReports } from '../src/controllers/reports.ts';
import { createWorker } from '../src/index.ts';
import { failure, HttpError } from '../src/http.ts';

const reportsPath = '/api/v1/reports';
const adminReportsPath = '/api/v1/admin/reports';
const actors = new Map([
  [1, { id: 1, role: 'USER', auth_revoked_at: 0 }],
  [2, { id: 2, role: 'USER', auth_revoked_at: 0 }],
  [3, { id: 3, role: 'STAFF', auth_revoked_at: 0 }],
  [4, { id: 4, role: 'ADMIN', auth_revoked_at: 0 }],
]);

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sql.exec(`
    INSERT INTO users(id, name, email, phone, student_id, firebase_uid, role, status, created_at, updated_at) VALUES
      (1, 'Reporter One', 'one@example.test', '0912345678', 'S001', NULL, 'USER', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      (2, 'Reporter Two', 'two@example.test', NULL, 'S002', NULL, 'USER', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      (3, 'Staff Member', 'staff@example.test', NULL, NULL, NULL, 'STAFF', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      (4, 'Admin Member', 'admin@example.test', NULL, NULL, NULL, 'ADMIN', 'ACTIVE', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO categories(id, name, slug) VALUES (1, 'Other', 'other');
    INSERT INTO locations(id, name, code) VALUES (1, 'Campus', 'campus');
    INSERT INTO items(id, title, type, status, category_id, location_id, user_id, description, created_at, updated_at)
      VALUES (10, 'Blue phone', 'LOST', 'LOST', 1, 1, 1, 'A phone', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'),
             (11, 'Green bag', 'FOUND', 'FOUND', 1, 1, 2, 'A bag', '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z'),
             (12, 'Locked phone', 'LOST', 'LOST', 1, 1, 1, 'Locked', '2026-01-04T00:00:00Z', '2026-01-04T00:00:00Z');
    UPDATE items SET is_locked = 1 WHERE id = 12;
    INSERT INTO item_images(item_id, image_url, is_primary, sort_order) VALUES (10, '/uploads/phone', 1, 0);
  `);

  function prepare(query) {
    const statement = sql.prepare(query);
    const bind = (...values) => {
      const params = /\?\d/.test(query)
        ? [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
        : values;
      const execute = () => {
        const results = statement.all(...params);
        const changes = sql.prepare('SELECT changes() AS count').get().count;
        return { success: true, results, meta: { changes } };
      };
      return {
        execute,
        first: async () => statement.get(...params) ?? null,
        all: async () => ({ success: true, results: statement.all(...params), meta: { changes: 0 } }),
      };
    };
    return { ...bind(), bind };
  }
  const db = {
    prepare,
    async batch(statements) {
      sql.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(statement => statement.execute());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };

  async function request(method, path, actorId, body, options = {}) {
    const url = new URL(path, 'https://unifind.test');
    const headers = new Headers(options.headers);
    let requestBody;
    if (body !== undefined) {
      requestBody = JSON.stringify(body);
      headers.set('content-type', 'application/json');
    }
    const actor = actors.get(actorId);
    const authenticate = async () => {
      if (!actor) throw new HttpError(401, 'UNAUTHENTICATED', 'Unauthorized');
      return { ...actor, ...options.actorSnapshot };
    };
    try {
      return await handleReports(new Request(url, { method, headers, body: requestBody }), url.pathname, db, authenticate);
    } catch (error) {
      if (error instanceof HttpError) return failure(error);
      throw error;
    }
  }

  return { db, sql, request };
}

async function data(response, status = 200, error) {
  assert.ok(response, 'expected a response');
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  if (error !== undefined) assert.equal(body.error, error);
  if (status >= 400) return body;
  assert.equal(body.success, true);
  return body.data;
}

const submit = (request, actorId, postId = 10, extra = {}) => request('POST', reportsPath, actorId,
  { post_id: postId, reason: 'Nội dung không phù hợp', description: 'Mô tả báo cáo', ...extra });

const audit = sql => sql.prepare(`SELECT user_id, user_name, action, entity, entity_id, description
  FROM audit_logs ORDER BY id`).all().map(row => ({ ...row }));

function assertPrivateUser(user) {
  for (const key of ['firebase_uid', 'google_sub', 'password_hash', 'auth_revoked_at', 'session_version', 'deleted_at']) {
    assert.equal(Object.hasOwn(user, key), false, key);
  }
}

test('report creation authenticates the actor, validates the item, and prevents duplicate reports', async t => {
  const { request, sql } = fixture(t);
  await data(await submit(request, 0), 401, 'UNAUTHENTICATED');
  await data(await submit(request, 1, 999), 404, 'ITEM_NOT_FOUND');
  const created = await data(await submit(request, 1), 201);
  assert.equal(created.reporter_id, 1);
  await data(await submit(request, 1, 10, { reporter_id: 2 }), 400, 'INVALID_REQUEST');
  await data(await submit(request, 1), 409, 'REPORT_DUPLICATE');
  assert.equal(sql.prepare('SELECT reporter_id FROM reports WHERE post_id = 10').get().reporter_id, 1);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM reports').get().count, 1);
});

test('create returns only the submission and cannot leak target or admin data', async t => {
  const { request } = fixture(t);
  const first = await data(await submit(request, 1), 201);
  await data(await request('PUT', `${adminReportsPath}/${first.id}/status`, 4,
    { status: 'REVIEWING', admin_note: 'private moderation note' }));

  const created = await data(await submit(request, 2), 201);
  assert.deepEqual(created, {
    id: created.id, post_id: 10, reporter_id: 2, reason: 'Nội dung không phù hợp', description: 'Mô tả báo cáo',
    status: 'PENDING', created_at: created.created_at, updated_at: created.updated_at,
  });
  assert.ok(Number.isSafeInteger(created.id));
  assert.ok(Number.isFinite(Date.parse(created.created_at)));
  assert.ok(Number.isFinite(Date.parse(created.updated_at)));
});

test('create uses item visibility and does not reveal duplicates for inaccessible posts', async t => {
  const { request, sql } = fixture(t);
  await data(await submit(request, 2), 201);
  sql.exec(`UPDATE items SET is_hidden = 1 WHERE id = 10;
    UPDATE items SET deleted_at = '2026-01-06T00:00:00Z' WHERE id = 11`);
  const inaccessible = await data(await submit(request, 2), 404, 'ITEM_NOT_FOUND');
  assert.deepEqual(inaccessible, await data(await submit(request, 2, 999), 404, 'ITEM_NOT_FOUND'));
  await data(await submit(request, 4, 11), 404, 'ITEM_NOT_FOUND');
  for (const actor of [1, 3, 4]) await data(await submit(request, actor), 201);
  assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM reports').get().count, 4);
});

test('report creation rejects malformed payloads and safely handles a concurrent duplicate', async t => {
  const { request, sql } = fixture(t);
  for (const [body, status] of [
    [{ post_id: '10', reason: 'x' }, 400],
    [{ post_id: 10, reason: '' }, 400],
    [{ post_id: 10, reason: 'x', unknown: true }, 400],
    [{ post_id: 10, reason: 'x'.repeat(256) }, 400],
  ]) {
    await data(await request('POST', reportsPath, 1, body), status, 'INVALID_REQUEST');
  }
  const [first, second] = await Promise.all([submit(request, 1), submit(request, 1)]);
  assert.deepEqual([first.status, second.status].sort(), [201, 409]);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM reports').get().count, 1);
});

test('admin report listing requires content moderation permission, filters, paginates, and redacts credentials', async t => {
  const { request } = fixture(t);
  await data(await request('GET', adminReportsPath, 0), 401, 'UNAUTHENTICATED');
  for (const actor of [1, 2, 3]) await data(await request('GET', adminReportsPath, actor), 403, 'FORBIDDEN');
  await data(await submit(request, 1, 10), 201);
  await data(await submit(request, 2, 11), 201);
  const page = await data(await request('GET', `${adminReportsPath}?limit=1&page=1`, 4));
  assert.deepEqual([page.total, page.page, page.limit, page.reports.length], [2, 1, 1, 1]);
  const report = page.reports[0];
  assert.equal(report.post_total_reports, 1);
  assert.equal(report.item.title, 'Green bag');
  assert.equal(report.reporter.name, 'Reporter Two');
  assertPrivateUser(report.reporter);
  assertPrivateUser(report.item.user);
  for (const query of ['page=0', 'limit=101', 'status=BOGUS', 'reason=' + encodeURIComponent('x'.repeat(256))]) {
    await data(await request('GET', `${adminReportsPath}?${query}`, 4), 400, 'INVALID_REQUEST');
  }
});

test('status update is admin-only, allowlisted, and reports missing rows', async t => {
  const { request, sql } = fixture(t);
  const created = await data(await submit(request, 1), 201);
  await data(await request('PUT', `${adminReportsPath}/${created.id}/status`, 3,
    { status: 'REVIEWING', admin_note: 'review' }), 403, 'FORBIDDEN');
  await data(await request('PUT', `${adminReportsPath}/${created.id}/status`, 4,
    { status: 'BOGUS', admin_note: '' }), 400, 'INVALID_REQUEST');
  await data(await request('PUT', `${adminReportsPath}/999/status`, 4,
    { status: 'REVIEWING', admin_note: '' }), 404, 'REPORT_NOT_FOUND');
  await data(await request('PUT', `${adminReportsPath}/${created.id}/status`, 4,
    { status: 'REVIEWING', admin_note: 'review' }));
  assert.equal(sql.prepare('SELECT status FROM reports WHERE id = ?').get(created.id).status, 'REVIEWING');
  assert.deepEqual(audit(sql), [{ user_id: 4, user_name: 'Admin Member', action: 'REPORT_STATUS_UPDATED',
    entity: 'REPORT', entity_id: created.id, description: 'REPORT_STATUS_UPDATED; post #10; status PENDING -> REVIEWING' }]);
});

test('hide and unhide atomically resolve the report and preserve item state', async t => {
  const { request, sql } = fixture(t);
  const created = await data(await submit(request, 1), 201);
  await data(await request('PUT', `${adminReportsPath}/${created.id}/hide`, 4,
    { is_hidden: true, reason: 'vi phạm' }));
  assert.deepEqual({ ...sql.prepare('SELECT is_hidden, deleted_at FROM items WHERE id = 10').get() }, { is_hidden: 1, deleted_at: null });
  assert.equal(sql.prepare('SELECT status, admin_note, handled_by FROM reports WHERE id = ?').get(created.id).status, 'RESOLVED');
  await data(await request('PUT', `${adminReportsPath}/${created.id}/hide`, 4,
    { is_hidden: false, reason: '' }));
  assert.equal(sql.prepare('SELECT is_hidden FROM items WHERE id = 10').get().is_hidden, 0);
  assert.deepEqual(audit(sql).map(({ user_id, entity_id, action }) => [user_id, entity_id, action]), [
    [4, created.id, 'REPORT_POST_HIDDEN'], [4, created.id, 'REPORT_POST_UNHIDDEN'],
  ]);
  assert.ok(audit(sql).every(row => !row.description.includes('vi phạm')));
});

test('delete soft-deletes eligible items and resolves the report in one transaction', async t => {
  const { request, sql } = fixture(t);
  const created = await data(await submit(request, 1), 201);
  await data(await request('DELETE', `${adminReportsPath}/${created.id}/post`, 4));
  assert.ok(sql.prepare('SELECT deleted_at FROM items WHERE id = 10').get().deleted_at);
  assert.equal(sql.prepare('SELECT status FROM reports WHERE id = ?').get(created.id).status, 'RESOLVED');
  await data(await request('DELETE', `${adminReportsPath}/${created.id}/post`, 4), 404, 'ITEM_NOT_FOUND');
  assert.deepEqual(audit(sql).map(({ user_id, entity_id, action }) => [user_id, entity_id, action]), [
    [4, created.id, 'REPORT_POST_DELETED'],
  ]);
});

test('delete rejects locked or recorded items and leaves report/item untouched', async t => {
  const { request, sql } = fixture(t);
  const locked = await data(await submit(request, 1, 12), 201);
  await data(await request('DELETE', `${adminReportsPath}/${locked.id}/post`, 4), 409, 'ITEM_CONFLICT');
  assert.deepEqual({ ...sql.prepare('SELECT deleted_at FROM items WHERE id = 12').get() }, { deleted_at: null });
  assert.equal(sql.prepare('SELECT status FROM reports WHERE id = ?').get(locked.id).status, 'PENDING');

  const recorded = await data(await submit(request, 2, 11), 201);
  sql.prepare("INSERT INTO claims(item_id, claimant_id, reason, status) VALUES (11, 1, 'proof', 'PENDING')").run();
  await data(await request('DELETE', `${adminReportsPath}/${recorded.id}/post`, 4), 409, 'ITEM_CONFLICT');
  assert.deepEqual({ ...sql.prepare('SELECT deleted_at FROM items WHERE id = 11').get() }, { deleted_at: null });
  assert.equal(sql.prepare('SELECT status FROM reports WHERE id = ?').get(recorded.id).status, 'PENDING');
});

test('writes reject stale actor snapshots without changing the report, post, or audit', async t => {
  const { request, sql } = fixture(t);
  const report = await data(await submit(request, 1), 201);
  const beforeItem = sql.prepare('SELECT * FROM items WHERE id = 10').get();
  const beforeReport = sql.prepare('SELECT * FROM reports WHERE id = ?').get(report.id);
  const moderation = [
    ['PUT', 'status', { status: 'REVIEWING' }],
    ['PUT', 'hide', { is_hidden: true }],
    ['DELETE', 'post'],
  ];
  for (const [state, status, code] of [
    ["role = 'STAFF'", 403, 'FORBIDDEN'],
    ['auth_revoked_at = 10', 401, 'INVALID_SESSION'],
    ["status = 'BANNED'", 401, 'INVALID_SESSION'],
    ["deleted_at = '2026-01-05T00:00:00Z'", 401, 'INVALID_SESSION'],
  ]) {
    // The request adapter still returns the pre-change authenticated actor.
    sql.exec(`UPDATE users SET role = 'ADMIN', status = 'ACTIVE', auth_revoked_at = 0, deleted_at = NULL WHERE id = 4;
      UPDATE users SET ${state} WHERE id = 4`);
    for (const [method, route, body] of moderation) {
      await data(await request(method, `${adminReportsPath}/${report.id}/${route}`, 4, body), status, code);
    }
    await data(await submit(request, 4), status, code);
  }
  assert.deepEqual(sql.prepare('SELECT * FROM items WHERE id = 10').get(), beforeItem);
  assert.deepEqual(sql.prepare('SELECT * FROM reports WHERE id = ?').get(report.id), beforeReport);
  assert.deepEqual(audit(sql), []);
  assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM reports').get().count, 1);

  sql.exec('UPDATE users SET deleted_at = NULL, auth_revoked_at = 10 WHERE id = 4');
  await data(await request('PUT', `${adminReportsPath}/${report.id}/status`, 4, { status: 'REVIEWING' },
    { actorSnapshot: { auth_revoked_at: 10 } }));
  assert.equal(audit(sql).length, 1);
});

test('a suppressed create rolls back even if the failed statement has trigger side effects', async t => {
  const { request, sql } = fixture(t);
  sql.exec(`CREATE TRIGGER suppress_report_insert BEFORE INSERT ON reports BEGIN
    UPDATE items SET is_hidden = 1 WHERE id = NEW.post_id;
    SELECT RAISE(IGNORE);
  END`);
  await assert.rejects(submit(request, 2), /report_write:INCOMPLETE/);
  assert.equal(sql.prepare('SELECT is_hidden FROM items WHERE id = 10').get().is_hidden, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM reports').get().count, 0);
});

test('moderation rolls back the audit, report, and post if any write is suppressed or fails', async t => {
  for (const [name, method, route, body, trigger, raise = 'IGNORE'] of [
    ['status report write', 'PUT', 'status', { status: 'REVIEWING' }, 'UPDATE ON reports'],
    ['hide audit write', 'PUT', 'hide', { is_hidden: true }, 'INSERT ON audit_logs'],
    ['hide item write', 'PUT', 'hide', { is_hidden: true }, 'UPDATE OF is_hidden ON items'],
    ['delete report write', 'DELETE', 'post', undefined, 'UPDATE ON reports'],
    ['delete item write', 'DELETE', 'post', undefined, 'UPDATE OF deleted_at ON items'],
    ['delete hard failure', 'DELETE', 'post', undefined, 'UPDATE OF deleted_at ON items', "ABORT, 'test failure'"],
  ]) {
    await t.test(name, async t => {
      const { request, sql } = fixture(t);
      const report = await data(await submit(request, 1), 201);
      const beforeItem = sql.prepare('SELECT * FROM items WHERE id = 10').get();
      const beforeReport = sql.prepare('SELECT * FROM reports WHERE id = ?').get(report.id);
      sql.exec(`CREATE TRIGGER suppress_write BEFORE ${trigger} BEGIN SELECT RAISE(${raise}); END`);
      await assert.rejects(request(method, `${adminReportsPath}/${report.id}/${route}`, 4, body),
        raise === 'IGNORE' ? /report_write:INCOMPLETE/ : /test failure/);
      assert.deepEqual(sql.prepare('SELECT * FROM items WHERE id = 10').get(), beforeItem);
      assert.deepEqual(sql.prepare('SELECT * FROM reports WHERE id = ?').get(report.id), beforeReport);
      assert.deepEqual(audit(sql), []);
    });
  }
});

test('Worker dispatches report routes through the persisted account and does not trust token role claims', async t => {
  const { db, sql } = fixture(t);
  sql.prepare("UPDATE users SET firebase_uid = 'admin-uid' WHERE id = 4").run();
  const worker = createWorker(async request => {
    if (request.headers.get('authorization') === 'Bearer admin') {
      return { uid: 'admin-uid', email: 'admin@example.test', authenticatedAt: 100, role: 'USER' };
    }
    throw new HttpError(401, 'INVALID_SESSION', 'Rejected session');
  });
  const response = await worker.fetch(new Request('https://example.test/api/v1/admin/reports', {
    headers: { authorization: 'Bearer admin' },
  }), { DB: db, FIREBASE_PROJECT_ID: 'example-test' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).success, true);
  sql.prepare("UPDATE users SET role = 'USER' WHERE id = 4").run();
  const denied = await worker.fetch(new Request('https://example.test/api/v1/admin/reports', {
    headers: { authorization: 'Bearer admin' },
  }), { DB: db, FIREBASE_PROJECT_ID: 'example-test' });
  assert.equal(denied.status, 403);
});

test('local D1 serializes duplicate submissions and rolls back a suppressed moderation write', async t => {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response() } }', d1Databases: { DB: 'reports-test' },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DB');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    const queries = unstable_splitSqlQuery(readFileSync(new URL(file, migrations), 'utf8'));
    await db.batch(queries.map(query => db.prepare(query)));
  }
  await db.batch([
    db.prepare(`INSERT INTO users (id, name, email, firebase_uid, role) VALUES
      (1, 'Reporter', 'reporter@example.test', 'reporter', 'USER'),
      (4, 'Administrator', 'moderator@example.test', 'moderator', 'ADMIN')`),
    db.prepare("INSERT INTO categories (id, name, slug) VALUES (1, 'Other', 'other')"),
    db.prepare("INSERT INTO locations (id, name, code) VALUES (1, 'Campus', 'campus')"),
    db.prepare(`INSERT INTO items (id, title, type, status, category_id, location_id, user_id)
      VALUES (10, 'Local post', 'LOST', 'LOST', 1, 1, 1)`),
  ]);
  const worker = createWorker(async request => {
    const uid = request.headers.get('authorization').replace('Bearer ', '');
    return { uid, email: `${uid}@example.test`, authenticatedAt: 100 };
  });
  const request = (method, path, uid, payload) => worker.fetch(new Request(`https://unifind.test${path}`, {
    method, headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json' }, body: JSON.stringify(payload),
  }), { DB: db, FIREBASE_PROJECT_ID: 'example-test' });
  const replies = await Promise.all([submit(request, 'reporter'), submit(request, 'reporter')]);
  await data(replies.find(reply => reply.status !== 201), 409, 'REPORT_DUPLICATE');
  const report = await data(replies.find(reply => reply.status === 201), 201);
  const hide = () => request('PUT', `${adminReportsPath}/${report.id}/hide`, 'moderator', { is_hidden: true });
  const scalar = query => db.prepare(query).first('value');

  await db.prepare(`CREATE TRIGGER suppress_item BEFORE UPDATE OF is_hidden ON items
    BEGIN SELECT RAISE(IGNORE); END`).run();
  await data(await hide(), 503, 'SERVICE_UNAVAILABLE');
  assert.equal(await scalar('SELECT COUNT(*) AS value FROM audit_logs'), 0);
  assert.equal(await scalar('SELECT status AS value FROM reports'), 'PENDING');
  assert.equal(await scalar('SELECT is_hidden AS value FROM items'), 0);
  await db.prepare('DROP TRIGGER suppress_item').run();
  await data(await hide());
  assert.equal(await scalar('SELECT COUNT(*) AS value FROM audit_logs'), 1);
  assert.equal(await scalar('SELECT status AS value FROM reports'), 'RESOLVED');
  assert.equal(await scalar('SELECT is_hidden AS value FROM items'), 1);
});
