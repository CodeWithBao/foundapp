import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleCatalog } from '../src/controllers/catalog.ts';
import { handleFirestoreCatalog } from '../src/controllers/firestore-catalog.ts';
import { failure, HttpError } from '../src/http.ts';

const enabled = process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8085';

async function responseFor(handler, path, method = 'GET') {
  const request = new Request('https://example.test' + path, { method });
  let response;
  try {
    response = await handler(request, path);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    response = failure(error);
  }
  return response && { status: response.status, body: await response.json() };
}

function legacyFixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      const bind = (...args) => ({
        all: async () => ({ results: statement.all(...args) }),
        first: async () => statement.get(...args) ?? null,
      });
      return { ...bind(), bind };
    },
  };
  return { sql, route: (request, path) => handleCatalog(request, path, db, () => assert.fail('Read required authorization')) };
}

test('Firestore catalog handles only exact GET route shapes and validates IDs before storage', async () => {
  const unexpected = () => assert.fail('Unexpected Firestore read');
  const route = (request, path) => handleFirestoreCatalog(request, path, { get: unexpected, listPage: unexpected });
  for (const kind of ['categories', 'locations']) {
    const path = `/api/v1/${kind}`;
    for (const [suffix, method] of [['', 'POST'], ['/7', 'PUT'], ['/7', 'DELETE'], ['', 'HEAD'], ['/7/', 'GET'], ['/7/extra', 'GET']]) {
      assert.equal(await responseFor(route, path + suffix, method), undefined);
    }
    for (const id of ['0', '01', '-1', '9007199254740992']) {
      const result = await responseFor(route, `${path}/${id}`);
      assert.equal(result.status, 400);
      assert.equal(result.body.error, 'INVALID_REQUEST');
    }
  }
  assert.equal(await responseFor(route, '/api/v1/items'), undefined);
});

test('Firestore catalog GET envelopes and DTOs match D1 on the Emulator', { skip: !enabled }, async t => {
  const { createFirestore } = await import('../src/repositories/firestore.ts');
  // Isolate these fixtures from other tests using the same local emulator.
  const db = createFirestore({ projectId: `demo-catalog-${crypto.randomUUID().slice(0, 12)}`, emulator: 'http://127.0.0.1:8085' });
  const route = (request, path) => handleFirestoreCatalog(request, path, db);
  const { sql, route: legacyRoute } = legacyFixture(t);
  const pathFor = (kind, id) => `/api/v1/${kind}${id === undefined ? '' : `/${id}`}`;
  const compare = async (kind, id) => {
    const path = pathFor(kind, id);
    const actual = await responseFor(route, path);
    assert.deepEqual(actual, await responseFor(legacyRoute, path));
    return actual;
  };
  for (const kind of ['categories', 'locations']) assert.deepEqual((await compare(kind)).body.data, []);

  const gallery = '[{"id":"cover", "url":"/campus/places/library.webp", "caption":"Thư viện", "is_cover":true}]';
  const categoryRows = [
    [2, 'Thẻ sinh viên', 'student-card', null, null, 1],
    [10, 'Sách', 'books', 'Giáo trình', 'book', 0],
    ...Array.from({ length: 100 }, (_, index) => {
      const id = index + 100;
      return [id, `Category ${id}`, `category-${id}`, '', '', null];
    }),
  ];
  const locationRows = [
    [2, 'Thư viện', 'LIB', 'Tầng 1\nTầng 2', 'C', 'C', '/campus/places/library.webp', gallery, 0],
    [10, 'Sân trường', 'YARD', null, null, null, null, null, 1],
  ];
  const writes = [];
  for (const [kind, columns, rows] of [
    ['categories', ['name', 'slug', 'description', 'icon', 'is_active'], categoryRows],
    ['locations', ['name', 'code', 'description', 'building', 'map_key', 'image_url', 'photos', 'is_active'], locationRows],
  ]) {
    const insert = sql.prepare(`INSERT INTO ${kind}(id, ${columns.join(', ')}) VALUES (${['id', ...columns].map(() => '?').join(', ')})`);
    for (const [id, ...values] of rows) {
      insert.run(id, ...values);
      // Mix absent fields and explicit nulls. Add storage-only values that must not leak.
      const fields = { id: { integerValue: '800' }, internal: { stringValue: 'storage only' } };
      for (const [index, column] of columns.entries()) {
        const value = values[index];
        if (value === null) {
          if (index % 2 === 0) fields[column] = { nullValue: null };
        } else {
          fields[column] = column === 'is_active' ? { booleanValue: value === 1 } : { stringValue: value };
        }
      }
      writes.push({ update: { name: db.name(kind, String(id)), fields }, currentDocument: { exists: false } });
    }
  }
  await db.transact(async () => ({ result: null, writes }));
  t.after(async () => db.transact(async () => ({ result: null, writes: writes.map(({ update }) => ({ delete: update.name })) })));

  const categories = await compare('categories');
  assert.deepEqual(categories.body.data.map(({ id }) => id), categoryRows.map(([id]) => id));
  const locations = await compare('locations');
  assert.deepEqual(locations.body.data.map(({ id }) => id), [2, 10]);
  assert.equal(locations.body.data[0].photos, gallery);
  for (const kind of ['categories', 'locations']) {
    for (const id of [2, 10]) assert.equal((await compare(kind, id)).status, 200);
    assert.equal((await compare(kind, 999)).status, 404);
    assert.equal((await compare(kind, '01')).status, 400);
  }
});
