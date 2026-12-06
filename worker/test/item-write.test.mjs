import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleItemWrite } from '../src/controllers/item-write.ts';
import { HttpError } from '../src/http.ts';

const items = '/api/v1/items';
const upload = id => `/api/v1/uploads/${id}`;
const report = { title: 'Blue keys', type: 'LOST', category_id: 1, location_id: 1 };

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO users (id, name, email, role) VALUES
    (1, 'Owner', 'owner@example.test', 'USER'), (2, 'Other', 'other@example.test', 'USER'),
    (3, 'Staff', 'staff@example.test', 'STAFF'), (4, 'Admin', 'admin@example.test', 'ADMIN');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Keys', 'keys'), (2, 'Phones', 'phones');
    INSERT INTO locations (id, name, code) VALUES (1, 'Library', 'library'), (2, 'Lobby', 'lobby');
    INSERT INTO uploaded_images (id, user_id, content_type, file_name, size) VALUES
    ('first', 1, 'image/png', 'first.png', 3), ('second', 1, 'image/png', 'second.png', 3),
    ('other', 2, 'image/png', 'other.png', 3), ('staff', 3, 'image/png', 'staff.png', 3);`);
  let hook = null;
  const beforeMutation = () => {
    const callback = hook;
    hook = null;
    callback?.();
  };
  function prepare(query, bindings = []) {
    const stmt = sql.prepare(query);
    const execute = () => ({ success: true, results: stmt.all(...bindings) });
    return {
      bind: (...params) => prepare(query, params),
      first: async () => stmt.get(...bindings) ?? null,
      all: async () => { beforeMutation(); return execute(); },
      execute,
    };
  }
  const db = {
    prepare,
    batch: async statements => {
      beforeMutation();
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
  const actors = [null, ...['USER', 'USER', 'STAFF', 'ADMIN'].map((role, index) => ({ id: index + 1, role }))];
  const request = (method, path, actorId = 1, body, headers = {}) => {
    const authenticate = async () => {
      const actor = actors[actorId];
      if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'Invalid token');
      return actor;
    };
    const req = new Request(`https://unifind.test${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return handleItemWrite(req, path, db, authenticate);
  };
  const post = (body = report, actorId = 1, headers) => request('POST', items, actorId, body, headers);
  const put = (id, body, actorId = 1) => request('PUT', `${items}/${id}`, actorId, body);
  const remove = (id, actorId = 1) => request('DELETE', `${items}/${id}`, actorId);
  const stored = id => sql.prepare('SELECT * FROM items WHERE id = ?').get(id);
  const images = id => sql.prepare('SELECT item_id, image_url, is_primary, sort_order FROM item_images WHERE item_id = ? ORDER BY sort_order').all(id);
  const counts = () => Object.values(sql.prepare(`SELECT (SELECT count(*) FROM items) AS items,
    (SELECT count(*) FROM item_images) AS images`).get());
  return { sql, request, post, put, remove, stored, images, counts, hook: callback => { hook = callback; } };
}

async function expect(result, status) {
  const response = await result;
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('vary'), /authorization/i);
  const json = await response.json();
  assert.equal(json.success, status < 400);
  return json.data;
}

const created = async result => (await expect(result, 201)).id;

test('create and update return the full item projection without incrementing views', async t => {
  const { post, put, stored } = fixture(t);
  const createdItem = await expect(post({ ...report, images: [upload('first')] }), 201);
  assert.equal(createdItem.id, 1);
  assert.equal(createdItem.title, report.title);
  assert.equal(createdItem.category.id, 1);
  assert.equal(createdItem.location.id, 1);
  assert.equal(createdItem.user.id, 1);
  assert.equal(createdItem.user.email, 'owner@example.test');
  assert.equal(createdItem.views, 0);
  assert.equal('client_request_id' in createdItem, false);
  assert.equal(createdItem.images[0].image_url, upload('first'));

  const updatedItem = await expect(put(createdItem.id, { title: 'Updated keys' }), 200);
  assert.equal(updatedItem.id, createdItem.id);
  assert.equal(updatedItem.title, 'Updated keys');
  assert.equal(updatedItem.category.id, 1);
  assert.equal(updatedItem.location.id, 1);
  assert.equal(updatedItem.views, 0);
  assert.equal(stored(createdItem.id).views, 0);
});

