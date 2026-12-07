import { STORAGE_KEYS } from '../constants';
import storageService from './storageService';
import apiClient, { withFallback } from './apiClient';
import { beginAuthAttempt, clearSession, getSessionToken, isLatestAuthAttempt, normalizeUser, persistSession, readSession } from './authSession';

const delay = (ms = 300) => new Promise(r => setTimeout(r, ms));

function normalizePayload(data = {}) {
  const payload = { ...data };
  if (payload.student_id === undefined && payload.studentId !== undefined) payload.student_id = payload.studentId;
  delete payload.studentId;
  return payload;
}

const authService = {
  async login(identifier, password, remember = false) {
    const attempt = beginAuthAttempt();
    return withFallback(
      async () => {
        const data = await apiClient.post('/auth/login', { email: identifier, password });
        const user = normalizeUser(data.user || data);
        persistSession({ token: data.token, user }, remember, attempt);
        return isLatestAuthAttempt(attempt) ? user : null;
      },
      async () => {
        await delay();
        const users = storageService.get(STORAGE_KEYS.USERS) || [];
        const normalizedIdentifier = identifier.trim().toLowerCase();
        const user = users.find(u =>
          (u.email?.toLowerCase() === normalizedIdentifier || u.studentId?.toLowerCase() === normalizedIdentifier) &&
          u.password === password
        );
        if (!user || user.status === 'blocked') throw new Error('Email/MSSV hoặc mật khẩu không đúng');
        const { password: _, ...safeUser } = user;
        persistSession({ user: safeUser }, remember, attempt);
        return isLatestAuthAttempt(attempt) ? normalizeUser(safeUser) : null;
      }
    );
  },

  async googleLogin(idToken, remember = false) {
    const attempt = beginAuthAttempt();
    return withFallback(
      async () => {
        const data = await apiClient.post('/auth/google', { credential: idToken });
        const user = normalizeUser(data.user || data);
        persistSession({ token: data.token, user }, remember, attempt);
        return isLatestAuthAttempt(attempt) ? user : null;
      },
      async () => {
        await delay();
        throw new Error('Google authentication requires active backend server');
      }
    );
  },

  async register(data) {
    return withFallback(
      async () => {
        const res = await apiClient.post('/auth/register', normalizePayload(data));
        if (res.token) {
          localStorage.setItem('token', res.token);
        }
        const user = normalizeUser(res.user || res);
        storageService.set(STORAGE_KEYS.CURRENT_USER, user);
        return user;
      },
      async () => {
        await delay();
        const users = storageService.get(STORAGE_KEYS.USERS) || [];
        if (users.find(u => u.email === data.email)) throw new Error('Email đã tồn tại');
        const newUser = {
          id: 'U' + String(users.length + 1).padStart(3, '0'),
          name: data.name,
          email: data.email,
          password: data.password,
          role: 'USER',
          phone: data.phone || '',
          studentId: data.studentId || '',
          avatar: null,
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        users.push(newUser);
        storageService.set(STORAGE_KEYS.USERS, users);
        const { password: _, ...safeUser } = newUser;
        storageService.set(STORAGE_KEYS.CURRENT_USER, safeUser);
        return safeUser;
      }
    );
  },

  logout() {
    clearSession();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('unifind:data-changed'));
    }
  },

  async getCurrentUser() {
    const cached = readSession();
    const token = getSessionToken();
    if (!token) return cached;
    try {
      const data = await apiClient.get('/auth/me');
      const user = normalizeUser(data.user || data);
      const remember = Boolean(localStorage.getItem('token'));
      persistSession({ token, user }, remember, beginAuthAttempt());
      return user;
    } catch (error) {
      if (error.status === 401) {
        clearSession();
        return null;
      }
      throw error;
    }
  },

  async updateProfile(userId, data) {
    return withFallback(
      async () => {
        const user = normalizeUser(await apiClient.put('/users/profile', normalizePayload(data)));
        storageService.set(STORAGE_KEYS.CURRENT_USER, user);
        return user;
      },
      async () => {
        await delay();
        const users = storageService.get(STORAGE_KEYS.USERS) || [];
        const idx = users.findIndex(u => u.id === userId);
        if (idx === -1) throw new Error('User not found');
        users[idx] = { ...users[idx], ...data };
        storageService.set(STORAGE_KEYS.USERS, users);
        const { password: _, ...safeUser } = users[idx];
        storageService.set(STORAGE_KEYS.CURRENT_USER, safeUser);
        return safeUser;
      }
    );
  },

  async changePassword(oldPassword, newPassword) {
    return apiClient.post('/auth/change-password', {
      old_password: oldPassword,
      new_password: newPassword,
    }, { timeout: 12000 });
  },
};

export default authService;
