import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleAdmin } from '../src/controllers/admin.ts';
import { failure, HttpError } from '../src/http.ts';
import { requireAccount } from '../src/services/accounts.ts';

const admin = '/api/v1/admin';
const migrations = new URL('../migrations/', import.meta.url);
const time = '2026-01-10T12:30:00.000Z';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  for (const migration of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO users (id, name, email, firebase_uid, google_sub, role, status, student_id, created_at, updated_at) VALUES
    (1, 'Admin One', 'admin@example.org', 'admin-uid', 'private-admin', 'ADMIN', 'ACTIVE', NULL, '2026-01-01T00:00:00.000Z', '${time}'),
    (2, 'Staff Member', 'staff@example.org', 'staff-uid', NULL, 'STAFF', 'ACTIVE', NULL, '${time}', '${time}'),
    (3, 'Nguyễn 100%_[]*!?', 'member@example.org', 'member-uid', 'private-member', 'USER', 'ACTIVE', 'SV001', '${time}', '${time}'),
    (4, 'Archived', 'archived@example.org', NULL, NULL, 'USER', 'ACTIVE', NULL, '${time}', '${time}'),
    (5, 'Inactive', 'inactive@example.org', NULL, NULL, 'USER', 'INACTIVE', 'SV002', '2026-01-11T00:00:00.000Z', '${time}');
    UPDATE users SET deleted_at = '${time}', deleted_by = 1, delete_reason = 'retained' WHERE id = 4;
    UPDATE users SET tracking_started_at = '${time}', last_login_at = '${time}' WHERE id = 3;
    UPDATE users SET tracking_started_at = '${time}' WHERE id = 5;`);
  let beforeBatch;
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const withBindings = (values) => {
        assert.ok(values.length <= 100, 'D1 bind limit');
        // Node SQLite binds numbered placeholders by name, unlike D1.
        const params = /\?\d/.test(query) ? [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))] : values;
        const execute = () => !stmt.columns().length
          ? { results: [], meta: { changes: stmt.run(...params).changes } }
          : { results: stmt.all(...params), meta: { changes: 0 } };
        return { execute, first: async (key) => {
          const result = stmt.get(...params);
          return key === undefined ? result ?? null : result?.[key] ?? null;
        }, all: async () => execute() };
      };
      return { ...withBindings([]), bind: (...values) => withBindings(values) };
    },
    async batch(statements) {
      const hook = beforeBatch;
      beforeBatch = undefined;
      hook?.();
      sql.exec('BEGIN IMMEDIATE');
      try {
        const result = statements.map(statement => statement.execute());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const authorize = async (id = 1) => {
    const actor = sql.prepare('SELECT id, role, status, deleted_at, auth_revoked_at FROM users WHERE id = ?').get(id);
    if (!actor || actor.status !== 'ACTIVE' || actor.deleted_at) throw new HttpError(401, 'UNAUTHENTICATED', 'Unauthorized');
    return actor;
  };
  async function request(method, path, options = {}) {
    const url = new URL(`${admin}${path}`, 'https://unifind.test');
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers = new Headers(options.headers);
    if (body !== undefined) headers.set('content-type', 'application/json');
    try {
      return await handleAdmin(new Request(url, { method, headers, body }), url.pathname, db,
        options.authenticate ?? (() => authorize(options.actor)));
    } catch (error) {
      assert.ok(error instanceof HttpError || options.expectDbFailure, String(error));
      return failure(error instanceof HttpError ? error : new HttpError(503, 'SERVICE_UNAVAILABLE', 'Temporarily unavailable'));
    }
  }
  return { db, sql, request, authorize, beforeNextBatch: (hook) => { beforeBatch = hook; } };
}

async function data(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.success, true);
  return body.data;
}

function users(request, filters = {}) {
  return request('GET', `/users?${new URLSearchParams(filters)}`).then(data);
}

function seedItems(sql, utcYear = new Date().getUTCFullYear()) {
  sql.exec(`INSERT INTO categories (id, name, slug) VALUES (1, 'Other', 'other');
    INSERT INTO locations (id, name, code) VALUES (1, 'Campus', 'campus');
    INSERT INTO items (id, title, type, status, user_id, category_id, location_id, created_at, deleted_at) VALUES
      (1, 'Lost', 'LOST', 'LOST', 3, 1, 1, '${utcYear}-01-01T00:00:00.000Z', NULL),
      (2, 'Returned', 'FOUND', 'RETURNED', 3, 1, 1, '${utcYear}-12-01T00:00:00.000Z', NULL),
      (3, 'Deleted', 'FOUND', 'FOUND', 4, 1, 1, '${utcYear}-01-01T00:00:00.000Z', '${time}'),
      (4, 'Prior year', 'LOST', 'LOST', 3, 1, 1, '${utcYear - 1}-12-31T23:59:59.999Z', NULL);`);
}

test('admin routes authenticate and keep STAFF and USER out', async t => {
  const { request } = fixture(t);
  for (const [method, path] of [
    ['GET', '/users'], ['GET', '/users/3'], ['GET', '/audit-logs'], ['GET', '/users/3/audit-logs'],
    ['GET', '/stats'], ['GET', '/stats/monthly'], ['PATCH', '/users/3/role'], ['PATCH', '/users/3/status'],
    ['PUT', '/users/3/status'], ['PUT', '/users/3/reset-password'], ['DELETE', '/users/3'],
    ['DELETE', '/users/4/permanent'], ['POST', '/users/4/restore'], ['POST', '/users/bulk-archive'],
  ]) {
    assert.equal((await request(method, path, { actor: 0 })).status, 401, `${method} ${path}`);
    for (const actor of [2, 3]) assert.equal((await request(method, path, { actor })).status, 403, `${method} ${path}`);
  }
  assert.equal((await request('PUT', '/users/3/reset-password')).status, 410);
  for (const [method, path] of [['POST', '/users/3'], ['DELETE', '/users/4/purge'], ['POST', '/users/4/permanent']]) {
    assert.equal(await request(method, path, { authenticate: () => assert.fail('must not authorize unmatched paths') }), undefined);
  }
});

test('user list is paginated and allowlisted, with literal Unicode search, date, role, status and activity filters', async t => {
  const { request, sql } = fixture(t);
  sql.prepare('UPDATE users SET last_active_at = ? WHERE id = 3').run(new Date(Date.now() - 100 * 86_400_000).toISOString());
  sql.prepare('UPDATE users SET last_active_at = ? WHERE id = 5').run(new Date(Date.now() - 5 * 86_400_000).toISOString());
  sql.prepare('UPDATE users SET last_login_at = ?, last_active_at = ? WHERE id = 2').run(time, time);
  const first = await users(request, { limit: 2 });
  assert.deepEqual([first.total, first.page, first.limit], [4, 1, 2]);
  assert.deepEqual(first.users.map(user => user.id), [5, 3]);
  assert.deepEqual((await users(request, { limit: 2, page: 2 })).users.map(user => user.id), [2, 1]);
  assert.deepEqual(await users(request, { limit: 2, page: 3 }), { users: [], total: 4, page: 3, limit: 2 });
  assert.deepEqual(Object.keys(first.users[1]).sort(), [
    'auth_provider', 'avatar', 'avatar_url', 'created_at', 'delete_reason', 'deleted_at', 'deleted_by', 'email', 'id',
    'last_active_at', 'last_login_at', 'login_state', 'name', 'phone', 'role', 'status', 'student_id', 'tracking_started_at', 'updated_at',
  ]);
  for (const [filter, ids] of [
    [{ search: '  NGUYỄN  ' }, [3]], [{ search: 'SV001' }, [3]], [{ search: ' STAFF@EXAMPLE.ORG ' }, [2]],
    [{ search: '%_[]*!?' }, [3]], [{ search: '[' }, [3]], [{ search: "%' OR 1=1 --" }, []],
    [{ role: 'STAFF' }, [2]], [{ status: 'ACTIVE' }, [3, 2, 1]], [{ status: 'DELETED' }, [4]],
    [{ status: 'INACTIVE' }, [5]], [{ login_state: 'never' }, [5]], [{ login_state: 'unknown' }, [2, 1]],
    [{ login_state: 'logged_in' }, [3]], [{ inactivity_days: 90 }, [3]], [{ active_within_days: 30 }, [5]],
    [{ created_from: '2026-01-10', created_to: '2026-01-10' }, [3, 2]],
    [{ created_from: '2026-01-10T19:30:00+07:00', created_to: '2026-01-11T00:00:00Z' }, [3, 2]],
    [{ active_from: '2026-01-10', active_to: '2026-01-10' }, []], // legacy activity without tracking does not count
    [{ sort: 'created_asc' }, [1, 2, 3, 5]], [{ sort: 'last_active_desc' }, [5, 3, 2, 1]],
  ]) {
    const result = await users(request, filter);
    assert.equal(result.total, ids.length, JSON.stringify(filter));
    assert.deepEqual(result.users.map(user => user.id), ids, JSON.stringify(filter));
  }
  const [archived] = (await users(request, { status: 'DELETED' })).users;
  assert.deepEqual([archived.status, archived.deleted_by, archived.delete_reason], ['DELETED', 1, 'retained']);
  for (const query of [
    'page=0', 'page=1000001', 'page=1e2', 'limit=101', 'limit=-1', 'role=staff', 'status=all', 'sort=bogus',
    'login_state=legacy', 'active_within_days=7', 'active_within_days=30&inactivity_days=90',
    'created_from=2026-02-30', 'created_from=2026-01-02&created_to=2026-01-01', 'active_to=today',
    'active_from=2026-01-11T00:00:00Z&active_to=2026-01-11T00:00:00Z', 'search=%ZZ', 'search=%00',
    new URLSearchParams({ search: 'ễ'.repeat(101) }).toString(),
  ]) assert.equal((await request('GET', `/users?${query}`)).status, 400, query);
});

test('detail counts retained references, audit history filters by USER target, and stats exclude soft deletions', async t => {
  const { sql, request } = fixture(t);
  seedItems(sql);
  sql.exec(`INSERT INTO support_tickets (id, user_id, status) VALUES ('ticket', 1, 'OPEN');
    INSERT INTO support_ticket_messages (id, ticket_id, sender_id, text) VALUES (1, 'ticket', 4, 'history');
    INSERT INTO claims (id, item_id, claimant_id, reviewed_by, reason, status, deleted_at) VALUES
      (1, 1, 4, 2, 'Mine', 'PENDING', NULL), (2, 1, 4, 2, 'Old', 'PENDING', '${time}');
    INSERT INTO claim_evidences (claim_id, image_url) VALUES (2, '/example');
    INSERT INTO audit_logs (id, user_id, action, entity, entity_id, created_at) VALUES
      (1, 1, 'ARCHIVE_USER', 'USER', 4, '${time}'), (2, 1, 'UPDATE_ITEM', 'ITEM', 4, '${time}'),
      (3, 1, 'UPDATE_USER_ROLE', 'USER', 4, '${time}');`);
  const detail = await data(await request('GET', '/users/4'));
  assert.equal(detail.user.status, 'DELETED');
  assert.equal(detail.dependencies.items, 1, 'archived item counts');
  assert.equal(detail.dependencies.claims, 2, 'archived claim counts');
  assert.equal(detail.dependencies.claim_evidences, 1);
  assert.equal(detail.dependencies.support_ticket_messages, 1, 'sender on another account ticket counts');
  assert.equal(detail.dependencies.audit_actor_references, 0, 'history targets do not count as actor dependencies');
  assert.equal(detail.can_permanently_delete, false);
  assert.deepEqual(detail.permanent_delete_blockers, ['claim_evidences', 'claims', 'items', 'support_ticket_messages']);
  const actor = await data(await request('GET', '/users/1'));
  assert.equal(actor.dependencies.audit_actor_references, 3);
  assert.equal(actor.dependencies.account_archive_actor_references, 1);
  assert.equal(actor.permanent_delete_blockers[0], 'account_not_archived');
  for (const id of ['0', '4294967296', '1e2', '-1']) assert.equal((await request('GET', `/users/${id}`)).status, 400);
  assert.equal((await request('GET', '/users/999')).status, 404);
  sql.exec(`UPDATE users SET deleted_at = '${time}' WHERE id = 5`);
  const noDependencies = await data(await request('GET', '/users/5'));
  assert.equal(noDependencies.can_permanently_delete, true);
  assert.deepEqual(noDependencies.permanent_delete_blockers, []);

  const userAudit = await data(await request('GET', '/users/4/audit-logs?page=2&limit=1'));
  assert.deepEqual([userAudit.total, userAudit.page, userAudit.limit, userAudit.logs[0].id], [2, 2, 1, 1]);
  assert.deepEqual((await data(await request('GET', '/audit-logs'))).logs.map(log => log.id), [3, 2, 1]);
  assert.deepEqual(await data(await request('GET', '/users/999/audit-logs')), { logs: [], total: 0, page: 1, limit: 20 });
  assert.equal((await request('GET', '/audit-logs?limit=0')).status, 400);
  assert.deepEqual(await data(await request('GET', '/stats')), {
    total_users: 3, total_lost_items: 2, total_found_items: 1, total_returned_items: 1, total_claims: 1, total_pending_claims: 1,
  });
  const monthly = await data(await request('GET', '/stats/monthly'));
  assert.equal(monthly.length, 12);
  assert.deepEqual([monthly[0], monthly[1], monthly[11]], [
    { month: 'T1', lost: 1, found: 0 }, { month: 'T2', lost: 0, found: 0 }, { month: 'T12', lost: 0, found: 1 },
  ]);
});

test('role and status writes emit before/after audits, revoke Firebase sessions, and validate requests', async t => {
  const { db, sql, request, authorize } = fixture(t);
  const start = Math.floor(Date.now() / 1000);
  const first = await data(await request('PATCH', '/users/3/role', {
    body: { role: 'STAFF', status: 'BANNED', reason: ' staff appointment ' }, headers: { 'cf-connecting-ip': '2001:db8::1' },
    authenticate: async () => { const { id, role } = await authorize(); return { id, role }; },
  }));
  assert.deepEqual([first.user.role, first.user.status], ['STAFF', 'ACTIVE']);
  assert.ok(!Object.hasOwn(first.user, 'auth_revoked_at'));
  const readEpoch = () => sql.prepare('SELECT auth_revoked_at FROM users WHERE id = 3').get().auth_revoked_at;
  const roleEpoch = readEpoch();
  assert.ok(roleEpoch >= start);
  const identity = { uid: 'member-uid', email: 'member@example.org', authenticatedAt: roleEpoch };
  await assert.rejects(requireAccount(db, identity), error => error.status === 401);
  assert.equal((await requireAccount(db, { ...identity, authenticatedAt: roleEpoch + 1 })).role, 'STAFF');

  const status = await data(await request('PATCH', '/users/3/status', { body: { status: 'INACTIVE', reason: 'access review' } }));
  assert.deepEqual([status.user.role, status.user.status], ['STAFF', 'INACTIVE']);
  assert.ok(readEpoch() > roleEpoch);
  const legacy = await data(await request('PUT', '/users/3/status', { body: { status: 'ACTIVE', role: 'USER' } }));
  assert.deepEqual([legacy.user.role, legacy.user.status], ['USER', 'ACTIVE']);
  await assert.rejects(requireAccount(db, { ...identity, authenticatedAt: roleEpoch + 1 }), error => error.status === 401);

  for (const [path, body] of [
    ['/users/3/status', { status: 'DELETED' }], ['/users/3/status', { status: 'ACTIVE', role: 'ADMIN' }],
    ['/users/3/role', { role: 'admin' }], ['/users/3/role', { role: 'ADMIN', reason: {} }],
    ['/users/3/role', { role: 'ADMIN', reason: 'ế'.repeat(1001) }],
  ]) assert.equal((await request('PATCH', path, { body })).status, 400);
  assert.equal((await request('PATCH', '/users/3/role', { body: { role: 'STAFF', reason: 'a'.repeat(65_536) } })).status, 413);
  assert.deepEqual((await data(await request('GET', '/users/3/audit-logs'))).logs.map(log => [log.action, log.description, log.ip_address]), [
    ['UPDATE_USER_STATUS', 'UPDATE_USER_STATUS user #3; status INACTIVE -> ACTIVE; role STAFF -> USER', ''],
    ['UPDATE_USER_STATUS', 'UPDATE_USER_STATUS user #3; status ACTIVE -> INACTIVE; role STAFF -> STAFF; reason: access review', ''],
    ['UPDATE_USER_ROLE', 'UPDATE_USER_ROLE user #3; status ACTIVE -> ACTIVE; role USER -> STAFF; reason: staff appointment', '2001:db8::1'],
  ]);
});

test('mutations reject self-demotion and disabling, archived targets, stale admins, and racing cross-demotions', async t => {
  const { sql, request, beforeNextBatch } = fixture(t);
  const changeRole = (target, role, options = {}) => request('PATCH', `/users/${target}/role`, { ...options, body: { role } });
  const changeStatus = (target, status) => request('PATCH', `/users/${target}/status`, { body: { status } });
  assert.equal((await changeRole(1, 'USER')).status, 403);
  assert.equal((await changeStatus(1, 'BANNED')).status, 403);
  assert.equal((await changeRole(4, 'STAFF')).status, 409);
  assert.equal((await changeStatus(4, 'ACTIVE')).status, 409);
  assert.equal((await changeRole(999, 'STAFF')).status, 404);
  beforeNextBatch(() => sql.exec('UPDATE users SET auth_revoked_at = auth_revoked_at + 1 WHERE id = 1'));
  assert.equal((await changeRole(3, 'STAFF')).status, 401, 'approval cannot outlive its observed Firebase epoch');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n, 0);

  sql.exec("UPDATE users SET role = 'ADMIN' WHERE id = 2");
  const results = await Promise.all([changeRole(2, 'STAFF'), changeRole(1, 'STAFF', { actor: 2 })]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 403]);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE' AND deleted_at IS NULL").get().n, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n, 1);
});

test('database failures cannot commit an account change or an orphaned audit row', async t => {
  const { sql, request } = fixture(t);
  const write = () => request('PATCH', '/users/3/role', { body: { role: 'STAFF' }, expectDbFailure: true });
  for (const [operation, table] of [['INSERT', 'audit_logs'], ['UPDATE', 'users']]) {
    sql.exec(`CREATE TRIGGER reject_change BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'private DB error'); END;`);
    const response = await write();
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private DB error/);
    assert.equal(sql.prepare('SELECT role FROM users WHERE id = 3').get().role, 'USER');
    assert.equal(sql.prepare('SELECT auth_revoked_at FROM users WHERE id = 3').get().auth_revoked_at, 0);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n, 0);
    sql.exec('DROP TRIGGER reject_change');
  }
});

test('settings are ADMIN-only, validated, persisted and audited', async t => {
  const { sql, request } = fixture(t);
  assert.equal((await request('GET', '/settings', { actor: 2 })).status, 403);
  assert.deepEqual(await data(await request('GET', '/settings')), {});
  const saved = await data(await request('PUT', '/settings', {
    body: { systemName: ' UniFind DNTU ', storageRetentionDays: 90, requireProof: false },
  }));
  assert.deepEqual(saved, { systemName: 'UniFind DNTU', storageRetentionDays: 90, requireProof: false });
  assert.deepEqual(await data(await request('GET', '/settings')), saved);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'UPDATE_SETTINGS'").get().n, 1);
  assert.equal((await request('PUT', '/settings', { body: { unknown: true } })).status, 400);
  assert.equal((await request('PUT', '/settings', { body: { storageRetentionDays: 0 } })).status, 400);
});