test('reports lost and found items with server-owned fields and ordered uploads', async t => {
  const { sql, post, stored, images } = fixture(t);
  // Make sure the item ID is distinguishable from any emitted image row ID.
  sql.exec(`INSERT INTO items (id, user_id, title, type, status, category_id, location_id)
    VALUES (50, 1, 'Old item', 'LOST', 'LOST', 1, 1)`);
  const id = await created(post({ ...report, date: '2024-02-29', time: '08:15', color: 'Blue',
    description: 'First line\n\nSecond line', images: [upload('second'), upload('first')] }));
  const row = stored(id);
  assert.equal(row.user_id, 1);
  assert.equal(row.status, 'LOST');
  assert.equal(row.date, '2024-02-29');
  assert.equal(row.time, '08:15');
  assert.equal(row.description, 'First line\n\nSecond line');
  assert.equal(row.is_locked, 0);
  assert.equal(row.is_hidden, 0);
  assert.equal(row.views, 0);
  assert.deepEqual(images(id).map(Object.values), [[id, upload('second'), 1, 0], [id, upload('first'), 0, 1]]);
  for (const actor of [1, 3, 4]) {
    const found = stored(await created(post({ ...report, type: 'FOUND', description: 'Finder declaration: I am keeping it' }, actor)));
    assert.equal(found.user_id, actor);
    assert.equal(found.status, 'FOUND');
    assert.equal(found.current_storage_location, '');
    assert.equal(found.custody_status, '');
  }
});

test('requires auth and strict fields, canonical upload paths, existing catalog, and ownership', async t => {
  const { post, request, counts } = fixture(t);
  assert.equal(await request('GET', items, 0), undefined);
  assert.equal(await request('DELETE', `${items}/1/contact`, 0), undefined);
  await expect(post(report, 0), 401);
  for (const payload of [null, [], '{', { ...report, title: '   ' }, { ...report, title: 'a'.repeat(256) },
    { ...report, type: 'RETURNED' }, { ...report, category_id: '1' }, { ...report, category_id: 22 },
    { ...report, location_id: 0 }, { ...report, location_id: 99 }, { ...report, user_id: 2 },
    { ...report, status: 'RETURNED' }, { ...report, is_locked: true }, { ...report, date: '2025-02-29' },
    { ...report, time: '24:00' }, { ...report, images: null }, { ...report, images: Array(9).fill(upload('first')) },
    ...['data:image/png;base64,ABCD', `https://example.test${upload('first')}`, upload('first?x'), upload('first/'),
      upload('%66irst'), upload('missing'), upload('other'), '/api/v1/uploads/..'].map(url => ({ ...report, images: [upload('first'), url] }))]) {
    await expect(post(payload), 400);
  }
  for (const actor of [1, 3, 4]) {
    await expect(post({ ...report, custody_status: 'self' }, actor), 403);
    await expect(post({ ...report, current_storage_location: 'warehouse' }, actor), 403);
  }
  await expect(post(report, 1, { 'Content-Type': 'text/plain' }), 415);
  await expect(post({ ...report, description: 'a'.repeat(66000) }), 413);
  await expect(post({ ...report, client_request_id: 'draft-1' }, 1, { 'Idempotency-Key': 'draft-2' }), 400);
  await expect(post({ ...report, client_request_id: 'é'.repeat(33) }), 400);
  assert.deepEqual(counts(), [0, 0]);
});

test('concurrent replays are scoped to the actor and never append or replace images', async t => {
  const { post, put, remove, images, stored, counts } = fixture(t);
  const first = { ...report, client_request_id: 'draft-1', images: [upload('first'), upload('second')] };
  const ids = await Promise.all(Array.from({ length: 8 }, () => created(post(first))));
  assert.equal(new Set(ids).size, 1);
  const id = ids[0];
  await expect(put(id, { description: 'Updated by owner' }), 200);
  assert.equal(await created(post({ ...report, title: 'Changed retry', images: [upload('second')] }, 1,
    { 'Idempotency-Key': 'draft-1' })), id);
  assert.equal(stored(id).title, report.title);
  assert.deepEqual(images(id).map(row => row.image_url), first.images);
  const other = await created(post({ ...first, images: [upload('other')] }, 2));
  assert.notEqual(other, id);
  assert.deepEqual(counts(), [2, 3]);
  assert.notEqual(await created(post()), await created(post()));
  await expect(remove(id), 200);
  await expect(post(first), 409);
  assert.deepEqual(counts(), [4, 3]);
});

test('a missing upload at mutation time or failed image insert leaves no partial report', async t => {
  const { sql, post, counts, hook } = fixture(t);
  hook(() => sql.exec("DELETE FROM uploaded_images WHERE id = 'first'"));
  await expect(post({ ...report, images: [upload('first'), upload('second')] }), 400);
  sql.exec(`CREATE TRIGGER fail_image BEFORE INSERT ON item_images BEGIN SELECT RAISE(ABORT, 'test image failure'); END;`);
  await assert.rejects(post({ ...report, client_request_id: 'retry', images: [upload('second')] }), /test image failure/);
  assert.deepEqual(counts(), [0, 0]);
  sql.exec('DROP TRIGGER fail_image');
  await created(post({ ...report, client_request_id: 'retry', images: [upload('second')] }));
  assert.deepEqual(counts(), [1, 1]);
});

