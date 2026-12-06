import { advanceProjectionManifest, verifyProjectionManifest } from './projection-manifest.mjs';

const fail = message => { throw new Error(message); };

/**
 * Durable runner for a projection. The store must compare-and-set by digest so
 * two workers cannot both advance the same checkpoint.
 */
export function createProjectionExecutor({ store, applyBatch, batchSize = null }) {
  if (!store || typeof store.load !== 'function' || typeof store.save !== 'function' || typeof applyBatch !== 'function') {
    fail('Projection executor requires a durable store and batch function.');
  }
  return {
    async run(initialManifest) {
      let current = verifyProjectionManifest(await store.load(initialManifest));
      if (current.complete) return current;
      const limit = batchSize ?? current.batchSize;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > current.batchSize) fail('Projection batch size is invalid.');
      const result = await applyBatch({
        cursor: current.checkpoint.cursor,
        limit,
        checkpoint: structuredClone(current.checkpoint),
        manifest: structuredClone(current),
      });
      if (!result || !Number.isSafeInteger(result.sourceRows) || !Number.isSafeInteger(result.writtenRows) ||
          result.sourceRows < 1 || result.sourceRows > limit || result.writtenRows < 0) {
        fail('Projection batch result is invalid.');
      }
      const next = advanceProjectionManifest(current, result);
      const saved = await store.save(next, current.digest);
      if (saved !== true) fail('Projection checkpoint changed concurrently; retry from durable state.');
      return next;
    },
  };
}

export function createMemoryProjectionStore() {
  let value = null;
  return {
    async load(initial) {
      if (value === null) value = verifyProjectionManifest(initial);
      return structuredClone(value);
    },
    async save(next, expectedDigest) {
      if (value === null || value.digest !== expectedDigest) return false;
      value = verifyProjectionManifest(next);
      return true;
    },
    snapshot() { return value && structuredClone(value); },
  };
}
