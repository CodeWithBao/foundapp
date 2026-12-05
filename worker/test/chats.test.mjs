import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleChats } from '../src/controllers/chats.ts';
import { failure, HttpError } from '../src/http.ts';

const owner = { id: 10, role: 'USER' };
const visitor = { id: 11, role: 'USER' };
const staff = { id: 12, role: 'STAFF' };
const admin = { id: 13, role: 'ADMIN' };

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  sql.exec(`
    INSERT INTO users (id, name, email, role, avatar, avatar_url, deleted_at) VALUES
      (10, 'Owner', 'owner@example.test', 'USER', 'fallback', 'https://example.test/avatar', NULL),
      (11, 'Visitor', 'visitor@example.test', 'USER', 'visitor-avatar', '', NULL),
      (12, 'Staff', 'staff@example.test', 'STAFF', NULL, NULL, NULL),
      (13, 'Admin', 'admin@example.test', 'ADMIN', NULL, NULL, NULL),
      (14, 'Deleted', 'deleted@example.test', 'USER', NULL, NULL, '2026-01-01T00:00:00Z');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Objects', 'objects');
    INSERT INTO locations (id, name, code) VALUES (1, 'Library', 'LIB');
    INSERT INTO items (id, title, type, status, category_id, location_id, user_id, is_hidden, deleted_at) VALUES
      (1, 'Blue phone', 'LOST', 'LOST', 1, 1, 10, 0, NULL),
      (2, 'Glasses', 'FOUND', 'FOUND', 1, 1, 11, 0, NULL),
      (3, 'Hidden item', 'LOST', 'LOST', 1, 1, 10, 1, NULL),
      (4, 'Deleted item', 'LOST', 'LOST', 1, 1, 10, 0, '2026-01-01T00:00:00Z'),
      (5, 'Returned item', 'FOUND', 'RETURNED', 1, 1, 10, 0, NULL);
    INSERT INTO item_images (id, item_id, image_url) VALUES (20, 1, '/uploads/second'), (10, 1, '/uploads/first');
  `);

  const hooks = {};
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = (...values) => ({
        execute: () => ({ results: stmt.all(...values) }),
        run: async () => ({ meta: stmt.run(...values) }),
        first: async () => stmt.get(...values) ?? null,
        all: async () => ({ results: stmt.all(...values) }),
      });
      return { ...bind(), bind };
    },
    async batch(statements) {
      hooks.beforeBatch?.();
      sql.exec('BEGIN');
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
  const call = async (suffix, actor, method = 'GET', body) => {
    const url = new URL(`/api/v1${suffix}`, 'https://example.test');
    const request = new Request(url, { method, ...(body !== undefined && {
      body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    }) });
    try {
      return await handleChats(request, url.pathname, db, async () => {
        if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'Missing session');
        return actor;
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return failure(error);
    }
  };
  const create = (itemId = 1, actor = visitor, recipient = owner) =>
    call('/chats', actor, 'POST', { item_id: itemId, recipient_id: recipient.id });
  const send = (id, actor, body) => call(`/chats/${id}/messages`, actor, 'POST', body);
  const flag = (id, actor, route, body) => call(`/chats/${id}/${route}`, actor, 'PUT', body);
  const forward = (id, actor, sourceId, messageId, key) => call(`/chats/${id}/forward`, actor, 'POST', {
    source_conversation_id: sourceId, message_id: messageId, client_message_id: key,
  });
  return { sql, hooks, call, create, send, flag, forward };
}

async function data(response, status = 200) {
  assert.equal(response.status, status, response.status === status ? '' : await response.text());
  const body = await response.json();
  assert.equal(body.success, true);
  return body.data;
}

const ids = rows => rows.map(row => row.id);

test('drafts are unique, not inbox threads, and are only visible to the item-owner pair', async t => {
  const { sql, call, create, send } = fixture(t);
  assert.equal(await call('/chats-v2', null), undefined);
  assert.equal(await call('/chats/10/messages', null), undefined);
  assert.equal((await call('/chats')).status, 401);
  assert.equal((await call('/chats/invalid', owner)).status, 400);
  assert.equal((await call('/chats/123456', owner)).status, 404);
  assert.equal((await create(1, staff, admin)).status, 403);
  assert.equal((await create(1, owner, owner)).status, 400);
  assert.equal((await create(1, owner, { id: 14 })).status, 404);
  assert.equal((await create(3, visitor, owner)).status, 403);
  assert.equal((await create(4, visitor, owner)).status, 404);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM chat_conversations').get().n, 0);
  const draft = await data(await create());
  assert.equal((await data(await create(1, owner, visitor))).id, draft.id);
  assert.deepEqual(draft.recipient, { id: owner.id, name: 'Owner', avatar: 'https://example.test/avatar', role: 'USER' });
  assert.equal(draft.item_title, 'Blue phone');
  assert.equal(draft.item_image, '/uploads/first');
  assert.equal(draft.item_location, 'Library');
  assert.equal(draft.item_status, 'LOST');
  assert.equal(draft.messages, undefined);
  assert.deepEqual(await data(await call('/chats', visitor)), []);
  assert.deepEqual(await data(await call('/chats', owner)), []);
  const image = await data(await send(draft.id, visitor, { image_url: 'data:image/png;base64,AA==' }), 201);
  assert.equal(image.image, 'data:image/png;base64,AA==');
  assert.equal(image.sender_avatar, 'visitor-avatar');
  assert.deepEqual(await data(await call('/chats', staff)), []);
  assert.deepEqual(await data(await call('/chats', admin)), []);
  assert.equal((await send(draft.id, admin, { text: 'outsider' })).status, 403);
  assert.equal((await call(`/chats/${draft.id}`, staff)).status, 403);
  const [inbox] = await data(await call('/chats', owner));
  assert.equal(inbox.id, draft.id);
  assert.equal(inbox.unread_count, 1);
  assert.deepEqual(inbox.last_message, image);
  assert.equal(inbox.messages, undefined);
  sql.exec('UPDATE items SET is_hidden = 1 WHERE id = 1');
  assert.equal((await data(await create())).id, draft.id);
  sql.exec("UPDATE items SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = 1");
  const detail = await data(await call(`/chats/${draft.id}`, owner));
  assert.equal(detail.item_title, '');
  assert.deepEqual(ids(detail.messages), [image.id]);
  assert.equal((await send(draft.id, owner, { text: 'now read-only' })).status, 409);
});

test('pin, unread, archive, block, read and delete are private to participants', async t => {
  const { call, create, send, flag } = fixture(t);
  const { id } = await data(await create());
  const path = `/chats/${id}`;
  const m1 = await data(await send(id, visitor, { text: 'older', client_message_id: 'prior' }), 201);
  const m2 = await data(await send(id, owner, { text: 'own outgoing' }), 201);
  const states = [['pin', { pinned: true }], ['unread', { unread: true }], ['archive', { archived: true }], ['block', { blocked: true }]];
  for (const [route, body] of states) {
    assert.equal((await flag(id, admin, route, body)).status, 403);
    assert.equal(await data(await flag(id, visitor, route, body)), null);
  }
  assert.equal((await flag(id, admin, 'read')).status, 403);
  assert.equal((await call(path, admin, 'DELETE')).status, 403);
  const visitView = await data(await call(path, visitor));
  assert.deepEqual([visitView.pinned, visitView.manual_unread, visitView.archived, visitView.blocked_by_me, visitView.blocked],
    [true, true, true, true, true]);
  const ownView = await data(await call(path, owner));
  assert.deepEqual([ownView.pinned, ownView.manual_unread, ownView.archived, ownView.blocked_by_me, ownView.blocked],
    [false, false, false, false, true]);
  assert.equal((await send(id, owner, { text: 'blocked' })).status, 409);
  assert.equal((await data(await send(id, visitor, { client_message_id: 'prior' }), 201)).id, m1.id);
  await data(await flag(id, owner, 'block', { blocked: false }));
  assert.equal((await send(id, visitor, { text: 'still blocked' })).status, 409);
  await data(await flag(id, visitor, 'block', { blocked: false }));
  await data(await flag(id, visitor, 'read'));
  const afterRead = await data(await call(path, visitor));
  assert.equal(afterRead.manual_unread, false);
  assert.equal(afterRead.unread_count, 0);
  assert.deepEqual(afterRead.messages.map(m => [m.id, m.read]), [[m1.id, false], [m2.id, true]]);
  await data(await flag(id, owner, 'unread', { unread: true }));
  await data(await flag(id, owner, 'unread', { unread: false }));
  assert.equal((await data(await call(path, owner))).unread_count, 0);
  await data(await call(path, visitor, 'DELETE'));
  const cleared = await data(await call(path, visitor));
  assert.equal(cleared.archived, false);
  assert.equal(cleared.messages, undefined);
  assert.equal(cleared.last_message, undefined);
  assert.deepEqual(await data(await call('/chats', visitor)), []);
  assert.deepEqual(ids((await data(await call(path, owner))).messages), [m1.id, m2.id]);
  assert.equal((await send(id, visitor, { text: 'retry', client_message_id: 'prior' })).status, 404);
  const fresh = await data(await send(id, owner, { text: 'new after deletion' }), 201);
  const [thread] = await data(await call('/chats', visitor));
  assert.equal(thread.last_message.id, fresh.id);
  assert.equal(thread.unread_count, 1);
  assert.deepEqual(ids((await data(await call(path, visitor))).messages), [fresh.id]);
});

test('only new messages create notifications, and notification failure rolls back the entire send', async t => {
  const { sql, create, send } = fixture(t);
  const { id, last_message_at: before } = await data(await create());
  sql.exec(`CREATE TRIGGER fail_notifications BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'notification failure'); END`);
  await assert.rejects(send(id, visitor, { text: 'atomic', client_message_id: 'tx' }), /notification failure/);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM chat_messages').get().n, 0);
  assert.equal(sql.prepare('SELECT last_message_at FROM chat_conversations WHERE id = ?').get(id).last_message_at, before);
  sql.exec('DROP TRIGGER fail_notifications');
  const text = '🔑'.repeat(81);
  const [original, duplicate] = await Promise.all([
    send(id, visitor, { text, client_message_id: ' tx ' }).then(response => data(response, 201)),
    send(id, visitor, { text: 'should not send', client_message_id: 'tx' }).then(response => data(response, 201)),
  ]);
  assert.deepEqual(original, duplicate);
  assert.equal(original.text, text);
  assert.equal(original.client_message_id, 'tx');
  assert.deepEqual({ ...sql.prepare('SELECT user_id, title, message, type, related_id, created_at FROM notifications').get() }, {
    user_id: owner.id, title: 'Tin nhắn mới từ Visitor', message: `Blue phone · ${'🔑'.repeat(80)}…`,
    type: 'chat_message', related_id: 1, created_at: original.created_at,
  });
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 1);
  assert.equal(sql.prepare('SELECT last_message_at FROM chat_conversations WHERE id = ?').get(id).last_message_at, original.created_at);
  await data(await send(id, owner, { text: 'other user, same key', client_message_id: 'tx' }), 201);
  await data(await send(id, visitor, { text: 'without key' }), 201);
  await data(await send(id, visitor, { text: 'without key' }), 201);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 4);
});

