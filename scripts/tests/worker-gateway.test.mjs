import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../../functions/api/[[path]].js';

test('Pages passes the original request to the private Worker binding', async () => {
  const request = new Request('https://example.org/api/v1/items?type=LOST', {
    method: 'POST', headers: { 'Idempotency-Key': 'fixture-key' }, body: '{}',
  });
  const result = await onRequest({ request, env: {
    UNIFIND_API_MODE: 'worker', UNIFIND_API: { fetch(input) {
      assert.equal(input, request);
      return Response.json({ success: true }, { status: 201 });
    } },
  } });
  assert.equal(result.status, 201);
});

test('a missing or failing migration binding returns 503 without replay or legacy fallback', async () => {
  let attempts = 0;
  const original = new Request('https://example.org/api/v1/items', { method: 'POST' });
  for (const UNIFIND_API of [undefined, { fetch() { attempts++; throw new Error('timeout'); } }]) {
    const result = await onRequest({ request: original, env: { UNIFIND_API_MODE: 'worker', UNIFIND_API } });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal((await result.json()).error, 'API_UNAVAILABLE');
  }
  assert.equal(attempts, 1);
});

test('Preview aliases and immutable deployment hosts never default to the legacy gateway', async () => {
  for (const host of ['firebase-preview.unifind-dntu.pages.dev', 'a1b2c3d4.unifind-dntu.pages.dev']) {
    const request = new Request(`https://${host}/api/v1/items`, { method: 'POST' });
    for (const mode of [undefined, 'legacy', 'unexpected']) {
      const response = await onRequest({ request, env: { UNIFIND_API_MODE: mode,
        get UNIFIND_API() { throw new Error('must not touch an unselected binding'); },
      } });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error, 'API_UNAVAILABLE');
    }
    const response = await onRequest({ request, env: { UNIFIND_API_MODE: 'worker', UNIFIND_API: {
      fetch: () => Response.json({ success: false, error: 'PREVIEW_NOT_READY' }, { status: 503 }),
    } } });
    assert.equal((await response.json()).error, 'PREVIEW_NOT_READY');
  }
});
