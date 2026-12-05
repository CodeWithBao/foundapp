import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const branch = 'firebase-preview';
const workerName = 'unifind-api-preview';
const productionFirebase = 'unifind-bf9cb';
const slug = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const sha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const api = 'https://api.cloudflare.com/client/v4';
const paths = ['/', '/release.json', '/api/health/live', '/api/health/ready'];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function previewConfig(env, worker) {
  const vars = worker.vars ?? {};
  const projectId = env.VITE_FIREBASE_PROJECT_ID;
  requireThat(env.GITHUB_REPOSITORY === 'CodeWithBao/foundapp' && env.GITHUB_REF === `refs/heads/${branch}` &&
    sha.test(env.SOURCE_SHA ?? '') && env.SOURCE_SHA !== '0'.repeat(40), 'Invalid Preview repository, branch or SHA.');
  requireThat(vars.FIREBASE_PROJECT_ID !== productionFirebase, 'Checked-in Preview Worker targets Firebase production; refusing Preview.');
  requireThat(vars.UNIFIND_PREVIEW_DISABLED === 'false', 'Checked-in Preview Worker kill switch is not explicitly unlocked.');
  requireThat(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId ?? '') && !projectId.startsWith('demo-') &&
    projectId !== productionFirebase && projectId === vars.FIREBASE_PROJECT_ID, 'Client and Worker must use the same separate Firebase project.');
  requireThat(env.VITE_AUTH_MODE === 'firebase' && env.VITE_API_BASE_URL === '/api/v1' &&
    env.VITE_FIREBASE_AUTH_DOMAIN === `${projectId}.firebaseapp.com` && /^1:\d+:web:[a-f0-9]+$/.test(env.VITE_FIREBASE_APP_ID ?? '') &&
    Boolean(env.VITE_FIREBASE_API_KEY), 'Preview requires explicit Firebase web settings and the same-origin API.');
  requireThat(worker.name === workerName && vars.UNIFIND_STORAGE_MODE === 'firestore' &&
    !('FIRESTORE_EMULATOR_HOST' in vars) && worker.workers_dev === false && worker.preview_urls === false &&
    !worker.route && !worker.routes?.length, 'Checked-in config is not an isolated Firestore Preview Worker.');
  const media = worker.d1_databases?.find(binding => binding.binding === 'MEDIA_DB');
  requireThat(media?.database_name === 'unifind-media-preview' && uuid.test(media.database_id) &&
    media.database_id !== '00000000-0000-0000-0000-000000000000', 'Missing dedicated Preview media D1 binding.');
  requireThat(/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? '') && env.PREVIEW_CF_PAGES_PROJECT === 'unifind-dntu' &&
    env.PREVIEW_CF_PRODUCTION_BRANCH === 'main' && /^[A-Za-z0-9_-]{1,48}$/.test(env.PREVIEW_SCHEMA_EPOCH ?? '') &&
    slug.test(env.PREVIEW_ACCESS_TEAM ?? ''), 'Missing or unsafe Cloudflare Preview target settings.');
  const project = env.PREVIEW_CF_PAGES_PROJECT;
  const pagesHost = `${project}.pages.dev`;
  return {
    branch, workerName, project, pagesHost, media, projectId, release: env.SOURCE_SHA, schemaEpoch: env.PREVIEW_SCHEMA_EPOCH,
    productionBranch: env.PREVIEW_CF_PRODUCTION_BRANCH, repository: env.GITHUB_REPOSITORY,
    alias: `https://${branch.replaceAll('/', '-')}.${pagesHost}`,
    accessHost: `${env.PREVIEW_ACCESS_TEAM}.cloudflareaccess.com`,
    accountApi: `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`,
    client: { projectId, appId: env.VITE_FIREBASE_APP_ID, authDomain: env.VITE_FIREBASE_AUTH_DOMAIN, apiKey: env.VITE_FIREBASE_API_KEY },
  };
}

