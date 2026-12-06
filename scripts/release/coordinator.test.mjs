import assert from 'node:assert/strict';
import test from 'node:test';
import { coordinate, validateManifest } from './coordinator.mjs';

const id = n => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const database = { schemaEpoch: 'epoch1', firebaseProjectId: 'unifind-bf9cb', d1DatabaseId: id(1) };
const manifest = {
  schemaVersion: 1,
  target: { accountId: '1'.repeat(32), pagesProject: 'unifind-dntu', pagesProjectId: id(2), productionBranch: 'main', workerScript: 'unifind-api' },
  currentDatabase: database,
  candidate: { sha: 'a'.repeat(40), workerVersionId: id(3), pagesDeploymentId: id(4), database },
  lkg: { sha: 'b'.repeat(40), workerVersionId: id(5), pagesDeploymentId: id(6), database },
};
const token = 'mock-token';

function mock({ observation = 'ready', failPages = false, driftAfterWorker = false } = {}) {
  let pagesId = manifest.candidate.pagesDeploymentId;
  let versionId = manifest.candidate.workerVersionId;
  let deploymentId = id(7);
  const calls = [];
  const deployment = pair => ({ id: pair.pagesDeploymentId, project_id: manifest.target.pagesProjectId,
    project_name: manifest.target.pagesProject, environment: 'production', is_skipped: false,
    latest_stage: { name: 'deploy', status: 'success' },
    deployment_trigger: { metadata: { branch: 'main', commit_hash: pair.sha, commit_dirty: false } } });
  const version = pair => ({ id: pair.workerVersionId, resources: { bindings: [
    ...Object.entries({ UNIFIND_RELEASE_ENV: 'production', UNIFIND_RELEASE_SHA: pair.sha,
      UNIFIND_PREVIEW_DISABLED: 'false', UNIFIND_STORAGE_MODE: 'firestore', UNIFIND_SCHEMA_EPOCH: database.schemaEpoch,
      FIREBASE_PROJECT_ID: database.firebaseProjectId, ...(pair === manifest.lkg ? { UNIFIND_BUSINESS_READY: 'true' } : {}) })
      .map(([name, text]) => ({ name, text, type: 'plain_text' })),
    { name: 'MEDIA_DB', type: 'd1', database_id: database.d1DatabaseId },
  ] } });
  const json = result => Response.json({ success: true, result });
  const fetch = async (url, options) => {
    const u = new URL(url);
    calls.push({ host: u.hostname, path: u.pathname, method: options.method });
    if (u.hostname !== 'api.cloudflare.com') {
      const pair = pagesId === manifest.lkg.pagesDeploymentId ? manifest.lkg : manifest.candidate;
      const sha = pair.sha;
      const headers = { 'Cache-Control': 'no-store' };
      if (u.pathname === '/release.json') return Response.json({ release: sha }, { headers });
      if (u.pathname.endsWith('/live')) return Response.json({ success: true, data: { status: 'alive', release: sha } }, { headers });
      const kind = pair === manifest.lkg ? 'ready' : observation;
      if (kind === 'malformed') return Response.json({ success: false }, { status: 503, headers });
      if (kind === 'ready') return Response.json({ success: true, data: { status: 'ready', release: sha } }, { headers });
      return Response.json({ success: false, error: kind === 'release_fault' ? 'RELEASE_NOT_READY' : 'DEPENDENCY_UNAVAILABLE',
        data: { status: 'unavailable', release: sha } }, { status: 503, headers });
    }
    const path = u.pathname;
    if (path.endsWith('/pages/projects/unifind-dntu')) return json({ id: manifest.target.pagesProjectId, name: 'unifind-dntu',
      production_branch: 'main', subdomain: 'unifind-dntu.pages.dev', canonical_deployment: { id: pagesId, environment: 'production' },
      deployment_configs: { production: { env_vars: { UNIFIND_API_MODE: { type: 'plain_text', value: 'worker' } },
        services: { UNIFIND_API: { service: 'unifind-api', environment: 'production' } } } } });
    for (const pair of [manifest.candidate, manifest.lkg]) {
      if (path.endsWith(`/pages/projects/unifind-dntu/deployments/${pair.pagesDeploymentId}`)) return json(deployment(pair));
      if (path.endsWith(`/workers/scripts/unifind-api/versions/${pair.workerVersionId}`)) return json(version(pair));
    }
    if (path.endsWith('/workers/scripts/unifind-api/deployments')) {
      if (options.method === 'POST') { versionId = manifest.lkg.workerVersionId; deploymentId = id(8); }
      const active = { id: deploymentId, strategy: 'percentage', versions: [{ version_id: versionId, percentage: 100 }] };
      if (options.method === 'POST') { if (driftAfterWorker) pagesId = id(9); return json(active); }
      return json({ deployments: [active] });
    }
    if (path.endsWith(`/deployments/${manifest.lkg.pagesDeploymentId}/rollback`)) {
      if (failPages) return new Response('', { status: 500 });
      pagesId = manifest.lkg.pagesDeploymentId;
      return json(deployment(manifest.lkg));
    }
    throw new Error('Unexpected mock request');
  };
  return { fetch, sleep: async () => {}, nonce: () => 'mock-nonce', calls };
}

