import assert from 'node:assert/strict';
import test from 'node:test';
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { createFirestore } from '../src/repositories/firestore.ts';

const endpoint = 'https://oauth2.googleapis.com/token';
const serviceAccountEmail = 'worker@demo-unifind.iam.gserviceaccount.com';

test('OAuth signs a scoped assertion, shares the token and renews before expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  let exchanges = 0;
  const tokens = [];
  const db = createFirestore({ projectId: 'demo-unifind', privateKey: await exportPKCS8(privateKey), serviceAccountEmail }, async (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal);
    if (url === endpoint) {
      exchanges++;
      assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const { payload } = await jwtVerify(init.body.get('assertion'), publicKey, {
        algorithms: ['RS256'], audience: endpoint, issuer: serviceAccountEmail,
      });
      assert.equal(payload.scope, 'https://www.googleapis.com/auth/datastore');
      assert.equal(payload.exp - payload.iat, 300);
      return Response.json({ access_token: `token-${exchanges}`, expires_in: 3600, token_type: 'Bearer' });
    }
    assert.match(url, /^https:\/\/firestore\.googleapis\.com\/v1\/projects\/demo-unifind\/databases\/\(default\)\/documents\//);
    tokens.push(init.headers.Authorization);
    return Response.json({ name: url.split('/v1/')[1] });
  });
  await Promise.all([db.get('categories', '1'), db.get('locations', '1')]);
  t.mock.timers.tick(3550000);
  await db.get('categories', '1');
  assert.equal(exchanges, 2);
  assert.deepEqual(tokens, ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
});

test('configuration rejects a cloud project with the emulator credential path', () => {
  assert.throws(() => createFirestore({ projectId: 'unifind-bf9cb', emulator: 'http://127.0.0.1:8085' }), /local demo project/);
  assert.throws(() => createFirestore({ projectId: 'demo-unifind', emulator: 'http://localhost:8085' }), /local demo project/);
  assert.throws(() => createFirestore({ projectId: 'demo-unifind', serviceAccountEmail, privateKey: 'invalid' }), /Invalid Firestore service account/);
});
