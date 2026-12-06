import test from 'node:test';
import assert from 'node:assert/strict';
import { RegistryCore } from '../../functions/_lib/registry-core.js';
import { createHmac, createHash } from 'node:crypto';
import { LEASE_MS, canonicalReady, canonicalRegistration, canonicalLease, hmacHex, verifyHmac, sha256Hex } from '../../functions/_lib/ha-protocol.js';
import { fixture } from './unit-helpers.mjs';

const select = async f => (await f.internal('/select', {})).json();
test('unit protocol vectors: independent Node HMAC/SHA256 interoperates with WebCrypto and exact LF contracts', async () => {
  const secret = 'unit-only-independent-vector-secret'; const nonce = '0123456789abcdef0123456789abcdef';
  const instance = '11111111-1111-4111-8111-111111111111'; const lease = '22222222-2222-4222-8222-222222222222';
  const ready = { status: 'ok', db: 'ok', schema: 'ok', source_id: 'unit-source-123456', auth_fingerprint: 'a'.repeat(64), build: 'abcdef1234567', account_policy: 'rbac-v1', api_contract: 'unifind-v1', schema_contract: 'unifind-schema-ha-v1' };
  const registration = { environment: 'staging', device_id: 'unit-device', instance_id: instance, nonce, origin: 'https://unit.trycloudflare.com', build: ready.build, database_id: ready.source_id, auth_fingerprint: ready.auth_fingerprint, account_policy: ready.account_policy, api_contract: ready.api_contract, schema_contract: ready.schema_contract };
  const operation = { ...registration, lease_id: lease, generation: 7 };
  const vectors = [
    [canonicalReady(nonce, ready), ['unifind-ready-v1', nonce, 'ok', 'ok', 'ok', 'unit-source-123456', 'a'.repeat(64), 'abcdef1234567', 'rbac-v1', 'unifind-v1', 'unifind-schema-ha-v1']],
    [canonicalRegistration(registration), ['unifind-register-v1', 'staging', 'unit-device', instance, nonce, 'https://unit.trycloudflare.com', 'abcdef1234567', 'unit-source-123456', 'a'.repeat(64), 'rbac-v1', 'unifind-v1', 'unifind-schema-ha-v1']],
    ...['renew', 'revoke'].map(op => [canonicalLease(op, operation), [`unifind-${op}-v1`, 'staging', 'unit-device', instance, nonce, lease, '7', 'https://unit.trycloudflare.com']]),
  ];
  for (const [actual, fields] of vectors) {
    const expectedCanonical = fields.join('\n'); assert.equal(actual, expectedCanonical); assert.equal(actual.endsWith('\n'), false);
    const independentSignature = createHmac('sha256', secret).update(expectedCanonical, 'utf8').digest('hex');
    assert.equal(await hmacHex(secret, actual), independentSignature); assert.equal(await verifyHmac(secret, actual, independentSignature), true);
    assert.equal(await verifyHmac(secret, `${actual}\n`, independentSignature), false);
  }
  assert.equal(await sha256Hex('unit-token-vector'), createHash('sha256').update('unit-token-vector').digest('hex'));
  assert.equal(canonicalReady(nonce, {}).split('\n').slice(2).every(value => value === ''), true);
});
for (const mode of [{ proof: '0'.repeat(64) }, { nonce: 'replayed-other-challenge' }, { data: { ha_protocol: 'wrong' } }]) {
  test(`unit RegistryCore: invalid signed readiness ${JSON.stringify(mode)} cannot register`, async () => {
    const f = await fixture(); f.modes.secondary = mode;
    const r = await f.device('register', await f.registration());
    assert.equal(r.status, 409); assert.equal((await r.json()).error, 'BACKUP_NOT_READY');
    assert.equal(f.core.state.lease, null);
    assert.equal((await select(f)).selected, 'primary');
  });
}
for (const [field, value] of Object.entries({ source_id: 'different-source-123456', auth_fingerprint: 'b'.repeat(64), build: 'badf00d', account_policy: 'wrong', api_contract: 'wrong', schema_contract: 'wrong', schema: 'unavailable', db: 'unavailable' })) {
  test(`unit RegistryCore: valid proof with ${field} mismatch fails closed`, async () => {
    const f = await fixture(); f.modes.primary.data = { [field]: value }; f.modes.secondary.data = { [field]: value };
    assert.equal((await f.device('register', await f.registration())).status, 409);
    assert.equal((await select(f)).selected, 'none');
    const status = await (await f.internal('/status')).json();
    assert.notEqual(status.primary.state, 'Online'); assert.notEqual(status.secondary.state, 'Online');
    assert.notEqual(status.database.state, 'Connected');
  });
}
test('unit RegistryCore: token hash and expiration checked before any secret-bearing fetch', async () => {
  const f = await fixture(); const body = await f.registration();
  assert.equal((await f.device('register', body, `wrong_${'x'.repeat(32)}`)).status, 401);
  f.env.FAILOVER_DEVICE_TOKEN_EXPIRES_AT = new Date(f.clock.value).toISOString();
  assert.equal((await f.device('register', body)).status, 401);
  assert.equal(f.calls.length, 0);
});
test('unit RegistryCore: destination-bound HMAC checked before secret fetch', async () => {
  const f = await fixture(); const body = await f.registration();
  body.origin = 'https://attacker.trycloudflare.com';
  const r = await f.device('register', body);
  assert.equal(r.status, 403); assert.equal((await r.json()).error, 'REGISTRATION_PROOF_INVALID'); assert.equal(f.calls.length, 0);
  body.proof = '0'.repeat(64);
  assert.equal((await f.device('register', body)).status, 403); assert.equal(f.calls.length, 0);
});
for (const origin of ['http://169.254.169.254', 'https://127.0.0.1', 'https://[::1]', 'https://169.254.169.254', 'http://localhost:8080', 'https://user:pass@unit-backup.trycloudflare.com', 'https://unit-backup.trycloudflare.com:444', 'https://unit-backup.trycloudflare.com/path', 'https://unit-backup.trycloudflare.com?q=x', 'https://unit-backup.trycloudflare.com/#x', 'https://nested.evil.trycloudflare.com', 'https://unit-backup.trycloudflare.com.evil.test', 'https://unit-backup.trycloudflare.com.', 'https://unit-backup.trycloudflare.com/']) {
  test(`unit RegistryCore: hostile/noncanonical URL rejected without credentials leaving: ${origin}`, async () => {
    const f = await fixture(); const body = await f.registration({ origin });
    assert.equal((await f.device('register', body)).status, 400); assert.equal(f.calls.length, 0);
  });
}
test('unit RegistryCore: registration metadata mismatch is rejected before fetch', async () => {
  const f = await fixture(); const body = await f.registration({ database_id: 'different-source-123456' });
  assert.equal((await f.device('register', body)).status, 409); assert.equal(f.calls.length, 0);
});
test('unit RegistryCore: nonce is persisted, single-use, expired, operation and instance bound', async () => {
  const f = await fixture(); const body = await f.registration();
  assert.equal((await f.device('register', body)).status, 200);
  assert.equal((await f.device('register', body)).status, 409); assert.equal(f.calls.length, 1);
  // Reconstruct the actual core from clone-on-read storage; replay must remain rejected.
  f.core = new RegistryCore(f.env, { storage: f.storage, now: () => f.clock.value, fetcher: async () => { throw new Error('must not fetch'); }, log() {} });
  assert.equal((await f.device('register', body)).status, 409);
  const expired = await f.registration(); f.clock.advance(60_000);
  assert.equal((await f.device('register', expired)).status, 409);
  const wrongOperation = await f.registration({ nonce: await f.challenge('renew') });
  assert.equal((await f.device('register', wrongOperation)).status, 409);
  const wrongInstance = await f.registration({ instance_id: crypto.randomUUID() });
  assert.equal((await f.device('register', wrongInstance)).status, 409);
});
test('unit RegistryCore: old generation cannot renew or revoke a replacement lease', async () => {
  const f = await fixture(); const old = await f.register(); const current = await f.register();
  assert.equal(current.generation, old.generation + 1);
  for (const operation of ['renew', 'revoke']) {
    const r = await f.device(operation, await f.leaseBody(operation, old));
    assert.equal(r.status, 409); assert.equal((await r.json()).error, 'STALE_LEASE_GENERATION');
    assert.equal(f.core.activeLease(), true);
  }
  const renewBody = await f.leaseBody('renew', current);
  assert.equal((await f.device('renew', renewBody)).status, 200);
  assert.equal((await f.device('renew', renewBody)).status, 409);
});
test('unit RegistryCore: lease TTL is exactly 90 seconds and expiry never routes backup', async () => {
  const f = await fixture(); const lease = await f.register(); f.modes.primary.throw = true;
  assert.equal(Date.parse(lease.expires_at) - f.clock.value, LEASE_MS);
  assert.equal((await select(f)).selected, 'secondary');
  f.clock.advance(LEASE_MS - 1); assert.equal((await select(f)).selected, 'secondary');
  f.clock.advance(1); assert.equal((await select(f)).selected, 'none');
  assert.equal((await f.device('renew', await f.leaseBody('renew', lease))).status, 409);
});
test('unit RegistryCore: token expiration caps lease even when TTL would be longer', async () => {
  const f = await fixture(); f.env.FAILOVER_DEVICE_TOKEN_EXPIRES_AT = new Date(f.clock.value + 15_000).toISOString();
  const lease = await f.register(); assert.equal(Date.parse(lease.expires_at), f.clock.value + 15_000);
  f.modes.primary.throw = true; f.clock.advance(15_000); assert.equal((await select(f)).selected, 'none');
});
test('unit RegistryCore: primary priority; recovery requires both three successes and ten seconds', async () => {
  const f = await fixture(); await f.register(); assert.equal((await select(f)).selected, 'primary');
  f.modes.primary.throw = true; f.clock.advance(2000); assert.equal((await select(f)).selected, 'secondary');
  f.modes.primary.throw = false; f.clock.advance(5000); assert.equal((await select(f)).selected, 'secondary');
  f.clock.advance(2000); assert.equal((await select(f)).selected, 'secondary');
  f.clock.advance(2000); assert.equal((await select(f)).selected, 'secondary');
  assert.equal(f.core.state.primary.successes, 3);
  f.clock.advance(5999); assert.equal((await select(f)).selected, 'secondary');
  f.clock.advance(1); assert.equal((await select(f)).selected, 'primary');
});
test('unit RegistryCore: two successful probes over ten seconds alone do not recover', async () => {
  const f = await fixture(); await f.register(); f.modes.primary.throw = true; await select(f);
  f.modes.primary.throw = false; f.clock.advance(5000); assert.equal((await select(f)).selected, 'secondary');
  f.clock.advance(10_000); assert.equal((await select(f)).selected, 'secondary');
  assert.equal(f.core.state.primary.successes, 2);
  f.clock.advance(2000); assert.equal((await select(f)).selected, 'primary');
});
test('unit RegistryCore: secondary dies while primary recovering: never choose known-dead backup', async () => {
  const f = await fixture(); await f.register(); f.modes.primary.throw = true; await select(f);
  f.modes.primary.throw = false; f.clock.advance(5000); assert.equal((await select(f)).selected, 'secondary');
  f.modes.secondary.throw = true; f.clock.advance(2000);
  assert.equal((await select(f)).selected, 'primary'); assert.equal(f.core.state.secondary.ok, false);
});
test('unit RegistryCore: revoke ACK immediately prevents any new backup selection', async () => {
  const f = await fixture(); const lease = await f.register(); f.modes.primary.throw = true;
  assert.equal((await select(f)).selected, 'secondary');
  const r = await f.device('revoke', await f.leaseBody('revoke', lease));
  assert.equal(r.status, 200); const ack = await r.json(); assert.equal(ack.state, 'DRAINING');
  assert.equal(Date.parse(ack.drain_until) - Date.parse(ack.revoked_at), 65_000);
  assert.equal((await select(f)).selected, 'none');
  assert.equal((await (await f.internal('/select', { exclude: 'primary' })).json()).selected, 'none');
});
test('unit RegistryCore: failed database on both signed origins is not healthy', async () => {
  const f = await fixture(); await f.register(); await select(f);
  f.modes.primary = { status: 503, data: { status: 'unavailable', db: 'unavailable' } };
  f.modes.secondary = { status: 503, data: { status: 'unavailable', db: 'unavailable' } };
  f.clock.advance(2000); assert.equal((await select(f)).selected, 'none');
  const status = await (await f.internal('/status')).json(); assert.equal(status.database.state, 'Error');
  assert.notEqual(status.primary.state, 'Online'); assert.notEqual(status.secondary.state, 'Online');
});
test('unit RegistryCore: persisted state is cloned and persistence failure is fail-closed', async () => {
  const f = await fixture(); await f.register();
  const persisted = await f.storage.get('state'); persisted.lease.origin = 'https://evil.test';
  assert.equal((await f.storage.get('state')).lease.origin, f.backup);
  f.storage.failPut = true; f.clock.advance(2000);
  assert.equal((await f.internal('/select', {})).status, 503);
  f.storage.failPut = false; assert.equal((await f.internal('/select', {})).status, 503);
});
test('unit RegistryCore: replayed previously valid readiness proof is rejected on next probe', async () => {
  const f = await fixture(); const ready = f.ready; let captured;
  f.ready = async (url, init) => { const r = await ready(url, init); if (new URL(url).origin === f.backup) captured = await r.clone().text(); return r; };
  await f.register(); f.modes.primary.throw = true; assert.equal((await select(f)).selected, 'secondary');
  f.ready = async (url, init) => new URL(url).origin === f.backup ? new Response(captured, { headers: { 'Content-Type': 'application/json' } }) : ready(url, init);
  f.clock.advance(2000); assert.equal((await select(f)).selected, 'none');
  assert.equal(f.core.state.secondary.verified, false);
  const secondaryCalls = f.calls.filter(c => new URL(c.url).origin === f.backup);
  assert.notEqual(secondaryCalls[0].init.headers['X-Gateway-Challenge'], secondaryCalls[1].init.headers['X-Gateway-Challenge']);
});
test('unit RegistryCore: invalid renew/revoke URL-bound proof never probes or changes lease', async () => {
  const f = await fixture(); const lease = await f.register();
  for (const operation of ['renew', 'revoke']) {
    const body = await f.leaseBody(operation, lease); body.origin = 'https://attacker.trycloudflare.com';
    const r = await f.device(operation, body); assert.equal(r.status, 403); assert.equal((await r.json()).error, 'LEASE_PROOF_INVALID');
    assert.equal(f.core.activeLease(), true); assert.equal(f.calls.length, 1);
  }
});
test('unit RegistryCore: device/environment scoping cannot be changed with valid enrollment', async () => {
  const f = await fixture();
  for (const overrides of [{ environment: 'production' }, { device_id: 'another-device' }, { instance_id: 'invalid' }]) {
    const r = await f.device('challenge', { ...f.scope(), operation: 'register', ...overrides }); assert.equal(r.status, 403);
  }
  assert.equal(f.calls.length, 0);
});
test('unit RegistryCore: storage read failure cannot return invented healthy selection', async () => {
  const f = await fixture(); f.storage.failGet = true;
  const r = await f.internal('/select', {}); assert.equal(r.status, 503); assert.equal(f.calls.length, 0);
});
test('unit RegistryCore: sanitized operational status/logs contain no secrets or private origins', async () => {
  const f = await fixture(); await f.register(); const status = await (await f.internal('/status')).text();
  const serialized = status + f.logs.join('');
  for (const secret of [f.token, f.env.PRIMARY_ORIGIN_PROXY_SECRET, f.env.SECONDARY_ORIGIN_PROXY_SECRET, f.env.FAILOVER_AUTH_FINGERPRINT, f.env.FAILOVER_DEVICE_TOKEN_HASH, f.backup, f.env.PRIMARY_BACKEND]) assert.equal(serialized.includes(secret), false);
});
