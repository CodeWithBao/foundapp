import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreAdmin } from '../src/controllers/firestore-admin.ts';
import { firestoreAccounts } from '../src/repositories/firestore-accounts.ts';
import { registerFirestoreAccount } from '../src/services/firestore-accounts.ts';
import { HttpError } from '../src/http.ts';

const str = stringValue => ({ stringValue });
const num = value => ({ integerValue: String(value) });
const identity = uid => ({ uid, email: `${uid}@example.org`, emailVerified: true, provider: 'password', authenticatedAt: 2_000_000_000 });

function memory() {
  const rows = new Map();
  let serial = 0;
  const state = { beforeCommit: null, aborts: 0 };
  const name = (collection, id) => `projects/demo-test/databases/(default)/documents/${collection}/${id}`;
  const db = {
    name,
    async get(collection, id, tx) {
      const key = name(collection, id);
      if (tx) { tx.reads.set(key, tx.snapshot.get(key)); return tx.snapshot.get(key) ?? null; }
      return rows.get(key) ?? null;
    },
    async runQuery(collection, _filters, limit, options) {
      const tx = options.transaction;
      const matches = [...tx.snapshot.values()].filter(row => row.name.startsWith(name(collection, ''))).sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);
      for (const row of matches) tx.reads.set(row.name, row);
      return matches;
    },
    async transact(fn) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const tx = { snapshot: new Map(rows), reads: new Map() };
        const { result, writes } = await fn(tx);
        if (state.beforeCommit && writes.length) await state.beforeCommit(writes);
        if ([...tx.reads].some(([key, row]) => rows.get(key) !== row)) { state.aborts++; continue; }
        for (const write of writes) {
          const old = rows.get(write.update?.name ?? write.delete);
          if (write.currentDocument?.exists !== undefined && !!old !== write.currentDocument.exists ||
            write.currentDocument?.updateTime !== undefined && old?.updateTime !== write.currentDocument.updateTime) throw new Error('precondition failed');
        }
        for (const write of writes) {
          if (write.delete) rows.delete(write.delete);
          else rows.set(write.update.name, { ...write.update, updateTime: String(++serial) });
        }
        return result;
      }
      throw new Error('too many retries');
    },
  };
  async function patch(id, changes) {
    await db.transact(async tx => {
      const row = await db.get('users', String(id), tx);
      return { result: null, writes: [{ update: { name: row.name, fields: { ...row.fields, ...changes } }, currentDocument: { updateTime: row.updateTime } }] };
    });
  }
  async function seed(collection, id, fields) {
    await db.transact(async () => ({ result: null, writes: [{ update: { name: name(collection, String(id)), fields }, currentDocument: { exists: false } }] }));
  }
  return { db, state, patch, seed, rows };
}

