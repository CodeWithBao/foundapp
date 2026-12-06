import { STORAGE_KEYS } from '../constants';
import storageService from './storageService';
import apiClient, { withFallback } from './apiClient';

const delay = (ms = 300) => new Promise(r => setTimeout(r, ms));

function normalizeUser(user) {
  if (!user || typeof user !== 'object') return user;
  const studentId = user.student_id ?? user.studentId ?? user.mssv ?? '';
  return { ...user, studentId, student_id: studentId };
}

function normalizePayload(data = {}) {
  const payload = { ...data };
  if (payload.student_id === undefined && payload.studentId !== undefined) payload.student_id = payload.studentId;
  delete payload.studentId;
  return payload;
}

const authService = {
  async login(email, password) {
    return withFallback(
      async () => {
        const data = await apiClient.post('/auth/login', { email, password });
        if (data.token) {
          localStorage.setItem('token', data.token);
        }
        const user = normalizeUser(data.user || data);
        storageService.set(STORAGE_KEYS.CURRENT_USER, user);
        return user;
      },
      async () => {
        await delay();
        const users = storageService.get(STORAGE_KEYS.USERS) || [];
        const user = users.find(u => u.email === email && u.password === password);
        if (!user) throw new Error('Email hoặc mật khẩu không đúng');
        if (user.status === 'blocked') throw new Error('Tài khoản đã bị khóa');
        const { password: _, ...safeUser } = user;
        storageService.set(STORAGE_KEYS.CURRENT_USER, safeUser);
        return safeUser;
      }
    );
  },

  async googleLogin(idToken) {
    return withFallback(
      async () => {
        const data = await apiClient.post('/auth/google', { credential: idToken, id_token: idToken });
        if (data.token) {
          localStorage.setItem('token', data.token);
        }
        const user = normalizeUser(data.user || data);
        storageService.set(STORAGE_KEYS.CURRENT_USER, user);
        return user;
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
    localStorage.removeItem('token');
    storageService.remove(STORAGE_KEYS.CURRENT_USER);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('unifind:data-changed'));
    }
  },

  getCurrentUser() {
    return storageService.get(STORAGE_KEYS.CURRENT_USER);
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
