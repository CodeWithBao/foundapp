import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorker } from '../src/index.ts';
import { requireDemoEnvironment } from '../src/security/demo-accounts.ts';
import { registerFirestoreAccount } from '../src/services/firestore-accounts.ts';

const identity = { email: 'ADMIN@DNTU.EDU.VN', uid: 'fixture', emailVerified: true, provider: 'password', authenticatedAt: 100 };
const preview = { FIREBASE_PROJECT_ID: 'unifind-dev', UNIFIND_RELEASE_ENV: 'preview', UNIFIND_STORAGE_MODE: 'firestore' };
const invalid = { status: 401, code: 'INVALID_SESSION' };

test('reserved email is accepted only with verified password auth in the real Preview project', () => {
  assert.equal(requireDemoEnvironment(identity, preview), identity);
  for (const env of [{ ...preview, FIREBASE_PROJECT_ID: 'unifind-bf9cb' }, { ...preview, UNIFIND_RELEASE_ENV: 'production' },
    { ...preview, UNIFIND_RELEASE_ENV: undefined }, { ...preview, UNIFIND_STORAGE_MODE: 'd1' },
    { ...preview, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8085' }]) {
    assert.throws(() => requireDemoEnvironment(identity, env), invalid);
  }
  assert.throws(() => requireDemoEnvironment({ ...identity, emailVerified: false }, preview), invalid);
  assert.throws(() => requireDemoEnvironment({ ...identity, provider: 'google.com' }, preview), invalid);
});

test('legacy Worker rejects the demo identity before reading the backing store', async () => {
  const worker = createWorker(async () => identity);
  const response = await worker.fetch(new Request('https://unifind-dntu.pages.dev/api/v1/auth/me'), {
    FIREBASE_PROJECT_ID: 'unifind-bf9cb', UNIFIND_STORAGE_MODE: 'd1',
    DB: { prepare() { assert.fail('demo identity reached production data'); } },
  });
  assert.equal(response.status, 401);
});

test('public enrollment never provisions a reserved demo email', async () => {
  await assert.rejects(registerFirestoreAccount({ enroll: () => assert.fail('reserved email reached enrollment') }, identity, {}),
    { status: 403, code: 'DEMO_ENROLLMENT_NOT_ALLOWED' });
});
