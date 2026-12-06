import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const fixture = globalThis.itemServiceTestFixture = {};
const modules = {
  '../constants': 'export const STORAGE_KEYS = { ITEMS: "items" };',
  './pendingOperation': `const f = globalThis.itemServiceTestFixture;
    export const operationDigest = bytes => f.digest(bytes);
    export const withPendingOperation = (_name, _payload, send, key) => send(key || 'test-key');`,
  './storageService': 'export default { get: () => globalThis.itemServiceTestFixture.mockItems };',
  './apiClient': `const f = globalThis.itemServiceTestFixture;
    export default { get: (...args) => f.get(...args), post: (...args) => f.post(...args), upload: (...args) => f.upload(...args) };
    export const getAuthSessionKey = () => f.session;
    export const withFallback = async (run, fallback) => f.useMock ? fallback() : run();`,
  '../utils/imageFingerprint': 'export const createImageFingerprint = (...args) => globalThis.itemServiceTestFixture.fingerprint(...args);',
  '../data/locations': 'export const resolveLocationMapKey = () => null;',
};
const source = (await readFile(new URL('../../src/services/itemService.js', import.meta.url), 'utf8'))
  .replace(/from '([^']+)'/g, (_, path) => {
    const url = modules[path] ? moduleUrl(modules[path]) : new URL(`../../src/${path.startsWith('./') ? `services/${path.slice(2)}` : path.slice(3)}.js`, import.meta.url).href;
    return `from ${JSON.stringify(url)}`;
  });
const { default: itemService, normalizeItem } = await import(moduleUrl(source));

test.beforeEach(() => Object.assign(fixture, {
  session: 'session-a', useMock: false, mockItems: [], digest: async () => 'digest',
  get: async () => assert.fail('unexpected GET'), post: async () => assert.fail('unexpected POST'),
  upload: async () => assert.fail('unexpected upload'), fingerprint: async () => '',
}));

test('page reads send filters and preserve totals while legacy list callers still receive arrays', async () => {
  fixture.get = async (url, options) => {
    const parsed = new URL(url, 'https://example.test');
    assert.equal(parsed.pathname, '/items');
    assert.equal(parsed.searchParams.get('type'), 'FOUND');
    assert.equal(parsed.searchParams.get('category'), 'Ví / Bóp');
    assert.equal(parsed.searchParams.get('location_id'), '3');
    assert.equal(parsed.searchParams.get('search'), 'all');
    assert.equal(parsed.searchParams.get('page'), '3');
    assert.equal(parsed.searchParams.get('limit'), '12');
    if (options) {
      assert.equal(options.signal, signal);
      assert.equal(parsed.searchParams.get('sort'), 'views');
      assert.match(parsed.searchParams.get('date_from'), /^\d{4}-\d{2}-\d{2}T/);
    }
    return { items: [{ id: 25, category: { name: 'Ví / Bóp' }, distinct_features: 'Scuff' }], total: 25, page: 3, limit: 12 };
  };
  const signal = new AbortController().signal;
  const filters = { type: 'FOUND', category: 'Ví / Bóp', location_id: 3, search: 'all', page: 3, limit: 12 };
  const result = await itemService.getItemsPage({ ...filters, sort: 'views', timeRange: '7d' }, { signal });
  assert.deepEqual([result.total, result.page, result.limit, result.items[0].feature], [25, 3, 12, 'Scuff']);
  assert.deepEqual(await itemService.getItems(filters), result.items);
  fixture.get = async () => [];
  assert.deepEqual(await itemService.getItems(), []);
  await assert.rejects(itemService.getItemsPage(), /Dữ liệu phân trang/);
});

test('mock page filters and sorts the full data before slicing', async () => {
  fixture.useMock = true;
  fixture.mockItems = [
    { id: 1, type: 'FOUND', views: 3, date: '2026-12-01' },
    { id: 2, type: 'FOUND', views: 5, date: '2026-12-01' },
    { id: 3, type: 'LOST', views: 9, date: '2026-12-01' },
  ];
  const result = await itemService.getItemsPage({ page: 2, limit: 1, sort: 'views', type: 'FOUND' });
  assert.equal(result.total, 2);
  assert.deepEqual(result.items.map(item => item.id), [1]);
});

function selected(id, isCover, order) {
  return { id, isCover, order, status: 'ready', compressed: true, file: new File([id], `${id}.webp`, { type: 'image/webp' }) };
}

test('new post uses the cover bytes before upload and sends the fingerprint without reading the unassociated URL', async () => {
  const calls = [];
  let objectUrl;
  fixture.fingerprint = async url => {
    assert.match(url, /^blob:/);
    objectUrl = url;
    calls.push(`fingerprint:${await (await fetch(url)).text()}`);
    return '10'.repeat(32);
  };
  fixture.upload = async (url, body) => {
    const file = body.get('image');
    const name = await file.text();
    calls.push(`upload:${name}`);
    return { url: `/api/v1/uploads/${name}` };
  };
  const images = await itemService.uploadSelectedImages([selected('other', false, 0), selected('cover', true, 1)]);
  assert.deepEqual(images, ['/api/v1/uploads/cover', '/api/v1/uploads/other']);
  assert.ok(calls.indexOf('fingerprint:cover') < calls.indexOf('upload:cover'));
  await assert.rejects(fetch(objectUrl), 'the temporary file URL must be revoked');
  fixture.post = async (path, body) => {
    assert.equal(path, '/items');
    assert.equal(body.image_fingerprint, '10'.repeat(32));
    assert.deepEqual(body.images, images);
    assert.equal(body.distinct_features, 'Scuff');
    assert.notEqual(body.description.indexOf('chưa xác minh'), -1);
    assert.equal('custody_status' in body, false);
    assert.equal('current_storage_location' in body, false);
    return { id: 1 };
  };
  await itemService.createItem({ categoryId: 1, locationId: 1, images, type: 'FOUND', feature: 'Scuff', holdingStatus: 'handed_over' });
  assert.equal(calls.filter(call => call.startsWith('fingerprint:')).length, 1);
  fixture.session = 'session-b';
  await assert.rejects(itemService.createItem({ categoryId: 1, locationId: 1, images }), { code: 'AUTH_SESSION_CHANGED' });
});

test('account changes during upload preparation or catalog lookup stop the next mutation', async () => {
  fixture.digest = async () => {
    fixture.session = 'session-b';
    return 'digest';
  };
  await assert.rejects(itemService.uploadSelectedImages([selected('cover', true, 0)]), { code: 'AUTH_SESSION_CHANGED' });
  fixture.session = 'session-a';
  fixture.get = async () => {
    fixture.session = 'session-b';
    return [];
  };
  await assert.rejects(itemService.createItem({ category: 'Laptop', location: 'Library' }), { code: 'AUTH_SESSION_CHANGED' });
});

test('normalize only aliases explicit custody and does not treat a self-held item as office inventory', () => {
  const masked = { email: 're***@example.test' };
  const handedOver = normalizeItem({ distinct_features: 'Scuff', custody_status: 'handed_over', current_storage_location: 'Office', user: masked });
  assert.equal(handedOver.feature, 'Scuff');
  assert.equal(handedOver.holdingStatus, 'handed_over');
  assert.equal(handedOver.storageLocation, 'Office');
  assert.deepEqual(handedOver.user, masked);
  assert.equal(normalizeItem({ custody_status: 'self', current_storage_location: 'Not staff custody' }).storageLocation, undefined);
  assert.equal(normalizeItem({ description: 'Người nhặt đang giữ' }).holdingStatus, undefined);
});
