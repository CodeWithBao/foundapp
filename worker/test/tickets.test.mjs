import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleTickets } from '../src/controllers/tickets.ts';
import { failure, HttpError } from '../src/http.ts';

const owner = { id: 1, role: 'USER' };
const other = { id: 2, role: 'USER' };
const staff = { id: 3, role: 'STAFF' };
const admin = { id: 4, role: 'ADMIN' };
const root = '/tickets';
const ticketPath = id => `${root}/${encodeURIComponent(id)}`;

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO users(id, name, email, role) VALUES
    (1, 'Owner', 'owner@example.test', 'USER'), (2, 'Other', 'other@example.test', 'USER'),
    (3, 'Support', 'staff@example.test', 'STAFF'), (4, 'Administrator', 'admin@example.test', 'ADMIN')`);
  let beforeNextBatch;
  // Execute the real statements and model D1 batch's single-connection transaction.
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = (...params) => ({
        execute: () => ({ success: true, results: stmt.all(...params) }),
        first: async () => stmt.get(...params) ?? null,
      });
      return { ...bind(), bind };
    },
    async batch(statements) {
      const hook = beforeNextBatch;
      beforeNextBatch = undefined;
      hook?.();
      sql.exec('BEGIN');
      try {
        const result = statements.map(stmt => stmt.execute());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  async function call(method, path, actor = owner, body, key) {
    const url = new URL(`/api/v1${path}`, 'https://example.test');
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (key !== undefined) headers['Idempotency-Key'] = key;
    const request = new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    try {
      return await handleTickets(request, url.pathname, db, async () => {
        if (typeof actor === 'function') return actor();
        if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'Missing session');
        return actor;
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return failure(error);
    }
  }
  return { sql, call, beforeBatch: hook => { beforeNextBatch = hook; } };
}

async function data(responsePromise, status = 200) {
  const response = await responsePromise;
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.success, true);
  return body.data;
}

const counters = t => [t.unreadByStaff, t.unreadByAdmin, t.unreadByUser];

test('ticket creation snapshots the owner, filters private lists and returns ordered threads', async t => {
  const { call, sql } = fixture(t);
  const ticket = await data(call('POST', root, owner, { topic: '  Need help  ', initialMessage: '  First\nline  ', userId: 3, status: 'CLOSED' }), 201);
  assert.match(ticket.id, /^TK-[0-9a-f-]{36}$/);
  assert.deepEqual([ticket.userId, ticket.userName, ticket.userEmail, ticket.userRole, ticket.topic, ticket.status],
    [1, 'Owner', 'owner@example.test', 'user', 'Need help', 'OPEN']);
  assert.deepEqual(counters(ticket), [true, true, false]);
  assert.deepEqual(ticket.messages, [{ id: 1, sender: 'user', senderName: 'Owner', sender_id: 1, text: 'First\nline', time: ticket.createdAt }]);
  assert.equal(ticket.updatedAt, ticket.createdAt);
  assert.equal(Object.hasOwn(ticket, 'request_digest'), false);
  const empty = await data(call('POST', root, other, { topic: 'Other case', initialMessage: '  ' }), 201);
  assert.deepEqual(empty.messages, []);
  const adminTicket = await data(call('POST', root, admin, { topic: 'Admin owns a ticket' }), 201);
  const detail = ticketPath(ticket.id);
  await data(call('POST', `${detail}/messages`, staff, { text: 'Support followup' }));
  sql.prepare('UPDATE support_tickets SET updated_at = ? WHERE id = ?').run('2000-01-01T00:00:00Z', empty.id);
  sql.prepare('UPDATE support_tickets SET updated_at = ? WHERE id = ?').run('2001-01-01T00:00:00Z', adminTicket.id);
  assert.deepEqual((await data(call('GET', `${root}?status=all`, staff))).map(x => x.id), [ticket.id, adminTicket.id, empty.id]);
  assert.deepEqual(await data(call('GET', `${root}?status=RESOLVED`, staff)), []);
  assert.deepEqual((await data(call('GET', `${root}?status=OPEN`, admin))).map(x => x.id), [adminTicket.id]);
  const ownList = await data(call('GET', root, owner));
  assert.deepEqual(ownList.map(x => x.id), [ticket.id]);
  assert.deepEqual(ownList[0].messages.map(x => [x.sender, x.sender_id, x.text]),
    [['user', 1, 'First\nline'], ['staff', 3, 'Support followup']]);
  assert.deepEqual(await data(call('GET', detail, staff)), ownList[0]);
  assert.equal((await call('GET', detail, admin)).status, 403);
  assert.equal((await call('GET', `${root}/missing`, owner)).status, 404);
});

test('staff ticket search matches ticket metadata and message text without wildcard semantics', async t => {
  const { call } = fixture(t);
  const library = await data(call('POST', root, owner, { topic: 'Library wallet', initialMessage: 'Black wallet near the reading room' }), 201);
  await data(call('POST', root, other, { topic: 'Dormitory key', initialMessage: 'Key found near the entrance' }), 201);

  assert.deepEqual((await data(call('GET', `${root}?search=library`, staff))).map(ticket => ticket.id), [library.id]);
  assert.deepEqual((await data(call('GET', `${root}?search=black%20wallet`, staff))).map(ticket => ticket.id), [library.id]);
  assert.deepEqual(await data(call('GET', `${root}?search=%25`, staff)), []);
  assert.equal((await call('GET', `${root}?search=${'x'.repeat(101)}`, staff)).status, 400);
});

test('status and read operations update only the opposite-side unread flags and respect owner vs STAFF', async t => {
  const { call } = fixture(t);
  const { id } = await data(call('POST', root, owner, { topic: 'Workflow' }), 201);
  const path = ticketPath(id);
  const read = actor => call('PUT', `${path}/read`, actor);
  const status = (actor, value) => call('PUT', `${path}/status`, actor, { status: value });
  const get = () => data(call('GET', path));
  const initial = await get();
  const ack = await read(staff);
  assert.equal(ack.status, 200);
  assert.deepEqual(await ack.json(), { success: true, message: 'Ticket read' });
  assert.equal((await get()).updatedAt, initial.updatedAt);
  assert.deepEqual(counters(await get()), [false, true, false]);
  assert.equal((await status(owner, 'IN_PROGRESS')).status, 403);
  assert.equal((await status(staff, 'pending')).status, 400);
  assert.equal((await status(admin, 'CLOSED')).status, 403);
  const progress = await data(status(staff, 'IN_PROGRESS'));
  assert.equal(progress.status, 'IN_PROGRESS');
  assert.deepEqual(counters(progress), [false, true, true]);
  assert.deepEqual(counters(await data(call('POST', `${path}/messages`, owner, { text: 'More details' }))), [true, true, true]);
  assert.equal((await read(owner)).status, 200);
  const resolved = await data(status(owner, 'RESOLVED'));
  assert.equal(resolved.status, 'RESOLVED');
  assert.deepEqual(counters(resolved), [true, true, false]);
  assert.equal((await call('POST', `${path}/messages`, staff, { text: 'Too late' })).status, 409);
  assert.equal((await data(status(staff, 'OPEN'))).status, 'OPEN');
  assert.equal((await data(status(owner, 'CLOSED'))).status, 'CLOSED');
  assert.equal((await call('POST', `${path}/messages`, owner, { text: 'Too late' })).status, 409);

  const staffTicket = ticketPath((await data(call('POST', root, staff, { topic: 'Staff as owner' }), 201)).id);
  const selfReply = await data(call('POST', `${staffTicket}/messages`, staff, { text: 'My own ticket' }));
  assert.equal(selfReply.messages[0].sender, 'user');
  assert.deepEqual(counters(selfReply), [true, true, false]);
  assert.deepEqual(counters(await data(call('PUT', `${staffTicket}/status`, staff, { status: 'IN_PROGRESS' }))), [true, true, false]);
  assert.equal((await call('PUT', `${staffTicket}/read`, staff)).status, 200);
  assert.deepEqual(counters(await data(call('GET', staffTicket, staff))), [true, true, false]);
});

test('idempotency is actor-scoped, concurrent, compatible with Go, and does not repeat side effects', async t => {
  const { call, sql } = fixture(t);
  const createBody = { topic: ' Help ', initialMessage: ' <first>&\u2028line ', client_request_id: 'create.1' };
  const create = () => data(call('POST', root, owner, createBody, 'create.1'), 201);
  const created = await Promise.all(Array.from({ length: 8 }, create));
  const original = created[0];
  assert.ok(created.every(x => x.id === original.id && x.messages.length === 1));
  const importedDigest = createHash('sha256').update(String.raw`["Help","\u003cfirst\u003e\u0026\u2028line"]`).digest('hex');
  assert.equal(sql.prepare('SELECT request_digest FROM support_tickets WHERE id = ?').get(original.id).request_digest, importedDigest);
  assert.equal((await call('POST', root, owner, { ...createBody, topic: 'different' })).status, 409);
  const otherTicket = await data(call('POST', root, other, createBody), 201);
  assert.notEqual(otherTicket.id, original.id);
  const ownSecond = await data(call('POST', root, owner, { topic: 'Second case' }), 201);
  const path = ticketPath(original.id);
  const reply = body => call('POST', `${path}/messages`, owner, body, 'message:1');
  const sent = await Promise.all(Array.from({ length: 8 }, () => data(reply({ text: 'Reply' }))));
  assert.ok(sent.every(x => x.messages.length === 2 && x.messages[1].client_request_id === 'message:1'));
  assert.equal((await reply({ text: 'Changed' })).status, 409);
  assert.equal((await call('POST', `${ticketPath(ownSecond.id)}/messages`, owner, { text: 'Reply', client_request_id: 'message:1' })).status, 409);
  assert.equal((await call('POST', `${path}/messages`, other, { text: 'Reply', client_request_id: 'message:1' })).status, 403);
  assert.equal((await call('PUT', `${path}/status`, owner, { status: 'CLOSED' })).status, 200);
  assert.equal((await call('PUT', `${path}/read`, staff)).status, 200);
  const beforeReplay = await data(call('GET', path));
  assert.deepEqual(counters(beforeReplay), [false, true, false]);
  assert.deepEqual(await data(reply({ text: ' Reply ' })), beforeReplay);
  assert.deepEqual(await create(), beforeReplay);
});

test('route, validation, and access failures do not disclose payloads or change ticket state', async t => {
  const { call, sql } = fixture(t);
  const noAuth = () => assert.fail('unmatched route authenticated');
  for (const [method, path] of [['PATCH', root], ['GET', `${root}/1/messages`], ['PUT', `${root}/1/nope`], ['GET', '/tickets-extra']]) {
    assert.equal(await call(method, path, noAuth), undefined);
  }
  assert.equal((await call('GET', root, null)).status, 401);
  for (const [body, key] of [
    [{ topic: '' }], [{ topic: 'é'.repeat(101) }], [{ topic: 'a'.repeat(200) + ' ' }],
    [{ topic: 'okay', initialMessage: 'é'.repeat(2501) }], [{ topic: 'okay', initialMessage: 123 }],
    [{ topic: 'okay', client_request_id: 'abc\n' }], [{ topic: 'okay', client_request_id: 'abc' }, 'def'],
    [{ topic: 'okay', client_request_id: 'x'.repeat(65) }],
  ]) {
    assert.equal((await call('POST', root, owner, body, key)).status, 400);
  }
  assert.equal((await call('POST', root, owner, { topic: 'okay', extra: 'x'.repeat(33000) })).status, 413);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM support_tickets').get().n, 0);
  const id = (await data(call('POST', root, owner, { topic: 'a'.repeat(200), initialMessage: '\u0001'.repeat(5000) }), 201)).id;
  const path = ticketPath(id);
  assert.equal((await call('POST', `${path}/messages`, owner, { text: '\u0085' })).status, 400);
  assert.equal((await call('POST', `${path}/messages`, other, { text: '' })).status, 403);
  assert.equal((await call('PUT', `${path}/read`, admin)).status, 403);
  assert.equal((await call('GET', path, { id: admin.id, role: 'STAFF' })).status, 403);
  sql.exec("UPDATE users SET status = 'BANNED' WHERE id = 1; UPDATE users SET deleted_at = '2026-01-01' WHERE id = 3");
  assert.equal((await call('GET', root, staff)).status, 403);
  assert.equal((await call('GET', path, owner)).status, 403);
  assert.equal((await call('POST', root, owner, { topic: 'Banned' })).status, 403);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM support_ticket_messages').get().n, 1);
});

test('a batch rechecks permission, ownership and lifecycle after preflight and rolls back partial writes', async t => {
  const { call, sql, beforeBatch } = fixture(t);
  const path = ticketPath((await data(call('POST', root, owner, { topic: 'Atomic' }), 201)).id);
  beforeBatch(() => sql.exec("UPDATE users SET role = 'ADMIN' WHERE id = 3"));
  assert.equal((await call('POST', `${path}/messages`, staff, { text: 'Lost role' })).status, 403);
  assert.deepEqual((await data(call('GET', path))).messages, []);
  beforeBatch(() => sql.exec('UPDATE support_tickets SET user_id = 2'));
  assert.equal((await call('POST', `${path}/messages`, owner, { text: 'Lost ownership' })).status, 403);
  assert.deepEqual((await data(call('GET', path, other))).messages, []);
  beforeBatch(() => sql.exec("UPDATE support_tickets SET status = 'CLOSED'"));
  assert.equal((await call('POST', `${path}/messages`, other, { text: 'Closed while sending' })).status, 409);
  sql.exec("UPDATE users SET role = 'STAFF' WHERE id = 3; UPDATE support_tickets SET user_id = 3");
  beforeBatch(() => sql.exec("UPDATE users SET role = 'ADMIN' WHERE id = 3"));
  assert.equal((await call('PUT', `${path}/status`, staff, { status: 'OPEN' })).status, 403);
  assert.equal((await data(call('GET', path, staff))).status, 'CLOSED');
  sql.exec(`UPDATE support_tickets SET status = 'OPEN';
    CREATE TRIGGER fail_counter BEFORE UPDATE ON support_tickets BEGIN SELECT RAISE(ABORT, 'test'); END`);
  assert.equal((await call('POST', `${path}/messages`, staff, { text: 'Must roll back' })).status, 500);
  assert.deepEqual((await data(call('GET', path, staff))).messages, []);
  sql.exec(`CREATE TRIGGER fail_initial BEFORE INSERT ON support_ticket_messages BEGIN SELECT RAISE(ABORT, 'test'); END`);
  assert.equal((await call('POST', root, owner, { topic: 'No partial ticket', initialMessage: 'fail' })).status, 500);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM support_tickets').get().n, 1);
});
