import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreItems } from '../src/controllers/firestore-items.ts';
import { HttpError } from '../src/http.ts';
import { accountIdentityKey } from '../src/repositories/firestore-accounts.ts';
import { createFirestore, FirestoreFailure } from '../src/repositories/firestore.ts';

const projectId = 'demo-unifind-items';
const emulator = 'http://127.0.0.1:8086';
const config = { projectId, emulator };
const name = (collection, id) => `projects/${projectId}/databases/(default)/documents/${collection}/${id}`;
const text = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const bool = booleanValue => ({ booleanValue });
const timestamp = timestampValue => ({ timestampValue });
const nil = { nullValue: null };
const date = '2026-01-01T00:00:00Z';
const zeroTime = '0001-01-01T00:00:00Z';
const row = (collection, id, fields) => ({ name: name(collection, id), fields });
const item = (id, extra = {}) => row('items', id, {
  title: text(`Item ${id}`), type: text('LOST'), status: text('LOST'), category_id: int(1), location_id: int(1), user_id: int(10),
  created_at: timestamp(date), is_hidden: bool(false), deleted_at: nil, ...extra,
});
const image = (itemId, id, order) => ({ mapValue: { fields: {
  id: int(id), item_id: int(itemId), sort_order: int(order), image_url: text(`/image/${id}`), is_primary: bool(order === 0),
  secret: text('not in DTO'),
} } });
const owner = row('users', 10, {
  name: text('Reporter'), email: text('reporter@example.test'), phone: text('0912 345 678'), student_id: text('student-secret'),
  firebase_uid: text('owner-uid'), status: text('ACTIVE'), role: text('ADMIN'), deleted_at: nil, auth_revoked_at: int(0),
  created_at: text(date), updated_at: timestamp(date), auth_provider: text('LOCAL'),
});
const items = [
  item(1, { is_locked: bool(true), views: int(8), images: { arrayValue: { values: [image(1, 12, 1), image(1, 11, 0), image(1, 10, 1)] } },
    user: { mapValue: { fields: { email: text('embedded-secret@example.test') } } }, client_request_id: text('private-request') }),
  item(2, { is_hidden: bool(true) }),
  item(3, { deleted_at: timestamp(date) }),
  item(4, { is_hidden: nil }),
  item(5, { deleted_at: undefined }),
  item(6, { is_hidden: undefined }),
  item(7, { is_hidden: int(0) }),
  item(8, { deleted_at: text('') }),
  item(9, { created_at: text('2026-01-01T00:00:00.000Z'), user_id: int(11), status: text('RETURNED') }),
  item(10, { created_at: timestamp('2026-01-01T00:00:00.000000001Z'), user_id: int(12), type: text('FOUND'), status: text('FOUND') }),
  item(11, { created_at: timestamp('2026-01-02T00:00:00Z'), user_id: int(13) }),
];
const docs = [
  ...items,
  row('categories', 1, { name: text('Electronics'), slug: text('electronics'), is_active: bool(false) }),
  row('locations', 1, { name: text('Library'), code: text('LIB'), is_active: bool(true), photos: text('["thumb"]') }),
  owner,
  row('users', 11, { name: text('Deleted reporter'), email: text('deleted@example.test'), deleted_at: timestamp(date) }),
  row('users', 12, { name: text('Possibly deleted'), email: text('unknown@example.test') }),
];

const path = '/api/v1/items';
function call(db, url = path, { method = 'GET', headers, identify } = {}) {
  const request = new Request(`https://preview.example${url}`, { method, headers });
  return handleFirestoreItems(request, new URL(request.url).pathname, db, identify);
}

async function data(promise) {
  const response = await promise;
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  return body.data;
}

