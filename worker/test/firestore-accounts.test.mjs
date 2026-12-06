import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreAccounts } from '../src/controllers/firestore-accounts.ts';
import { failure, HttpError } from '../src/http.ts';
import { createFirestore, FirestoreFailure } from '../src/repositories/firestore.ts';
import { accountIdentityKey, firestoreAccounts } from '../src/repositories/firestore-accounts.ts';
import { changeFirestoreProfile, registerFirestoreAccount, requireFirestoreAccount } from '../src/services/firestore-accounts.ts';

const authTime = 1_800_000_000;
const identity = (uid, extra = {}) => ({ uid, email: `${uid}@example.org`, emailVerified: true,
  provider: 'password', authenticatedAt: authTime, ...extra });
const text = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const nullField = { nullValue: null };
const me = '/api/v1/auth/me';
const register = '/api/v1/auth/register';
const profile = '/api/v1/users/profile';

// The transport double lets the normal suite exercise the adapter's retry path
// deterministically. The optional emulator runs the same API/concurrency checks.
function memoryTransport() {
  const rows = new Map();
  const transactions = new Map();
  let sequence = 0;
  const state = { beforeCommit: null, aborts: 0 };
  state.transport = async (url, request) => {
    const path = new URL(url).pathname.slice(4);
    const [name, command] = path.split(':');
    const body = request.body && JSON.parse(request.body);
    if (!command) return rows.has(name) ? Response.json(rows.get(name)) : new Response(null, { status: 404 });
    if (command === 'beginTransaction') {
      const transaction = String(++sequence);
      transactions.set(transaction, { reads: new Map(), snapshot: new Map(rows) });
      return Response.json({ transaction });
    }
    if (command === 'rollback') {
      transactions.delete(body.transaction);
      return Response.json({});
    }
    const tx = transactions.get(body.transaction);
    if (command === 'batchGet') {
      return Response.json(body.documents.map(key => {
        const found = tx.snapshot.get(key);
        tx.reads.set(key, found);
        return found ? { found } : { missing: key };
      }));
    }
    if (command !== 'commit') throw new Error('Unexpected request');
    await state.beforeCommit?.(body.writes);
    if ([...tx.reads].some(([key, value]) => rows.get(key) !== value)) {
      state.aborts++;
      return Response.json({ error: { status: 'ABORTED' } }, { status: 409 });
    }
    for (const write of body.writes) {
      const previous = rows.get(write.update?.name ?? write.delete);
      if (write.currentDocument?.exists !== undefined && !!previous !== write.currentDocument.exists ||
          write.currentDocument?.updateTime !== undefined && previous?.updateTime !== write.currentDocument.updateTime) {
        return Response.json({ error: { status: 'FAILED_PRECONDITION' } }, { status: 409 });
      }
    }
    for (const write of body.writes) {
      if (write.delete) rows.delete(write.delete);
      else rows.set(write.update.name, { ...write.update, updateTime: `version-${++sequence}` });
    }
    transactions.delete(body.transaction);
    return Response.json({});
  };
  return state;
}

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const emulator = /^127\.0\.0\.1:\d{1,5}$/.test(emulatorHost ?? '') ? `http://${emulatorHost}` : undefined;
function fixture(localEmulator) {
  const memory = localEmulator ? undefined : memoryTransport();
  const projectId = `demo-unifind-accounts-${crypto.randomUUID().slice(0, 6)}`;
  const db = createFirestore({ projectId, emulator: localEmulator ?? 'http://127.0.0.1:8085' }, memory?.transport);
  const accounts = firestoreAccounts(db);
  async function call(path, actor, body) {
    const method = path === register ? 'POST' : path === profile ? 'PUT' : 'GET';
    const request = new Request(`https://unifind.test${path}`, { method,
      ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    try {
      const response = await handleFirestoreAccounts(request, path, accounts, async () => actor);
      return { status: response.status, body: await response.json() };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { status: error.status, body: await failure(error).json() };
    }
  }
  const seed = (...entries) => db.transact(async () => ({ result: null, writes: entries.map(([collection, key, fields]) => ({
    update: { name: db.name(collection, String(key)), fields },
  })) }));
  const patch = (id, changes) => db.transact(async transaction => {
    const old = await db.get('users', String(id), transaction);
    assert.ok(old);
    return { result: null, writes: [{ update: { name: old.name, fields: { ...old.fields, ...changes } } }] };
  });
  return { accounts, call, db, memory, patch, seed };
}

for (const [mode, host] of [['transport', undefined], ['emulator', emulator]]) {
  const options = { skip: mode === 'emulator' && !host };
  test(`${mode}: register and update preserve DTO, exact UID binding and live account authority`, options, async () => {
    const { accounts, call, db, patch } = fixture(host);
    const uid = 'custom/../UID:🔑';
    const actor = identity(uid, { email: 'member@example.org', provider: 'google.com', role: 'ADMIN' });
    assert.equal((await call(me, actor)).body.error, 'PROFILE_NOT_REGISTERED');
    assert.equal((await call(register, { ...actor, emailVerified: false }, { name: 'Member' })).body.error, 'EMAIL_NOT_VERIFIED');
    const response = await call(register, actor, { full_name: ' Member ', role: 'ADMIN', status: 'BANNED',
      email: 'other@example.org', firebase_uid: 'fake', id: 999, auth_revoked_at: authTime, student_id: ' 123 ' });
    assert.equal(response.status, 201);
    const user = response.body.data.user;
    assert.deepEqual(user, { id: 1, name: 'Member', email: actor.email, role: 'USER', status: 'ACTIVE',
      student_id: '123', phone: '', avatar: '', avatar_url: '', auth_provider: 'GOOGLE',
      created_at: user.created_at, updated_at: user.created_at });
    assert.deepEqual((await call(me, actor)).body.data, user);
    assert.equal((await call(register, { ...actor, emailVerified: false }, {})).status, 200);
    assert.equal((await call(register, identity('different', { email: actor.email }), { name: 'Other' })).status, 409);
    assert.equal((await call(me, { ...actor, email: 'other@example.org' })).status, 401);
    assert.deepEqual((await db.get('account_uids', await accountIdentityKey(uid))).fields, { user_id: int(user.id) });
    await patch(user.id, { role: text('STAFF'), avatar: text('/preserved'), avatar_url: text('/preserved'), private_marker: text('retained') });
    assert.equal((await call(me, actor)).body.data.role, 'STAFF');
    const changed = await call(profile, actor, { name: ' Edited ', phone: '12345', student_id: '', role: 'ADMIN',
      email: 'other@example.org', status: 'BANNED', id: 999, auth_revoked_at: 1 });
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.body.data, { ...user, name: 'Edited', role: 'STAFF', phone: '12345', student_id: '',
      avatar: '/preserved', avatar_url: '/preserved', updated_at: changed.body.data.updated_at });
    assert.deepEqual((await db.get('users', String(user.id))).fields.private_marker, text('retained'));
    for (const [body, error] of [[{ avatar_url: 'https://other.example.org' }, 'AVATAR_UPLOAD_REQUIRED'],
      [{ avatar: 'data:image/png,' }, 'AVATAR_UPLOAD_REQUIRED'], [{ avatar_media_id: 'invalid' }, 'INVALID_AVATAR_MEDIA'],
      [{ avatar_media_id: 'a'.repeat(32), name: 'Must not persist' }, 'INVALID_AVATAR_MEDIA']]) {
      assert.equal((await call(profile, actor, body)).body.error, error);
      assert.deepEqual((await call(me, actor)).body.data, changed.body.data);
    }
    await patch(user.id, { auth_revoked_at: int(authTime) });
    assert.equal((await call(me, actor)).status, 401);
    assert.equal((await call(register, actor, { name: 'Cannot re-enroll' })).status, 401);
    assert.equal((await call(profile, actor, { phone: '999' })).status, 401);
    const fresh = { ...actor, authenticatedAt: authTime + 1 };
    assert.equal((await call(me, fresh)).body.data.phone, '12345');
    for (const changes of [{ status: text('BANNED') }, { status: text('INACTIVE') }, { status: text('ACTIVE'), role: text('OWNER') },
      { role: text('STAFF'), deleted_at: text('2026-01-01T00:00:00.000Z') }]) {
      await patch(user.id, changes);
      assert.equal((await call(me, fresh)).status, 401);
    }
    await patch(user.id, { firebase_uid: text('different') });
    await assert.rejects(requireFirestoreAccount(accounts, fresh), error => error instanceof FirestoreFailure);
  });

  test(`${mode}: concurrent registration reserves UID, normalized email and numeric ID once`, options, async () => {
    const { accounts, db, seed } = fixture(host);
    const timestamp = '2026-01-01T00:00:00.000Z';
    const oldProfile = { name: text('Legacy'), email: text('Legacy@EXAMPLE.ORG'), role: text('ADMIN'), status: text('ACTIVE'),
      firebase_uid: nullField, deleted_at: nullField, auth_revoked_at: int(0), created_at: text(timestamp), updated_at: text(timestamp) };
    await seed(['counters', 'users', { last_id: int(198) }], ['users', 42, oldProfile],
      ['account_emails', await accountIdentityKey('legacy@example.org'), { user_id: int(42) }],
      ['account_uids', await accountIdentityKey('retired'), { retired: { booleanValue: true } }],
      ['account_emails', await accountIdentityKey('retired@example.org'), { retired: { booleanValue: true } }]);
    const enroll = (actor, name) => registerFirestoreAccount(accounts, actor, { name });
    await assert.rejects(enroll(identity('legacy'), 'Do not auto-link'), { code: 'ACCOUNT_CONFLICT' });
    await assert.rejects(enroll(identity('retired', { email: 'fresh@example.org' }), 'Do not resurrect'), { code: 'ACCOUNT_CONFLICT' });
    await assert.rejects(enroll(identity('new-retired', { email: 'retired@example.org' }), 'Do not reuse'), { code: 'ACCOUNT_CONFLICT' });
    const same = identity('same');
    const repeat = await Promise.all([enroll(same, 'First'), enroll(same, 'Second')]);
    assert.deepEqual(repeat.map(entry => entry.created).sort(), [false, true]);
    assert.equal(repeat[0].account.id, 199);
    assert.deepEqual(repeat[0].account, repeat[1].account);
    const shared = 'shared@example.org';
    const conflicting = await Promise.allSettled([
      enroll(identity('left', { email: shared }), 'Left'), enroll(identity('right', { email: shared.toUpperCase() }), 'Right'),
    ]);
    const won = conflicting.find(entry => entry.status === 'fulfilled');
    const lost = conflicting.find(entry => entry.status === 'rejected');
    assert.equal(won.value.account.id, 200);
    assert.equal(lost.reason.code, 'ACCOUNT_CONFLICT');
    const loser = conflicting[0] === lost ? 'left' : 'right';
    assert.equal(await accounts.byFirebaseUid(loser), null);
    const other = await Promise.all([enroll(identity('one'), 'One'), enroll(identity('two'), 'Two')]);
    assert.deepEqual(other.map(entry => entry.account.id).sort((a, b) => a - b), [201, 202]);
    assert.deepEqual((await db.get('users', '42')).fields, oldProfile);
    assert.deepEqual((await db.get('counters', 'users')).fields.last_id, int(202));
  });
}

test('an ID allocation collision never overwrites a legacy profile or leaves reservations', async () => {
  const { accounts, db, seed } = fixture();
  const actor = identity('new');
  const original = { name: text('Imported') };
  await seed(['users', 1, original]); // Deliberately omit the high-water mark.
  await assert.rejects(registerFirestoreAccount(accounts, actor, { name: 'New' }), FirestoreFailure);
  assert.deepEqual((await db.get('users', '1')).fields, original);
  assert.equal(await db.get('account_uids', await accountIdentityKey(actor.uid)), null);
  assert.equal(await db.get('account_emails', await accountIdentityKey(actor.email)), null);
  assert.equal(await db.get('counters', 'users'), null);
});

test('a concurrent revocation aborts and retries a profile update against the live row', async () => {
  const { accounts, memory, patch } = fixture();
  const actor = identity('member');
  const { account } = await registerFirestoreAccount(accounts, actor, { name: 'Member' });
  memory.beforeCommit = async writes => {
    if (!writes.some(write => write.update?.fields.name?.stringValue === 'Blocked edit')) return;
    memory.beforeCommit = null;
    await patch(account.id, { auth_revoked_at: int(authTime) });
  };
  await assert.rejects(changeFirestoreProfile(accounts, actor, { name: 'Blocked edit' }), { code: 'INVALID_SESSION' });
  assert.equal(memory.aborts, 1);
  const fresh = await requireFirestoreAccount(accounts, { ...actor, authenticatedAt: authTime + 1 });
  assert.equal(fresh.name, 'Member');
  assert.equal(fresh.auth_revoked_at, authTime);
});

test('registration and profile rate limits are independent and remain in Firestore', async () => {
  const { call, db } = fixture();
  const actor = identity('limited');
  for (let i = 0; i < 5; i++) assert.equal((await call(register, actor, { name: 'Member' })).status, i ? 200 : 201);
  assert.equal((await call(register, actor, { name: 'Member' })).body.error, 'RATE_LIMITED');
  for (let i = 0; i < 20; i++) assert.equal((await call(profile, actor, { phone: String(i) })).status, 200);
  assert.equal((await call(profile, actor, { phone: 'blocked' })).body.error, 'RATE_LIMITED');
  assert.equal((await call(me, actor)).body.data.phone, '19');
  const uidKey = await accountIdentityKey(actor.uid);
  assert.deepEqual((await db.get('account_rate_limits', `register_${uidKey}`)).fields.hits, int(5));
  assert.deepEqual((await db.get('account_rate_limits', `update_${uidKey}`)).fields.hits, int(20));
});
