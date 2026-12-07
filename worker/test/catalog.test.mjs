import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleCatalog } from '../src/controllers/catalog.ts';
import { failure, HttpError } from '../src/http.ts';

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = (...params) => ({
        all: async () => ({ results: stmt.all(...params) }),
        first: async () => stmt.get(...params) ?? null,
        run: async () => stmt.run(...params),
      });
      return { ...bind(), bind };
    },
  };
  let authCalls = 0;
  const route = async (suffix, method = 'GET', body, role = null) => {
    const path = '/api/v1' + suffix;
    const request = new Request('https://example.test' + path, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    try {
      return await handleCatalog(request, path, db, async () => {
        authCalls++;
        if (!role) throw new HttpError(401, 'UNAUTHORIZED', 'Missing session');
        return { id: 42, role };
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return failure(error);
    }
  };
  return { sql, route, authCalls: () => authCalls };
}

test('catalog list and detail are public and use legacy fields', async t => {
  const { route, sql, authCalls } = fixture(t);
  assert.deepEqual(await (await route('/categories')).json(), { success: true, data: [], message: 'Categories retrieved' });
  sql.exec(`INSERT INTO categories(id, name, slug, is_active) VALUES (5, 'Điện thoại', 'phone', 0);
    INSERT INTO locations(id, name, code, building, map_key) VALUES (7, 'Thư viện', 'LIB', 'C', 'C');`);
  assert.deepEqual((await (await route('/categories/5')).json()).data,
    { id: 5, name: 'Điện thoại', slug: 'phone', description: '', icon: '', is_active: false });
  assert.deepEqual((await (await route('/locations')).json()).data,
    [{ id: 7, name: 'Thư viện', code: 'LIB', building: 'C', map_key: 'C', description: '', image_url: '', photos: '', is_active: true }]);
  assert.equal((await route('/locations/999')).status, 404);
  assert.equal((await route('/locations/01')).status, 400);
  assert.equal(await route('/locations/7/anything'), undefined);
  assert.equal(await route('/locations/7', 'PATCH', {}), undefined);
  assert.equal(authCalls(), 0);
});

test('writes require system.configure, validate input, and ignore identity and unknown input fields', async t => {
  const { route } = fixture(t);
  const input = { id: 999, name: ' Sách ', slug: 'books', icon: 'book', is_active: false, unexpected: 'hidden' };
  for (const kind of ['categories', 'locations']) {
    assert.equal((await route(`/${kind}`, 'POST', input)).status, 401);
    assert.equal((await route(`/${kind}`, 'POST', input, 'USER')).status, 403);
    assert.equal((await route(`/${kind}/1`, 'PUT', {}, 'STAFF')).status, 403);
    assert.equal((await route(`/${kind}/1`, 'DELETE', undefined, 'STAFF')).status, 403);
  }
  assert.equal((await route('/categories', 'POST', { name: 'No slug' }, 'ADMIN')).status, 400);
  assert.equal((await route('/locations', 'POST', { name: 'No code' }, 'ADMIN')).status, 400);
  assert.equal((await route('/categories', 'POST', { ...input, is_active: 1 }, 'ADMIN')).status, 400);
  const response = await route('/categories', 'POST', input, 'ADMIN');
  assert.equal(response.status, 201);
  const { data } = await response.json();
  assert.deepEqual(data, { id: 1, name: 'Sách', slug: 'books', description: '', icon: 'book', is_active: false });
  const duplicate = await route('/categories', 'POST', input, 'ADMIN');
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, 'CATALOG_CONFLICT');
  const updated = await route('/categories/1', 'PUT', { description: 'Giấy tờ\r\nTài liệu', id: 3 }, 'ADMIN');
  assert.deepEqual((await updated.json()).data, { ...data, description: 'Giấy tờ\nTài liệu' });
  const cleared = await route('/categories/1', 'PUT', { description: '', is_active: true }, 'ADMIN');
  assert.deepEqual((await cleared.json()).data, { ...data, is_active: true });
  const removed = await route('/categories/1', 'DELETE', undefined, 'ADMIN');
  assert.deepEqual(await removed.json(), { success: true, data: null, message: 'Category deleted' });
  assert.equal((await route('/categories/1')).status, 404);
});

test('location image/gallery contract is bounded and deletes respect catalog references', async t => {
  const { route, sql } = fixture(t);
  const image_url = '/campus/places/library.webp';
  const photos = JSON.stringify([{ id: '1', url: image_url, caption: 'Thư viện', is_cover: true }]);
  const input = { name: 'Thư viện', code: ' C ', image_url, photos };
  for (const bad of [
    { ...input, image_url: 'javascript:alert(1)' },
    { ...input, image_url: 'data:image/svg+xml;base64,AAAA' },
    { ...input, image_url: '//example.test/photo.png' },
    { ...input, photos: JSON.stringify([{ id: '1', url: 'data:text/html;base64,AAAA' }]) },
    { ...input, photos: '[broken' },
  ]) assert.equal((await route('/locations', 'POST', bad, 'ADMIN')).status, 400);
  const response = await route('/locations', 'POST', input, 'ADMIN');
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).data, { id: 1, name: 'Thư viện', code: 'C', description: '', building: '', map_key: '', image_url, photos, is_active: true });
  const image = 'data:image/jpeg;base64,' + 'A'.repeat(20_000);
  const saved = await route('/locations/1', 'PUT', { image_url: image, photos: '[]' }, 'ADMIN');
  assert.equal((await saved.json()).data.image_url, image);
  assert.equal((await route('/locations/1', 'PUT', { photos: ' '.repeat(1_850_001) }, 'ADMIN')).status, 413);
  sql.exec(`INSERT INTO users(id, name, email) VALUES (1, 'Owner', 'owner@example.test');
    INSERT INTO categories(id, name, slug) VALUES (1, 'Other', 'other');
    INSERT INTO items(title, type, category_id, location_id, user_id) VALUES ('Found book', 'FOUND', 1, 1, 1);`);
  const blocked = await route('/locations/1', 'DELETE', undefined, 'ADMIN');
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, 'CATALOG_IN_USE');
  assert.equal((await route('/categories/1', 'DELETE', undefined, 'ADMIN')).status, 409);
});