function fixture(documents = docs, overrideQuery) {
  const calls = [];
  const db = createFirestore(config, async (url, options) => {
    const resource = url.slice(`${emulator}/v1/`.length);
    calls.push(resource);
    assert.equal(options.headers.Authorization, 'Bearer owner');
    if (options.method === 'GET') {
      const found = documents.find(document => document.name === resource);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    }
    assert.equal(resource, `${name('items', '').replace('/items/', '')}:runQuery`);
    const { structuredQuery } = JSON.parse(options.body);
    assert.deepEqual(structuredQuery.from, [{ collectionId: 'items' }]);
    assert.equal(structuredQuery.limit, 101);
    assert.equal('offset' in structuredQuery, false);
    const clauses = structuredQuery.where.compositeFilter.filters;
    assert.deepEqual(clauses.slice(0, 2), [
      { fieldFilter: { field: { fieldPath: 'is_hidden' }, op: 'EQUAL', value: bool(false) } },
      { unaryFilter: { field: { fieldPath: 'deleted_at' }, op: 'IS_NULL' } },
    ]);
    if (overrideQuery) return overrideQuery();
    const matches = documents.filter(document => document.name.startsWith(name('items', '')) && clauses.every(filter => {
      const { op, field, value } = filter.fieldFilter ?? filter.unaryFilter;
      return JSON.stringify(document.fields[field.fieldPath]) === JSON.stringify(op === 'IS_NULL' ? nil : value);
    }));
    const readTime = date;
    return Response.json(matches.length ? matches.slice(0, structuredQuery.limit).map(document => ({ document, readTime })) : [{ readTime }]);
  });
  return { db, calls };
}

const ids = list => list.items.map(item => item.id);
const issue = (status, code) => error => error instanceof HttpError && error.status === status && error.code === code;

test('public list filters, sorts, deduplicates joins and preserves exact numeric page metadata', async () => {
  const { db, calls } = fixture();
  const full = await data(call(db));
  assert.deepEqual({ ids: ids(full), total: full.total, page: full.page, limit: full.limit },
    { ids: [11, 10, 9, 1], total: 4, page: 0, limit: 0 });
  assert.equal(calls.filter(resource => resource === name('categories', 1)).length, 1);
  assert.equal(calls.filter(resource => resource === name('locations', 1)).length, 1);
  const results = await data(call(db, `${path}?type=LOST&status=LOST&category_id=1&location_id=1&user_id=10&limit=1&page=1`));
  assert.deepEqual(ids(results), [1]);
  assert.equal(results.total, 1);
  assert.deepEqual(await data(call(db, `${path}?type=LOST&user_id=10&limit=1&page=2`)), { items: [], total: 1, limit: 1, page: 2 });
  assert.deepEqual(await data(call(db, `${path}?location_id=2`)), { items: [], total: 0, limit: 0, page: 0 });
  assert.deepEqual(ids(await data(call(db, `${path}?sort=oldest&limit=1&page=2`))), [9]);
  assert.deepEqual(ids(await data(call(db, `${path}?sort=views&limit=2&page=-2`))), [1, 11]);
  assert.equal((await data(call(db, `${path}?limit=-1`))).limit, -1);
});

test('Vietnamese literal search filters before sorting and exact pagination', async () => {
  const rows = [item(21, { title: text('Điện THOẠI'), date: text('2026-01-02'), views: int(5) }),
    item(22, { title: text('Dien thoai'), color: text('ĐỎ'), date: text('2026-01-03'), views: int(9) }),
    item(23, { title: text('Book'), brand: text('Đại Việt'), date: text('bad') })];
  const { db } = fixture([...docs.filter(doc => !doc.name.startsWith(name('items', ''))), ...rows]);
  const found = await data(call(db, `${path}?search=DIEN%20thoai&sort=views&limit=1&page=1`));
  assert.deepEqual([ids(found), found.total], [[22], 2]);
  assert.deepEqual(ids(await data(call(db, `${path}?search=điện%20thoại&sort=views&limit=1&page=2`))), [21]);
  assert.deepEqual(ids(await data(call(db, `${path}?search=do`))), [22]);
  assert.deepEqual(ids(await data(call(db, `${path}?search=dai%20viet`))), [23]);
  assert.deepEqual(ids(await data(call(db, `${path}?search=%25`))), []);
  assert.deepEqual(ids(await data(call(db, `${path}?category=Electronics&location=Library&date_from=2026-01-03T00:00:00Z`))), [22]);
  assert.deepEqual(ids(await data(call(db, `${path}?category=Unknown`))), []);
  await assert.rejects(call(db, `${path}?search=${'a'.repeat(201)}`), issue(400, 'INVALID_REQUEST'));
  await assert.rejects(call(db, `${path}?date_from=2026-02-30T00:00:00Z`), issue(400, 'INVALID_REQUEST'));
});

