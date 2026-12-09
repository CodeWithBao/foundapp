function positiveId(value) {
  const text = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(text)) return null;
  return text;
}

export function notificationType(notification) {
  return String(notification?.type ?? '').trim().toUpperCase();
}

function notificationTarget(notification) {
  const type = String(notification?.targetType ?? notification?.target_type ?? '').trim().toUpperCase();
  const id = positiveId(notification?.targetId ?? notification?.target_id);
  const available = notification?.targetAvailable ?? notification?.target_available;
  return { type, id, available: available !== false };
}

export function notificationDestination(notification, role = 'USER') {
  const type = notificationType(notification);
  const relatedId = positiveId(notification?.relatedId ?? notification?.related_id);
  const target = notificationTarget(notification);
  const normalizedRole = String(role || 'USER').trim().toUpperCase();

  if (!target.available) return null;

  if (type === 'CHAT_MESSAGE') {
    const conversationId = target.type === 'CONVERSATION' ? target.id : relatedId;
    return conversationId ? `/messages?conversation=${encodeURIComponent(conversationId)}` : '/messages';
  }

  if (normalizedRole === 'STAFF') {
    if (type.startsWith('TICKET_')) return '/staff/tickets';
    if (type === 'CLAIM_CREATED' || type === 'CLAIM_UPDATED' || type === 'HANDOVER_COMPLETED') {
      const claimId = target.type === 'CLAIM' ? target.id : relatedId;
      return claimId ? `/staff/claims/${encodeURIComponent(claimId)}` : '/staff/claims';
    }
    return '/staff/items';
  }

  if (normalizedRole === 'ADMIN') {
    if (type.startsWith('TICKET_')) return '/staff/tickets';
    if (type === 'CLAIM_CREATED' || type === 'CLAIM_UPDATED' || type === 'HANDOVER_COMPLETED') return '/admin/claims';
    if (type.startsWith('USER_')) return '/admin/users';
    if (type.startsWith('REPORT_')) return '/admin/reports';
    return '/admin/posts';
  }

  if (type === 'CLAIM_CREATED') {
    return target.type === 'ITEM' && target.id
      ? `/my-posts?item=${encodeURIComponent(target.id)}`
      : '/my-posts';
  }
  if (type === 'CLAIM_UPDATED' || type === 'HANDOVER_COMPLETED') {
    const claimId = target.type === 'CLAIM' ? target.id : relatedId;
    return claimId ? `/my-claims?claim=${encodeURIComponent(claimId)}` : '/my-claims';
  }
  if (type === 'ITEM_MATCHED' || type === 'MATCH') return '/matches';
  if (type.startsWith('REPORT_')) return '/my-posts';
  if (target.type === 'ITEM' && target.id) return `/items/${encodeURIComponent(target.id)}`;
  return null;
}
