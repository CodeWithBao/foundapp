import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { firestoreStatistics } from '../src/controllers/firestore-statistics.ts';

const base = '/api/v1/statistics';
const pulse = id => new Request(`https://preview.test${base}/heartbeat`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: id }),
});
const get = new Request(`https://preview.test${base}`);

async function database(t) {
  const runtime = new Miniflare(convertV4MiniflareOptions({ modules: true,
    script: 'export default { fetch() { return new Response() } }', d1Databases: { MEDIA_DB: 'presence-fixture' } }));
  t.after(() => runtime.dispose());
  const media = await runtime.getD1Database('MEDIA_DB');
  const sql = readFileSync(new URL('../media-migrations/0003_preview_presence.sql', import.meta.url), 'utf8');
  await media.batch(unstable_splitSqlQuery(sql).map(statement => media.prepare(statement)));
  return media;
}

test('presence heartbeat validates, deduplicates and expires actual D1 rows', async t => {
  const media = await database(t);
  let time = 100_000;
  const stats = firestoreStatistics(() => time);
  const id = 'a'.repeat(32), another = 'b'.repeat(32);
  const call = session => stats(pulse(session), `${base}/heartbeat`, undefined, media);
  assert.equal((await call('wrong')).status, 400);
  const first = await call(id);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await first.json(), { active_sessions: 1, window_seconds: 90 });
  time += 9000;
  assert.equal((await (await call(id)).json()).active_sessions, 1);
  assert.equal(await media.prepare('SELECT seen_at FROM preview_presence').first('seen_at'), 100);
  time += 81_000;
  assert.equal((await (await call(another)).json()).active_sessions, 1);
  assert.deepEqual((await media.prepare('SELECT session_id FROM preview_presence').all()).results, [{ session_id: another }]);
  await media.prepare('UPDATE preview_statistics_rate SET hits = 100').run();
  const limited = await call(another);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '1');
  assert.deepEqual(await limited.json(), { error: 'statistics_busy' });
});

test('public counts fail closed without global normalization evidence and spend no Firestore quota', async t => {
  const media = await database(t);
  // Both normalized and legacy/missing-field datasets are uncertain without a
  // global marker. Even plausible zero or partial aggregates must not escape.
  for (const candidate of [
    { members: 0, total: 0, returned: 0 },
    { members: 1, total: 2, returned: 1 },
    { members: 5001, total: 5001, returned: 0 },
  ]) {
    let firestoreCalls = 0;
    const db = { transact: async fn => { firestoreCalls++; return fn('snapshot'); },
      count: async collection => { firestoreCalls++; return collection === 'users' ? candidate.members : candidate.total; } };
    const stats = firestoreStatistics(() => 100_000);
    const response = await stats(get, base, db, media);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'statistics_unavailable' });
    assert.equal(firestoreCalls, 1, 'only the marker/aggregate transaction is attempted; no collection counts run');
  }
});

test('versioned complete normalization marker exposes only its digest-bound aggregate', async t => {
  const media = await database(t);
  const fields = value => Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
    typeof entry === 'number' ? { integerValue: String(entry) } : typeof entry === 'boolean' ? { booleanValue: entry } : { stringValue: entry }]));
  const docs = {
    'migration_manifests/statistics-v1': { fields: fields({ version: 1, complete: true, contract: 'statistics-normalization-v1', digest: 'manifest-digest' }) },
    'statistics_aggregates/public-v1': { fields: fields({ version: 1, marker_digest: 'manifest-digest', members: 12, total_items: 8, returned_items: 3 }) },
  };
  const db = { transact: async fn => (await fn('snapshot')).result, get: (collection, id) => docs[`${collection}/${id}`] };
  const response = await firestoreStatistics(() => 100_000)(get, base, db, media);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { members: 12, total_items: 8, returned_items: 3 });
});

test('missing presence binding is an error, not zero-filled statistics', async () => {
  const response = await firestoreStatistics()(get, base, undefined);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'statistics_unavailable' });
});
