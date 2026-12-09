import { STORAGE_KEYS, ROLES } from '../constants';
import storageService from './storageService';
import apiClient, { withFallback } from './apiClient';
import { beginAuthAttempt, clearSession, getAuthAttempt, getSessionToken, isLatestAuthAttempt, isRememberedSession, normalizeUser, persistSession, readSession } from './authSession';

const delay = (ms = 300) => new Promise(r => setTimeout(r, ms));

function normalizePayload(data = {}) {
  const payload = { ...data };
  if (payload.student_id === undefined && payload.studentId !== undefined) payload.student_id = payload.studentId;
  delete payload.studentId;
  return payload;
}

function acceptOnlineSession(data, remember, attempt) {
  if (!isLatestAuthAttempt(attempt)) return null;
  const user = normalizeUser(data?.user || data);
  if (typeof data?.token !== 'string' || !data.token.trim() || !user?.id) {
    throw new Error('Máy chủ không trả về phiên đăng nhập hợp lệ.');
  }
  return persistSession({ token: data.token, user }, remember, attempt) ? user : null;
}

const authService = {
  async login(identifier, password, remember = false) {
    const attempt = beginAuthAttempt();
    return withFallback(
      async () => {
        const data = await apiClient.post('/auth/login', { email: identifier, password });
        return acceptOnlineSession(data, remember, attempt);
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

  async adminLogin(identifier, password, remember = false) {
    const attempt = beginAuthAttempt();
    // Never fall back to mock users or persist a non-admin response.
    const data = await apiClient.post('/auth/admin/login', { email: identifier, password });
    if (!isLatestAuthAttempt(attempt)) return null;
    if (normalizeUser(data?.user)?.role !== ROLES.ADMIN) {
      throw new Error('Thông tin đăng nhập quản trị không hợp lệ.');
    }
    return acceptOnlineSession(data, remember, attempt);
  },

  async googleLogin(idToken, remember = false) {
    const attempt = beginAuthAttempt();
    return withFallback(
      async () => {
        const data = await apiClient.post('/auth/google', { credential: idToken });
        return acceptOnlineSession(data, remember, attempt);
      },
      async () => {
        await delay();
        throw new Error('Google authentication requires active backend server');
      }
    );
  },

  async register(data) {
    const attempt = beginAuthAttempt();
    return withFallback(
      async () => {
        const res = await apiClient.post('/auth/register', normalizePayload(data));
        return acceptOnlineSession(res, true, attempt);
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
        return persistSession({ user: safeUser }, true, attempt) ? normalizeUser(safeUser) : null;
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
    const attempt = getAuthAttempt();
    const token = getSessionToken();
    if (!token) {
      if (!import.meta.env.PROD) return readSession();
      // A cached user without a token cannot authenticate in Production.
      clearSession();
      return null;
    }
    const remember = isRememberedSession();
    try {
      const data = await apiClient.get('/auth/me');
      if (!isLatestAuthAttempt(attempt) || getSessionToken() !== token) return null;
      const user = normalizeUser(data.user || data);
      persistSession({ token, user }, remember, attempt);
      return user;
    } catch (error) {
      if (!isLatestAuthAttempt(attempt) || getSessionToken() !== token) return null;
      if (error.status === 401) {
        clearSession();
        return null;
      }
      throw error;
    }
  },

  async updateProfile(userId, data) {
    const attempt = getAuthAttempt();
    const token = getSessionToken();
    const remember = isRememberedSession();
    return withFallback(
      async () => {
        const payload = normalizePayload(data);
        // Send only editable fields, not the cached user or an existing avatar URL.
        const changes = Object.fromEntries(['name', 'phone', 'student_id', 'faculty', 'quote'].filter(key => payload[key] !== undefined).map(key => [key, payload[key]]));
        if (typeof payload.avatar === 'string' && payload.avatar.startsWith('data:image/jpeg;base64,')) changes.avatar_data = payload.avatar;
        const user = normalizeUser(await apiClient.put('/users/profile', changes));
        if (!isLatestAuthAttempt(attempt) || getSessionToken() !== token) return null;
        return persistSession({ token, user }, remember, attempt) ? user : null;
      },
      async () => {
        await delay();
        const users = storageService.get(STORAGE_KEYS.USERS) || [];
        const idx = users.findIndex(u => u.id === userId);
        if (idx === -1) throw new Error('User not found');
        users[idx] = { ...users[idx], ...data };
        storageService.set(STORAGE_KEYS.USERS, users);
        const { password: _, ...safeUser } = users[idx];
        return persistSession({ user: safeUser }, remember, attempt) ? normalizeUser(safeUser) : null;
      }
    );
  },

  async changePassword(oldPassword, newPassword) {
    return apiClient.post('/auth/change-password', {
      old_password: oldPassword,
      new_password: newPassword,
    }, { timeout: 12000 });
  },

  async requestPasswordReset(email) {
    return apiClient.post('/auth/password-reset/request', { email }, { timeout: 12000 });
  },

  async verifyPasswordReset(email, otp, newPassword) {
    return apiClient.post('/auth/password-reset/verify', { email, otp, new_password: newPassword }, { timeout: 12000 });
  },
};

export default authService;
