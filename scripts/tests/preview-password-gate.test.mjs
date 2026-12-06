import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { createPreviewPasswordGate } from '../../functions/_lib/preview-password-gate.js';
import { onRequest as page } from '../../functions/_middleware.js';
import { onRequest as api } from '../../functions/api/[[path]].js';
import { gateDatabase } from './preview-gate-fixture.mjs';
import { firebaseVerifier } from '../../worker/src/security/firebase.ts';

const alias = 'https://firebase-preview.unifind-dntu.pages.dev';
const immutable = 'https://62226a9f.unifind-dntu.pages.dev';
const production = 'https://unifind-dntu.pages.dev';
const member = 'member@example.test';
const demo = 'admin@dntu.edu.vn';
const name = '__Host-unifind-preview';
const config = {
  PREVIEW_GATE_FIREBASE_PROJECT: 'unifind-dev',
  PREVIEW_GATE_FIREBASE_API_KEY: 'firebase_test_key_XXXXXXXXXXXXXXXXXXXXXX',
  PREVIEW_GATE_SESSION_KEY: 'local_fixture_key_XXXXXXXXXXXXXXXXXXXXXXXXX',
  PREVIEW_GATE_EMAILS: member,
};
test.beforeEach(() => { config.PREVIEW_GATE_DB = gateDatabase(); });
const pair = await generateKeyPair('RS256');
const verifyIdentity = firebaseVerifier(async () => pair.publicKey);
const request = (path, host = alias, init) => new Request(host + path, init);
const form = ({ email = member, host = alias, origin = host, method = 'POST' } = {}) => request('/preview-access', host, {
  method, headers: { Origin: origin }, body: new URLSearchParams({ email, password: 'fixture password' }),
});

async function firebaseToken({ project = 'unifind-dev', email = member, verified = true, provider = 'password', authAge = 0 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email, email_verified: verified, auth_time: now - authAge, firebase: { sign_in_provider: provider } })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setSubject('member-firebase-uid')
    .setIssuer(`https://securetoken.google.com/${project}`).setAudience(project).setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(pair.privateKey);
}

function fixture(opts) {
  const calls = [];
  const gate = createPreviewPasswordGate({ verifyIdentity, fetcher: async (url, init) => {
    calls.push({ url, init });
    return Response.json({ idToken: await firebaseToken(opts), refreshToken: 'never returns to the browser' });
  } });
  return { gate, calls };
}

async function session(gate, host = alias) {
  const response = await gate(form({ host }), config);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/login');
  const header = response.headers.get('set-cookie');
  assert.match(header, /^__Host-unifind-preview=[\w.-]+; Path=\/; Max-Age=604800; Secure; HttpOnly; SameSite=Strict$/);
  return header.split(';')[0];
}

test('pages, immutable assets and API are protected before any upstream call; production is unchanged', async () => {
  for (const host of [alias, immutable]) {
    for (const path of ['/', '/login', '/release.json', '/DNTU-UniFind-campus-integration/public/campus/index.html', '/assets/app.js', '/api', '/api/v1/auth/me']) {
      const response = await page({ request: request(path, host), env: config, next: () => assert.fail('gated request passed') });
      if (path.startsWith('/api')) assert.equal(response.status, 401);
      else assert.equal(response.headers.get('location'), '/preview-access');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
    }
    const viaFunction = await api({ request: request('/api/v1/auth/me', host), env: { ...config, UNIFIND_API_MODE: 'worker',
      UNIFIND_API: { fetch: () => assert.fail('gated request reached Worker') } } });
    assert.equal(viaFunction.status, 401);
  }
  const routes = JSON.parse(await readFile(new URL('../../public/_routes.json', import.meta.url), 'utf8'));
  assert.deepEqual(routes.include, ['/*']);
  assert.deepEqual(routes.exclude, []);
  assert.equal(await fixture().gate(request('/', production), {}), undefined);
  const campusRedirect = await page({ request: request('/DNTU-UniFind-campus-integration/public/campus/index.html', production), env: {} });
  assert.equal(campusRedirect.status, 308);
  assert.equal(campusRedirect.headers.get('location'), '/campus/map.html');
  const expected = new Response('production');
  assert.equal(await api({ request: request('/api/v1/auth/me', production), env: {
    UNIFIND_API_MODE: 'worker', UNIFIND_API: { fetch: () => expected },
  } }), expected);
});

