import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  directDeployment, guardRemote, previewConfig, verifyAccessApplication, verifyAccessPolicies, verifyPages, verifyWorker,
} from './preview-guard.mjs';

const release = 'a'.repeat(40);
const mediaId = '11111111-2222-4333-8444-555555555555';
const accessId = '22222222-2222-4333-8444-555555555555';
const tokenId = '33333333-2222-4333-8444-555555555555';
const branch = 'firebase-preview';
const env = {
  GITHUB_REF: `refs/heads/${branch}`, GITHUB_REPOSITORY: 'CodeWithBao/foundapp', SOURCE_SHA: release,
  VITE_AUTH_MODE: 'firebase', VITE_API_BASE_URL: '/api/v1', VITE_FIREBASE_PROJECT_ID: 'unifind-test-preview',
  VITE_FIREBASE_AUTH_DOMAIN: 'unifind-test-preview.firebaseapp.com', VITE_FIREBASE_APP_ID: '1:321:web:abc',
  VITE_FIREBASE_API_KEY: 'fake-web-key', CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32), PREVIEW_CF_PAGES_PROJECT: 'unifind-dntu',
  PREVIEW_CF_PRODUCTION_BRANCH: 'main', PREVIEW_ACCESS_TEAM: 'test-team', PREVIEW_SCHEMA_EPOCH: '1',
  PREVIEW_CF_READ_TOKEN: 'fake-read-token', PREVIEW_FIREBASE_READ_TOKEN: 'fake-firebase-token',
  PREVIEW_ACCESS_CLIENT_ID: 'fake-access-id', PREVIEW_ACCESS_CLIENT_SECRET: 'fake-access-secret',
};
const worker = {
  name: 'unifind-api-preview', workers_dev: false, preview_urls: false,
  vars: { FIREBASE_PROJECT_ID: env.VITE_FIREBASE_PROJECT_ID, UNIFIND_STORAGE_MODE: 'firestore', UNIFIND_PREVIEW_DISABLED: 'false' },
  d1_databases: [{ binding: 'MEDIA_DB', database_name: 'unifind-media-preview', database_id: mediaId }],
};
const config = previewConfig(env, worker);
const direct = `https://1234abcd.${config.pagesHost}`;
const service = { service: worker.name, environment: 'production' };
const pages = {
  name: config.project, production_branch: 'main', subdomain: config.pagesHost,
  deployment_configs: {
    preview: { env_vars: { UNIFIND_API_MODE: { type: 'plain_text', value: 'worker' } }, services: { UNIFIND_API: service } },
    production: { services: {} },
  },
};
const app = { id: accessId, type: 'self_hosted', destinations: [{ type: 'public', uri: `*.${config.pagesHost}` }] };
const policies = [
  { decision: 'non_identity', include: [{ service_token: { token_id: tokenId } }] },
  { decision: 'allow', include: [{ email: { email: 'reviewer@example.net' } }] },
];
const deployment = {
  environment: 'preview', aliases: [config.alias], url: direct, latest_stage: { status: 'success' },
  deployment_trigger: { metadata: { branch, commit_hash: release } },
};
const settings = {
  bindings: [
    ...Object.entries({ ...worker.vars, UNIFIND_RELEASE_ENV: 'preview', UNIFIND_RELEASE_SHA: release,
      UNIFIND_SCHEMA_EPOCH: '1', UNIFIND_BUSINESS_READY: 'true' }).map(([name, text]) => ({ name, text, type: 'plain_text' })),
    { name: 'FIREBASE_CLIENT_EMAIL', type: 'secret_text' }, { name: 'FIREBASE_PRIVATE_KEY', type: 'secret_text' },
    { name: 'MEDIA_DB', type: 'd1', database_id: mediaId },
  ],
};
const subdomain = { enabled: false, previews_enabled: false };
const database = { uuid: mediaId, name: 'unifind-media-preview' };