test('detail is read-only and returns an allowlisted DTO with legacy defaults, masking and image order', async () => {
  const { db, calls } = fixture();
  const detail = await data(call(db, `${path}/1`));
  assert.deepEqual(detail, {
    id: 1, title: 'Item 1', type: 'LOST', status: 'LOST', category_id: 1, location_id: 1, user_id: 10, views: 8,
    is_hidden: false, is_locked: true, created_at: date, updated_at: zeroTime, date: '', time: '', description: '', color: '', brand: '',
    distinct_features: '', image_fingerprint: '', current_storage_location: '', custody_status: '',
    images: [
      { id: 11, item_id: 1, image_url: '/image/11', is_primary: true, sort_order: 0 },
      { id: 10, item_id: 1, image_url: '/image/10', is_primary: false, sort_order: 1 },
      { id: 12, item_id: 1, image_url: '/image/12', is_primary: false, sort_order: 1 },
    ],
    category: { id: 1, name: 'Electronics', slug: 'electronics', description: '', icon: '', is_active: false },
    location: { id: 1, name: 'Library', code: 'LIB', description: '', building: '', map_key: '', image_url: '', photos: '["thumb"]', is_active: true },
    user: { id: 10, name: 'Reporter', phone: '0912****78', email: 're***@example.test', student_id: '', role: 'ADMIN', auth_provider: 'LOCAL',
      status: 'ACTIVE', avatar: '', avatar_url: '', created_at: date, updated_at: date },
  });
  assert.equal(calls.length, 4);
  for (const id of [9, 10, 11]) {
    const found = await data(call(db, `${path}/${id}`));
    assert.deepEqual([found.user.id, found.user.email, found.user.phone, 'images' in found], [0, '', '', false]);
  }
});

test('detail does not distinguish hidden, deleted, missing or ambiguous visibility', async () => {
  const { db, calls } = fixture();
  for (const id of [2, 3, 4, 5, 6, 7, 8, 999]) await assert.rejects(call(db, `${path}/${id}`), issue(404, 'ITEM_NOT_FOUND'));
  assert.deepEqual(calls, [2, 3, 4, 5, 6, 7, 8, 999].map(id => name('items', id)));
});

test('credentials are checked through the persisted Firestore account without elevating visibility', async () => {
  const identity = { uid: 'owner-uid', email: 'reporter@example.test', provider: 'password', authenticatedAt: 10 };
  const binding = row('account_uids', await accountIdentityKey(identity.uid), { user_id: int(10) });
  const headers = { Authorization: 'Bearer mock' };
  const { db, calls } = fixture([...docs, binding]);
  await assert.rejects(call(db, path, { headers }), issue(401, 'INVALID_SESSION'));
  await assert.rejects(call(db, path, { headers, identify: async () => { throw new HttpError(401, 'INVALID_SESSION', 'Rejected'); } }), issue(401, 'INVALID_SESSION'));
  assert.deepEqual(calls, []);
  assert.equal((await data(call(db, `${path}/1`, { headers, identify: async () => identity }))).user.email, 're***@example.test');
  await assert.rejects(call(db, `${path}/2`, { headers, identify: async () => identity }), issue(404, 'ITEM_NOT_FOUND'));
  await assert.rejects(call(db, `${path}/1`, { headers, identify: async () => ({ ...identity, authenticatedAt: 0 }) }), issue(401, 'INVALID_SESSION'));
});

