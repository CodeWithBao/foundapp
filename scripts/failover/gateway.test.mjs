import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../../functions/_lib/failover.js';
const env = { PRIMARY_BACKEND: 'https://primary.test', SECONDARY_BACKEND: 'https://secondary.test', PRIMARY_ORIGIN_PROXY_SECRET: 'p-secret', SECONDARY_ORIGIN_PROXY_SECRET: 's-secret' };
const ok = () => new Response(JSON.stringify({ status: 'ok', db: 'ok' }));
function request(path = 'v1/categories', method = 'GET', headers = {}) { return { request: new Request(`https://pages.test/api/${path}`, { method, headers, ...(!['GET', 'HEAD'].includes(method) ? { body: '{}' } : {}) }), env, params: { path: path.split('/') } }; }
function setup(fn) { const calls = []; const logs = []; const gateway = createGateway({ fetcher: async (url, init) => { calls.push({ url: String(url), init }); return fn(String(url), init, calls); }, log: s => logs.push(s) }); return { gateway, calls, logs }; }
for (const status of [400, 401, 403, 404, 409, 422, 429, 500]) test(`mock: no failover on application status ${status}`, async () => {
  const { gateway, calls } = setup(url => url.endsWith('/ready') ? ok() : new Response('{}', { status }));
  const r = await gateway(request()); assert.equal(r.status, status); assert.equal(calls.length, 2); assert.equal(r.headers.get('X-Backend'), 'primary');
});
for (const status of [502, 503, 504]) test(`mock: allowlisted read failover ${status}`, async () => {
  const { gateway } = setup(url => url.endsWith('/ready') ? ok() : new Response('{}', { status: url.startsWith(env.PRIMARY_BACKEND) ? status : 200 }));
  const r = await gateway(request()); assert.equal(r.status, 200); assert.equal(r.headers.get('X-Backend'), 'secondary');
});
test('mock: network failure safe read retries; item detail never replays', async () => {
  for (const path of ['v1/categories', 'v1/items/1']) {
    const { gateway, calls } = setup(url => { if (url.endsWith('/ready')) return ok(); if (url.startsWith(env.PRIMARY_BACKEND)) throw new Error('network secret'); return new Response('{}'); });
    const r = await gateway(request(path)); assert.equal(r.status, path.includes('items') ? 504 : 200);
    assert.equal(calls.filter(c => !c.url.endsWith('/ready')).length, path.includes('items') ? 1 : 2);
  }
});
test('mock: mutation timeout never retries even with idempotency key', async () => {
  const { gateway, calls, logs } = setup(url => { if (url.endsWith('/ready')) return ok(); throw new Error('secret body'); });
  const r = await gateway(request('v1/items', 'POST', { 'Idempotency-Key': 'not-durable', Authorization: 'Bearer sensitive' }));
  assert.equal(r.status, 504); assert.equal((await r.json()).error, 'MUTATION_RESULT_UNCERTAIN');
  assert.equal(calls.filter(c => !c.url.endsWith('/ready')).length, 1); assert.ok(!logs.join('').includes('sensitive'));
});
test('mock: mutation preflight secondary before sending once', async () => {
  const { gateway, calls } = setup(url => url.endsWith('/ready') ? (url.startsWith(env.PRIMARY_BACKEND) ? new Response('{}', { status: 503 }) : ok()) : new Response('{}', { status: 201 }));
  const r = await gateway(request('v1/items', 'POST')); assert.equal(r.status, 201); assert.equal(r.headers.get('X-Backend'), 'secondary'); assert.equal(calls.filter(c => !c.url.endsWith('/ready')).length, 1);
});
test('mock: secrets scoped, spoofed headers stripped, redirects blocked', async () => {
  const { gateway, calls } = setup(url => url.endsWith('/ready') ? ok() : new Response(null, { status: 302, headers: { Location: 'https://evil.test' } }));
  const r = await gateway(request('v1/categories', 'GET', { 'X-Origin-Secret': 'spoof', 'CF-Access-Client-Secret': 'spoof', 'X-Forwarded-For': 'spoof' }));
  assert.equal(r.status, 502); assert.equal(calls.length, 2); const init = calls[1].init;
  assert.equal(init.redirect, 'manual'); assert.equal(init.headers.get('X-Origin-Secret'), 'p-secret'); assert.equal(init.headers.get('CF-Access-Client-Secret'), null); assert.equal(init.headers.get('X-Forwarded-For'), null); assert.equal(r.headers.get('Location'), null);
});
test('mock: legacy fallback, invalid fixed origins, both unavailable, HEAD OPTIONS', async () => {
  const { gateway } = setup(url => url.endsWith('/ready') ? new Response('{}', { status: 503 }) : new Response('{}'));
  assert.equal((await gateway({ ...request(), env: { BACKEND_ORIGIN: env.PRIMARY_BACKEND } })).status, 200);
  assert.equal((await gateway({ ...request(), env: { PRIMARY_BACKEND: 'https://user:password@evil.test' } })).status, 500);
  assert.equal((await gateway(request())).status, 503);
  const s = setup(url => url.endsWith('/ready') ? ok() : new Response(null, { status: 204 }));
  assert.equal((await s.gateway(request('v1/categories', 'HEAD'))).status, 204);
  assert.equal((await s.gateway(request('v1/categories', 'OPTIONS'))).status, 204);
});
test('mock: bounded response-body stall aborts', async () => {
  const { gateway } = setup((url, init) => url.endsWith('/ready') ? ok() : new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => controller.error(new Error('aborted'))); } })));
  const keepAlive = setInterval(() => {}, 100);
  try { assert.equal((await gateway(request('v1/items/1'))).status, 504); } finally { clearInterval(keepAlive); }
});
test('mock: readiness collapses concurrent probes and recovery needs two successes', async () => {
  let now = 0, primaryOK = false;
  const calls = [];
  const gateway = createGateway({ now: () => now, log: () => {}, fetcher: async url => { url = String(url); calls.push(url); if (url.endsWith('/ready')) { await new Promise(r => setTimeout(r, 10)); return url.startsWith(env.PRIMARY_BACKEND) && !primaryOK ? new Response('{}', { status: 503 }) : ok(); } return new Response('{}'); } });
  await Promise.all([gateway(request()), gateway(request()), gateway(request())]);
  assert.equal(calls.filter(u => u === `${env.PRIMARY_BACKEND}/api/ready`).length, 1);
  primaryOK = true; now = 1600; assert.equal((await gateway(request())).headers.get('X-Backend'), 'secondary');
  now = 2700; assert.equal((await gateway(request())).headers.get('X-Backend'), 'primary');
});

