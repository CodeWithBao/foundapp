import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectionExecutor, createMemoryProjectionStore } from './projection-executor.mjs';
import { createProjectionManifest, projectionDigest } from './projection-manifest.mjs';

const initial = createProjectionManifest({
  projection: 'accounts-v1',
  contract: projectionDigest({ fields: ['uid'] }),
  source: projectionDigest({ snapshot: 'source-v1' }),
  batchSize: 2,
  totals: { sourceRows: 3, writtenRows: 3 },
});

test('executor persists one digest-protected batch and resumes', async () => {
  const store = createMemoryProjectionStore();
  const seen = [];
  const executor = createProjectionExecutor({
    store,
    applyBatch: async ({ cursor, limit }) => {
      seen.push({ cursor, limit });
      return { cursor: cursor === '' ? 'uid:2' : 'uid:3', sourceRows: cursor === '' ? 2 : 1, writtenRows: cursor === '' ? 2 : 1 };
    },
  });
  const first = await executor.run(initial);
  assert.equal(first.complete, false);
  const done = await executor.run(first);
  assert.equal(done.complete, true);
  assert.deepEqual(seen, [{ cursor: '', limit: 2 }, { cursor: 'uid:2', limit: 2 }]);
});

test('executor refuses concurrent checkpoint changes', async () => {
  const store = {
    async load(value) { return value; },
    async save() { return false; },
  };
  const executor = createProjectionExecutor({ store, applyBatch: async () => ({ cursor: 'uid:1', sourceRows: 1, writtenRows: 1 }) });
  await assert.rejects(executor.run(initial), /concurrently/);
});

test('executor rejects invalid batch output', async () => {
  const store = createMemoryProjectionStore();
  const executor = createProjectionExecutor({ store, applyBatch: async () => ({ cursor: 'uid:1', sourceRows: 0, writtenRows: 0 }) });
  await assert.rejects(executor.run(initial), /batch result is invalid/);
});
