import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceProjectionManifest, createProjectionManifest, projectionDigest, stableJson, verifyProjectionManifest } from './projection-manifest.mjs';

const hash = value => projectionDigest(value);
const initial = () => createProjectionManifest({ projection: 'chat-inbox-v1', contract: hash({ fields: ['user', 'conversation'] }),
  source: hash({ checkpoint: 'trusted-source-v1' }), batchSize: 2, totals: { sourceRows: 3, writtenRows: 6 } });

test('canonical digests do not depend on object key order', () => {
  assert.equal(stableJson({ b: 2, a: { y: true, x: null } }), stableJson({ a: { x: null, y: true }, b: 2 }));
  assert.equal(projectionDigest({ b: 2, a: 1 }), projectionDigest({ a: 1, b: 2 }));
});
test('manifest resumes by immutable digest-protected checkpoints and completes exactly', () => {
  const start = initial();
  assert.equal(start.complete, false);
  const first = advanceProjectionManifest(start, { cursor: 'conversation:2', sourceRows: 2, writtenRows: 4 });
  assert.deepEqual(first.checkpoint, { batches: 1, cursor: 'conversation:2', sourceRows: 2, writtenRows: 4 });
  assert.deepEqual(verifyProjectionManifest(structuredClone(first)), first);
  const done = advanceProjectionManifest(first, { cursor: 'conversation:3', sourceRows: 1, writtenRows: 2 });
  assert.equal(done.complete, true);
  assert.equal(done.checkpoint.cursor, null);
  assert.throws(() => advanceProjectionManifest(done, { cursor: 'again', sourceRows: 1, writtenRows: 1 }), /Invalid projection manifest/);
});
test('tampering, replay, overrun and false completion fail closed', () => {
  const start = initial();
  for (const mutate of [
    value => { value.totals.sourceRows = 4; },
    value => { value.checkpoint.cursor = null; value.complete = true; },
    value => { value.digest = '0'.repeat(64); },
  ]) { const value = structuredClone(start); mutate(value); assert.throws(() => verifyProjectionManifest(value)); }
  const first = advanceProjectionManifest(start, { cursor: 'conversation:2', sourceRows: 2, writtenRows: 4 });
  assert.throws(() => advanceProjectionManifest(first, { cursor: 'conversation:2', sourceRows: 1, writtenRows: 2 }));
  assert.throws(() => advanceProjectionManifest(first, { cursor: 'conversation:3', sourceRows: 2, writtenRows: 2 }));
});
test('empty projection has an explicit completion marker', () => {
  const manifest = createProjectionManifest({ projection: 'empty-v1', contract: hash([]), source: hash([]), batchSize: 10,
    totals: { sourceRows: 0, writtenRows: 0 } });
  assert.equal(manifest.complete, true);
  assert.equal(manifest.checkpoint.cursor, null);
});