async function fixture() {
  const mem = memory();
  const accounts = firestoreAccounts(mem.db);
  const people = Object.fromEntries(['admin', 'other', 'staff', 'member'].map(uid => [uid, identity(uid)]));
  for (const uid of Object.keys(people)) await registerFirestoreAccount(accounts, people[uid], { name: uid });
  await mem.patch(1, { role: str('ADMIN') });
  await mem.patch(2, { role: str('ADMIN') });
  await mem.patch(3, { role: str('STAFF') });
  async function call(method, path, who = 'admin', body) {
    const request = new Request(`https://example.org${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    try {
      const response = await handleFirestoreAdmin(request, new URL(request.url).pathname, mem.db, async () => people[who]);
      return response ? { status: response.status, body: await response.json(), headers: response.headers } : undefined;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { status: error.status, body: { error: error.code } };
    }
  }
  return { ...mem, call, people };
}

const base = '/api/v1/admin';

test('independent roles, private account projections, filters and audit history', async () => {
  const f = await fixture();
  assert.equal((await f.call('GET', `${base}/users`, 'staff')).status, 403);
  assert.equal((await f.call('PATCH', `${base}/users/4/role`, 'member', { role: 'ADMIN' })).status, 403);
  const list = await f.call('GET', `${base}/users?role=STAFF`);
  assert.equal(list.body.data.total, 1);
  assert.equal(list.body.data.users[0].id, 3);
  assert.equal(list.headers.get('cache-control'), 'private, no-store');
  assert.equal('firebase_uid' in list.body.data.users[0], false);
  assert.equal('auth_revoked_at' in list.body.data.users[0], false);
  const changed = await f.call('PATCH', `${base}/users/4/role`, 'admin', { role: 'STAFF', reason: 'approved' });
  assert.equal(changed.body.data.user.role, 'STAFF');
  const logs = await f.call('GET', `${base}/users/4/audit-logs`);
  assert.equal(logs.body.data.total, 1);
  assert.equal(logs.body.data.logs[0].action, 'UPDATE_USER_ROLE');
  assert.match(logs.body.data.logs[0].description, /approved/);
  assert.equal((await f.call('GET', `${base}/audit-logs`, 'staff')).status, 403);
  assert.equal((await f.call('GET', `${base}/users/4`)).body.data.can_permanently_delete, false);
  assert.equal((await f.call('DELETE', `${base}/users/4/permanent`)).body.error, 'FIRESTORE_PERMANENT_DELETE_UNAVAILABLE');
});

test('bulk changes are atomic; self protection, revocation and restore require activation', async () => {
  const f = await fixture();
  assert.equal((await f.call('POST', `${base}/users/bulk-archive`, 'admin', { ids: [3, 999], reason: 'cleanup' })).status, 404);
  assert.equal((await f.db.get('users', '3')).fields.deleted_at.nullValue, null);
  assert.equal((await f.call('POST', `${base}/users/bulk-archive`, 'admin', { ids: [1, 3], reason: 'cleanup' })).status, 403);
  assert.equal((await f.call('PATCH', `${base}/users/1/status`, 'admin', { status: 'BANNED' })).status, 403);
  assert.equal((await f.call('PATCH', `${base}/users/1/role`, 'admin', { role: 'STAFF' })).status, 403);
  const old = Number((await f.db.get('users', '3')).fields.auth_revoked_at.integerValue);
  assert.equal((await f.call('DELETE', `${base}/users/3`, 'admin', { reason: 'cleanup' })).status, 200);
  assert.ok(Number((await f.db.get('users', '3')).fields.auth_revoked_at.integerValue) > old);
  assert.equal((await f.call('POST', `${base}/users/3/restore`, 'admin', { reason: 'return' })).body.data.user.status, 'INACTIVE');
  assert.equal((await f.call('POST', `${base}/users/3/restore`, 'admin', { reason: 'return' })).status, 409);
});

test('concurrent actor demotion or revocation aborts writes and rechecks authority', async () => {
  for (const patch of [{ role: str('STAFF') }, { auth_revoked_at: num(2_000_000_000) }, { status: str('BANNED') }]) {
    const f = await fixture();
    f.state.beforeCommit = async writes => {
      if (!writes.some(w => w.update?.name.endsWith('/users/4'))) return;
      f.state.beforeCommit = null;
      await f.patch(1, patch);
    };
    const result = await f.call('PATCH', `${base}/users/4/status`, 'admin', { status: 'BANNED' });
    assert.equal(result.status, patch.role ? 403 : 401);
    assert.equal(f.state.aborts, 1);
    assert.equal((await f.db.get('users', '4')).fields.status.stringValue, 'ACTIVE');
    assert.equal([...f.rows.keys()].filter(k => k.includes('/audit_logs/')).length, 0);
  }
});

test('cross-admin removal retries against changed actor, preserving an active admin', async () => {
  const f = await fixture();
  f.state.beforeCommit = async writes => {
    if (!writes.some(w => w.update?.name.endsWith('/users/2'))) return;
    f.state.beforeCommit = null;
    assert.equal((await f.call('PATCH', `${base}/users/1/role`, 'other', { role: 'USER' })).status, 200);
  };
  assert.equal((await f.call('PATCH', `${base}/users/2/role`, 'admin', { role: 'USER' })).status, 403);
  assert.equal((await f.db.get('users', '2')).fields.role.stringValue, 'ADMIN');
  assert.equal(f.state.aborts, 1);
});

test('stats are bounded and unsupported operations never return success', async () => {
  const f = await fixture();
  const timestamp = new Date().toISOString();
  await f.seed('items', 1, { id: num(1), type: str('LOST'), status: str('RETURNED'), created_at: str(timestamp), deleted_at: { nullValue: null } });
  await f.seed('claims', 1, { id: num(1), status: str('PENDING'), deleted_at: { nullValue: null } });
  const stats = (await f.call('GET', `${base}/stats`)).body.data;
  assert.deepEqual(stats, { total_users: 4, total_lost_items: 1, total_found_items: 0, total_returned_items: 1, total_claims: 1, total_pending_claims: 1 });
  assert.equal((await f.call('GET', `${base}/stats/monthly`)).body.data[new Date().getUTCMonth()].lost, 1);
  assert.equal((await f.call('PUT', `${base}/users/4/reset-password`)).status, 410);
  assert.equal(await f.call('GET', `${base}/reports`), undefined);
  for (let i = 5; i <= 101; i++) await f.seed('users', i, { });
  assert.equal((await f.call('GET', `${base}/users`)).body.error, 'FIRESTORE_ADMIN_READ_LIMIT');
});
