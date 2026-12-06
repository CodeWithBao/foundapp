import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreClaims } from '../src/controllers/firestore-claims.ts';
import { HttpError } from '../src/http.ts';
import { accountIdentityKey } from '../src/repositories/firestore-accounts.ts';
import { createFirestore, FirestoreFailure } from '../src/repositories/firestore.ts';
import { previewMediaMetadata } from '../src/repositories/preview-media-metadata.ts';

const emulator = 'http://127.0.0.1:8085';
const projectId = 'demo-unifind-claims';
const root = `projects/${projectId}/databases/(default)/documents`;
const name = (collection, id) => `${root}/${collection}/${id}`;
const text = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const bool = booleanValue => ({ booleanValue });
const nil = { nullValue: null };
const date = '2026-01-01T00:00:00.000Z';
const path = '/api/v1/claims';
const row = (collection, id, fields) => ({ name: name(collection, id), fields });
const identity = id => ({ uid: `uid-${id}`, email: `user-${id}@example.test`, provider: 'password', emailVerified: true, authenticatedAt: 100 });
const person = (id, role = 'USER', extra = {}) => row('users', id, {
  id: int(id), name: text(`Person ${id}`), email: text(identity(id).email), firebase_uid: text(identity(id).uid),
  role: text(role), status: text('ACTIVE'), auth_revoked_at: int(0), deleted_at: nil, created_at: text(date), updated_at: text(date),
  phone: text('123'), student_id: text(`Student-${id}`), ...extra,
});
const item = (id, owner = 1, extra = {}) => row('items', id, {
  id: int(id), title: text(`Item ${id}`), user_id: int(owner), type: text('FOUND'), status: text('FOUND'),
  is_hidden: bool(false), is_locked: bool(false), deleted_at: nil, created_at: text(date), updated_at: text(date),
  category_id: int(1), location_id: int(1), ...extra,
});
const mediaId = id => id.toString(16).padStart(32, '0');
const url = id => `/api/v1/uploads/${mediaId(id)}`;
const media = (id, owner, purpose = 'evidence', state = 'ready', extra = {}) => row('preview_media', mediaId(id), {
  owner_id: int(owner), purpose: text(purpose), state: text(state), sha256: text('a'.repeat(64)), size: int(10),
  content_type: text('image/png'), created_at: text(date), updated_at: text(date), ...extra,
});

async function seed() {
  const accounts = [person(1), person(2), person(3), person(4, 'STAFF'), person(5, 'ADMIN'), person(6, 'STAFF')];
  return [...accounts,
    ...await Promise.all(accounts.map(async (user, i) => row('account_uids', await accountIdentityKey(identity(i + 1).uid), { user_id: user.fields.id }))),
    row('categories', 1, { name: text('Category') }), row('locations', 1, { code: text('LOC'), name: text('Location') }),
    item(1), item(2), item(3, 1, { is_hidden: bool(true) }), item(4, 1, { deleted_at: text(date) }),
    item(5, 1, { is_locked: bool(true) }), item(6, 1, { status: text('RETURNED') }), item(7, 1, { status: text('CLOSED') }),
    media(1, 2), media(2, 4), media(3, 3), media(4, 2, 'avatar'), media(5, 2, 'general'), media(6, 2, 'evidence', 'pending'),
    media(7, 2, 'general', 'ready', { item_id: int(2) }), media(8, 2, 'evidence', 'deleting'),
  ];
}

