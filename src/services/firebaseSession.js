import { firebaseConfig, isFirebaseAuth } from './firebaseConfig.js';

export function sessionChanged() {
  return Object.assign(new Error('Phiên đăng nhập đã thay đổi. Vui lòng thử lại.'), { code: 'AUTH_SESSION_CHANGED' });
}

async function loadFirebase() {
  if (!isFirebaseAuth || Object.values(firebaseConfig).some(value => !value)) {
    throw Object.assign(new Error('Xác thực Firebase chưa được cấu hình.'), { code: 'FIREBASE_NOT_CONFIGURED' });
  }
  const [{ getApps, initializeApp }, sdk] = await Promise.all([import('@firebase/app'), import('@firebase/auth')]);
  const name = 'unifind-auth';
  const app = getApps().find(entry => entry.name === name) ?? initializeApp(firebaseConfig, name);
  const auth = sdk.getAuth(app);
  auth.languageCode = 'vi';
  return { auth, sdk };
}

export function createFirebaseSession(load = loadFirebase) {
  const listeners = new Set();
  let auth, ready, current, cachedToken, verifiedProfile;
  let version = 0;
  let sessionCounter = 0;
  let tokenRead = 0;
  let transitioning = false;
  let queue = Promise.resolve();

  // Include the User instance and a local generation, not just the UID or a
  // rotating ID token. A sign-out/sign-in of the same UID is a new session.
  const isCurrent = session => Boolean(session && !transitioning && session === current && session.user === auth?.currentUser);
  const assertCurrent = session => { if (!isCurrent(session)) throw sessionChanged(); };

  async function tokenFor(session, forceRefresh = false) {
    assertCurrent(session);
    const read = ++tokenRead;
    try {
      const token = await session.user.getIdToken(forceRefresh);
      assertCurrent(session);
      if (read === tokenRead) cachedToken = token;
      return token;
    } catch (error) {
      assertCurrent(session);
      throw error;
    }
  }

  function publish(user) {
    if (current !== undefined && (current?.user ?? null) === user) return;
    current = user ? { user, key: `firebase:${++sessionCounter}` } : null;
    cachedToken = null;
    verifiedProfile = null;
    listeners.forEach(listener => listener(current));
  }

  function start() {
    if (!ready) {
      ready = (async () => {
        const runtime = await load();
        auth = runtime.auth;
        await auth.authStateReady();
        runtime.sdk.onIdTokenChanged(auth, user => {
          if (transitioning || user !== auth.currentUser) return;
          publish(user);
          if (current) tokenFor(current).catch(() => {});
        });
        if (!transitioning) publish(auth.currentUser);
        return runtime;
      })().catch(error => { ready = null; throw error; });
    }
    return ready;
  }

  function changeIdentity(operation, { signOut = false } = {}) {
    const generation = ++version;
    transitioning = true;
    publish(null);
    // Firebase sign-in/sign-out themselves mutate currentUser before their
    // promises settle. Serialize them so a late SDK sign-in cannot undo logout.
    const run = queue.then(async () => {
      try {
        const runtime = await start();
        if (generation !== version) throw sessionChanged();
        const result = await operation(runtime);
        if (generation !== version) throw sessionChanged();
        transitioning = false;
        publish(auth.currentUser);
        if (!signOut && (!result?.user || result.user !== auth.currentUser)) throw sessionChanged();
        return current;
      } catch (error) {
        if (generation !== version) throw sessionChanged();
        transitioning = signOut; // Fail closed until sign-out can be retried.
        if (!signOut) publish(auth?.currentUser ?? null);
        throw error;
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  return {
    start,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSession: () => isCurrent(current) ? current : null,
    isCurrent,
    assertCurrent,
    tokenFor,
    getToken: () => isCurrent(current) ? cachedToken ?? null : null,
    getProfile: () => isCurrent(current) ? verifiedProfile : null,
    getVerifiedSession: () => verifiedProfile && isCurrent(current) ? current : null,
    setProfile(session, profile) { assertCurrent(session); verifiedProfile = profile; },
    changeIdentity,
  };
}

export const firebaseSession = createFirebaseSession();
