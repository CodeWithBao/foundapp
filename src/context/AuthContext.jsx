import { createContext, useContext, useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import authService from '../services/authService';
import { isFirebaseAuth } from '../services/firebaseConfig';
import { ROLES } from '../constants';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  return isFirebaseAuth ? <FirebaseAuthProvider>{children}</FirebaseAuthProvider> : <GoAuthProvider>{children}</GoAuthProvider>;
}

function FirebaseAuthProvider({ children }) {
  const firebase = authService.firebase;
  const state = useSyncExternalStore(firebase.subscribe, firebase.getSnapshot);
  const { user, verificationError } = state;
  const retryVerification = useCallback(() => firebase.retryVerification().catch(() => {}), [firebase]);
  useEffect(() => { firebase.start().catch(() => {}); }, [firebase]);
  useEffect(() => {
    const reconnect = () => { if (verificationError && document.visibilityState !== 'hidden') retryVerification(); };
    const timer = verificationError ? setTimeout(retryVerification, 5000) : undefined;
    window.addEventListener('unifind:authentication-invalid', retryVerification);
    window.addEventListener('online', reconnect);
    window.addEventListener('focus', reconnect);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('unifind:authentication-invalid', retryVerification);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('focus', reconnect);
    };
  }, [retryVerification, verificationError]);
  const logout = useCallback(() => firebase.logout().catch(() => {}), [firebase]);
  const updateProfile = useCallback(data => {
    if (!user) return;
    return firebase.updateProfile(user.id, data);
  }, [firebase, user]);
  return (
    <AuthContext.Provider value={{
      ...state,
      retryVerification,
      login: firebase.login,
      firebaseGoogleLogin: firebase.googleLogin,
      register: firebase.register,
      resendVerification: firebase.resendVerification,
      logout,
      updateProfile,
      isAdmin: user?.role === ROLES.ADMIN,
      isStaff: user?.role === ROLES.STAFF,
      isUser: user?.role === ROLES.USER,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

function GoAuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  const revision = useRef(0);
  const [verificationError, setVerificationError] = useState(null);
  const retryRef = useRef(() => {});
  const retryVerification = useCallback(() => retryRef.current(), []);

  useEffect(() => {
    let active = true;
    let timer;
    let failures = 0;
    let pending = false;
    let needsRetry = true;
    const verify = async () => {
      if (!active || pending) return;
      clearTimeout(timer);
      pending = true;
      const version = revision.current;
      try {
        const u = await authService.restoreSession();
        if (active && version === revision.current) {
          needsRetry = false;
          setUser(u);
          setVerificationError(null);
          failures = 0;
        }
      } catch (error) {
        if (active && version === revision.current) {
          setUser(null); // Cached identity/role never authorizes an unverified session.
          if (error.status === 401) {
            needsRetry = false;
            authService.logout();
            setVerificationError(null);
          } else {
            setVerificationError('Không thể xác minh phiên đăng nhập. Máy chủ có thể đang gián đoạn; phiên của bạn vẫn được giữ để thử lại.');
            timer = setTimeout(verify, Math.min(30000, 1000 * 2 ** failures++));
          }
        }
      } finally {
        pending = false;
        if (active && version === revision.current) setLoading(false);
      }
    };
    retryRef.current = verify;
    const handleInvalidAuthentication = () => {
      revision.current++;
      clearTimeout(timer);
      authService.logout();
      setUser(null);
      setVerificationError(null);
      setLoading(false);
    };
    const reconnect = () => { if (needsRetry && document.visibilityState !== 'hidden') verify(); };
    window.addEventListener('unifind:authentication-invalid', handleInvalidAuthentication);
    window.addEventListener('online', reconnect);
    window.addEventListener('focus', reconnect);
    verify();
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('unifind:authentication-invalid', handleInvalidAuthentication);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('focus', reconnect);
    };
  }, []);

  const login = useCallback(async (email, password) => {
    const version = ++revision.current;
    const u = await authService.login(email, password);
    if (version !== revision.current) throw new Error('Authentication superseded');
    setUser(u);
    setVerificationError(null);
    setLoading(false);
    return u;
  }, []);

  const googleLogin = useCallback(async (idToken) => {
    const version = ++revision.current;
    const u = await authService.googleLogin(idToken);
    if (version !== revision.current) throw new Error('Authentication superseded');
    setUser(u);
    setVerificationError(null);
    setLoading(false);
    return u;
  }, []);

  const register = useCallback(async (data) => {
    const version = ++revision.current;
    const u = await authService.register(data);
    if (version !== revision.current) throw new Error('Authentication superseded');
    setUser(u);
    setVerificationError(null);
    setLoading(false);
    return u;
  }, []);

  const logout = useCallback(() => {
    revision.current++;
    authService.logout();
    setUser(null);
    setVerificationError(null);
    setLoading(false);
  }, []);

  const updateProfile = useCallback(async (data) => {
    if (!user) return;
    const version = revision.current;
    const updated = await authService.updateProfile(user.id, data);
    if (version === revision.current) setUser(updated);
    return updated;
  }, [user]);

  const isAdmin = user?.role === ROLES.ADMIN;
  const isStaff = user?.role === ROLES.STAFF;
  const isUser = user?.role === ROLES.USER;

  return (
    <AuthContext.Provider value={{ user, loading, verificationError, retryVerification, login, googleLogin, register, logout, updateProfile, isAdmin, isStaff, isUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
