import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createFirebaseSession } from '../../src/services/firebaseSession.js';
import { createFirebaseAuthService } from '../../src/services/firebaseAuthService.js';

const missing = () => Object.assign(new Error('No D1 profile'), { status: 404, code: 'PROFILE_NOT_REGISTERED' });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const person = (uid, details) => ({ uid, email: `${uid}@example.test`, emailVerified: true,
  providerData: [{ providerId: 'password' }], getIdToken: async () => `token:${uid}`, ...details });
const profile = (id, role = 'USER') => ({ id, role, status: 'ACTIVE', name: `D1 ${id}`, student_id: 'SV001' });

function harness({ initial = null, get, post, put, sdk: overrides } = {}) {
  let observer;
  const actions = [];
  const auth = { currentUser: initial, authStateReady: async () => {} };
  function switchTo(user) { auth.currentUser = user; observer?.(user); }
  const sdk = {
    onIdTokenChanged: (_auth, listener) => { observer = listener; },
    browserLocalPersistence: 'local', browserSessionPersistence: 'session',
    setPersistence: async (_auth, choice) => { actions.push(['persistence', choice]); },
    signOut: async () => switchTo(null),
    signInWithEmailAndPassword: async (_auth, email) => { const user = person(email.split('@')[0]); switchTo(user); return { user }; },
    GoogleAuthProvider: class {},
    signInWithPopup: async () => { const user = person('google', { displayName: 'Provider Name', providerData: [{ providerId: 'google.com' }] }); switchTo(user); return { user }; },
    createUserWithEmailAndPassword: async (_auth, email) => { const user = person(email.split('@')[0], { emailVerified: false }); switchTo(user); return { user }; },
    sendEmailVerification: async user => { actions.push(['verify', user.uid]); },
    sendPasswordResetEmail: async (_auth, email) => { actions.push(['reset', email]); },
    EmailAuthProvider: { credential: (email, password) => ({ email, password }) },
    reauthenticateWithCredential: async (user, credential) => { actions.push(['reauth', user.uid, credential]); },
    updatePassword: async (user, password) => { actions.push(['updatePassword', user.uid, password]); },
    reload: async () => {},
    ...overrides,
  };
  const session = createFirebaseSession(async () => ({ auth, sdk }));
  const api = {
    get: async (path, { authSession }) => {
      assert.equal(path, '/auth/me');
      actions.push(['me', authSession.user.uid]);
      return get ? get(authSession.user) : profile(authSession.user.uid);
    },
    post: async (path, body, { authSession }) => {
      assert.equal(path, '/auth/register');
      actions.push(['register', authSession.user.uid, body]);
      return post?.(authSession.user, body);
    },
    put,
  };
  return { service: createFirebaseAuthService({ session, api }), session, switchTo, actions, auth };
}

test('Firebase restored identity never authorizes before Worker /me, and an older account response is discarded', async () => {
  const slow = deferred();
  const { service, session, switchTo } = harness({ initial: person('a'), get: user => user.uid === 'a' ? slow.promise : profile(2, 'STAFF') });
  await service.start();
  assert.equal(service.getSnapshot().user, null);
  assert.equal(service.getSnapshot().loading, true);
  assert.equal(session.getVerifiedSession(), null);
  switchTo(person('b'));
  await tick();
  assert.equal(service.getSnapshot().user.role, 'STAFF');
  slow.resolve(profile(1, 'ADMIN'));
  await tick();
  assert.equal(service.getSnapshot().user.id, 2);
  assert.equal(service.getSnapshot().user.studentId, 'SV001');
});

test('Firebase signup waits for verification and posts only Worker enrollment fields; a stale setup cannot enroll another account', async () => {
  const tokens = [];
  const enrolled = new Set();
  const { service, actions, switchTo } = harness({
    get: user => { if (!enrolled.has(user.uid)) throw missing(); return profile(5); },
    post: user => { enrolled.add(user.uid); },
    sdk: { reload: async user => { user.emailVerified = true; user.getIdToken = async force => { tokens.push(force); return 'fresh'; }; } },
  });
  const form = { name: ' Test Student ', studentId: ' SV001 ', phone: ' 123 ', email: 'new@dntu.edu.vn', password: 'only-firebase', role: 'ADMIN' };
  await service.start();
  assert.equal(await service.register(form), null);
  assert.ok(actions.some(([event, uid]) => event === 'verify' && uid === 'new'));
  assert.ok(!actions.some(([event]) => event === 'register'));
  const setup = service.getSnapshot().firebaseAccount;
  assert.equal(setup.verificationRequired, true);
  const user = await service.register({ ...form, accountKey: setup.key });
  assert.equal(user.role, 'USER');
  assert.deepEqual(tokens, [true]);
  assert.deepEqual(actions.find(([event]) => event === 'register'), ['register', 'new', { full_name: 'Test Student', student_id: 'SV001', phone: '123' }]);
  switchTo(person('other'));
  await tick();
  await assert.rejects(service.register({ ...form, accountKey: setup.key }), { code: 'AUTH_SESSION_CHANGED' });
});

test('Google popup goes through the Worker, does not auto-link or promote, and cannot change a password', async () => {
  const { service, actions } = harness({ get: () => { throw missing(); }, post: () => { throw Object.assign(new Error('existing email'), { status: 409 }); } });
  assert.equal(await service.googleLogin({ rememberMe: true }), null);
  assert.deepEqual(actions[0], ['persistence', 'local']);
  const setup = service.getSnapshot().firebaseAccount;
  assert.equal(setup.name, 'Provider Name');
  assert.ok(!actions.some(([event]) => event === 'register'));
  await assert.rejects(service.register({ accountKey: setup.key, name: setup.name }), /không tự động liên kết/);
  assert.equal(service.getSnapshot().user, null);
  assert.equal(service.getSnapshot().canChangePassword, false);
});

