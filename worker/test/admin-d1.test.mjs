import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { handleAdmin } from '../src/controllers/admin.ts';
import { failure, HttpError } from '../src/http.ts';
import { register, requireAccount } from '../src/services/accounts.ts';

const migrations = new URL('../migrations/', import.meta.url);
const identity = (uid, email, authenticatedAt = Number.MAX_SAFE_INTEGER) => ({ uid, email, authenticatedAt });
const actingAdmin = identity('admin', 'admin@example.test');
const reason = { reason: ' administrator review ' };

async function fixture(t) {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response() } }', d1Databases: { DB: 'admin-test' },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DB');
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    const queries = unstable_splitSqlQuery(readFileSync(new URL(file, migrations), 'utf8'));
    await db.batch(queries.map(query => db.prepare(query)));
  }
  const write = (sql, ...binds) => db.prepare(sql).bind(...binds).run();
  const value = (sql, ...binds) => db.prepare(sql).bind(...binds).first('value');
  await write(`INSERT INTO users (id, name, email, firebase_uid, role, status) VALUES
    (1, 'Administrator', 'admin@example.test', 'admin', 'ADMIN', 'ACTIVE'),
    (2, 'Second Administrator', 'second@example.test', 'second', 'ADMIN', 'ACTIVE'),
    (3, 'Member', 'member@example.test', 'member', 'USER', 'ACTIVE'),
    (4, 'Old import', '  ÄRCHIVED@EXAMPLE.TEST  ', NULL, 'STAFF', 'BANNED'),
    (5, 'Other import', 'other@example.test', 'retired-uid', 'USER', 'ACTIVE')`);
  async function request(method, path, body, options = {}) {
    const url = new URL(`/api/v1/admin/users${path}`, 'https://unifind.test');
    const req = new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '2001:db8::1' } });
    try {
      return await handleAdmin(req, url.pathname, options.db ?? db,
        options.authenticate ?? (() => requireAccount(db, options.identity ?? actingAdmin)));
    } catch (error) {
      if (!(error instanceof HttpError) && !options.expectDbFailure) throw error;
      return failure(error instanceof HttpError ? error : new HttpError(503, 'SERVICE_UNAVAILABLE', 'Temporarily unavailable'));
    }
  }
  return { db, write, value, request };
}

async function success(response) {
  const content = await response.json();
  assert.equal(response.status, 200, JSON.stringify(content));
  return content.data;
}

test('D1 archives 100 accounts atomically in input order; restore is inactive and revokes the old session', async t => {
  const { db, write, value, request } = await fixture(t);
  assert.equal((await request('DELETE', '/3', {})).status, 400);
  assert.equal((await request('POST', '/3/restore', reason)).status, 409);
  assert.equal((await request('DELETE', '/1', reason)).status, 403);
  for (const ids of [[], [3, 3], ['3'], [3.25], [0], [4_294_967_296], Array(101).fill(3)]) {
    assert.equal((await request('POST', '/bulk-archive', { ...reason, ids })).status, 400);
  }
  assert.equal((await request('POST', '/bulk-archive', { ...reason, ids: [3, 99] })).status, 404);
  assert.equal((await request('POST', '/bulk-archive', { ...reason, ids: [3, 1, 2] })).status, 403);
  assert.equal(await value('SELECT COUNT(*) AS value FROM audit_logs'), 0);
  await write(`WITH RECURSIVE seed(n) AS (VALUES(10) UNION ALL SELECT n + 1 FROM seed WHERE n < 107)
    INSERT INTO users (id, name, email) SELECT n, 'Synthetic', n || '@example.test' FROM seed`);
  const ids = [3, ...Array.from({ length: 98 }, (_, index) => 107 - index), 2];
  const batch = await success(await request('POST', '/bulk-archive', { ...reason, ids }));
  assert.equal(batch.count, 100);
  assert.deepEqual(batch.users.map(user => user.id), ids);
  assert.ok(batch.users.every(user => user.status === 'DELETED' && user.deleted_by === 1 && user.delete_reason === reason.reason.trim()));
  assert.equal(await value("SELECT COUNT(*) AS value FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE' AND deleted_at IS NULL"), 1);
  assert.equal(await value("SELECT COUNT(*) AS value FROM audit_logs WHERE action = 'ARCHIVE_USER' AND ip_address = '2001:db8::1'"), 100);
  assert.equal((await request('DELETE', '/3', reason)).status, 409);
  assert.equal((await request('POST', '/bulk-archive', { ...reason, ids: [4, 3] })).status, 409);
  assert.equal(await value('SELECT deleted_at AS value FROM users WHERE id = 4'), null);
  await assert.rejects(requireAccount(db, identity('member', 'member@example.test')), error => error.status === 401);
  const archivedEpoch = await value('SELECT auth_revoked_at AS value FROM users WHERE id = 3');
  const { user } = await success(await request('POST', '/3/restore', reason));
  assert.deepEqual([user.status, user.deleted_at, user.deleted_by, user.delete_reason], ['INACTIVE', null, null, '']);
  assert.ok(await value('SELECT auth_revoked_at AS value FROM users WHERE id = 3') > archivedEpoch);
  await assert.rejects(requireAccount(db, identity('member', 'member@example.test')), error => error.status === 401);
  await success(await request('PATCH', '/3/status', { status: 'ACTIVE' }));
  await assert.rejects(requireAccount(db, identity('member', 'member@example.test', archivedEpoch)), error => error.status === 401);
  assert.equal((await requireAccount(db, identity('member', 'member@example.test'))).status, 'ACTIVE');
  const audit = await success(await request('GET', '/3/audit-logs'));
  assert.deepEqual(audit.logs.map(row => row.action), ['UPDATE_USER_STATUS', 'RESTORE_USER', 'ARCHIVE_USER']);
  assert.match(audit.logs[1].description, /status DELETED -> INACTIVE.*administrator review/);
});

