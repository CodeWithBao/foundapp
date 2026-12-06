import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreReports } from '../src/controllers/firestore-reports.ts';
import { accountIdentityKey } from '../src/repositories/firestore-accounts.ts';
import { FirestoreFailure } from '../src/repositories/firestore.ts';

const text = stringValue => ({ stringValue });
const int = n => ({ integerValue: String(n) });
const bool = booleanValue => ({ booleanValue });
const nil = { nullValue: null };
const date = '2026-01-01T00:00:00.000Z';
const identity = id => ({ uid: `uid${id}`, email: `${id}@test.invalid`, provider: 'password', authenticatedAt: 100 });
async function fixture() {
  const store = new Map();
  const name = (collection, id) => `projects/demo-test/databases/(default)/documents/${collection}/${id}`;
  let revision = 0;
  const set = (collection, id, fields) => store.set(name(collection, id), { name: name(collection, id), fields, updateTime: `v${++revision}` });
  for (const [id, role] of [[1, 'USER'], [2, 'USER'], [3, 'STAFF'], [4, 'ADMIN']]) {
    set('users', id, { id: int(id), firebase_uid: text(`uid${id}`), email: text(`${id}@test.invalid`), name: text(`User ${id}`),
      role: text(role), status: text('ACTIVE'), auth_revoked_at: int(0), deleted_at: nil, created_at: text(date), updated_at: text(date) });
    set('account_uids', await accountIdentityKey(`uid${id}`), { user_id: int(id) });
  }
  set('items', 10, { id: int(10), user_id: int(1), title: text('Item'), type: text('LOST'), status: text('LOST'),
    category_id: int(1), location_id: int(1), is_hidden: bool(false), is_locked: bool(false), deleted_at: nil,
    created_at: text(date), updated_at: text(date) });
  set('categories', 1, { name: text('Other'), slug: text('other'), is_active: bool(true) });
  set('locations', 1, { name: text('Campus'), code: text('campus'), is_active: bool(true) });
  let lock = Promise.resolve();
  const db = {
    name,
    async get(collection, id) { return structuredClone(store.get(name(collection, id)) ?? null); },
    async runQuery(collection, filters, limit) {
      return [...store.values()].filter(doc => doc.name.startsWith(name(collection, '')) && filters.every(filter =>
        filter.isNull ? JSON.stringify(doc.fields[filter.field]) === JSON.stringify(nil) :
          JSON.stringify(doc.fields[filter.field]) === JSON.stringify(filter.equal))).slice(0, limit).map(doc => structuredClone(doc));
    },
    async transact(fn) {
      let release; const prior = lock; lock = new Promise(resolve => { release = resolve; }); await prior;
      try {
        const { result, writes } = await fn('transaction');
        if (db.failCommit) throw new FirestoreFailure(503);
        for (const write of writes) {
          const existing = store.get(write.update.name);
          assert.ok(write.currentDocument);
          if (write.currentDocument.exists === false) assert.equal(existing, undefined);
          if (write.currentDocument.updateTime) assert.equal(existing?.updateTime, write.currentDocument.updateTime);
        }
        for (const write of writes) store.set(write.update.name, { ...structuredClone(write.update), updateTime: `v${++revision}` });
        return result;
      } finally { release(); }
    },
  };
  const request = (id, method, route, payload) => {
    const req = new Request(`https://test.invalid${route}`, { method, headers: { 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload) });
    return handleFirestoreReports(req, new URL(req.url).pathname, db, async () => identity(id));
  };
  const get = (collection, id) => store.get(name(collection, id))?.fields;
  return { db, store, set, get, request };
}
const post = (f, id = 2) => f.request(id, 'POST', '/api/v1/reports', { post_id: 10, reason: 'Spam' });
const admin = '/api/v1/admin/reports';
const error = (status, code) => e => e.status === status && e.code === code;

test('reports enforce persisted role, duplicate submission, projection and atomic moderation', async () => {
  const f = await fixture();
  const [a, b] = await Promise.allSettled([post(f), post(f)]);
  const created = [a, b].find(x => x.status === 'fulfilled').value;
  const report = (await created.json()).data;
  assert.equal([a, b].find(x => x.status === 'rejected').reason.code, 'REPORT_DUPLICATE');
  await assert.rejects(f.request(3, 'GET', admin), error(403, 'FORBIDDEN'));
  const list = (await (await f.request(4, 'GET', admin)).json()).data;
  assert.equal(list.total, 1);
  assert.equal(list.reports[0].post_total_reports, 1);
  assert.equal(list.reports[0].item.title, 'Item');
  assert.equal(list.reports[0].reporter.name, 'User 2');
  assert.equal(list.reports[0].reporter.firebase_uid, undefined);
  f.db.failCommit = true;
  await assert.rejects(f.request(4, 'PUT', `${admin}/${report.id}/hide`, { is_hidden: true, reason: 'Spam' }), FirestoreFailure);
  assert.deepEqual(f.get('items', 10).is_hidden, bool(false));
  assert.equal(f.get('reports', report.id).status.stringValue, 'PENDING');
  f.db.failCommit = false;
  await f.request(4, 'PUT', `${admin}/${report.id}/hide`, { is_hidden: true, reason: 'Spam' });
  assert.deepEqual(f.get('items', 10).is_hidden, bool(true));
  assert.equal(f.get('reports', report.id).status.stringValue, 'RESOLVED');
  assert.equal([...f.store.keys()].filter(key => key.includes('/audit_logs/')).length, 1);
  assert.equal([...f.store.keys()].filter(key => key.includes('/notifications/')).length, 2);
  await assert.rejects(post(f), error(404, 'ITEM_NOT_FOUND'));
});

test('deletion fails closed on locks, claims, absent visibility and stale authority', async () => {
  const f = await fixture();
  const report = (await (await post(f)).json()).data;
  const item = f.get('items', 10);
  f.set('items', 10, { ...item, is_locked: bool(true) });
  await assert.rejects(f.request(4, 'DELETE', `${admin}/${report.id}/post`), error(409, 'ITEM_CONFLICT'));
  f.set('items', 10, item);
  f.set('claims', 1, { id: int(1), item_id: int(10), deleted_at: nil });
  await assert.rejects(f.request(4, 'DELETE', `${admin}/${report.id}/post`), error(409, 'ITEM_CONFLICT'));
  f.store.delete(f.db.name('claims', '1'));
  const { is_hidden, ...incomplete } = item;
  f.set('items', 10, incomplete);
  await assert.rejects(f.request(4, 'DELETE', `${admin}/${report.id}/post`), FirestoreFailure);
  f.set('items', 10, item);
  f.set('users', 4, { ...f.get('users', 4), role: text('STAFF') });
  await assert.rejects(f.request(4, 'DELETE', `${admin}/${report.id}/post`), error(403, 'FORBIDDEN'));
  assert.deepEqual(f.get('items', 10).deleted_at, nil);
  assert.equal(f.get('reports', report.id).status.stringValue, 'PENDING');
});