function fakeCloud(overrides = {}) {
  const calls = [];
  const fetcher = async (url, options) => {
    const request = new URL(url);
    const headers = new Headers(options.headers);
    calls.push({ request, headers, redirect: options.redirect });
    const read = (value) => Response.json({ success: true, result: value });
    const path = request.pathname;
    if (request.hostname === 'api.cloudflare.com') {
      if (!path.startsWith(`/client/v4${config.accountApi}/`) || headers.get('Authorization') !== `Bearer ${env.PREVIEW_CF_READ_TOKEN}`) {
        return new Response(null, { status: 403 });
      }
      if (path.endsWith(`/pages/projects/${config.project}`)) return read(overrides.pages ?? pages);
      if (path.endsWith(`/workers/scripts/${worker.name}/settings`)) return read(settings);
      if (path.endsWith(`/workers/scripts/${worker.name}/subdomain`)) return read(subdomain);
      if (path.endsWith(`/d1/database/${mediaId}`)) return read(database);
      if (path.endsWith('/access/apps')) return read(overrides.apps ?? [app]);
      if (path.endsWith(`/access/apps/${accessId}/policies`)) return read(overrides.policies ?? policies);
      if (path.endsWith('/deployments')) return read(overrides.deployments ?? [deployment]);
    } else if (request.hostname === 'firebase.googleapis.com') {
      if (headers.get('Authorization') !== `Bearer ${env.PREVIEW_FIREBASE_READ_TOKEN}` ||
        path !== `/v1beta1/projects/${config.projectId}/webApps/${encodeURIComponent(config.client.appId)}/config`) {
        return new Response(null, { status: 403 });
      }
      return Response.json(overrides.firebase ?? config.client);
    } else if ([config.alias, direct].includes(request.origin)) {
      if (!headers.has('CF-Access-Client-Id')) {
        if (`${request.origin}${path}` === overrides.public) return new Response('Public content');
        return new Response(null, {
          status: 302,
          headers: { location: `https://${config.accessHost}/cdn-cgi/access/login/${request.hostname}?kid=test` },
        });
      }
      if (headers.get('CF-Access-Client-Id') !== env.PREVIEW_ACCESS_CLIENT_ID ||
        headers.get('CF-Access-Client-Secret') !== env.PREVIEW_ACCESS_CLIENT_SECRET) return new Response(null, { status: 403 });
      if (path === '/release.json') return Response.json({ release: overrides.webSha ?? release });
      return Response.json({ success: true, data: {
        release: overrides.workerSha ?? release, status: path.endsWith('/live') ? 'alive' : 'ready',
      } });
    }
    return new Response(null, { status: 404 });
  };
  return { fetcher, calls };
}

test('local Preview refuses production Firebase, the kill switch, project mismatch, and an unexpected source', async () => {
  const checkedIn = JSON.parse(await readFile(new URL('../../worker/wrangler.preview.jsonc', import.meta.url), 'utf8'));
  if (checkedIn.vars.FIREBASE_PROJECT_ID === 'unifind-bf9cb') assert.throws(() => previewConfig(env, checkedIn), /Firebase production/);
  assert.throws(() => previewConfig(env, { ...worker, vars: { ...worker.vars, FIREBASE_PROJECT_ID: 'unifind-bf9cb' } }), /Firebase production/);
  assert.throws(() => previewConfig(env, { ...worker, vars: { ...worker.vars, UNIFIND_PREVIEW_DISABLED: 'true' } }), /kill switch/);
  assert.throws(() => previewConfig({ ...env, VITE_FIREBASE_PROJECT_ID: 'unifind-other-project' }, worker), /same separate Firebase/);
  assert.throws(() => previewConfig({ ...env, GITHUB_REF: 'refs/heads/main' }, worker), /repository, branch or SHA/);
  assert.throws(() => previewConfig({ ...env, GITHUB_REPOSITORY: 'test/foundapp' }, worker), /repository, branch or SHA/);
});

test('Pages guard checks remote production branch, active Preview binding, and auto-deploy bypasses', () => {
  assert.doesNotThrow(() => verifyPages(pages, config));
  assert.throws(() => verifyPages({ ...pages, production_branch: branch }, config), /production branch/);
  const wrong = structuredClone(pages);
  wrong.deployment_configs.preview.services.UNIFIND_API = { service: 'production-api', environment: 'production' };
  assert.throws(() => verifyPages(wrong, config), /Actual Pages Preview/);
  wrong.deployment_configs.preview.services.UNIFIND_API = service;
  wrong.deployment_configs.production.services.UNIFIND_API = service;
  assert.throws(() => verifyPages(wrong, config), /production references/);
  assert.throws(() => verifyPages({ ...pages, source: { type: 'github', config: { owner: 'test', repo_name: 'test' } } }, config), /Git integration/);
});

