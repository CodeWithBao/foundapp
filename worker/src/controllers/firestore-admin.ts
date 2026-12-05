import { HttpError, jsonObject, success as jsonSuccess } from '../http.ts';
import { firestoreAdmin } from '../repositories/firestore-admin.ts';
import type { createFirestore } from '../repositories/firestore.ts';
import type { Identity } from '../security/firebase.ts';
import { isRole, requirePermission } from '../security/permissions.ts';
import { adminPage, adminUserFilters, adminUserId } from '../services/admin.ts';
import { firestoreAccounts } from '../repositories/firestore-accounts.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';

const invalid = (message: string): never => { throw new HttpError(400, 'INVALID_REQUEST', message); };
function reason(value: unknown, required: boolean) {
  if (typeof value !== 'string') return invalid(required ? 'Reason is required' : 'Invalid reason');
  const result = value.trim();
  if ((required && !result) || [...result].length > 1000 || result.includes('\0')) return invalid('Invalid reason');
  return result;
}
function ip(request: Request) {
  const value = request.headers.get('cf-connecting-ip') ?? '';
  return /^[0-9A-Fa-f:.]{1,45}$/.test(value) ? value : '';
}
function success(data: unknown, message: string) {
  const response = jsonSuccess(data, 200, message);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}

export async function handleFirestoreAdmin(request: Request, path: string, db: ReturnType<typeof createFirestore>, identify: () => Promise<Identity>): Promise<Response | undefined> {
  const route = /^\/api\/v1\/admin\/(users|audit-logs|stats)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path);
  if (!route) return;
  const [, resource, rawId, action] = route;
  const method = request.method;
  const recognized = (resource === 'stats' && method === 'GET' && !action && (!rawId || rawId === 'monthly')) ||
    (resource === 'audit-logs' && method === 'GET' && !rawId) ||
    (resource === 'users' && ((method === 'GET' && ((!action && rawId !== 'bulk-archive') || (!!rawId && action === 'audit-logs'))) ||
      (!!rawId && ((method === 'PATCH' && (action === 'role' || action === 'status')) || (method === 'PUT' && (action === 'status' || action === 'reset-password')) ||
      (method === 'POST' && ((!action && rawId === 'bulk-archive') || action === 'restore')) || (method === 'DELETE' && (!action || action === 'permanent'))))));
  if (!recognized) return;
  const identity = await identify();
  const repo = firestoreAdmin(db, identity);
  if (resource === 'stats') return success(await repo.stats(rawId === 'monthly'), 'Admin stats retrieved');
  if (resource === 'audit-logs' || (resource === 'users' && action === 'audit-logs')) {
    return success(await repo.logs(adminPage(request), rawId === undefined ? undefined : adminUserId(rawId)), 'Audit logs retrieved');
  }
  if (method === 'GET') return rawId === undefined ? success(await repo.users(adminUserFilters(request)), 'Users retrieved') : success(await repo.user(adminUserId(rawId)), 'User retrieved');
  if (action === 'reset-password') {
    await db.transact(async tx => {
      const current = await requireFirestoreAccount(firestoreAccounts(db), identity, tx);
      requirePermission(current.role, 'users.ban');
      return { result: null, writes: [] };
    });
    adminUserId(rawId!);
    throw new HttpError(410, 'PASSWORD_RESET_RETIRED', 'Default-password reset is retired. Use the secure, expiring password-reset workflow.');
  }
  if (action === 'permanent') {
    // Only authorized actors can validate the request and inspect target state.
    // Cache body parsing across transaction retries but recheck authorization on each attempt.
    let parsed: Promise<number> | undefined;
    return repo.rejectPermanentDelete(() => parsed ??= (async () => {
      const id = adminUserId(rawId!);
      const body = await jsonObject(request, 64 << 10);
      if (body.confirmation !== `DELETE ${id}`) invalid('Confirmation must be DELETE followed by the user ID');
      reason(body.reason, true);
      return id;
    })());
  }
  const body = await jsonObject(request, 64 << 10);
  if (action === 'role' || action === 'status') {
    const id = adminUserId(rawId!);
    const operation = action;
    let role: 'USER' | 'STAFF' | 'ADMIN' | undefined;
    let status: 'ACTIVE' | 'BANNED' | 'INACTIVE' | undefined;
    if (operation === 'status') {
      if (body.role !== undefined && body.role !== '' && method !== 'PUT') invalid('Use the separate role endpoint to change roles');
      if (body.status !== 'ACTIVE' && body.status !== 'BANNED' && body.status !== 'INACTIVE') return invalid('Invalid status');
      status = body.status;
    }
    if (operation === 'role' || (body.role !== undefined && body.role !== '')) {
      if (typeof body.role !== 'string' || !isRole(body.role)) return invalid('Invalid role');
      role = body.role;
    }
    const [user] = await repo.mutate({ ids: [id], operation, role, status, reason: reason(body.reason ?? '', false), ip: ip(request) });
    return success({ user }, `User ${operation} updated`);
  }
  if (method === 'POST' && rawId === 'bulk-archive' && !action) {
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every(id => typeof id === 'number' && Number.isInteger(id) && id >= 1 && id <= 0xffffffff) || new Set(ids).size !== ids.length) return invalid('Provide between 1 and 100 unique valid user IDs');
    const users = await repo.mutate({ ids, operation: 'archive', reason: reason(body.reason, true), ip: ip(request) });
    return success({ users, count: users.length }, 'Users archived');
  }
  const id = adminUserId(rawId!);
  if (method === 'DELETE' && !action) {
    const [user] = await repo.mutate({ ids: [id], operation: 'archive', reason: reason(body.reason, true), ip: ip(request) });
    return success({ user }, 'User archived');
  }
  if (method === 'POST' && action === 'restore') {
    const [user] = await repo.mutate({ ids: [id], operation: 'restore', reason: reason(body.reason, true), ip: ip(request) });
    return success({ user }, 'User restored as INACTIVE; explicit activation required');
  }
}