test('edits implement owner content, staff inventory, and handover-only RETURNED', async t => {
  const { sql, post, put, stored, images } = fixture(t);
  const id = await created(post({ ...report, images: [upload('first')] }));
  for (const actor of [2, 3, 4]) await expect(put(id, { title: 'Not the owner' }, actor), 403);
  for (const actor of [1, 2, 3, 4]) await expect(put(id, { status: 'RETURNED' }, actor), 403);
  await expect(put(id, { type: 'FOUND' }), 400);
  await expect(put(id, { status: 'FOUND' }), 403);
  await expect(put(id, { status: 'FOUND' }, 3), 400);
  await expect(put(id, { custody_status: 'self' }), 403);
  await expect(put(id, { custody_status: 'RETURNED' }, 3), 400);
  await expect(put(id, { images: [upload('other')] }), 400);
  await expect(put(id, { title: 'New title', category_id: 2, location_id: 2, images: [upload('second')] }), 200);
  await expect(put(id, { images: [], title: '' }), 200);
  assert.equal(stored(id).title, 'New title');
  assert.equal(stored(id).category_id, 2);
  assert.deepEqual(images(id).map(row => row.image_url), [upload('second')]);
  const addClaim = sql.prepare('INSERT INTO claims (item_id, claimant_id, reason, status) VALUES (?, 2, ?, ?)');
  addClaim.run(id, 'Test claim', 'PENDING');
  await expect(put(id, { title: 'Locked' }), 409);
  await expect(put(id, { status: 'CLOSED' }, 3), 409);
  await expect(put(id, { current_storage_location: 'Warehouse', custody_status: 'handed_over' }, 3), 200);
  assert.equal(stored(id).current_storage_location, 'Warehouse');
  assert.deepEqual(Object.values(sql.prepare('SELECT user_id, entity_id, action FROM audit_logs').get()), [3, id, 'INVENTORY_UPDATE']);
  sql.prepare("UPDATE items SET status = 'RETURNED' WHERE id = ?").run(id);
  await expect(put(id, { current_storage_location: 'Other' }, 3), 409);
  const closeId = await created(post());
  await expect(put(closeId, { status: 'CLOSED' }), 200);
  await expect(put(closeId, { status: 'LOST' }), 409);
  await expect(put(closeId, { status: 'LOST' }, 3), 200);
});

test('rolls back edits and audits, and rejects claims inserted between authorization and mutation', async t => {
  const { sql, post, put, remove, stored, images, hook } = fixture(t);
  const id = await created(post({ ...report, images: [upload('first')] }));
  sql.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'test update failure'); END;`);
  await assert.rejects(put(id, { title: 'New', images: [upload('second')] }), /test update failure/);
  await assert.rejects(put(id, { current_storage_location: 'Warehouse' }, 3), /test update failure/);
  assert.equal(stored(id).title, report.title);
  assert.equal(stored(id).current_storage_location, '');
  assert.deepEqual(images(id).map(row => row.image_url), [upload('first')]);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM audit_logs').get().n, 0);
  sql.exec('DROP TRIGGER fail_update');
  const add = itemId => sql.prepare("INSERT INTO claims (item_id, claimant_id, reason) VALUES (?, 2, 'Race')").run(itemId);
  hook(() => add(id));
  await expect(put(id, { title: 'Late edit', images: [upload('second')] }), 409);
  assert.equal(stored(id).title, report.title);
  assert.deepEqual(images(id).map(row => row.image_url), [upload('first')]);
  const deletedId = await created(post());
  hook(() => add(deletedId));
  await expect(remove(deletedId), 409);
  assert.equal(stored(deletedId).deleted_at, null);
});

test('soft-deletes only unencumbered initial posts with owner or moderation authority', async t => {
  const { sql, post, put, remove, stored, images } = fixture(t);
  const id = await created(post({ ...report, images: [upload('first')] }));
  for (const actor of [2, 3]) await expect(remove(id, actor), 403);
  await expect(remove(id, 0), 401);
  await expect(remove(id), 200);
  assert.ok(stored(id).deleted_at);
  assert.equal(images(id).length, 1);
  await expect(remove(id), 400);
  const hidden = await created(post());
  sql.prepare('UPDATE items SET is_hidden = 1 WHERE id = ?').run(hidden);
  await expect(put(hidden, { title: 'Cannot edit hidden' }), 409);
  await expect(remove(hidden), 409);
  await expect(remove(hidden, 4), 200);
  const attached = await created(post());
  const claim = sql.prepare("INSERT INTO claims (item_id, claimant_id, reason, status) VALUES (?, 2, 'Old claim', 'REJECTED') RETURNING id").get(attached).id;
  await expect(remove(attached, 4), 409);
  sql.prepare("UPDATE claims SET deleted_at = '2025-01-01T00:00:00Z' WHERE id = ?").run(claim);
  sql.prepare(`INSERT INTO handover_records (claim_id, item_id, recipient_id, recipient_name, staff_id)
    VALUES (?, ?, 2, 'Recipient', 3)`).run(claim, attached);
  await expect(remove(attached, 4), 409);
  assert.equal(stored(attached).deleted_at, null);
});
