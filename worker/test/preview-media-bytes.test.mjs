import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { previewMediaBytes, previewMediaChecksum, MAX_PREVIEW_IMAGE_BYTES } from '../src/repositories/preview-media-bytes.ts';

const sql = readFileSync(new URL('../media-migrations/0001_media_blobs.sql', import.meta.url), 'utf8');
const id = n => n.toString(16).padStart(32, '0');
const sample = Uint8Array.of(1, 4, 9, 16).buffer;

async function setup(t) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response() } }',
    d1Databases: { MEDIA_DB: 'preview-media-test' },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('MEDIA_DB');
  await db.batch(unstable_splitSqlQuery(sql).map(stmt => db.prepare(stmt)));
  return { db, bytes: previewMediaBytes(db), used: () => db.prepare('SELECT used_bytes FROM preview_media_usage').first('used_bytes') };
}

test('Preview D1 round-trips the exact bytes and enforces immutable, idempotent digest and deletion', async t => {
  const { db, bytes, used } = await setup(t);
  const checksum = await previewMediaChecksum(sample);
  await assert.rejects(bytes.write(id(1), sample, 'a'.repeat(64)), { code: 'MEDIA_STORAGE_CONFLICT' });
  await Promise.all([bytes.write(id(1), sample, checksum), bytes.write(id(1), sample, checksum)]);
  assert.deepEqual(await bytes.read(id(1)), { checksum, data: sample });
  assert.equal(await used(), 4);
  await assert.rejects(bytes.remove(id(1), 'a'.repeat(64)), { code: 'MEDIA_STORAGE_CONFLICT' });
  await assert.rejects(db.prepare('UPDATE preview_media_blobs SET data = zeroblob(4) WHERE id = ?').bind(id(1)).run(), /PREVIEW_MEDIA_IMMUTABLE/);
  await bytes.remove(id(1), checksum);
  await bytes.remove(id(1), checksum);
  assert.equal(await bytes.read(id(1)), null);
  assert.equal(await used(), 0);
  await assert.rejects(bytes.write(id(1), sample, checksum), { code: 'MEDIA_STORAGE_CONFLICT' });
  await bytes.remove(id(2), checksum);
  await assert.rejects(bytes.write(id(2), sample, checksum), { code: 'MEDIA_STORAGE_CONFLICT' });
  await assert.rejects(db.prepare('DELETE FROM preview_media_blobs WHERE id = ?').bind(id(2)).run(), /PREVIEW_MEDIA_IMMUTABLE/);
});

test('Preview D1 serializes concurrent reservations at exactly 100 MB and releases space', async t => {
  const { db, bytes, used } = await setup(t);
  const image = new ArrayBuffer(MAX_PREVIEW_IMAGE_BYTES);
  const sum = await previewMediaChecksum(image);
  await assert.rejects(bytes.write(id(5), new ArrayBuffer(MAX_PREVIEW_IMAGE_BYTES + 1), sum), { code: 'IMAGE_TOO_LARGE' });
  await bytes.write(id(5), image, sum);
  assert.equal((await bytes.read(id(5))).data.byteLength, MAX_PREVIEW_IMAGE_BYTES);
  assert.equal(await used(), MAX_PREVIEW_IMAGE_BYTES);
  await bytes.remove(id(5), sum);
  // Simulate the retained bytes of other uploads without allocating 100 MB in workerd.
  await db.prepare('UPDATE preview_media_usage SET used_bytes = 99999996 WHERE id = 1').run();
  const checksum = await previewMediaChecksum(sample);
  const results = await Promise.allSettled([bytes.write(id(6), sample, checksum), bytes.write(id(7), sample, checksum)]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(results.find(row => row.status === 'rejected').reason.code, 'MEDIA_QUOTA_EXCEEDED');
  assert.equal(await used(), 100000000);
  const accepted = results[0].status === 'fulfilled' ? id(6) : id(7);
  await bytes.write(accepted, sample, checksum);
  await bytes.remove(accepted, checksum);
  assert.equal(await used(), 99999996);
});

test('Preview D1 rejects a row whose payload checksum does not match its stored checksum', async t => {
  const { db, bytes } = await setup(t);
  await db.prepare('INSERT INTO preview_media_blobs VALUES (?, ?, ?)').bind(id(1), 'b'.repeat(64), sample).run();
  await assert.rejects(bytes.read(id(1)), { code: 'MEDIA_INTEGRITY_ERROR' });
});
