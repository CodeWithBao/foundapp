import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreCatalog } from '../src/controllers/firestore-catalog.ts';
import { failure, HttpError } from '../src/http.ts';
import { firestoreAccounts } from '../src/repositories/firestore-accounts.ts';
import { createFirestore } from '../src/repositories/firestore.ts';

const emulator = 'http://127.0.0.1:8085';
const enabled = process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8085';
const text = stringValue => ({ stringValue });
const integer = value => ({ integerValue: String(value) });

async function fixture() {
  const config = { projectId: `demo-catalog-${crypto.randomUUID().slice(0, 12)}`, emulator };
  const db = createFirestore(config);
  const identity = {
    uid: 'catalog-operator', email: 'operator@example.test', emailVerified: true, provider: 'password', authenticatedAt: 100,
  };
  const { account } = await firestoreAccounts(db).enroll(identity.uid, identity.email, () => ({
    name: 'Catalog operator', phone: '', studentId: '', provider: 'LOCAL',
  }));
  const changeActor = fields => db.transact(async tx => {
    const existing = await db.get('users', String(account.id), tx);
    return { result: null, writes: [{ update: { ...existing, fields: { ...existing.fields, ...fields } } }] };
  });
  const seed = (collection, id, fields) => db.transact(async () => ({
    result: null, writes: [{ update: { name: db.name(collection, String(id)), fields }, currentDocument: { exists: false } }],
  }));
  const route = async (method, suffix, body, actor = async () => identity, routeDb = db) => {
    const path = `/api/v1/${suffix}`;
    const request = new Request('https://example.test' + path, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    let response;
    try {
      response = await handleFirestoreCatalog(request, path, routeDb, actor);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      response = failure(error);
    }
    return response && { status: response.status, body: await response.json() };
  };
  return { db, config, identity, route, seed, changeActor };
}

test('Firestore catalog persists the legacy DTO and allocates stable IDs above imported rows', { skip: !enabled }, async () => {
  const { db, route, seed, changeActor } = await fixture();
  await changeActor({ role: text('ADMIN') });
  await seed('categories', 2, { name: text('Older row'), slug: text('older') });
  await seed('categories', 10, { name: text('Imported'), slug: text('imported'), internal: text('keep') });
  await seed('counters', 'locations', { last_id: integer(41) });
  const category = { name: ' Sách ', slug: ' books ', icon: ' book ', id: 900, hidden: 'ignore me' };
  assert.equal((await route('POST', 'categories', { ...category, slug: 'imported' })).body.error, 'CATALOG_CONFLICT');
  assert.equal((await route('POST', 'categories', { name: 'Missing slug' })).status, 400);
  const created = await route('POST', 'categories', category);
  assert.deepEqual(created, {
    status: 201, body: { success: true, data: { id: 11, name: 'Sách', slug: 'books', description: '', icon: 'book', is_active: true }, message: 'Category created' },
  });
  assert.equal((await route('PUT', 'categories/10', { slug: 'books' })).body.error, 'CATALOG_CONFLICT');
  assert.equal((await route('PUT', 'categories/01', {})).status, 400);
  assert.equal((await route('PUT', 'categories/12', {})).status, 404);
  const updated = await route('PUT', 'categories/10', { slug: 'renamed', description: ' Tầng 1\r\nTầng 2 ', is_active: false, id: 90 });
  assert.deepEqual(updated.body.data, { id: 10, name: 'Imported', slug: 'renamed', description: 'Tầng 1\nTầng 2', icon: '', is_active: false });
  assert.deepEqual((await db.get('categories', '10')).fields.internal, text('keep'));
  assert.deepEqual((await route('PUT', 'categories/10', { slug: 'renamed' })).body.data, updated.body.data);
  assert.deepEqual((await route('POST', 'categories', { ...category, slug: 'imported' })).body.data.id, 12);

  const image_url = '/campus/places/library.webp';
  const location = {
    name: ' Thư viện ', code: ' LIB ', image_url,
    photos: JSON.stringify([{ url: image_url, id: 'cover', caption: ' Thư viện ', is_cover: true, secret: 'ignore' }]),
  };
  const gallery = JSON.stringify([{ id: 'cover', url: image_url, caption: 'Thư viện', is_cover: true }]);
  assert.equal((await route('POST', 'locations', { ...location, image_url: 'http://example.test/image.png' })).status, 400);
  assert.equal((await route('POST', 'locations', { ...location, photos: '[broken' })).status, 400);
  for (const media of [{ image_url: 'data:image/jpeg;base64,AAAA' }, { photos: JSON.stringify([{ url: 'data:image/png;base64,AAAA' }]) }]) {
    const rejected = await route('POST', 'locations', { ...location, ...media });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error, 'CATALOG_IMAGE_URL_REQUIRED');
  }
  assert.deepEqual((await route('POST', 'locations', location)).body.data, {
    id: 42, name: 'Thư viện', code: 'LIB', description: '', building: '', map_key: '', image_url, photos: gallery, is_active: true,
  });
  assert.equal((await route('POST', 'locations', location)).body.error, 'CATALOG_CONFLICT');
  assert.equal((await route('PUT', 'locations/42', { image_url: '', photos: '[]' })).body.data.photos, '[]');

  await seed('items', 9, { category_id: integer(11), location_id: integer(42) });
  for (const path of ['categories/10', 'categories/11', 'locations/42']) {
    const blocked = await route('DELETE', path);
    assert.equal(blocked.status, 503);
    assert.equal(blocked.body.error, 'CATALOG_DELETE_NOT_READY');
    assert.equal((await route('GET', path, undefined, () => assert.fail('GET must be public'))).status, 200);
  }
});

