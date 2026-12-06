import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleClaims } from '../src/controllers/claims.ts';
import { failure, HttpError } from '../src/http.ts';

const path = '/api/v1/claims';
const uploads = '/api/v1/uploads/';
const actors = new Map([[1, 'USER'], [2, 'USER'], [3, 'ADMIN'], [4, 'STAFF'], [5, 'STAFF'], [6, 'USER']]);

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  const insertUser = sql.prepare('INSERT INTO users(id, name, email, role, student_id) VALUES (?, ?, ?, ?, ?)');
  for (const [id, role] of actors) insertUser.run(id, `Person ${id}`, `user${id}@example.test`, role, `S${id}`);
  sql.exec(`INSERT INTO categories(id, name, slug) VALUES (1, 'Keys', 'keys');
    INSERT INTO locations(id, name, code) VALUES (1, 'Library', 'library');
    INSERT INTO items(id, user_id, title, type, status, category_id, location_id) VALUES
      (1, 1, 'Purse', 'FOUND', 'FOUND', 1, 1), (2, 1, 'Book', 'FOUND', 'FOUND', 1, 1),
      (3, 1, 'Keys', 'FOUND', 'FOUND', 1, 1), (4, 1, 'Closing', 'FOUND', 'CLOSED', 1, 1),
      (5, 1, 'Private post', 'FOUND', 'FOUND', 1, 1);
    UPDATE items SET is_hidden = 1 WHERE id = 5;`);
  function prepare(query, args = []) {
    const stmt = sql.prepare(query);
    return {
      bind: (...values) => prepare(query, values),
      first: async column => {
        const row = stmt.get(...args);
        return (column === undefined ? row : row?.[column]) ?? null;
      },
      all: async () => ({ success: true, results: stmt.all(...args) }),
      execute: () => ({ success: true, results: stmt.all(...args) }),
    };
  }
  const db = {
    prepare,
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
  async function request(method, endpoint, id, body, key) {
    const url = new URL(endpoint, 'https://unifind.test');
    const headers = new Headers();
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    if (key !== undefined) headers.set('Idempotency-Key', key);
    try {
      return await handleClaims(new Request(url, { method, headers, body: JSON.stringify(body) }), url.pathname, db, async () => {
        if (!actors.has(id)) throw new HttpError(401, 'UNAUTHORIZED', 'Sign in first');
        return { id, role: actors.get(id) };
      });
    } catch (error) {
      if (error instanceof HttpError) return failure(error);
      throw error;
    }
  }
  function image(char, owner) {
    const id = char.repeat(32);
    sql.prepare(`INSERT INTO uploaded_images (id, user_id, content_type, file_name, size)
      VALUES (?, ?, 'image/png', 'evidence.png', 1)`).run(id, owner);
    return `${uploads}${id}`;
  }
  return { sql, request, image };
}

async function data(promise, status = 200, error) {
  const result = await promise;
  const body = await result.json();
  assert.equal(result.status, status, JSON.stringify(body));
  if (error !== undefined) assert.equal(body.error, error);
  return body.data;
}

const submit = (request, id, item = 1, extras = {}, key) => request('POST', path, id,
  { item_id: item, reason: 'My unmarked property', ...extras }, key);
const review = (request, action, id, actor = 4, note = '') => request('PUT', `${path}/${id}/${action}`, actor, { note });
const handover = (request, id, actor, body = {}, key) => request('POST', `${path}/${id}/handover`, actor, body, key);

function count(sql, table) {
  return sql.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
}

