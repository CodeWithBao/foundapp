import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { assertSha, validateAttestation, validateCloudflareProject } from './release.mjs';

const PROJECT = 'unifind-dntu';
const BRANCH = 'main';

function required(value, label) {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`request failed with HTTP ${response.status}`);
  return response.json();
}

function cfHeaders(token) { return { authorization: `Bearer ${required(token, 'Cloudflare token')}`, 'content-type': 'application/json' }; }
function result(body) {
  if (!body?.success || !body.result) throw new Error('Cloudflare API returned an unsuccessful or ambiguous response');
  return body.result;
}

export async function preflight({ accountId, token, fetchProject = request }) {
  const body = await fetchProject(`https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${PROJECT}`, { headers: cfHeaders(token) });
  const project = result(body);
  validateCloudflareProject(project, accountId);
  return project;
}

export async function resolveDeployment({ accountId, token, sourceSha, fetchDeployments = request }) {
  assertSha(sourceSha, 'source SHA');
  const body = await fetchDeployments(`https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${PROJECT}/deployments?per_page=25`, { headers: cfHeaders(token) });
  if (!body?.success || !Array.isArray(body.result)) throw new Error('Cloudflare deployments response is unsuccessful or ambiguous');
  const matches = body.result.filter((deployment) => deployment?.environment === 'production' && deployment?.deployment_trigger?.metadata?.branch === BRANCH && deployment?.deployment_trigger?.metadata?.commit_hash === sourceSha);
  if (matches.length !== 1) throw new Error(`expected exactly one production deployment for source SHA; found ${matches.length}`);
  const deployment = matches[0];
  if (!deployment.id || !deployment.url) throw new Error('Cloudflare deployment identity is incomplete');
  return { deploymentId: deployment.id, deploymentUrl: deployment.url };
}

export function validateApiHealth(health) {
  if (!health || health.status !== 'ok' || health.db !== 'ok' || typeof health.service !== 'string' || health.service.length === 0) {
    throw new Error('production API health response does not satisfy the status contract');
  }
  return health;
}

export async function verifyHealth({ sourceSha, deploymentId, deploymentUrl, productionUrl = 'https://unifind-dntu.pages.dev', fetchJson = request, attempts = 6, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  assertSha(sourceSha, 'source SHA');
  if (!deploymentId || !deploymentUrl) throw new Error('deployment identity is incomplete');
  if (new URL(productionUrl).origin !== 'https://unifind-dntu.pages.dev') throw new Error('production verification target is invalid');
  // Immutable deployment URLs can be Access-protected. The canonical site
  // must independently attest both the frontend and the live Worker SHA.
  let failure;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const options = { headers: { 'cache-control': 'no-cache, no-store', pragma: 'no-cache' }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) };
    try {
      const [productionRelease, apiHealth] = await Promise.all([
        fetchJson(new URL('/release.json', productionUrl).href, options),
        fetchJson(new URL('/api/health', productionUrl).href, options),
      ]);
      if (productionRelease?.schema !== 1 || productionRelease.source_sha !== sourceSha) throw new Error('deployed release provenance does not match the exact source SHA');
      validateApiHealth(apiHealth);
      if (apiHealth.release_sha !== sourceSha || apiHealth.ready !== true || apiHealth.business_ready !== true || apiHealth.storage !== 'hyperdrive') throw new Error('production Worker release or readiness does not match the exact source SHA');
      return { deploymentId, deploymentUrl, productionUrl };
    } catch (error) {
      failure = error;
      if (attempt + 1 < attempts) await sleep(5000);
    }
  }
  throw failure ?? new Error('production verification failed');
}

export async function createAttestation({ sourceSha, deploymentId, deploymentUrl, manifestSha256, repository, runId, actor, triggeringActor, output }) {
  const attestation = validateAttestation({
    schema: 1, repository: required(repository, 'repository'), source_sha: sourceSha,
    deployment_id: deploymentId, deployment_url: deploymentUrl, project: PROJECT, branch: BRANCH,
    manifest_sha256: manifestSha256, status: 'healthy', verified_at: new Date().toISOString(),
    workflow_run_id: required(runId, 'workflow run ID'), actor: required(actor, 'actor'), triggering_actor: required(triggeringActor, 'triggering actor'),
  }, { sourceSha, repository });
  await writeFile(output, `${JSON.stringify(attestation, null, 2)}\n`, { flag: 'wx' });
  return attestation;
}

async function main([command, ...args], env = process.env) {
  if (command === 'preflight') return preflight({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN });
  if (command === 'resolve') return resolveDeployment({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN, sourceSha: args[0] });
  if (command === 'verify') return verifyHealth({ sourceSha: args[0], deploymentId: args[1], deploymentUrl: args[2], productionUrl: env.PRODUCTION_URL });
  if (command === 'attest') {
    return createAttestation({ sourceSha: args[0], deploymentId: args[1], deploymentUrl: args[2], manifestSha256: args[3], repository: env.GITHUB_REPOSITORY, runId: env.GITHUB_RUN_ID, actor: env.GITHUB_ACTOR, triggeringActor: env.GITHUB_TRIGGERING_ACTOR, output: args[4] });
  }
  if (command === 'check-attestation') return validateAttestation(JSON.parse(await readFile(args[0], 'utf8')), { sourceSha: args[1], repository: env.GITHUB_REPOSITORY });
  throw new Error('unknown Cloudflare release command');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((value) => console.log(JSON.stringify(value))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
