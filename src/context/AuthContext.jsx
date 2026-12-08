import { createContext, useContext, useState, useEffect, useCallback } from 'react';
import authService from '../services/authService';
import { getAuthAttempt, isLatestAuthAttempt } from '../services/authSession';
import { ROLES } from '../constants';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    const attempt = getAuthAttempt();
    authService.getCurrentUser().then(u => {
      if (mounted && isLatestAuthAttempt(attempt)) setUser(u);
    }).catch(() => {
      if (mounted && isLatestAuthAttempt(attempt)) setUser(null);
    }).finally(() => {
      if (mounted) setLoading(false);
    });
    return () => { mounted = false; };
  }, []);

  const login = useCallback(async (identifier, password, remember = false) => {
    const u = await authService.login(identifier, password, remember);
    if (u) setUser(u);
    return u;
  }, []);

  const adminLogin = useCallback(async (identifier, password, remember = false) => {
    const u = await authService.adminLogin(identifier, password, remember);
    if (u) setUser(u);
    return u;
  }, []);

  const googleLogin = useCallback(async (idToken, remember = false) => {
    const u = await authService.googleLogin(idToken, remember);
    if (u) setUser(u);
    return u;
  }, []);

  const register = useCallback(async (data) => {
    const u = await authService.register(data);
    if (u) setUser(u);
    return u;
  }, []);

  const logout = useCallback(() => {
    authService.logout();
    setUser(null);
  }, []);

  const updateProfile = useCallback(async (data) => {
    if (!user) return;
    const updated = await authService.updateProfile(user.id, data);
    if (updated) setUser(updated);
    return updated;
  }, [user]);

  const isAdmin = user?.role === ROLES.ADMIN;
  const isStaff = user?.role === ROLES.STAFF;
  const isUser = user?.role === ROLES.USER;

  return (
    <AuthContext.Provider value={{ user, loading, login, adminLogin, googleLogin, register, logout, updateProfile, isAdmin, isStaff, isUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
