import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const cfOrigin = 'https://api.cloudflare.com/client/v4';
const productionFirebase = 'unifind-bf9cb'; // Same production boundary as Worker release readiness.
const previewD1 = '0025df75-b884-486d-8bd8-1a976971ee19'; // worker/wrangler.preview.jsonc
const shaPattern = /^[0-9a-f]{40}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const nonProduction = /(?:^|[-_/])(?:preview|staging|local|dev|test|sandbox)(?:$|[-_/])/i;
const samples = 3;
const probeIntervalMs = 6_000; // First and last span the Worker's 10s readiness cache.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const uuid = (value) => matches(value, uuidPattern) && value !== '00000000-0000-0000-0000-000000000000';

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function shape(value, keys, label) {
  requireThat(record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    `${label} must contain exactly: ${keys.join(', ')}`);
}

function validateDatabase(value, label) {
  shape(value, ['schemaEpoch', 'firebaseProjectId', 'd1DatabaseId'], label);
  requireThat(matches(value.schemaEpoch, /^[A-Za-z0-9_-]{1,48}$/), `${label}.schemaEpoch is invalid`);
  requireThat(value.firebaseProjectId === productionFirebase, `${label}.firebaseProjectId is not production`);
  requireThat(uuid(value.d1DatabaseId) && value.d1DatabaseId !== previewD1, `${label}.d1DatabaseId is invalid or Preview`);
}

export function validateManifest(manifest) {
  shape(manifest, ['schemaVersion', 'target', 'currentDatabase', 'candidate', 'lkg'], 'manifest');
  requireThat(manifest.schemaVersion === 1, 'Unsupported manifest schemaVersion');
  const { target, candidate, lkg, currentDatabase } = manifest;
  shape(target, ['accountId', 'pagesProject', 'pagesProjectId', 'productionBranch', 'workerScript'], 'target');
  requireThat(matches(target.accountId, /^[0-9a-f]{32}$/) && target.accountId !== '0'.repeat(32), 'Invalid target.accountId');
  requireThat(uuid(target.pagesProjectId), 'Invalid target.pagesProjectId');
  for (const [key, pattern] of [
    ['pagesProject', /^[a-z0-9][a-z0-9-]{0,62}$/],
    ['workerScript', /^[a-z0-9][a-z0-9_-]{0,62}$/],
    ['productionBranch', /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,199}$/],
  ]) requireThat(matches(target[key], pattern) && !nonProduction.test(target[key]), `Invalid or non-production target.${key}`);
  requireThat(target.pagesProject === 'unifind-dntu' && target.workerScript === 'unifind-api' && target.productionBranch === 'main',
    'Target does not match UniFind Production');
  validateDatabase(currentDatabase, 'currentDatabase');
  for (const [label, pair] of [['candidate', candidate], ['lkg', lkg]]) {
    shape(pair, ['sha', 'workerVersionId', 'pagesDeploymentId', 'database'], label);
    requireThat(matches(pair.sha, shaPattern) && pair.sha !== '0'.repeat(40), `Invalid ${label}.sha`);
    requireThat(uuid(pair.workerVersionId) && uuid(pair.pagesDeploymentId), `Invalid ${label} deployment or version UUID`);
    validateDatabase(pair.database, `${label}.database`);
    requireThat(Object.keys(currentDatabase).every((key) => currentDatabase[key] === pair.database[key]),
      `${label} is not compatible with the attested current database`);
  }
  requireThat(['sha', 'workerVersionId', 'pagesDeploymentId'].every((key) => lkg[key] !== candidate[key]),
    'Candidate and LKG must be different complete release pairs');
  return manifest;
}

function validatePagesDeployment(deployment, pair, target, label) {
  const metadata = deployment?.deployment_trigger?.metadata;
  requireThat(deployment?.id === pair.pagesDeploymentId && deployment.project_id === target.pagesProjectId &&
    deployment.project_name === target.pagesProject && deployment.environment === 'production' && deployment.is_skipped === false &&
    deployment.latest_stage?.name === 'deploy' && deployment.latest_stage.status === 'success' &&
    metadata?.branch === target.productionBranch && metadata.commit_hash === pair.sha && metadata.commit_dirty === false,
  `${label} Pages deployment is not the pinned clean, successful production commit`);
}