const run = (deps, options = {}) => coordinate({ manifest, action: 'verify', token, ...options }, deps);
const writes = deps => deps.calls.filter(call => call.method !== 'GET');

test('manifest rejects production boundary and compatibility violations', () => {
  assert.doesNotThrow(() => validateManifest(manifest));
  for (const change of [
    m => { m.target.workerScript = 'unifind-api-preview'; },
    m => { m.lkg.database.schemaEpoch = 'other'; },
    m => { m.candidate.pagesDeploymentId = m.lkg.pagesDeploymentId; },
    m => { m.currentDatabase.d1DatabaseId = '0025df75-b884-486d-8bd8-1a976971ee19'; },
  ]) {
    const input = JSON.parse(JSON.stringify(manifest));
    change(input);
    assert.throws(() => validateManifest(input));
  }
});

test('healthy candidate is verified without writes', async () => {
  const deps = mock();
  const result = await run(deps);
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.observations, ['ready', 'ready', 'ready']);
  assert.deepEqual(writes(deps), []);
});

test('dependency outages never trigger automatic rollback', async () => {
  const deps = mock({ observation: 'dependency' });
  const result = await run(deps, { autoRollback: true });
  assert.equal(result.status, 'not_verified');
  assert.deepEqual(writes(deps), []);
});

test('repeated release fault restores Worker then Pages and verifies LKG', async () => {
  const deps = mock({ observation: 'release_fault' });
  const result = await run(deps, { autoRollback: true });
  assert.equal(result.status, 'rolled_back');
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.acknowledged, ['worker', 'pages']);
  assert.deepEqual(writes(deps).map(call => call.path.includes('/workers/') ? 'worker' : 'pages'), ['worker', 'pages']);
  assert.deepEqual(result.postRollback, ['ready', 'ready', 'ready']);
});

test('partial rollback reports failure without retrying either mutation', async () => {
  const deps = mock({ observation: 'release_fault', failPages: true });
  const result = await run(deps, { autoRollback: true });
  assert.equal(result.status, 'rollback_failed');
  assert.deepEqual(result.attempted, ['worker', 'pages']);
  assert.deepEqual(result.acknowledged, ['worker']);
  assert.equal(writes(deps).length, 2);
});

test('unexpected drift after Worker rollback prevents Pages mutation', async () => {
  const deps = mock({ observation: 'release_fault', driftAfterWorker: true });
  const result = await run(deps, { autoRollback: true });
  assert.equal(result.status, 'rollback_failed');
  assert.deepEqual(result.attempted, ['worker']);
  assert.equal(writes(deps).length, 1);
});

test('malformed readiness response fails closed without exposing response details', async () => {
  const deps = mock({ observation: 'malformed' });
  const result = await run(deps, { autoRollback: true });
  assert.equal(result.status, 'not_verified');
  assert.deepEqual(result.observations, ['inconclusive', 'inconclusive', 'inconclusive']);
  assert.deepEqual(writes(deps), []);
});