export function verifyPages(project, config) {
  requireThat(project.name === config.project && project.subdomain === config.pagesHost &&
    project.production_branch === config.productionBranch && project.production_branch !== config.branch,
  'Cloudflare Pages project or configured production branch does not match the expected target.');
  if (project.source) {
    const source = project.source.config ?? {};
    requireThat(project.source.type === 'github' && `${source.owner}/${source.repo_name}`.toLowerCase() === config.repository?.toLowerCase() &&
      (source.deployments_enabled === false || source.preview_deployment_setting === 'none'),
    'Cloudflare Git integration must match this repository and not bypass guarded Preview deployment.');
  }
  const { preview, production } = project.deployment_configs ?? {};
  const service = preview?.services?.UNIFIND_API;
  requireThat(preview?.env_vars?.UNIFIND_API_MODE?.type === 'plain_text' && preview.env_vars.UNIFIND_API_MODE.value === 'worker' &&
    service?.service === config.workerName && service.environment === 'production' && !service.entrypoint,
  'Actual Pages Preview must set UNIFIND_API_MODE=worker and bind UNIFIND_API to the standalone Preview Worker.');
  requireThat(production && !Object.values(production.services ?? {}).some(binding => binding.service === config.workerName),
    'Pages production settings are unavailable or production references the Preview Worker.');
}

export function verifyWorker(settings, subdomain, database, config) {
  requireThat(Array.isArray(settings.bindings), 'Published Preview Worker bindings are unavailable.');
  const bindings = new Map();
  for (const binding of settings.bindings) {
    requireThat(binding && typeof binding.name === 'string' && !bindings.has(binding.name), 'Duplicate or invalid Preview Worker binding.');
    bindings.set(binding.name, binding);
  }
  for (const [name, value] of Object.entries({
    FIREBASE_PROJECT_ID: config.projectId, UNIFIND_STORAGE_MODE: 'firestore', UNIFIND_PREVIEW_DISABLED: 'false',
    UNIFIND_RELEASE_ENV: 'preview', UNIFIND_RELEASE_SHA: config.release,
    UNIFIND_SCHEMA_EPOCH: config.schemaEpoch, UNIFIND_BUSINESS_READY: 'true',
  })) {
    const binding = bindings.get(name);
    requireThat(binding?.type === 'plain_text' && binding.text === value, `Published Preview Worker ${name} is not verified.`);
  }
  requireThat(!bindings.has('FIRESTORE_EMULATOR_HOST') &&
    ['FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'].every(name => bindings.get(name)?.type === 'secret_text'),
  'Published Preview Worker must use externally provisioned Firebase secrets, not an emulator.');
  const media = bindings.get('MEDIA_DB');
  const mediaIds = [media?.database_id, media?.id].filter(value => value !== undefined);
  requireThat(media?.type === 'd1' && mediaIds.length > 0 && mediaIds.every(id => id === config.media.database_id) &&
    database.uuid === config.media.database_id && database.name === config.media.database_name,
  'Published Preview Worker MEDIA_DB does not match the dedicated Preview database.');
  requireThat(subdomain.enabled === false && subdomain.previews_enabled === false,
    'Published Preview Worker public workers.dev or Preview URLs are not confirmed disabled.');
}

function appDomains(app) {
  // Include legacy fields conservatively when checking for overlapping apps.
  return [...new Set([app.domain, ...(app.self_hosted_domains ?? []),
    ...(app.destinations ?? []).filter(item => item.type === 'public').map(item => item.uri)].filter(Boolean))];
}

export function verifyAccessApplication(apps, config) {
  const wildcard = `*.${config.pagesHost}`;
  const matching = apps.filter(app => appDomains(app).some(value => {
    const host = value.toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/\.$/, '');
    return host.endsWith(`.${config.pagesHost}`);
  }));
  const app = matching[0];
  const destinations = app?.destinations?.length
    ? app.destinations.map(item => item.type === 'public' ? item.uri : '')
    : [app?.domain, ...(app?.self_hosted_domains ?? [])].filter(Boolean);
  requireThat(matching.length === 1 && app.type === 'self_hosted' && uuid.test(app.id) &&
    destinations.length > 0 && destinations.every(value => value === wildcard || value === `${wildcard}/`),
  'Require one whole-host Access wildcard for all Pages aliases and hashes, without overriding apps.');
  return app.id;
}

