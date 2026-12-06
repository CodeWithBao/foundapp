import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';

globalThis.crypto ||= webcrypto;
const values = new Map();
globalThis.localStorage = {
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: key => values.delete(key),
};
let actor;
const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
globalThis.pendingTestActor = () => actor;
const source = (await readFile(new URL('../../src/services/pendingOperation.js', import.meta.url), 'utf8'))
  .replace("'./authService'", JSON.stringify(moduleUrl('export default { getCurrentUser: () => globalThis.pendingTestActor() };')))
  .replace("'./apiClient'", JSON.stringify(moduleUrl('export const getAuthSessionKey = () => globalThis.pendingTestActor()?.id ?? null;')))
  .replace("'./firebaseSession'", JSON.stringify(new URL('../../src/services/firebaseSession.js', import.meta.url).href));
let generation = 0;
// Fresh module state simulates a page reload while retaining browser storage.
const load = () => import(`data:text/javascript;base64,${Buffer.from(source + `\n// reload ${generation++}`).toString('base64')}`);
const pendingRecords = () => [...values].filter(([key]) => key.startsWith('unifind:pending-operation:'));
const reset = () => {
  values.clear();
  actor = { id: 1, email: 'private@example.test' };
  localStorage.setItem('unifind_current_user', JSON.stringify({ id: 99, email: 'private@example.test' }));
};

test('committed but lost response retains key across reload; only manual call resubmits', async () => {
  reset();
  const first = await load();
  let calls = 0;
  let committedKey;
  const payload = { reason: 'private claimant details', images: ['private-proof-url'] };
  await assert.rejects(first.withPendingOperation('claim:create', payload, async key => {
    calls++;
    committedKey = key;
    throw Object.assign(new Error('response lost after commit'), { isUncertain: true, status: 503 });
  }));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(calls, 1, 'must never automatically resubmit');
  const records = pendingRecords();
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(records[0][1])).sort(), ['digest', 'key']);
  assert.match(JSON.parse(records[0][1]).digest, /^[a-f0-9]{64}$/);
  for (const pii of ['private claimant details', 'private-proof-url', 'private@example.test']) assert.ok(!JSON.stringify(records).includes(pii));
  const reloaded = await load();
  const result = await reloaded.withPendingOperation('claim:create', payload, async key => {
    calls++;
    assert.equal(key, committedKey);
    return { id: 'same-committed-object' };
  });
  assert.equal(result.id, 'same-committed-object');
  assert.equal(calls, 2);
  assert.equal(pendingRecords().length, 0);
});

test('definitive success and validation clear pending, uncertain errors and conflicts retain it', async () => {
  reset();
  const module = await load();
  for (const status of [400, 401, 403, 404, 413, 415, 422]) {
    await assert.rejects(module.withPendingOperation('ticket:create', { status }, async () => { throw Object.assign(new Error('rejected'), { status }); }));
    assert.equal(pendingRecords().length, 0);
  }
  for (const error of [{ status: 503, isUncertain: true }, { isNetworkError: true, isUncertain: true }, { status: 409 }]) {
    await assert.rejects(module.withPendingOperation('ticket:create', { topic: 'help' }, async () => { throw Object.assign(new Error('unknown or conflicting'), error); }));
    assert.equal(pendingRecords().length, 1);
  }
  await module.withPendingOperation('ticket:create', { topic: 'help' }, async () => ({ id: 1 }));
  assert.equal(pendingRecords().length, 0);
});

test('keys are operation, actor, and payload scoped; explicit existing item/chat keys remain unchanged', async () => {
  reset();
  const module = await load();
  const a = await module.beginPendingOperation('ticket:create', { topic: 'help' });
  const same = await module.beginPendingOperation('ticket:create', { topic: 'help' });
  assert.equal(a.key, same.key);
  const changed = await module.beginPendingOperation('ticket:create', { topic: 'changed' });
  const operation = await module.beginPendingOperation('claim:create', { topic: 'help' });
  localStorage.setItem('unifind_current_user', JSON.stringify({ id: 2 }));
  assert.equal((await module.beginPendingOperation('ticket:create', { topic: 'help' })).key, a.key, 'unverified storage never changes the actor');
  actor = { id: 2 };
  const otherActor = await module.beginPendingOperation('ticket:create', { topic: 'help' });
  assert.equal(new Set([a.key, changed.key, operation.key, otherActor.key]).size, 4);
  const explicit = await module.beginPendingOperation('chat:message:1', { text: 'hello' }, 'existing-client-message-id');
  assert.equal(explicit.key, 'existing-client-message-id');
  await assert.rejects(module.beginPendingOperation('ticket:create', {}, 'unsafe key'));
});

test('payload digest is canonical and image bytes determine upload retry identity', async () => {
  reset();
  const module = await load();
  assert.equal(await module.operationDigest({ b: 2, a: 1 }), await module.operationDigest({ a: 1, b: 2 }));
  assert.notEqual(await module.operationDigest(new Uint8Array([1, 2]).buffer), await module.operationDigest(new Uint8Array([1, 3]).buffer));
});
