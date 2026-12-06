// Frontend visibility only. The API must independently authorize every request.
// Roles are separate responsibilities, not a hierarchy: ADMIN never inherits STAFF.
export const PERMISSIONS = Object.freeze({
  USERS_READ: 'users.read',
  USERS_BAN: 'users.ban',
  USERS_DELETE: 'users.delete',
  USERS_RESTORE: 'users.restore',
  ROLES_MANAGE: 'roles.manage',
  SYSTEM_CONFIGURE: 'system.configure',
  AUDIT_READ: 'audit.read',
  STATS_READ: 'statistics.read',
  CONTENT_MODERATE: 'content.moderate',
  INVENTORY_MANAGE: 'inventory.manage',
  CLAIMS_REVIEW: 'claims.review',
  HANDOVERS_COMPLETE: 'handovers.complete',
  TICKETS_RESPOND: 'tickets.respond',
});

const adminOnly = Object.freeze(['ADMIN']);
const staffOnly = Object.freeze(['STAFF']);

export const PERMISSION_ROLES = Object.freeze({
  [PERMISSIONS.USERS_READ]: adminOnly,
  [PERMISSIONS.USERS_BAN]: adminOnly,
  [PERMISSIONS.USERS_DELETE]: adminOnly,
  [PERMISSIONS.USERS_RESTORE]: adminOnly,
  [PERMISSIONS.ROLES_MANAGE]: adminOnly,
  [PERMISSIONS.SYSTEM_CONFIGURE]: adminOnly,
  [PERMISSIONS.AUDIT_READ]: adminOnly,
  [PERMISSIONS.STATS_READ]: adminOnly,
  [PERMISSIONS.CONTENT_MODERATE]: adminOnly,
  [PERMISSIONS.INVENTORY_MANAGE]: staffOnly,
  [PERMISSIONS.CLAIMS_REVIEW]: staffOnly,
  [PERMISSIONS.HANDOVERS_COMPLETE]: staffOnly,
  [PERMISSIONS.TICKETS_RESPOND]: staffOnly,
});

export function hasPermission(role, permission) {
  return Object.hasOwn(PERMISSION_ROLES, permission)
    && PERMISSION_ROLES[permission].includes(role);
}