test('Firestore catalog rechecks actor authority after request authorization', { skip: !enabled }, async () => {
  const { db, route, identity, changeActor, config } = await fixture();
  const body = { name: 'Requires admin', slug: 'secured' };
  const claimedAdmin = async () => ({ ...identity, role: 'ADMIN' });
  assert.equal((await route('POST', 'categories', body, claimedAdmin)).status, 403);
  const missingSession = async () => { throw new HttpError(401, 'INVALID_SESSION', 'Session missing'); };
  assert.equal((await route('POST', 'categories', body, missingSession)).status, 401);

  for (const [liveChange, expected] of [
    [{ role: text('STAFF') }, 403],
    [{ auth_revoked_at: integer(identity.authenticatedAt) }, 401],
  ]) {
    await changeActor({ role: text('ADMIN'), auth_revoked_at: integer(0) });
    let entered = false;
    const raceDb = createFirestore(config, async (url, init) => {
      if (!entered && url.endsWith(':beginTransaction')) {
        entered = true;
        await changeActor(liveChange);
      }
      return fetch(url, init);
    });
    assert.equal((await route('POST', 'categories', body, claimedAdmin, raceDb)).status, expected);
    assert.equal(entered, true);
    assert.equal(await db.get('counters', 'categories'), null);
    assert.deepEqual((await route('GET', 'categories')).body.data, []);
  }
});

test('concurrent Firestore catalog writes preserve unique keys and numeric IDs', { skip: !enabled }, async () => {
  const { route, changeActor } = await fixture();
  await changeActor({ role: text('ADMIN') });
  const responses = await Promise.all([
    route('POST', 'categories', { name: 'First', slug: 'shared' }),
    route('POST', 'categories', { name: 'Second', slug: 'shared' }),
  ]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 409]);
  assert.equal(responses.find(({ status }) => status === 409).body.error, 'CATALOG_CONFLICT');
  const other = await route('POST', 'categories', { name: 'Other', slug: 'other' });
  assert.equal(other.body.data.id, 2);
  const collision = await Promise.all([
    route('PUT', 'categories/1', { slug: 'new' }),
    route('PUT', 'categories/2', { slug: 'new' }),
  ]);
  assert.deepEqual(collision.map(({ status }) => status).sort(), [200, 409]);
  const distinct = await Promise.all([
    route('POST', 'categories', { name: 'Third', slug: 'third' }),
    route('POST', 'categories', { name: 'Fourth', slug: 'fourth' }),
  ]);
  assert.deepEqual(distinct.map(({ status }) => status), [201, 201]);
  assert.deepEqual(distinct.map(({ body }) => body.data.id).sort(), [3, 4]);
  const rows = (await route('GET', 'categories')).body.data;
  assert.deepEqual(rows.map(({ id }) => id), [1, 2, 3, 4]);
  assert.equal(rows.filter(({ slug }) => slug === 'new').length, 1);
});