test('password reset and reauthentication use only the SDK and do not update a switched account', async () => {
  const wait = deferred();
  const { service, switchTo, actions } = harness({ initial: person('pw'), sdk: { reauthenticateWithCredential: () => wait.promise } });
  await service.start();
  await tick();
  await service.requestPasswordReset(' recover@example.test ');
  assert.ok(actions.some(([action, email]) => action === 'reset' && email === 'recover@example.test'));
  const update = service.changePassword('old', 'new');
  await tick();
  switchTo(person('else'));
  wait.resolve();
  await assert.rejects(update, { code: 'AUTH_SESSION_CHANGED' });
  assert.ok(!actions.some(([action]) => action === 'updatePassword'));
});

test('logout supersedes a sign-in still in the Firebase SDK; 5xx is retryable but 401 signs out', async () => {
  const slow = deferred();
  let fail = 0;
  const { service, auth, session, switchTo } = harness({
    get: () => { if (fail) throw Object.assign(new Error('Worker error'), { status: fail }); return profile(1); },
    sdk: { signInWithEmailAndPassword: () => slow.promise.then(user => { switchTo(user); return { user }; }) },
  });
  const login = service.login('a@example.test', 'secret');
  const superseded = assert.rejects(login, { code: 'AUTH_SESSION_CHANGED' });
  await tick();
  const logout = service.logout();
  slow.resolve(person('a'));
  await superseded;
  await logout;
  assert.equal(auth.currentUser, null);
  assert.equal(session.getToken(), null);
  fail = 503;
  switchTo(person('b'));
  await tick();
  assert.ok(service.getSnapshot().verificationError);
  assert.equal(auth.currentUser.uid, 'b');
  assert.equal(service.getSnapshot().user, null);
  fail = 401;
  await assert.rejects(service.retryVerification(), /không hợp lệ/);
  assert.equal(auth.currentUser, null);
});

const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
async function firebaseTransport(session) {
  globalThis.__firebaseTestSession = session;
  const code = (await readFile(new URL('../../src/services/apiClient.js', import.meta.url), 'utf8'))
    .replace("'./firebaseConfig.js'", JSON.stringify(moduleUrl('export const isFirebaseAuth = true;')))
    .replace("'./firebaseSession.js'", JSON.stringify(moduleUrl('export const firebaseSession = globalThis.__firebaseTestSession;') + `#${Math.random()}`));
  return import(moduleUrl(code));
}

test('Firebase fetch and upload use a fresh token, reject both token and response races, and ignore legacy JWTs', async t => {
  const delayedToken = deferred();
  let getToken = async () => 'a-first';
  const a = person('a', { getIdToken: () => getToken() });
  const { service, session, switchTo } = harness({ initial: a });
  await service.start();
  await tick();
  const { apiFetch, apiUpload, getAuthToken, getAuthSessionKey } = await firebaseTransport(session);
  t.mock.method(globalThis, 'fetch', async (_url, options) => new Response(JSON.stringify(options.headers.get('Authorization'))));
  const legacyStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem() { throw new Error('Firebase must not read legacy storage'); } };
  t.after(() => { globalThis.localStorage = legacyStorage; });
  assert.equal(getAuthToken(), null);
  assert.equal(await apiFetch('/private'), 'Bearer a-first');
  assert.equal(getAuthToken(), 'a-first');
  const key = getAuthSessionKey();
  getToken = async () => 'a-refreshed';
  assert.equal(await apiFetch('/private', { headers: { Authorization: 'Bearer legacy' } }), 'Bearer a-refreshed');
  assert.equal(getAuthSessionKey(), key);
  getToken = () => delayedToken.promise;
  const request = apiFetch('/private', { method: 'POST' });
  const stale = assert.rejects(request, { code: 'AUTH_SESSION_CHANGED' });
  switchTo(person('b'));
  delayedToken.resolve('late-a');
  await stale;
  assert.equal(globalThis.fetch.mock.callCount(), 2);
  assert.notEqual(getAuthSessionKey(), key);

  let upload;
  const previous = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = class {
    upload = {};
    status = 200;
    responseText = '{"data":{"id":34}}';
    open() {}
    setRequestHeader(_name, value) { assert.equal(value, 'Bearer token:b'); }
    send() { upload = this; }
  };
  t.after(() => { globalThis.XMLHttpRequest = previous; });
  const uploading = assert.rejects(apiUpload('/uploads', {}), { code: 'AUTH_SESSION_CHANGED' });
  await tick();
  switchTo(person('c'));
  upload.onload();
  await uploading;
});

test('stalled Firebase token acquisition expires before fetch or XHR sends a write', async t => {
  const { service, session } = harness({ initial: person('slow', { getIdToken: () => new Promise(() => {}) }) });
  await service.start();
  await tick();
  const { apiFetch, apiUpload } = await firebaseTransport(session);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('request must not be sent'));
  const xhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = class { constructor() { assert.fail('upload must not be sent'); } };
  t.after(() => { globalThis.XMLHttpRequest = xhr; });
  const expected = { isTimeout: true, isUncertain: false, method: 'POST' };
  await assert.rejects(apiFetch('/items', { method: 'POST', timeout: 20 }), expected);
  await assert.rejects(apiUpload('/uploads', new FormData(), { timeout: 20 }), expected);
  assert.equal(fetch.mock.callCount(), 0);
});
