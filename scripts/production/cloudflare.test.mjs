import assert from 'node:assert/strict';
import test from 'node:test';
import { validateApiHealth, verifyHealth } from './cloudflare.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const DEPLOYMENT_URL = 'https://12345678.unifind-dntu.pages.dev/';
const PRODUCTION_URL = 'https://unifind-dntu.pages.dev/';

function responseFor(url) {
  if (url === `${DEPLOYMENT_URL}release.json` || url === `${PRODUCTION_URL}release.json`) return { schema: 1, source_sha: SHA };
  if (url === `${PRODUCTION_URL}api/health`) return { status: 'ok', db: 'ok', service: 'UniFind DNTU Backend', release_sha: SHA, ready: true, business_ready: true, storage: 'hyperdrive' };
  throw new Error(`unexpected URL ${url}`);
}

test('post-deploy verification uses canonical release and exact-SHA Worker without preview access', async () => {
  const seen = [];
  const result = await verifyHealth({
    sourceSha: SHA,
    deploymentId: '12345678-1234-1234-1234-123456789abc',
    deploymentUrl: DEPLOYMENT_URL,
    productionUrl: PRODUCTION_URL,
    fetchJson: async (url) => { seen.push(url); return responseFor(url); },
  });
  assert.equal(result.productionUrl, PRODUCTION_URL);
  assert.deepEqual(seen.sort(), [`${PRODUCTION_URL}api/health`, `${PRODUCTION_URL}release.json`].sort());
});

test('post-deploy verification rejects mismatched release provenance', async () => {
  await assert.rejects(verifyHealth({
    sourceSha: SHA,
    deploymentId: '12345678-1234-1234-1234-123456789abc',
    deploymentUrl: DEPLOYMENT_URL,
    productionUrl: PRODUCTION_URL,
    attempts: 1,
    fetchJson: async (url) => url.includes('api/health') ? responseFor(url) : { schema: 1, source_sha: `1${SHA.slice(1)}` },
  }), /provenance/);
});

test('API health requires ok status, a ready database, and named service', () => {
  for (const health of [null, {}, { status: 'down', db: 'ok', service: 'api' }, { status: 'ok', db: 'unavailable', service: 'UniFind DNTU Backend' }, { status: 'ok', service: 'api' }, { status: 'ok', db: 'ok', service: '' }]) {
    assert.throws(() => validateApiHealth(health), /status contract/);
  }
});


test('post-deploy verification retries stale canonical provenance but never accepts a wrong Worker SHA', async () => {
  let releaseReads=0;
  const args={sourceSha:SHA,deploymentId:'12345678-1234-1234-1234-123456789abc',deploymentUrl:DEPLOYMENT_URL,productionUrl:PRODUCTION_URL,sleep:async()=>{}};
  const result=await verifyHealth({...args,attempts:2,fetchJson:async url=>{
    if(url.endsWith('/release.json') && ++releaseReads===1) return {schema:1,source_sha:'0'.repeat(40)};
    return responseFor(url);
  }});
  assert.equal(releaseReads,2);
  assert.equal(result.productionUrl,PRODUCTION_URL);
  await assert.rejects(verifyHealth({...args,attempts:2,fetchJson:async url=>url.endsWith('/api/health')?{...responseFor(url),release_sha:'0'.repeat(40)}:responseFor(url)}),/Worker release/);
  await assert.rejects(verifyHealth({...args,attempts:1,fetchJson:async url=>url.endsWith('/api/health')?{...responseFor(url),ready:false}:responseFor(url)}),/readiness/);
  await assert.rejects(verifyHealth({...args,productionUrl:DEPLOYMENT_URL}),/target/);
});