// Simulate the Firestore REST transaction protocol with snapshot/read-set validation,
// including absent-document reads, atomic preconditions and explicit ABORTED retries.
async function fixture({ beforeCommit, extra = [] } = {}) {
  const store = new Map(), active = new Map(), events = [];
  let generation = 0, transactions = 0;
  function set(doc) { store.set(doc.name, { ...structuredClone(doc), updateTime: `version-${++generation}` }); }
  for (const doc of [...await seed(), ...extra]) set(doc);
  const failure = (status, code) => Response.json({ error: { status: code } }, { status });
  const aborted = () => failure(409, 'ABORTED');
  const db = createFirestore({ emulator, projectId }, async (input, options) => {
    const route = input.slice(`${emulator}/v1/${root}`.length);
    const data = options.body ? JSON.parse(options.body) : null;
    assert.equal(options.headers.Authorization, 'Bearer owner');
    events.push([route, data]);
    if (route === ':beginTransaction') {
      const transaction = `tx-${++transactions}`;
      active.set(transaction, { snapshot: new Map(store), reads: new Set() });
      return Response.json({ transaction });
    }
    if (route === ':batchGet') {
      const tx = active.get(data.transaction);
      assert.ok(tx, 'Mutation reads must participate in the active transaction');
      return Response.json(data.documents.map(key => {
        tx.reads.add(key);
        return tx.snapshot.has(key) ? { found: tx.snapshot.get(key) } : { missing: key };
      }));
    }
    if (route === ':runQuery') {
      const query = data.structuredQuery;
      const clauses = query.where.compositeFilter?.filters ?? [query.where];
      const matches = [...store.values()].filter(doc => doc.name.startsWith(name(query.from[0].collectionId, '')) && clauses.every(clause => {
        const filter = clause.fieldFilter ?? clause.unaryFilter;
        const wanted = filter.op === 'IS_NULL' ? nil : filter.value;
        return JSON.stringify(doc.fields[filter.field.fieldPath]) === JSON.stringify(wanted);
      })).slice(0, query.limit);
      return Response.json(matches.length ? matches.map(document => ({ document })) : [{ readTime: date }]);
    }
    if (route === ':commit') {
      const tx = active.get(data.transaction);
      assert.ok(tx);
      const override = beforeCommit?.({ store, data, tx, set });
      if (override) return override;
      for (const key of tx.reads) if (tx.snapshot.get(key)?.updateTime !== store.get(key)?.updateTime) return aborted();
      for (const write of data.writes) {
        const key = write.update.name;
        const precondition = write.currentDocument;
        if (!precondition || ('exists' in precondition && precondition.exists !== store.has(key)) ||
            ('updateTime' in precondition && precondition.updateTime !== store.get(key)?.updateTime)) return aborted();
      }
      for (const { update } of data.writes) set(update);
      active.delete(data.transaction);
      return Response.json({});
    }
    if (route === ':rollback') {
      active.delete(data.transaction);
      return Response.json({});
    }
    const found = store.get(`${root}${route}`);
    return found ? Response.json(found) : failure(404, 'NOT_FOUND');
  });
  return { db, store, events, set, by: (collection, id) => store.get(name(collection, id))?.fields,
    all: collection => [...store.values()].filter(doc => doc.name.startsWith(name(collection, ''))) };
}

function makeRequest(route, id, method, payload, key) {
  return new Request(`https://preview.example${route}`, { method, headers: {
    'content-type': 'application/json', authorization: `Bearer ${id}`, ...(key ? { 'idempotency-key': key } : {}),
  }, body: payload === undefined ? undefined : JSON.stringify(payload) });
}
function call(db, id, method, route, payload, key) {
  const request = makeRequest(route, id, method, payload, key);
  return handleFirestoreClaims(request, new URL(request.url).pathname, db, async () => identity(id));
}
async function body(response, status = 200) {
  const result = await response;
  assert.equal(result.status, status);
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  const value = await result.json();
  assert.equal(value.success, true);
  return value.data;
}
const error = (status, code) => err => err instanceof HttpError && err.status === status && err.code === code;
const submit = (db, id, itemId = 1, key, fields = {}) => call(db, id, 'POST', path,
  { item_id: itemId, reason: '$ describes <mine> & theirs', secret_details: 'My code', ...fields }, key);
const review = (db, id, claim, target, key, note = 'Verified') => call(db, id, 'PUT', `${path}/${claim}/${target}`, { note }, key);
const handover = (db, id, claim, key, evidence, fields = {}) => call(db, id, 'POST', `${path}/${claim}/handover`,
  { location: 'Office', notes: 'Collected', ...(evidence && { evidence_images: [evidence], evidence_image: evidence }), ...fields }, key);

