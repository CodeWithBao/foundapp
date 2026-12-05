import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirestore, FirestoreFailure } from '../src/repositories/firestore.ts';
import { handleFirestoreChats } from '../src/controllers/firestore-chats.ts';
import { accountIdentityKey } from '../src/repositories/firestore-accounts.ts';
import { HttpError } from '../src/http.ts';

const root = 'projects/demo-chat-test/databases/(default)/documents';
const name = (c, id) => `${root}/${c}/${id}`;
const str = stringValue => ({ stringValue });
const int = n => ({ integerValue: String(n) });
const bool = booleanValue => ({ booleanValue });
const nil = { nullValue: null }, date = '2026-01-01T00:00:00.000Z';
const ident = id => ({ uid: `uid-${id}`, email: `${id}@example.test`, authenticatedAt: 100, emailVerified: true, provider: 'password' });
async function fixture() {
  const store = new Map(), active = new Map(), queries = []; let version = 0, sequence = 0, hook;
  const set = (collection, id, fields) => store.set(name(collection, id), { name: name(collection, id), fields, updateTime: `v${++version}` });
  for (const id of [1, 2, 3]) {
    const i = ident(id);
    set('users', id, { id: int(id), firebase_uid: str(i.uid), name: str(`User ${id}`), email: str(i.email), role: str('USER'),
      status: str('ACTIVE'), auth_revoked_at: int(0), deleted_at: nil, created_at: str(date), updated_at: str(date) });
    set('account_uids', await accountIdentityKey(i.uid), { user_id: int(id) });
  }
  set('items', 1, { id: int(1), user_id: int(1), title: str('Item'), status: str('FOUND'), type: str('FOUND'), is_hidden: bool(false), deleted_at: nil });
  const failure = (status, code) => Response.json({ error: { status: code } }, { status });
  const db = createFirestore({ emulator: 'http://127.0.0.1:8085', projectId: 'demo-chat-test' }, async (url, options) => {
    const route = url.slice(`http://127.0.0.1:8085/v1/${root}`.length), data = options.body && JSON.parse(options.body);
    if (route === ':beginTransaction') { const tx = `tx-${++sequence}`; active.set(tx, { snapshot: new Map(store), reads: new Set() }); return Response.json({ transaction: tx }); }
    if (route === ':batchGet') { const tx = active.get(data.transaction); assert.ok(tx); return Response.json(data.documents.map(key => {
      tx.reads.add(key); return tx.snapshot.has(key) ? { found: tx.snapshot.get(key) } : { missing: key };
    })); }
    if (route === ':runQuery') {
      const tx = active.get(data.transaction), q = data.structuredQuery; assert.ok(tx);
      queries.push(q);
      const prefix = name(q.from[0].collectionId, ''), filters = q.where?.compositeFilter?.filters ?? (q.where ? [q.where] : []);
      const val = f => f?.integerValue !== undefined ? Number(f.integerValue) : f?.timestampValue ?? f?.stringValue ?? f?.booleanValue;
      const docs = [...tx.snapshot.values()].filter(doc => doc.name.startsWith(prefix) && filters.every(({ fieldFilter, unaryFilter }) => {
        if (unaryFilter) return unaryFilter.op === 'IS_NULL' && doc.fields[unaryFilter.field.fieldPath]?.nullValue === null;
        const actual = val(doc.fields[fieldFilter.field.fieldPath]), expected = val(fieldFilter.value);
        if (fieldFilter.op === 'EQUAL') return actual === expected;
        if (fieldFilter.op === 'GREATER_THAN') return actual > expected;
        if (fieldFilter.op === 'LESS_THAN') return actual < expected;
        if (fieldFilter.op === 'LESS_THAN_OR_EQUAL') return actual <= expected;
        assert.fail(`unhandled operator: ${fieldFilter.op}`);
      })).sort((a, b) => {
        for (const { field: { fieldPath }, direction } of q.orderBy ?? []) {
          const x = fieldPath === '__name__' ? a.name : val(a.fields[fieldPath]);
          const y = fieldPath === '__name__' ? b.name : val(b.fields[fieldPath]);
          if (x !== y) return (x < y ? -1 : 1) * (direction === 'DESCENDING' ? -1 : 1);
        }
        return 0;
      }).slice(0, q.limit);
      for (const doc of docs) tx.reads.add(doc.name);
      return Response.json(docs.length ? docs.map(document => ({ document })) : [{ readTime: date }]);
    }
    if (route === ':commit') {
      const tx = active.get(data.transaction); if (hook) { const h = hook; hook = undefined; h(); }
      for (const key of tx.reads) if (tx.snapshot.get(key)?.updateTime !== store.get(key)?.updateTime) return failure(409, 'ABORTED');
      for (const write of data.writes) {
        const old = store.get(write.update.name), p = write.currentDocument;
        if (!p || ('exists' in p && p.exists !== !!old) || ('updateTime' in p && p.updateTime !== old?.updateTime)) return failure(409, 'ABORTED');
      }
      for (const { update } of data.writes) store.set(update.name, { ...update, updateTime: `v${++version}` });
      active.delete(data.transaction); return Response.json({});
    }
    if (route === ':rollback') { active.delete(data.transaction); return Response.json({}); }
    return store.has(`${root}${route}`) ? Response.json(store.get(`${root}${route}`)) : failure(404, 'NOT_FOUND');
  });
  return { db, set, store, queries, hook: fn => { hook = fn; } };
}
const base = '/api/v1/chats';
async function call(db, actor, method, path, payload) {
  const req = new Request(`https://test.invalid${path}`, { method, headers: { 'content-type': 'application/json' },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}) });
  const response = await handleFirestoreChats(req, new URL(req.url).pathname, db, async () => ident(actor));
  if (!response) return response;
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return (await response.json()).data;
}
const error = (status, code) => e => e instanceof HttpError && e.status === status && e.code === code;
const create = db => call(db, 2, 'POST', base, { item_id: 1, recipient_id: 1 });
const send = (db, actor, id, body) => call(db, actor, 'POST', `${base}/${id}/messages`, body);

