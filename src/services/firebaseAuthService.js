import apiClient from './apiClient.js';
import { firebaseSession, sessionChanged } from './firebaseSession.js';

const VERIFY_FAILED = 'Không thể xác minh phiên đăng nhập. Phiên của bạn vẫn được giữ để thử lại.';
const EMAIL_REQUIRED = 'Vui lòng xác minh email rồi quay lại để hoàn tất hồ sơ.';
const SUPPORT_REQUIRED = 'Email hoặc mã số sinh viên đã được sử dụng. UniFind không tự động liên kết tài khoản. Vui lòng liên hệ quản trị viên.';
const roles = ['USER', 'STAFF', 'ADMIN'];
const isVerifyRequired = error => error.status === 403 && error.code === 'EMAIL_NOT_VERIFIED';

function readProfile(value) {
  const user = value?.user ?? value;
  if (!user?.id || !roles.includes(user.role) || (user.status && user.status !== 'ACTIVE')) {
    throw new Error('Invalid Worker profile');
  }
  const studentId = user.student_id ?? user.studentId ?? '';
  return { ...user, name: user.full_name ?? user.name ?? '', studentId, student_id: studentId };
}

function firebaseError(error) {
  const messages = {
    'auth/invalid-credential': 'Email hoặc mật khẩu không chính xác.',
    'auth/wrong-password': 'Email hoặc mật khẩu không chính xác.',
    'auth/user-not-found': 'Email hoặc mật khẩu không chính xác.',
    'auth/invalid-email': 'Địa chỉ email không hợp lệ.',
    'auth/user-disabled': 'Tài khoản đã bị vô hiệu hóa.',
    'auth/email-already-in-use': 'Email đã được sử dụng. Hãy đăng nhập bằng phương thức đã đăng ký.',
    'auth/account-exists-with-different-credential': 'Email đã được sử dụng. Hãy đăng nhập bằng phương thức đã đăng ký.',
    'auth/popup-closed-by-user': 'Bạn đã đóng cửa sổ đăng nhập Google.',
    'auth/popup-blocked': 'Trình duyệt đã chặn cửa sổ đăng nhập Google.',
    'auth/weak-password': 'Mật khẩu không đáp ứng yêu cầu bảo mật.',
    'auth/password-does-not-meet-requirements': 'Mật khẩu không đáp ứng yêu cầu bảo mật.',
    'auth/requires-recent-login': 'Phiên đăng nhập cần được xác thực lại. Hãy đăng nhập lại rồi thử lại.',
    'auth/network-request-failed': 'Không thể kết nối dịch vụ xác thực. Vui lòng thử lại.',
    'auth/too-many-requests': 'Bạn đã gửi quá nhiều yêu cầu. Vui lòng thử lại sau.',
  };
  if (!error.code?.startsWith('auth/')) return error;
  return Object.assign(new Error(messages[error.code] || 'Dịch vụ xác thực chưa thể xử lý yêu cầu. Vui lòng thử lại.'), {
    code: error.code,
    status: error.code === 'auth/too-many-requests' ? 429 : undefined,
  });
}