test('claims lists and details use claimant scope unless actor has review capability', async t => {
  const { sql, request } = fixture(t);
  const claim = await data(submit(request, 2, 1, { secret_details: 'Only for staff', evidences: ['https://example.test/photo.png'] }), 201);
  const adminClaim = await data(submit(request, 3, 2), 201);
  sql.exec(`INSERT INTO claims(item_id, claimant_id, reason, deleted_at) VALUES (2, 2, 'archived', '2025-01-01')`);
  assert.deepEqual((await data(request('GET', `${path}?claimant_id=3`, 2))).map(c => c.id), [claim.id]);
  assert.deepEqual((await data(request('GET', `${path}?claimant_id=2`, 3))).map(c => c.id), [adminClaim.id]);
  assert.deepEqual(await data(request('GET', path, 1)), []);
  assert.deepEqual((await data(request('GET', `${path}?claimant_id=2&status=PENDING&item_id=1`, 4))).map(c => c.id), [claim.id]);
  assert.equal((await data(request('GET', path, 4))).length, 2);
  assert.deepEqual(await data(request('GET', `${path}?status=REJECTED&item_id=1`, 4)), []);
  const detail = await data(request('GET', `${path}/${claim.id}`, 4));
  assert.equal(detail.secret_details, 'Only for staff');
  assert.equal(detail.item.title, 'Purse');
  assert.equal(detail.claimant.student_id, 'S2');
  assert.equal(detail.evidences[0].image_url, 'https://example.test/photo.png');
  assert.equal(Object.hasOwn(detail, 'request_digest'), false);
  await data(request('GET', `${path}/${claim.id}`, 2));
  for (const id of [1, 3, 6]) await data(request('GET', `${path}/${claim.id}`, id), 403, 'FORBIDDEN');
  await data(request('GET', `${path}/${claim.id}`, 0), 401, 'UNAUTHORIZED');
  await data(request('GET', `${path}/999`, 2), 404, 'NOT_FOUND');
  await data(request('GET', `${path}/${adminClaim.id + 1}`, 4), 404, 'NOT_FOUND');
  for (const id of [1, 2, 3]) await data(request('GET', `${path}/handovers`, id), 403, 'FORBIDDEN');
  assert.deepEqual(await data(request('GET', `${path}/handovers`, 4)), []);
  assert.equal(await request('DELETE', path, 0), undefined);
});

test('claim creation is conditional, actor-idempotent and retains its private uploads', async t => {
  const { sql, request, image } = fixture(t);
  const proof = image('a', 2);
  const other = image('b', 4);
  await data(submit(request, 1), 400, 'OWN_ITEM');
  await data(submit(request, 2, 4), 400, 'ITEM_UNAVAILABLE');
  await data(submit(request, 2, 5), 400, 'ITEM_UNAVAILABLE');
  await data(submit(request, 2, 999), 400, 'ITEM_MISSING');
  await data(submit(request, 2, 1, { evidences: [other] }), 400, 'INVALID_EVIDENCE');
  await data(submit(request, 2, 1, { client_request_id: 'body' }, 'header'), 400, 'INVALID_IDEMPOTENCY_KEY');
  const payload = { client_request_id: 'claim-1', reason: 'a<&>\u2028\u2029\n b', evidences: [proof] };
  const replies = await Promise.all([data(submit(request, 2, 1, payload), 201), data(submit(request, 2, 1, payload, 'claim-1'), 201)]);
  assert.deepEqual(replies[0], replies[1]);
  const claim = replies[0];
  const goWire = `{"Item":1,"Reason":"a\\u003c\\u0026\\u003e\\u2028\\u2029\\n b","Secret":"","Evidence":["${proof}"]}`;
  assert.equal(sql.prepare('SELECT request_digest FROM claims WHERE id = ?').get(claim.id).request_digest,
    createHash('sha256').update(goWire).digest('hex'));
  assert.equal(count(sql, 'claims'), 1);
  assert.equal(count(sql, 'notifications'), 1);
  assert.equal(count(sql, 'claim_evidences'), 1);
  assert.throws(() => sql.prepare('DELETE FROM uploaded_images WHERE id = ?').run(proof.slice(uploads.length)), /retained as evidence/);
  await data(submit(request, 2, 1), 400, 'ACTIVE_CLAIM');
  await data(submit(request, 2, 2, payload), 409, 'IDEMPOTENCY_CONFLICT');
  await data(submit(request, 6, 2, { client_request_id: 'claim-1' }), 201);
  await data(review(request, 'reject', claim.id));
  assert.equal((await data(submit(request, 2, 1, payload), 201)).status, 'REJECTED');
  assert.notEqual((await data(submit(request, 2), 201)).id, claim.id);
});