test('published Worker must use exact release, private URLs, and named Preview secrets and media', () => {
  assert.doesNotThrow(() => verifyWorker(settings, subdomain, database, config));
  assert.throws(() => verifyWorker(settings, { ...subdomain, previews_enabled: true }, database, config), /public workers.dev/);
  assert.throws(() => verifyWorker(settings, subdomain, { ...database, name: 'prod' }, config), /dedicated Preview database/);
  const locked = structuredClone(settings);
  locked.bindings.find(binding => binding.name === 'UNIFIND_PREVIEW_DISABLED').text = 'true';
  assert.throws(() => verifyWorker(locked, subdomain, database, config), /UNIFIND_PREVIEW_DISABLED/);
  assert.throws(() => verifyWorker({ bindings: [...settings.bindings, settings.bindings[0]] }, subdomain, database, config), /Duplicate/);
  const conflicting = structuredClone(settings);
  conflicting.bindings.find(binding => binding.name === 'MEDIA_DB').id = '66666666-2222-4333-8444-555555555555';
  assert.throws(() => verifyWorker(conflicting, subdomain, database, config), /dedicated Preview database/);
  assert.throws(() => verifyWorker({ bindings: settings.bindings.filter(({ name }) => name !== 'FIREBASE_PRIVATE_KEY') }, subdomain, database, config), /provisioned Firebase secrets/);
});

test('Access requires a whole-host wildcard without overrides or broadly authorized principals', () => {
  assert.equal(verifyAccessApplication([app], config), accessId);
  assert.throws(() => verifyAccessApplication([{ ...app, destinations: [{ type: 'public', uri: `${new URL(config.alias).hostname}/*` }] }], config), /wildcard/);
  assert.throws(() => verifyAccessApplication([app, { ...app, domain: `${new URL(direct).hostname}/api`, destinations: [] }], config), /overriding apps/);
  assert.throws(() => verifyAccessPolicies([{ decision: 'bypass' }, ...policies]), /bypass/);
  assert.throws(() => verifyAccessPolicies([...policies, { decision: 'allow', include: [{ everyone: {} }] }]), /unverified principal/);
  assert.throws(() => verifyAccessPolicies([...policies, { decision: 'non_identity', include: [{ any_valid_service_token: {} }] }]), /named service-token/);
});

test('deployment response must match the Preview alias, actual branch, and exact SHA', () => {
  assert.equal(directDeployment([deployment], config, release), direct);
  assert.equal(directDeployment([deployment], config, 'c'.repeat(40)), null);
  assert.equal(directDeployment([{ ...deployment, environment: 'production' }], config, release), null);
  assert.throws(() => directDeployment([{ ...deployment, url: `${direct}.evil.test` }], config, release), /unexpected direct/);
});

test('preflight and postflight verify protection before sending credentials to the alias or hash', async () => {
  for (const phase of ['preflight', 'verify']) {
    const { fetcher, calls } = fakeCloud();
    assert.deepEqual(await guardRemote(config, env, phase, fetcher), { alias: config.alias, direct });
    assert.ok(calls.every(call => call.redirect === 'manual'));
    const originProbes = calls.filter(call => [config.alias, direct].includes(call.request.origin));
    assert.equal(originProbes.slice(0, 8).filter(call => !call.headers.has('CF-Access-Client-Id')).length, 8);
    assert.equal(originProbes.slice(8).length, phase === 'preflight' ? 4 : 6);
    assert.ok(originProbes.every(call => !call.headers.has('Authorization')));
  }
});

test('preflight refuses missing credentials, a public hash, a swapped Firebase key, and missing existing deployment', async () => {
  const missing = fakeCloud();
  await assert.rejects(guardRemote(config, { ...env, PREVIEW_ACCESS_CLIENT_SECRET: '' }, 'preflight', missing.fetcher), /Missing PREVIEW_ACCESS_CLIENT_SECRET/);
  assert.equal(missing.calls.length, 0);
  const exposed = fakeCloud({ public: `${direct}/api/health/ready` });
  await assert.rejects(guardRemote(config, env, 'preflight', exposed.fetcher), /did not return the expected Preview Access challenge/);
  assert.ok(!exposed.calls.some(call => call.headers.has('CF-Access-Client-Id')));
  await assert.rejects(guardRemote(config, env, 'preflight', fakeCloud({ firebase: { ...config.client, apiKey: 'wrong' } }).fetcher), /do not match/);
  await assert.rejects(guardRemote(config, env, 'preflight', fakeCloud({ deployments: [] }).fetcher), /existing protected Preview deployment/);
});

test('authenticated probes refuse mismatched Worker and client releases', async () => {
  await assert.rejects(guardRemote(config, env, 'preflight', fakeCloud({ workerSha: 'b'.repeat(40) }).fetcher), /exact Worker SHA/);
  await assert.rejects(guardRemote(config, env, 'verify', fakeCloud({ webSha: 'b'.repeat(40) }).fetcher), /exact source SHA/);
});