test('D1 hard delete checks retained references at mutation time and reserves all retired identities', async t => {
  const { db, write, value, request } = await fixture(t);
  const remove = (id, options) => request('DELETE', `/${id}/permanent`, { ...reason, confirmation: `DELETE ${id}` }, options);
  assert.equal((await request('DELETE', '/4/permanent', { ...reason, confirmation: 'DELETE 04' })).status, 400);
  assert.equal((await remove(1)).status, 403);
  assert.equal((await remove(4)).status, 409);
  await success(await request('DELETE', '/4', reason));
  await success(await request('DELETE', '/5', reason));
  assert.equal((await success(await request('GET', '/4'))).can_permanently_delete, true);
  await write("INSERT INTO support_tickets (id, user_id, status) VALUES ('other-ticket', 3, 'OPEN')");
  // Simulate the detail view going stale after a message authored by the target.
  await write("INSERT INTO support_ticket_messages (ticket_id, sender_id, text) VALUES ('other-ticket', 4, 'retained')");
  const blocked = await remove(4);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).message, /retained dependencies/);
  assert.equal(await value('SELECT COUNT(*) AS value FROM retired_identities'), 0);
  assert.equal(await value("SELECT COUNT(*) AS value FROM audit_logs WHERE action = 'PERMANENT_DELETE_USER'"), 0);
  await write("DELETE FROM support_ticket_messages WHERE ticket_id = 'other-ticket'");
  await write(`CREATE TRIGGER late_dependency AFTER INSERT ON retired_identities WHEN NEW.user_id = 4 BEGIN
    INSERT INTO support_ticket_messages (ticket_id, sender_id, text) VALUES ('other-ticket', 4, 'write during mutation'); END`);
  assert.equal((await remove(4, { expectDbFailure: true })).status, 503, 'final DELETE checks references even after tombstone insert');
  assert.equal(await value('SELECT COUNT(*) AS value FROM retired_identities'), 0);
  assert.equal(await value('SELECT COUNT(*) AS value FROM support_ticket_messages'), 0);
  await write('DROP TRIGGER late_dependency');
  assert.deepEqual(await success(await remove(4)), { id: 4, permanently_deleted: true });
  assert.deepEqual(await success(await remove(5)), { id: 5, permanently_deleted: true });
  assert.equal((await remove(5)).status, 404);
  assert.equal((await request('GET', '/5')).status, 404);
  assert.equal((await success(await request('GET', '/5/audit-logs'))).total, 2, 'target audit survives');
  const retired = await db.prepare('SELECT user_id, email, firebase_uid FROM retired_identities ORDER BY user_id').all();
  assert.deepEqual(retired.results, [
    { user_id: 4, email: 'ärchived@example.test', firebase_uid: null },
    { user_id: 5, email: 'other@example.test', firebase_uid: 'retired-uid' },
  ]);
  for (const [id, email, uid] of [
    [4, 'unused@example.test', 'unused'], [40, 'OTHER@EXAMPLE.TEST', 'different'], [50, 'different@example.test', 'retired-uid'],
  ]) await assert.rejects(write("INSERT INTO users (id, name, email, firebase_uid) VALUES (?, 'Recreation', ?, ?)", id, email, uid), /retired account identity/);
  await assert.rejects(write("UPDATE users SET firebase_uid = 'retired-uid' WHERE id = 3"), /retired account identity/);
  const enroll = (uid, email) => register(db, { ...identity(uid, email), emailVerified: true, provider: 'password' }, { name: 'New account' });
  await assert.rejects(enroll('different-uid', 'ärchived@example.test'), error => error.status === 409);
  await assert.rejects(enroll('retired-uid', 'different@example.test'), error => error.status === 409);
  assert.equal((await enroll('unrelated', 'new@example.test')).created, true);
});

