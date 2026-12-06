import { createHash } from 'node:crypto';

export const PROJECTION_MANIFEST_VERSION = 1;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const token = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fail = () => { throw new Error('Invalid projection manifest'); };

export function stableJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  fail();
}
export const projectionDigest = value => createHash('sha256').update(stableJson(value)).digest('hex');

function core(manifest) {
  return { version: manifest.version, projection: manifest.projection, contract: manifest.contract,
    source: manifest.source, batchSize: manifest.batchSize, checkpoint: manifest.checkpoint,
    totals: manifest.totals, complete: manifest.complete };
}
export function verifyProjectionManifest(manifest) {
  if (!object(manifest) || Object.keys(manifest).sort().join(',') !== 'batchSize,checkpoint,complete,contract,digest,projection,source,totals,version') fail();
  if (manifest.version !== PROJECTION_MANIFEST_VERSION || !token(manifest.projection) || !hex(manifest.contract) || !hex(manifest.source) ||
      !integer(manifest.batchSize) || manifest.batchSize < 1 || !object(manifest.checkpoint) || !object(manifest.totals) ||
      typeof manifest.complete !== 'boolean' || manifest.digest !== projectionDigest(core(manifest))) fail();
  const c = manifest.checkpoint, t = manifest.totals;
  if (Object.keys(c).sort().join(',') !== 'batches,cursor,sourceRows,writtenRows' || Object.keys(t).sort().join(',') !== 'sourceRows,writtenRows' ||
      !integer(c.batches) || !integer(c.sourceRows) || !integer(c.writtenRows) || !(c.cursor === null || typeof c.cursor === 'string') ||
      !integer(t.sourceRows) || !integer(t.writtenRows) || c.sourceRows > t.sourceRows || c.writtenRows > t.writtenRows ||
      (manifest.complete && (c.cursor !== null || c.sourceRows !== t.sourceRows || c.writtenRows !== t.writtenRows))) fail();
  return manifest;
}
export function createProjectionManifest({ projection, contract, source, batchSize, totals }) {
  const manifest = { version: PROJECTION_MANIFEST_VERSION, projection, contract, source, batchSize,
    checkpoint: { batches: 0, cursor: totals.sourceRows ? '' : null, sourceRows: 0, writtenRows: 0 }, totals, complete: totals.sourceRows === 0 && totals.writtenRows === 0 };
  manifest.digest = projectionDigest(core(manifest));
  return verifyProjectionManifest(manifest);
}
export function advanceProjectionManifest(previous, { cursor, sourceRows, writtenRows }) {
  verifyProjectionManifest(previous);
  if (previous.complete || !integer(sourceRows) || !integer(writtenRows) || sourceRows < 1 || sourceRows > previous.batchSize ||
      typeof cursor !== 'string' || !cursor || cursor === previous.checkpoint.cursor) fail();
  const nextSource = previous.checkpoint.sourceRows + sourceRows, nextWritten = previous.checkpoint.writtenRows + writtenRows;
  if (nextSource > previous.totals.sourceRows || nextWritten > previous.totals.writtenRows) fail();
  const complete = nextSource === previous.totals.sourceRows && nextWritten === previous.totals.writtenRows;
  const manifest = { ...previous, checkpoint: { batches: previous.checkpoint.batches + 1, cursor: complete ? null : cursor,
    sourceRows: nextSource, writtenRows: nextWritten }, complete };
  manifest.digest = projectionDigest(core(manifest));
  return verifyProjectionManifest(manifest);
}