test('participant authorization, idempotency, read/delete isolation, recall and notifications', async () => {
  const { db, store } = await fixture();
  const c = await create(db); assert.equal(c.id, 1);
  assert.equal((await create(db)).id, c.id);
  await assert.rejects(call(db, 3, 'GET', `${base}/${c.id}`), error(403, 'CHAT_FORBIDDEN'));
  await assert.rejects(send(db, 3, c.id, { text: 'unauthorized' }), error(403, 'CHAT_FORBIDDEN'));
  const message = await send(db, 2, c.id, { text: 'secret', client_message_id: 'one' });
  assert.equal((await send(db, 2, c.id, { text: 'secret', client_message_id: 'one' })).id, message.id);
  await assert.rejects(send(db, 2, c.id, { text: 'changed', client_message_id: 'one' }), error(409, 'IDEMPOTENCY_CONFLICT'));
  assert.equal((await call(db, 1, 'GET', `${base}/${c.id}`)).unread_count, 1);
  await call(db, 1, 'PUT', `${base}/${c.id}/read`, {});
  assert.equal((await call(db, 1, 'GET', `${base}/${c.id}`)).unread_count, 0);
  await call(db, 1, 'DELETE', `${base}/${c.id}`);
  assert.equal((await call(db, 1, 'GET', `${base}/${c.id}`)).messages, undefined);
  assert.equal((await call(db, 2, 'GET', `${base}/${c.id}`)).messages.length, 1);
  await assert.rejects(call(db, 1, 'POST', `${base}/${c.id}/messages/${message.id}/recall`, {}), error(403, 'CHAT_FORBIDDEN'));
  await call(db, 2, 'POST', `${base}/${c.id}/messages/${message.id}/recall`, {});
  assert.equal((await call(db, 2, 'GET', `${base}/${c.id}`)).messages[0].text, '');
  assert.equal(store.get(name('notifications', `chat_${message.id}`)).fields.message.stringValue, 'Bạn có tin nhắn mới');
  const forward = { source_conversation_id: c.id, message_id: message.id, client_message_id: 'forward-recalled' };
  await assert.rejects(call(db, 2, 'POST', `${base}/${c.id}/forward`, forward), error(400, 'INVALID_CHAT'));
  await assert.rejects(call(db, 3, 'POST', `${base}/${c.id}/forward`, forward), error(403, 'CHAT_FORBIDDEN'));
  await assert.rejects(call(db, 2, 'POST', `${base}/999/forward`, forward), error(404, 'NOT_FOUND'));
});