test('reply, forward and recall enforce source scope and redact forward chains and notifications', async t => {
  const { sql, call, create, send, forward } = fixture(t);
  const a = (await data(await create())).id;
  const b = (await data(await create(2, owner, visitor))).id;
  const privateChat = (await data(await create(1, admin, owner))).id;
  const secret = await data(await send(a, visitor, { text: 'secret', image_url: 'https://example.test/image.png' }), 201);
  const privateMessage = await data(await send(privateChat, admin, { text: 'unrelated' }), 201);
  assert.equal((await send(b, owner, { text: 'cross reply', reply_to_id: secret.id })).status, 400);
  assert.equal((await forward(b, visitor, privateChat, privateMessage.id)).status, 403);
  const reply = await data(await send(a, owner, { text: 'reply', reply_to_id: secret.id }), 201);
  assert.equal(reply.reply_to_id, secret.id);
  const forwarded = await data(await forward(b, owner, a, secret.id, 'forward-key'), 201);
  assert.equal(forwarded.forwarded, true);
  assert.equal(forwarded.text, 'secret');
  assert.equal('forward_source_id' in forwarded, false);
  const chain = await data(await forward(a, visitor, b, forwarded.id), 201);
  const recallPath = `/chats/${a}/messages/${secret.id}/recall`;
  assert.equal((await call(recallPath, admin, 'POST')).status, 403);
  assert.equal((await call(recallPath, owner, 'POST')).status, 403);
  await data(await call(recallPath, visitor, 'POST'));
  await data(await call(recallPath, visitor, 'POST'));
  for (const id of [secret.id, forwarded.id, chain.id]) {
    const row = sql.prepare('SELECT text, image_url, recalled_at FROM chat_messages WHERE id = ?').get(id);
    assert.deepEqual([row.text, row.image_url, Boolean(row.recalled_at)], ['', '', true]);
  }
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM notifications WHERE message = 'Tin nhắn đã được thu hồi'").get().n, 3);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM notifications WHERE message LIKE '%secret%'").get().n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM notifications WHERE message LIKE '%unrelated'").get().n, 1);
  assert.equal((await forward(b, owner, a, secret.id)).status, 400);
  assert.deepEqual((({ id, text, image }) => [id, text, image])(await data(await forward(b, owner, a, secret.id, 'forward-key'), 201)),
    [forwarded.id, '', '']);
  await data(await call(`/chats/${a}`, visitor, 'DELETE'));
  assert.equal((await forward(b, visitor, a, reply.id)).status, 400);
  assert.equal((await send(a, visitor, { text: 'deleted reply', reply_to_id: reply.id })).status, 400);
});

