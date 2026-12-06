import assert from 'node:assert/strict';
import test from 'node:test';
import { handleFirestoreAccounts } from '../src/controllers/firestore-accounts.ts';
import { HttpError } from '../src/http.ts';
import { accountIdentityKey, firestoreAccounts } from '../src/repositories/firestore-accounts.ts';
import { createFirestore, FirestoreFailure } from '../src/repositories/firestore.ts';

const path = '/api/v1/users';
const authTime = 1_800_000_000;
const now = '2026-01-01T00:00:00.000Z';
const staff = { uid: 'operator', email: 'operator@example.org', emailVerified: true, provider: 'password', authenticatedAt: authTime };
const text = stringValue => ({ stringValue });
const int = n => ({ integerValue: String(n) });
const nil = { nullValue: null };

async function fixture(list) {
  const uidKey = await accountIdentityKey(staff.uid);
  const pages = [];
  const db = createFirestore({ projectId: 'demo-directory', emulator: 'http://127.0.0.1:8085' }, async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(init.method, 'GET');
    if (pathname === `/v1/${binding.name}`) return Response.json(binding);
    if (pathname === `/v1/${actor.name}`) return Response.json(actor);
    assert.equal(pathname, `/v1/${db.name('users', 'placeholder').replace(/\/placeholder$/, '')}`);
    assert.equal(searchParams.get('pageSize'), '100');
    assert.deepEqual(searchParams.getAll('mask.fieldPaths'), ['id', 'name', 'student_id', 'role', 'deleted_at']);
    const token = searchParams.get('pageToken');
    pages.push(token);
    return list(token, pages.length, document);
  });
  const document = (id, role = 'USER', fields = {}) => ({ name: db.name('users', String(id)), fields: {
    name: text(`Account ${id}`), role: text(role), deleted_at: nil, ...fields,
  } });
  const actor = document(7, 'STAFF', {
    firebase_uid: text(staff.uid), email: text(staff.email), status: text('ACTIVE'),
    auth_revoked_at: int(0), created_at: text(now), updated_at: text(now),
  });
  const binding = { name: db.name('account_uids', uidKey), fields: { user_id: int(7) } };
  const call = (identify = async () => staff, method = 'GET', pathname = path) =>
    handleFirestoreAccounts(new Request(`https://unifind.test${pathname}?limit=1&page=3`, { method }), pathname, firestoreAccounts(db), identify);
  return { actor, binding, call, pages };
}

const status = (code, errorCode) => error => error instanceof HttpError && error.status === code && error.code === errorCode;
const databaseFailure = code => error => error instanceof FirestoreFailure && error.status === code;

test('operational directory traverses bounded Firestore pages and projects exactly the Go DTO', async () => {
  const { call, pages } = await fixture((token, _, doc) => token === null ? Response.json({
    documents: [doc(10, 'ADMIN', { status: text('BANNED'), email: text('private@example.org'), phone: text('secret'), student_id: nil }),
      doc(11, 'USER', { deleted_at: text(now) })], nextPageToken: 'opaque/+token=',
  }) : Response.json({ documents: [doc(2, 'USER', { status: text('INACTIVE'), student_id: text('S-2026'), id: int(2) }),
    doc(7, 'STAFF', { firebase_uid: text(staff.uid), auth_revoked_at: int(0) })] }));
  const response = await call();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, message: 'Users retrieved', data: [
    { id: 2, name: 'Account 2', student_id: 'S-2026', role: 'USER' },
    { id: 7, name: 'Account 7', student_id: '', role: 'STAFF' },
    { id: 10, name: 'Account 10', student_id: '', role: 'ADMIN' },
  ] });
  assert.deepEqual(pages, [null, 'opaque/+token=']);
});

test('operational directory requires live, unrevoked STAFF capability before scanning users', async () => {
  const { actor, binding, call, pages } = await fixture(() => Response.json({}));
  assert.equal(await call(() => assert.fail('unexpected authentication'), 'POST'), undefined);
  assert.equal(await call(() => assert.fail('unexpected authentication'), 'GET', `${path}/7`), undefined);
  await assert.rejects(call(async () => { throw new HttpError(401, 'UNAUTHORIZED', 'Missing token'); }), status(401, 'UNAUTHORIZED'));
  for (const role of ['USER', 'ADMIN']) {
    actor.fields.role = text(role);
    await assert.rejects(call(async () => ({ ...staff, role: 'STAFF' })), status(403, 'FORBIDDEN'));
  }
  actor.fields.role = text('STAFF');
  for (const fields of [{ status: text('BANNED') }, { status: text('INACTIVE') }, { deleted_at: text(now) },
    { auth_revoked_at: int(authTime) }, { email: text('changed@example.org') }]) {
    const original = actor.fields;
    actor.fields = { ...original, ...fields };
    await assert.rejects(call(), status(401, 'INVALID_SESSION'));
    actor.fields = original;
  }
  binding.fields.retired = { booleanValue: true };
  await assert.rejects(call(), status(404, 'PROFILE_NOT_REGISTERED'));
  assert.deepEqual(pages, []);

  delete binding.fields.retired;
  assert.deepEqual((await (await call(async () => ({ ...staff, role: 'USER' }))).json()).data, []);
  assert.deepEqual(pages, [null]);
  actor.fields.role = text('USER');
  await assert.rejects(call(), status(403, 'FORBIDDEN'));
  assert.deepEqual(pages, [null]);
});

test('operational directory never returns a partial list after a bad continuation', async t => {
  for (const [label, invalidPage, failure] of [
    ['backend outage', () => new Response(null, { status: 503 }), databaseFailure(503)],
    ['malformed token', () => Response.json({ nextPageToken: 0 }), databaseFailure(502)],
    ['repeated token', () => Response.json({ nextPageToken: 'next' }), databaseFailure(502)],
    ['duplicate account', doc => Response.json({ documents: [doc(1)] }), databaseFailure(502)],
    ['mismatched ID', doc => Response.json({ documents: [doc(2, 'USER', { id: int(3) })] }), databaseFailure(502)],
    ['oversized page', doc => Response.json({ documents: Array.from({ length: 101 }, (_, index) => doc(index + 2)) }), databaseFailure(502)],
    ['malformed archive marker', doc => Response.json({ documents: [doc(2, 'USER', { deleted_at: text('not a date') })] }), databaseFailure(502)],
  ]) {
    await t.test(label, async () => {
      const { call, pages } = await fixture((token, _, doc) => token === null
        ? Response.json({ documents: [doc(1)], nextPageToken: 'next' }) : invalidPage(doc));
      await assert.rejects(call(), failure);
      assert.deepEqual(pages, [null, 'next']);
    });
  }
});

test('operational directory fails closed at its Firestore read budget', async () => {
  const { call, pages } = await fixture((_, n, doc) => Response.json({ documents: [doc(n)], nextPageToken: `page-${n}` }));
  await assert.rejects(call(), status(503, 'FIRESTORE_DIRECTORY_READ_LIMIT'));
  assert.equal(pages.length, 20);
});
