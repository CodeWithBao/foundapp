import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleAccountData } from '../src/controllers/account-data.ts';
import { failure, HttpError } from '../src/http.ts';

const notifications = '/api/v1/notifications';
const savedItems = '/api/v1/saved-items';
const timestamp = '2026-12-01T00:00:00.000Z';
const migrations = new URL('../migrations/', import.meta.url);

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sql.exec(`
    INSERT INTO users (id, name, email, role) VALUES
      (1, 'Admin', 'admin@example.org', 'ADMIN'), (2, 'Member', 'member@example.org', 'USER');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Accessories', 'accessories');
    INSERT INTO locations (id, name, code) VALUES (1, 'Campus', 'campus');
    INSERT INTO items (id, user_id, title, type, status, description, color, brand, category_id, location_id,
      distinct_features, image_fingerprint, current_storage_location) VALUES
      (1, 2, 'Wallet 100%!', 'LOST', 'LOST', 'Daily carry', 'Amber', 'Maker', 1, 1, 'PRIVATE', 'PRIVATE', 'PRIVATE'),
      (2, 2, 'Hidden wallet', 'FOUND', 'FOUND', 'Hidden description', 'Hidden color', 'Hidden brand', 1, 1, 'PRIVATE', 'PRIVATE', 'PRIVATE'),
      (3, 2, 'Deleted wallet', 'LOST', 'LOST', 'Deleted description', 'Deleted color', 'Deleted brand', 1, 1, 'PRIVATE', 'PRIVATE', 'PRIVATE'),
      (4, 2, 'Camera', 'FOUND', 'RETURNED', NULL, NULL, NULL, 1, 1, 'PRIVATE', 'PRIVATE', 'PRIVATE'),
      (5, 2, 'Jacket_A', 'FOUND', 'FOUND', 'For rain', 'Blue', 'Tailor', 1, 1, 'PRIVATE', 'PRIVATE', 'PRIVATE');
    INSERT INTO item_images (id, item_id, image_url, is_primary, sort_order) VALUES
      (10, 1, '/media/last', 0, 2), (11, 1, '/media/first', 1, 1), (12, 1, '/media/second', 0, 1),
      (13, 2, '/media/hidden', 1, 1), (14, 3, '/media/deleted', 1, 1);
  `);
  // Execute the prepared SQL against the real migrations while avoiding any service or network calls.
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      const bound = (params) => {
        assert.ok(params.length <= 100, 'D1 allows at most 100 bound parameters per statement');
        const execute = () => statement.columns().length
          ? { results: statement.all(...params) }
          : { results: [], meta: { changes: statement.run(...params).changes } };
        return { execute, all: async () => execute(), run: async () => execute() };
      };
      return { ...bound([]), bind: (...params) => bound(params) };
    },
    async batch(statements) {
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
  async function request(method, path, user = 1, body) {
    const url = new URL(path, 'https://unifind.test');
    const req = new Request(url, { method, ...(body ? {
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    } : {}) });
    try {
      return await handleAccountData(req, url.pathname, db, async () => {
        if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Unauthorized');
        return { id: user, role: user === 1 ? 'ADMIN' : 'USER' };
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return failure(error);
    }
  }
  return { sql, request };
}

async function data(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.success, true);
  return body.data;
}

function list(request, params = {}, user = 1) {
  return request('GET', `${savedItems}?${new URLSearchParams(params)}`, user).then(data);
}

function status(request, ids, user = 1) {
  return request('GET', `${savedItems}/status?${new URLSearchParams({ ids })}`, user).then(data);
}

test('all account-data routes authenticate; unmatched methods and paths are not claimed', async t => {
  const { request } = fixture(t);
  for (const [method, path] of [
    ['GET', notifications], ['PUT', `${notifications}/1/read`], ['PUT', `${notifications}/read-all`],
    ['GET', savedItems], ['GET', `${savedItems}/status?ids=1`], ['PUT', `${savedItems}/1`], ['DELETE', `${savedItems}/1`],
  ]) {
    assert.equal((await request(method, path, 0)).status, 401, `${method} ${path}`);
  }
  assert.equal(await request('POST', savedItems, 0), undefined);
  assert.equal(await request('GET', `${notifications}/1`, 0), undefined);
  assert.equal(await request('GET', '/api/v1/items', 0), undefined);
});

test('notifications are ordered, redacted, and only the caller can mark their own notifications read', async t => {
  const { sql, request } = fixture(t);
  assert.deepEqual(await data(await request('GET', notifications)), []);
  const seed = sql.prepare(`INSERT INTO notifications (id, user_id, title, message, related_id, is_read, created_at, updated_at)
    VALUES (?, ?, ?, ?, 15, ?, ?, ?)`);
  seed.run(1, 1, 'First', 'Owner message', 0, timestamp, timestamp);
  seed.run(2, 1, 'Second', 'Owner message', 0, timestamp, timestamp);
  seed.run(3, 2, 'Private', 'Other message', 0, timestamp, timestamp);
  seed.run(4, 1, 'Older', 'Owner message', 1, '2026-11-30T00:00:00.000Z', timestamp);

  const rows = await data(await request('GET', `${notifications}?user_id=2`));
  assert.deepEqual(rows.map(row => [row.id, row.is_read]), [[2, false], [1, false], [4, true]]);
  assert.deepEqual(rows[0], { id: 2, user_id: 1, title: 'Second', message: 'Owner message', type: '',
    related_id: 15, is_read: false, created_at: timestamp, updated_at: timestamp });
  assert.equal(await data(await request('PUT', `${notifications}/3/read?user_id=2`, 1, { user_id: 2 })), null);
  assert.equal(await data(await request('PUT', `${notifications}/999/read`)), null);
  assert.equal(await data(await request('PUT', `${notifications}/1/read`)), null);
  assert.deepEqual((await data(await request('GET', notifications))).map(row => row.is_read), [false, true, true]);
  assert.equal(await data(await request('PUT', `${notifications}/read-all`, 1, { user_id: 2 })), null);
  assert.equal(await data(await request('PUT', `${notifications}/read-all`)), null);
  assert.ok((await data(await request('GET', notifications))).every(row => row.is_read));
  assert.deepEqual((await data(await request('GET', notifications, 2))).map(row => [row.id, row.is_read]), [[3, false]]);
  assert.equal((await request('PUT', `${notifications}/4294967296/read`)).status, 400);
});

test('saved item mutations are idempotent, owner-scoped, and enforce public visibility', async t => {
  const { sql, request } = fixture(t);
  const save = (id, user) => request('PUT', `${savedItems}/${id}?user_uid=2`, user, { user_uid: 2, user_id: 2 });
  const remove = (id, user) => request('DELETE', `${savedItems}/${id}?user_id=2`, user);
  assert.deepEqual(await data(await save(1, 1)), { item_id: 1, saved: true });
  const savedAt = sql.prepare('SELECT created_at FROM saved_items WHERE user_uid = 1').get().created_at;
  const retries = await Promise.all(Array.from({ length: 12 }, () => save(1, 1).then(data)));
  assert.ok(retries.every(row => row.saved));
  assert.deepEqual(sql.prepare('SELECT user_uid, item_id, created_at FROM saved_items').all().map(row => ({ ...row })), [
    { user_uid: 1, item_id: 1, created_at: savedAt },
  ]);
  assert.deepEqual(await status(request, ' 1, 5,01,4 ', 1), { items: [
    { item_id: 1, saved: true }, { item_id: 5, saved: false }, { item_id: 4, saved: false },
  ] });
  assert.equal((await status(request, '1', 2)).items[0].saved, false);
  assert.deepEqual(await data(await remove(1, 2)), { item_id: 1, saved: false });
  assert.equal((await status(request, '1')).items[0].saved, true);
  await data(await save(1, 2));

  sql.exec(`UPDATE items SET is_hidden = 1 WHERE id IN (1, 2);
    UPDATE items SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 3`);
  assert.equal((await data(await save(1, 1))).saved, true, 'previously saved but now hidden');
  for (const itemId of [2, 3, 999]) {
    assert.equal((await save(itemId, 1)).status, 404, `item ${itemId} unavailable even to an admin`);
  }
  await data(await remove(1, 1));
  await data(await remove(1, 1));
  assert.equal((await save(1, 1)).status, 404);
  assert.equal((await status(request, '1')).items[0].saved, false);
  assert.equal((await status(request, '1', 2)).items[0].saved, true);
});

test('saved pagination is stable and only public fields and images can be listed or filtered', async t => {
  const { sql, request } = fixture(t);
  const seed = sql.prepare('INSERT INTO saved_items (user_uid, item_id, created_at) VALUES (?, ?, ?)');
  seed.run(1, 5, '2026-11-30T00:00:00.000Z');
  for (const itemId of [1, 2, 3, 4]) seed.run(1, itemId, timestamp);
  seed.run(2, 5, timestamp);
  sql.exec(`UPDATE items SET is_hidden = 1 WHERE id = 2;
    UPDATE items SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE id = 3`);

  const page = await list(request, { limit: 2, page: 2, user_uid: 2 });
  assert.deepEqual([page.total, page.page, page.limit], [5, 2, 2]);
  assert.deepEqual(page.items[0], { item_id: 2, saved_at: timestamp, available: false });
  assert.deepEqual(page.items[1], {
    item_id: 1, saved_at: timestamp, available: true,
    item: { id: 1, title: 'Wallet 100%!', type: 'LOST', status: 'LOST', description: 'Daily carry', category_id: 1,
      location_id: 1, date: '', color: 'Amber', brand: 'Maker', images: [
        { id: 11, item_id: 1, image_url: '/media/first', is_primary: true, sort_order: 1 },
        { id: 12, item_id: 1, image_url: '/media/second', is_primary: false, sort_order: 1 },
        { id: 10, item_id: 1, image_url: '/media/last', is_primary: false, sort_order: 2 },
      ] },
  });
  assert.deepEqual(await list(request, { limit: 2, page: 4 }), { items: [], total: 5, page: 4, limit: 2 });
  const first = await list(request);
  assert.deepEqual(first.items.map(row => row.item_id), [4, 3, 2, 1, 5]);
  assert.deepEqual(first.items[0].item.images, []);
  assert.deepEqual(first.items[1], { item_id: 3, saved_at: timestamp, available: false });
  assert.deepEqual((await list(request, {}, 2)).items.map(row => row.item_id), [5]);
  assert.deepEqual((await status(request, '2,3')).items.map(row => row.saved), [true, true]);

  for (const [filters, ids] of [
    [{ search: ' Wallet ' }, [1]], [{ search: 'daily CARRY' }, [1]], [{ search: 'AMBER' }, [1]],
    [{ search: 'tailor' }, [5]], [{ search: '%' }, [1]], [{ search: '_' }, [5]], [{ search: '!' }, [1]],
    [{ search: 'hidden description' }, []], [{ search: 'deleted brand' }, []], [{ search: 'PRIVATE' }, []],
    [{ search: "%' OR 1=1 --" }, []], [{ type: 'LOST' }, [1]], [{ status: 'FOUND' }, [5]],
    [{ type: 'FOUND', status: 'RETURNED' }, [4]], [{ type: 'LOST', status: 'RETURNED' }, []],
  ]) {
    const result = await list(request, filters);
    assert.equal(result.total, ids.length, JSON.stringify(filters));
    assert.deepEqual(result.items.map(row => row.item_id), ids, JSON.stringify(filters));
  }
});

test('saved items reject invalid bounds and accept 100 distinct status IDs', async t => {
  const { request } = fixture(t);
  await data(await request('PUT', `${savedItems}/1`));
  for (const query of [
    { page: 0 }, { page: 1_000_001 }, { page: '1e2' }, { limit: '' }, { limit: -1 }, { limit: 101 },
    { type: 'found' }, { type: '' }, { status: 'PENDING' }, { search: 'a'.repeat(201) }, { search: 'ế'.repeat(67) },
  ]) {
    assert.equal((await request('GET', `${savedItems}?${new URLSearchParams(query)}`)).status, 400);
  }
  const maxIds = Array.from({ length: 100 }, (_, index) => index + 1);
  const known = await status(request, maxIds.join(','));
  assert.deepEqual(known.items, maxIds.map(item_id => ({ item_id, saved: item_id === 1 })));
  assert.deepEqual(await list(request, { limit: 100, page: 1_000_000 }), { items: [], total: 1, page: 1_000_000, limit: 100 });
  for (const ids of ['', '0', '1,', '1,abc', '4294967296', '0'.repeat(1101), `${maxIds.join(',')},1`]) {
    assert.equal((await request('GET', `${savedItems}/status?${new URLSearchParams({ ids })}`)).status, 400);
  }
  for (const itemId of ['0', '-1', 'abc', '4294967296']) {
    assert.equal((await request('PUT', `${savedItems}/${itemId}`)).status, 400);
    assert.equal((await request('DELETE', `${savedItems}/${itemId}`)).status, 400);
  }
});
