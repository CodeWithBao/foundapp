export function countUnreadNotifications(notifications) {
  if (!Array.isArray(notifications)) return 0;
  return notifications.filter(notification => !notification?.read).length;
}
