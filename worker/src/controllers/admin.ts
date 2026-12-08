import { HttpError, jsonObject, success } from '../http.ts';
import { requirePermission, type Permission } from '../security/permissions.ts';
import { accountMutationPermission, AdminService, adminPage, adminUserFilters, adminUserId, type AuthenticateAdmin } from '../services/admin.ts';

function clientIp(request: Request) {
  // Cloudflare sets this at the edge. Do not trust a client-supplied X-Forwarded-For chain.
  const address = request.headers.get('cf-connecting-ip') ?? '';
  return /^[0-9A-Fa-f:.]{1,45}$/.test(address) ? address : '';
}

export async function handleAdmin(
  request: Request, path: string, db: D1Database, authenticate: AuthenticateAdmin,
): Promise<Response | undefined> {
  const match = /^\/api\/v1\/admin\/(users|audit-logs|stats|settings)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path);
  if (!match) return;
  const [, resource, rawId, action] = match;
  const method = request.method;
  const service = new AdminService(db);
  const authorize = async (permission: Permission) => {
    const actor = await authenticate();
    requirePermission(actor.role, permission);
    return actor;
  };

  if (resource === 'settings' && !rawId && !action) {
    const actor = await authorize('system.configure');
    if (method === 'GET') return success(await service.settings(), 200, 'Settings retrieved');
    if (method === 'PUT') return success(await service.updateSettings(actor, await jsonObject(request, 32 << 10)), 200, 'Settings updated');
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not supported');
  }

  if (method === 'GET' && resource === 'stats' && !action && (!rawId || rawId === 'monthly')) {
    await authorize('statistics.read');
    return rawId ? success(await service.monthlyStats(), 200, 'Monthly stats retrieved')
      : success(await service.stats(), 200, 'Admin stats retrieved');
  }
  if (method === 'GET' && ((resource === 'audit-logs' && !rawId) || (resource === 'users' && action === 'audit-logs'))) {
    await authorize('audit.read');
    const id = rawId === undefined ? undefined : adminUserId(rawId);
    return success(await service.auditLogs(adminPage(request), id), 200, 'Audit logs retrieved');
  }
  if (resource !== 'users') return;
  if (method === 'GET' && !action && rawId !== 'bulk-archive') {
    await authorize('users.read');
    return rawId === undefined ? success(await service.users(adminUserFilters(request)), 200, 'Users retrieved')
      : success(await service.user(adminUserId(rawId)), 200, 'User retrieved');
  }
  if (method === 'PUT' && action === 'reset-password') {
    await authorize('users.ban');
    throw new HttpError(410, 'PASSWORD_RESET_RETIRED', 'Default-password reset is retired. Use the secure, expiring password-reset workflow.');
  }
  if (rawId !== undefined && ((method === 'PATCH' && (action === 'role' || action === 'status')) || (method === 'PUT' && action === 'status'))) {
    const operation = action === 'role' ? 'role' : 'status';
    const actor = await authorize(accountMutationPermission[operation]);
    const id = adminUserId(rawId);
    const body = await jsonObject(request, 64 << 10);
    const user = await service.changeAccount(actor, id, operation, method === 'PUT', body, clientIp(request), authenticate);
    return success({ user }, 200, `User ${operation} updated`);
  }
  if (method === 'POST' && rawId === 'bulk-archive' && !action) {
    const actor = await authorize(accountMutationPermission.archive);
    const body = await jsonObject(request, 64 << 10);
    const users = await service.archiveUsers(actor, body.ids, body, clientIp(request), authenticate);
    return success({ users, count: users.length }, 200, 'Users archived');
  }
  if (rawId === undefined) return;
  if (method === 'DELETE' && !action) {
    const actor = await authorize(accountMutationPermission.archive);
    const id = adminUserId(rawId);
    const body = await jsonObject(request, 64 << 10);
    const [user] = await service.archiveUsers(actor, [id], body, clientIp(request), authenticate);
    return success({ user }, 200, 'User archived');
  }
  if (method === 'POST' && action === 'restore') {
    const actor = await authorize(accountMutationPermission.restore);
    const id = adminUserId(rawId);
    const body = await jsonObject(request, 64 << 10);
    const user = await service.restoreUser(actor, id, body, clientIp(request), authenticate);
    return success({ user }, 200, 'User restored as INACTIVE; explicit activation required');
  }
  if (method === 'DELETE' && action === 'permanent') {
    const actor = await authorize(accountMutationPermission.permanent);
    const id = adminUserId(rawId);
    const body = await jsonObject(request, 64 << 10);
    await service.permanentlyDeleteUser(actor, id, body, clientIp(request), authenticate);
    return success({ id, permanently_deleted: true }, 200, 'User permanently deleted');
  }
}