test('D1 rolls back partial/suppressed audit, account and tombstone writes', async t => {
  const { write, value, request } = await fixture(t);
  async function inject(trigger, run) {
    await write(`CREATE TRIGGER suppress_write ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    try {
      assert.equal((await run()).status, 503);
    } finally {
      await write('DROP TRIGGER suppress_write');
    }
  }
  const archive = () => request('POST', '/bulk-archive', { ...reason, ids: [3, 4] }, { expectDbFailure: true });
  for (const trigger of ['BEFORE INSERT ON audit_logs WHEN NEW.entity_id = 4', 'BEFORE UPDATE ON users WHEN OLD.id = 4']) {
    await inject(trigger, archive);
    assert.equal(await value('SELECT COUNT(*) AS value FROM users WHERE id IN (3, 4) AND deleted_at IS NOT NULL'), 0);
    assert.equal(await value('SELECT COUNT(*) AS value FROM audit_logs'), 0);
  }
  await write(`CREATE TRIGGER discard_audit AFTER INSERT ON audit_logs WHEN NEW.entity_id = 4 BEGIN
    DELETE FROM audit_logs WHERE id = NEW.id; END`);
  assert.equal((await archive()).status, 503);
  assert.equal(await value('SELECT COUNT(*) AS value FROM users WHERE id IN (3, 4) AND deleted_at IS NOT NULL'), 0);
  assert.equal(await value('SELECT COUNT(*) AS value FROM audit_logs'), 0);
  await write('DROP TRIGGER discard_audit');
  await success(await request('DELETE', '/4', reason));
  const restore = () => request('POST', '/4/restore', reason, { expectDbFailure: true });
  await inject('BEFORE UPDATE ON users WHEN OLD.id = 4', restore);
  const remove = () => request('DELETE', '/4/permanent', { ...reason, confirmation: 'DELETE 4' }, { expectDbFailure: true });
  for (const trigger of ['BEFORE INSERT ON retired_identities', 'BEFORE DELETE ON users WHEN OLD.id = 4']) {
    await inject(trigger, remove);
    assert.equal(await value('SELECT COUNT(*) AS value FROM users WHERE id = 4 AND deleted_at IS NOT NULL'), 1);
    assert.equal(await value('SELECT COUNT(*) AS value FROM audit_logs'), 1);
    assert.equal(await value('SELECT COUNT(*) AS value FROM retired_identities'), 0);
  }
  await write(`CREATE TRIGGER discard_tombstone AFTER INSERT ON retired_identities BEGIN
    DELETE FROM retired_identities WHERE user_id = NEW.user_id; END`);
  assert.equal((await remove()).status, 503);
  assert.equal(await value('SELECT COUNT(*) AS value FROM users WHERE id = 4 AND deleted_at IS NOT NULL'), 1);
  assert.equal(await value('SELECT COUNT(*) AS value FROM audit_logs'), 1);
});

test('D1 revalidates the acting administrator and never archives both live admins', async t => {
  const { db, write, value, request } = await fixture(t);
  const actor = await requireAccount(db, actingAdmin);
  await write('UPDATE users SET auth_revoked_at = auth_revoked_at + 1 WHERE id = 1');
  assert.equal((await request('DELETE', '/3', reason, { authenticate: async () => actor })).status, 401);
  assert.equal(await value('SELECT COUNT(*) AS value FROM audit_logs'), 0);
  const second = identity('second', 'second@example.test');
  const snapshots = [await requireAccount(db, actingAdmin), await requireAccount(db, second)];
  const results = await Promise.all([
    request('DELETE', '/2', reason, { authenticate: async () => snapshots[0] }),
    request('DELETE', '/1', reason, { authenticate: async () => snapshots[1] }),
  ]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 401]);
  assert.equal(await value("SELECT COUNT(*) AS value FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE' AND deleted_at IS NULL"), 1);
  assert.equal(await value("SELECT COUNT(*) AS value FROM audit_logs WHERE action = 'ARCHIVE_USER'"), 1);
});