export function createFirebaseAuthService({ session = firebaseSession, api = apiClient } = {}) {
  const listeners = new Set();
  const signedOut = { user: null, firebaseAccount: null, loading: false, verificationError: null, canChangePassword: false };
  let state = { ...signedOut, loading: true };
  let started = false;
  let pending;

  const publish = value => {
    state = value;
    listeners.forEach(listener => listener());
  };
  const setSetup = (current, verificationRequired) => {
    session.assertCurrent(current);
    publish({ ...signedOut, firebaseAccount: {
      email: current.user.email,
      name: current.user.displayName || '',
      key: current.key,
      verificationRequired,
    } });
  };

  function verify(current) {
    session.assertCurrent(current);
    if (pending?.current === current) return pending.promise;
    const promise = (async () => {
      try {
        const response = await api.get('/auth/me', { authSession: current });
        session.assertCurrent(current);
        const user = readProfile(response);
        session.setProfile(current, user);
        publish({ ...signedOut, user, canChangePassword: current.user.providerData.some(provider => provider.providerId === 'password') });
        return user;
      } catch (error) {
        session.assertCurrent(current);
        session.setProfile(current, null);
        if ((error.status === 404 && error.code === 'PROFILE_NOT_REGISTERED') || isVerifyRequired(error)) {
          setSetup(current, isVerifyRequired(error) || !current.user.emailVerified);
          return null;
        }
        if (error.status === 401) {
          await logout();
          throw new Error('Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.');
        }
        publish({ ...signedOut, verificationError: VERIFY_FAILED });
        throw new Error(VERIFY_FAILED, { cause: error });
      } finally {
        if (pending?.current === current) pending = null;
      }
    })();
    pending = { current, promise };
    return promise;
  }

  async function start() {
    if (!started) {
      started = true;
      session.subscribe(current => {
        if (!current) { publish(signedOut); return; }
        publish({ ...signedOut, loading: true });
        verify(current).catch(() => {});
      });
    }
    try {
      return await session.start();
    } catch (error) {
      publish({ ...signedOut, verificationError: error.code === 'FIREBASE_NOT_CONFIGURED' ? error.message : VERIFY_FAILED });
      throw firebaseError(error);
    }
  }

  async function authenticate(operation) {
    start().catch(() => {});
    const current = await session.changeIdentity(operation).catch(error => { throw firebaseError(error); });
    session.assertCurrent(current);
    return verify(current);
  }

  async function logout() {
    try {
      await session.changeIdentity(({ auth, sdk }) => sdk.signOut(auth), { signOut: true });
    } catch (error) {
      if (error.code !== 'AUTH_SESSION_CHANGED') publish({ ...signedOut, verificationError: 'Không thể kết thúc phiên đăng nhập. Vui lòng thử đăng xuất lại.' });
      throw firebaseError(error);
    }
  }

  async function withCurrent(current, operation) {
    const { sdk } = await start();
    session.assertCurrent(current);
    try {
      const result = await operation(sdk);
      session.assertCurrent(current);
      return result;
    } catch (error) {
      session.assertCurrent(current);
      throw firebaseError(error);
    }
  }

  const refreshVerifiedEmail = current => withCurrent(current, async sdk => {
    await sdk.reload(current.user);
    session.assertCurrent(current);
    if (current.user.emailVerified) await session.tokenFor(current, true);
    return current.user.emailVerified;
  });

  async function register(data) {
    let current = session.getSession();
    const creating = !current;
    if (creating) {
      if (data.accountKey || !data.email || !data.password || state.loading) throw sessionChanged();
      start().catch(() => {});
      current = await session.changeIdentity(async ({ auth, sdk }) => {
        if (auth.currentUser) throw sessionChanged();
        await sdk.setPersistence(auth, sdk.browserLocalPersistence);
        return sdk.createUserWithEmailAndPassword(auth, data.email.trim(), data.password);
      }).catch(error => { throw firebaseError(error); });
    } else {
      session.assertCurrent(current);
      if (data.accountKey !== current.key || state.firebaseAccount?.key !== current.key) throw sessionChanged();
      if (state.firebaseAccount.verificationRequired && !(await refreshVerifiedEmail(current))) throw new Error(EMAIL_REQUIRED);
    }

    const existing = await verify(current);
    session.assertCurrent(current);
    if (existing) return existing;
    if (state.firebaseAccount?.verificationRequired) {
      if (creating) {
        await withCurrent(current, sdk => sdk.sendEmailVerification(current.user));
        return null;
      }
      throw new Error(EMAIL_REQUIRED);
    }
    try {
      // The Worker reads email and UID from the ID token and controls the role.
      await api.post('/auth/register', {
        full_name: data.name.trim(),
        student_id: data.studentId?.trim() ?? '',
        phone: data.phone?.trim() ?? '',
      }, { authSession: current });
    } catch (error) {
      session.assertCurrent(current);
      if (isVerifyRequired(error)) {
        setSetup(current, true);
        if (creating) await withCurrent(current, sdk => sdk.sendEmailVerification(current.user));
        else throw new Error(EMAIL_REQUIRED);
        return null;
      }
      if (error.status === 409) throw new Error(SUPPORT_REQUIRED, { cause: error });
      throw error;
    }
    return verify(current);
  }

  return {
    start,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => state,
    async retryVerification() {
      const current = session.getSession();
      await start();
      const active = current ?? session.getSession();
      if (active) return verify(active);
      publish(signedOut);
      return null;
    },
    login(email, password, { rememberMe = false } = {}) {
      return authenticate(async ({ auth, sdk }) => {
        await sdk.setPersistence(auth, rememberMe ? sdk.browserLocalPersistence : sdk.browserSessionPersistence);
        return sdk.signInWithEmailAndPassword(auth, email.trim(), password);
      });
    },
    googleLogin({ rememberMe = false, getGoogleIdToken } = {}) {
      return authenticate(async ({ auth, sdk }) => {
        await sdk.setPersistence(auth, rememberMe ? sdk.browserLocalPersistence : sdk.browserSessionPersistence);
        if (getGoogleIdToken) {
          const idToken = await getGoogleIdToken();
          return sdk.signInWithCredential(auth, sdk.GoogleAuthProvider.credential(idToken));
        }
        return sdk.signInWithPopup(auth, new sdk.GoogleAuthProvider());
      });
    },
    register,
    logout,
    resendVerification(accountKey) {
      const current = session.getSession();
      if (!current || current.key !== accountKey || state.firebaseAccount?.key !== accountKey) throw sessionChanged();
      return withCurrent(current, sdk => sdk.sendEmailVerification(current.user));
    },
    async requestPasswordReset(email) {
      const { auth, sdk } = await start();
      try { await sdk.sendPasswordResetEmail(auth, email.trim()); }
      catch (error) { if (error.code !== 'auth/user-not-found') throw firebaseError(error); }
    },
    changePassword(oldPassword, newPassword) {
      const current = session.getVerifiedSession();
      if (!current) throw sessionChanged();
      if (!current.user.providerData.some(provider => provider.providerId === 'password') || !current.user.email) {
        throw new Error('Tài khoản này không dùng mật khẩu UniFind. Hãy quản lý mật khẩu tại nhà cung cấp đăng nhập.');
      }
      return withCurrent(current, async sdk => {
        const credential = sdk.EmailAuthProvider.credential(current.user.email, oldPassword);
        await sdk.reauthenticateWithCredential(current.user, credential);
        session.assertCurrent(current);
        await sdk.updatePassword(current.user, newPassword);
      });
    },
    async updateProfile(userId, data) {
      const current = session.getVerifiedSession();
      const profile = session.getProfile();
      if (!current || String(profile?.id) !== String(userId)) throw sessionChanged();
      const { name, phone, studentId, avatarMediaId } = data;
      const fields = { name, phone, student_id: studentId };
      if (avatarMediaId !== undefined) fields.avatar_media_id = avatarMediaId;
      const updated = readProfile(await api.put('/users/profile', fields, { authSession: current }));
      if (String(updated.id) !== String(userId)) throw sessionChanged();
      session.setProfile(current, updated);
      publish({ ...state, user: updated });
      return updated;
    },
  };
}

export const firebaseAuthService = createFirebaseAuthService();