test('claim routes preserve shape, current account, ownership, role scopes, lists and actor idempotency', async () => {
  const { db, all, by, events } = await fixture();
  await assert.rejects(submit(db, 9), error(404, 'PROFILE_NOT_REGISTERED'));
  await assert.rejects(submit(db, 1), error(400, 'OWN_ITEM'));
  for (const id of [3, 5, 6, 7]) await assert.rejects(submit(db, 2, id), error(400, 'ITEM_UNAVAILABLE'));
  await assert.rejects(submit(db, 2, 4), error(400, 'ITEM_MISSING'));
  await assert.rejects(submit(db, 2, 1, 'key', { client_request_id: 'not-key' }), error(400, 'INVALID_IDEMPOTENCY_KEY'));
  const first = await body(submit(db, 2, 1, 'same', { claimant_id: 5, status: 'COMPLETED' }), 201);
  assert.deepEqual([first.id, first.item_id, first.claimant_id, first.status, first.client_request_id], [1, 1, 2, 'PENDING', 'same']);
  assert.deepEqual(first.item.location, { id: 1, name: 'Location', code: 'LOC' });
  assert.deepEqual(first.item.category, { id: 1, name: 'Category' });
  assert.equal(first.claimant.student_id, 'Student-2');
  assert.equal(first.claimant.firebase_uid, undefined);
  assert.equal(first.request_digest, undefined);
  assert.deepEqual(first.evidences, []);
  assert.deepEqual(await body(submit(db, 2, 1, 'same'), 201), first);
  await assert.rejects(submit(db, 2, 1, 'same', { reason: 'changed' }), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(submit(db, 2, 1, 'new'), error(400, 'ACTIVE_CLAIM'));
  const second = await body(submit(db, 3, 1, 'same'), 201);
  assert.notEqual(second.id, first.id);
  assert.equal((await body(call(db, 2, 'GET', `${path}?claimant_id=3`)))[0].id, first.id);
  assert.deepEqual((await body(call(db, 4, 'GET', `${path}?claimant_id=3&item_id=1&status=PENDING`))).map(row => row.id), [second.id]);
  assert.deepEqual(await body(call(db, 5, 'GET', path)), []);
  for (const id of [1, 3, 5]) await assert.rejects(call(db, id, 'GET', `${path}/${first.id}`), error(403, 'FORBIDDEN'));
  assert.deepEqual(await body(call(db, 4, 'GET', `${path}/${first.id}`)), first);
  await assert.rejects(call(db, 2, 'GET', `${path}/999`), error(404, 'NOT_FOUND'));
  for (const id of [1, 2, 3, 5]) {
    await assert.rejects(review(db, id, first.id, 'approve'), error(403, 'FORBIDDEN'));
    await assert.rejects(handover(db, id, first.id), error(403, 'FORBIDDEN'));
    await assert.rejects(call(db, id, 'GET', `${path}/handovers`), error(403, 'FORBIDDEN'));
  }
  assert.equal(all('notifications').length, 2);
  assert.deepEqual(by('notifications', `claim_${first.id}_created`).user_id, int(1));
  assert.equal(events.filter(([route, payload]) => route === ':runQuery' && payload.structuredQuery.from[0].collectionId === 'claims').length, 3);
  assert.equal(await handleFirestoreClaims(makeRequest('/api/v1/items', 2, 'GET'), '/api/v1/items', db, () => assert.fail('unmatched route authenticated')), undefined);
});

test('races serialize active pair, winner, and handover; retries do not duplicate side effects', async () => {
  const { db, by, all, events } = await fixture();
  const duplicate = await Promise.allSettled([submit(db, 2, 1, 'dupe-a'), submit(db, 2, 1, 'dupe-b')]);
  assert.equal(duplicate.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(error(400, 'ACTIVE_CLAIM')(duplicate.find(result => result.status === 'rejected').reason));
  const first = await body(duplicate.find(result => result.status === 'fulfilled').value, 201);
  const second = await body(submit(db, 3), 201);
  await assert.rejects(review(db, 4, first.id, 'ready'), error(400, 'MUST_APPROVE'));
  await assert.rejects(handover(db, 4, first.id), error(400, 'MUST_APPROVE'));
  const contenders = [first.id, second.id];
  const approvals = await Promise.allSettled(contenders.map(id => review(db, 4, id, 'approve', `approve-${id}`)));
  const i = approvals.findIndex(result => result.status === 'fulfilled');
  const winner = contenders[i];
  await body(approvals[i].value);
  assert.ok(error(409, 'WINNER_CONFLICT')(approvals[1 - i].reason));
  assert.deepEqual(by('claim_item_outcomes', 1).winner_claim_id, int(winner));
  assert.deepEqual(by('items', 1).is_locked, bool(true));
  await body(review(db, 4, winner, 'approve', `approve-${winner}`));
  await assert.rejects(review(db, 4, winner, 'approve', `approve-${winner}`, 'changed'), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(review(db, 4, winner, 'review'), error(409, 'WINNER_CONFLICT'));
  await body(review(db, 4, winner, 'ready'));
  const results = await Promise.allSettled([handover(db, 4, winner, 'give'), handover(db, 6, winner, 'give')]);
  const record = await body(results.find(result => result.status === 'fulfilled').value);
  assert.ok(error(409, 'HANDOVER_CONFLICT')(results.find(result => result.status === 'rejected').reason));
  assert.equal(record.recipient_id, winner === first.id ? 2 : 3);
  assert.equal(record.recipient_student_id, `Student-${record.recipient_id}`);
  assert.equal(record.item.status, 'RETURNED');
  assert.equal(record.claim.status, 'COMPLETED');
  assert.equal(record.staff.id, record.staff_id);
  assert.equal(record.request_digest, undefined);
  await assert.rejects(handover(db, record.staff_id, winner, 'give', null, { notes: 'changed' }), error(409, 'IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(await body(handover(db, record.staff_id, winner, 'give')), record);
  assert.deepEqual(await body(call(db, 4, 'GET', `${path}/handovers`)), [record]);
  await assert.rejects(review(db, 4, winner, 'reject'), error(400, 'FINALIZED'));
  assert.deepEqual(by('claim_item_outcomes', 1).handover_id, int(record.id));
  assert.deepEqual(by('claims', winner).status, text('COMPLETED'));
  assert.deepEqual(by('items', 1).status, text('RETURNED'));
  assert.equal(all('handovers').length, 0);
  assert.equal(all('handover_records').length, 1);
  assert.equal(all('audit_logs').length, 3);
  assert.equal(all('notifications').length, 5);
  assert.ok(events.filter(([route]) => route === ':rollback').length >= 3);
});

test('rejection clears pair/winner pointers, preserves historical records and the item lock', async () => {
  const { db, by } = await fixture();
  const first = await body(submit(db, 2), 201);
  await body(review(db, 4, first.id, 'review'));
  await body(review(db, 4, first.id, 'reject'));
  const again = await body(submit(db, 2), 201);
  const other = await body(submit(db, 3), 201);
  assert.notEqual(again.id, first.id);
  await body(review(db, 4, again.id, 'approve'));
  await body(review(db, 4, again.id, 'reject'));
  assert.deepEqual(by('claim_active_pairs', '1_2').claim_id, nil);
  assert.deepEqual(by('claim_item_outcomes', 1).winner_claim_id, nil);
  assert.deepEqual(by('items', 1).is_locked, bool(true));
  await body(review(db, 4, other.id, 'approve'));
  assert.deepEqual(by('claim_item_outcomes', 1).winner_claim_id, int(other.id));
});

test('retries re-read live actor state before any effect or replay after role change and revocation', async () => {
  const mutations = [
    { fields: { role: text('ADMIN') }, status: 403, code: 'FORBIDDEN' },
    { fields: { auth_revoked_at: int(100) }, status: 401, code: 'INVALID_SESSION' },
    { fields: { status: text('BANNED') }, status: 401, code: 'INVALID_SESSION' },
    { fields: { deleted_at: text(date) }, status: 401, code: 'INVALID_SESSION' },
    { fields: { email: text('changed@example.test') }, status: 401, code: 'INVALID_SESSION' },
  ];
  for (const { fields, status, code } of mutations) {
    let flipped = false;
    const { db, by, all, events } = await fixture({ beforeCommit({ tx, data, set }) {
      if (!flipped && data.writes.some(write => write.update.name.startsWith(name('audit_logs', '')))) {
        flipped = true;
        assert.ok(tx.reads.has(name('users', 4)));
        assert.ok([...tx.reads].some(key => key.startsWith(name('account_uids', ''))));
        set(person(4, 'STAFF', fields));
      }
    } });
    const claim = await body(submit(db, 2, 1, 'submit'), 201);
    await assert.rejects(review(db, 4, claim.id, 'approve', 'approve'), error(status, code));
    assert.deepEqual(by('claims', claim.id).status, text('PENDING'));
    assert.deepEqual(by('items', 1).is_locked, bool(false));
    assert.equal(all('audit_logs').length, 0);
    assert.equal(all('notifications').length, 1);
    assert.ok(events.some(([route]) => route === ':rollback'));
  }
  const { db, set } = await fixture();
  const claim = await body(submit(db, 2, 1, 'submit'), 201);
  await body(review(db, 4, claim.id, 'approve', 'approve'));
  await body(handover(db, 4, claim.id, 'give'));
  set(person(4, 'USER'));
  set(person(2, 'USER', { auth_revoked_at: int(100) }));
  await assert.rejects(handover(db, 4, claim.id, 'give'), error(403, 'FORBIDDEN'));
  await assert.rejects(review(db, 4, claim.id, 'approve', 'approve'), error(403, 'FORBIDDEN'));
  await assert.rejects(submit(db, 2, 1, 'submit'), error(401, 'INVALID_SESSION'));
});

test('evidence links only owned ready evidence, remains private to authorized readers, and blocks deletion', async () => {
  const { db, by, all } = await fixture();
  for (const wrong of [url(3), url(4), url(5), url(6), url(7), url(8), url(9), `${url(1)}?alias`, `https://example.test${url(1)}`, '']) {
    await assert.rejects(submit(db, 2, 1, 'evidence', { evidences: [url(1), wrong] }), error(400, 'INVALID_EVIDENCE'));
    assert.equal(all('claims').length, 0);
    assert.equal(all('claim_requests').length, 0);
    assert.equal(all('notifications').length, 0);
    assert.equal(by('preview_media', mediaId(1)).claim_id, undefined);
  }
  const claim = await body(submit(db, 2, 1, 'evidence', { evidences: [url(1), url(1)] }), 201);
  assert.deepEqual(claim.evidences, [{ id: 1, claim_id: claim.id, image_url: url(1), description: '' }]);
  assert.deepEqual(await body(submit(db, 2, 1, 'evidence', { evidences: [url(1), url(1)] }), 201), claim);
  assert.deepEqual(by('preview_media', mediaId(1)).claim_id, int(claim.id));
  await assert.rejects(submit(db, 2, 2, 'reused', { evidences: [url(1)] }), error(400, 'INVALID_EVIDENCE'));
  const metadata = previewMediaMetadata(db);
  const claimImage = await metadata.get(mediaId(1));
  assert.equal(await metadata.canViewReference(claimImage, { id: 2, role: 'USER' }), true);
  assert.equal(await metadata.canViewReference(claimImage, { id: 4, role: 'STAFF' }), true);
  for (const actor of [null, { id: 1, role: 'USER' }, { id: 5, role: 'ADMIN' }]) assert.equal(await metadata.canViewReference(claimImage, actor), false);
  await assert.rejects(metadata.beginDelete(mediaId(1), 2), error(409, 'MEDIA_IN_USE'));
  await body(review(db, 4, claim.id, 'approve'));
  await assert.rejects(handover(db, 6, claim.id, 'give', url(2)), error(400, 'INVALID_EVIDENCE'));
  const completed = await body(handover(db, 4, claim.id, 'give', url(2), { recipient_id: 3, staff_id: 6 }));
  assert.deepEqual(completed.evidence_images, [url(2)]);
  assert.equal(completed.evidence_image, url(2));
  assert.equal(completed.recipient_id, 2);
  assert.equal(completed.staff_id, 4);
  assert.deepEqual(by('preview_media', mediaId(2)).handover_id, int(completed.id));
  const handoverImage = await metadata.get(mediaId(2));
  assert.equal(await metadata.canViewReference(handoverImage, { id: 2, role: 'USER' }), true);
  assert.equal(await metadata.canViewReference(handoverImage, { id: 6, role: 'STAFF' }), true);
  assert.equal(await metadata.canViewReference(handoverImage, { id: 3, role: 'USER' }), false);
  await assert.rejects(metadata.beginDelete(mediaId(2), 4), error(409, 'MEDIA_IN_USE'));
});

test('delete race and failed commits cannot leave dangling evidence, receipts, audit or notifications', async () => {
  let mode = 'delete';
  const { db, all, by } = await fixture({ beforeCommit({ data, set }) {
    if (mode === 'delete' && data.writes.some(write => write.update.name === name('preview_media', mediaId(1)))) {
      mode = null;
      set(media(1, 2, 'evidence', 'deleting'));
    } else if (mode === 'fail' && data.writes.some(write => write.update.name.startsWith(name('handover_records', '')))) {
      return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
    }
  } });
  await assert.rejects(submit(db, 2, 1, 'once', { evidences: [url(1)] }), error(400, 'INVALID_EVIDENCE'));
  assert.equal(all('claims').length, 0);
  assert.equal(all('claim_active_pairs').length, 0);
  assert.equal(all('claim_requests').length, 0);
  assert.equal(all('notifications').length, 0);
  const claim = await body(submit(db, 2, 1, 'once'), 201);
  await body(review(db, 4, claim.id, 'approve'));
  mode = 'fail';
  await assert.rejects(handover(db, 4, claim.id, 'give', url(2)), error => error instanceof FirestoreFailure && error.status === 503);
  assert.equal(all('handover_records').length, 0);
  assert.equal(by('preview_media', mediaId(2)).handover_id, undefined);
  assert.deepEqual(by('claims', claim.id).status, text('APPROVED'));
  assert.deepEqual(by('items', 1).status, text('FOUND'));
  assert.equal(all('claim_requests').length, 1);
  assert.equal(all('audit_logs').length, 1);
  assert.equal(all('notifications').length, 2);
  mode = null;
  await body(handover(db, 4, claim.id, 'give', url(2)));
  assert.equal(all('handover_records').length, 1);
});