export function verifyAccessPolicies(policies) {
  // Unknown and broader selectors fail closed; the probe must use a named token.
  requireThat(policies.length > 0 && policies.some(policy => policy.decision === 'non_identity') && policies.every(policy => {
    if (policy.decision === 'deny') return true;
    return ['non_identity', 'allow'].includes(policy.decision) && Array.isArray(policy.include) && policy.include.length > 0 &&
      policy.include.every(rule => {
        if (Object.keys(rule).length !== 1) return false;
        return policy.decision === 'non_identity'
          ? uuid.test(rule.service_token?.token_id ?? '')
          : /^[^@\s*]+@[^@\s*]+\.[^@\s*]+$/.test(rule.email?.email ?? '');
      });
  }), 'Preview Access must have a named service-token policy and no public, bypass, or unverified principal policies.');
}

export function directDeployment(deployments, config, expectedRelease) {
  const item = deployments.find(candidate => candidate.environment === 'preview' &&
    candidate.deployment_trigger?.metadata?.branch === config.branch &&
    (!expectedRelease || candidate.deployment_trigger.metadata.commit_hash === expectedRelease) &&
    candidate.latest_stage?.status === 'success' && candidate.aliases?.some(alias => alias.replace(/\/$/, '') === config.alias));
  if (!item) return null;
  const url = new URL(item.url);
  const hash = url.hostname.split('.')[0];
  requireThat(/^[0-9a-f]{8}$/.test(hash) && url.href === `https://${hash}.${config.pagesHost}/`,
    'Cloudflare returned an unexpected direct deployment URL.');
  return url.origin;
}

