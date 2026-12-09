function positiveId(value) {
  const text = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(text)) return null;
  return text;
}

export function notificationType(notification) {
  return String(notification?.type ?? '').trim().toUpperCase();
}

export function notificationDestination(notification, role = 'USER') {
  const type = notificationType(notification);
  const relatedId = positiveId(notification?.relatedId ?? notification?.related_id);
  const normalizedRole = String(role || 'USER').trim().toUpperCase();

  if (type === 'CHAT_MESSAGE') {
    return relatedId ? `/messages?conversation=${encodeURIComponent(relatedId)}` : '/messages';
  }

  if (normalizedRole === 'STAFF') {
    if (type.startsWith('TICKET_')) return '/staff/tickets';
    if (type.includes('CLAIM') || type.includes('HANDOVER')) {
      return relatedId ? `/staff/claims/${encodeURIComponent(relatedId)}` : '/staff/claims';
    }
    return '/staff/items';
  }

  if (normalizedRole === 'ADMIN') {
    if (type.startsWith('TICKET_')) return '/staff/tickets';
    if (type.includes('CLAIM') || type.includes('HANDOVER')) return '/admin/claims';
    if (type.includes('USER')) return '/admin/users';
    if (type.includes('REPORT')) return '/admin/reports';
    return '/admin/posts';
  }

  if (type.includes('CLAIM') || type.includes('HANDOVER')) return '/my-claims';
  if (type.includes('MATCH')) return '/matches';
  if (type.includes('REPORT')) return '/my-posts';
  if (relatedId) return `/items/${encodeURIComponent(relatedId)}`;
  return null;
}