test('review transitions require staff and serialize the single winner together with item lock and audit', async t => {
  const { sql, request } = fixture(t);
  const first = await data(submit(request, 2), 201);
  const second = await data(submit(request, 6), 201);
  await data(review(request, 'approve', first.id, 1), 403, 'FORBIDDEN');
  await data(review(request, 'approve', first.id, 3), 403, 'FORBIDDEN');
  await data(review(request, 'ready', first.id), 400, 'MUST_APPROVE');
  await data(review(request, 'review', first.id, 4, 'Checking\nnow'));
  const attempts = await Promise.all([review(request, 'approve', first.id), review(request, 'approve', second.id, 5)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  const winner = sql.prepare("SELECT id, reviewed_by FROM claims WHERE status = 'APPROVED'").get();
  assert.equal(sql.prepare('SELECT is_locked FROM items WHERE id = 1').get().is_locked, 1);
  assert.equal(count(sql, 'audit_logs'), 2);
  assert.equal(count(sql, 'notifications'), 4);
  await data(review(request, 'review', winner.id), 409, 'WINNER_CONFLICT');
  await data(review(request, 'ready', winner.id));
  const status = (await data(request('GET', `${path}/${winner.id}`, 4))).status;
  assert.equal(status, 'READY_FOR_HANDOVER');
  await data(review(request, 'reject', winner.id));
  await data(review(request, 'reject', winner.id), 400, 'FINALIZED');
  assert.equal(sql.prepare('SELECT is_locked FROM items WHERE id = 1').get().is_locked, 1, 'Go keeps item locked after rejection');
  await data(submit(request, 3), 400, 'ITEM_UNAVAILABLE');
});

test('handover verifies all images in the write, retains their exact order, and safely replays', async t => {
  const { sql, request, image } = fixture(t);
  const claim = await data(submit(request, 2), 201);
  const first = image('a', 4);
  const second = image('b', 4);
  const attached = image('c', 4);
  const foreign = image('d', 5);
  sql.prepare('INSERT INTO item_images(item_id, image_url) VALUES (5, ?)').run(attached);
  await data(handover(request, claim.id, 4), 400, 'MUST_APPROVE');
  await data(review(request, 'approve', claim.id));
  for (const id of [1, 2, 3]) await data(handover(request, claim.id, id), 403, 'FORBIDDEN');
  for (const url of [foreign, 'https://example.test/evidence', `${uploads}${'e'.repeat(32)}`]) {
    await data(handover(request, claim.id, 4, { evidence_images: [first, url] }), 400, 'INVALID_EVIDENCE');
  }
  await data(handover(request, claim.id, 4, { evidence_image: attached }), 400, 'EVIDENCE_ATTACHED');
  assert.equal(count(sql, 'handover_records'), 0);
  assert.equal(sql.prepare('SELECT status FROM items WHERE id = 1').get().status, 'FOUND');
  const payload = { location: 'Desk', notes: 'Received', evidence_images: [second, first, second], evidence_image: first };
  const results = await Promise.all([data(handover(request, claim.id, 4, payload, 'handover')),
    data(handover(request, claim.id, 4, payload, 'handover'))]);
  assert.deepEqual(results[0], results[1]);
  const record = results[0];
  assert.deepEqual(record.evidence_images, [second, first]);
  assert.equal(record.evidence_image, second);
  assert.equal(record.recipient_name, 'Person 2');
  assert.equal(record.recipient_student_id, 'S2');
  assert.equal(record.handover_location, 'Desk');
  assert.equal(record.staff_id, 4);
  assert.equal(record.claim.status, 'COMPLETED');
  assert.equal(record.item.status, 'RETURNED');
  assert.equal(record.item.is_locked, true);
  assert.equal(Object.hasOwn(record, 'request_digest'), false);
  assert.equal((await data(request('GET', `${path}/handovers`, 5)))[0].id, record.id);
  assert.equal(count(sql, 'handover_records'), 1);
  assert.equal(count(sql, 'audit_logs'), 2);
  assert.equal(count(sql, 'notifications'), 3);
  const audit = sql.prepare(`SELECT user_id, entity, entity_id FROM audit_logs WHERE action = 'HANDOVER_COMPLETED'`).get();
  assert.deepEqual({ ...audit }, { user_id: 4, entity: 'handover', entity_id: record.id });
  await data(handover(request, claim.id, 4, { ...payload, notes: 'Changed' }, 'handover'), 409, 'IDEMPOTENCY_CONFLICT');
  await data(handover(request, claim.id, 5, {}, 'handover'), 400, 'MUST_APPROVE');
  await data(review(request, 'reject', claim.id), 400, 'FINALIZED');
  for (const url of [first, second]) {
    assert.throws(() => sql.prepare('DELETE FROM uploaded_images WHERE id = ?').run(url.slice(uploads.length)), /retained as evidence/);
  }
});

test('imported Go idempotency rows replay without new writes or exposing the digest', async t => {
  const { sql, request } = fixture(t);
  const digest = payload => createHash('sha256').update(payload).digest('hex');
  sql.prepare(`INSERT INTO claims(id, item_id, claimant_id, reason, status, client_request_id, request_digest)
    VALUES (20, 1, 2, 'Mine', 'COMPLETED', 'imported-claim', ?)`).run(
    digest('{"Item":1,"Reason":"Mine","Secret":"","Evidence":null}'));
  sql.prepare(`INSERT INTO handover_records(id, claim_id, item_id, recipient_id, staff_id, recipient_name,
    client_request_id, request_digest) VALUES (21, 20, 1, 2, 4, 'Imported', 'imported-handover', ?)`).run(
    digest('{"Claim":20,"Name":"","Student":"","Location":"","Notes":"","Images":null}'));
  sql.exec("UPDATE items SET is_locked = 1, status = 'RETURNED' WHERE id = 1");
  const claim = await data(submit(request, 2, 1, { reason: 'Mine' }, 'imported-claim'), 201);
  assert.equal(claim.id, 20);
  assert.equal(Object.hasOwn(claim, 'request_digest'), false);
  await data(submit(request, 2, 1, { reason: 'Mine', evidences: [] }, 'imported-claim'), 409, 'IDEMPOTENCY_CONFLICT');
  const record = await data(handover(request, 20, 4, { evidence_images: [] }, 'imported-handover'));
  assert.equal(record.id, 21);
  assert.equal(Object.hasOwn(record, 'request_digest'), false);
  assert.equal(count(sql, 'notifications'), 0);
  assert.equal(count(sql, 'audit_logs'), 0);
});

test('a failing audit statement rolls back review and handover without orphan effects', async t => {
  const { sql, request } = fixture(t);
  const claim = await data(submit(request, 2), 201);
  sql.exec(`CREATE TRIGGER refuse_claim_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`);
  await assert.rejects(review(request, 'approve', claim.id), /audit failure/);
  assert.equal((await data(request('GET', `${path}/${claim.id}`, 4))).status, 'PENDING');
  assert.equal(sql.prepare('SELECT is_locked FROM items WHERE id = 1').get().is_locked, 0);
  assert.equal(count(sql, 'notifications'), 1);
  sql.exec('DROP TRIGGER refuse_claim_audit');
  await data(review(request, 'approve', claim.id));
  sql.exec(`CREATE TRIGGER refuse_handover_audit BEFORE INSERT ON audit_logs
    WHEN NEW.action = 'HANDOVER_COMPLETED' BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`);
  await assert.rejects(handover(request, claim.id, 4, {}, 'retriable'), /audit failure/);
  assert.equal((await data(request('GET', `${path}/${claim.id}`, 4))).status, 'APPROVED');
  assert.equal(sql.prepare('SELECT status FROM items WHERE id = 1').get().status, 'FOUND');
  assert.equal(count(sql, 'handover_records'), 0);
  assert.equal(count(sql, 'notifications'), 2);
  sql.exec('DROP TRIGGER refuse_handover_audit');
  assert.deepEqual((await data(handover(request, claim.id, 4, {}, 'retriable'))).evidence_images, []);
});