function validateWorkerVersion(version, pair, label) {
  // The generated API schema leaves bindings untyped. Wrangler's `versions view`
  // consumes resources.bindings as an array of named, typed bindings on this GET.
  requireThat(version?.id === pair.workerVersionId && Array.isArray(version.resources?.bindings),
    `${label} Worker version or version bindings could not be proven`);
  const bindings = new Map();
  for (const binding of version.resources.bindings) {
    requireThat(record(binding) && typeof binding.name === 'string' && typeof binding.type === 'string' && !bindings.has(binding.name),
      `${label} has invalid or duplicate Worker bindings`);
    bindings.set(binding.name, binding);
  }
  const vars = {
    UNIFIND_RELEASE_ENV: 'production', UNIFIND_RELEASE_SHA: pair.sha, UNIFIND_PREVIEW_DISABLED: 'false',
    UNIFIND_STORAGE_MODE: 'firestore', UNIFIND_SCHEMA_EPOCH: pair.database.schemaEpoch,
    FIREBASE_PROJECT_ID: pair.database.firebaseProjectId,
    ...(label === 'LKG' ? { UNIFIND_BUSINESS_READY: 'true' } : {}),
  };
  for (const [name, value] of Object.entries(vars)) {
    const binding = bindings.get(name);
    requireThat(binding?.type === 'plain_text' && binding.text === value, `${label} Worker binding ${name} drifted`);
  }
  requireThat(!bindings.has('FIRESTORE_EMULATOR_HOST'), `${label} Worker points at a Firestore emulator`);
  const d1 = bindings.get('MEDIA_DB');
  const d1Ids = [d1?.database_id, d1?.id].filter((id) => id !== undefined);
  // Wrangler recognizes both the current database_id and deprecated id representations.
  requireThat(d1?.type === 'd1' && d1Ids.length > 0 && d1Ids.every((id) => id === pair.database.d1DatabaseId),
    `${label} Worker MEDIA_DB binding drifted or could not be proven`);
}

function workerDeploymentVersion(deployment) {
  const versions = deployment?.versions;
  requireThat(uuid(deployment?.id) && deployment.strategy === 'percentage' && Array.isArray(versions) &&
    versions.length === 1 && uuid(versions[0]?.version_id) && versions[0].percentage === 100,
  'Worker deployment does not prove one pinned version at 100%');
  return versions[0].version_id;
}

function sameServing(a, b) {
  return a.pagesDeploymentId === b.pagesDeploymentId && a.workerVersionId === b.workerVersionId &&
    a.workerDeploymentId === b.workerDeploymentId;
}

function outcome(status, exitCode, details = {}) {
  return { status, exitCode, ...details };
}

