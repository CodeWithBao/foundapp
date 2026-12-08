import assert from 'node:assert/strict';
import test from 'node:test';
import postgresWorker from '../src/postgres-index.ts';

const request = (path, method = 'GET') => new Request(`https://api.example.test${path}`, { method });

test('business routes fail closed while business readiness is false', async () => {
  const response = await postgresWorker.fetch(request('/api/v1/items'), {
    UNIFIND_BUSINESS_READY: 'false',
    HYPERDRIVE: { connectionString: 'postgresql://not-used' },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'BUSINESS_NOT_READY', message: 'Business backend chưa được mở.' });
});

test('liveness does not claim database or business readiness', async () => {
  const response = await postgresWorker.fetch(request('/health/live'), { UNIFIND_BUSINESS_READY: 'false' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', liveness: true, database: false, business_ready: false, ready: false });
});

test('database health remains degraded without Hyperdrive', async () => {
  const response = await postgresWorker.fetch(request('/health/db'), { UNIFIND_BUSINESS_READY: 'true' });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.database, false);
  assert.equal(body.ready, false);
});

test('legacy upload route is still blocked by readiness gate', async () => {
  const response = await postgresWorker.fetch(request('/api/v1/uploads', 'POST'), { UNIFIND_BUSINESS_READY: 'false' });
  assert.equal(response.status, 503);
});


test('PostgreSQL worker handles same-origin CORS preflight with security headers', async () => {
  const res = await postgresWorker.fetch(new Request('https://api.example.test/api/v1/items', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://api.example.test',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization, content-type',
    },
  }), { UNIFIND_BUSINESS_READY: 'true' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://api.example.test');
  assert.match(res.headers.get('cache-control'), /private, no-store/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('PostgreSQL worker rejects disallowed origins', async () => {
  const res = await postgresWorker.fetch(new Request('https://api.example.test/api/v1/items', {
    headers: { origin: 'https://malicious.example' },
  }), { UNIFIND_BUSINESS_READY: 'true' });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'ORIGIN_NOT_ALLOWED');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('database failure outside auth returns bounded JSON and does not leak connection details', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const res = await postgresWorker.fetch(request('/api/v1/items'), { UNIFIND_BUSINESS_READY: 'true' });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, 'BACKEND_UNAVAILABLE');
  assert.ok(body.request_id);
  assert.doesNotMatch(JSON.stringify(body), /connectionString|HYPERDRIVE binding/);
  assert.equal(log.mock.callCount(), 1);
});