test('unsupported routes, syntax, filter semantics and excessive page offsets perform no item reads', async () => {
  const { db, calls } = fixture();
  for (const suffix of ['/request/api-key', '-nearby']) assert.equal(await call(db, path + suffix), undefined);
  for (const suffix of ['/user/me', '/1/contact']) await assert.rejects(call(db, path + suffix), issue(401, 'INVALID_SESSION'));
  for (const method of ['POST', 'HEAD', 'DELETE', 'PATCH']) assert.equal(await call(db, path, { method }), undefined);
  for (const suffix of ['/0', '/01', '/foo', '?limit=51', '?page=7', '?page=9007199254740991', '?page=1.5', '?category_id=-1', '?location_id=1e2', '?sort=bad', '?page=1&page=2']) {
    await assert.rejects(call(db, path + suffix), issue(400, 'INVALID_REQUEST'));
  }
  for (const query of ['cursor=abc']) {
    await assert.rejects(call(db, `${path}?${query}`), issue(400, 'FIRESTORE_ITEM_QUERY_UNSUPPORTED'));
  }
  assert.deepEqual(calls, []);
});

test('read budgets never emit partial pages, and malformed Firestore responses fail closed', async () => {
  const overflow = fixture(Array.from({ length: 101 }, (_, index) => item(index + 1)));
  await assert.rejects(call(overflow.db), issue(503, 'FIRESTORE_ITEM_READ_LIMIT'));
  assert.equal(overflow.calls.length, 1);

  const manyJoins = fixture([...docs.filter(doc => !doc.name.startsWith(name('items', ''))),
    ...Array.from({ length: 39 }, (_, index) => item(index + 1, { user_id: int(index + 1) }))]);
  await assert.rejects(call(manyJoins.db, `${path}?limit=50`), issue(503, 'FIRESTORE_ITEM_READ_LIMIT'));
  assert.equal(manyJoins.calls.length, 1);

  for (const response of [Response.json([{ error: 'provider error' }]), Response.json([{ document: items[1] }]),
    Response.json([{ document: items[0] }, { document: items[0] }]), Response.json({ documents: [] }),
    new Response('x'.repeat(2 * 1024 * 1024 + 1)), new Response(null, { status: 503 })]) {
    const invalid = fixture(docs, () => response);
    await assert.rejects(call(invalid.db), FirestoreFailure);
    assert.equal(invalid.calls.length, 1);
  }
  const missingCategory = fixture(docs.filter(doc => doc.name !== name('categories', 1)));
  await assert.rejects(call(missingCategory.db, `${path}/1`), FirestoreFailure);
  const badImage = fixture([item(1, { images: { arrayValue: { values: [image(9, 11, 0)] } } })]);
  await assert.rejects(call(badImage.db, `${path}/1`), FirestoreFailure);
});

test('emulator runs a bounded multi-field Firestore query and detail leaves the source unchanged',
  { skip: process.env.FIRESTORE_ITEMS_EMULATOR_HOST !== '127.0.0.1:8086' && process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8085' }, async () => {
    const db = createFirestore({ ...config, emulator: process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8085' ? 'http://127.0.0.1:8085' : emulator });
    await db.transact(async () => ({ result: null, writes: docs.map(update => ({ update })) }));
    const source = await db.get('items', '1');
    const result = await data(call(db, `${path}?status=LOST&type=LOST&category_id=1&location_id=1&user_id=10&limit=2&page=1`));
    assert.deepEqual(ids(result), [1]);
    assert.equal(result.total, 1);
    const none = await data(call(db, `${path}?status=PRIVATE`));
    assert.deepEqual(none, { items: [], total: 0, limit: 0, page: 0 });
    assert.equal((await data(call(db, `${path}/1`))).views, 8);
    assert.deepEqual(await db.get('items', '1'), source);
    for (const id of [2, 3, 4, 5, 6, 7, 8]) await assert.rejects(call(db, `${path}/${id}`), issue(404, 'ITEM_NOT_FOUND'));
  });