export async function coordinate({ manifest, action, autoRollback = false, token }, deps = {}) {
  const attempted = [];
  const acknowledged = [];
  try {
    validateManifest(manifest);
    requireThat(action === 'verify' || action === 'rollback', 'Expected verify or rollback');
    requireThat(typeof autoRollback === 'boolean' && !(action === 'rollback' && autoRollback), 'Invalid automatic rollback option');
    requireThat(matches(token, /^[A-Za-z0-9_-]+$/), 'Set CLOUDFLARE_API_TOKEN to a Cloudflare API token');
    const { target, candidate, lkg } = manifest;
    const request = deps.fetch ?? globalThis.fetch;
    const pause = deps.sleep ?? sleep;
    const nonce = deps.nonce ?? randomUUID;
    const pages = `/accounts/${target.accountId}/pages/projects/${target.pagesProject}`;
    const worker = `/accounts/${target.accountId}/workers/scripts/${target.workerScript}`;
    const origin = `https://${target.pagesProject}.pages.dev`;

    async function cloudflare(label, path, { method = 'GET', body } = {}) {
      let response, payload;
      const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      try {
        response = await request(`${cfOrigin}${path}`, { method, headers, redirect: 'error',
          signal: AbortSignal.timeout(12_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        payload = await response.json();
      } catch {
        throw new Error(`${label}: Cloudflare response unavailable or invalid`);
      }
      requireThat(response.ok && payload?.success === true && record(payload.result) &&
        (payload.errors === undefined || (Array.isArray(payload.errors) && payload.errors.length === 0)),
      `${label}: Cloudflare request failed (HTTP ${response.status})`);
      return payload.result;
    }

    async function readServing() {
      const [project, deploymentList] = await Promise.all([
        cloudflare('Read Pages project', pages), cloudflare('Read Worker deployments', `${worker}/deployments`),
      ]);
      requireThat(project.id === target.pagesProjectId && project.name === target.pagesProject &&
        project.production_branch === target.productionBranch && project.subdomain === `${target.pagesProject}.pages.dev`,
      'Pages production project identity drifted');
      const config = project.deployment_configs?.production;
      const service = config?.services?.UNIFIND_API;
      const mode = config?.env_vars?.UNIFIND_API_MODE;
      requireThat(mode?.type === 'plain_text' && mode.value === 'worker' && service?.service === target.workerScript &&
        (service.environment === 'production' || service.environment === '') && service.entrypoint == null,
      'Pages production does not route to the pinned default Worker service');
      const canonical = project.canonical_deployment;
      requireThat(canonical?.environment === 'production' && uuid(canonical.id), 'Pages canonical production deployment is unproven');
      // Cloudflare documents the first deployment in the unfiltered list as actively serving traffic.
      const deployment = Array.isArray(deploymentList.deployments) ? deploymentList.deployments[0] : undefined;
      const workerVersionId = workerDeploymentVersion(deployment);
      return { pagesDeploymentId: canonical.id, workerVersionId, workerDeploymentId: deployment.id };
    }

    async function checkReleaseMetadata() {
      await Promise.all([[candidate, 'Candidate'], [lkg, 'LKG']].map(async ([pair, label]) => {
        const [deployment, version] = await Promise.all([
          cloudflare(`Read ${label} Pages deployment`, `${pages}/deployments/${pair.pagesDeploymentId}`),
          cloudflare(`Read ${label} Worker version`, `${worker}/versions/${pair.workerVersionId}`),
        ]);
        validatePagesDeployment(deployment, pair, target, label);
        validateWorkerVersion(version, pair, label);
      }));
    }

    async function waitForServing(previous, expected, label) {
      for (let i = 0; i < samples; i++) {
        if (i > 0) await pause(2_000);
        const actual = await readServing();
        if (sameServing(actual, expected)) return;
        requireThat(sameServing(actual, previous), `${label}: unexpected production drift`);
      }
      throw new Error(`${label}: acknowledged change not confirmed by production reads`);
    }

    async function healthGet(path) {
      try {
        const url = new URL(path, origin);
        url.searchParams.set('release_check', nonce());
        const response = await request(url.href, { method: 'GET', headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000) });
        if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '')) return null;
        const noStore = /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('Cache-Control') ?? '');
        return { status: response.status, noStore, body: await response.json() };
      } catch {
        return null;
      }
    }

    async function observe(pair) {
      const [pagesHealth, live, ready] = await Promise.all([
        healthGet('/release.json'), healthGet('/api/health/live'), healthGet('/api/health/ready'),
      ]);
      const releases = [pagesHealth?.body?.release, live?.body?.data?.release, ready?.body?.data?.release];
      if (releases.some((sha) => matches(sha, shaPattern) && sha !== pair.sha)) return 'drift';
      if (pagesHealth?.status !== 200 || releases[0] !== pair.sha || live?.status !== 200 || !live.noStore ||
          live.body?.success !== true || live.body?.data?.status !== 'alive' || releases[1] !== pair.sha) return 'identity_unproven';
      if (ready?.status === 503 && ready.body?.success === false && ready.body?.error === 'PREVIEW_NOT_READY') return 'preview';
      if (!ready?.noStore || releases[2] !== pair.sha) return 'inconclusive';
      if (ready.status === 200 && ready.body.success === true && ready.body.data.status === 'ready') return 'ready';
      if (ready.status === 503 && ready.body.success === false && ready.body.data.status === 'unavailable') {
        if (ready.body.error === 'RELEASE_NOT_READY') return 'release_fault';
        if (ready.body.error === 'DEPENDENCY_UNAVAILABLE') return 'dependency_unavailable';
      }
      return 'inconclusive';
    }

    async function observeRepeatedly(pair) {
      const observations = [];
      for (let i = 0; i < samples; i++) {
        if (i > 0) await pause(probeIntervalMs);
        observations.push(await observe(pair));
      }
      return observations;
    }

    await checkReleaseMetadata();
    const initial = await readServing();
    requireThat(initial.pagesDeploymentId === candidate.pagesDeploymentId && initial.workerVersionId === candidate.workerVersionId,
      'Active production pair differs from the pinned candidate');
    const observations = await observeRepeatedly(candidate);
    await checkReleaseMetadata();
    requireThat(sameServing(await readServing(), initial), 'Production changed during candidate observations');
    requireThat(!observations.some((observation) => observation === 'drift' || observation === 'preview'),
      'Public production health indicates release drift or Preview');
    if (action === 'verify') {
      if (observations.every((observation) => observation === 'ready')) return outcome('verified', 0, { sha: candidate.sha, observations });
      if (!autoRollback || !observations.every((observation) => observation === 'release_fault')) {
        return outcome('not_verified', 2, { sha: candidate.sha, observations });
      }
    } else {
      requireThat(!observations.includes('identity_unproven'), 'Manual rollback requires repeated live candidate identity');
    }

    // Neither mutation supports a documented compare-and-swap. Run this only while
    // holding an external production release lock; the last read gates but cannot atomically guard the write.
    attempted.push('worker');
    const deployed = await cloudflare('Deploy LKG Worker version', `${worker}/deployments`, {
      method: 'POST', body: { strategy: 'percentage', versions: [{ version_id: lkg.workerVersionId, percentage: 100 }] },
    });
    requireThat(workerDeploymentVersion(deployed) === lkg.workerVersionId && deployed.id !== initial.workerDeploymentId,
      'Worker mutation did not acknowledge a new 100% LKG deployment');
    acknowledged.push('worker');
    const intermediate = { ...initial, workerDeploymentId: deployed.id, workerVersionId: lkg.workerVersionId };
    await waitForServing(initial, intermediate, 'Confirm Worker rollback before changing Pages');

    attempted.push('pages');
    const restored = await cloudflare('Restore LKG Pages deployment', `${pages}/deployments/${lkg.pagesDeploymentId}/rollback`, { method: 'POST' });
    validatePagesDeployment(restored, lkg, target, 'Rollback receipt');
    acknowledged.push('pages');
    const final = { ...intermediate, pagesDeploymentId: lkg.pagesDeploymentId };
    await waitForServing(intermediate, final, 'Confirm Pages rollback');
    const postRollback = await observeRepeatedly(lkg);
    await checkReleaseMetadata();
    requireThat(sameServing(await readServing(), final), 'Production changed during LKG observations');
    requireThat(postRollback.every((observation) => observation === 'ready'), `LKG health not verified (${postRollback.join(', ')})`);
    return outcome('rolled_back', action === 'verify' ? 2 : 0,
      { sha: lkg.sha, observations, postRollback, attempted, acknowledged });
  } catch (error) {
    return outcome(attempted.length ? 'rollback_failed' : 'blocked', 1, {
      reason: error.message, attempted, acknowledged,
      ...(attempted.length ? { next: 'Stop and inspect both production components before any further action. No mutations were retried.' } : {}),
    });
  }
}

