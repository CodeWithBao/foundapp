import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import {
  ANDROID_BROWSER_LOGIN_HREF,
  getAndroidGoogleMode,
  requestAndroidGoogleIdToken,
} from '../../../../../src/services/androidGoogleAuth.js';
import { createFirebaseAuthService } from '../../../../../src/services/firebaseAuthService.js';
import { createFirebaseSession } from '../../../../../src/services/firebaseSession.js';

const WEBVIEW = 'Mozilla/5.0 (Linux; Android 14; Device; wv)';
const SHELL = `${WEBVIEW} UniFindAndroid/1`;
const SYNTHETIC_TOKEN = 'synthetic.payload.signature';

function setup(t, { userAgent = SHELL, bridge = true, mainFrame = true, secure = true } = {}) {
  const messages = [];
  const mockBridge = Object.assign(new EventTarget(), { postMessage: data => messages.push(data) });
  const page = Object.assign(new EventTarget(), {
    navigator: { userAgent }, isSecureContext: secure, crypto: webcrypto, setTimeout, clearTimeout,
  });
  page.top = mainFrame ? page : {};
  if (bridge) page.UniFindGoogleSignInV1 = mockBridge;
  globalThis.window = page;
  t.after(() => { delete globalThis.window; });
  return {
    messages, page,
    reply: data => mockBridge.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })),
    requestId: () => messages.at(-1).slice(7),
  };
}

test('ordinary Android browser keeps popup mode; old WebView gets manual fallback', t => {
  const { page } = setup(t, { userAgent: 'Mozilla/5.0 (Linux; Android 14; Device) Chrome/120.0' });
  assert.equal(getAndroidGoogleMode(), 'browser');
  page.navigator.userAgent = WEBVIEW;
  assert.equal(getAndroidGoogleMode(), 'manual');
});

test('native shell without a usable top-level HTTPS bridge falls back without requesting a credential', async t => {
  const { page, messages } = setup(t, { mainFrame: false });
  assert.equal(ANDROID_BROWSER_LOGIN_HREF, '/login?androidBrowser=1');
  assert.equal(getAndroidGoogleMode(), 'external');
  await assert.rejects(requestAndroidGoogleIdToken(), { code: 'ANDROID_GOOGLE_UNAVAILABLE' });
  page.top = page;
  page.isSecureContext = false;
  await assert.rejects(requestAndroidGoogleIdToken(), { code: 'ANDROID_GOOGLE_UNAVAILABLE' });
  page.isSecureContext = true;
  delete page.UniFindGoogleSignInV1;
  await assert.rejects(requestAndroidGoogleIdToken(), { code: 'ANDROID_GOOGLE_UNAVAILABLE' });
  assert.deepEqual(messages, []);
});

test('uses one pending random request, ignores mismatched and duplicate replies, and allows retry', async t => {
  const { messages, reply, requestId } = setup(t);
  const result = requestAndroidGoogleIdToken();
  assert.match(messages[0], /^signin:[a-f0-9]{32}$/);
  const firstId = requestId();
  await assert.rejects(requestAndroidGoogleIdToken(), { code: 'ANDROID_GOOGLE_BUSY' });
  reply({ id: 'unrelated', status: 'ok', idToken: SYNTHETIC_TOKEN });
  reply({ id: firstId, status: 'ok', idToken: SYNTHETIC_TOKEN });
  assert.equal(await result, SYNTHETIC_TOKEN);

  const retry = requestAndroidGoogleIdToken();
  const retryId = requestId();
  assert.notEqual(firstId, retryId);
  reply({ id: firstId, status: 'ok', idToken: SYNTHETIC_TOKEN });
  reply({ id: retryId, status: 'unavailable', idToken: SYNTHETIC_TOKEN });
  await assert.rejects(retry, { code: 'ANDROID_GOOGLE_UNAVAILABLE' });
});

test('navigation and component abort cancel natively and do not accept stale results', async t => {
  const { messages, page, reply, requestId } = setup(t);
  const controller = new AbortController();
  const result = requestAndroidGoogleIdToken(controller.signal);
  const firstId = requestId();
  controller.abort();
  await assert.rejects(result, { code: 'ANDROID_GOOGLE_CANCELED' });
  assert.equal(messages.at(-1), `cancel:${firstId}`);

  const second = requestAndroidGoogleIdToken();
  const secondId = requestId();
  reply({ id: firstId, status: 'ok', idToken: SYNTHETIC_TOKEN });
  page.dispatchEvent(new Event('pagehide'));
  await assert.rejects(second, { code: 'ANDROID_GOOGLE_CANCELED' });
  assert.equal(messages.at(-1), `cancel:${secondId}`);
});

test('matching malformed tokens and provider error payloads never escape as credentials or raw errors', async t => {
  const { reply, requestId } = setup(t);
  const result = requestAndroidGoogleIdToken();
  reply({ id: requestId(), status: 'ok', idToken: 'not a token', detail: SYNTHETIC_TOKEN });
  await assert.rejects(result, error => error.code === 'ANDROID_GOOGLE_FAILED' && !error.message.includes(SYNTHETIC_TOKEN));
});

test('Android token is redeemed through the Firebase credential path, then the Worker profile is verified', async t => {
  const { reply, requestId } = setup(t);
  const actions = [];
  const user = { uid: 'synthetic', email: 'test@example.test', providerData: [{ providerId: 'google.com' }] };
  const auth = { currentUser: null, authStateReady: async () => {} };
  const sdk = {
    onIdTokenChanged() {},
    browserSessionPersistence: 'session',
    async setPersistence(_, mode) { actions.push(['persistence', mode]); },
    GoogleAuthProvider: { credential: idToken => ({ idToken }) },
    async signInWithCredential(signedInAuth, credential) {
      assert.equal(signedInAuth, auth);
      assert.deepEqual(credential, { idToken: SYNTHETIC_TOKEN });
      actions.push(['credential']);
      auth.currentUser = user;
      return { user };
    },
  };
  const session = createFirebaseSession(async () => ({ auth, sdk }));
  const workerReply = Promise.withResolvers();
  const service = createFirebaseAuthService({
    session,
    api: {
      async get(path, { authSession }) {
        assert.equal(path, '/auth/me');
        assert.equal(authSession.user, user);
        actions.push(['verify']);
        return workerReply.promise;
      },
    },
  });
  const login = service.googleLogin({ getGoogleIdToken: () => requestAndroidGoogleIdToken() });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, [['persistence', 'session']]);
  reply({ id: requestId(), status: 'ok', idToken: SYNTHETIC_TOKEN });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.getSnapshot().user, null);
  assert.deepEqual(actions, [['persistence', 'session'], ['credential'], ['verify']]);
  workerReply.resolve({ id: 7, role: 'USER' });
  assert.equal((await login).id, 7);
});
