import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreAccountData } from '../src/controllers/firestore-account-data.ts';
import { HttpError } from '../src/http.ts';
import { notificationCreateWrite } from '../src/repositories/firestore-account-data.ts';
import { accountIdentityKey } from '../src/repositories/firestore-accounts.ts';
import { createFirestore, FirestoreFailure } from '../src/repositories/firestore.ts';

const projectId = 'demo-unifind-account-data';
const emulator = 'http://127.0.0.1:8087';
const baseName = `projects/${projectId}/databases/(default)/documents`;
const name = (collection, id) => `${baseName}/${collection}/${id}`;
const notificationPath = '/api/v1/notifications';
const savedPath = '/api/v1/saved-items';
const text = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const bool = booleanValue => ({ booleanValue });
const timestamp = timestampValue => ({ timestampValue });
const nil = { nullValue: null };
const time = '2026-01-01T00:00:00Z';
const row = (collection, id, fields, createTime = time) => ({ name: name(collection, id), fields, createTime, updateTime: createTime });
const identity = id => ({ uid: `uid-${id}`, email: `u${id}@example.test`, authenticatedAt: 20 });
const issue = (status, code) => error => error instanceof HttpError && error.status === status && error.code === code;

async function user(id, extra = {}) {
  const { uid, email } = identity(id);
  return [row('account_uids', await accountIdentityKey(uid), { user_id: int(id) }), row('users', id, {
    name: text('User'), email: text(email), role: text('USER'), status: text('ACTIVE'), deleted_at: nil,
    firebase_uid: text(uid), auth_revoked_at: int(0), created_at: timestamp(time), updated_at: timestamp(time), ...extra,
  })];
}

function item(id, extra = {}) {
  return row('items', id, {
    title: text(`Item ${id}`), type: text('LOST'), status: text('LOST'), category_id: int(1), location_id: int(1),
    is_hidden: bool(false), deleted_at: nil, private_field: text('not exposed'), ...extra,
  });
}

function note(id, userId, createdAt = time, createTime = time) {
  const { update } = notificationCreateWrite({ name }, id, { userId, title: `Note ${id}`, message: 'Hello', type: 'CLAIM_UPDATED', createdAt });
  return { ...update, createTime, updateTime: createTime };
}

function fixture(seed, { abortNextCommit, queryOverride, batchOverride } = {}) {
  const documents = new Map(seed.map(document => [document.name, document]));
  const calls = [];
  let commits = 0;
  let tx = 0;
  const db = createFirestore({ projectId, emulator }, async (url, options) => {
    const resource = url.slice(`${emulator}/v1/`.length);
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    calls.push({ resource, body });
    assert.equal(options.headers.Authorization, 'Bearer owner');
    if (options.method === 'GET') {
      const document = documents.get(resource);
      return document ? Response.json(document) : new Response(null, { status: 404 });
    }
    if (resource === `${baseName}:beginTransaction`) return Response.json({ transaction: `txn-${++tx}` });
    if (resource === `${baseName}:rollback`) return Response.json({});
    if (resource === `${baseName}:batchGet`) {
      if (batchOverride && !body.transaction) return batchOverride(body);
      return Response.json(body.documents.toReversed().map(key => documents.has(key) ? { found: documents.get(key) } : { missing: key }));
    }
    if (resource === `${baseName}:commit`) {
      if (abortNextCommit) {
        const abort = abortNextCommit;
        abortNextCommit = undefined;
        abort(documents);
        return Response.json({ error: { status: 'ABORTED' } }, { status: 409 });
      }
      const updateTime = `2026-01-01T00:00:${String(++commits).padStart(2, '0')}Z`;
      for (const { update, currentDocument } of body.writes) {
        const previous = documents.get(update.name);
        if (currentDocument?.exists === false) assert.equal(previous, undefined);
        if (currentDocument?.updateTime) assert.equal(previous.updateTime, currentDocument.updateTime);
        documents.set(update.name, { ...update, createTime: previous?.createTime ?? updateTime, updateTime });
      }
      return Response.json({ commitTime: updateTime });
    }
    assert.equal(resource, `${baseName}:runQuery`);
    if (queryOverride) return queryOverride(body);
    const { structuredQuery: query } = body;
    assert.deepEqual(query.from, [{ collectionId: 'notifications' }]);
    assert.deepEqual(query.orderBy, [{ field: { fieldPath: 'created_at' }, direction: 'DESCENDING' }]);
    assert.equal('offset' in query, false);
    const { field, op, value } = query.where.fieldFilter;
    assert.deepEqual([field.fieldPath, op], ['user_id', 'EQUAL']);
    const matches = [...documents.values()].filter(doc => doc.name.startsWith(name('notifications', '')) &&
      doc.fields.user_id?.integerValue === value.integerValue).sort((a, b) =>
      b.fields.created_at.timestampValue.localeCompare(a.fields.created_at.timestampValue) || b.name.localeCompare(a.name));
    return Response.json(matches.length ? matches.slice(0, query.limit).map(document => ({ document })) : [{ readTime: time }]);
  });
  return { db, calls, documents };
}