async function fetchSafe(fetcher, url, headers = {}) {
  try {
    return await fetcher(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new Error('Preview verification network request failed.');
  }
}

async function getJson(fetcher, url, headers, failure) {
  const response = await fetchSafe(fetcher, url, headers);
  requireThat(response.ok, failure);
  try {
    return await response.json();
  } catch {
    throw new Error(failure);
  }
}

export async function probeProtection(fetcher, config, origins) {
  for (const origin of origins) {
    for (const path of paths) {
      const response = await fetchSafe(fetcher, `${origin}${path}`);
      const location = response.headers.get('location');
      const denial = location && URL.canParse(location) ? new URL(location) : null;
      requireThat([302, 303, 307].includes(response.status) && denial?.origin === `https://${config.accessHost}` &&
        denial.pathname === `/cdn-cgi/access/login/${new URL(origin).hostname}`,
      `Unauthenticated ${path} did not return the expected Preview Access challenge.`);
    }
  }
}

async function probeRelease(fetcher, config, origins, token, checkClient) {
  for (const origin of origins) {
    for (const [path, status] of [['/api/health/live', 'alive'], ['/api/health/ready', 'ready']]) {
      const body = await getJson(fetcher, `${origin}${path}`, token, `Authenticated Preview ${path} probe failed.`);
      requireThat(body.success === true && body.data?.status === status && body.data.release === config.release,
        `Authenticated Preview ${path} did not confirm the exact Worker SHA.`);
    }
    if (checkClient) {
      const body = await getJson(fetcher, `${origin}/release.json`, token, 'Authenticated Preview web manifest probe failed.');
      requireThat(body.release === config.release, 'Published Preview web manifest does not match the exact source SHA.');
    }
  }
}

export async function guardRemote(config, env, phase, fetcher = fetch) {
  for (const name of ['PREVIEW_CF_READ_TOKEN', 'PREVIEW_ACCESS_CLIENT_ID', 'PREVIEW_ACCESS_CLIENT_SECRET', 'PREVIEW_FIREBASE_READ_TOKEN']) {
    requireThat(Boolean(env[name]), `Missing ${name}; no Preview traffic or publication is permitted.`);
  }
  const cf = async path => {
    const data = await getJson(fetcher, `${api}${config.accountApi}${path}`, { Authorization: `Bearer ${env.PREVIEW_CF_READ_TOKEN}` },
      'Cloudflare Preview configuration read failed.');
    requireThat(data.success === true && data.result != null, 'Cloudflare Preview configuration could not be verified.');
    return data;
  };
  const list = async (path, query = '') => {
    const collected = [];
    for (let page = 1; page <= 100; page++) {
      const data = await cf(`${path}?page=${page}&per_page=25${query}`);
      requireThat(Array.isArray(data.result), 'Unexpected Cloudflare listing response.');
      collected.push(...data.result);
      if (Number.isInteger(data.result_info?.total_pages) ? page >= data.result_info.total_pages : data.result.length < 25) return collected;
    }
    throw new Error('Cloudflare listing could not be completely verified.');
  };
  const projectPath = `/pages/projects/${config.project}`;
  const script = `/workers/scripts/${config.workerName}`;
  verifyPages((await cf(projectPath)).result, config);
  verifyWorker((await cf(`${script}/settings`)).result, (await cf(`${script}/subdomain`)).result,
    (await cf(`/d1/database/${config.media.database_id}`)).result, config);
  const firebase = await getJson(fetcher,
    `https://firebase.googleapis.com/v1beta1/projects/${config.projectId}/webApps/${encodeURIComponent(config.client.appId)}/config`,
    { Authorization: `Bearer ${env.PREVIEW_FIREBASE_READ_TOKEN}` }, 'Could not verify the Firebase Preview web app read-only configuration.');
  requireThat(Object.keys(config.client).every(name => firebase[name] === config.client[name]),
    'Firebase Web App/project/key do not match the proposed Preview client configuration.');
  const access = verifyAccessApplication(await list('/access/apps'), config);
  verifyAccessPolicies(await list(`/access/apps/${access}/policies`));
  const published = phase === 'verify';
  let direct;
  // A previously protected deployment proves the live alias and a concrete hash
  // before upload; wildcard config above is what covers the not-yet-created hash.
  for (let attempt = 0; attempt < (published ? 6 : 1); attempt++) {
    direct = directDeployment(await list(`${projectPath}/deployments`, '&env=preview'), config, published ? config.release : null);
    if (direct) break;
    if (attempt < 5 && published) await delay(5_000);
  }
  requireThat(direct, published ? 'Cannot establish the published exact-SHA Preview URL.' : 'An existing protected Preview deployment is required before any upload.');
  const origins = [config.alias, direct];
  await probeProtection(fetcher, config, origins);
  const token = { 'CF-Access-Client-Id': env.PREVIEW_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': env.PREVIEW_ACCESS_CLIENT_SECRET };
  await probeRelease(fetcher, config, origins, token, published);
  return { alias: config.alias, direct };
}

async function main() {
  const phase = process.argv[2];
  requireThat(['config', 'preflight', 'verify'].includes(phase), 'Usage: preview-guard.mjs config|preflight|verify');
  // Use a canonical JSON subset of JSONC; unknown/malformed config must not deploy.
  const worker = JSON.parse(await readFile(new URL('../../worker/wrangler.preview.jsonc', import.meta.url), 'utf8'));
  const config = previewConfig(process.env, worker);
  if (phase !== 'config') {
    const manifest = JSON.parse(await readFile(new URL('../../dist/release.json', import.meta.url), 'utf8'));
    requireThat(manifest.release === config.release, 'Local Preview web manifest is missing the exact source SHA.');
    const result = await guardRemote(config, process.env, phase);
    if (phase === 'verify') console.log(`Verified Preview alias: ${result.alias}\nVerified Preview deployment: ${result.direct}`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    // Never print cloud response bodies, environment, network errors, or raw parse errors.
    console.error(`Preview refused: ${error.name === 'Error' ? error.message : 'Invalid/unexpected Preview input.'}`);
    process.exitCode = 1;
  });
}