test('mock: secondary transport failure after primary503 never makes a third attempt', async () => {
  const { gateway, calls } = setup(url => {
    if (url.endsWith('/ready')) return ok();
    if (url.startsWith(env.PRIMARY_BACKEND)) return new Response('{}', { status: 503 });
    throw new Error('secondary unavailable');
  });
  const r = await gateway(request());
  assert.equal(r.status, 504);
  assert.equal(r.headers.get('X-Backend'), 'secondary');
  assert.equal(calls.filter(c => !c.url.endsWith('/ready')).length, 2);
});
test('mock: conditional304 is not a redirect and HEAD stays bodyless', async () => {
  for (const method of ['GET', 'HEAD']) {
    const { gateway, calls } = setup(url => url.endsWith('/ready') ? ok() : new Response(null, { status: 304, headers: { ETag: 'lab' } }));
    const r = await gateway(request('v1/categories', method));
    assert.equal(r.status, 304); assert.equal(await r.text(), ''); assert.equal(r.headers.get('ETag'), 'lab');
    assert.equal(calls.length, 2);
  }
});
test('mock: fallback redirect is blocked consistently after transport failure', async () => {
  const { gateway, calls } = setup(url => {
    if (url.endsWith('/ready')) return ok();
    if (url.startsWith(env.PRIMARY_BACKEND)) throw new Error('offline');
    return new Response(null, { status: 307, headers: { Location: 'https://private.test' } });
  });
  const r = await gateway(request()); assert.equal(r.status, 502); assert.equal(r.headers.get('Location'), null);
  assert.equal((await r.json()).error, 'ORIGIN_REDIRECT_BLOCKED'); assert.equal(calls.length, 4);
});
test('mock: origin Access credentials scoped per target and bearer preserved', async () => {
  const { gateway, calls } = setup(url => url.endsWith('/ready') ? ok() : new Response('{}', { status: url.startsWith(env.PRIMARY_BACKEND) ? 503 : 200 }));
  const r = await gateway({ ...request('v1/categories', 'GET', { Authorization: 'Bearer lab-only', 'CF-Access-Client-Id': 'spoof', Forwarded: 'spoof' }), env: { ...env, PRIMARY_ACCESS_CLIENT_ID: 'p-id', PRIMARY_ACCESS_CLIENT_SECRET: 'p-access', SECONDARY_ACCESS_CLIENT_ID: 's-id', SECONDARY_ACCESS_CLIENT_SECRET: 's-access' } });
  assert.equal(r.status, 200);
  for (const c of calls) {
    const primary = c.url.startsWith(env.PRIMARY_BACKEND);
    assert.equal(c.init.headers.get('CF-Access-Client-Id'), primary ? 'p-id' : 's-id');
    assert.equal(c.init.headers.get('CF-Access-Client-Secret'), primary ? 'p-access' : 's-access');
    assert.equal(c.init.headers.get('X-Origin-Secret'), primary ? 'p-secret' : 's-secret');
    if (!c.url.endsWith('/ready')) { assert.equal(c.init.headers.get('Authorization'), 'Bearer lab-only'); assert.equal(c.init.headers.get('Forwarded'), null); }
  }
});
test('mock: invalid origins and encoded traversal fail closed before fetch', async () => {
  const { gateway, calls } = setup(() => ok());
  for (const value of ['http://example.test', 'https://example.test/path', 'https://example.test?q=x', 'https://example.test/#x']) assert.equal((await gateway({ ...request(), env: { PRIMARY_BACKEND: value } })).status, 500);
  for (const path of ['%2e%2e/health', 'v1%2fcategories', 'v1%5ccategories']) assert.equal((await gateway(request(path))).status, 400);
  assert.equal(calls.length, 0);
});