function call(db, url, method = 'GET', id = 1, body) {
  const request = new Request(`https://preview.example${url}`, { method, body: body && JSON.stringify(body) });
  return handleFirestoreAccountData(request, new URL(request.url).pathname, db, id == null ? undefined : async () => typeof id === 'number' ? identity(id) : id);
}

async function data(response) {
  const result = await response;
  assert.equal(result.status, 200);
  const json = await result.json();
  assert.equal(json.success, true);
  return json.data;
}

test('notification listing is user-scoped, newest-first with a tie-break, bounded, and supports opaque IDs', async () => {
  const seed = [...await user(1), ...await user(2), note('claim_1_created', 1), note('claim_2_created', 1),
    note('claim_3_created', 2, '2026-01-01T00:00:01Z')];
  const { db, calls } = fixture(seed);
  const list = await data(call(db, `${notificationPath}?limit=1`));
  assert.deepEqual(list, [{ id: 'claim_2_created', user_id: 1, title: 'Note claim_2_created', message: 'Hello', type: 'CLAIM_UPDATED',
    related_id: 0, is_read: false, created_at: time, updated_at: time }]);
  assert.equal(calls.find(call => call.body?.structuredQuery).body.structuredQuery.limit, 1);
  assert.deepEqual((await data(call(db, notificationPath, 'GET', 2))).map(row => row.id), ['claim_3_created']);
  assert.equal(calls.filter(call => call.body?.structuredQuery).at(-1).body.structuredQuery.limit, 100);
  for (const query of ['limit=101', 'limit=1&limit=2', 'user_id=2']) {
    await assert.rejects(call(db, `${notificationPath}?${query}`), issue(400, 'INVALID_REQUEST'));
  }
  await assert.rejects(call(db, `${notificationPath}/__name__/read`, 'PUT'), issue(400, 'INVALID_REQUEST'));
  const contaminated = fixture(seed, { queryOverride: () => Response.json([{ document: seed.at(-1) }]) });
  await assert.rejects(call(contaminated.db, notificationPath), FirestoreFailure);
});

test('read operations are idempotent, isolated and cover unloaded history without reading future backdated events', async () => {
  const history = Array.from({ length: 105 }, (_, i) => note(`old_${String(i).padStart(3, '0')}`, 1));
  const { db, calls, documents } = fixture([...await user(1), ...await user(2), ...history, note('off-limits', 2)]);
  const mark = id => call(db, `${notificationPath}/${id}/read`, 'PUT', 1, { user_id: 2, is_read: false });
  assert.equal(await data(mark('off-limits')), null);
  assert.equal(await data(mark('missing')), null);
  assert.equal(await data(mark('old_104')), null);
  assert.equal(await data(mark('old_104')), null);
  assert.equal(documents.get(name('notifications', 'old_104')).fields.is_read.booleanValue, true);
  assert.equal(calls.flatMap(call => call.body?.writes ?? []).length, 1);
  assert.equal((await data(call(db, `${notificationPath}?limit=1`)))[0].is_read, true);
  await data(call(db, `${notificationPath}/read-all`, 'PUT'));
  assert.equal(calls.flatMap(call => call.body?.writes ?? []).length, 2);
  assert.ok((await data(call(db, notificationPath))).every(row => row.is_read));
  // The cutoff is effective even for an old row that was not part of the bounded list.
  await data(mark('old_000'));
  assert.equal(calls.flatMap(call => call.body?.writes ?? []).length, 2);
  assert.equal((await data(call(db, notificationPath, 'GET', 2)))[0].is_read, false);
  const marker = documents.get(name('notification_reads', 1));
  // Compare Firestore createTime at full precision, not the event's created_at.
  const backdated = note('z_after_read_all', 1, time, marker.updateTime.replace('Z', '.000001Z'));
  documents.set(backdated.name, backdated);
  assert.equal((await data(call(db, `${notificationPath}?limit=1`)))[0].is_read, false);
  await data(call(db, `${notificationPath}/read-all`, 'PUT'));
  assert.equal((await data(call(db, `${notificationPath}?limit=1`)))[0].is_read, true);
  assert.notEqual(documents.get(name('notification_reads', 1)).fields.revision.stringValue, marker.fields.revision.stringValue);
});

