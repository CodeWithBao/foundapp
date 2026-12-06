import test from 'node:test';
import assert from 'node:assert/strict';
import { createManagedGateway } from '../../functions/_lib/managed-gateway.js';
import { createGateway } from '../../functions/_lib/failover.js';
import { fixture, verifiedResponse, gatewayContext, mockBinding, actualCoreBinding, flush } from './unit-helpers.mjs';

async function setup(handler, control) {
  const f = await fixture(); const calls = [], logs = [];
  const binding = mockBinding(control ?? ((path, body) => path === '/report' ? new Response(null, { status: 204 }) : Response.json(body?.exclude === 'primary' ? { selected: 'secondary', origin: f.backup } : { selected: 'primary', origin: f.env.PRIMARY_BACKEND })));
  const env = { ...f.env, FAILOVER_MODE: 'managed', FAILOVER_REGISTRY: binding };
  const options = { now: () => f.clock.value, log: line => logs.push(line), fetcher: async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), init, calls, f); } };
  return { f, env, calls, logs, binding, options, gateway: createManagedGateway(options) };
}
for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) for (const failure of ['network', 502, 503, 504]) {
  test(`unit managed: ${method} ${failure} is uncertain and never replayed despite Idempotency-Key`, async () => {
    const s = await setup(() => { if (failure === 'network') throw new Error('private upstream diagnostics'); return verifiedResponse(failure); });
    const r = await s.gateway(gatewayContext(s.env, 'v1/items/7', method, { 'Idempotency-Key': 'unit-idempotency-key' }));
    assert.equal(r.status, failure === 'network' ? 504 : failure);
    assert.equal((await r.json()).error, 'MUTATION_RESULT_UNCERTAIN'); assert.equal(s.calls.length, 1);
    assert.equal(s.binding.calls.filter(c => c.path === '/select').length, 1);
  });
}
test('unit managed: upload stream is sent only once on ambiguous failure', async () => {
  const s = await setup(async (_url, init) => { assert.equal(await new Response(init.body).text(), '{}'); throw new Error('connection lost after upload'); });
  const r = await s.gateway(gatewayContext(s.env, 'v1/uploads', 'POST', { 'Idempotency-Key': 'unit-upload' }));
  assert.equal(r.status, 504); assert.equal((await r.json()).error, 'MUTATION_RESULT_UNCERTAIN'); assert.equal(s.calls.length, 1);
});
for (const status of [400, 401, 403, 404, 409, 422, 429, 500]) {
  test(`unit managed: genuine marked application ${status} does not fail over`, async () => {
    const s = await setup(() => verifiedResponse(status));
    const r = await s.gateway(gatewayContext(s.env)); assert.equal(r.status, status); await r.text();
    assert.equal(s.calls.length, 1); assert.equal(s.binding.calls.filter(c => c.path === '/report').length, 0);
  });
}
for (const path of ['v1/categories', 'v1/locations', 'v1/statistics']) for (const method of ['GET', 'HEAD']) {
  test(`unit managed: explicit safe allowlist ${method} ${path} may retry once`, async () => {
    const s = await setup((_url, _init, calls) => calls.length === 1 ? verifiedResponse(503) : verifiedResponse());
    const r = await s.gateway(gatewayContext(s.env, path, method)); assert.equal(r.status, 200); assert.equal(r.headers.get('X-Backend'), 'secondary');
    assert.equal(s.calls.length, 2); await r.text();
  });
}
for (const path of ['v1/items/7', 'v1/items', 'v1/claims', 'v1/categories-evil', 'v1/uploads/7']) {
  test(`unit managed: nonallowlisted ${path} GET is never replayed`, async () => {
    const s = await setup(() => { throw new Error('unit network failure'); });
    const r = await s.gateway(gatewayContext(s.env, path)); assert.equal(r.status, 504); await r.text(); assert.equal(s.calls.length, 1);
  });
}
test('unit managed: transport-error safe retry ends at second attempt', async () => {
  const s = await setup((_url, _init, calls) => { if (calls.length === 1) return verifiedResponse(503); throw new Error('backup down'); });
  const r = await s.gateway(gatewayContext(s.env)); assert.equal(r.status, 504); await r.text(); assert.equal(s.calls.length, 2);
});
for (const status of [401, 403]) {
  test(`unit managed: unverified upstream ${status} becomes 503, bearer preserved, no logout response`, async () => {
    const s = await setup(() => new Response('{}', { status }));
    const r = await s.gateway(gatewayContext(s.env, 'v1/items/1', 'GET', { Authorization: 'Bearer opaque-unit-token' }));
    assert.equal(r.status, 503); assert.equal((await r.json()).error, 'ORIGIN_AUTH_UNAVAILABLE');
    assert.equal(s.calls[0].init.headers.get('Authorization'), 'Bearer opaque-unit-token'); assert.equal(s.calls.length, 1);
  });
}
test('unit managed: unverified success cannot masquerade as compatible origin', async () => {
  const s = await setup(() => Response.json({ success: true })); const r = await s.gateway(gatewayContext(s.env));
  assert.equal(r.status, 503); assert.equal((await r.json()).error, 'ORIGIN_CONTRACT_UNAVAILABLE');
});
test('unit managed: secret and spoofed public headers stripped; no token/query/secret in logs', async () => {
  const s = await setup((_url, _init, _calls, f) => verifiedResponse(200, {}, { 'X-Origin-Secret': f.env.PRIMARY_ORIGIN_PROXY_SECRET, 'CF-Access-Client-Id': 'private-client', 'CF-Access-Client-Secret': 'private-access', Location: f.backup }));
  const r = await s.gateway(gatewayContext(s.env, 'v1/items/1?private_query=private-value', 'GET', { Authorization: 'Bearer private-bearer', 'X-Origin-Secret': 'spoof', 'X-UniFind-Client-IP': 'spoof', 'CF-Connecting-IP': 'spoof', Forwarded: 'spoof', 'X-Forwarded-For': 'spoof', 'CF-Access-Client-Secret': 'spoof' }));
  assert.equal(r.status, 200); await r.text(); const h = s.calls[0].init.headers;
  assert.equal(h.get('Authorization'), 'Bearer private-bearer'); assert.equal(h.get('X-Origin-Secret'), s.env.PRIMARY_ORIGIN_PROXY_SECRET);
  for (const name of ['X-UniFind-Client-IP', 'CF-Connecting-IP', 'Forwarded', 'X-Forwarded-For', 'CF-Access-Client-Secret']) assert.equal(h.get(name), null);
  for (const name of ['X-Origin-Secret', 'X-UniFind-Origin-Verified', 'CF-Access-Client-Id', 'CF-Access-Client-Secret', 'Location']) assert.equal(r.headers.get(name), null);
  for (const value of ['private-bearer', 'private-value', 'private-access', s.env.PRIMARY_ORIGIN_PROXY_SECRET, s.env.SECONDARY_ORIGIN_PROXY_SECRET, s.f.backup]) assert.equal(s.logs.join('').includes(value), false);
});
test('unit managed: redirects blocked and never followed with credentials', async () => {
  const s = await setup(() => new Response(null, { status: 307, headers: { Location: 'http://169.254.169.254' } }));
  const r = await s.gateway(gatewayContext(s.env)); assert.equal(r.status, 502); assert.equal((await r.json()).error, 'ORIGIN_REDIRECT_BLOCKED');
  assert.equal(s.calls.length, 1); assert.equal(s.calls[0].init.redirect, 'manual'); assert.equal(r.headers.get('Location'), null);
});
test('unit managed: malicious registry URL never receives credentials (only primary fallback)', async () => {
  for (const origin of ['http://169.254.169.254', 'https://127.0.0.1', 'https://evil.test', 'https://user:pass@unit-backup.trycloudflare.com', 'https://unit-backup.trycloudflare.com/path']) {
    const s = await setup(() => verifiedResponse(), () => Response.json({ selected: 'secondary', origin }));
    const r = await s.gateway(gatewayContext(s.env)); assert.equal(r.status, 200); await r.text();
    assert.deepEqual(s.calls.map(c => new URL(c.url).origin), [s.env.PRIMARY_BACKEND]);
  }
});
test('unit managed: unavailable registry uses primary only, never a remembered backup', async () => {
  let broken = false; let backup;
  const s = await setup(() => verifiedResponse(), () => { if (broken) throw new Error('registry down'); return Response.json({ selected: 'secondary', origin: backup }); }); backup = s.f.backup;
  let r = await s.gateway(gatewayContext(s.env)); assert.equal(r.headers.get('X-Backend'), 'secondary'); await r.text();
  broken = true; r = await s.gateway(gatewayContext(s.env)); assert.equal(r.headers.get('X-Backend'), 'primary'); await r.text();
  assert.equal(s.calls.length, 2);
  const noControl = { ...s.env }; delete noControl.FAILOVER_REGISTRY;
  r = await s.gateway(gatewayContext(noControl)); assert.equal(r.headers.get('X-Backend'), 'primary'); await r.text();
});
test('unit managed: registry failure plus failed primary cannot resurrect backup on safe read', async () => {
  const s = await setup(() => verifiedResponse(503), () => { throw new Error('control unavailable'); });
  const r = await s.gateway(gatewayContext(s.env)); assert.equal(r.status, 503); await r.text(); assert.equal(s.calls.length, 1);
});
test('unit managed: no selected backend yields real 503 and Retry-After without upstream calls', async () => {
  const s = await setup(() => { throw new Error('must not fetch'); }, () => Response.json({ selected: 'none', origin: null }));
  const r = await s.gateway(gatewayContext(s.env)); assert.equal(r.status, 503); assert.equal(r.headers.get('Retry-After'), '5');
  assert.equal((await r.json()).error, 'BACKENDS_UNAVAILABLE'); assert.equal(s.calls.length, 0);
});
test('unit managed: admin status uses Go live-current-actor authorization response, not JWT decoding', async () => {
  const statusDTO = { selected: 'primary', control: { state: 'Online' } };
  const s = await setup((url, init) => { assert.equal(new URL(url).pathname, '/api/v1/admin/failover/authorize'); assert.equal(init.method, 'GET'); assert.equal(init.headers.get('Authorization'), 'Bearer deliberately-not-a-jwt'); return verifiedResponse(200, { data: { authorized: true, permission: 'system.configure', user_id: 42 } }); }, (path) => path === '/status' ? Response.json(statusDTO) : Response.json({ selected: 'primary', origin: 'https://primary.unit.test' }));
  const r = await s.gateway(gatewayContext(s.env, 'v1/admin/server-status', 'GET', { Authorization: 'Bearer deliberately-not-a-jwt' }));
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { success: true, data: statusDTO }); assert.equal(s.calls.length, 1);
});
for (const status of [401, 403]) test(`unit managed: current Go actor denial ${status} cannot read registry status`, async () => {
  const s = await setup(() => verifiedResponse(status, { error: 'current_actor_denied' }));
  const r = await s.gateway(gatewayContext(s.env, 'v1/admin/server-status', 'GET', { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYWRtaW4ifQ.invalid' }));
  assert.equal(r.status, status); await r.text(); assert.equal(s.binding.calls.some(c => c.path === '/status'), false);
});
for (const data of [{ authorized: true, permission: 'system.configure' }, { data: { authorized: false, permission: 'system.configure' } }, { data: { authorized: true, permission: 'wrong' } }]) test(`unit managed: malformed authorization contract fails closed ${JSON.stringify(data)}`, async () => {
  const s = await setup(() => verifiedResponse(200, data)); const r = await s.gateway(gatewayContext(s.env, 'v1/admin/server-status'));
  assert.equal(r.status, 503); assert.equal((await r.json()).error, 'AUTHORIZATION_CONTRACT_INVALID'); assert.equal(s.binding.calls.some(c => c.path === '/status'), false);
});
test('unit managed: admin server status is read-only', async () => {
  const s = await setup(() => { throw new Error('must not call application'); });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) { const r = await s.gateway(gatewayContext(s.env, 'v1/admin/server-status', method)); assert.equal(r.status, 405); await r.text(); }
  assert.equal(s.calls.length, 0); assert.equal(s.binding.calls.some(c => c.path === '/status'), false);
});
test('unit composition (mock upstream, actual Core): revoke ACK blocks backup for all proxy methods', async () => {
  const f = await fixture(); const lease = await f.register(); f.modes.primary.throw = true;
  const calls = []; const gateway = createManagedGateway({ now: () => f.clock.value, log() {}, fetcher: async (url) => { calls.push(String(url)); return verifiedResponse(); } });
  const env = { ...f.env, FAILOVER_REGISTRY: actualCoreBinding(f.core) };
  let r = await gateway(gatewayContext(env)); assert.equal(r.headers.get('X-Backend'), 'secondary'); await r.text();
  assert.equal((await f.device('revoke', await f.leaseBody('revoke', lease))).status, 200);
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) { r = await gateway(gatewayContext(env, 'v1/items/1', method)); assert.equal(r.status, 503); await r.text(); }
  assert.equal(calls.length, 1);
});
test('unit composition (mock upstream, actual Core): primary503 then backup transport error is at most two sends', async () => {
  const f = await fixture(); await f.register();
  const calls = []; const tasks = [];
  const gateway = createManagedGateway({ now: () => f.clock.value, log() {}, fetcher: async (url) => { calls.push(String(url)); if (new URL(url).origin === f.env.PRIMARY_BACKEND) return verifiedResponse(503); throw new Error('unit secondary transport failure'); } });
  const context = gatewayContext({ ...f.env, FAILOVER_REGISTRY: actualCoreBinding(f.core) });
  context.waitUntil = task => tasks.push(task);
  const r = await gateway(context); await r.text();
  await Promise.all(tasks); assert.equal(calls.length, 2); assert.equal(r.status, 504);
});
test('unit managed dispatcher: createGateway routes managed env into actual managed gateway', async () => {
  const s = await setup(() => verifiedResponse()); const gateway = createGateway(s.options);
  const r = await gateway(gatewayContext(s.env)); assert.equal(r.status, 200); await r.text(); assert.equal(s.calls.length, 1);
  assert.equal(s.binding.calls[0].path, '/select');
});
for (const path of ['%2e%2e/ready', 'v1%2fcategories', 'v1%5ccategories', 'v1/../ready', 'v1/\\ready', 'v1/%zz']) test(`unit managed: unsafe path rejected before control or secret fetch ${path}`, async () => {
  const s = await setup(() => verifiedResponse()); const r = await s.gateway(gatewayContext(s.env, path));
  assert.equal(r.status, 400); await r.text(); assert.equal(s.calls.length, 0); assert.equal(s.binding.calls.length, 0);
});
for (const [path, budget] of [['v1/items/1', 3600], ['v1/uploads/1', 55_000]]) {
  test(`unit managed fake timers: streaming body remains under ${budget}ms deadline for ${path}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] }); let aborted = false;
    const s = await setup((_url, init) => new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => { aborted = true; controller.error(new Error('unit body aborted')); }, { once: true }); } }), { headers: { 'X-UniFind-Origin-Verified': '1' } }));
    const response = await s.gateway(gatewayContext(s.env, path)); assert.equal(response.status, 200);
    const body = response.text(); const rejected = assert.rejects(body, /unit body aborted/);
    t.mock.timers.tick(budget - 1); await flush(); assert.equal(aborted, false);
    t.mock.timers.tick(1); await rejected; assert.equal(aborted, true); assert.equal(s.calls.length, 1);
  });
}
test('unit managed fake timers: default header deadline is 3.6 seconds without real waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = await setup((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('unit abort')), { once: true })));
  const pending = s.gateway(gatewayContext(s.env, 'v1/items/1')); await flush(); assert.equal(s.calls.length, 1);
  t.mock.timers.tick(3599); await flush(); assert.equal(s.calls[0].init.signal.aborted, false);
  t.mock.timers.tick(1); const r = await pending; assert.equal(r.status, 504); await r.text(); assert.equal(s.calls.length, 1);
});
