import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { createWorker } from '../src/index.ts';
import { createFirestore } from '../src/repositories/firestore.ts';
import { releaseReadiness, validReleaseTarget } from '../src/services/release-health.ts';

const sha = 'ab'.repeat(20);
const release = {
  FIREBASE_PROJECT_ID: 'unifind-preview-ci', UNIFIND_RELEASE_ENV: 'preview', UNIFIND_RELEASE_SHA: sha,
  UNIFIND_STORAGE_MODE: 'firestore', UNIFIND_SCHEMA_EPOCH: 'expand-1',
  UNIFIND_PREVIEW_DISABLED: 'false', UNIFIND_BUSINESS_READY: 'true',
};
const get = path => new Request(`https://firebase-preview.unifind-dntu.pages.dev${path}`);

test('liveness remains readable while locked, without auth, secrets or database I/O', async () => {
  const worker = createWorker(() => assert.fail('unexpected auth'));
  const env = { ...release, UNIFIND_PREVIEW_DISABLED: 'true',
    get MEDIA_DB() { throw new Error('unexpected media access'); },
    get DB() { throw new Error('unexpected legacy access'); },
    get FIREBASE_PRIVATE_KEY() { throw new Error('unexpected secret access'); },
  };
  const live = await worker.fetch(get('/api/health/live'), env);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual((await live.json()).data, { status: 'alive', release: sha });
  for (const path of ['/api/health/ready', '/api/ready', '/api/v1/items']) {
    const response = await worker.fetch(get(path), env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'PREVIEW_NOT_READY');
  }
});

test('released preview cannot serve through a production project, emulator, or implicit legacy mode', async () => {
  const worker = createWorker(() => assert.fail('unexpected auth'));
  for (const override of [{ FIREBASE_PROJECT_ID: 'unifind-bf9cb' }, { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8085' },
    { UNIFIND_STORAGE_MODE: undefined }, { UNIFIND_RELEASE_ENV: 'unknown' }, { UNIFIND_PREVIEW_DISABLED: undefined }]) {
    for (const path of ['/api/v1/items', '/api/health/ready']) {
      const response = await worker.fetch(get(path), { ...release, ...override });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error, 'RELEASE_NOT_READY');
    }
  }
  assert.equal(validReleaseTarget({ ...release, UNIFIND_RELEASE_ENV: 'production', FIREBASE_PROJECT_ID: 'unifind-bf9cb' }), true);
  assert.equal(validReleaseTarget({ ...release, UNIFIND_RELEASE_ENV: 'production' }), false);
});

test('readiness is read-only, distinguishes dependency outage, and bounds repeated probes', async () => {
  let clock = 0, firebaseReads = 0, mediaReads = 0, fault = false;
  const root = 'projects/test/databases/(default)/documents';
  const db = { name: (kind, id) => `${root}/${kind}/${id}`, async get(kind, id) {
    firebaseReads++;
    assert.deepEqual([kind, id], ['system', 'release_compatibility']);
    if (fault) throw new Error('do not reveal upstream diagnostics');
    return { name: this.name(kind, id), fields: { schema_epoch: { stringValue: 'expand-1' }, environment: { stringValue: 'preview' } } };
  } };
  const media = { prepare(sql) {
    assert.match(sql, /^SELECT /);
    mediaReads++;
    return { first: async () => ({ used_bytes: 0, media_schema: 1 }) };
  } };
  const ready = releaseReadiness(() => db, () => clock);
  const env = { ...release, MEDIA_DB: media };
  const first = await ready(env);
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).data, { status: 'ready', release: sha });
  assert.equal((await ready(env)).status, 200);
  assert.deepEqual([firebaseReads, mediaReads], [1, 1]);
  clock = 10001; fault = true;
  const outage = await ready(env);
  assert.equal(outage.status, 503);
  assert.deepEqual(await outage.json(), { success: false, error: 'DEPENDENCY_UNAVAILABLE', data: { status: 'unavailable', release: sha } });
  assert.equal((await ready({ ...env, UNIFIND_BUSINESS_READY: 'false' })).status, 503);
  assert.deepEqual([firebaseReads, mediaReads], [2, 2]);
});

test('readiness probe reads a real Emulator marker and media-only D1 schema',
  { skip: process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8085' }, async t => {
    const db = createFirestore({ projectId: 'demo-health-release', emulator: 'http://127.0.0.1:8085' });
    const mf = new Miniflare(convertV4MiniflareOptions({ modules: true,
      script: 'export default {fetch(){return new Response()}}', d1Databases: { MEDIA_DB: 'health-media' } }));
    t.after(() => mf.dispose());
    const media = await mf.getD1Database('MEDIA_DB');
    const sql = readFileSync(new URL('../media-migrations/0001_media_blobs.sql', import.meta.url), 'utf8');
    await media.batch(unstable_splitSqlQuery(sql).map(query => media.prepare(query)));
    const name = db.name('system', 'release_compatibility');
    await db.transact(async () => ({ result: null, writes: [{ update: { name, fields: {
      schema_epoch: { stringValue: 'expand-1' }, environment: { stringValue: 'preview' },
    } } }] }));
    const check = releaseReadiness(() => db);
    assert.equal((await check({ ...release, MEDIA_DB: media })).status, 200);
    assert.equal((await check({ ...release, UNIFIND_SCHEMA_EPOCH: 'different', MEDIA_DB: media })).status, 503);
    assert.equal(await media.prepare('SELECT count(*) AS n FROM preview_media_blobs').first('n'), 0);
  });
