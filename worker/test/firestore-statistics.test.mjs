import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { createFirestore } from '../src/repositories/firestore.ts';
import { firestoreStatistics } from '../src/controllers/firestore-statistics.ts';

const base = '/api/v1/statistics';
const host = '127.0.0.1:8085';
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

test('public metrics aggregate actual visible Firestore documents in one snapshot', { skip: process.env.FIRESTORE_EMULATOR_HOST !== host }, async t => {
  const media = await database(t);
  // Standalone fixture: do not pollute other tests sharing the emulator.
  const db = createFirestore({ projectId: `demo-stats-${crypto.randomUUID().slice(0, 8)}`, emulator: `http://${host}` });
  const create = (collection, id, fields) => ({ update: { name: db.name(collection, id), fields }, currentDocument: { exists: false } });
  const nil = { nullValue: null }, deleted = { timestampValue: '2026-01-01T00:00:00Z' };
  const member = (id, archive) => create('users', id, { deleted_at: archive ? deleted : nil, status: { stringValue: 'BANNED' } });
  const post = (id, status, hidden = false, archive = false) => create('items', id, {
    deleted_at: archive ? deleted : nil, status: { stringValue: status }, is_hidden: { booleanValue: hidden },
  });
  await db.transact(async () => ({ result: null, writes: [member('1', false), member('2', true), post('1', 'RETURNED'),
    post('2', 'CLOSED'), post('3', 'RETURNED', true), post('4', 'RETURNED', false, true)] }));
  const stats = firestoreStatistics(() => 100_000);
  await stats(pulse('a'.repeat(32)), `${base}/heartbeat`, db, media);
  const response = await stats(get, base, db, media);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { members: 1, total_posts: 2, returned_posts: 1, returned_post_rate: 50,
    active_sessions: 1, window_seconds: 90, updated_at: '1970-01-01T00:01:40.000Z' });
});

test('missing presence binding is an error, not zero-filled statistics', async () => {
  const response = await firestoreStatistics()(get, base, undefined);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'statistics_unavailable' });
});