test('conversation views include current item image and location', async () => {
  const { db, set, store } = await fixture();
  set('locations', 7, { id: int(7), name: str('Library') });
  const item = store.get(name('items', 1));
  const image = (id, url) => ({ mapValue: { fields: { id: int(id), item_id: int(1), image_url: str(url) } } });
  set('items', 1, { ...item.fields, location_id: int(7), images: { arrayValue: { values: [image(9, '/later'), image(3, '/first')] } } });
  const c = await create(db);
  assert.equal(c.item_image, '/first');
  assert.equal(c.item_location, 'Library');
  await send(db, 2, c.id, { text: 'hello' });
  const inbox = await call(db, 1, 'GET', base);
  assert.equal(inbox[0].item_image, '/first');
  assert.equal(inbox[0].item_location, 'Library');
});

test('concurrent sends and create serialize; a block or account revocation racing send is enforced', async () => {
  const f = await fixture(), { db } = f;
  const [a, b] = await Promise.all([create(db), create(db)]); assert.equal(a.id, b.id);
  const [m, n] = await Promise.all([send(db, 2, a.id, { text: 'same', client_message_id: 'x' }), send(db, 2, a.id, { text: 'same', client_message_id: 'x' })]);
  assert.equal(m.id, n.id);
  const row = f.store.get(name('chat_conversations', a.id));
  f.hook(() => f.set('chat_conversations', a.id, { ...row.fields, blocked_by_a: bool(true) }));
  await assert.rejects(send(db, 2, a.id, { text: 'blocked' }), error(409, 'CHAT_BLOCKED'));
  const changed = f.store.get(name('chat_conversations', a.id));
  f.set('chat_conversations', a.id, { ...changed.fields, blocked_by_a: bool(false) });
  const user = f.store.get(name('users', 2));
  f.hook(() => f.set('users', 2, { ...user.fields, status: str('DISABLED') }));
  await assert.rejects(send(db, 2, a.id, { text: 'revoked' }), error(401, 'INVALID_SESSION'));
});


test('forward references are idempotent and resolve ancestor recall without copies', async () => {
  const { db, store } = await fixture();
  const source = await create(db);
  const target = await call(db, 3, 'POST', base, { item_id: 1, recipient_id: 1 });
  const original = await send(db, 2, source.id, { text: 'shared only by the participant' });
  const input = { source_conversation_id: source.id, message_id: original.id, client_message_id: 'forward-one' };
  const route = `${base}/${target.id}/forward`;
  await assert.rejects(call(db, 3, 'POST', route, input), error(403, 'CHAT_FORBIDDEN'));
  await assert.rejects(call(db, 2, 'POST', route, input), error(403, 'CHAT_FORBIDDEN'));
  const first = await call(db, 1, 'POST', route, input);
  assert.equal(first.forwarded, true);
  assert.equal(first.text, original.text);
  assert.equal((await call(db, 1, 'POST', route, input)).id, first.id);
  await assert.rejects(call(db, 1, 'POST', route, { ...input, message_id: original.id + 100 }), error(409, 'IDEMPOTENCY_CONFLICT'));
  assert.equal(store.get(name('chat_messages', first.id)).fields.text.stringValue, '');
  assert.equal(store.get(name('notifications', `chat_${first.id}`)).fields.message.stringValue, 'Bạn có tin nhắn mới');
  const descendant = await call(db, 3, 'POST', route, {
    source_conversation_id: target.id, message_id: first.id, client_message_id: 'forward-two',
  });
  assert.equal(descendant.text, first.text);
  await call(db, 1, 'POST', `${base}/${target.id}/messages/${first.id}/recall`, {});
  assert.equal((await call(db, 3, 'GET', base))[0].last_message.text, '');
  const targetView = await call(db, 3, 'GET', `${base}/${target.id}`);
  assert.equal(targetView.messages.find(row => row.id === descendant.id).text, '');
  assert.equal((await call(db, 1, 'POST', route, input)).id, first.id);
  assert.equal((await call(db, 1, 'POST', route, input)).text, '');
});