const usage = `Usage:
  node scripts/release/coordinator.mjs verify --manifest <file> [--auto-rollback]
  node scripts/release/coordinator.mjs rollback --manifest <file>

Set CLOUDFLARE_API_TOKEN (Pages/Workers read access; write access only for rollback).
Manifest v1 JSON fields: schemaVersion, target, currentDatabase, candidate, lkg.
  target: accountId, pagesProject, pagesProjectId, productionBranch, workerScript
  candidate/lkg: sha, workerVersionId, pagesDeploymentId, database
  currentDatabase/database: schemaEpoch, firebaseProjectId, d1DatabaseId
Pin current production identifiers, attest the live database tuple, and supply a
previously verified LKG pair from a trusted release record. The coordinator
compares both versions' bindings; it does not audit migrations, roll back data,
or independently attest offline database compatibility. Review evidence first.

Verification is read-only by default. Automatic rollback requires three explicit,
same-release RELEASE_NOT_READY samples; dependency, Preview, ambiguous health,
and drift do not trigger it. Manual rollback bypasses fault classification, not
production target, release identity, or compatibility checks. Serialize against
other production changes externally. Cloudflare's two writes are not atomic;
uncertain/partial rollback stops and requires operator inspection, never retries.

Exit codes: 0 verified candidate/manual restore; 2 candidate not verified (even
if auto-restored); 1 invalid input, blocked preflight, drift, or rollback failure.`;

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return 0;
  }
  try {
    const [action, flag, file, autoFlag] = args;
    requireThat(['verify', 'rollback'].includes(action) && flag === '--manifest' && file && !file.startsWith('-') &&
      (args.length === 3 || (action === 'verify' && args.length === 4 && autoFlag === '--auto-rollback')),
    'Invalid arguments. See --help.');
    let manifest;
    try { manifest = JSON.parse(await readFile(file, 'utf8')); }
    catch { throw new Error('Could not read or parse manifest JSON'); }
    const result = await coordinate({ manifest, action, autoRollback: autoFlag === '--auto-rollback', token: process.env.CLOUDFLARE_API_TOKEN });
    console.log(JSON.stringify(result));
    return result.exitCode;
  } catch (error) {
    console.log(JSON.stringify(outcome('blocked', 1, { reason: error.message })));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