test('only the member login form works before sign-in; missing config fails closed', async () => {
  const { gate, calls } = fixture();
  const screen = await gate(request('/preview-access'), config);
  assert.equal(screen.status, 200);
  assert.match(screen.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const body = await screen.text();
  assert.match(body, /type="email"/);
  assert.match(body, /type="password"/);
  assert.doesNotMatch(body, /OTP|fixture password|@example\.test/);
  assert.equal((await gate(request('/preview-access', alias, { method: 'HEAD' }), config)).body, null);
  assert.equal((await gate(request('/preview-access/logout'), config)).status, 405);
  assert.equal((await gate(form({ origin: 'https://external.example' }), config)).status, 403);
  assert.equal((await gate(form({ email: demo }), config)).status, 401);
  assert.equal((await gate(form({ email: 'outsider@example.test' }), config)).status, 401);
  assert.equal((await gate(form(), { ...config, PREVIEW_GATE_EMAILS: `${member},${demo}` })).status, 503);
  assert.equal((await gate(request('/preview-access'), {})).status, 503);
  assert.equal((await gate(request('/preview-access'), { ...config, PREVIEW_GATE_FIREBASE_PROJECT: 'unifind-bf9cb' })).status, 503);
  assert.equal(calls.length, 0);
});

test('verified fresh Firebase password sign-in creates a host-bound private session and logout expires it', async () => {
  const { gate, calls } = fixture();
  const signed = await session(gate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword');
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: member, password: 'fixture password', returnSecureToken: true });
  const auth = { headers: { Cookie: signed, Authorization: 'Bearer app-session' } };
  assert.equal(await gate(request('/', alias, auth), config), undefined);
  assert.equal((await gate(request('/api/v1/auth/me', immutable, auth), config)).status, 401);
  assert.equal((await gate(request('/api/v1/auth/me', alias, auth), { ...config, PREVIEW_GATE_EMAILS: 'replacement@example.test' })).status, 401);
  assert.match(await (await gate(request('/preview-access', alias, auth), config)).text(), /Đăng xuất khỏi Preview/);
  const response = await api({ request: request('/api/v1/auth/me', alias, auth), env: { ...config, UNIFIND_API_MODE: 'worker',
    UNIFIND_API: { fetch: req => {
      assert.equal(req.headers.get('cookie'), null);
      assert.equal(req.headers.get('authorization'), 'Bearer app-session');
      return new Response('worker', { headers: { 'Cache-Control': 'public, max-age=600', 'CDN-Cache-Control': 'public' } });
    } } } });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('cdn-cache-control'), null);
  assert.equal(await response.text(), 'worker');
  const blocked = await api({ request: request('/api/v1/auth/me', alias, auth), env: { ...config, UNIFIND_API_MODE: 'legacy',
    get UNIFIND_API() { return assert.fail('an unselected binding was accessed'); },
  } });
  assert.equal((await blocked.json()).error, 'API_UNAVAILABLE');
  const logout = await gate(request('/preview-access/logout', alias, { method: 'POST', headers: { Origin: alias, Cookie: signed } }), config);
  assert.equal(logout.headers.get('location'), '/preview-access');
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await gate(request('/api/v1/auth/me', alias, auth), config)).status, 401);
});

test('wrong Firebase project, profile, provider or authentication time cannot create a cookie', async () => {
  for (const opts of [{ project: 'unifind-bf9cb' }, { email: demo }, { verified: false }, { provider: 'google.com' }, { authAge: 180 }]) {
    const { gate } = fixture(opts);
    const response = await gate(form(), config);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('set-cookie'), null);
  }
});

test('a fake, expired or ambiguous cookie cannot unlock Preview', async () => {
  const { gate } = fixture();
  const signed = await session(gate);
  const now = Math.floor(Date.now() / 1000);
  const expired = await new SignJWT({ email: member }).setProtectedHeader({ alg: 'HS256' }).setIssuer('unifind-preview-gate')
    .setSubject('member-firebase-uid').setJti(crypto.randomUUID()).setAudience(alias).setIssuedAt(now - 604805).setExpirationTime(now - 5)
    .sign(new TextEncoder().encode(config.PREVIEW_GATE_SESSION_KEY));
  const [header, payload, signature] = signed.slice(name.length + 1).split('.');
  const changed = `${name}=${header}.${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  for (const value of [changed, `${name}=${expired}`, `${signed}; ${signed}`]) {
    assert.equal((await gate(request('/api/v1/auth/me', alias, { headers: { Cookie: value } }), config)).status, 401);
  }
});

test('database-backed retry limit is shared and denies attempts before contacting Firebase', async () => {
  const { gate, calls } = fixture();
  const results = await Promise.all(Array.from({ length: 12 }, () => gate(form(), config)));
  assert.equal(results.filter(response => response.status === 303).length, 8);
  assert.equal(results.filter(response => response.status === 401).length, 4);
  assert.equal(calls.length, 8);
});
