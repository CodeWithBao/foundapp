import { HttpError } from '../http.ts';

const permissions = {
  USER: [],
  STAFF: ['inventory.manage', 'claims.review', 'handovers.complete', 'tickets.respond'],
  ADMIN: ['users.read', 'users.ban', 'users.delete', 'users.restore', 'roles.manage',
    'system.configure', 'audit.read', 'statistics.read', 'content.moderate'],
} as const;

export type Role = keyof typeof permissions;
export type Permission = (typeof permissions)['STAFF' | 'ADMIN'][number];

export function isRole(value: string): value is Role {
  return Object.hasOwn(permissions, value);
}

export function hasPermission(role: Role, permission: Permission) {
  return (permissions[role] as readonly Permission[]).includes(permission);
}

export function requirePermission(role: Role, permission: Permission) {
  if (!hasPermission(role, permission)) throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền thực hiện thao tác này.');
}