test('all endpoints require Firebase identity and current Firestore authority, including transaction retries', async () => {
  const { db, calls } = fixture([...await user(1), ...await user(2, { status: text('BLOCKED') }),
    ...await user(3, { deleted_at: timestamp(time) }), ...await user(4, { auth_revoked_at: int(20) }),
    ...await user(5, { role: text('unrecognized') }), ...await user(6, { email: text('changed@example.test') })]);
  for (const [path, method] of [[notificationPath, 'GET'], [`${notificationPath}/read-all`, 'PUT'], [`${notificationPath}/note/read`, 'PUT'],
    [savedPath, 'GET'], [`${savedPath}/status?ids=1`, 'GET'], [`${savedPath}/1`, 'PUT'], [`${savedPath}/1`, 'DELETE']]) {
    await assert.rejects(call(db, path, method, null), issue(401, 'INVALID_SESSION'));
    for (const id of [2, 3, 4, 5, 6]) await assert.rejects(call(db, path, method, id), issue(401, 'INVALID_SESSION'));
    await assert.rejects(call(db, path, method, 7), issue(404, 'PROFILE_NOT_REGISTERED'));
  }
  assert.equal(calls.some(call => call.body?.structuredQuery || call.body?.writes ||
    (call.body?.documents ?? [call.resource]).some(name => /\/(notifications|saved_items|notification_reads)\//.test(name))), false);
  const retry = fixture([...await user(1)], { abortNextCommit(documents) {
    documents.get(name('users', 1)).fields.auth_revoked_at = int(20);
  } });
  await assert.rejects(call(retry.db, `${notificationPath}/read-all`, 'PUT'), issue(401, 'INVALID_SESSION'));
  assert.equal(retry.documents.has(name('notification_reads', 1)), false);
  assert.equal(retry.calls.filter(call => call.body?.transaction && call.body?.documents?.[0] === name('users', 1)).length, 2);
  assert.equal(await call(db, `${savedPath}/status`, 'POST', null), undefined);
});

test('saved items are isolated, idempotent, pageable, and filtered only by live public item fields', async () => {
  const { db, calls, documents } = fixture([...await user(1), ...await user(2), item(1), item(2, { type: text('FOUND'), status: text('RETURNED') }),
    item(3, { is_hidden: bool(true) }), item(4, { deleted_at: timestamp(time) }), item(5, { deleted_at: undefined })]);
  for (const id of [3, 4, 5, 6]) await assert.rejects(call(db, `${savedPath}/${id}`, 'PUT'), issue(404, 'ITEM_UNAVAILABLE'));
  for (const id of [1, 2, 2]) assert.deepEqual(await data(call(db, `${savedPath}/${id}`, 'PUT')), { item_id: id, saved: true });
  assert.deepEqual(await data(call(db, `${savedPath}/status?ids=02,1,2,3`)), { items: [
    { item_id: 2, saved: true }, { item_id: 1, saved: true }, { item_id: 3, saved: false },
  ] });
  assert.deepEqual(await data(call(db, `${savedPath}/status?ids=1,2`, 'GET', 2)), { items: [
    { item_id: 1, saved: false }, { item_id: 2, saved: false },
  ] });
  const saved = await data(call(db, `${savedPath}?limit=1`));
  assert.deepEqual([saved.page, saved.limit, saved.total, saved.items[0].item_id], [1, 1, 2, 2]);
  assert.equal(saved.items[0].item.private_field, undefined);
  assert.equal(calls.at(-1).body.documents.length, 1);
  assert.equal((await data(call(db, `${savedPath}?type=FOUND&status=RETURNED&search=iTeM`))).total, 1);
  assert.equal((await data(call(db, `${savedPath}?search=not%20exposed`))).total, 0);
  documents.get(name('items', 2)).fields.is_hidden = bool(true);
  const hidden = await data(call(db, `${savedPath}?limit=1`));
  assert.deepEqual(hidden.items, [{ item_id: 2, saved_at: saved.items[0].saved_at, available: false }]);
  assert.equal((await data(call(db, `${savedPath}?type=FOUND`))).total, 0);
  assert.deepEqual(await data(call(db, `${savedPath}/2`, 'PUT')), { item_id: 2, saved: true });
  for (const id of [2, 1, 1]) assert.deepEqual(await data(call(db, `${savedPath}/${id}`, 'DELETE')), { item_id: id, saved: false });
  assert.deepEqual(await data(call(db, savedPath)), { items: [], total: 0, page: 1, limit: 20 });
});

test('saved work is capped and malformed batch point reads fail closed', async () => {
  const entries = Array.from({ length: 100 }, (_, i) => ({ mapValue: { fields: { item_id: int(i + 1), saved_at: timestamp(time) } } }));
  const seed = [...await user(1), item(101), row('saved_items', 1, { user_id: int(1), entries: { arrayValue: { values: entries } } })];
  const { db, calls } = fixture(seed);
  await assert.rejects(call(db, `${savedPath}/101`, 'PUT'), issue(409, 'SAVED_ITEMS_LIMIT'));
  const list = await data(call(db, `${savedPath}?limit=100`));
  assert.deepEqual([list.items.length, list.total, list.items[0].item_id], [100, 100, 100]);
  assert.equal(calls.filter(call => call.body?.documents?.length === 20).length, 5);
  await assert.rejects(call(db, `${savedPath}/status?ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`), issue(400, 'INVALID_REQUEST'));
  const mismatch = fixture(seed, { batchOverride: () => Response.json([{ missing: name('items', 'unexpected') }]) });
  await assert.rejects(call(mismatch.db, `${savedPath}?limit=1`), FirestoreFailure);
});

test('local Firestore roundtrip verifies native ordering, server commit cutoffs and batched saved item reads',
  { skip: process.env.FIRESTORE_ACCOUNT_DATA_EMULATOR_HOST !== '127.0.0.1:8087' && process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8085' }, async () => {
    const db = createFirestore({ projectId, emulator: process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8085' ? 'http://127.0.0.1:8085' : emulator });
    const actorId = 1000 + Math.floor(Math.random() * 1_000_000_000);
    const old = `test_${actorId}_a`;
    const newer = `test_${actorId}_z`;
    const seeds = [...await user(actorId), item(actorId)];
    const cleanup = [...seeds.map(row => row.name), name('notifications', old), name('notifications', newer),
      name('notification_reads', actorId), name('saved_items', actorId)];
    const notification = id => notificationCreateWrite(db, id, { userId: actorId, title: 'Title', message: 'Message', type: 'CLAIM_UPDATED', createdAt: time });
    try {
      await db.transact(async () => ({ result: null, writes: [...seeds.map(({ name, fields }) => ({ update: { name, fields } })), notification(old)] }));
      assert.equal((await data(call(db, notificationPath, 'GET', actorId)))[0].is_read, false);
      await data(call(db, `${notificationPath}/read-all`, 'PUT', actorId));
      await db.transact(async () => ({ result: null, writes: [notification(newer)] }));
      const notes = await data(call(db, notificationPath, 'GET', actorId));
      assert.deepEqual(notes.map(row => [row.id, row.is_read]), [[newer, false], [old, true]]);
      await data(call(db, `${notificationPath}/${newer}/read`, 'PUT', actorId));
      assert.ok((await data(call(db, notificationPath, 'GET', actorId))).every(row => row.is_read));
      await data(call(db, `${notificationPath}/read-all`, 'PUT', actorId));
      assert.ok((await data(call(db, notificationPath, 'GET', actorId))).every(row => row.is_read));
      await data(call(db, `${savedPath}/${actorId}`, 'PUT', actorId));
      const saved = await data(call(db, savedPath, 'GET', actorId));
      assert.deepEqual([saved.items[0].item.id, saved.total], [actorId, 1]);
      await data(call(db, `${savedPath}/${actorId}`, 'DELETE', actorId));
    } finally {
      await db.transact(async () => ({ result: null, writes: cleanup.map(deleteName => ({ delete: deleteName })) }));
    }
  });
