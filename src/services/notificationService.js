import { STORAGE_KEYS } from '../constants';
import storageService from './storageService';
import apiClient, { getAuthSessionKey } from './apiClient';
// Persisted API only: never report browser demo data as a successful server operation.
const withFallback = api => api();

const delay = (ms = 300) => new Promise(r => setTimeout(r, ms));

const notifyDataChanged = (account, detail) => {
  if (typeof window !== 'undefined' && account === getAuthSessionKey()) {
    window.dispatchEvent(new CustomEvent('unifind:data-changed', { detail: { scope: 'notifications', ...detail } }));
  }
};

export const normalizeNotification = notification => ({
  ...notification,
  userId: notification.userId ?? notification.user_id,
  relatedId: notification.relatedId ?? notification.related_id,
  read: notification.read ?? notification.is_read ?? false,
  createdAt: notification.createdAt || notification.created_at,
});

const notificationService = {
  async getByUser(userId, options) {
    return withFallback(
      async () => {
        const res = await apiClient.get('/notifications', options);
        const list = Array.isArray(res) ? res : res.notifications || [];
        return list.map(normalizeNotification);
      },
      async () => {
        await delay(200);
        const notifications = storageService.get(STORAGE_KEYS.NOTIFICATIONS) || [];
        return notifications.filter(n => String(n.userId) === String(userId)).map(normalizeNotification).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      }
    );
  },

  async getUnreadCount(userId) {
    return withFallback(
      async () => {
        const notifications = await this.getByUser(userId);
        return notifications.filter(n => !n.read).length;
      },
      async () => {
        const notifications = storageService.get(STORAGE_KEYS.NOTIFICATIONS) || [];
        return notifications.filter(n => n.userId === userId && !n.read).length;
      }
    );
  },

  async markAsRead(notifId) {
    const account = getAuthSessionKey();
    const result = await withFallback(
      async () => {
        return await apiClient.put(`/notifications/${notifId}/read`, {});
      },
      async () => {
        await delay(200);
        const notifications = storageService.get(STORAGE_KEYS.NOTIFICATIONS) || [];
        const idx = notifications.findIndex(n => n.id === notifId);
        if (idx !== -1) {
          notifications[idx].read = true;
          storageService.set(STORAGE_KEYS.NOTIFICATIONS, notifications);
        }
      }
    );
    notifyDataChanged(account, { readId: notifId });
    return result;
  },

  async markAllAsRead(userId) {
    const account = getAuthSessionKey();
    const result = await withFallback(
      async () => {
        return await apiClient.put('/notifications/read-all', {});
      },
      async () => {
        await delay(200);
        const notifications = storageService.get(STORAGE_KEYS.NOTIFICATIONS) || [];
        notifications.forEach(n => { if (n.userId === userId) n.read = true; });
        storageService.set(STORAGE_KEYS.NOTIFICATIONS, notifications);
      }
    );
    notifyDataChanged(account, { readAll: true });
    return result;
  },

  async addNotification(userId, title, message, type, relatedId) {
    const notifications = storageService.get(STORAGE_KEYS.NOTIFICATIONS) || [];
    const notif = {
      id: 'N' + String(notifications.length + 1).padStart(3, '0'),
      userId, title, message, type, relatedId, read: false,
      createdAt: new Date().toISOString(),
    };
    notifications.unshift(notif);
    storageService.set(STORAGE_KEYS.NOTIFICATIONS, notifications);
    return notif;
  },
};

export default notificationService;