test('a change during send cannot bypass blocking or revive a recalled source', async t => {
  const { sql, hooks, create, send, forward } = fixture(t);
  const a = (await data(await create())).id;
  const b = (await data(await create(2, owner, visitor))).id;
  const message = await data(await send(a, visitor, { text: 'source' }), 201);
  hooks.beforeBatch = () => sql.prepare("UPDATE chat_messages SET recalled_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(message.id);
  assert.equal((await forward(b, owner, a, message.id)).status, 400);
  hooks.beforeBatch = () => sql.prepare('UPDATE chat_conversations SET blocked_by_a = 1 WHERE id = ?').run(b);
  assert.equal((await send(b, visitor, { text: 'block raced send' })).status, 409);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM chat_messages').get().n, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 1);
});

test('reports require participation and valid reasons; closed/returned chats only allow reading', async t => {
  const { call, create, send, forward } = fixture(t);
  const { id } = await data(await create());
  const path = `/chats/${id}/report`;
  assert.equal((await call(path, staff, 'POST', { reason: 'spam' })).status, 403);
  assert.equal((await call(path, owner, 'POST', { reason: '   ' })).status, 400);
  assert.equal((await call(path, owner, 'POST', { reason: 'a'.repeat(2001) })).status, 400);
  const report = await data(await call(path, owner, 'POST', { reason: '  spam  ', reporter_id: staff.id }), 201);
  assert.equal(report.reason, 'spam');
  assert.equal(report.reporter_id, owner.id);
  assert.equal(report.conversation_id, id);
  assert.equal((await send(id, owner, { image_url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await send(id, owner, { image_url: 'data:text/html;base64,AAA=' })).status, 400);
  assert.equal((await send(id, owner, { text: 'x', client_message_id: 'é'.repeat(65) })).status, 400);
  const msg = await data(await send(id, owner, { text: 'source' }), 201);
  const returned = (await data(await create(5, visitor, owner))).id;
  assert.equal((await send(returned, visitor, { text: 'returned' })).status, 409);
  assert.equal((await forward(returned, owner, id, msg.id)).status, 409);
  assert.equal((await data(await call(`/chats/${returned}`, visitor))).item_status, 'RETURNED');
});
