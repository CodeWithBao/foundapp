import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest as onItemRequest } from './items/[[path]].js';
import { onRequest as onStaffRequest } from './staff/[[path]].js';

const assets = {
  fetch: async request => new Response(`shell:${new URL(request.url).pathname}`, { status: 200 }),
};

const request = path => new Request(`https://unifind-dntu.pages.dev${path}`);

test('item deep links serve the shell only after a public item is found', async () => {
  const notFound = await onItemRequest({
    request: request('/items/19'),
    env: {
      ASSETS: assets,
      UNIFIND_API: { fetch: async () => new Response('missing', { status: 404 }) },
    },
    params: { path: '19' },
  });
  assert.equal(notFound.status, 404);

  const found = await onItemRequest({
    request: request('/items/19'),
    env: {
      ASSETS: assets,
      UNIFIND_API: { fetch: async () => new Response('{}', { status: 200 }) },
    },
    params: { path: '19' },
  });
  assert.equal(found.status, 200);
  assert.equal(await found.text(), 'shell:/items/index.html');
});

test('item and staff route functions reject malformed deep links', async () => {
  const item = await onItemRequest({ request: request('/items/nope'), env: { ASSETS: assets }, params: { path: 'nope' } });
  const staff = await onStaffRequest({ request: request('/staff/claims/not-an-id'), env: { ASSETS: assets }, params: { path: 'claims/not-an-id' } });
  assert.equal(item.status, 404);
  assert.equal(staff.status, 404);
});

test('staff route functions serve supported static and claim-detail paths', async () => {
  const dashboard = await onStaffRequest({ request: request('/staff'), env: { ASSETS: assets }, params: { path: '' } });
  const claim = await onStaffRequest({ request: request('/staff/claims/19'), env: { ASSETS: assets }, params: { path: 'claims/19' } });
  assert.equal(dashboard.status, 200);
  assert.equal(claim.status, 200);
  assert.equal(await claim.text(), 'shell:/staff/index.html');
});
