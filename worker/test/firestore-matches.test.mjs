import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreMatches } from '../src/controllers/firestore-matches.ts';
import { HttpError } from '../src/http.ts';
import { accountIdentityKey } from '../src/repositories/firestore-accounts.ts';
import { createFirestore } from '../src/repositories/firestore.ts';

const projectId = 'demo-match-test';
const emulator = 'http://127.0.0.1:8086';
const name = (c, id) => `projects/${projectId}/databases/(default)/documents/${c}/${id}`;
const s = stringValue => ({ stringValue });
const n = value => ({ integerValue: String(value) });
const b = booleanValue => ({ booleanValue });
const nil = { nullValue: null };
const doc = (c, id, fields) => ({ name: name(c, id), fields });
const item = (id, type, extra = {}) => doc('items', id, { title: s('Điện thoại'), type: s(type), status: s(type),
  category_id: n(1), location_id: n(1), user_id: n(type === 'LOST' ? 10 : 11), date: s('2026-01-01'),
  description: s(''), distinct_features: s('private proof'), image_fingerprint: s('0123456789abcdef'),
  color: s('Đỏ'), brand: s('Samsung'), is_locked: b(false), is_hidden: b(false), deleted_at: nil, ...extra });
const identity = { uid: 'owner', email: 'owner@example.test', authenticatedAt: 10 };
async function fixture(items) {
  const documents = [
    doc('account_uids', await accountIdentityKey(identity.uid), { user_id: n(10) }),
    doc('users', 10, { firebase_uid: s('owner'), email: s(identity.email), name: s('Owner'), role: s('USER'), status: s('ACTIVE'), deleted_at: nil, auth_revoked_at: n(0), created_at: s('2026-01-01T00:00:00Z'), updated_at: s('2026-01-01T00:00:00Z') }),
    doc('users', 11, { name: s('Finder'), email: s('secret@example.test'), deleted_at: nil }),
    doc('categories', 1, { name: s('Phones'), slug: s('phones') }),
    doc('locations', 1, { name: s('Library'), code: s('LIB') }), ...items,
  ];
  const calls = [];
  const db = createFirestore({ projectId, emulator }, async (url, options) => {
    const resource = url.slice(`${emulator}/v1/`.length);
    calls.push({ resource, method: options.method });
    if (options.method === 'GET') {
      const found = documents.find(row => row.name === resource);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    }
    const query = JSON.parse(options.body).structuredQuery;
    assert.ok(query.limit === 25 || query.limit === 101);
    const filters = query.where.compositeFilter.filters;
    const found = documents.filter(row => row.name.startsWith(name('items', '')) && filters.every(filter => {
      const condition = filter.fieldFilter ?? filter.unaryFilter;
      return JSON.stringify(row.fields[condition.field.fieldPath]) === JSON.stringify(condition.op === 'IS_NULL' ? nil : condition.value);
    })).slice(0, query.limit);
    return Response.json(found.length ? found.map(document => ({ document })) : [{ readTime: '2026-01-01T00:00:00Z' }]);
  });
  const call = (path, identify = async () => identity) => handleFirestoreMatches(new Request(`https://example.test${path}`), path, db, identify);
  return { call, calls };
}
const unavailable = error => error instanceof HttpError && error.status === 503 && error.code === 'MATCHES_UNAVAILABLE';

test('Firestore matching uses legacy weights, scoped eligibility and public redaction', async () => {
  const { call, calls } = await fixture([item(1, 'LOST'), item(2, 'FOUND'), item(3, 'FOUND', { is_locked: b(true) }),
    item(4, 'FOUND', { is_hidden: b(true) }), item(5, 'FOUND', { status: s('RETURNED') })]);
  const response = await call('/api/v1/matches/user');
  const rows = (await response.json()).data;
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].lostItem.id, rows[0].foundItem.id, rows[0].score], [1, 2, 100]);
  assert.deepEqual(rows[0].breakdown, { category: 20, text: 25, image: 25, location: 10, date: 10, color: 5, brand: 5, total: 100 });
  assert.doesNotMatch(JSON.stringify(rows), /private proof|0123456789abcdef|secret@example/);
  assert.equal((await (await call('/api/v1/matches/item/1')).json()).data.length, 1);
  await assert.rejects(call('/api/v1/matches/item/2'), error => error.code === 'MATCH_ITEM_NOT_FOUND');
  assert.equal(calls.some(call => call.method !== 'GET' && !call.resource.endsWith(':runQuery')), false);
});

test('matching rejects closed or returned owned source items without querying candidates', async () => {
  for (const [type, status] of [['LOST', 'CLOSED'], ['FOUND', 'RETURNED']]) {
    const source = item(99, type, { user_id: n(10), status: s(status) });
    const { call, calls } = await fixture([source, item(2, type === 'LOST' ? 'FOUND' : 'LOST')]);
    await assert.rejects(call('/api/v1/matches/item/99'), error => error.code === 'MATCH_ITEM_NOT_FOUND');
    assert.equal(calls.some(entry => entry.resource.endsWith(':runQuery')), false);
  }
});

test('Firestore matching rejects overflow instead of returning an incomplete match set', async () => {
  const { call } = await fixture([item(1, 'LOST'), ...Array.from({ length: 101 }, (_, i) => item(i + 10, 'FOUND'))]);
  await assert.rejects(call('/api/v1/matches/item/1'), unavailable);
  await assert.rejects(call('/api/v1/matches/user'), unavailable);
  const owned = await fixture(Array.from({ length: 25 }, (_, i) => item(i + 1, 'LOST')));
  await assert.rejects(owned.call('/api/v1/matches/user'), unavailable);
});
